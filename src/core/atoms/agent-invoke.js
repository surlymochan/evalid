/**
 * agent_invoke — Heavy track dispatcher for LLM agent execution.
 *
 * Creates task packages for LLM agents to pick up.
 * In a future iteration, will spawn Codex/Claude CLI subprocesses directly.
 *
 * Returns { ok, status, task_file } for workflow state tracking.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { persistSyntheticPhaseRun, defaultVerdictForPhase } from '../../agent_team/common.js';
import { createAgentEventSink } from '../agent-stream.js';
import { resolveChangePath, writeJsonFile, writeTextFile } from '../change-artifacts.js';
import { isValidIdSegment } from '../id-segment.js';
import { assertNotSymlink, assertStateDirNotSymlink } from '../run-lock.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const DEFAULT_CODEX_MODEL = 'gpt-5.4';
const DEFAULT_AGENT_TIMEOUT_MS = 300_000;
const DEFAULT_HEAVY_CLI_TIMEOUT_MS = 1_800_000;
// M22 slice 19 (#291): Node timers wrap above 2^31-1 ms to ~1ms, so
// a huge timeout_ms killed the agent instantly instead of bounding
// it; retained CLI output had no cap at all (the python/shell atom
// branches cap at 64MB maxBuffer) and a runaway CLI OOMed the
// driver. Both bounds are explicit now.
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_MAX_CLI_OUTPUT_BYTES = 64 * 1024 * 1024;
const KNOWN_ADAPTERS = new Set(['codex_cli', 'claude_cli', 'pencil_cli', 'stub']);

export default async function agentInvoke(args, context) {
  const { workflow, phase, projectRoot, changeId, atomDef } = context;
  if (context.abortSignal?.aborted) {
    return { ok: false, status: 'canceled', canceled: true, error: 'agent_invoke canceled' };
  }
  const track = workflow.track || atomDef.track || 'heavy';
  const changeDir = resolve(projectRoot, 'specs', 'changes', changeId);
  const agentCfg = atomDef.agent_config || {};
  const expectedArtifact = resolveExpectedArtifact(atomDef, phase, changeId);
  const stubCfg = resolveStubConfig(atomDef.stub_config || {}, args.mode || null);
  const atomId = atomDef.id || context._atomId || args.atom_id || 'agent_invoke';
  const adapterResolution = resolveAdapter(atomDef, phase, projectRoot, expectedArtifact, stubCfg);
  // M22 slice 19 (#291): an unknown adapter name (a typo like
  // "claude" for "claude_cli") fell through to the stub path and
  // returned ok:true task_queued — the phase completed with no
  // agent run and no turns reported. Fail loud before any task or
  // artifact side effect; explicit "stub"/"auto" keep their meaning.
  if (!KNOWN_ADAPTERS.has(adapterResolution.adapter)) {
    return {
      ok: false,
      status: 'invalid_adapter',
      adapter: adapterResolution.adapter,
      adapter_reason: adapterResolution.reason || null,
      expected_artifact: expectedArtifact,
      error: `unknown agent adapter ${JSON.stringify(adapterResolution.adapter)}; `
        + 'expected one of auto, codex_cli, claude_cli, pencil_cli, stub',
    };
  }

  const promptText = resolvePrompt(atomDef, phase, changeId, changeDir, expectedArtifact, renderAuxiliaryOutputs(stubCfg, changeId, projectRoot));

  const taskPackage = {
    phase_id: phase?.id,
    phase_label: phase?.label,
    prompt: promptText,
    expected_artifact: expectedArtifact,
    track,
    agent_config: agentCfg,
    resolved_adapter: adapterResolution.adapter,
    adapter_reason: adapterResolution.reason || null,
    atom_id: atomId,
    created_at: new Date().toISOString(),
  };

  // M22 slice 17 (#287): phase/atom ids become the task file name
  // — a traversal id wrote task/prompt files outside
  // pending-tasks/, and a symlinked state dir redirected them
  // outside the project (executor validates too; direct atom
  // invocation gets the same reading).
  if (!isValidIdSegment(phase?.id) || !isValidIdSegment(atomId)) {
    return {
      ok: false,
      status: 'invalid_atom_id',
      adapter: adapterResolution.adapter,
      adapter_reason: adapterResolution.reason || null,
      error: `invalid phase/atom id for task file: ${JSON.stringify(phase?.id)}/${JSON.stringify(atomId)}`,
    };
  }
  const taskDir = resolve(projectRoot, '.as-xflow', 'pending-tasks');
  const taskId = `${phase.id}.${taskPackage.atom_id}`;
  const taskFile = resolve(taskDir, `${taskId}.json`);
  const promptFile = resolve(taskDir, `${taskId}.prompt.md`);
  try {
    assertStateDirNotSymlink(projectRoot);
    if (lstatSync(taskDir).isSymbolicLink()) {
      throw new Error(`pending-tasks dir is a symlink, refusing to follow it: ${taskDir}`);
    }
    // M22 slice 18 (#289): slice 17 checked the pending-tasks dir
    // but not the task/prompt files themselves — pre-planted
    // symlinks wrote the task package outside the project.
    assertNotSymlink(taskFile, 'pending task file');
    assertNotSymlink(promptFile, 'pending task prompt file');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return {
        ok: false,
        status: 'state_dir_symlink',
        adapter: adapterResolution.adapter,
        adapter_reason: adapterResolution.reason || null,
        error: error?.message || String(error),
      };
    }
  }
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(taskFile, JSON.stringify(taskPackage, null, 2));
  writeFileSync(promptFile, promptText);

  const artifactPath = resolve(projectRoot, expectedArtifact);
  // M22 slice 16 (#285): the expected artifact is written (stub)
  // and read as evidence (CLI) with no containment — a template
  // resolving outside the project wrote there and passed on the
  // outside file, while slice 15 confined artifact-verify/judge
  // evidence inside. Refuse outside paths (symlink targets too).
  if (!pathInsideProject(projectRoot, artifactPath)) {
    return {
      ok: false,
      status: 'artifact_outside_project',
      adapter: adapterResolution.adapter,
      adapter_reason: adapterResolution.reason || null,
      task_file: `.as-xflow/pending-tasks/${taskId}.json`,
      expected_artifact: artifactPath,
      error: `expected artifact resolves outside the project: ${artifactPath}`,
    };
  }
  const timeoutMs = resolveAgentTimeoutMs(agentCfg, adapterResolution.adapter);
  const killAfterMs = sanitizeAgentMs(agentCfg.kill_after_ms, 2_000);
  // M22 slice 17 (#287): retries was read raw — Infinity or a huge
  // registry value retried a failing (turn-burning) agent without
  // bound, exactly what the phase budget exists to stop.
  const retries = sanitizeAgentRetries(agentCfg.retries);
  const retryDelayMs = sanitizeAgentMs(agentCfg.retry_delay_ms, 0);
  const maxOutputBytes = sanitizeMaxOutputBytes(agentCfg.max_output_bytes);
  if (adapterResolution.adapter === 'codex_cli') {
    const result = await runWithRetry('codex', runCodexExec, promptText, {
      cwd: projectRoot,
      timeoutMs,
      killAfterMs,
      retries,
      retryDelayMs,
      maxOutputBytes,
      changeDir,
      expectedArtifact: artifactPath,
      model: agentCfg.model || process.env.XFLOW_CODEX_MODEL || DEFAULT_CODEX_MODEL,
      projectRoot,
      changeId,
      phaseId: phase?.id || null,
      atomId: taskPackage.atom_id,
      missionId: context.runtime?.missionId || null,
      adapterName: 'codex_cli',
      signal: context.abortSignal || null,
    });
    return {
      ...result,
      adapter: 'codex_cli',
      adapter_reason: adapterResolution.reason || null,
      task_file: `.as-xflow/pending-tasks/${taskId}.json`,
    };
  }
  if (adapterResolution.adapter === 'claude_cli') {
    const result = await runWithRetry('claude', runClaudeCli, promptText, {
      cwd: projectRoot,
      timeoutMs,
      killAfterMs,
      retries,
      retryDelayMs,
      maxOutputBytes,
      changeDir,
      expectedArtifact: artifactPath,
      projectRoot,
      changeId,
      phaseId: phase?.id || null,
      atomId: taskPackage.atom_id,
      missionId: context.runtime?.missionId || null,
      adapterName: 'claude_cli',
      signal: context.abortSignal || null,
    });
    return {
      ...result,
      adapter: 'claude_cli',
      adapter_reason: adapterResolution.reason || null,
      task_file: `.as-xflow/pending-tasks/${taskId}.json`,
    };
  }
  if (adapterResolution.adapter === 'pencil_cli') {
    const result = await runWithRetry('pencil', runPencilCli, promptText, {
      cwd: projectRoot,
      timeoutMs,
      killAfterMs,
      retries,
      retryDelayMs,
      maxOutputBytes,
      changeDir,
      expectedArtifact: artifactPath,
      phaseId: phase?.id || '',
      previewArtifact: resolveChangePath(projectRoot, changeId, 'pencil_preview.png'),
      exportPreview: stubCfg.write_pen === true,
      model: agentCfg.model || null,
      signal: context.abortSignal || null,
    });
    return {
      ...result,
      adapter: 'pencil_cli',
      task_file: `.as-xflow/pending-tasks/${taskId}.json`,
      adapter_reason: adapterResolution.reason || null,
    };
  }

  if (realAgentRuntimeRequired(atomDef)) {
    const reason = adapterResolution.reason || 'real_agent_runtime_unavailable';
    return {
      ok: false,
      status: 'real_agent_runtime_missing',
      adapter: 'stub',
      adapter_reason: reason,
      task_file: `.as-xflow/pending-tasks/${taskId}.json`,
      expected_artifact: artifactPath,
      agent_config: agentCfg,
      error: `Strict corps runtime forbids stub fallback (${reason}). Install/authenticate the required agent runtime and rerun.`,
    };
  }

  const missionId = context.runtime?.missionId || args.mission_id || null;
  const sessionId = context.runtime?.phaseRunSessionId || args.session_id || null;
  const dataFile = args.data_file || resolve(projectRoot, '.as-xflow', 'state.sqlite');
  const syntheticPhase = stubCfg.phase || phase.id;
  const fallbackStatus = adapterResolution.adapter === 'stub' && adapterResolution.reason?.startsWith('pencil_')
    ? 'pencil_stubbed'
    : 'task_queued';
  const summary = adapterResolution.adapter === 'stub' && adapterResolution.reason
    ? `${stubCfg.summary || `Phase ${phase.id} queued for agent execution`} (${adapterResolution.reason})`
    : (stubCfg.summary || `Phase ${phase.id} queued for agent execution`);
  if (missionId) {
    await persistSyntheticPhaseRun({
      projectRoot,
      changeId,
      missionId,
      dataFile,
      phase: syntheticPhase,
      sessionId,
      summary,
      findings: [],
      verdict: stubCfg.verdict || defaultVerdictForPhase(syntheticPhase, args.mode || null),
      extraTeamRun: materializeValue(stubCfg.extra_team_run || {}, { changeId, phaseId: phase.id, phaseLabel: phase.label || '', projectRoot }),
      extraPhaseEntry: { status: 'completed', ...materializeValue(stubCfg.extra_phase_entry || {}, { changeId, phaseId: phase.id, phaseLabel: phase.label || '', projectRoot }) },
    });
  }

  writeJsonFile(artifactPath, {
    phase_id: phase.id,
    phase: syntheticPhase,
    status: 'task_queued',
    summary,
    ...(materializeValue(stubCfg.primary_artifact_json || {}, { changeId, phaseId: phase.id, phaseLabel: phase.label || '', projectRoot })),
  });
  writeAuxiliaryStubArtifacts(stubCfg, { projectRoot, changeId, phase });

  console.log(`     [AGENT_TASK] ${taskId} → .as-xflow/pending-tasks/${taskId}.json`);
  return {
    ok: true,
    status: fallbackStatus,
    adapter: 'stub',
    task_file: `.as-xflow/pending-tasks/${taskId}.json`,
    expected_artifact: artifactPath,
    agent_config: agentCfg,
    adapter_reason: adapterResolution.reason || null,
  };
}

function resolvePrompt(atomDef, phase, changeId, changeDir, expectedArtifact, auxiliaryOutputs) {
  if (atomDef.prompt_template) {
    const tmplPath = resolve(ROOT, atomDef.prompt_template);
    if (existsSync(tmplPath)) {
      let text = readFileSync(tmplPath, 'utf8');
      text = text
        .replace(/\{\{change_id\}\}/g, changeId || '')
        .replace(/\{\{phase_id\}\}/g, phase?.id || '')
        .replace(/\{\{phase_label\}\}/g, phase?.label || '')
        .replace(/\{\{artifact_dir\}\}/g, changeDir)
        .replace(/\{\{expected_artifact\}\}/g, expectedArtifact || '')
        .replace(/\{\{auxiliary_outputs\}\}/g, auxiliaryOutputs || '(none)')
        .replace(/\{\{phase_guidance\}\}/g, phaseSpecificGuidance(phase?.id || '', expectedArtifact))
        .replace(/\{\{intake\}\}/g, loadIntake(changeDir));
      return text;
    }
  }
  return atomDef.prompt || `Execute phase "${phase?.id}" (${phase?.label}). Primary artifact should be written to ${expectedArtifact || changeDir}.`;
}

function phaseSpecificGuidance(phaseId, expectedArtifact) {
  const artifactNote = expectedArtifact ? `Primary artifact: \`${expectedArtifact}\`` : 'Primary artifact: use the expected phase artifact path.';
  const guidance = {
    explore: [
      artifactNote,
      '- Summarize same-category evidence, IA takeaways, and non-negotiable product invariants.',
      '- Refresh `findings.md` when it helps later phases move faster.',
      '- Do not start freeform implementation in this phase.',
    ],
    brainstorm: [
      artifactNote,
      '- Generate multiple concrete solution directions, then recommend one with explicit tradeoffs.',
      '- Keep the artifact structured and decision-oriented, not essay-like.',
      '- Do not build product UI in brainstorm; freeze directional options for downstream selection.',
    ],
    risk_review: [
      artifactNote,
      '- Identify execution, product, design, and workflow risks with mitigation ideas.',
      '- Prefer concise structured risk entries with severity and action.',
    ],
    clarify: [
      artifactNote,
      '- Resolve or explicitly list ambiguity, assumptions, and questions that affect execution.',
      '- If assumptions are necessary, make them concrete and scoped.',
    ],
    proposal: [
      artifactNote,
      '- Update both `proposal.md` and `proposal.json` in the change directory.',
      '- Convert the chosen direction into clear scope, out-of-scope, acceptance intent, and design direction.',
    ],
    ux_design_brief: [
      artifactNote,
      '- Produce a concrete UX brief: IA, primary flows, key states, visual direction, and interaction constraints.',
      '- This is still pre-implementation; focus on design and product shape, not code volume.',
    ],
    plan: [
      artifactNote,
      '- Update both `plan.md` and `plan.json` with a real execution plan.',
      '- The plan must be implementation-ready and aligned with the frozen competitor contract.',
    ],
  };
  return (guidance[phaseId] || [
    artifactNote,
    '- Produce the concrete downstream artifact required for this phase.',
    '- Keep the output structured, phase-appropriate, and ready for the next gate.',
  ]).join('\n');
}

const INTAKE_INLINE_LIMIT_BYTES = 1024;

function loadIntake(changeDir) {
  const intakeFile = resolve(changeDir, 'intake.json');
  if (!existsSync(intakeFile)) return '(no intake context available)';
  let raw;
  let parsed;
  try {
    raw = readFileSync(intakeFile, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return '(no intake context available)';
  }
  // M18 slice 2 (#224) lever A: the intake used to be inlined whole and
  // pretty-printed into every phase prompt, so its full bytes were
  // re-read on every agent turn of every phase. Small intakes now go in
  // compact (single-line) form; larger ones go in as a reference — path,
  // size, top-level keys and a scalar digest — and the phase reads the
  // file itself only if it needs fields beyond the summary.
  const compact = JSON.stringify(parsed);
  if (Buffer.byteLength(compact, 'utf8') <= INTAKE_INLINE_LIMIT_BYTES) return compact;
  const isRecord = parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  const keys = isRecord ? Object.keys(parsed) : [];
  const scalars = {};
  if (isRecord) {
    for (const [key, value] of Object.entries(parsed)) {
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        scalars[key] = typeof value === 'string' && value.length > 80 ? `${value.slice(0, 80)}…` : value;
      }
    }
  }
  return [
    `Intake file: ${intakeFile} (${Buffer.byteLength(raw, 'utf8')} bytes; full JSON intentionally not inlined).`,
    `Top-level keys: ${keys.join(', ') || '(none)'}`,
    `Scalar fields: ${JSON.stringify(scalars)}`,
    'Read the intake file directly only if this phase needs fields beyond this summary.',
  ].join('\n');
}

function resolveArtifactPath(artifacts, changeId, projectRoot) {
  const firstRequired = artifacts?.find(a => !a.optional);
  if (firstRequired?.path) {
    const resolved = firstRequired.path.replace(/\$\{change_id\}/g, changeId);
    return resolve(projectRoot, resolved);
  }
  return resolve(projectRoot, 'specs', 'changes', changeId, 'artifact.json');
}

// Progress telemetry is optional: a project root is only absent when an atom is invoked
// directly by a test harness, and in that case the run must still work without a log.
function createAgentStreamSink(opts) {
  if (!opts.projectRoot) return null;
  try {
    return createAgentEventSink({
      projectRoot: opts.projectRoot,
      changeId: opts.changeId || null,
      missionId: opts.missionId || null,
      phase: opts.phaseId || null,
      atom: opts.atomId || null,
      adapter: opts.adapterName || 'unknown',
    });
  } catch {
    return null;
  }
}

// M22 slice 16 (#285): artifact freshness. A pre-existing expected
// artifact triggered early-artifact-exit at the first poll (killing
// the agent before it reported usage) and satisfied timeout
// recovery — stale evidence completed the phase. Snapshot the
// artifact before spawn; only a changed artifact counts.
function artifactStamp(filePath) {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return null;
    const hash = createHash('sha256').update(readFileSync(filePath)).digest('hex');
    return `${info.size}:${info.mtimeMs}:${hash}`;
  } catch {
    return null;
  }
}

function artifactChanged(filePath, baseline) {
  const now = artifactStamp(filePath);
  return now !== null && now !== baseline;
}

// A fresh artifact that explicitly reports failure is not a pass:
// {ok:false} early-exited with code forced to 0.
function artifactReportsFailure(artifact) {
  // M22 slice 17 (#287): only ok/passed/success === false and six
  // verdict words counted — a fresh {"ok":"false"}, {"error":...},
  // bare false, [{ok:false}] or {"status":"needs_human"} artifact
  // early-exited / timeout-recovered as a pass. Same verdict
  // reading as the executor's atom-result synonyms.
  if (artifact === false || artifact === 0 || artifact === null) return true;
  if (typeof artifact === 'string') {
    return ['false', 'fail', 'failed', 'failure', 'error', 'rejected', 'blocked']
      .includes(artifact.trim().toLowerCase());
  }
  if (Array.isArray(artifact)) return artifact.some((entry) => artifactReportsFailure(entry));
  if (!artifact || typeof artifact !== 'object') return false;
  const failedValue = (value) => value === false || value === 0 || value === null
    || (typeof value === 'number' && !(value > 0))
    || (typeof value === 'string' && ['false', '0', 'no', 'off', 'fail', 'failed',
      'failure', 'error', 'rejected', 'reject', 'blocked', 'timeout', 'timed_out',
      'cancelled', 'canceled', 'aborted', 'incomplete', 'denied']
      .includes(value.trim().toLowerCase()));
  for (const key of ['ok', 'passed', 'success', 'all_passed']) {
    if (artifact[key] !== undefined && failedValue(artifact[key])) return true;
  }
  for (const key of ['failed', 'failure', 'timed_out', 'timeout', 'cancelled',
    'canceled', 'aborted', 'is_error']) {
    const value = artifact[key];
    if (value === true || value === 1
      || (typeof value === 'string' && ['true', 'yes'].includes(value.trim().toLowerCase()))) {
      return true;
    }
  }
  for (const key of ['exit_code', 'exitCode', 'returncode', 'return_code', 'code']) {
    const value = artifact[key];
    if (typeof value === 'number' && value !== 0) return true;
    if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())
      && Number(value.trim()) !== 0) return true;
  }
  if (typeof artifact.signal === 'string' && artifact.signal.trim()) return true;
  if (typeof artifact.subtype === 'string'
    && artifact.subtype.trim().toLowerCase().startsWith('error')) return true;
  if (typeof artifact.error === 'string' && artifact.error.trim()) return true;
  if (artifact.error && typeof artifact.error === 'object'
    && typeof artifact.error.message === 'string' && artifact.error.message.trim()) return true;
  if (Array.isArray(artifact.errors) && artifact.errors.length > 0) return true;
  if (typeof artifact.errors === 'string' && artifact.errors.trim()) return true;
  for (const key of ['status', 'verdict', 'state', 'outcome']) {
    const raw = artifact[key];
    const value = raw && typeof raw === 'object' ? raw.status : raw;
    if (value === false || value === 0) return true;
    if (typeof value === 'string'
      && ['fail', 'failed', 'failure', 'error', 'errored', 'rejected', 'reject',
        'blocked', 'timeout', 'timed_out', 'cancelled', 'canceled', 'aborted',
        'incomplete', 'denied', 'needs_human', 'pending_human', 'pending']
        .includes(value.trim().toLowerCase())) return true;
  }
  return false;
}

function pathInsideProject(projectRoot, target) {
  const inside = (root, candidate) => {
    const rel = relative(root, candidate);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (!inside(resolve(projectRoot), target)) return false;
  // M22 slice 17 (#287): a dangling symlink as the final component
  // realpath-throws and the parent walk below judged it inside —
  // the stub write then followed the link outside the project.
  try {
    if (lstatSync(target).isSymbolicLink()) {
      const linkTarget = resolve(dirname(target), readlinkSync(target));
      if (!inside(resolve(projectRoot), linkTarget)) return false;
      try {
        if (!inside(realpathSync(projectRoot), realpathSync(linkTarget))) return false;
      } catch { /* dangling but lexically inside */ }
    }
  } catch { /* absent target: parent walk below decides */ }
  try {
    const realRoot = realpathSync(projectRoot);
    let probe = target;
    for (;;) {
      try {
        return inside(realRoot, realpathSync(probe)) || resolve(probe) === resolve(projectRoot);
      } catch {
        const parent = dirname(probe);
        if (parent === probe) return false;
        probe = parent;
      }
    }
  } catch {
    return true;
  }
}

async function runProc(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const abortSignal = opts.signal
      && typeof opts.signal.addEventListener === 'function'
      ? opts.signal : null;
    if (abortSignal?.aborted) {
      resolve({
        code: null, signal: null, stdout: '',
        stderr: '[agent_invoke] canceled before spawn',
        timedOut: false, canceled: true, forceKilled: false,
        earlyArtifactExit: false, outputLimitExceeded: false, artifact: null,
      });
      return;
    }
    // M22 slice 19 (#291): own process group on POSIX so a timeout /
    // early-exit / output-limit kill reaches the whole tree — killing
    // only the direct child let a backgrounded grandchild keep
    // burning (and hold the stdout pipe, so close waited on it).
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: opts.cwd,
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const maxOutputBytes = opts.maxOutputBytes || DEFAULT_MAX_CLI_OUTPUT_BYTES;
    let outputLimitExceeded = false;
    let timedOut = false;
    let canceled = false;
    let settled = false;
    let forceKilled = false;
    let earlyArtifactExit = false;
    let resolvedArtifact = null;
    let timeoutHandle = null;
    let killHandle = null;
    let artifactPollHandle = null;
    const killTree = (signal) => {
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, signal); return; } catch { /* group gone; fall through */ }
      }
      try { child.kill(signal); } catch { /* already gone */ }
    };
    const scheduleForceKill = () => {
      const killAfterMs = opts.killAfterMs || 2_000;
      if (killHandle) clearTimeout(killHandle);
      killHandle = setTimeout(() => {
        if (settled) return;
        forceKilled = true;
        stderr += `\n[agent_invoke] force killed after ${killAfterMs}ms grace period`;
        killTree('SIGKILL');
      }, killAfterMs);
    };
    // M22 slice 22 (#297): cancellation kills the agent process
    // group like a timeout — before this, cancel waited out the
    // whole CLI run (and its retries) before taking effect.
    const onAbort = () => {
      if (settled || canceled) return;
      canceled = true;
      stderr += '\n[agent_invoke] canceled; killing agent process';
      killTree('SIGTERM');
      scheduleForceKill();
    };
    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killHandle) clearTimeout(killHandle);
      if (artifactPollHandle) clearInterval(artifactPollHandle);
      if (abortSignal) {
        try { abortSignal.removeEventListener('abort', onAbort); } catch { /* signal-like */ }
      }
    };
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
      if (abortSignal.aborted) onAbort();
    }
    // M22 slice 19 (#291): retained output is capped per stream;
    // past the cap the run is killed and fails loud instead of
    // buffering a runaway CLI into driver memory. Chunks keep
    // draining (discarded) so the pipe never deadlocks the kill.
    const noteOutput = (stream, chunk) => {
      const bytes = chunk.length;
      if (stream === 'stdout') stdoutBytes += bytes; else stderrBytes += bytes;
      const seen = stream === 'stdout' ? stdoutBytes : stderrBytes;
      if (seen <= maxOutputBytes) {
        if (stream === 'stdout') stdout += chunk.toString(); else stderr += chunk.toString();
        return true;
      }
      const room = maxOutputBytes - (seen - bytes);
      if (room > 0) {
        const kept = chunk.subarray(0, room).toString();
        if (stream === 'stdout') stdout += kept; else stderr += kept;
      }
      if (!outputLimitExceeded) {
        outputLimitExceeded = true;
        stderr += `\n[agent_invoke] ${stream} exceeded ${maxOutputBytes} bytes; killing agent process`;
        killTree('SIGTERM');
        scheduleForceKill();
      }
      return false;
    };
    child.stdout.on('data', (d) => {
      const withinCap = noteOutput('stdout', d);
      if (withinCap && opts.onData) {
        try {
          opts.onData(d);
        } catch {
          // Telemetry must never be able to break an agent run.
        }
      }
    });
    child.stderr.on('data', (d) => { noteOutput('stderr', d); });
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, signal, stdout, stderr, timedOut, canceled, forceKilled, earlyArtifactExit, outputLimitExceeded, artifact: resolvedArtifact });
    });
    if (opts.expectedArtifact && opts.earlyArtifactExit !== false) {
      const artifactPollMs = opts.artifactPollMs || 100;
      artifactPollHandle = setInterval(() => {
        if (settled || canceled || resolvedArtifact) return;
        if (!existsSync(opts.expectedArtifact)) return;
        if (!artifactChanged(opts.expectedArtifact, opts.artifactBaseline ?? null)) return;
        try {
          resolvedArtifact = JSON.parse(readFileSync(opts.expectedArtifact, 'utf8'));
        } catch {
          return;
        }
        if (artifactReportsFailure(resolvedArtifact)) {
          resolvedArtifact = null;
          return;
        }
        earlyArtifactExit = true;
        stderr += '\n[agent_invoke] valid artifact detected before process exit; stopping agent process early';
        killTree('SIGTERM');
        scheduleForceKill();
      }, artifactPollMs);
    }
    if (opts.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        stderr += `\n[agent_invoke] timed out after ${opts.timeoutMs}ms`;
        killTree('SIGTERM');
        scheduleForceKill();
      }, Math.min(opts.timeoutMs, MAX_TIMER_MS));
    }
    // An agent CLI may exit without reading stdin (e.g. it fails fast or ignores the prompt pipe).
    // Writing to the closed pipe then raises EPIPE asynchronously; the exit handler reports the real result.
    child.stdin.on('error', (err) => {
      if (err && err.code === 'EPIPE') return;
      stderr += `\n[agent_invoke] stdin error: ${err && err.message}`;
    });
    child.stdin.write(opts.input || '');
    child.stdin.end();
  });
}

function readFreshArtifactJson(expectedPath, baseline = null) {
  if (existsSync(expectedPath) && artifactChanged(expectedPath, baseline)) {
    try { return JSON.parse(readFileSync(expectedPath, 'utf8')); } catch { return null; }
  }
  return null;
}

// M22 slice 22 (#297): waits inside agent_invoke (post-exit
// artifact settle, retry delay) are cancellation points too —
// sleeping through them relaunched / recovered a cancelled run.
function sleepAbortable(ms, signal) {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) {
      resolveSleep();
      return;
    }
    let onAbort = null;
    const handle = setTimeout(() => {
      if (onAbort && signal) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* signal-like */ }
      }
      resolveSleep();
    }, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      onAbort = () => {
        clearTimeout(handle);
        resolveSleep();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function resolveOutputJson(expectedPath, timeoutMs, baseline = null, signal = null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (signal?.aborted) return null;
    const output = readFreshArtifactJson(expectedPath, baseline);
    if (output != null) return output;
    await sleepAbortable(500, signal);
  }
  return null;
}

// M22 slice 19 (#291): the 10s post-exit artifact wait ran after
// every attempt — a CLI that exited non-zero (or reported a CLI
// error, or timed out with no fresh artifact at close) cannot be
// recovered by a late artifact, so the wait was pure burn,
// multiplied by retries. Only a clean exit still waits (artifact
// flush lag); every other outcome reads the artifact once, now.
async function settleCliArtifact({ artifact, code, stdout, outputLimitExceeded, canceled, signal, expectedArtifact, artifactBaseline }) {
  // A cancelled run is never recovered into a pass by an artifact
  // that landed before / during the kill.
  if (canceled || signal?.aborted) return null;
  const immediate = artifact || readFreshArtifactJson(expectedArtifact, artifactBaseline);
  if (immediate != null) return immediate;
  if (code === 0 && !outputLimitExceeded && !extractCliError(stdout)) {
    return resolveOutputJson(expectedArtifact, 10_000, artifactBaseline, signal);
  }
  return null;
}

async function runCodexExec(prompt, opts) {
  const args = ['exec', '--full-auto', '--json', '--skip-git-repo-check', '-C', opts.cwd];
  if (opts.model) {
    args.push('--model', opts.model);
  }
  args.push(prompt);
  const sink = createAgentStreamSink(opts);
  const artifactBaseline = artifactStamp(opts.expectedArtifact);
  try {
    let { code, signal, stdout, stderr, timedOut, canceled, forceKilled, earlyArtifactExit, outputLimitExceeded, artifact } = await runProc('codex', args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, killAfterMs: opts.killAfterMs, maxOutputBytes: opts.maxOutputBytes, input: '', expectedArtifact: opts.expectedArtifact, artifactBaseline, signal: opts.signal || null, onData: sink ? (chunk) => sink.push(chunk) : null });
    const output = await settleCliArtifact({ artifact, code, stdout, outputLimitExceeded, canceled, signal: opts.signal || null, expectedArtifact: opts.expectedArtifact, artifactBaseline });
    let timedOutRecovered = false;
    if (output != null && artifactReportsFailure(output) && code === 0) {
      code = 1;
      stderr += '\n[agent_invoke] fresh artifact reports failure; not accepting it as a pass';
    }
    if (output && !artifactReportsFailure(output) && timedOut && !canceled && !outputLimitExceeded) {
      timedOutRecovered = true;
      code = 0;
      signal = null;
      timedOut = false;
      stderr += '\n[agent_invoke] valid artifact detected after timeout; accepting artifact output';
    }
    if (output && !artifactReportsFailure(output) && earlyArtifactExit && !canceled && !outputLimitExceeded) {
      code = 0;
      signal = null;
    }
    return { code, signal, stdout, stderr, artifact: output, timedOut, canceled, forceKilled, timedOutRecovered, earlyArtifactExit, outputLimitExceeded };
  } finally {
    if (sink) await sink.close().catch(() => {});
  }
}

async function runClaudeCli(prompt, opts) {
  const sink = createAgentStreamSink(opts);
  const artifactBaseline = artifactStamp(opts.expectedArtifact);
  try {
    let { code, signal, stdout, stderr, timedOut, canceled, forceKilled, earlyArtifactExit, outputLimitExceeded, artifact } = await runProc('claude', [
      '-p', '--dangerously-skip-permissions', '--no-session-persistence',
      '--output-format', 'stream-json', '--verbose', prompt,
    ], { cwd: opts.cwd, timeoutMs: opts.timeoutMs, killAfterMs: opts.killAfterMs, maxOutputBytes: opts.maxOutputBytes, input: '', expectedArtifact: opts.expectedArtifact, artifactBaseline, signal: opts.signal || null, onData: sink ? (chunk) => sink.push(chunk) : null });
    const output = await settleCliArtifact({ artifact, code, stdout, outputLimitExceeded, canceled, signal: opts.signal || null, expectedArtifact: opts.expectedArtifact, artifactBaseline });
    let timedOutRecovered = false;
    if (output != null && artifactReportsFailure(output) && code === 0) {
      code = 1;
      stderr += '\n[agent_invoke] fresh artifact reports failure; not accepting it as a pass';
    }
    if (output && !artifactReportsFailure(output) && timedOut && !canceled && !outputLimitExceeded) {
      timedOutRecovered = true;
      code = 0;
      signal = null;
      timedOut = false;
      stderr += '\n[agent_invoke] valid artifact detected after timeout; accepting artifact output';
    }
    if (output && !artifactReportsFailure(output) && earlyArtifactExit && !canceled && !outputLimitExceeded) {
      code = 0;
      signal = null;
    }
    return { code, signal, stdout, stderr, artifact: output, timedOut, canceled, forceKilled, timedOutRecovered, earlyArtifactExit, outputLimitExceeded };
  } finally {
    if (sink) await sink.close().catch(() => {});
  }
}

async function runPencilCli(prompt, opts) {
  const outputPath = opts.expectedArtifact;
  mkdirSync(dirname(outputPath), { recursive: true });
  const existingInput = existsSync(outputPath) ? outputPath : null;
  const args = ['--out', outputPath, '--prompt', prompt, '--workspace', opts.cwd];
  if (existingInput && opts.phaseId === 'pencil_refine') {
    args.unshift('--in', existingInput);
  }
  if (opts.model) {
    args.push('--model', opts.model);
  }
  if (opts.exportPreview) {
    args.push('--export', opts.previewArtifact, '--export-type', 'png');
  }
  const artifactBaseline = artifactStamp(outputPath);
  let { code, signal, stdout, stderr, timedOut, canceled, forceKilled, outputLimitExceeded } = await runProc('pencil', args, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    killAfterMs: opts.killAfterMs,
    maxOutputBytes: opts.maxOutputBytes,
    signal: opts.signal || null,
    input: '',
  });
  const artifact = resolvePencilArtifact(outputPath, opts, { requirePreview: code !== 0 || timedOut });
  let artifactRecovered = false;
  if (artifact && (code !== 0 || timedOut) && !canceled && !outputLimitExceeded && artifactChanged(outputPath, artifactBaseline)) {
    artifactRecovered = true;
    code = 0;
    signal = null;
    timedOut = false;
    stderr += '\n[agent_invoke] valid pencil artifact detected despite CLI failure; accepting artifact output';
  }
  return { code, signal, stdout, stderr, artifact, timedOut, canceled, forceKilled, artifactRecovered, outputLimitExceeded };
}

function resolvePencilArtifact(outputPath, opts, { requirePreview = false } = {}) {
  if (!fileReady(outputPath)) return null;
  if (requirePreview && opts.exportPreview && !fileReady(opts.previewArtifact)) return null;
  return {
    type: 'pencil_pen',
    path: outputPath,
    preview_path: fileReady(opts.previewArtifact) ? opts.previewArtifact : null,
  };
}

function fileReady(path) {
  if (!path || !existsSync(path)) return false;
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

async function runWithRetry(label, runner, prompt, opts) {
  const retries = opts.retries || 0;
  const retryDelayMs = opts.retryDelayMs || 0;
  const attempts = [];
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    const result = await runner(prompt, opts);
    const normalized = { attempt, ...result, cli_error: extractCliError(result.stdout) };
    attempts.push(normalized);
    if (!shouldRetry(normalized) || attempt > retries) {
      return finalizeAttemptSeries(label, attempts);
    }
    if (retryDelayMs > 0) {
      await sleepAbortable(retryDelayMs, opts.signal || null);
    }
    if (opts.signal?.aborted) {
      return finalizeAttemptSeries(label, attempts);
    }
  }
  return finalizeAttemptSeries(label, attempts);
}

function shouldRetry(result) {
  // M22 slice 22 (#297): a cancelled attempt is never retried.
  if (result.canceled) return false;
  // M22 slice 19 (#291): a runaway-output kill is deterministic —
  // retrying it just burns the same flood again per attempt.
  if (result.outputLimitExceeded) return false;
  if (result.timedOut) return true;
  return result.code !== 0 || result.cli_error === true;
}

// M22 slice 17 (#287): a CLI that reports an error result
// (claude is_error / subtype error_*, codex turn.failed) but
// exits 0 completed the phase — the exit code was the only
// verdict read. The stream's own error report is a failure.
function extractCliError(stdout) {
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let payload;
    try { payload = JSON.parse(trimmed); } catch { continue; }
    if (!payload || typeof payload !== 'object') continue;
    if (payload.is_error === true) return true;
    if (typeof payload.subtype === 'string'
      && payload.subtype.trim().toLowerCase().startsWith('error')) return true;
    if (payload.type === 'turn.failed' || payload.type === 'error') return true;
  }
  return false;
}

const MAX_AGENT_RETRIES = 10;
function sanitizeAgentRetries(value) {
  if (value === Infinity) return MAX_AGENT_RETRIES;
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(MAX_AGENT_RETRIES, Math.floor(parsed));
}

function sanitizeMaxOutputBytes(value) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_MAX_CLI_OUTPUT_BYTES;
  }
  return Math.min(DEFAULT_MAX_CLI_OUTPUT_BYTES, Math.max(1024, Math.floor(parsed)));
}

function sanitizeAgentMs(value, fallback) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(300_000, Math.floor(parsed));
}

// M22 slice 15 (#283): the CLI usage report never left the raw
// stdout string — claude stream-json result lines carry num_turns
// + usage + total_cost_usd, codex turn.completed carries usage,
// and retries stripped earlier attempts entirely. The heavy-path
// atom that actually burns turns reported nothing to the phase
// budget or the phase-cost ledger. Parse it here, sum across
// attempts (a retry burns turns too), and surface it top-level
// where extractTokenUsage / enforceReportedTurns read it.
function extractCliUsage(stdout) {
  const usage = {
    turns: 0, input_tokens: 0, output_tokens: 0,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    total_cost_usd: 0,
  };
  const num = (value) => {
    // M22 slice 19 (#291): a non-finite usage report (JSON 1e400
    // parses to Infinity) dropped to 0 and evaded the reported-
    // turns cap — the phase-cost reading (slice 9/11) is huge,
    // capped so sums stay JSON-representable.
    if (value === Infinity) return Number.MAX_SAFE_INTEGER;
    if (typeof value === 'string' && /^[+]?Infinity$/.test(value.trim())) {
      return Number.MAX_SAFE_INTEGER;
    }
    const parsed = typeof value === 'string' && /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())
      ? Number(value.trim()) : value;
    if (parsed === Infinity) return Number.MAX_SAFE_INTEGER;
    return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0
      ? Math.min(parsed, Number.MAX_SAFE_INTEGER) : 0;
  };
  const addCapped = (acc, key, value) => {
    acc[key] = Math.min(Number.MAX_SAFE_INTEGER, acc[key] + value);
  };
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let payload;
    try { payload = JSON.parse(trimmed); } catch { continue; }
    if (!payload || typeof payload !== 'object') continue;
    if (payload.type === 'result') {
      addCapped(usage, 'turns', num(payload.num_turns));
      addCapped(usage, 'total_cost_usd', num(payload.total_cost_usd));
      const u = payload.usage || {};
      addCapped(usage, 'input_tokens', num(u.input_tokens));
      addCapped(usage, 'output_tokens', num(u.output_tokens));
      addCapped(usage, 'cache_read_input_tokens', num(u.cache_read_input_tokens));
      addCapped(usage, 'cache_creation_input_tokens', num(u.cache_creation_input_tokens));
    } else if (payload.type === 'turn.completed') {
      addCapped(usage, 'turns', 1);
      const u = payload.usage || {};
      addCapped(usage, 'input_tokens', num(u.input_tokens));
      addCapped(usage, 'output_tokens', num(u.output_tokens));
      addCapped(usage, 'cache_read_input_tokens', num(u.cached_input_tokens));
    }
  }
  return usage;
}

function finalizeAttemptSeries(label, attempts) {
  const last = attempts[attempts.length - 1] || {};
  const succeeded = last.code === 0 && !last.timedOut && !last.canceled && last.cli_error !== true && !last.outputLimitExceeded;
  const retriesUsed = Math.max(0, attempts.length - 1);
  const attemptUsage = attempts.map((attempt) => extractCliUsage(attempt.stdout));
  const totalUsage = attemptUsage.reduce((acc, usage) => {
    for (const key of Object.keys(acc)) {
      acc[key] = Math.min(Number.MAX_SAFE_INTEGER, acc[key] + (usage[key] || 0));
    }
    return acc;
  }, {
    turns: 0, input_tokens: 0, output_tokens: 0,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    total_cost_usd: 0,
  });
  const usageFields = Object.fromEntries(
    Object.entries(totalUsage).filter(([, value]) => value > 0));
  return {
    ok: succeeded,
    status: succeeded ? `${label}_completed` : (last.canceled ? `${label}_canceled` : (last.timedOut ? `${label}_timed_out` : `${label}_failed`)),
    cli_error: last.cli_error === true,
    code: last.code,
    signal: last.signal || null,
    stdout: last.stdout || '',
    stderr: last.stderr || '',
    artifact: last.artifact || null,
    ...usageFields,
    timed_out: last.timedOut === true,
    canceled: last.canceled === true,
    force_killed: last.forceKilled === true,
    output_limit_exceeded: last.outputLimitExceeded === true,
    attempts: attempts.length,
    retries_used: retriesUsed,
    attempt_results: attempts.map(({ attempt, code, signal, timedOut, canceled, forceKilled, timedOutRecovered, earlyArtifactExit, artifactRecovered, outputLimitExceeded }, index) => ({
      attempt,
      code,
      signal: signal || null,
      timed_out: timedOut === true,
      canceled: canceled === true,
      force_killed: forceKilled === true,
      timed_out_recovered: timedOutRecovered === true,
      early_artifact_exit: earlyArtifactExit === true,
      artifact_recovered: artifactRecovered === true,
      output_limit_exceeded: outputLimitExceeded === true,
      ...Object.fromEntries(
        Object.entries(attemptUsage[index]).filter(([, value]) => value > 0)),
    })),
    timed_out_recovered: last.timedOutRecovered === true,
    early_artifact_exit: last.earlyArtifactExit === true,
    artifact_recovered: last.artifactRecovered === true,
  };
}

function commandExists(command, projectRoot) {
  const result = spawnSync('which', [command], {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 && Boolean(result.stdout.trim());
}

function pencilAuthenticated(projectRoot) {
  const result = spawnSync('pencil', ['status'], {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return result.status === 0;
}

export function resolveAgentTimeoutMs(agentCfg = {}, adapter = 'stub') {
  const configured = positiveInteger(agentCfg.timeout_ms);
  if (configured !== null) return configured;

  const adapterEnv = {
    codex_cli: 'XFLOW_CODEX_TIMEOUT_MS',
    claude_cli: 'XFLOW_CLAUDE_TIMEOUT_MS',
    pencil_cli: 'XFLOW_PENCIL_TIMEOUT_MS',
  }[adapter];
  const adapterTimeout = adapterEnv ? readPositiveIntegerEnv(adapterEnv) : null;
  if (adapterTimeout !== null) return adapterTimeout;

  const genericTimeout = readPositiveIntegerEnv('XFLOW_AGENT_TIMEOUT_MS');
  if (genericTimeout !== null) return genericTimeout;

  if (adapter === 'codex_cli' || adapter === 'claude_cli') {
    return DEFAULT_HEAVY_CLI_TIMEOUT_MS;
  }
  return DEFAULT_AGENT_TIMEOUT_MS;
}

function readPositiveIntegerEnv(name) {
  return positiveInteger(process.env[name]);
}

function positiveInteger(value) {
  // M22 slice 19 (#291): only a real number or a plain numeric
  // string counts — Number() turned true into a 1ms timeout and
  // [5000] into 5000. The result is clamped to the Node timer max
  // so a huge configured timeout bounds the agent instead of
  // wrapping to ~1ms and killing it instantly.
  const parsed = typeof value === 'string'
    && /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())
    ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(MAX_TIMER_MS, Math.floor(parsed));
}

function autoCliRuntimeEnabled(atomDef) {
  if (atomDef?.agent_config?.auto_cli === true) return true;
  const flag = String(process.env.XFLOW_AUTO_AGENT_RUNTIME || '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

function realAgentRuntimeRequired(atomDef) {
  if (atomDef?.agent_config?.require_real_runtime === true) return true;
  const flag = String(process.env.XFLOW_REQUIRE_REAL_AGENT_RUNTIME || '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

function resolveAdapter(atomDef, phase, projectRoot, expectedArtifact, stubCfg) {
  const configured = atomDef.agent_config?.adapter || 'auto';
  if (configured !== 'auto') {
    return { adapter: configured, reason: 'explicit_adapter' };
  }
  if (isPencilPhase(atomDef, phase, expectedArtifact, stubCfg)) {
    if (!commandExists('pencil', projectRoot)) {
      return { adapter: 'stub', reason: 'pencil_missing' };
    }
    if (!pencilAuthenticated(projectRoot)) {
      return { adapter: 'stub', reason: 'pencil_unauthenticated' };
    }
    return { adapter: 'pencil_cli', reason: 'pencil_authenticated' };
  }
  if (autoCliRuntimeEnabled(atomDef) && commandExists('codex', projectRoot)) {
    return { adapter: 'codex_cli', reason: 'codex_available' };
  }
  if (autoCliRuntimeEnabled(atomDef) && commandExists('claude', projectRoot)) {
    return { adapter: 'claude_cli', reason: 'claude_available' };
  }
  return { adapter: 'stub', reason: 'auto_stub_default' };
}

function isPencilPhase(atomDef, phase, expectedArtifact, stubCfg) {
  if (stubCfg.write_pen === true) return true;
  if ((phase?.id || '').startsWith('pencil_')) return true;
  if ((atomDef.id || '').startsWith('H4')) return true;
  return String(expectedArtifact || '').endsWith('.pen');
}

function resolveExpectedArtifact(atomDef, phase, changeId) {
  const preferPhaseArtifact = atomDef.stub_config?.use_phase_artifact !== false;
  const configured = atomDef.expected_artifact;
  if (configured) {
    return configured.replace(/\$\{change_id\}/g, changeId);
  }
  const firstRequired = phase?.artifacts?.find((artifact) => !artifact.optional)?.path;
  if (preferPhaseArtifact && firstRequired) {
    return firstRequired.replace(/\$\{change_id\}/g, changeId);
  }
  if (firstRequired) {
    return firstRequired.replace(/\$\{change_id\}/g, changeId);
  }
  return `specs/changes/${changeId}/artifact.json`;
}

function resolveStubConfig(baseConfig, mode) {
  if (!mode || !baseConfig?.mode_overrides?.[mode]) {
    return baseConfig;
  }
  const { mode_overrides: _ignored, ...base } = baseConfig;
  const override = baseConfig.mode_overrides[mode];
  return {
    ...base,
    ...override,
    extra_team_run: { ...(base.extra_team_run || {}), ...(override.extra_team_run || {}) },
    extra_phase_entry: { ...(base.extra_phase_entry || {}), ...(override.extra_phase_entry || {}) },
    primary_artifact_json: { ...(base.primary_artifact_json || {}), ...(override.primary_artifact_json || {}) },
    extra_json_files: [...(base.extra_json_files || []), ...(override.extra_json_files || [])],
  };
}

function materializeValue(value, vars) {
  if (typeof value === 'string') {
    return value
      .replace(/\$\{change_id\}/g, vars.changeId || '')
      .replace(/\$\{phase_id\}/g, vars.phaseId || '')
      .replace(/\$\{phase_label\}/g, vars.phaseLabel || '')
      .replace(/\$\{project_root\}/g, vars.projectRoot || '');
  }
  if (Array.isArray(value)) {
    return value.map((item) => materializeValue(item, vars));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, materializeValue(val, vars)]));
  }
  return value;
}

function renderAuxiliaryOutputs(stubCfg, changeId, projectRoot) {
  const lines = [];
  if (stubCfg.write_pen) {
    lines.push(`- \`${resolveChangePath(projectRoot, changeId, 'pencil_output.pen')}\``);
  }
  if (stubCfg.write_attestation) {
    lines.push(`- \`${resolveChangePath(projectRoot, changeId, 'pencil_output.attestation.json')}\``);
  }
  for (const file of stubCfg.extra_json_files || []) {
    const renderedPath = materializeValue(file.path || '', { changeId, projectRoot, phaseId: '', phaseLabel: '' });
    if (renderedPath) {
      lines.push(`- \`${resolve(projectRoot, renderedPath)}\``);
    }
  }
  return lines.length > 0 ? lines.join('\n') : '(none)';
}

function writeAuxiliaryStubArtifacts(stubCfg, { projectRoot, changeId, phase }) {
  if (stubCfg.write_pen) {
    writeTextFile(
      resolveChangePath(projectRoot, changeId, 'pencil_output.pen'),
      stubCfg.pen_content || `PENCIL ${phase.id}\n${stubCfg.summary || `Phase ${phase.id} queued for agent execution`}\n`,
    );
  }
  if (stubCfg.write_attestation) {
    writeJsonFile(resolveChangePath(projectRoot, changeId, 'pencil_output.attestation.json'), {
      phase: phase.id,
      change_id: changeId,
      accepted: true,
      recorded_at: new Date().toISOString(),
    });
  }
  for (const file of stubCfg.extra_json_files || []) {
    const path = materializeValue(file.path || '', { changeId, projectRoot, phaseId: phase.id, phaseLabel: phase.label || '' });
    if (!path) continue;
    // M22 slice 16 (#285): stub auxiliary files stay inside the
    // project, same containment as the expected artifact.
    if (!pathInsideProject(projectRoot, resolve(projectRoot, path))) continue;
    writeJsonFile(resolve(projectRoot, path), materializeValue(file.payload || {}, {
      changeId,
      projectRoot,
      phaseId: phase.id,
      phaseLabel: phase.label || '',
    }));
  }
}
