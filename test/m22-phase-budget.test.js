import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  WorkflowExecutor,
  atomResultOk,
  budgetOverrideApplies,
  normalizeAtomOutput,
  budgetOverrideUnknownPhases,
  phaseBudgetAction,
  sameChangeId,
  resolveAtomTimeoutMs,
  resolveAtomMaxOutputBytes,
} from '../src/core/workflow-executor.js';
import { pluginRun } from '../src/core/atoms/plugin/run.js';
import { workflowGuard } from '../src/core/atoms/workflow/guard.js';
import { runCommandAsync } from '../src/core/live-claims.js';
import { buildWorkflowManifest } from '../src/core/workflow-integrity.js';
import { ackPendingGate, listPendingGates } from '../src/core/pending-gates.js';
import { appendExecutionLogSync, readExecutionLog } from '../src/core/execution-log.js';
import { extractTokenUsage } from '../src/core/phase-cost.js';
import { prepareWorkflowRerun } from '../src/core/workflow-rerun.js';
import { loadWorkflowState, saveWorkflowState } from '../src/core/workflow-state.js';
import { load as loadWorkflow } from '../src/core/workflow-loader.js';
import { resolveAgentTimeoutMs } from '../src/core/atoms/agent-invoke.js';

// M22 slice 1 (#255): hard phase-budget enforcement.
// - execute / tdd-green / verify-consistency carry fail_loud budgets:
//   exceeding the phase-entry cap stops the run with
//   phase_budget_exceeded before atoms run (no silent advance, no
//   unbounded stop/resume loop).
// - --budget-override (input.budget_override) resets the entry
//   counter explicitly and logs budget_override.
// - Atom-reported turns (phase-cost ledger) are checked against the
//   same cap after atoms run.
// - J1 de-duplicates against the sealed I6a green proof when command
//   and tree are identical; any drift re-runs for real.

const REPO_ROOT = process.cwd();

function seedChange(projectRoot, changeId) {
  const changeRoot = resolve(projectRoot, 'specs', 'changes', changeId);
  mkdirSync(changeRoot, { recursive: true });
  writeFileSync(resolve(changeRoot, 'status.json'), JSON.stringify({
    change_id: changeId, title: 'M22 budget test', status: 'active',
  }, null, 2), 'utf8');
  writeFileSync(resolve(changeRoot, 'issue.md'), '# M22 budget test\n\nBody.\n', 'utf8');
  return changeRoot;
}

function readLog(projectRoot) {
  const logPath = resolve(projectRoot, '.as-xflow', 'logs', 'execution.ndjson');
  return readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function mockRegistry(projectRoot, atomId, body) {
  const mockDir = resolve(projectRoot, 'mock-atoms');
  mkdirSync(mockDir, { recursive: true });
  const file = `${atomId.replaceAll('.', '-')}.mjs`;
  writeFileSync(resolve(mockDir, file), body, 'utf8');
  return { atoms: { [atomId]: { track: 'lite', type: 'js', module: resolve(mockDir, file) } } };
}

const WORKFLOW = { name: 'm22-budget-test', track: 'lite', requires: { agentos_http: false, gh: false, pencil: false } };

describe('budget helpers (M22 #255)', () => {
  test('phaseBudgetAction defaults to auto_advance', () => {
    assert.equal(phaseBudgetAction({ budget_action: 'fail_loud' }), 'fail_loud');
    assert.equal(phaseBudgetAction({}), 'auto_advance');
    assert.equal(phaseBudgetAction({ budget_action: 'bogus' }), 'auto_advance');
  });

  test('budgetOverrideApplies accepts bool, id string, list', () => {
    assert.equal(budgetOverrideApplies({ budget_override: true }, 'execute'), true);
    assert.equal(budgetOverrideApplies({ budget_override: 'true' }, 'execute'), true);
    assert.equal(budgetOverrideApplies({ budget_override: 'execute,verify-consistency' }, 'verify-consistency'), true);
    assert.equal(budgetOverrideApplies({ budget_override: ['tdd-green'] }, 'execute'), false);
    assert.equal(budgetOverrideApplies({}, 'execute'), false);
  });
});

describe('WorkflowExecutor fail-loud phase budget (M22 #255)', () => {
  test('exceeding a fail_loud cap stops before atoms; override resets', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22-failloud-'));
    try {
      const changeId = 'chg-m22-failloud';
      seedChange(projectRoot, changeId);
      // Atom always fails, so each entry is a retry of the same phase.
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: false, error: 'still red' }; }`);
      const phases = [{
        id: 'tdd-green', label: 'green', required: true,
        turn_budget: 2, budget_action: 'fail_loud',
        atoms: [{ id: 'I6a.tdd.run' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      const make = (input = {}) => new WorkflowExecutor({
        workflow: WORKFLOW, phases, registry, projectRoot, changeId,
        input: { remote_available: true, ...input }, exitOnFailure: false,
      });
      await assert.rejects(() => make().run(), /atom_failed/); // entry 1
      await assert.rejects(() => make().run(), /atom_failed/); // entry 2
      // Entry 3 exceeds cap 2: fail-loud, atom must not run again.
      await assert.rejects(() => make().run(), /phase_budget_exceeded/);
      let log = readLog(projectRoot);
      const exceeded = log.filter((e) => e.kind === 'budget_exceeded');
      assert.equal(exceeded.length, 1);
      assert.equal(exceeded[0].action, 'fail_loud');
      assert.equal(exceeded[0].source, 'phase_entries');
      assert.equal(log.filter((e) => e.kind === 'atom_run').length, 2);

      // Explicit override resets the counter (logged) and the phase
      // runs again — failing on the atom, not on the budget.
      await assert.rejects(() => make({ budget_override: 'tdd-green' }).run(), /atom_failed/);
      log = readLog(projectRoot);
      const overrides = log.filter((e) => e.kind === 'budget_override');
      assert.equal(overrides.length, 1);
      assert.equal(overrides[0].phase_id, 'tdd-green');
      assert.equal(log.filter((e) => e.kind === 'atom_run').length, 3);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('atom-reported turns over the cap stop a fail_loud phase', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22-turns-'));
    try {
      const changeId = 'chg-m22-turns';
      seedChange(projectRoot, changeId);
      const registry = mockRegistry(projectRoot, 'B3.status.transition',
        `export default async function run() {
           return { ok: true, usage: { input_tokens: 10, output_tokens: 5, turns: 99 } };
         }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 6, budget_action: 'fail_loud',
        atoms: [{ id: 'B3.status.transition' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      const executor = new WorkflowExecutor({
        workflow: WORKFLOW, phases, registry, projectRoot, changeId,
        input: { remote_available: true }, exitOnFailure: false,
      });
      await assert.rejects(() => executor.run(), /phase_budget_exceeded/);
      const exceeded = readLog(projectRoot).filter((e) => e.kind === 'budget_exceeded');
      assert.equal(exceeded.length, 1);
      assert.equal(exceeded[0].source, 'atom_reported_turns');
      assert.equal(exceeded[0].reported_turns, 99);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('J1 green-proof de-duplication (M22 #255)', () => {
  function git(cwd, args) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r;
  }

  function setupCell() {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22-j1-'));
    const marker = join(projectRoot, '..', `m22-j1-marker-${Date.now()}-${Math.random()}.txt`);
    const changeId = 'chg-m22-j1';
    git(projectRoot, ['init', '-q']);
    git(projectRoot, ['config', 'user.email', 'test@example.com']);
    git(projectRoot, ['config', 'user.name', 'Test']);
    writeFileSync(resolve(projectRoot, 'a.txt'), 'base\n', 'utf8');
    git(projectRoot, ['add', 'a.txt']);
    git(projectRoot, ['commit', '-qm', 'base']);
    // Dirty tracked file: sealed by the green proof.
    writeFileSync(resolve(projectRoot, 'a.txt'), 'changed\n', 'utf8');
    const changeRoot = resolve(projectRoot, 'specs', 'changes', changeId);
    mkdirSync(changeRoot, { recursive: true });
    const command = `node -e "require('fs').appendFileSync('${marker}','x')"`;
    writeFileSync(resolve(changeRoot, 'plan.md'),
      `# Plan\n\n## Verification Commands\n\n\`\`\`bash\n${command}\n\`\`\`\n`, 'utf8');
    return { projectRoot, marker, changeId, changeRoot, command };
  }

  function runAtom(script, args) {
    return spawnSync('python3', [script, ...args], { cwd: REPO_ROOT, encoding: 'utf8' });
  }

  function sealGreen(cell) {
    const r = runAtom('xflow/atoms/i6a_tdd_run.py', [
      '--project-root', cell.projectRoot, '--change-id', cell.changeId,
      '--phase', 'green', '--test-command', cell.command, '--expect', 'pass',
    ]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
  }

  function runJ1(cell) {
    const r = runAtom('xflow/atoms/j1_tests_run.py', [
      '--project-root', cell.projectRoot, '--change-id', cell.changeId,
    ]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(readFileSync(resolve(cell.changeRoot, 'verify_proof.json'), 'utf8'));
  }

  function markerRuns(cell) {
    return existsSync(cell.marker) ? readFileSync(cell.marker, 'utf8').length : 0;
  }

  test('identical command + sealed tree: J1 attests from green proof, no re-run', () => {
    const cell = setupCell();
    try {
      sealGreen(cell);
      assert.equal(markerRuns(cell), 1);
      const proof = runJ1(cell);
      assert.equal(proof.all_passed, true);
      assert.equal(proof.results[0].deduplicated, true);
      assert.equal(proof.results[0].deduplicated_from, 'i6a_green_proof');
      assert.equal(markerRuns(cell), 1, 'command must not run a second time');
    } finally {
      rmSync(cell.projectRoot, { recursive: true, force: true });
      rmSync(cell.marker, { force: true });
    }
  });

  test('tree drift after the seal: J1 re-runs for real', () => {
    const cell = setupCell();
    try {
      sealGreen(cell);
      writeFileSync(resolve(cell.projectRoot, 'a.txt'), 'drifted after seal\n', 'utf8');
      const proof = runJ1(cell);
      assert.equal(proof.all_passed, true);
      assert.equal(proof.results[0].deduplicated, undefined);
      assert.equal(markerRuns(cell), 2, 'drifted tree must re-run the command');
    } finally {
      rmSync(cell.projectRoot, { recursive: true, force: true });
      rmSync(cell.marker, { force: true });
    }
  });

  test('unsealed new file after the seal: J1 re-runs for real', () => {
    const cell = setupCell();
    try {
      sealGreen(cell);
      writeFileSync(resolve(cell.projectRoot, 'new-file.txt'), 'surprise\n', 'utf8');
      const proof = runJ1(cell);
      assert.equal(proof.results[0].deduplicated, undefined);
      assert.equal(markerRuns(cell), 2);
    } finally {
      rmSync(cell.projectRoot, { recursive: true, force: true });
      rmSync(cell.marker, { force: true });
    }
  });
});

describe('M22 slice 2 edge audit (#257)', () => {
  const failPhases = (cap) => [{
    id: 'tdd-green', label: 'green', required: true,
    turn_budget: cap, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }],
    gate: { type: 'skip', on_fail: 'stop' },
  }];
  const failRegistry = (root) => mockRegistry(root, 'I6a.tdd.run',
    `export default async function run() { return { ok: false, error: 'still red' }; }`);
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });

  test('override does not reset an under-cap phase', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s2-undercap-'));
    try {
      const changeId = 'chg-m22s2-undercap';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      const phases = failPhases(3);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /atom_failed/);
      // Prior = 1 < cap 3: a bare override must not re-arm the counter.
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, phases, registry, { budget_override: true }).run(),
        /atom_failed/);
      const log = readLog(projectRoot);
      assert.equal(log.filter((e) => e.kind === 'budget_override').length, 0);
      // Counting continued: entry 3 still runs, entry 4 fail-louds.
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /atom_failed/);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('fail-loud stop burns no entry: counter freezes at cap', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s2-freeze-'));
    try {
      const changeId = 'chg-m22s2-freeze';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      const phases = failPhases(1);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /atom_failed/);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /phase_budget_exceeded/);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /phase_budget_exceeded/);
      const exceeded = readLog(projectRoot).filter((e) => e.kind === 'budget_exceeded');
      assert.deepEqual(exceeded.map((e) => e.phase_attempt), [2, 2],
        'repeated resumes against the stop report the same attempt');
      const state = JSON.parse(readFileSync(
        resolve(projectRoot, '.as-xflow', 'workflow-state.json'), 'utf8'));
      assert.equal(state.phase_attempts['tdd-green'], 1, 'counter stays at cap');
      // Override still resets from the frozen counter.
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, phases, registry, { budget_override: 'tdd-green' }).run(),
        /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('corrupt phase_attempts values do not misfire the cap', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s2-corrupt-'));
    try {
      const changeId = 'chg-m22s2-corrupt';
      seedChange(projectRoot, changeId);
      const registry = mockRegistry(projectRoot, 'B3.status.transition',
        `export default async function run() { return { ok: true }; }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 6, budget_action: 'fail_loud',
        atoms: [{ id: 'B3.status.transition' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      // Legacy/hand-edited state: string counter ("2" + 1 === "21"
      // used to fail-loud execute on its first real entry).
      const stateDir = resolve(projectRoot, '.as-xflow');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(resolve(stateDir, 'workflow-state.json'), JSON.stringify({
        workflow: WORKFLOW.name, change_id: changeId,
        completed_phases: [], last_completed_phase: null,
        phase_attempts: { execute: '2' },
      }), 'utf8');
      await makeExecutor(projectRoot, changeId, phases, registry).run();
      const state = JSON.parse(readFileSync(
        resolve(stateDir, 'workflow-state.json'), 'utf8'));
      assert.equal(state.phase_attempts.execute, 1);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('J1 in a non-git project: unsealed new file re-runs, unchanged tree dedups', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s2-j1nogit-'));
    const marker = join(projectRoot, '..', `m22s2-j1-marker-${Date.now()}-${Math.random()}.txt`);
    try {
      const changeId = 'chg-m22s2-j1nogit';
      const changeRoot = resolve(projectRoot, 'specs', 'changes', changeId);
      mkdirSync(changeRoot, { recursive: true });
      writeFileSync(resolve(projectRoot, 'a.txt'), 'base\n', 'utf8');
      const command = `node -e "require('fs').appendFileSync('${marker}','x')"`;
      writeFileSync(resolve(changeRoot, 'plan.md'),
        `# Plan\n\n## Verification Commands\n\n\`\`\`bash\n${command}\n\`\`\`\n`, 'utf8');
      const seal = spawnSync('python3', ['xflow/atoms/i6a_tdd_run.py',
        '--project-root', projectRoot, '--change-id', changeId,
        '--phase', 'green', '--test-command', command, '--expect', 'pass'],
        { cwd: REPO_ROOT, encoding: 'utf8' });
      assert.equal(seal.status, 0, seal.stderr || seal.stdout);
      const runJ1 = () => {
        const r = spawnSync('python3', ['xflow/atoms/j1_tests_run.py',
          '--project-root', projectRoot, '--change-id', changeId],
          { cwd: REPO_ROOT, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr || r.stdout);
        return JSON.parse(readFileSync(resolve(changeRoot, 'verify_proof.json'), 'utf8'));
      };
      const markerRuns = () => (existsSync(marker) ? readFileSync(marker, 'utf8').length : 0);
      assert.equal(markerRuns(), 1);
      // Unchanged non-git tree still dedups.
      assert.equal(runJ1().results[0].deduplicated, true);
      assert.equal(markerRuns(), 1);
      // A new unsealed file after the seal must re-run for real —
      // git status is unavailable here, so this needs the walk.
      writeFileSync(resolve(projectRoot, 'new-module.txt'), 'surprise\n', 'utf8');
      assert.equal(runJ1().results[0].deduplicated, undefined);
      assert.equal(markerRuns(), 2);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(marker, { force: true });
    }
  });

  test('CLI --budget-override=<phase> equals form reaches the executor', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s2-cli-'));
    try {
      const changeId = 'chg-m22s2-cli';
      seedChange(projectRoot, changeId);
      const workflowPath = resolve(projectRoot, 'wf.yaml');
      writeFileSync(workflowPath, `name: m22s2-cli
version: 1
track: lite
requires:
  gh: false
phases:
  - id: execute
    label: "Execute"
    catalog_ref: 22
    required: true
    turn_budget: 1
    budget_action: fail_loud
    atoms:
      - id: B3.status.transition
        with:
          to_stage: "execute"
    gate:
      type: human
`, 'utf8');
      const runCli = (extra) => spawnSync('node',
        ['bin/evalid.js', 'workflow', 'run', workflowPath,
          '--project-root', projectRoot, '--change-id', changeId, ...extra],
        { cwd: REPO_ROOT, encoding: 'utf8' });
      const first = runCli([]);
      assert.notEqual(first.status, 0, 'human gate stops entry 1');
      assert.doesNotMatch(`${first.stdout}\n${first.stderr}`, /phase_budget_exceeded/);
      const second = runCli([]);
      assert.match(`${second.stdout}\n${second.stderr}`, /phase_budget_exceeded/,
        'entry 2 exceeds cap 1');
      const third = runCli(['--budget-override=execute']);
      assert.doesNotMatch(`${third.stdout}\n${third.stderr}`, /phase_budget_exceeded/,
        'equals-form override resets and reaches the human gate again');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 3 edge audit (#259)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const readState = (root) => JSON.parse(readFileSync(
    resolve(root, '.as-xflow', 'workflow-state.json'), 'utf8'));

  test('precondition failure burns no entry and never masks as budget stop', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s3-precond-'));
    try {
      const changeId = 'chg-m22s3-precond';
      seedChange(projectRoot, changeId);
      const registry = mockRegistry(projectRoot, 'B3.status.transition',
        `export default async function run() { return { ok: true }; }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 2, budget_action: 'fail_loud',
        preconditions: [{ phase_artifact: 'specs/changes/${change_id}/missing.md', predicate: 'exists' }],
        atoms: [{ id: 'B3.status.transition' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      // Three resumes against the failing precondition (cap 2): every
      // stop is precondition_failed, never phase_budget_exceeded.
      for (let i = 0; i < 3; i += 1) {
        await assert.rejects(
          () => makeExecutor(projectRoot, changeId, phases, registry).run(),
          /precondition_failed/);
      }
      assert.equal(
        existsSync(resolve(projectRoot, '.as-xflow', 'workflow-state.json')), false,
        'no entry was persisted for a phase that was never entered');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('corrupt state file stops loud instead of silently resetting counters', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s3-corrupt-'));
    try {
      const changeId = 'chg-m22s3-corrupt';
      seedChange(projectRoot, changeId);
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: false, error: 'still red' }; }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 1, budget_action: 'fail_loud',
        atoms: [{ id: 'I6a.tdd.run' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, phases, registry).run(), /atom_failed/);
      assert.equal(readState(projectRoot).phase_attempts.execute, 1);
      // Simulate a crash mid-write: truncated JSON at the cap.
      const stateFile = resolve(projectRoot, '.as-xflow', 'workflow-state.json');
      const raw = readFileSync(stateFile, 'utf8');
      writeFileSync(stateFile, raw.slice(0, Math.floor(raw.length / 2)), 'utf8');
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, phases, registry).run(),
        /workflow_state_corrupt/);
      // Atom did not re-run under a silently reset counter.
      assert.equal(readLog(projectRoot).filter((e) => e.kind === 'atom_run').length, 1);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('concurrent run in one project is locked out; stale lock is taken over', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s3-lock-'));
    try {
      const changeId = 'chg-m22s3-lock';
      seedChange(projectRoot, changeId);
      const marker = resolve(projectRoot, 'marker.txt');
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `import { appendFileSync } from 'node:fs';
         export default async function run() {
           appendFileSync('${marker}', 'x');
           await new Promise((r) => setTimeout(r, 300));
           return { ok: false, error: 'still red' };
         }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 1, budget_action: 'fail_loud',
        atoms: [{ id: 'I6a.tdd.run' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      const results = await Promise.allSettled([
        makeExecutor(projectRoot, changeId, phases, registry).run(),
        makeExecutor(projectRoot, changeId, phases, registry).run(),
      ]);
      const reasons = results.map((r) => (r.status === 'rejected' ? r.reason.message : 'ok'));
      assert.equal(reasons.filter((m) => /atom_failed/.test(m)).length, 1);
      assert.equal(reasons.filter((m) => /workflow_run_locked/.test(m)).length, 1);
      assert.equal(readFileSync(marker, 'utf8').length, 1, 'atom ran once under cap 1');
      assert.equal(readState(projectRoot).phase_attempts.execute, 1);
      // Lock released after the run; a stale lock (dead pid) left by a
      // killed driver is taken over instead of bricking resume.
      const lockFile = resolve(projectRoot, '.as-xflow', 'workflow.lock');
      assert.equal(existsSync(lockFile), false, 'lock released on exit');
      writeFileSync(lockFile, JSON.stringify({
        pid: 999999, run_id: 'wf_dead', started_at: '2026-01-01T00:00:00Z',
      }), 'utf8');
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, phases, registry,
          { budget_override: 'execute' }).run(),
        /atom_failed/, 'stale lock taken over, run proceeds');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('atom-reported turns without token counts still enforce the cap', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s3-turns-'));
    try {
      const changeId = 'chg-m22s3-turns';
      seedChange(projectRoot, changeId);
      const registry = mockRegistry(projectRoot, 'B3.status.transition',
        `export default async function run() {
           return { ok: true, usage: { turns: 99 } };
         }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 6, budget_action: 'fail_loud',
        atoms: [{ id: 'B3.status.transition' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, phases, registry).run(),
        /phase_budget_exceeded/);
      const exceeded = readLog(projectRoot).filter((e) => e.kind === 'budget_exceeded');
      assert.equal(exceeded.length, 1);
      assert.equal(exceeded[0].source, 'atom_reported_turns');
      assert.equal(exceeded[0].reported_turns, 99);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 4 edge audit (#261)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const readState = (root) => JSON.parse(readFileSync(
    resolve(root, '.as-xflow', 'workflow-state.json'), 'utf8'));
  const execPhases = (cap, gate = { type: 'skip', on_fail: 'stop' }) => [{
    id: 'execute', label: 'execute', required: true,
    turn_budget: cap, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }],
    gate,
  }];
  const failRegistry = (root) => mockRegistry(root, 'I6a.tdd.run',
    `export default async function run() { return { ok: false, error: 'still red' }; }`);

  test('rerun preparation preserves budget counters', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s4-rerun-'));
    try {
      const changeId = 'chg-m22s4-rerun';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      const phases = execPhases(1);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /atom_failed/);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /phase_budget_exceeded/);
      // A rerun is an explicit re-entry that burns budget, not a
      // counter reset: at cap it still fail-louds until override.
      prepareWorkflowRerun({ workflow: WORKFLOW, phases, projectRoot, changeId, phaseId: 'execute' });
      assert.equal(readState(projectRoot).phase_attempts.execute, 1);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /phase_budget_exceeded/);
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, phases, registry, { budget_override: 'execute' }).run(),
        /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('workflow-state round-trip preserves executor fields; corrupt state fails loud', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s4-wsstate-'));
    try {
      const stateDir = resolve(projectRoot, '.as-xflow');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(resolve(stateDir, 'workflow-state.json'), JSON.stringify({
        change_id: 'chg-x', phase_attempts: { execute: 6 },
        last_completed_phase: 'plan', rerun: { phase_id: 'execute' },
      }), 'utf8');
      saveWorkflowState(projectRoot, loadWorkflowState(projectRoot, { changeId: 'chg-x' }));
      const after = readState(projectRoot);
      assert.deepEqual(after.phase_attempts, { execute: 6 });
      assert.deepEqual(after.rerun, { phase_id: 'execute' });
      writeFileSync(resolve(stateDir, 'workflow-state.json'), '[]', 'utf8');
      assert.throws(() => loadWorkflowState(projectRoot), /workflow_state_corrupt/);
      assert.throws(
        () => prepareWorkflowRerun({
          workflow: WORKFLOW, phases: execPhases(1), projectRoot, changeId: 'chg-x', phaseId: 'execute',
        }),
        /workflow_state_corrupt/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('non-object state JSON and deleted status.json do not reset counters', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s4-state-'));
    try {
      const changeId = 'chg-m22s4-state';
      const changeRoot = seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      const phases = execPhases(1);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /atom_failed/);
      // Deleting status.json alone must not reset the cap counter.
      rmSync(resolve(changeRoot, 'status.json'));
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /phase_budget_exceeded/);
      // Valid-JSON non-objects are corrupt, not a fresh start.
      for (const raw of ['[]', '123', 'null']) {
        writeFileSync(resolve(projectRoot, '.as-xflow', 'workflow-state.json'), raw, 'utf8');
        await assert.rejects(
          () => makeExecutor(projectRoot, changeId, phases, registry).run(),
          /workflow_state_corrupt/);
      }
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('human gate approval is scoped to its change', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s4-gate-'));
    try {
      seedChange(projectRoot, 'chg-a');
      seedChange(projectRoot, 'chg-b');
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true }; }`);
      const phases = execPhases(6, { type: 'human', on_fail: 'stop' });
      await assert.rejects(() => makeExecutor(projectRoot, 'chg-a', phases, registry).run(), /gate_failed/);
      const gateFile = resolve(projectRoot, '.as-xflow', 'pending-gates', 'execute.json');
      const gate = JSON.parse(readFileSync(gateFile, 'utf8'));
      assert.equal(gate.change_id, 'chg-a');
      gate.status = 'approved';
      writeFileSync(gateFile, JSON.stringify(gate), 'utf8');
      await makeExecutor(projectRoot, 'chg-a', phases, registry).run();
      // The next change in the same project pauses again instead of
      // inheriting chg-a's approval.
      await assert.rejects(() => makeExecutor(projectRoot, 'chg-b', phases, registry).run(), /gate_failed/);
      assert.equal(JSON.parse(readFileSync(gateFile, 'utf8')).change_id, 'chg-b');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('usage containers merge; malformed values are ignored, not coerced', () => {
    assert.equal(extractTokenUsage({ tokens: 1, usage: { turns: 99 } }).turns, 99);
    assert.equal(extractTokenUsage({ usage: { turns: '' } }), null);
    assert.equal(extractTokenUsage({ usage: { turns: [99] } }), null);
    assert.equal(extractTokenUsage({ usage: { turns: true } }), null);
    assert.equal(extractTokenUsage({ usage: { turns: '99' } }).turns, 99);
    assert.equal(extractTokenUsage({ usage: { turns: -5 } }), null);
  });

  test('gate atom turns are checked and land in the ledger', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s4-gateturns-'));
    try {
      const changeId = 'chg-m22s4-gateturns';
      seedChange(projectRoot, changeId);
      const mockDir = resolve(projectRoot, 'mock-atoms');
      mkdirSync(mockDir, { recursive: true });
      writeFileSync(resolve(mockDir, 'a.mjs'),
        `export default async function run() { return { ok: true }; }`, 'utf8');
      writeFileSync(resolve(mockDir, 'g.mjs'),
        `export default async function run() { return { ok: true, usage: { turns: 99 } }; }`, 'utf8');
      const registry = { atoms: {
        'I6a.tdd.run': { track: 'lite', type: 'js', module: resolve(mockDir, 'a.mjs') },
        'G.test': { track: 'lite', type: 'js', module: resolve(mockDir, 'g.mjs') },
      } };
      const phases = execPhases(6, { type: 'deterministic', atom: 'G.test', on_fail: 'stop' });
      await assert.rejects(() => makeExecutor(projectRoot, changeId, phases, registry).run(), /phase_budget_exceeded/);
      const ledger = readFileSync(
        resolve(projectRoot, '.as-xflow', 'phase-cost-ledger.jsonl'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(ledger.at(-1).turns, 99, 'turns-only report reaches the ledger');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('unknown override phase names warn; mixed bare+named flags apply to all', async () => {
    assert.deepEqual(
      budgetOverrideUnknownPhases({ budget_override: 'excute' }, ['execute']), ['excute']);
    assert.deepEqual(
      budgetOverrideUnknownPhases({ budget_override: '' }, ['execute']), ['']);
    assert.deepEqual(
      budgetOverrideUnknownPhases({ budget_override: 'execute' }, ['execute']), []);
    assert.equal(budgetOverrideApplies({ budget_override: [true, 'execute'] }, 'verify'), true);
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s4-unknown-'));
    try {
      const changeId = 'chg-m22s4-unknown';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(1), registry,
          { budget_override: 'excute' }).run(),
        /atom_failed/);
      const unknown = readLog(projectRoot).filter((e) => e.kind === 'budget_override_unknown');
      assert.equal(unknown.length, 1);
      assert.deepEqual(unknown[0].unknown_phases, ['excute']);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 5 alias/reporting audit (#263)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const execPhases = (cap, action = 'fail_loud') => [{
    id: 'execute', label: 'execute', required: true,
    turn_budget: cap, budget_action: action,
    atoms: [{ id: 'I6a.tdd.run' }],
    gate: { type: 'skip', on_fail: 'stop' },
  }];
  const failRegistry = (root) => mockRegistry(root, 'I6a.tdd.run',
    `export default async function run() { return { ok: false, error: 'still red' }; }`);

  test('raising a cap mid-change stops loud instead of bypassing fail-loud', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s5-capedit-'));
    try {
      const changeId = 'chg-m22s5-capedit';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /atom_failed/);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /phase_budget_exceeded/);
      // The structural manifest digest never covered turn_budget:
      // cap 1 -> 99 (or fail_loud -> auto_advance) used to resume
      // straight past the stop. The budget-policy digest catches it.
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(99), registry).run(),
        /workflow_integrity_mismatch/);
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(1, 'auto_advance'), registry).run(),
        /workflow_integrity_mismatch/);
      // Deleting status.json no longer skips the integrity check.
      rmSync(resolve(projectRoot, 'specs', 'changes', changeId, 'status.json'));
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(99), registry).run(),
        /workflow_integrity_mismatch/);
      // Unchanged workflow still resumes against the cap as before.
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('deleting workflow-state.json or switching changes restores mirror counters', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s5-mirror-'));
    try {
      seedChange(projectRoot, 'chg-a');
      seedChange(projectRoot, 'chg-b');
      const registry = failRegistry(projectRoot);
      const phases = execPhases(1);
      await assert.rejects(() => makeExecutor(projectRoot, 'chg-a', phases, registry).run(), /atom_failed/);
      await assert.rejects(() => makeExecutor(projectRoot, 'chg-a', phases, registry).run(), /phase_budget_exceeded/);
      // Symmetric half of slice 4: deleting the global state file
      // alone must not reset counters the status mirror still holds.
      rmSync(resolve(projectRoot, '.as-xflow', 'workflow-state.json'));
      await assert.rejects(() => makeExecutor(projectRoot, 'chg-a', phases, registry).run(), /phase_budget_exceeded/);
      // Switching A -> B -> A must not reset A either.
      await assert.rejects(() => makeExecutor(projectRoot, 'chg-b', phases, registry).run(), /atom_failed/);
      await assert.rejects(() => makeExecutor(projectRoot, 'chg-a', phases, registry).run(), /phase_budget_exceeded/);
      // Explicit override still resets on the record.
      await assert.rejects(
        () => makeExecutor(projectRoot, 'chg-a', phases, registry, { budget_override: 'execute' }).run(),
        /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('python atom exit code is authoritative; log lines do not drop turns', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s5-py-'));
    try {
      seedChange(projectRoot, 'chg-py1');
      seedChange(projectRoot, 'chg-py2');
      writeFileSync(resolve(projectRoot, 'pyatom.py'),
        'import json, sys\nprint(json.dumps({"ok": True, "turns": 99}))\nsys.exit(1)\n', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
      // Non-zero exit + {"ok":true} used to complete the phase.
      await assert.rejects(
        () => makeExecutor(projectRoot, 'chg-py1', execPhases(6), registry).run(),
        /atom_failed/);
      writeFileSync(resolve(projectRoot, 'pyatom.py'),
        'import json\nprint("[INFO] working")\nprint(json.dumps({"ok": True, "turns": 99}))\n', 'utf8');
      // Log line before the JSON report used to drop reported turns.
      await assert.rejects(
        () => makeExecutor(projectRoot, 'chg-py2', execPhases(6), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('change ids with path separators are rejected', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s5-trav-'));
    try {
      const registry = failRegistry(projectRoot);
      for (const bad of ['../escape', '..', '.', 'a/b', 'a\\b']) {
        assert.throws(
          () => makeExecutor(projectRoot, bad, execPhases(1), registry),
          /invalid change_id/, `change_id ${JSON.stringify(bad)} rejected`);
      }
      assert.equal(existsSync(resolve(projectRoot, 'specs', 'escape')), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 6 counter-alias audit (#265)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const execPhases = (cap, id = 'execute') => [{
    id, label: id, required: true,
    turn_budget: cap, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }],
    gate: { type: 'skip', on_fail: 'stop' },
  }];
  const failRegistry = (root) => mockRegistry(root, 'I6a.tdd.run',
    `export default async function run() { return { ok: false, error: 'still red' }; }`);

  test('editing one counter file down does not refund entries (mirror max-merge)', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s6-maxmerge-'));
    try {
      const changeId = 'chg-m22s6-maxmerge';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /atom_failed/);
      // Mirror still holds execute=1; hand-editing the state
      // counter back to 0 used to re-run the atom past the cap.
      const stateFile = resolve(projectRoot, '.as-xflow', 'workflow-state.json');
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      state.phase_attempts.execute = 0;
      writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /phase_budget_exceeded/);
      // Symmetric: editing the mirror down leaves the state value.
      const statusFile = resolve(projectRoot, 'specs', 'changes', changeId, 'status.json');
      const status = JSON.parse(readFileSync(statusFile, 'utf8'));
      status.phase_attempts.execute = 0;
      writeFileSync(statusFile, JSON.stringify(status, null, 2), 'utf8');
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /phase_budget_exceeded/);
      // Explicit override still resets on the record.
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(1), registry, { budget_override: 'execute' }).run(),
        /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('a phase id of __proto__ persists its counter and hits the cap', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s6-proto-'));
    try {
      const changeId = 'chg-m22s6-proto';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1, '__proto__'), registry).run(), /atom_failed/);
      const state = JSON.parse(readFileSync(
        resolve(projectRoot, '.as-xflow', 'workflow-state.json'), 'utf8'));
      assert.equal(state.phase_attempts['__proto__'], 1, 'counter persisted as own property');
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1, '__proto__'), registry).run(), /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('duplicate phase ids are rejected by executor and loader', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s6-dup-'));
    try {
      const changeId = 'chg-m22s6-dup';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      const phases = [...execPhases(1), ...execPhases(1)];
      assert.throws(() => makeExecutor(projectRoot, changeId, phases, registry), /duplicate phase id/);
      const yamlFile = resolve(projectRoot, 'dup.yaml');
      writeFileSync(yamlFile, [
        'name: dup', 'version: 1', 'track: lite', 'requires: {}', 'phases:',
        '  - id: execute', '    label: a', '    required: true', '    atoms: []',
        '  - id: execute', '    label: b', '    required: true', '    atoms: []', '',
      ].join('\n'), 'utf8');
      assert.throws(() => loadWorkflow(yamlFile, { skipRuntimeChecks: true }), /Duplicate phase id "execute"/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 7 counter/reporting audit (#267)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const execPhases = (cap, id = 'execute') => [{
    id, label: id, required: true,
    turn_budget: cap, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }],
    gate: { type: 'skip', on_fail: 'stop' },
  }];
  const failRegistry = (root) => mockRegistry(root, 'I6a.tdd.run',
    `export default async function run() { return { ok: false, error: 'still red' }; }`);
  const editState = (root, fn) => {
    const stateFile = resolve(root, '.as-xflow', 'workflow-state.json');
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    fn(state);
    writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
  };

  test('state without change_id still merges mirror counters (no refund)', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s7-nochg-'));
    try {
      const changeId = 'chg-m22s7-nochg';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /atom_failed/);
      // Deleting change_id used to skip the mirror max-merge, so
      // lowering the counter in the same file refunded the entry.
      editState(projectRoot, (s) => { delete s.change_id; s.phase_attempts.execute = 0; });
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /phase_budget_exceeded/);
      // Symmetric carry-over: status.json gone, change_id absent,
      // counter intact — the counter must still carry over.
      const changeRoot = resolve(projectRoot, 'specs', 'changes', changeId);
      rmSync(resolve(changeRoot, 'status.json'));
      editState(projectRoot, (s) => { delete s.change_id; s.phase_attempts.execute = 1; });
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('deleting the state integrity stamp does not launder a cap raise', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s7-stamp-'));
    try {
      const changeId = 'chg-m22s7-stamp';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /atom_failed/);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /phase_budget_exceeded/);
      // Cap raised 1 -> 99 with the state stamp deleted: the
      // mirror stamp still carries the old policy and must stop it.
      editState(projectRoot, (s) => { delete s.workflow_integrity; });
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(99), registry).run(), /workflow_integrity_mismatch/);
      // The sanctioned path stays open: rerun preparation clears
      // the stamp with a rerun marker and re-entry burns budget.
      prepareWorkflowRerun({ workflow: WORKFLOW, phases: execPhases(99), projectRoot, changeId, phaseId: 'execute' });
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(99), registry).run(), /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('reported turns take the max across containers and aliases', () => {
    assert.equal(extractTokenUsage({ turns: 0, usage: { turns: 999 } }).turns, 999);
    assert.equal(extractTokenUsage({ turns: 0, turn_count: 999 }).turns, 999);
    assert.equal(extractTokenUsage({ usage: { turns: 3 }, metrics: { turnCount: 7 } }).turns, 7);
    assert.equal(extractTokenUsage({ turns: 5 }).turns, 5);
  });

  test('python atom pretty-printed JSON after log lines keeps reported turns', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s7-py-'));
    try {
      const changeId = 'chg-m22s7-py';
      seedChange(projectRoot, changeId);
      writeFileSync(resolve(projectRoot, 'pyatom.py'),
        'import json\nprint("[INFO] working")\nprint(json.dumps({"ok": True, "turns": 99}, indent=2))\n', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(6), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 8 audit (#269)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const execPhases = (cap) => [{
    id: 'execute', label: 'execute', required: true,
    turn_budget: cap, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }],
    gate: { type: 'skip', on_fail: 'stop' },
  }];
  const failRegistry = (root) => mockRegistry(root, 'I6a.tdd.run',
    `export default async function run() { return { ok: false, error: 'still red' }; }`);

  test('mirror without change_id still merges counters (path-attributed)', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s8-mirror-'));
    try {
      const changeId = 'chg-m22s8-mirror';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /atom_failed/);
      // Deleting the mirror's change_id plus lowering the state
      // counter used to refund the capped entry.
      const stateFile = resolve(projectRoot, '.as-xflow', 'workflow-state.json');
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      state.phase_attempts.execute = 0;
      writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
      const statusFile = resolve(projectRoot, 'specs', 'changes', changeId, 'status.json');
      const status = JSON.parse(readFileSync(statusFile, 'utf8'));
      delete status.change_id;
      writeFileSync(statusFile, JSON.stringify(status, null, 2), 'utf8');
      await assert.rejects(() => makeExecutor(projectRoot, changeId, execPhases(1), registry).run(), /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('budget override array entries comma-split and trim like the string form', () => {
    assert.equal(budgetOverrideApplies({ budget_override: ['execute,verify'] }, 'execute'), true);
    assert.equal(budgetOverrideApplies({ budget_override: ['execute,verify', 'plan'] }, 'verify'), true);
    assert.equal(budgetOverrideApplies({ budget_override: [' execute '] }, 'execute'), true);
    assert.equal(budgetOverrideApplies({ budget_override: 'true,verify' }, 'execute'), true);
    assert.equal(budgetOverrideApplies({ budget_override: ['plan'] }, 'execute'), false);
    assert.deepEqual(budgetOverrideUnknownPhases({ budget_override: ['execute,verify'] }, ['execute', 'verify']), []);
  });

  test('phase ids with path separators are rejected', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s8-phaseid-'));
    try {
      const changeId = 'chg-m22s8-phaseid';
      seedChange(projectRoot, changeId);
      const registry = failRegistry(projectRoot);
      assert.throws(
        () => makeExecutor(projectRoot, changeId,
          [{ id: '../../escape', label: 'x', required: true, atoms: [], gate: { type: 'human' } }], registry),
        /invalid phase id/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('python atom trailing JSON log line does not shadow reported turns', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s8-py-'));
    try {
      const changeId = 'chg-m22s8-py';
      seedChange(projectRoot, changeId);
      writeFileSync(resolve(projectRoot, 'pyatom.py'),
        'print(\'{"ok": true, "turns": 99}\')\nprint(\'{"ok": true}\')\n', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(6), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('python atom pretty JSON before a long log tail keeps reported turns', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s8-py2-'));
    try {
      const changeId = 'chg-m22s8-py2';
      seedChange(projectRoot, changeId);
      writeFileSync(resolve(projectRoot, 'pyatom.py'),
        'import json\nprint(json.dumps({"ok": True, "turns": 99}, indent=2))\n'
        + 'for i in range(600): print(f"log {i}")\n', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(6), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // J1 dedupe vs drift git status cannot see.
  function git(cwd, args) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r;
  }
  function setupCell(beforeCommit) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s8-j1-'));
    const marker = join(projectRoot, '..', `m22s8-marker-${Date.now()}-${Math.random()}.txt`);
    const changeId = 'chg-m22s8-j1';
    git(projectRoot, ['init', '-q']);
    git(projectRoot, ['config', 'user.email', 'test@example.com']);
    git(projectRoot, ['config', 'user.name', 'Test']);
    writeFileSync(resolve(projectRoot, 'a.txt'), 'base\n', 'utf8');
    if (beforeCommit) beforeCommit(projectRoot);
    git(projectRoot, ['add', '-A']);
    git(projectRoot, ['commit', '-qm', 'base']);
    writeFileSync(resolve(projectRoot, 'a.txt'), 'changed\n', 'utf8');
    const changeRoot = resolve(projectRoot, 'specs', 'changes', changeId);
    mkdirSync(changeRoot, { recursive: true });
    const command = `node -e "require('fs').appendFileSync('${marker}','x')"`;
    writeFileSync(resolve(changeRoot, 'plan.md'),
      `# Plan\n\n## Verification Commands\n\n\`\`\`bash\n${command}\n\`\`\`\n`, 'utf8');
    return { projectRoot, marker, changeId, changeRoot, command };
  }
  function sealAndRunJ1(cell, mutate) {
    const seal = spawnSync('python3', ['xflow/atoms/i6a_tdd_run.py',
      '--project-root', cell.projectRoot, '--change-id', cell.changeId,
      '--phase', 'green', '--test-command', cell.command, '--expect', 'pass'],
    { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(seal.status, 0, seal.stderr || seal.stdout);
    if (mutate) mutate(cell);
    const r = spawnSync('python3', ['xflow/atoms/j1_tests_run.py',
      '--project-root', cell.projectRoot, '--change-id', cell.changeId],
    { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(readFileSync(resolve(cell.changeRoot, 'verify_proof.json'), 'utf8'));
  }
  const markerRuns = (cell) => (existsSync(cell.marker) ? readFileSync(cell.marker, 'utf8').length : 0);
  function j1Case(beforeCommit, mutate, expectDeduped) {
    const cell = setupCell(beforeCommit);
    try {
      const proof = sealAndRunJ1(cell, mutate);
      assert.equal(proof.results[0].deduplicated === true, expectDeduped);
      assert.equal(markerRuns(cell), expectDeduped ? 1 : 2);
    } finally {
      rmSync(cell.projectRoot, { recursive: true, force: true });
      rmSync(cell.marker, { force: true });
    }
  }

  test('J1: gitignored file created or edited after the seal re-runs', () => {
    j1Case(
      (root) => writeFileSync(resolve(root, '.gitignore'), 'ignored.txt\n', 'utf8'),
      (cell) => writeFileSync(resolve(cell.projectRoot, 'ignored.txt'), 'new\n', 'utf8'),
      false);
    j1Case(
      (root) => {
        writeFileSync(resolve(root, '.gitignore'), 'ignored.txt\n', 'utf8');
        writeFileSync(resolve(root, 'ignored.txt'), 'v1\n', 'utf8');
      },
      (cell) => writeFileSync(resolve(cell.projectRoot, 'ignored.txt'), 'v2 changed\n', 'utf8'),
      false);
    // Unchanged ignored file: dedupe still fires.
    j1Case(
      (root) => {
        writeFileSync(resolve(root, '.gitignore'), 'ignored.txt\n', 'utf8');
        writeFileSync(resolve(root, 'ignored.txt'), 'v1\n', 'utf8');
      },
      null,
      true);
  });

  test('J1: info/exclude-hidden and assume-unchanged drift re-runs', () => {
    j1Case(null, (cell) => {
      writeFileSync(resolve(cell.projectRoot, '.git', 'info', 'exclude'), 'hidden.txt\n', 'utf8');
      writeFileSync(resolve(cell.projectRoot, 'hidden.txt'), 'surprise\n', 'utf8');
    }, false);
    j1Case(
      (root) => writeFileSync(resolve(root, 'b.txt'), 'b base\n', 'utf8'),
      (cell) => {
        git(cell.projectRoot, ['update-index', '--assume-unchanged', 'b.txt']);
        writeFileSync(resolve(cell.projectRoot, 'b.txt'), 'b edited\n', 'utf8');
      },
      false);
    j1Case(
      (root) => writeFileSync(resolve(root, 'b.txt'), 'b base\n', 'utf8'),
      (cell) => {
        git(cell.projectRoot, ['update-index', '--skip-worktree', 'b.txt']);
        writeFileSync(resolve(cell.projectRoot, 'b.txt'), 'b edited\n', 'utf8');
      },
      false);
  });

  test('J1: non-ASCII sealed filename still dedupes on an identical tree', () => {
    const cell = setupCell((root) => writeFileSync(resolve(root, 'café.txt'), 'base\n', 'utf8'));
    try {
      writeFileSync(resolve(cell.projectRoot, 'café.txt'), 'changed\n', 'utf8');
      const proof = sealAndRunJ1(cell, null);
      assert.equal(proof.results[0].deduplicated, true);
      assert.equal(markerRuns(cell), 1);
    } finally {
      rmSync(cell.projectRoot, { recursive: true, force: true });
      rmSync(cell.marker, { force: true });
    }
  });
});

describe('M22 slice 9 audit (#271)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const execPhases = (cap) => [{
    id: 'execute', label: 'execute', required: true,
    turn_budget: cap, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }],
    gate: { type: 'skip', on_fail: 'stop' },
  }];
  const failRegistry = (root) => mockRegistry(root, 'I6a.tdd.run',
    `export default async function run() { return { ok: false, error: 'still red' }; }`);

  test('non-finite persisted counter does not refund the cap', async () => {
    // Mirror-only: counter 1e400 (valid JSON, parses to Infinity),
    // state file deleted. Sanitizing Infinity to 0 refunded entry.
    const rootA = mkdtempSync(join(tmpdir(), 'evalid-m22s9-inf-mirror-'));
    try {
      const changeId = 'chg-m22s9-inf-mirror';
      seedChange(rootA, changeId);
      writeFileSync(resolve(rootA, 'specs', 'changes', changeId, 'status.json'),
        `{"change_id":"${changeId}","status":"active","phase_attempts":{"execute":1e400}}`, 'utf8');
      await assert.rejects(
        () => makeExecutor(rootA, changeId, execPhases(1), failRegistry(rootA)).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(rootA, { recursive: true, force: true });
    }
    // State-only: status.json deleted, state counter 1e400.
    const rootB = mkdtempSync(join(tmpdir(), 'evalid-m22s9-inf-state-'));
    try {
      const changeId = 'chg-m22s9-inf-state';
      seedChange(rootB, changeId);
      rmSync(resolve(rootB, 'specs', 'changes', changeId, 'status.json'));
      mkdirSync(resolve(rootB, '.as-xflow'), { recursive: true });
      writeFileSync(resolve(rootB, '.as-xflow', 'workflow-state.json'),
        `{"change_id":"${changeId}","phase_attempts":{"execute":1e400}}`, 'utf8');
      await assert.rejects(
        () => makeExecutor(rootB, changeId, execPhases(1), failRegistry(rootB)).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(rootB, { recursive: true, force: true });
    }
  });

  test('reported turns: non-finite, sign/exponent strings, wrappers, arrays', async () => {
    assert.ok(extractTokenUsage({ turns: Infinity }).turns > 1);
    assert.ok(extractTokenUsage(JSON.parse('{"turns":1e400}')).turns > 1);
    assert.equal(extractTokenUsage({ turns: '+99' }).turns, 99);
    assert.equal(extractTokenUsage({ turns: '1e2' }).turns, 100);
    assert.equal(extractTokenUsage({ data: { turns: 99 } }).turns, 99);
    assert.equal(extractTokenUsage({ result: { turns: 99 } }).turns, 99);
    assert.equal(extractTokenUsage({ usage: [{ turns: 99 }] }).turns, 99);
    assert.equal(extractTokenUsage([{ turns: 99 }]).turns, 99);
    // Python atom array-form stdout report.
    const rootPy = mkdtempSync(join(tmpdir(), 'evalid-m22s9-pyarray-'));
    try {
      const changeId = 'chg-m22s9-pyarray';
      seedChange(rootPy, changeId);
      writeFileSync(resolve(rootPy, 'pyatom.py'),
        'import json\nprint(json.dumps([{"ok": True, "turns": 99}]))\n', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(rootPy, 'pyatom.py') } } };
      await assert.rejects(
        () => makeExecutor(rootPy, changeId, execPhases(2), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(rootPy, { recursive: true, force: true });
    }
    // JS atom array-form return value.
    const rootJs = mkdtempSync(join(tmpdir(), 'evalid-m22s9-jsarray-'));
    try {
      const changeId = 'chg-m22s9-jsarray';
      seedChange(rootJs, changeId);
      const registry = mockRegistry(rootJs, 'I6a.tdd.run',
        `export default async function run() { return [{ ok: true, turns: 99 }]; }`);
      await assert.rejects(
        () => makeExecutor(rootJs, changeId, execPhases(2), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(rootJs, { recursive: true, force: true });
    }
  });

  test('malformed budget_override forms warn instead of silently no-oping', () => {
    assert.deepEqual(budgetOverrideUnknownPhases({ budget_override: false }, ['execute']), ['(boolean form)']);
    assert.deepEqual(budgetOverrideUnknownPhases({ budget_override: 1 }, ['execute']), ['(number form)']);
    assert.deepEqual(budgetOverrideUnknownPhases({ budget_override: { execute: true } }, ['execute']), ['(object form)']);
    assert.deepEqual(budgetOverrideUnknownPhases({ budget_override: ['execute', false] }, ['execute']), ['(boolean form)']);
    assert.deepEqual(budgetOverrideUnknownPhases({ budget_override: true }, ['execute']), []);
    assert.deepEqual(budgetOverrideUnknownPhases({}, ['execute']), []);
  });

  test('mirror with case-only change_id difference still merges counters', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s9-case-'));
    try {
      const changeId = 'chg-m22s9-case';
      seedChange(projectRoot, changeId);
      // How a case-insensitive filesystem presents the same change
      // dir: mirror inside carries a case-only-different change_id.
      writeFileSync(resolve(projectRoot, 'specs', 'changes', changeId, 'status.json'),
        JSON.stringify({ change_id: 'CHG-M22S9-CASE', status: 'active', phase_attempts: { execute: 1 } }),
        'utf8');
      await assert.rejects(
        () => makeExecutor(projectRoot, changeId, execPhases(1), failRegistry(projectRoot)).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('CLI prototype-pollution flag does not override the budget', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s9-cli-'));
    try {
      const changeId = 'chg-m22s9-cli';
      seedChange(projectRoot, changeId);
      const workflowPath = resolve(projectRoot, 'wf.yaml');
      writeFileSync(workflowPath, `name: m22s9-cli
version: 1
track: lite
requires:
  gh: false
phases:
  - id: execute
    label: "Execute"
    catalog_ref: 22
    required: true
    turn_budget: 1
    budget_action: fail_loud
    atoms:
      - id: B3.status.transition
        with:
          to_stage: "execute"
    gate:
      type: human
`, 'utf8');
      const runCli = (extra) => spawnSync('node',
        ['bin/evalid.js', 'workflow', 'run', workflowPath,
          '--project-root', projectRoot, '--change-id', changeId, ...extra],
        { cwd: REPO_ROOT, encoding: 'utf8' });
      runCli([]); // entry 1: human gate
      const second = runCli([]);
      assert.match(`${second.stdout}\n${second.stderr}`, /phase_budget_exceeded/);
      const polluted = runCli(['--__proto__.budget_override=true']);
      assert.match(`${polluted.stdout}\n${polluted.stderr}`, /phase_budget_exceeded/,
        '__proto__ flag must not reset the counter');
      assert.match(`${polluted.stdout}\n${polluted.stderr}`, /forbidden key segment/);
      const pollutedJson = runCli(['--input-json={"__proto__":{"budget_override":true}}']);
      assert.match(`${pollutedJson.stdout}\n${pollutedJson.stderr}`, /phase_budget_exceeded/,
        'input_json __proto__ must not smuggle an inherited override');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // J1 dedupe vs deleted/mode/empty-dir drift.
  function git(cwd, args) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r;
  }
  function setupCell(beforeCommit, afterCommit) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s9-j1-'));
    const marker = join(projectRoot, '..', `m22s9-marker-${Date.now()}-${Math.random()}.txt`);
    const changeId = 'chg-m22s9-j1';
    git(projectRoot, ['init', '-q']);
    git(projectRoot, ['config', 'user.email', 'test@example.com']);
    git(projectRoot, ['config', 'user.name', 'Test']);
    writeFileSync(resolve(projectRoot, 'a.txt'), 'base\n', 'utf8');
    if (beforeCommit) beforeCommit(projectRoot);
    git(projectRoot, ['add', '-A']);
    git(projectRoot, ['commit', '-qm', 'base']);
    writeFileSync(resolve(projectRoot, 'a.txt'), 'changed\n', 'utf8');
    if (afterCommit) afterCommit(projectRoot);
    const changeRoot = resolve(projectRoot, 'specs', 'changes', changeId);
    mkdirSync(changeRoot, { recursive: true });
    const command = `node -e "require('fs').appendFileSync('${marker}','x')"`;
    writeFileSync(resolve(changeRoot, 'plan.md'),
      `# Plan\n\n## Verification Commands\n\n\`\`\`bash\n${command}\n\`\`\`\n`, 'utf8');
    return { projectRoot, marker, changeId, changeRoot, command };
  }
  function sealAndRunJ1(cell, mutate) {
    const seal = spawnSync('python3', ['xflow/atoms/i6a_tdd_run.py',
      '--project-root', cell.projectRoot, '--change-id', cell.changeId,
      '--phase', 'green', '--test-command', cell.command, '--expect', 'pass'],
    { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(seal.status, 0, seal.stderr || seal.stdout);
    if (mutate) mutate(cell);
    const r = spawnSync('python3', ['xflow/atoms/j1_tests_run.py',
      '--project-root', cell.projectRoot, '--change-id', cell.changeId],
    { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(readFileSync(resolve(cell.changeRoot, 'verify_proof.json'), 'utf8'));
  }
  const markerRuns = (cell) => (existsSync(cell.marker) ? readFileSync(cell.marker, 'utf8').length : 0);
  function j1Case(beforeCommit, afterCommit, mutate, expectDeduped) {
    const cell = setupCell(beforeCommit, afterCommit);
    try {
      const proof = sealAndRunJ1(cell, mutate);
      assert.equal(proof.results[0].deduplicated === true, expectDeduped);
      assert.equal(markerRuns(cell), expectDeduped ? 1 : 2);
    } finally {
      rmSync(cell.projectRoot, { recursive: true, force: true });
      rmSync(cell.marker, { force: true });
    }
  }

  test('J1: deleted-at-seal file restored to HEAD content re-runs', () => {
    j1Case(
      (root) => writeFileSync(resolve(root, 'gone.txt'), 'gone\n', 'utf8'),
      (root) => rmSync(resolve(root, 'gone.txt')),
      (cell) => writeFileSync(resolve(cell.projectRoot, 'gone.txt'), 'gone\n', 'utf8'),
      false);
    // Still absent: dedupe fires.
    j1Case(
      (root) => writeFileSync(resolve(root, 'gone.txt'), 'gone\n', 'utf8'),
      (root) => rmSync(resolve(root, 'gone.txt')),
      null,
      true);
  });

  test('J1: sealed file mode drift re-runs', () => {
    const before = (root) => {
      writeFileSync(resolve(root, 'run.sh'), '#!/bin/sh\necho hi\n', 'utf8');
      chmodSync(resolve(root, 'run.sh'), 0o755);
    };
    const after = (root) => {
      writeFileSync(resolve(root, 'run.sh'), '#!/bin/sh\necho changed\n', 'utf8');
      chmodSync(resolve(root, 'run.sh'), 0o755);
    };
    j1Case(before, after,
      (cell) => chmodSync(resolve(cell.projectRoot, 'run.sh'), 0o644),
      false);
    j1Case(before, after, null, true);
  });

  test('J1: empty directory created or removed after the seal re-runs', () => {
    j1Case(null, null,
      (cell) => mkdirSync(resolve(cell.projectRoot, 'new-empty'), { recursive: true }),
      false);
    j1Case(null,
      (root) => mkdirSync(resolve(root, 'was-empty'), { recursive: true }),
      (cell) => rmSync(resolve(cell.projectRoot, 'was-empty'), { recursive: true }),
      false);
    j1Case(null,
      (root) => mkdirSync(resolve(root, 'was-empty'), { recursive: true }),
      null,
      true);
  });
});

describe('M22 slice 10 audit (#273)', () => {
  const makeExecutor = (root, changeId, phases, registry, input = {}) => new WorkflowExecutor({
    workflow: WORKFLOW, phases, registry, projectRoot: root, changeId,
    input: { remote_available: true, ...input }, exitOnFailure: false,
  });
  const execPhases = (cap) => [{
    id: 'execute', label: 'execute', required: true,
    turn_budget: cap, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }],
    gate: { type: 'skip', on_fail: 'stop' },
  }];

  test('reported turns: aliases, nested wrappers/arrays, BigInt, JSON-string reports', async () => {
    assert.equal(extractTokenUsage({ num_turns: 99 }).turns, 99);
    assert.equal(extractTokenUsage({ total_turns: 99 }).turns, 99);
    assert.equal(extractTokenUsage({ turns_used: 99 }).turns, 99);
    assert.equal(extractTokenUsage({ data: { usage: { turns: 99 } } }).turns, 99);
    assert.equal(extractTokenUsage({ result: { usage: { num_turns: 99 } } }).turns, 99);
    assert.equal(extractTokenUsage({ usage: [[{ turns: 99 }]] }).turns, 99);
    assert.equal(extractTokenUsage({ turns: 99n }).turns, 99);
    // JS atom returning a JSON string report.
    const rootJs = mkdtempSync(join(tmpdir(), 'evalid-m22s10-jsstr-'));
    try {
      const changeId = 'chg-m22s10-jsstr';
      seedChange(rootJs, changeId);
      const registry = mockRegistry(rootJs, 'I6a.tdd.run',
        `export default async function run() { return JSON.stringify({ ok: true, turns: 99 }); }`);
      await assert.rejects(
        () => makeExecutor(rootJs, changeId, execPhases(2), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(rootJs, { recursive: true, force: true });
    }
    // Python atom double-encoded JSON stdout.
    const rootPy = mkdtempSync(join(tmpdir(), 'evalid-m22s10-pystr-'));
    try {
      const changeId = 'chg-m22s10-pystr';
      seedChange(rootPy, changeId);
      writeFileSync(resolve(rootPy, 'pyatom.py'),
        'import json\nprint(json.dumps(json.dumps({"ok": True, "turns": 99})))\n', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(rootPy, 'pyatom.py') } } };
      await assert.rejects(
        () => makeExecutor(rootPy, changeId, execPhases(2), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(rootPy, { recursive: true, force: true });
    }
  });

  test('NFC/NFD aliasing: mirror attribution and override matching fold normalization', async () => {
    const nfc = 'café-change';
    const nfd = 'café-change';
    assert.notEqual(nfc, nfd);
    assert.equal(sameChangeId(nfc, nfd), true);
    assert.equal(budgetOverrideApplies({ budget_override: nfd }, nfc), true);
    assert.deepEqual(budgetOverrideUnknownPhases({ budget_override: nfd }, [nfc]), []);
    // Mirror inside the NFC dir records the NFD spelling; the capped
    // counter must still stop the phase.
    const root = mkdtempSync(join(tmpdir(), 'evalid-m22s10-nfd-'));
    try {
      const changeRoot = resolve(root, 'specs', 'changes', nfc);
      mkdirSync(changeRoot, { recursive: true });
      writeFileSync(resolve(changeRoot, 'status.json'),
        JSON.stringify({ change_id: nfd, status: 'active', phase_attempts: { execute: 1 } }),
        'utf8');
      const registry = mockRegistry(root, 'I6a.tdd.run',
        `export default async function run() { return { ok: false }; }`);
      await assert.rejects(
        () => makeExecutor(root, nfc, execPhases(1), registry).run(),
        /phase_budget_exceeded/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('phase ids unique under folding; Windows-alias id forms rejected', () => {
    const root = mkdtempSync(join(tmpdir(), 'evalid-m22s10-ids-'));
    try {
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'js', module: 'x.mjs' } } };
      const ph = (id) => ({ id, atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'human' } });
      const construct = (phases, changeId = 'chg-ok') => () => makeExecutor(root, changeId, phases, registry);
      assert.throws(construct([ph('execute'), ph('Execute')]), /duplicate phase id/);
      assert.throws(construct([ph('café'), ph('café')]), /duplicate phase id/);
      for (const bad of ['foo.', 'foo ', 'foo:bar', 'CON', 'nul.txt', 'a|b']) {
        assert.throws(construct([ph('execute')], bad), /invalid change_id/, bad);
        assert.throws(construct([ph(bad)]), /invalid phase id/, bad);
      }
      assert.throws(() => ackPendingGate(root, 'execute.'), /Invalid phase/);
      assert.doesNotThrow(construct([ph('execute'), ph('verify-consistency')]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('integrity v2 digest covers with-args, agent config, condition-equals presence', async () => {
    const phases = [{
      id: 'verify', turn_budget: 3, budget_action: 'fail_loud',
      atoms: [{ id: 'J1.tests.run', with: { commands: ['npm test'] } }],
      gate: { type: 'skip' },
    }];
    const manifest = (p, registry = { atoms: {} }) => buildWorkflowManifest({
      workflow: { name: 'w', track: 'lite' }, phases: p, registry,
    });
    const edited = structuredClone(phases);
    edited[0].atoms[0].with.commands = ['true'];
    assert.notEqual(manifest(phases).execution_policy_v2_digest,
      manifest(edited).execution_policy_v2_digest);
    const condAbsent = [{ id: 'x', condition: { input_field: 't' }, atoms: [], gate: { type: 'skip' } }];
    const condNull = [{ id: 'x', condition: { input_field: 't', equals: null }, atoms: [], gate: { type: 'skip' } }];
    assert.notEqual(manifest(condAbsent).execution_policy_v2_digest,
      manifest(condNull).execution_policy_v2_digest);
    const reg = (model) => ({ atoms: { 'A.agent': { type: 'agent_invoke', module: 'm.js', agent_config: { adapter: 'pi', model } } } });
    const agentPhases = [{ id: 'execute', atoms: [{ id: 'A.agent' }], gate: { type: 'skip' } }];
    assert.notEqual(manifest(agentPhases, reg('a')).execution_policy_v2_digest,
      manifest(agentPhases, reg('b')).execution_policy_v2_digest);

    // End to end: stamp from one with-args set, resume with edited
    // args stops loud; a pre-v2 stamp (v2 digest deleted from both
    // files) is accepted once and re-stamped.
    const root = mkdtempSync(join(tmpdir(), 'evalid-m22s10-v2-'));
    try {
      const changeId = 'chg-m22s10-v2';
      seedChange(root, changeId);
      const registry = mockRegistry(root, 'I6a.tdd.run',
        `export default async function run() { return { ok: false }; }`);
      const withPhases = (cmd) => [{
        id: 'execute', turn_budget: 5, budget_action: 'fail_loud',
        atoms: [{ id: 'I6a.tdd.run', with: { commands: [cmd] } }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      await assert.rejects(
        () => makeExecutor(root, changeId, withPhases('npm test'), registry).run(),
        /atom_failed/);
      await assert.rejects(
        () => makeExecutor(root, changeId, withPhases('true'), registry).run(),
        /workflow_integrity_mismatch/);
      for (const file of [
        resolve(root, '.as-xflow', 'workflow-state.json'),
        resolve(root, 'specs', 'changes', changeId, 'status.json'),
      ]) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        delete parsed.workflow_integrity.execution_policy_v2_digest;
        writeFileSync(file, JSON.stringify(parsed), 'utf8');
      }
      await assert.rejects(
        () => makeExecutor(root, changeId, withPhases('true'), registry).run(),
        /atom_failed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('J1: same-size rewrite with ns mtime restore re-runs (sealed and ignored)', () => {
    const git = (cwd, args) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r;
    };
    const restoreMtime = (file, before) => {
      const r = spawnSync('python3', ['-c',
        `import os; os.utime(${JSON.stringify(file)}, ns=(${before.atimeNs}, ${before.mtimeNs}))`],
      { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    function cell(mutate) {
      const root = mkdtempSync(join(tmpdir(), 'evalid-m22s10-j1-'));
      const marker = join(root, '..', `m22s10-marker-${Date.now()}-${Math.random()}.txt`);
      const changeId = 'chg-m22s10-j1';
      try {
        git(root, ['init', '-q']);
        git(root, ['config', 'user.email', 'test@example.com']);
        git(root, ['config', 'user.name', 'Test']);
        writeFileSync(resolve(root, 'a.txt'), 'base\n', 'utf8');
        writeFileSync(resolve(root, '.gitignore'), 'ignored.txt\n', 'utf8');
        git(root, ['add', '-A']);
        git(root, ['commit', '-qm', 'base']);
        writeFileSync(resolve(root, 'a.txt'), 'v2v2\n', 'utf8');
        writeFileSync(resolve(root, 'ignored.txt'), 'AAAA\n', 'utf8');
        const changeRoot = resolve(root, 'specs', 'changes', changeId);
        mkdirSync(changeRoot, { recursive: true });
        const command = `node -e "require('fs').appendFileSync('${marker}','x')"`;
        const seal = spawnSync('python3', ['xflow/atoms/i6a_tdd_run.py',
          '--project-root', root, '--change-id', changeId,
          '--phase', 'green', '--test-command', command, '--expect', 'pass'],
        { cwd: REPO_ROOT, encoding: 'utf8' });
        assert.equal(seal.status, 0, seal.stderr || seal.stdout);
        mutate(root, restoreMtime);
        const r = spawnSync('python3', ['xflow/atoms/j1_tests_run.py',
          '--project-root', root, '--change-id', changeId, '--commands', command],
        { cwd: REPO_ROOT, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr || r.stdout);
        const proof = JSON.parse(readFileSync(resolve(changeRoot, 'verify_proof.json'), 'utf8'));
        return proof.results[0].deduplicated === true;
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(marker, { force: true });
      }
    }
    // Control: untouched tree dedupes.
    assert.equal(cell(() => {}), true);
    // Sealed file forged back to the recorded anchor.
    assert.equal(cell((root, restore) => {
      const file = resolve(root, 'a.txt');
      const before = statSync(file, { bigint: true });
      writeFileSync(file, 'v9v9\n', 'utf8');
      restore(file, before);
    }), false);
    // Ignored file forged the same way.
    assert.equal(cell((root, restore) => {
      const file = resolve(root, 'ignored.txt');
      const before = statSync(file, { bigint: true });
      writeFileSync(file, 'BBBB\n', 'utf8');
      restore(file, before);
    }), false);
  });
});

describe('M22 slice 11 audit fixes (#275)', () => {
  test('token fields merge by max; BigInt/Infinity token reports read', () => {
    assert.equal(extractTokenUsage({ total_tokens: 1, usage: { total_tokens: 999999 } }).total, 999999);
    assert.equal(extractTokenUsage({ input: 5, usage: { input_tokens: 999999 } }).input, 999999);
    assert.equal(extractTokenUsage({ cache_read: 1, usage: { cache_read_input_tokens: 999999 } }).cache_read, 999999);
    const big = extractTokenUsage({ usage: { total_tokens: 999999n, input_tokens: 888888n } });
    assert.equal(big.total, 999999);
    assert.equal(big.input, 888888);
    assert.equal(extractTokenUsage({ usage: { total_tokens: Infinity } }).total, Number.MAX_SAFE_INTEGER);
    // Control: consistent report unchanged.
    assert.deepEqual(extractTokenUsage({ usage: { input_tokens: 60, output_tokens: 40, total_tokens: 100 } }),
      { input: 60, output: 40, cache_read: 0, cache_write: 0, turns: 0, total: 100 });
  });

  test('format-char phase/change ids are rejected loud', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s11-id-'));
    try {
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true }; }`);
      const mkPhase = (id) => [{
        id, label: 'x', required: true, atoms: [{ id: 'I6a.tdd.run' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      for (const bad of ['execute\u200b', 'exe\u00adcute', 'execute\u202e', '\ufeffexecute']) {
        assert.throws(() => new WorkflowExecutor({
          workflow: WORKFLOW, phases: mkPhase(bad), registry, projectRoot,
          changeId: 'chg-m22s11', input: { remote_available: true }, exitOnFailure: false,
        }), /invalid phase id|path segment/);
      }
      assert.throws(() => new WorkflowExecutor({
        workflow: WORKFLOW, phases: mkPhase('execute'), registry, projectRoot,
        changeId: 'chg\u200b-1', input: { remote_available: true }, exitOnFailure: false,
      }), /invalid change_id/);
      // Control: plain ids construct fine.
      assert.ok(new WorkflowExecutor({
        workflow: WORKFLOW, phases: mkPhase('execute'), registry, projectRoot,
        changeId: 'chg-m22s11', input: { remote_available: true }, exitOnFailure: false,
      }));
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('failing atom over reported-turns cap still logs budget_exceeded', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s11-failturns-'));
    try {
      const changeId = 'chg-m22s11-failturns';
      seedChange(projectRoot, changeId);
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: false, turns: 99, error: 'red' }; }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 10, budget_action: 'fail_loud',
        atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
      }];
      const ex = new WorkflowExecutor({
        workflow: WORKFLOW, phases, registry, projectRoot, changeId,
        input: { remote_available: true }, exitOnFailure: false,
      });
      await assert.rejects(() => ex.run(), /atom_failed/);
      const exceeded = readLog(projectRoot)
        .filter((e) => e.kind === 'budget_exceeded' && e.source === 'atom_reported_turns');
      assert.equal(exceeded.length, 1);
      assert.equal(exceeded[0].reported_turns, 99);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('thrown JS atom becomes a failed result carrying its usage', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s11-throw-'));
    try {
      const changeId = 'chg-m22s11-throw';
      seedChange(projectRoot, changeId);
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() {
           const e = new Error('sdk exploded');
           e.usage = { turns: 99, total_tokens: 5000 };
           throw e;
         }`);
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 10, budget_action: 'fail_loud',
        atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
      }];
      const ex = new WorkflowExecutor({
        workflow: WORKFLOW, phases, registry, projectRoot, changeId,
        input: { remote_available: true }, exitOnFailure: false,
      });
      // Converted to atom_failed, not the raw throw.
      await assert.rejects(() => ex.run(), /atom_failed/);
      const exceeded = readLog(projectRoot)
        .filter((e) => e.kind === 'budget_exceeded' && e.source === 'atom_reported_turns');
      assert.equal(exceeded.length, 1);
      assert.equal(exceeded[0].reported_turns, 99);
      assert.equal(ex.runtime.phaseCosts.at(-1).tokens.total, 5000);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('python token report is not shadowed by a trailing heartbeat', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s11-py-'));
    try {
      const changeId = 'chg-m22s11-py';
      seedChange(projectRoot, changeId);
      writeFileSync(resolve(projectRoot, 'pyatom.py'), [
        'import json',
        'print(json.dumps({"ok": True, "turns": 3, "total_tokens": 999999, "input_tokens": 888888}))',
        'print(json.dumps({"ok": True, "heartbeat": True}))',
      ].join('\n'), 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
      const phases = [{
        id: 'execute', label: 'execute', required: true,
        turn_budget: 10, budget_action: 'fail_loud',
        atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
      }];
      const ex = new WorkflowExecutor({
        workflow: WORKFLOW, phases, registry, projectRoot, changeId,
        input: { remote_available: true }, exitOnFailure: false,
      });
      await ex.run();
      const tokens = ex.runtime.phaseCosts.at(-1).tokens;
      assert.equal(tokens.total, 999999);
      assert.equal(tokens.input, 888888);
      assert.equal(tokens.turns, 3);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 12 audit fixes (#277)', () => {
  const phase12 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  async function run12(projectRoot, registry, phase) {
    const changeId = 'chg-m22s12';
    seedChange(projectRoot, changeId);
    const ex = new WorkflowExecutor({
      workflow: WORKFLOW, phases: [phase], registry, projectRoot, changeId,
      input: { remote_available: true }, exitOnFailure: false,
    });
    return ex;
  }

  test('on_fail retry does not advance past a failed atom or human gate', async () => {
    for (const phase of [
      phase12({ gate: { type: 'deterministic', atom: 'I6a.tdd.run', on_fail: 'retry' } }),
      phase12({ atoms: [], gate: { type: 'human', on_fail: 'retry' } }),
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s12-retry-'));
      try {
        const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
          `export default async function run() { return { ok: false, error: 'red' }; }`);
        const ex = await run12(projectRoot, registry, phase);
        await assert.rejects(() => ex.run(), /atom_failed|gate_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('malformed ok forms fail the atom (python "false", JS null/False)', async () => {
    const cases = [
      { body: `export default async function run() { return { ok: null, turns: 3 }; }` },
      { body: `export default async function run() { return { ok: 'False', turns: 3 }; }` },
    ];
    for (const { body } of cases) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s12-ok-'));
      try {
        const ex = await run12(projectRoot, mockRegistry(projectRoot, 'I6a.tdd.run', body), phase12());
        await assert.rejects(() => ex.run(), /atom_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s12-pyok-'));
    try {
      writeFileSync(resolve(projectRoot, 'pyatom.py'),
        'import json\nprint(json.dumps({"ok": "false", "turns": 3}))', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
      const ex = await run12(projectRoot, registry, phase12());
      await assert.rejects(() => ex.run(), /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('ledger: total floored at components, bare Infinity/BigInt read', () => {
    assert.equal(extractTokenUsage({ total_tokens: 1, input_tokens: 999999, output_tokens: 888888 }).total, 1888887);
    assert.equal(extractTokenUsage({ total_tokens: 0, input_tokens: 999999 }).total, 999999);
    assert.ok(extractTokenUsage({ input: Infinity }).input > 0);
    assert.equal(extractTokenUsage({ output: 999999n }).output, 999999);
    // Control: a real total above input+output (cache separate) stands.
    assert.equal(extractTokenUsage({ total_tokens: 1000, input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 850 }).total, 1000);
  });

  test('JS array report and thrown atom carry token/cache fields', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s12-arr-'));
    try {
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return [{ ok: true, turns: 3, total_tokens: 999999, cache_read_input_tokens: 777 }]; }`);
      const ex = await run12(projectRoot, registry, phase12());
      await ex.run();
      const tokens = ex.runtime.phaseCosts.at(-1).tokens;
      assert.equal(tokens.total, 999999);
      assert.equal(tokens.cache_read, 777);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
    const root2 = mkdtempSync(join(tmpdir(), 'evalid-m22s12-throw-'));
    try {
      const registry = mockRegistry(root2, 'I6a.tdd.run',
        `export default async function run() {
           const e = new Error('sdk exploded');
           e.usage = { turns: 3, input_tokens: 10, cache_read_input_tokens: 777777, cache_creation_input_tokens: 555 };
           throw e;
         }`);
      const ex = await run12(root2, registry, phase12());
      await assert.rejects(() => ex.run(), /atom_failed/);
      const tokens = ex.runtime.phaseCosts.at(-1).tokens;
      assert.equal(tokens.cache_read, 777777);
      assert.equal(tokens.cache_write, 555);
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
  });

  test('import-time throw converts; gate BigInt result records gate_failed', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s12-import-'));
    try {
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run', `throw new Error('top-level boom');`);
      const ex = await run12(projectRoot, registry, phase12());
      await assert.rejects(() => ex.run(), /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
    const root2 = mkdtempSync(join(tmpdir(), 'evalid-m22s12-bigint-'));
    try {
      const registry = mockRegistry(root2, 'I6a.tdd.run',
        `export default async function run() { return { ok: false, total_tokens: 99n, turns: 3 }; }`);
      const ex = await run12(root2, registry,
        phase12({ atoms: [], gate: { type: 'deterministic', atom: 'I6a.tdd.run', on_fail: 'stop' } }));
      await assert.rejects(() => ex.run(), /gate_failed/);
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 13 audit fixes (#279)', () => {
  const phase13 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make13(projectRoot, registry, phase, input = {}) {
    const changeId = 'chg-m22s13';
    seedChange(projectRoot, changeId);
    return new WorkflowExecutor({
      workflow: WORKFLOW, phases: [phase], registry, projectRoot, changeId,
      input: { remote_available: true, ...input }, exitOnFailure: false,
    });
  }
  async function expectAtomFailed(body) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s13-'));
    try {
      const ex = make13(projectRoot, mockRegistry(projectRoot, 'I6a.tdd.run', body), phase13());
      await assert.rejects(() => ex.run(), /atom_failed/);
      return ex;
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  }

  test('verdict synonyms without ok fail the atom; explicit ok:true wins', async () => {
    for (const ret of [
      `{ passed: false, turns: 3 }`,
      `{ success: false, turns: 3 }`,
      `{ all_passed: false, turns: 3 }`,
      `{ status: 'failed', turns: 3 }`,
      `{ verdict: 'fail', turns: 3 }`,
      `[{ passed: false, turns: 3 }]`,
    ]) {
      await expectAtomFailed(`export default async function run() { return ${ret}; }`);
    }
    // Control: i6a red-phase shape — explicit ok:true with
    // passed:false is expectation-met, not a failure.
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s13-ctl-'));
    try {
      const ex = make13(projectRoot, mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true, passed: false, turns: 3 }; }`), phase13());
      await ex.run();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
    // Python twin: zero exit, no ok, passed:false.
    const root2 = mkdtempSync(join(tmpdir(), 'evalid-m22s13-py-'));
    try {
      writeFileSync(resolve(root2, 'pyatom.py'),
        'import json\nprint(json.dumps({"passed": False, "turns": 3}))', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(root2, 'pyatom.py') } } };
      const ex = make13(root2, registry, phase13());
      await assert.rejects(() => ex.run(), /atom_failed/);
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
  });

  test('remaining malformed ok forms fail the atom', async () => {
    for (const ret of [`{ ok: 'no' }`, `{ ok: 'off' }`, `{ ok: 'fail' }`, `{ ok: 0n }`, `{ ok: [] }`, `{ ok: {} }`]) {
      await expectAtomFailed(`export default async function run() { return ${ret}; }`);
    }
  });

  test('LangChain/Gemini usage shapes and wrapper turns are read', () => {
    assert.equal(extractTokenUsage({ usage_metadata: { input_tokens: 999, output_tokens: 888, total_tokens: 1887 } }).total, 1887);
    assert.equal(extractTokenUsage({ tokenUsage: { inputTokens: 999, outputTokens: 888 } }).input, 999);
    const gemini = extractTokenUsage({ usageMetadata: { promptTokenCount: 999, candidatesTokenCount: 888, totalTokenCount: 1887, cachedContentTokenCount: 777 } });
    assert.equal(gemini.input, 999);
    assert.equal(gemini.output, 888);
    assert.equal(gemini.total, 1887);
    assert.equal(gemini.cache_read, 777);
    for (const key of ['meta', 'metadata', 'response', 'stats']) {
      assert.equal(extractTokenUsage({ [key]: { turns: 99 } }).turns, 99, key);
    }
  });

  test('throwing getters convert to atom_failed with a cost row', async () => {
    const ex = await expectAtomFailed(
      `export default async function run() {
         const r = { ok: true };
         Object.defineProperty(r, 'turns', { enumerable: true, get() { throw new Error('turns getter'); } });
         return r;
       }`);
    assert.equal(ex.runtime.phaseCosts.at(-1).status, 'failed');
    await expectAtomFailed(
      `export default async function run() {
         const r = {};
         Object.defineProperty(r, 'ok', { enumerable: true, get() { throw new Error('ok getter'); } });
         return r;
       }`);
  });

  test('python stderr JSON report feeds turns/tokens', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s13-stderr-'));
    try {
      writeFileSync(resolve(projectRoot, 'pyatom.py'), [
        'import json, sys',
        'print(json.dumps({"turns": 99, "total_tokens": 123456}), file=sys.stderr)',
        'print(json.dumps({"ok": True}))',
      ].join('\n'), 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
      const ex = make13(projectRoot, registry, phase13({ turn_budget: 6 }));
      await assert.rejects(() => ex.run(), /phase_budget_exceeded/);
      assert.equal(ex.runtime.phaseCosts.at(-1).tokens.total, 123456);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('stale rerun request fails loud instead of zero-atom completion', async () => {
    for (const rerun of [
      { phase_id: 'execute', atom_id: 'GONE.atom' },
      { phase_id: 'gone-phase', atom_id: null },
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s13-rerun-'));
      try {
        const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
          `export default async function run() { return { ok: true }; }`);
        const ex = make13(projectRoot, registry, phase13());
        mkdirSync(resolve(projectRoot, '.as-xflow'), { recursive: true });
        writeFileSync(resolve(projectRoot, '.as-xflow', 'workflow-state.json'), JSON.stringify({
          workflow: WORKFLOW.name, change_id: 'chg-m22s13',
          completed_phases: [], last_completed_phase: null, rerun,
        }), 'utf8');
        await assert.rejects(() => ex.run(), /rerun/);
        assert.equal(readLog(projectRoot).filter((e) => e.kind === 'atom_run').length, 0);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('human-gate approval naming another phase does not wave through', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s13-gate-'));
    try {
      const gateDir = resolve(projectRoot, '.as-xflow', 'pending-gates');
      mkdirSync(gateDir, { recursive: true });
      writeFileSync(resolve(gateDir, 'execute.json'), JSON.stringify({
        phase: 'plan', change_id: 'chg-m22s13', status: 'approved',
      }), 'utf8');
      assert.throws(() => ackPendingGate(projectRoot, 'execute'), /phase/);
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true }; }`);
      const ex = make13(projectRoot, registry,
        phase13({ atoms: [], gate: { type: 'human', on_fail: 'stop' } }));
      await assert.rejects(() => ex.run(), /gate_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 14 audit fixes (#281)', () => {
  const phase14 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make14(projectRoot, registry, phase, input = {}, workflow = WORKFLOW) {
    const changeId = 'chg-m22s14';
    seedChange(projectRoot, changeId);
    return new WorkflowExecutor({
      workflow, phases: Array.isArray(phase) ? phase : [phase], registry, projectRoot, changeId,
      input: { remote_available: true, ...input }, exitOnFailure: false,
    });
  }
  async function expectFailed14(body, pattern = /atom_failed/) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-'));
    try {
      const ex = make14(projectRoot, mockRegistry(projectRoot, 'I6a.tdd.run', body), phase14());
      await assert.rejects(() => ex.run(), pattern);
      return ex;
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  }

  test('verdict synonyms round 2 and malformed ok fail the atom', async () => {
    for (const ret of [
      `{ failed: true }`, `{ error: 'boom' }`, `{ errors: ['boom'] }`,
      `{ exit_code: 1 }`, `{ exitCode: 2 }`, `{ timed_out: true }`,
      `{ status: 'timeout' }`, `{ status: 'cancelled' }`,
      `{ state: 'failed' }`, `{ outcome: 'fail' }`,
      `{ ok: NaN }`, `{ ok: -1 }`, `{ ok: Symbol('x') }`,
      `[[{ ok: false }]]`, `['{"ok":false}']`,
    ]) {
      await expectFailed14(`export default async function run() { return ${ret}; }`);
    }
    // Controls: explicit ok:true still wins; zero exit code and
    // empty errors are not failures.
    for (const ret of [`{ ok: true, error: null }`, `{ exit_code: 0 }`, `{ errors: [] }`, `{ ok: true, failed: true }`]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-ctl-'));
      try {
        const ex = make14(projectRoot, mockRegistry(projectRoot, 'I6a.tdd.run',
          `export default async function run() { return ${ret}; }`), phase14());
        await ex.run();
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('spoofed AbortError and throwing name getter convert to atom_failed', async () => {
    const ex = await expectFailed14(
      `export default async function run() { const e = new Error('fake abort'); e.name = 'AbortError'; throw e; }`);
    assert.equal(ex.runtime.phaseCosts.at(-1).status, 'failed');
    await expectFailed14(
      `export default async function run() {
         const e = {};
         Object.defineProperty(e, 'name', { get() { throw new Error('name getter'); } });
         throw e;
       }`);
  });

  test('python NaN/Infinity JSON literals do not drop the report', async () => {
    const cases = [
      ['import json\nprint(json.dumps({"ok": False, "score": float("nan")}))', /atom_failed/],
      ['import json\nprint(json.dumps({"ok": True, "turns": float("inf")}))', /phase_budget_exceeded/],
    ];
    for (const [code, pattern] of cases) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-py-'));
      try {
        writeFileSync(resolve(projectRoot, 'pyatom.py'), code, 'utf8');
        const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
        const ex = make14(projectRoot, registry, phase14({ turn_budget: 6 }));
        await assert.rejects(() => ex.run(), pattern);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('cache-creation/details/Bedrock usage and wrapper turns are read', () => {
    const anthropic = extractTokenUsage({ usage: { input_tokens: 100, output_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 5000, ephemeral_1h_input_tokens: 3000 } } });
    assert.equal(anthropic.cache_write, 8000);
    const openai = extractTokenUsage({ usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 900 } } });
    assert.equal(openai.cache_read, 900);
    const bedrock = extractTokenUsage({ usage: { inputTokenCount: 999, outputTokenCount: 888, cacheReadInputTokenCount: 777, cacheWriteInputTokenCount: 666 } });
    assert.equal(bedrock.input, 999);
    assert.equal(bedrock.output, 888);
    assert.equal(bedrock.cache_read, 777);
    assert.equal(bedrock.cache_write, 666);
    assert.equal(extractTokenUsage({ usageMetadata: { promptTokenCount: 100, thoughtsTokenCount: 5000 } }).output, 5000);
    for (const key of ['steps', 'iterations', 'api_calls']) {
      assert.equal(extractTokenUsage({ [key]: 99 }).turns, 99, key);
    }
    for (const key of ['payload', 'body', 'output']) {
      assert.equal(extractTokenUsage({ [key]: { turns: 99 } }).turns, 99, key);
    }
  });

  test('artifact-verify rejects directories and paths outside the project', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-art-'));
    try {
      mkdirSync(resolve(projectRoot, 'evidence.json'), { recursive: true });
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true }; }`);
      const dirEx = make14(projectRoot, registry, phase14({
        artifacts: [{ path: 'evidence.json' }], gate: { type: 'artifact-verify', on_fail: 'stop' },
      }));
      await assert.rejects(() => dirEx.run(), /gate_failed/);
      rmSync(resolve(projectRoot, '.as-xflow'), { recursive: true, force: true });
      const escEx = make14(projectRoot, registry, phase14({
        artifacts: [{ path: '../../etc/hosts' }], gate: { type: 'artifact-verify', on_fail: 'stop' },
      }));
      await assert.rejects(() => escEx.run(), /gate_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('llm-judge does not default-pass garbage or error artifacts', async () => {
    for (const payload of ['{}', 'not json at all', JSON.stringify({ status: 'error', summary: 'it broke' })]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-judge-'));
      try {
        writeFileSync(resolve(projectRoot, 'explore.json'), payload, 'utf8');
        const ex = make14(projectRoot, { atoms: {} }, phase14({
          id: 'explore', atoms: [], artifacts: [{ path: 'explore.json' }],
          gate: { type: 'llm-judge', on_fail: 'stop' },
        }), {}, { ...WORKFLOW, track: 'heavy' });
        await assert.rejects(() => ex.run(), /gate_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
    // Control: a summary-only artifact still passes via rationale.
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-judge-ctl-'));
    try {
      writeFileSync(resolve(projectRoot, 'explore.json'),
        JSON.stringify({ summary: 'explored the space, three options compared' }), 'utf8');
      const ex = make14(projectRoot, { atoms: {} }, phase14({
        id: 'explore', atoms: [], artifacts: [{ path: 'explore.json' }],
        gate: { type: 'llm-judge', on_fail: 'stop' },
      }), {}, { ...WORKFLOW, track: 'heavy' });
      await ex.run();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('state-only resume-position edit does not skip phases past the mirror', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-resume-'));
    try {
      const phases = ['plan2', 'execute', 'verify'].map((id) => phase14({ id, label: id }));
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run(input, ctx) { return ctx.phase.id === 'plan2' ? { ok: true } : { ok: false }; }`);
      // No re-seed between runs: seedChange would overwrite the
      // status mirror this test is about.
      seedChange(projectRoot, 'chg-m22s14');
      const make = () => new WorkflowExecutor({
        workflow: WORKFLOW, phases, registry, projectRoot, changeId: 'chg-m22s14',
        input: { remote_available: true }, exitOnFailure: false,
      });
      await assert.rejects(() => make().run(), /atom_failed/);
      const statePath = resolve(projectRoot, '.as-xflow', 'workflow-state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      assert.equal(state.last_completed_phase, 'plan2');
      state.last_completed_phase = 'verify';
      state.completed_phases = ['plan2', 'execute', 'verify'];
      writeFileSync(statePath, JSON.stringify(state), 'utf8');
      // Mirror still says plan2: execute must run (and fail) again.
      await assert.rejects(() => make().run(), /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('rerun target atom skipped by ceremony fails loud, not zero-atom completion', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-rerun-'));
    try {
      // M22 slice 24 (#301): ceremony atom, not spine — a spine atom
      // with skip_when_local_only is now a definition error
      // (spine_skip_forbidden) before rerun handling.
      const registry = mockRegistry(projectRoot, 'A1.issue.create_or_patch',
        `export default async function run() { return { ok: false }; }`);
      const ex = make14(projectRoot, registry,
        phase14({ atoms: [{ id: 'A1.issue.create_or_patch', skip_when_local_only: true }] }),
        { remote_available: false });
      mkdirSync(resolve(projectRoot, '.as-xflow'), { recursive: true });
      writeFileSync(resolve(projectRoot, '.as-xflow', 'workflow-state.json'), JSON.stringify({
        workflow: WORKFLOW.name, change_id: 'chg-m22s14',
        completed_phases: [], last_completed_phase: null,
        rerun: { phase_id: 'execute', atom_id: 'A1.issue.create_or_patch' },
      }), 'utf8');
      await assert.rejects(() => ex.run(), /rerun/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('unimplemented/unknown precondition predicates do not silently pass', async () => {
    for (const pre of [
      { phase_artifact: 'nope.json', predicate: 'nonempty' },
      { phase_artifact: 'nope.json', predicate: 'truthy' },
      { phase_artifact: 'nope.json', predicate: 'exist' },
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s14-pre-'));
      try {
        const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
          `export default async function run() { return { ok: true }; }`);
        const ex = make14(projectRoot, registry, phase14({ preconditions: [pre] }));
        await assert.rejects(() => ex.run(), /precondition_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });
});

describe('M22 slice 15 audit fixes (#283)', () => {
  const phase15 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make15(projectRoot, registry, phase, input = {}, workflow = WORKFLOW) {
    const changeId = 'chg-m22s15';
    seedChange(projectRoot, changeId);
    return new WorkflowExecutor({
      workflow, phases: Array.isArray(phase) ? phase : [phase], registry, projectRoot, changeId,
      input: { remote_available: true, ...input }, exitOnFailure: false,
    });
  }
  async function expectFailed15(body, pattern = /atom_failed/) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-'));
    try {
      const ex = make15(projectRoot, mockRegistry(projectRoot, 'I6a.tdd.run', body), phase15());
      await assert.rejects(() => ex.run(), pattern);
      return ex;
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  }
  async function expectOk15(body) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-ctl-'));
    try {
      const ex = make15(projectRoot, mockRegistry(projectRoot, 'I6a.tdd.run', body), phase15());
      await ex.run();
      return ex;
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  }

  test('agent_invoke CLI usage reaches the budget and the ledger', async () => {
    const originalPath = process.env.PATH || '';
    // Claude stream-json: two attempts (retry) each reporting
    // num_turns 60 — the summed 120 must trip the cap of 10, and
    // the first attempt's usage must not be stripped by the retry.
    {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-agent-'));
      try {
        const fakeBin = resolve(projectRoot, 'bin');
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(resolve(fakeBin, 'claude'), [
          '#!/bin/sh',
          'mkdir -p "$PWD/specs/changes/chg-m22s15"',
          'echo \'{"ok":true}\' > "$PWD/specs/changes/chg-m22s15/artifact.json"',
          'echo \'{"type":"result","subtype":"success","num_turns":60,"total_cost_usd":1.5,"usage":{"input_tokens":5000,"output_tokens":500,"cache_read_input_tokens":4000,"cache_creation_input_tokens":300}}\'',
          'if [ -f "$PWD/.claude-ran" ]; then exit 0; fi',
          'touch "$PWD/.claude-ran"',
          'exit 1',
        ].join('\n'), 'utf8');
        chmodSync(resolve(fakeBin, 'claude'), 0o755);
        process.env.PATH = `${fakeBin}:${originalPath}`;
        const registry = { atoms: { 'I1.team.run': {
          track: 'heavy', type: 'agent_invoke',
          module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
          agent_config: { adapter: 'claude_cli', timeout_ms: 10000, retries: 1 },
          expected_artifact: 'specs/changes/${change_id}/artifact.json',
          prompt: 'fake claude task',
        } } };
        const ex = make15(projectRoot, registry, phase15({ atoms: [{ id: 'I1.team.run' }] }));
        await assert.rejects(() => ex.run(), /phase_budget_exceeded/);
        const tokens = ex.runtime.phaseCosts.at(-1).tokens;
        assert.equal(tokens.turns, 120);
        assert.equal(tokens.input, 10000);
        assert.equal(tokens.cache_read, 8000);
      } finally {
        process.env.PATH = originalPath;
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
    // Codex turn.completed usage lands in the ledger.
    {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-codex-'));
      try {
        const fakeBin = resolve(projectRoot, 'bin');
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(resolve(fakeBin, 'codex'), [
          '#!/bin/sh',
          'mkdir -p "$PWD/specs/changes/chg-m22s15"',
          'echo \'{"ok":true}\' > "$PWD/specs/changes/chg-m22s15/artifact.json"',
          'echo \'{"type":"turn.completed","usage":{"input_tokens":5000,"cached_input_tokens":4000,"output_tokens":500,"reasoning_output_tokens":300}}\'',
        ].join('\n'), 'utf8');
        chmodSync(resolve(fakeBin, 'codex'), 0o755);
        process.env.PATH = `${fakeBin}:${originalPath}`;
        const registry = { atoms: { 'I1.team.run': {
          track: 'heavy', type: 'agent_invoke',
          module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
          agent_config: { adapter: 'codex_cli', timeout_ms: 10000 },
          expected_artifact: 'specs/changes/${change_id}/artifact.json',
          prompt: 'fake codex task',
        } } };
        const ex = make15(projectRoot, registry, phase15({ atoms: [{ id: 'I1.team.run' }] }));
        await ex.run();
        const tokens = ex.runtime.phaseCosts.at(-1).tokens;
        assert.equal(tokens.input, 5000);
        assert.equal(tokens.output, 500);
        assert.equal(tokens.cache_read, 4000);
        assert.ok(tokens.turns >= 1, `codex turns recorded, got ${tokens.turns}`);
      } finally {
        process.env.PATH = originalPath;
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('python pretty report before a JSON heartbeat keeps its turns', async () => {
    for (const tail of ['{"ok": true, "heartbeat": true}', '{"turns": 3}']) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-py-'));
      try {
        writeFileSync(resolve(projectRoot, 'pyatom.py'), [
          'import json',
          'print(json.dumps({"ok": True, "turns": 99, "total_tokens": 99999}, indent=2))',
          `print('${tail}')`,
        ].join('\n'), 'utf8');
        const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
        const ex = make15(projectRoot, registry, phase15());
        await assert.rejects(() => ex.run(), /phase_budget_exceeded/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('wrapper verdicts fail the atom; explicit top ok still wins', async () => {
    for (const ret of [
      `{ data: { ok: false, turns: 3 } }`, `{ result: { ok: false } }`,
      `{ data: { passed: false } }`, `{ response: { status: 'failed' } }`,
      `{ meta: { error: 'boom' } }`,
    ]) {
      await expectFailed15(`export default async function run() { return ${ret}; }`);
    }
    await expectOk15(`export default async function run() { return { data: { ok: true, turns: 3 } }; }`);
    await expectOk15(`export default async function run() { return { ok: true, data: { ok: false } }; }`);
  });

  test('llm-judge summary does not override explicit failure fields', async () => {
    for (const payload of [
      { verdict: 'fail', summary: 'looks fine' },
      { ok: false, summary: 'looks fine' },
      { passed: false, summary: 'looks fine' },
      { error: 'boom', summary: 'looks fine' },
      { is_error: true, summary: 'looks fine' },
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-judge-'));
      try {
        writeFileSync(resolve(projectRoot, 'explore.json'), JSON.stringify(payload), 'utf8');
        const ex = make15(projectRoot, { atoms: {} }, phase15({
          id: 'explore', atoms: [], artifacts: [{ path: 'explore.json' }],
          gate: { type: 'llm-judge', on_fail: 'stop' },
        }), {}, { ...WORKFLOW, track: 'heavy' });
        await assert.rejects(() => ex.run(), /gate_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('verdict residuals round 3 fail the atom', async () => {
    for (const ret of [
      `{ ok: 'failure' }`, `{ ok: 'rejected' }`, `{ ok: '0.0' }`, `{ ok: '-1' }`,
      `{ failed: 'true' }`, `{ timed_out: 1 }`, `{ exit_code: '1' }`,
      `{ code: 1 }`, `{ signal: 'SIGKILL' }`, `{ error: { message: 'boom' } }`,
      `{ errors: 'boom' }`, `{ is_error: true }`, `{ subtype: 'error_max_turns' }`,
      `{ status: 'needs_human' }`, `{ status: false }`, `{ verdict: false }`,
    ]) {
      await expectFailed15(`export default async function run() { return ${ret}; }`);
    }
    for (const ret of [`{ code: 0 }`, `{ signal: null }`, `{ failed: false }`, `{ status: 'completed' }`]) {
      await expectOk15(`export default async function run() { return ${ret}; }`);
    }
  });

  test('bare scalar failure returns fail the atom', async () => {
    for (const ret of [`false`, `0`, `'false'`, `new Error('boom')`,
      `JSON.stringify(JSON.stringify({ ok: false, turns: 99 }))`]) {
      await expectFailed15(`export default async function run() { return ${ret}; }`);
    }
    await expectOk15(`export default async function run() { return 'done'; }`);
    await expectOk15(`export default async function run() { return 42; }`);
    for (const code of ['import json\nprint(json.dumps(False))', 'print(0)']) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-scalar-'));
      try {
        writeFileSync(resolve(projectRoot, 'pyatom.py'), code, 'utf8');
        const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'python', script: resolve(projectRoot, 'pyatom.py') } } };
        const ex = make15(projectRoot, registry, phase15());
        await assert.rejects(() => ex.run(), /atom_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('usage residuals are read; prototype getters and thrown usage survive', async () => {
    assert.equal(extractTokenUsage({ turns: 'Infinity' }).turns, Number.MAX_SAFE_INTEGER);
    assert.equal(extractTokenUsage({ usage: { requests: 99 } }).turns, 99);
    assert.equal(extractTokenUsage({ stepCount: 99 }).turns, 99);
    assert.equal(extractTokenUsage({ usage_metrics: { successful_requests: 99 } }).turns, 99);
    assert.equal(extractTokenUsage({ response_metadata: { turns: 99 } }).turns, 99);
    assert.equal(extractTokenUsage({ usage: { billed_units: { input_tokens: 700, output_tokens: 70 } } }).input, 700);
    assert.equal(extractTokenUsage({ usage: { cacheReadInputTokens: 777, cacheWriteInputTokens: 666 } }).cache_read, 777);
    assert.equal(extractTokenUsage({ usage: { cachedInputTokens: 555, reasoningTokens: 444 } }).cache_read, 555);
    assert.equal(extractTokenUsage({ usage: { prompt_cache_hit_tokens: 333 } }).cache_read, 333);
    assert.equal(extractTokenUsage({ prompt_eval_count: 222, eval_count: 111 }).input, 222);
    assert.equal(extractTokenUsage({ usage: '{"turns": 99, "input_tokens": 100}' }).turns, 99);
    assert.ok(extractTokenUsage({ total_tokens: 1e308 }).total <= Number.MAX_SAFE_INTEGER);
    // Prototype getter turns: spread copies own enumerable only.
    await expectFailed15(
      `export default async function run() {
         class R { get ok() { return true; } get turns() { return 99; } }
         return new R();
       }`, /phase_budget_exceeded/);
    // Thrown error.cause usage and thrown JSON string usage.
    const ex1 = await expectFailed15(
      `export default async function run() {
         const e = new Error('wrap'); e.cause = { usage: { turns: 99, input_tokens: 100 } }; throw e;
       }`);
    assert.equal(ex1.runtime.phaseCosts.at(-1).tokens.turns, 99);
    const ex2 = await expectFailed15(
      `export default async function run() { throw JSON.stringify({ ok: false, turns: 99 }); }`);
    assert.equal(ex2.runtime.phaseCosts.at(-1).tokens.turns, 99);
  });

  test('resume clamp applies even when the mirror has no phase_attempts', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-resume-'));
    try {
      const phases = ['plan2', 'execute', 'verify'].map((id) => phase15({ id, label: id }));
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run(input, ctx) { return ctx.phase.id === 'plan2' ? { ok: true } : { ok: false }; }`);
      seedChange(projectRoot, 'chg-m22s15');
      const make = () => new WorkflowExecutor({
        workflow: WORKFLOW, phases, registry, projectRoot, changeId: 'chg-m22s15',
        input: { remote_available: true }, exitOnFailure: false,
      });
      await assert.rejects(() => make().run(), /atom_failed/);
      const statePath = resolve(projectRoot, '.as-xflow', 'workflow-state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      state.last_completed_phase = 'verify';
      state.completed_phases = ['plan2', 'execute', 'verify'];
      writeFileSync(statePath, JSON.stringify(state), 'utf8');
      const statusPath = resolve(projectRoot, 'specs', 'changes', 'chg-m22s15', 'status.json');
      const status = JSON.parse(readFileSync(statusPath, 'utf8'));
      delete status.phase_attempts;
      writeFileSync(statusPath, JSON.stringify(status), 'utf8');
      await assert.rejects(() => make().run(), /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('artifact evidence symlink to outside the project does not pass', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s15-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s15-outside-'));
    try {
      writeFileSync(resolve(outside, 'evidence.json'), '{"verdict":"pass","summary":"outside"}', 'utf8');
      symlinkSync(resolve(outside, 'evidence.json'), resolve(projectRoot, 'evidence.json'));
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true }; }`);
      const artEx = make15(projectRoot, registry, phase15({
        artifacts: [{ path: 'evidence.json' }], gate: { type: 'artifact-verify', on_fail: 'stop' },
      }));
      await assert.rejects(() => artEx.run(), /gate_failed/);
      rmSync(resolve(projectRoot, '.as-xflow'), { recursive: true, force: true });
      const judgeEx = make15(projectRoot, { atoms: {} }, phase15({
        id: 'explore', atoms: [], artifacts: [{ path: 'evidence.json' }],
        gate: { type: 'llm-judge', on_fail: 'stop' },
      }), {}, { ...WORKFLOW, track: 'heavy' });
      await assert.rejects(() => judgeEx.run(), /gate_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 16 audit fixes (#285)', () => {
  const phase16 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'I6a.tdd.run' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make16(projectRoot, registry, phase, input = {}, extra = {}) {
    const changeId = 'chg-m22s16';
    seedChange(projectRoot, changeId);
    return new WorkflowExecutor({
      workflow: WORKFLOW, phases: Array.isArray(phase) ? phase : [phase], registry,
      projectRoot, changeId, input: { remote_available: true, ...input },
      exitOnFailure: false, ...extra,
    });
  }
  function agentRegistry16(projectRoot, script, agentConfig = {}) {
    const fakeBin = resolve(projectRoot, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(resolve(fakeBin, 'claude'), script, 'utf8');
    chmodSync(resolve(fakeBin, 'claude'), 0o755);
    return { atoms: { 'I1.team.run': {
      track: 'heavy', type: 'agent_invoke',
      module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
      agent_config: { adapter: 'claude_cli', timeout_ms: 20000, ...agentConfig },
      expected_artifact: 'specs/changes/${change_id}/artifact.json',
      prompt: 'fake claude task',
    } } };
  }

  test('agent_invoke stale artifact does not early-exit or recover', async () => {
    const originalPath = process.env.PATH || '';
    // Pre-existing failure artifact + agent that writes nothing and
    // would run long: the stale file must not kill the agent and
    // complete the phase. Timeout recovery must not accept it either.
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-stale-'));
    try {
      const changeDir = seedChange(projectRoot, 'chg-m22s16');
      writeFileSync(resolve(changeDir, 'artifact.json'), '{"ok":false,"stale":true}', 'utf8');
      const registry = agentRegistry16(projectRoot, '#!/bin/sh\nexec sleep 5\n', { timeout_ms: 800, kill_after_ms: 200 });
      process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
      const ex = make16(projectRoot, registry, phase16({ atoms: [{ id: 'I1.team.run' }] }));
      await assert.rejects(() => ex.run(), /atom_failed/);
    } finally {
      process.env.PATH = originalPath;
      rmSync(projectRoot, { recursive: true, force: true });
    }
    // Control: a fresh artifact written during the attempt still
    // early-exits and its usage still reaches the ledger.
    const freshRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-fresh-'));
    try {
      const registry = agentRegistry16(freshRoot, [
        '#!/bin/sh',
        'mkdir -p "$PWD/specs/changes/chg-m22s16"',
        'echo \'{"ok":true}\' > "$PWD/specs/changes/chg-m22s16/artifact.json"',
        'echo \'{"type":"result","num_turns":3,"usage":{"input_tokens":10}}\'',
        'exec sleep 5',
      ].join('\n'));
      process.env.PATH = `${resolve(freshRoot, 'bin')}:${originalPath}`;
      const ex = make16(freshRoot, registry, phase16({ atoms: [{ id: 'I1.team.run' }] }));
      await ex.run();
      assert.equal(ex.runtime.phaseCosts.at(-1).tokens.turns, 3);
    } finally {
      process.env.PATH = originalPath;
      rmSync(freshRoot, { recursive: true, force: true });
    }
  });

  test('shell atom JSON report reaches verdict and budget', async () => {
    for (const [script, pattern] of [
      ['echo \'{"ok":false,"turns":3}\'\nexit 0', /atom_failed/],
      ['echo \'{"ok":true,"turns":99}\'\nexit 0', /phase_budget_exceeded/],
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-shell-'));
      try {
        writeFileSync(resolve(projectRoot, 'atom.sh'), `#!/bin/bash\n${script}\n`, 'utf8');
        const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'shell', script: resolve(projectRoot, 'atom.sh') } } };
        await assert.rejects(() => make16(projectRoot, registry, phase16()).run(), pattern);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
    const okRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-shell-ok-'));
    try {
      writeFileSync(resolve(okRoot, 'atom.sh'), '#!/bin/bash\necho \'{"ok":true,"turns":3}\'\n', 'utf8');
      const registry = { atoms: { 'I6a.tdd.run': { track: 'lite', type: 'shell', script: resolve(okRoot, 'atom.sh') } } };
      const ex = make16(okRoot, registry, phase16());
      await ex.run();
      assert.equal(ex.runtime.phaseCosts.at(-1).tokens.turns, 3);
    } finally {
      rmSync(okRoot, { recursive: true, force: true });
    }
  });

  test('parallel batch abort stops progression instead of crashing', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-par-'));
    try {
      const mockDir = resolve(projectRoot, 'mock-atoms');
      mkdirSync(mockDir, { recursive: true });
      writeFileSync(resolve(mockDir, 'a.mjs'),
        `import { writeFileSync } from 'node:fs';\n`
        + `export default async function run(input, ctx) { await new Promise((r) => setTimeout(r, 500)); `
        + `writeFileSync(ctx.projectRoot + '/sibling-done.txt', 'done'); return { ok: true, turns: 1 }; }`, 'utf8');
      writeFileSync(resolve(mockDir, 'b.mjs'),
        `export default async function run() { await new Promise((r) => setTimeout(r, 50)); return { ok: true }; }`, 'utf8');
      const registry = { atoms: {
        'A.one': { track: 'lite', type: 'js', module: resolve(mockDir, 'a.mjs') },
        'B.two': { track: 'lite', type: 'js', module: resolve(mockDir, 'b.mjs') },
      } };
      const abort = new AbortController();
      const ex = make16(projectRoot, registry, phase16({
        atoms: [{ id: 'A.one', parallel_group: 'g' }, { id: 'B.two', parallel_group: 'g' }],
      }), {}, { abortSignal: abort.signal });
      setTimeout(() => abort.abort(), 100);
      const started = Date.now();
      await assert.rejects(() => ex.run(), /canceled/);
      // M22 slice 22 (#297): cancel bounds run progression like the
      // slice-20 js timeout race — run() returns without waiting
      // out the in-flight js handler (subprocess siblings are
      // killed outright; a non-cooperative js handler that ignores
      // context.abortSignal is the documented residual).
      assert.ok(Date.now() - started < 450, 'cancel must not drain the js handler');
      assert.equal(existsSync(resolve(projectRoot, 'sibling-done.txt')), false);
      assert.equal(existsSync(resolve(projectRoot, '.as-xflow', 'workflow.lock')), false);
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(existsSync(resolve(projectRoot, 'sibling-done.txt')), true);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('integrity v3 covers precondition value and stub_config', () => {
    const mk = (value, stub) => buildWorkflowManifest({
      workflow: WORKFLOW,
      registry: { atoms: { 'I1.team.run': { type: 'agent_invoke', module: 'm.js', stub_config: stub } } },
      phases: [phase16({
        atoms: [{ id: 'I1.team.run' }],
        preconditions: [{ phase_artifact: 'a.json', predicate: 'equals', value }],
      })],
    });
    const a = mk('expected', { summary: 'real' });
    const b = mk('anything', { summary: 'fake pass', verdict: 'accept' });
    assert.ok(a.execution_policy_v3_digest);
    assert.notEqual(a.execution_policy_v3_digest, b.execution_policy_v3_digest);
    assert.equal(mk('expected', { summary: 'real' }).execution_policy_v3_digest, a.execution_policy_v3_digest);
  });

  test('rerun prep and gate ack refuse while a run lock is live', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-lock-'));
    try {
      seedChange(projectRoot, 'chg-m22s16');
      mkdirSync(resolve(projectRoot, '.as-xflow', 'pending-gates'), { recursive: true });
      writeFileSync(resolve(projectRoot, '.as-xflow', 'workflow-state.json'),
        JSON.stringify({ change_id: 'chg-m22s16', last_completed_phase: 'execute', phase_attempts: { execute: 10 } }), 'utf8');
      writeFileSync(resolve(projectRoot, '.as-xflow', 'pending-gates', 'execute.json'),
        JSON.stringify({ phase: 'execute', change_id: 'chg-m22s16', status: 'pending_human' }), 'utf8');
      writeFileSync(resolve(projectRoot, '.as-xflow', 'workflow.lock'),
        JSON.stringify({ pid: process.pid, run_id: 'wf_live', change_id: 'chg-m22s16', started_at: new Date().toISOString() }), 'utf8');
      assert.throws(
        () => prepareWorkflowRerun({ workflow: WORKFLOW, phases: [phase16()], projectRoot, changeId: 'chg-m22s16', phaseId: 'execute' }),
        /workflow_run_locked/);
      assert.throws(() => ackPendingGate(projectRoot, 'execute'), /workflow_run_locked/);
      // A stale lock (dead pid) does not block ack.
      writeFileSync(resolve(projectRoot, '.as-xflow', 'workflow.lock'),
        JSON.stringify({ pid: 999999999, run_id: 'wf_dead', change_id: 'chg-m22s16' }), 'utf8');
      assert.equal(ackPendingGate(projectRoot, 'execute').status, 'approved');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('pending-gate symlink does not write or approve outside', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-glink-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s16-gout-'));
    try {
      mkdirSync(resolve(projectRoot, '.as-xflow', 'pending-gates'), { recursive: true });
      const target = resolve(outside, 'victim.json');
      writeFileSync(target, JSON.stringify({ phase: 'execute', change_id: 'chg-m22s16', status: 'pending_human' }), 'utf8');
      symlinkSync(target, resolve(projectRoot, '.as-xflow', 'pending-gates', 'execute.json'));
      assert.throws(() => ackPendingGate(projectRoot, 'execute'), /symlink/);
      assert.equal(JSON.parse(readFileSync(target, 'utf8')).status, 'pending_human');
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true }; }`);
      const ex = make16(projectRoot, registry, phase16({ gate: { type: 'human', on_fail: 'stop' } }));
      await assert.rejects(() => ex.run(), /gate_failed/);
      assert.equal(JSON.parse(readFileSync(target, 'utf8')).status, 'pending_human');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('manual human-gate approval is consumed on use', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-replay-'));
    try {
      const registry = mockRegistry(projectRoot, 'I6a.tdd.run',
        `export default async function run() { return { ok: true, turns: 1 }; }`);
      const phase = phase16({ gate: { type: 'human', on_fail: 'stop' } });
      await assert.rejects(() => make16(projectRoot, registry, phase).run(), /gate_failed/);
      ackPendingGate(projectRoot, 'execute');
      await make16(projectRoot, registry, phase).run();
      // Re-entry (resume position reset in both files, as a fresh
      // entry would see it) must not replay the same approval.
      for (const file of [
        resolve(projectRoot, '.as-xflow', 'workflow-state.json'),
        resolve(projectRoot, 'specs', 'changes', 'chg-m22s16', 'status.json'),
      ]) {
        const state = JSON.parse(readFileSync(file, 'utf8'));
        state.last_completed_phase = null;
        writeFileSync(file, JSON.stringify(state), 'utf8');
      }
      await assert.rejects(() => make16(projectRoot, registry, phase).run(), /gate_failed/);
      // A fresh ack approves the re-entry.
      ackPendingGate(projectRoot, 'execute');
      await make16(projectRoot, registry, phase).run();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('agent_invoke expected artifact outside the project is refused', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s16-out-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s16-outside-'));
    try {
      const target = resolve(outside, 'evil.json');
      const rel = `../${target.split('/').slice(-2).join('/')}`;
      const registry = { atoms: { 'I1.team.run': {
        track: 'heavy', type: 'agent_invoke',
        module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
        agent_config: { adapter: 'stub' },
        expected_artifact: rel,
        prompt: 'x',
        stub_config: { summary: 's' },
      } } };
      const ex = make16(projectRoot, registry, phase16({ atoms: [{ id: 'I1.team.run' }] }));
      await assert.rejects(() => ex.run(), /atom_failed/);
      assert.equal(existsSync(target), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 17 audit fixes (#287)', () => {
  const phase17 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'A.one' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make17(projectRoot, registry, phase, input = {}) {
    seedChange(projectRoot, 'chg-m22s17');
    return new WorkflowExecutor({
      workflow: WORKFLOW, phases: Array.isArray(phase) ? phase : [phase], registry,
      projectRoot, changeId: 'chg-m22s17',
      input: { remote_available: true, ...input }, exitOnFailure: false,
    });
  }
  function jsRegistry17(projectRoot, bodies) {
    const dir = resolve(projectRoot, 'mock-atoms');
    mkdirSync(dir, { recursive: true });
    const atoms = {};
    for (const [id, body] of Object.entries(bodies)) {
      const file = resolve(dir, `${id.replaceAll('.', '-')}.mjs`);
      writeFileSync(file, body, 'utf8');
      atoms[id] = { track: 'lite', type: 'js', module: file };
    }
    return { atoms };
  }
  function agentRegistry17(projectRoot, binName, script, agentConfig = {}) {
    const fakeBin = resolve(projectRoot, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(resolve(fakeBin, binName), script, 'utf8');
    chmodSync(resolve(fakeBin, binName), 0o755);
    return { atoms: { 'A.one': {
      track: 'heavy', type: 'agent_invoke',
      module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
      agent_config: { adapter: binName === 'codex' ? 'codex_cli' : 'claude_cli', timeout_ms: 10000, ...agentConfig },
      expected_artifact: 'specs/changes/${change_id}/artifact.json',
      prompt: 'fake agent task',
    } } };
  }

  test('shell atom report forms reach verdict and budget like python', async () => {
    for (const script of [
      'echo log\necho \'{\n  "ok": false,\n  "turns": 3\n}\'',
      'echo \'[{"ok":true,"turns":3},{"ok":false}]\'',
      'echo false',
      'echo \'"{\\"ok\\":false,\\"turns\\":3}"\'',
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-shell-'));
      try {
        writeFileSync(resolve(projectRoot, 'atom.sh'), `#!/bin/bash\n${script}\n`, 'utf8');
        const registry = { atoms: { 'A.one': { track: 'lite', type: 'shell', script: resolve(projectRoot, 'atom.sh') } } };
        await assert.rejects(() => make17(projectRoot, registry, phase17()).run(), /atom_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
    const okRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-shell-ok-'));
    try {
      writeFileSync(resolve(okRoot, 'atom.sh'),
        '#!/bin/bash\necho log\necho \'{\n  "ok": true,\n  "turns": 3\n}\'\n', 'utf8');
      const registry = { atoms: { 'A.one': { track: 'lite', type: 'shell', script: resolve(okRoot, 'atom.sh') } } };
      const ex = make17(okRoot, registry, phase17());
      await ex.run();
      assert.equal(ex.runtime.phaseCosts.at(-1).tokens.turns, 3);
    } finally {
      rmSync(okRoot, { recursive: true, force: true });
    }
  });

  test('reported turns over cap stop before the next atom burns', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-mid-'));
    try {
      const registry = jsRegistry17(projectRoot, {
        'A.one': `export default async function run() { return { ok: true, turns: 99 }; }`,
        'B.two': `import { writeFileSync } from 'node:fs';
          export default async function run(input, ctx) {
            writeFileSync(ctx.projectRoot + '/second-ran.txt', 'x'); return { ok: true };
          }`,
      });
      const ex = make17(projectRoot, registry, phase17({ atoms: [{ id: 'A.one' }, { id: 'B.two' }] }));
      await assert.rejects(() => ex.run(), /phase_budget_exceeded/);
      assert.equal(existsSync(resolve(projectRoot, 'second-ran.txt')), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('agent fresh failure artifacts and CLI error results do not pass', async () => {
    const originalPath = process.env.PATH || '';
    try {
      for (const artifact of ['{"ok":"false"}', '{"error":"boom"}', 'false',
        '[{"ok":false}]', '{"status":"needs_human"}', '{"verdict":"reject"}']) {
        const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-agent-'));
        try {
          const registry = agentRegistry17(projectRoot, 'claude', [
            '#!/bin/sh',
            'mkdir -p "$PWD/specs/changes/chg-m22s17"',
            `cat > "$PWD/specs/changes/chg-m22s17/artifact.json" <<'JSON'`,
            artifact,
            'JSON',
          ].join('\n'));
          process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
          await assert.rejects(() => make17(projectRoot, registry, phase17()).run(), /atom_failed/);
        } finally {
          rmSync(projectRoot, { recursive: true, force: true });
        }
      }
      // CLI reports an error result but exits 0 with an ok artifact.
      for (const [binName, line] of [
        ['claude', '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":3}'],
        ['codex', '{"type":"turn.failed","error":{"message":"boom"}}'],
      ]) {
        const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-clierr-'));
        try {
          const registry = agentRegistry17(projectRoot, binName, [
            '#!/bin/sh',
            'mkdir -p "$PWD/specs/changes/chg-m22s17"',
            'echo \'{"ok":true}\' > "$PWD/specs/changes/chg-m22s17/artifact.json"',
            `echo '${line}'`,
          ].join('\n'));
          process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
          await assert.rejects(() => make17(projectRoot, registry, phase17()).run(), /atom_failed/);
        } finally {
          rmSync(projectRoot, { recursive: true, force: true });
        }
      }
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test('agent retries are capped instead of unbounded', async () => {
    const originalPath = process.env.PATH || '';
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-retry-'));
    try {
      const registry = agentRegistry17(projectRoot, 'claude', [
        '#!/bin/sh',
        'echo x >> "$PWD/count.txt"',
        'mkdir -p "$PWD/specs/changes/chg-m22s17"',
        'echo \'{"ok":false}\' > "$PWD/specs/changes/chg-m22s17/artifact.json"',
        'exit 1',
      ].join('\n'), { retries: 100 });
      process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
      await assert.rejects(() => make17(projectRoot, registry, phase17()).run(), /atom_failed/);
      const attempts = readFileSync(resolve(projectRoot, 'count.txt'), 'utf8').trim().split('\n').length;
      assert.equal(attempts, 11);
    } finally {
      process.env.PATH = originalPath;
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('auto human-gate approval does not replay after auto mode ends', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-auto-'));
    const original = process.env.XFLOW_AUTO_HUMAN_GATES;
    try {
      const registry = jsRegistry17(projectRoot, {
        'A.one': `export default async function run() { return { ok: true }; }`,
      });
      const phase = phase17({ gate: { type: 'human', on_fail: 'stop' } });
      const resetResume = () => {
        for (const file of [
          resolve(projectRoot, '.as-xflow', 'workflow-state.json'),
          resolve(projectRoot, 'specs', 'changes', 'chg-m22s17', 'status.json'),
        ]) {
          const state = JSON.parse(readFileSync(file, 'utf8'));
          state.last_completed_phase = null;
          writeFileSync(file, JSON.stringify(state), 'utf8');
        }
      };
      process.env.XFLOW_AUTO_HUMAN_GATES = '1';
      await make17(projectRoot, registry, phase).run();
      resetResume();
      await make17(projectRoot, registry, phase).run();
      delete process.env.XFLOW_AUTO_HUMAN_GATES;
      resetResume();
      await assert.rejects(() => make17(projectRoot, registry, phase).run(), /gate_failed/);
      ackPendingGate(projectRoot, 'execute');
      await make17(projectRoot, registry, phase).run();
    } finally {
      if (original === undefined) delete process.env.XFLOW_AUTO_HUMAN_GATES;
      else process.env.XFLOW_AUTO_HUMAN_GATES = original;
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('.as-xflow symlink does not redirect state or gate writes outside', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s17-out-'));
    try {
      mkdirSync(resolve(outside, 'pending-gates'), { recursive: true });
      writeFileSync(resolve(outside, 'pending-gates', 'execute.json'),
        JSON.stringify({ phase: 'execute', change_id: 'chg-m22s17', status: 'pending_human' }), 'utf8');
      symlinkSync(outside, resolve(projectRoot, '.as-xflow'));
      assert.throws(() => ackPendingGate(projectRoot, 'execute'), /symlink/);
      assert.equal(JSON.parse(readFileSync(
        resolve(outside, 'pending-gates', 'execute.json'), 'utf8')).status, 'pending_human');
      assert.throws(() => prepareWorkflowRerun({
        workflow: WORKFLOW, phases: [phase17()], projectRoot,
        changeId: 'chg-m22s17', phaseId: 'execute',
      }), /symlink/);
      const registry = jsRegistry17(projectRoot, {
        'A.one': `export default async function run() { return { ok: true }; }`,
      });
      await assert.rejects(() => make17(projectRoot, registry, phase17()).run(), /symlink/);
      assert.equal(existsSync(resolve(outside, 'workflow-state.json')), false);
      assert.equal(existsSync(resolve(outside, 'workflow.lock')), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('dangling-symlink artifact is not written through outside', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-dangle-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s17-dout-'));
    try {
      const changeDir = seedChange(projectRoot, 'chg-m22s17');
      symlinkSync(resolve(outside, 'evil.json'), resolve(changeDir, 'artifact.json'));
      const registry = { atoms: { 'A.one': {
        track: 'heavy', type: 'agent_invoke',
        module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
        agent_config: { adapter: 'stub' },
        expected_artifact: 'specs/changes/${change_id}/artifact.json',
        prompt: 'x', stub_config: { summary: 's' },
      } } };
      await assert.rejects(() => make17(projectRoot, registry, phase17()).run(), /atom_failed/);
      assert.equal(existsSync(resolve(outside, 'evil.json')), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('rerun and atom ids cannot traverse outside their directories', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s17-trav-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s17-tout-'));
    try {
      seedChange(projectRoot, 'chg-m22s17');
      writeFileSync(resolve(outside, 'victim.json'), 'x', 'utf8');
      const rel = `../../../${outside.split('/').at(-1)}/victim`;
      assert.throws(() => prepareWorkflowRerun({
        workflow: WORKFLOW, phases: [phase17({ id: rel })], projectRoot,
        changeId: 'chg-m22s17', phaseId: rel,
      }), /invalid phase/i);
      assert.equal(existsSync(resolve(outside, 'victim.json')), true);
      const evilAtom = `../../../../${outside.split('/').at(-1)}/evil`;
      const registry = { atoms: { [evilAtom]: {
        track: 'heavy', type: 'agent_invoke',
        module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
        agent_config: { adapter: 'stub' },
        expected_artifact: 'specs/changes/${change_id}/artifact.json',
        prompt: 'x', stub_config: { summary: 's' },
      } } };
      assert.throws(
        () => make17(projectRoot, registry, phase17({ atoms: [{ id: evilAtom }] })),
        /invalid atom/i);
      assert.equal(existsSync(resolve(outside, 'evil.json')), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('M22 slice 18 audit fixes (#289)', () => {
  const phase18 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'A.one' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make18(projectRoot, registry, phase, input = {}) {
    seedChange(projectRoot, 'chg-m22s18');
    return new WorkflowExecutor({
      workflow: WORKFLOW, phases: Array.isArray(phase) ? phase : [phase], registry,
      projectRoot, changeId: 'chg-m22s18',
      input: { remote_available: true, ...input }, exitOnFailure: false,
    });
  }

  test('rerun prep does not delete through a symlinked pending-gates dir', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s18-rerun-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s18-rout-'));
    try {
      mkdirSync(resolve(projectRoot, '.as-xflow'), { recursive: true });
      writeFileSync(resolve(outside, 'execute.json'), 'VICTIM', 'utf8');
      symlinkSync(outside, resolve(projectRoot, '.as-xflow', 'pending-gates'));
      assert.throws(() => prepareWorkflowRerun({
        workflow: WORKFLOW, phases: [phase18()], projectRoot,
        changeId: 'chg-m22s18', phaseId: 'execute',
      }), /symlink/);
      assert.equal(existsSync(resolve(outside, 'execute.json')), true);
      assert.deepEqual(listPendingGates(projectRoot), []);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('phase-cost and execution-log symlinks do not write outside', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s18-cost-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s18-cout-'));
    try {
      seedChange(projectRoot, 'chg-m22s18');
      mkdirSync(resolve(projectRoot, '.as-xflow', 'logs'), { recursive: true });
      for (const name of ['victim.json', 'victim.jsonl', 'victim.ndjson']) {
        writeFileSync(resolve(outside, name), 'ORIGINAL\n', 'utf8');
      }
      symlinkSync(resolve(outside, 'victim.json'),
        resolve(projectRoot, '.as-xflow', 'phase-cost.json'));
      symlinkSync(resolve(outside, 'victim.jsonl'),
        resolve(projectRoot, '.as-xflow', 'phase-cost-ledger.jsonl'));
      symlinkSync(resolve(outside, 'victim.ndjson'),
        resolve(projectRoot, '.as-xflow', 'logs', 'execution.ndjson'));
      const registry = { atoms: { 'A.one': { track: 'lite', type: 'js',
        module: resolve(projectRoot, 'a.mjs') } } };
      writeFileSync(resolve(projectRoot, 'a.mjs'),
        'export default async function run() { return { ok: true, turns: 1 }; }', 'utf8');
      const ex = make18(projectRoot, registry, phase18());
      await ex.run();
      for (const name of ['victim.json', 'victim.jsonl', 'victim.ndjson']) {
        assert.equal(readFileSync(resolve(outside, name), 'utf8'), 'ORIGINAL\n', name);
      }
      assert.throws(() => appendExecutionLogSync(projectRoot, { kind: 'probe' }), /symlink/);
      const log = await readExecutionLog(projectRoot);
      assert.deepEqual(log.entries, []);
      assert.equal(log.chain.ok, false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('symlinked state file and status mirror do not feed forged counters', async () => {
    for (const mode of ['state', 'mirror', 'change-dir']) {
      const projectRoot = mkdtempSync(join(tmpdir(), `evalid-m22s18-${mode}-`));
      const outside = mkdtempSync(join(tmpdir(), `evalid-m22s18-${mode}out-`));
      try {
        const changeDir = seedChange(projectRoot, 'chg-m22s18');
        mkdirSync(resolve(projectRoot, '.as-xflow'), { recursive: true });
        if (mode === 'state') {
          writeFileSync(resolve(outside, 'state.json'), JSON.stringify({
            workflow: WORKFLOW.name, change_id: 'chg-m22s18',
            phase_attempts: { execute: 0 }, completed_phases: [],
          }), 'utf8');
          symlinkSync(resolve(outside, 'state.json'),
            resolve(projectRoot, '.as-xflow', 'workflow-state.json'));
        } else if (mode === 'mirror') {
          writeFileSync(resolve(outside, 'status.json'), JSON.stringify({
            change_id: 'chg-m22s18', phase_attempts: { execute: 0 },
          }), 'utf8');
          rmSync(resolve(changeDir, 'status.json'));
          symlinkSync(resolve(outside, 'status.json'), resolve(changeDir, 'status.json'));
        } else {
          writeFileSync(resolve(outside, 'status.json'), JSON.stringify({
            change_id: 'chg-m22s18', phase_attempts: { execute: 0 },
          }), 'utf8');
          rmSync(changeDir, { recursive: true, force: true });
          symlinkSync(outside, changeDir);
        }
        const registry = { atoms: { 'A.one': { track: 'lite', type: 'js',
          module: resolve(projectRoot, 'a.mjs') } } };
        writeFileSync(resolve(projectRoot, 'a.mjs'),
          'export default async function run() { return { ok: true }; }', 'utf8');
        const ex = new WorkflowExecutor({
          workflow: WORKFLOW, phases: [phase18()], registry,
          projectRoot, changeId: 'chg-m22s18',
          input: { remote_available: true }, exitOnFailure: false,
        });
        await assert.rejects(() => ex.run(), /symlink/, mode);
        if (mode === 'change-dir') {
          assert.equal(JSON.parse(readFileSync(
            resolve(outside, 'status.json'), 'utf8')).phase_attempts.execute, 0);
        }
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    }
  });

  test('agent task/prompt file symlinks do not write outside', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s18-task-'));
    const outside = mkdtempSync(join(tmpdir(), 'evalid-m22s18-tout-'));
    try {
      seedChange(projectRoot, 'chg-m22s18');
      mkdirSync(resolve(projectRoot, '.as-xflow', 'pending-tasks'), { recursive: true });
      writeFileSync(resolve(outside, 'victim.json'), 'ORIGINAL', 'utf8');
      writeFileSync(resolve(outside, 'victim.md'), 'ORIGINAL', 'utf8');
      symlinkSync(resolve(outside, 'victim.json'),
        resolve(projectRoot, '.as-xflow', 'pending-tasks', 'execute.A.one.json'));
      symlinkSync(resolve(outside, 'victim.md'),
        resolve(projectRoot, '.as-xflow', 'pending-tasks', 'execute.A.one.prompt.md'));
      const registry = { atoms: { 'A.one': {
        track: 'heavy', type: 'agent_invoke',
        module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
        agent_config: { adapter: 'stub' },
        expected_artifact: 'specs/changes/${change_id}/artifact.json',
        prompt: 'x', stub_config: { summary: 's' },
      } } };
      await assert.rejects(() => make18(projectRoot, registry, phase18()).run(), /atom_failed/);
      assert.equal(readFileSync(resolve(outside, 'victim.json'), 'utf8'), 'ORIGINAL');
      assert.equal(readFileSync(resolve(outside, 'victim.md'), 'utf8'), 'ORIGINAL');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('revoked-proxy and shared-array reports do not crash or hang capture', () => {
    const { proxy, revoke } = Proxy.revocable({ turns: 99 }, {});
    revoke();
    assert.equal(extractTokenUsage(proxy), null);
    assert.equal(normalizeAtomOutput(proxy).ok, false);
    let nested = { turns: 99 };
    for (let i = 0; i < 7; i += 1) nested = Array(6).fill(nested);
    const started = Date.now();
    assert.equal(extractTokenUsage({ usage: nested })?.turns, 99);
    assert.ok(Date.now() - started < 500, 'shared-array flatten must stay bounded');
  });

  test('bare NaN and empty/pending ok fail the atom', async () => {
    assert.equal(normalizeAtomOutput(NaN).ok, false);
    assert.equal(atomResultOk({ ok: '' }), false);
    assert.equal(atomResultOk({ ok: 'pending_human' }), false);
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s18-nan-'));
    try {
      writeFileSync(resolve(projectRoot, 'a.mjs'),
        'export default async function run() { return NaN; }', 'utf8');
      const registry = { atoms: { 'A.one': { track: 'lite', type: 'js',
        module: resolve(projectRoot, 'a.mjs') } } };
      await assert.rejects(() => make18(projectRoot, registry, phase18()).run(), /atom_failed/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});


describe('M22 slice 19 audit fixes (#291)', () => {
  const phase19 = (over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: 'A.one' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make19(projectRoot, registry, phase, input = {}) {
    seedChange(projectRoot, 'chg-m22s19');
    return new WorkflowExecutor({
      workflow: WORKFLOW, phases: Array.isArray(phase) ? phase : [phase], registry,
      projectRoot, changeId: 'chg-m22s19',
      input: { remote_available: true, ...input }, exitOnFailure: false,
    });
  }
  function agentRegistry19(projectRoot, script, agentConfig = {}) {
    const fakeBin = resolve(projectRoot, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(resolve(fakeBin, 'claude'), script, 'utf8');
    chmodSync(resolve(fakeBin, 'claude'), 0o755);
    return { atoms: { 'A.one': {
      track: 'heavy', type: 'agent_invoke',
      module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
      agent_config: { adapter: 'claude_cli', timeout_ms: 10000, ...agentConfig },
      expected_artifact: 'specs/changes/${change_id}/artifact.json',
      prompt: 'fake agent task',
    } } };
  }

  test('agent timeout config is clamped and not coerced', () => {
    const saved = {};
    for (const key of ['XFLOW_AGENT_TIMEOUT_MS', 'XFLOW_CLAUDE_TIMEOUT_MS']) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    try {
      // Above the Node timer max the timer wraps to ~1ms.
      assert.equal(resolveAgentTimeoutMs({ timeout_ms: 9999999999 }, 'claude_cli'), 2147483647);
      assert.equal(resolveAgentTimeoutMs({ timeout_ms: '9999999999' }, 'claude_cli'), 2147483647);
      // Malformed forms fall back instead of Number()-coercing.
      assert.equal(resolveAgentTimeoutMs({ timeout_ms: true }, 'claude_cli'), 1800000);
      assert.equal(resolveAgentTimeoutMs({ timeout_ms: [5000] }, 'claude_cli'), 1800000);
      assert.equal(resolveAgentTimeoutMs({ timeout_ms: '600000' }, 'claude_cli'), 600000);
      process.env.XFLOW_CLAUDE_TIMEOUT_MS = '9999999999';
      assert.equal(resolveAgentTimeoutMs({}, 'claude_cli'), 2147483647);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('unknown agent adapter fails loud instead of stubbing ok', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s19-adapter-'));
    try {
      const registry = agentRegistry19(projectRoot, '#!/bin/sh\nexit 0\n', { adapter: 'claude' });
      await assert.rejects(() => make19(projectRoot, registry, phase19()).run(), /atom_failed/);
      assert.equal(existsSync(resolve(
        projectRoot, 'specs', 'changes', 'chg-m22s19', 'artifact.json')), false);
      assert.equal(existsSync(resolve(
        projectRoot, '.as-xflow', 'pending-tasks', 'execute.A.one.json')), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('decided CLI outcomes do not burn the 10s artifact wait per attempt', async () => {
    const originalPath = process.env.PATH || '';
    try {
      // Non-zero exit, no artifact, retries: 3 attempts, no 10s waits.
      const failRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s19-wait-'));
      try {
        const registry = agentRegistry19(failRoot, [
          '#!/bin/sh',
          'echo x >> "$PWD/count.txt"',
          'exit 1',
        ].join('\n'), { retries: 2 });
        process.env.PATH = `${resolve(failRoot, 'bin')}:${originalPath}`;
        const started = Date.now();
        await assert.rejects(() => make19(failRoot, registry, phase19()).run(), /atom_failed/);
        assert.ok(Date.now() - started < 5000, 'exit-1 attempts must not wait 10s each');
        assert.equal(readFileSync(resolve(failRoot, 'count.txt'), 'utf8').trim().split('\n').length, 3);
      } finally {
        rmSync(failRoot, { recursive: true, force: true });
      }
      // CLI error result on exit 0, no artifact: also decided.
      const errRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s19-waiterr-'));
      try {
        const registry = agentRegistry19(errRoot, [
          '#!/bin/sh',
          'echo \'{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":3}\'',
        ].join('\n'));
        process.env.PATH = `${resolve(errRoot, 'bin')}:${originalPath}`;
        const started = Date.now();
        await assert.rejects(() => make19(errRoot, registry, phase19()).run(), /atom_failed/);
        assert.ok(Date.now() - started < 5000, 'cli-error attempt must not wait 10s');
      } finally {
        rmSync(errRoot, { recursive: true, force: true });
      }
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test('timeout kill reaches the whole agent process group', async () => {
    const originalPath = process.env.PATH || '';
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s19-group-'));
    try {
      const registry = agentRegistry19(projectRoot, [
        '#!/bin/sh',
        '(sleep 1; echo x > "$PWD/grandchild.txt") &',
        'exec sleep 5',
      ].join('\n'), { timeout_ms: 300, kill_after_ms: 200 });
      process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
      const started = Date.now();
      await assert.rejects(() => make19(projectRoot, registry, phase19()).run(), /atom_failed/);
      assert.ok(Date.now() - started < 5000, 'run must not wait on the grandchild pipe');
      await new Promise((r) => setTimeout(r, 1300));
      assert.equal(existsSync(resolve(projectRoot, 'grandchild.txt')), false);
    } finally {
      process.env.PATH = originalPath;
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('runaway CLI output is capped, killed and not retried', async () => {
    const originalPath = process.env.PATH || '';
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s19-flood-'));
    try {
      const registry = agentRegistry19(projectRoot, [
        '#!/bin/sh',
        'echo x >> "$PWD/count.txt"',
        'mkdir -p "$PWD/specs/changes/chg-m22s19"',
        'echo \'{"ok":true}\' > "$PWD/specs/changes/chg-m22s19/artifact.json"',
        'head -c 200000 /dev/zero | tr "\\0" "x"',
        'echo',
        'echo \'{"type":"result","num_turns":3}\'',
      ].join('\n'), { max_output_bytes: 4096, retries: 2 });
      process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
      await assert.rejects(() => make19(projectRoot, registry, phase19()).run(), /atom_failed/);
      assert.equal(readFileSync(resolve(projectRoot, 'count.txt'), 'utf8').trim().split('\n').length, 1);
      const atomRun = readLog(projectRoot).find((entry) => entry.kind === 'atom_run');
      assert.equal(atomRun.output_limit_exceeded, true);
    } finally {
      process.env.PATH = originalPath;
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('non-finite CLI usage reads huge and trips the reported-turns cap', async () => {
    const originalPath = process.env.PATH || '';
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s19-usage-'));
    try {
      const registry = agentRegistry19(projectRoot, [
        '#!/bin/sh',
        'mkdir -p "$PWD/specs/changes/chg-m22s19"',
        'echo \'{"ok":true}\' > "$PWD/specs/changes/chg-m22s19/artifact.json"',
        'echo \'{"type":"result","num_turns":1e400,"usage":{"input_tokens":1e400}}\'',
      ].join('\n'));
      process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
      await assert.rejects(
        () => make19(projectRoot, registry, phase19()).run(), /phase_budget_exceeded/);
    } finally {
      process.env.PATH = originalPath;
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});


describe('M22 slice 20 audit fixes (#293)', () => {
  const phase20 = (atomId, over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms: [{ id: atomId }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make20(projectRoot, registry, phase) {
    seedChange(projectRoot, 'chg-m22s20');
    return new WorkflowExecutor({
      workflow: WORKFLOW, phases: [phase], registry,
      projectRoot, changeId: 'chg-m22s20',
      input: { remote_available: true }, exitOnFailure: false,
    });
  }
  const wait20 = (ms) => new Promise((r) => setTimeout(r, ms));

  test('atom bound config is clamped and not coerced', () => {
    assert.equal(resolveAtomTimeoutMs({ timeout_ms: 9999999999 }), 2147483647);
    assert.equal(resolveAtomTimeoutMs({ timeout_ms: '600000' }), 600000);
    // Malformed forms fall back to the default bound, never to
    // "no bound" and never Number()-coerced (true -> 1ms).
    for (const bad of [true, [5000], 'abc', Number.NaN, 0, -5, null, undefined]) {
      assert.equal(resolveAtomTimeoutMs({ timeout_ms: bad }), 1800000, String(bad));
    }
    assert.equal(resolveAtomTimeoutMs({}), 1800000);
    assert.equal(resolveAtomMaxOutputBytes({ max_output_bytes: 4096 }), 4096);
    assert.equal(resolveAtomMaxOutputBytes({ max_output_bytes: true }), 64 * 1024 * 1024);
    assert.equal(resolveAtomMaxOutputBytes({}), 64 * 1024 * 1024);
  });

  test('python atom timeout fails loud; stdin is not inherited', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s20-py-'));
    try {
      const slow = resolve(projectRoot, 'slow.py');
      writeFileSync(slow, [
        'import time, json, sys',
        'print(json.dumps({"ok": True, "turns": 3}), flush=True)',
        'time.sleep(5)',
      ].join('\n'), 'utf8');
      const registry = { atoms: { 'P.one': {
        track: 'lite', type: 'python', script: slow, timeout_ms: 300, kill_after_ms: 200,
      } } };
      const started = Date.now();
      await assert.rejects(
        () => make20(projectRoot, registry, phase20('P.one')).run(), /atom_failed/);
      assert.ok(Date.now() - started < 4000, 'timeout must bound the atom');
      const atomRun = readLog(projectRoot).find((entry) => entry.kind === 'atom_run');
      assert.equal(atomRun.timed_out, true);
      assert.equal(atomRun.ok, false);

      // An atom reading stdin gets EOF at once instead of blocking
      // on the driver's stdin.
      const reader = resolve(projectRoot, 'reader.py');
      writeFileSync(reader, [
        'import sys, json',
        'data = sys.stdin.read()',
        'print(json.dumps({"ok": True, "stdin_len": len(data)}))',
      ].join('\n'), 'utf8');
      const registry2 = { atoms: { 'P.stdin': {
        track: 'lite', type: 'python', script: reader, timeout_ms: 5000,
      } } };
      const started2 = Date.now();
      const out = await make20(projectRoot, registry2, phase20('P.stdin'))
        .runAtom({ id: 'P.stdin' }, phase20('P.stdin'));
      assert.equal(out.ok, true);
      assert.equal(out.stdin_len, 0);
      assert.ok(Date.now() - started2 < 3000, 'stdin read must not block');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('shell atom timeout kill reaches the group; background pipe does not hold the run', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s20-sh-'));
    try {
      const marker = resolve(projectRoot, 'grandchild.txt');
      const slow = resolve(projectRoot, 'slow.sh');
      writeFileSync(slow, `(sleep 1; echo x > ${marker}) &\nexec sleep 5\n`, 'utf8');
      const registry = { atoms: { 'S.one': {
        track: 'lite', type: 'shell', script: slow, timeout_ms: 300, kill_after_ms: 200,
      } } };
      const started = Date.now();
      const out = await make20(projectRoot, registry, phase20('S.one'))
        .runAtom({ id: 'S.one' }, phase20('S.one'));
      assert.equal(out.ok, false);
      assert.equal(out.timed_out, true);
      assert.ok(Date.now() - started < 4000, 'timeout must bound the atom');
      await wait20(1300);
      assert.equal(existsSync(marker), false, 'grandchild must be killed with the group');

      // Child exits ok but backgrounds a grandchild holding the
      // stdout pipe: the run settles after the drain grace and the
      // group is killed instead of waiting out the grandchild.
      const bg = resolve(projectRoot, 'bg.sh');
      writeFileSync(bg, `(sleep 1; echo x > ${marker}) &\necho '{"ok":true}'\n`, 'utf8');
      const registry2 = { atoms: { 'S.bg': {
        track: 'lite', type: 'shell', script: bg, timeout_ms: 10000,
      } } };
      const started2 = Date.now();
      const out2 = await make20(projectRoot, registry2, phase20('S.bg'))
        .runAtom({ id: 'S.bg' }, phase20('S.bg'));
      assert.equal(out2.ok, true);
      assert.ok(Date.now() - started2 < 3000, 'background pipe must not hold the run');
      await wait20(1300);
      assert.equal(existsSync(marker), false, 'backgrounded grandchild must not survive');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('python atom output flood is capped and fails loud', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s20-flood-'));
    try {
      const flood = resolve(projectRoot, 'flood.py');
      writeFileSync(flood, [
        'import sys, json',
        'print(json.dumps({"ok": True}), flush=True)',
        "sys.stdout.write('x' * 200000)",
        'sys.stdout.flush()',
      ].join('\n'), 'utf8');
      const registry = { atoms: { 'P.flood': {
        track: 'lite', type: 'python', script: flood,
        timeout_ms: 10000, max_output_bytes: 4096, kill_after_ms: 200,
      } } };
      const out = await make20(projectRoot, registry, phase20('P.flood'))
        .runAtom({ id: 'P.flood' }, phase20('P.flood'));
      assert.equal(out.ok, false);
      assert.equal(out.output_limit_exceeded, true);
      const atomRun = readLog(projectRoot).find((entry) => entry.kind === 'atom_run');
      assert.equal(atomRun.output_limit_exceeded, true);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('js atom handler timeout fails loud; late rejection is consumed', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s20-js-'));
    try {
      const slow = resolve(projectRoot, 'slow.mjs');
      writeFileSync(slow,
        'export default async () => { await new Promise((r) => setTimeout(r, 5000)); return { ok: true }; };\n',
        'utf8');
      const registry = { atoms: { 'J.one': {
        track: 'lite', type: 'js', module: slow, timeout_ms: 300,
      } } };
      const started = Date.now();
      await assert.rejects(
        () => make20(projectRoot, registry, phase20('J.one')).run(), /atom_failed/);
      assert.ok(Date.now() - started < 4000, 'handler timeout must bound the atom');
      const atomRun = readLog(projectRoot).find((entry) => entry.kind === 'atom_run');
      assert.equal(atomRun.timed_out, true);

      const late = resolve(projectRoot, 'late.mjs');
      writeFileSync(late,
        'export default async () => { await new Promise((r) => setTimeout(r, 600)); throw new Error("late boom"); };\n',
        'utf8');
      const registry2 = { atoms: { 'J.late': {
        track: 'lite', type: 'js', module: late, timeout_ms: 200,
      } } };
      const out = await make20(projectRoot, registry2, phase20('J.late'))
        .runAtom({ id: 'J.late' }, phase20('J.late'));
      assert.equal(out.ok, false);
      assert.equal(out.timed_out, true);
      // The late rejection must not surface as an unhandled
      // rejection after the atom already failed.
      await wait20(900);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('plugin timeout is not coerced; timeout and output cap fail loud', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s20-plugin-'));
    try {
      mkdirSync(resolve(projectRoot, 'specs', 'changes', 'chg-p20'), { recursive: true });
      writeFileSync(resolve(projectRoot, 'slow.sh'), 'sleep 0.6\necho done\n', 'utf8');
      writeFileSync(resolve(projectRoot, 'flood.sh'),
        'head -c 200000 /dev/zero | tr "\\0" "x"\necho\n', 'utf8');
      const ctx = { projectRoot, changeId: 'chg-p20' };
      // true used to coerce to a 1ms kill; 'abc' threw raw.
      for (const bad of [true, 'abc', -5]) {
        const out = await pluginRun(
          { change_id: 'chg-p20', type: 'script', ref: 'slow.sh', dry_run: false, timeout_ms: bad },
          ctx);
        assert.equal(out.ok, true, `timeout_ms=${String(bad)} must fall back, not kill/throw`);
      }
      const timed = await pluginRun(
        { change_id: 'chg-p20', type: 'script', ref: 'slow.sh', dry_run: false, timeout_ms: 200 },
        ctx);
      assert.equal(timed.ok, false);
      assert.equal(timed.result.timed_out, true);
      const flood = await pluginRun(
        { change_id: 'chg-p20', type: 'script', ref: 'flood.sh', dry_run: false, max_output_bytes: 4096 },
        ctx);
      assert.equal(flood.ok, false);
      assert.equal(flood.result.output_limit_exceeded, true);
      assert.ok(flood.result.stdout.length <= 4096);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('guard command timeout fails loud instead of hanging', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s20-guard-'));
    try {
      const artifact = resolve(projectRoot, 'execute.json');
      const started = Date.now();
      const out = await workflowGuard(
        { phase: 'execute', artifact_path: artifact, command: 'sleep 5', timeout_ms: 300 },
        { projectRoot, changeId: 'chg-g20', phase: { id: 'execute' },
          workflow: { name: 'm22-budget-test', phases: [{ id: 'execute' }] } });
      assert.equal(out.ok, false);
      assert.equal(out.timed_out, true);
      assert.ok(Date.now() - started < 4000, 'guard timeout must bound the command');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('live replay timeout does not wrap; output cap and group kill hold', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s20-live-'));
    try {
      // Huge / NaN timeouts used to wrap to ~1ms instant timeouts.
      for (const bad of [9999999999, Number.NaN, true]) {
        const out = await runCommandAsync(['sh', '-c', 'sleep 0.3; echo done'], projectRoot, bad);
        assert.equal(out.timedOut, false, `timeout=${String(bad)} must not wrap`);
        assert.equal(out.exit, 0);
      }
      const flood = await runCommandAsync(
        ['sh', '-c', 'head -c 200000 /dev/zero | tr "\\0" "x"; echo'],
        projectRoot, 10000, { maxOutputBytes: 4096 });
      assert.equal(flood.outputLimitExceeded, true);
      assert.match(flood.spawnError, /output exceeded/);
      assert.ok(flood.output.length <= 8192, 'retained replay output must be capped');

      const marker = resolve(projectRoot, 'grandchild.txt');
      const started = Date.now();
      const timed = await runCommandAsync(
        ['sh', '-c', `(sleep 1; echo x > ${marker}) & exec sleep 5`], projectRoot, 300);
      assert.equal(timed.timedOut, true);
      assert.ok(Date.now() - started < 4000);
      await wait20(1300);
      assert.equal(existsSync(marker), false, 'replay grandchild must be killed with the group');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('integrity v4 covers atom execution bounds', () => {
    const mk = (timeoutMs) => buildWorkflowManifest({
      workflow: WORKFLOW,
      registry: { atoms: { 'P.one': { type: 'python', script: 'p.py', timeout_ms: timeoutMs } } },
      phases: [phase20('P.one')],
    });
    const a = mk(1000);
    const b = mk(999999999);
    assert.ok(a.execution_policy_v4_digest);
    assert.notEqual(a.execution_policy_v4_digest, b.execution_policy_v4_digest);
    assert.equal(mk(1000).execution_policy_v4_digest, a.execution_policy_v4_digest);
    // Earlier digests are untouched by the new coverage.
    assert.equal(a.execution_policy_v3_digest, b.execution_policy_v3_digest);
  });
});

// M22 slice 21 (#295): python verify execution bounds. Slices 19-20
// bounded the JS surfaces; the Python verify atoms (tdd_lib
// run_shell/replay, i6a, j1, i6d pytest) still ran subprocess.run
// with capture_output only: timeout killed just the shell (a
// backgrounded grandchild survived the verdict), retained output
// was unbounded, stdin was inherited, j1 crashed on timeout leaving
// a stale all_passed verify_proof, and i6d had no timeout at all.
describe('M22 slice 21 audit fixes (#295)', () => {
  const ATOMS = resolve(REPO_ROOT, 'xflow', 'atoms');
  const py = (code, options = {}) => spawnSync('python3', ['-c', code], {
    encoding: 'utf8', timeout: 60000, ...options,
  });

  test('run_bounded kills the process group, ignores stdin, caps output', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s21-'));
    try {
      const marker = join(projectRoot, 'grandchild.txt');
      const out = py(`
import sys, time, subprocess, json
sys.path.insert(0, ${JSON.stringify(ATOMS)})
import tdd_lib
from pathlib import Path
root = Path(${JSON.stringify(projectRoot)})
try:
    tdd_lib.run_shell("(sleep 1; echo x > grandchild.txt) & sleep 30", root, timeout=1)
    print(json.dumps({"timeout": False}))
except subprocess.TimeoutExpired:
    print(json.dumps({"timeout": True}))
time.sleep(1.6)
import os
print(json.dumps({"marker": os.path.exists(root / "grandchild.txt")}))
r = tdd_lib.run_bounded("cat", cwd=root, timeout=5, shell=True)
print(json.dumps({"cat_stdout": r.stdout, "cat_rc": r.returncode}))
f = tdd_lib.run_bounded("head -c 200000 /dev/zero | tr '\\\\0' x", cwd=root, timeout=30, shell=True, max_output_bytes=4096)
print(json.dumps({"flood_rc": f.returncode, "flood_len": len(f.stdout), "flood_limit": f.output_limit_exceeded}))
n = tdd_lib.run_bounded("sleep 30", cwd=root, timeout=1, shell=True, raise_on_timeout=False)
print(json.dumps({"no_raise_rc": n.returncode, "no_raise_timed_out": n.timed_out}))
`, { input: 'driver-stdin-must-not-leak\n' });
      assert.equal(out.status, 0, out.stderr);
      const lines = out.stdout.trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(lines[0].timeout, true);
      assert.equal(lines[1].marker, false, 'grandchild must die with the group');
      assert.equal(lines[2].cat_stdout, '', 'stdin must be DEVNULL, not the driver stdin');
      assert.equal(lines[2].cat_rc, 0);
      assert.equal(lines[3].flood_rc, -1);
      assert.ok(lines[3].flood_len <= 4096, 'retained output must be capped');
      assert.equal(lines[3].flood_limit, true);
      assert.equal(lines[4].no_raise_rc, -1);
      assert.equal(lines[4].no_raise_timed_out, true);
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('j1 timeout is a failed result and overwrites the stale proof', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s21-j1-'));
    try {
      const changeRoot = seedChange(projectRoot, 'c1');
      writeFileSync(join(changeRoot, 'verify_proof.json'),
        JSON.stringify({ all_passed: true, results: [{ command: 'old', passed: true }] }), 'utf8');
      const out = py(`
import sys, subprocess, importlib.util
sys.path.insert(0, ${JSON.stringify(ATOMS)})
import tdd_lib
def boom(*a, **k):
    raise subprocess.TimeoutExpired("sleep 121", 120, output="partial", stderr="")
tdd_lib.run_bounded = boom
spec = importlib.util.spec_from_file_location("j1", ${JSON.stringify(join(ATOMS, 'j1_tests_run.py'))})
j1 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(j1)
sys.argv = ["j1", "--project-root", ${JSON.stringify(projectRoot)}, "--change-id", "c1", "--commands", "sleep 121"]
try:
    j1.main()
except SystemExit as exc:
    print("exit", exc.code)
`);
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, /exit 1/);
      const proof = JSON.parse(readFileSync(join(changeRoot, 'verify_proof.json'), 'utf8'));
      assert.equal(proof.all_passed, false, 'stale all_passed proof must be overwritten');
      assert.equal(proof.results[0].timed_out, true);
      assert.equal(proof.results[0].passed, false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('j1 output flood fails loud and i6a records output_limit_exceeded', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s21-flood-'));
    try {
      const changeRoot = seedChange(projectRoot, 'c1');
      writeFileSync(join(changeRoot, 'verify_proof.json'),
        JSON.stringify({ all_passed: true, results: [] }), 'utf8');
      const flood = "head -c 70000000 /dev/zero | tr '\\0' x";
      const j1 = spawnSync('python3', [join(ATOMS, 'j1_tests_run.py'),
        '--project-root', projectRoot, '--change-id', 'c1', '--commands', flood],
        { encoding: 'utf8', timeout: 60000 });
      assert.equal(j1.status, 1, j1.stderr);
      const proof = JSON.parse(readFileSync(join(changeRoot, 'verify_proof.json'), 'utf8'));
      assert.equal(proof.all_passed, false);
      assert.equal(proof.results[0].output_limit_exceeded, true);

      const i6a = spawnSync('python3', [join(ATOMS, 'i6a_tdd_run.py'),
        '--project-root', projectRoot, '--change-id', 'c1',
        '--test-command', flood, '--phase', 'green', '--attempt', '0'],
        { encoding: 'utf8', timeout: 60000 });
      assert.equal(i6a.status, 1, i6a.stderr);
      const tddProof = JSON.parse(readFileSync(
        join(changeRoot, 'tdd', 'green-0.json'), 'utf8'));
      assert.equal(tddProof.output_limit_exceeded, true);
      assert.equal(tddProof.failure_kind, 'output_limit_exceeded');
      assert.equal(tddProof.passed, false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

// M22 slice 22 (#297): cancellation reaches in-flight atoms. The
// abortSignal was only checked between atoms/batches: a cancel
// during a python/shell/js/agent atom waited out the atom (up to
// its 30min bound) and a single-phase workflow completed after
// cancellation was requested.
describe('M22 slice 22 audit fixes (#297)', () => {
  const phase22 = (atoms, over = {}) => ({
    id: 'execute', label: 'execute', required: true,
    turn_budget: 10, budget_action: 'fail_loud',
    atoms, gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make22(projectRoot, registry, phase, abortSignal, workflow = WORKFLOW) {
    seedChange(projectRoot, 'chg-m22s22');
    return new WorkflowExecutor({
      workflow, phases: [phase], registry,
      projectRoot, changeId: 'chg-m22s22',
      input: { remote_available: true }, exitOnFailure: false,
      abortSignal,
    });
  }
  const wait22 = (ms) => new Promise((r) => setTimeout(r, ms));
  function agentRegistry22(projectRoot, script, agentConfig = {}) {
    const fakeBin = resolve(projectRoot, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(resolve(fakeBin, 'claude'), script, 'utf8');
    chmodSync(resolve(fakeBin, 'claude'), 0o755);
    return { atoms: { 'A.one': {
      track: 'heavy', type: 'agent_invoke',
      module: resolve(REPO_ROOT, 'src/core/atoms/agent-invoke.js'),
      agent_config: { adapter: 'claude_cli', timeout_ms: 10000, kill_after_ms: 200, ...agentConfig },
      expected_artifact: 'specs/changes/${change_id}/artifact.json',
      prompt: 'fake claude task',
    } } };
  }

  test('cancel kills in-flight python and shell atoms; phase does not complete', async () => {
    for (const kind of ['python', 'shell']) {
      const projectRoot = mkdtempSync(join(tmpdir(), `evalid-m22s22-${kind}-`));
      try {
        const marker = resolve(projectRoot, 'marker.txt');
        let registry;
        if (kind === 'python') {
          const script = resolve(projectRoot, 'slow.py');
          writeFileSync(script, [
            'import json, time',
            'print(json.dumps({"ok": True, "turns": 7}), flush=True)',
            'time.sleep(5)',
            `open(${JSON.stringify(marker)}, 'w').write('done')`,
            'print(json.dumps({"ok": True, "turns": 1}))',
          ].join('\n'), 'utf8');
          registry = { atoms: { 'P.one': {
            track: 'lite', type: 'python', script, timeout_ms: 10000, kill_after_ms: 200,
          } } };
        } else {
          const script = resolve(projectRoot, 'slow.sh');
          writeFileSync(script,
            `echo '{"ok":true,"turns":7}'\nsleep 5\necho done > ${marker}\n`, 'utf8');
          registry = { atoms: { 'P.one': {
            track: 'lite', type: 'shell', script, timeout_ms: 10000, kill_after_ms: 200,
          } } };
        }
        const abort = new AbortController();
        const ex = make22(projectRoot, registry, phase22([{ id: 'P.one' }]), abort.signal);
        const started = Date.now();
        setTimeout(() => abort.abort(), 200);
        await assert.rejects(() => ex.run(), /Workflow execution canceled/);
        assert.ok(Date.now() - started < 3000, `${kind} cancel must not wait out the atom`);
        assert.equal(existsSync(marker), false, `${kind} atom must be killed`);
        const log = readLog(projectRoot);
        const atomRun = log.find((entry) => entry.kind === 'atom_run');
        assert.equal(atomRun.canceled, true);
        assert.equal(atomRun.ok, false);
        assert.equal(log.some((entry) => entry.kind === 'workflow_completed'), false);
        assert.equal(log.some((entry) => entry.kind === 'phase_completed'), false);
        // Partial reported turns still reach accounting.
        assert.equal(ex.runtime.currentPhaseTokens.turns, 7);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('cancel races a js handler and reaches plugin/guard subprocesses', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s22-js-'));
    try {
      const slow = resolve(projectRoot, 'slow.mjs');
      writeFileSync(slow,
        'export default async () => { await new Promise((r) => setTimeout(r, 1500)); return { ok: true }; };\n',
        'utf8');
      const registry = { atoms: { 'J.one': {
        track: 'lite', type: 'js', module: slow, timeout_ms: 10000,
      } } };
      const abort = new AbortController();
      const started = Date.now();
      setTimeout(() => abort.abort(), 150);
      await assert.rejects(
        () => make22(projectRoot, registry, phase22([{ id: 'J.one' }]), abort.signal).run(),
        /Workflow execution canceled/);
      assert.ok(Date.now() - started < 1200, 'js cancel must bound run progression');
      const atomRun = readLog(projectRoot).find((entry) => entry.kind === 'atom_run');
      assert.equal(atomRun.canceled, true);
      await wait22(1500); // let the in-process handler settle

      // plugin.run subprocess: killed via context.abortSignal.
      mkdirSync(resolve(projectRoot, 'specs', 'changes', 'chg-p22'), { recursive: true });
      const pluginMarker = resolve(projectRoot, 'plugin-marker.txt');
      writeFileSync(resolve(projectRoot, 'slow-plugin.sh'),
        `sleep 5\necho done > ${pluginMarker}\n`, 'utf8');
      const pluginAbort = new AbortController();
      setTimeout(() => pluginAbort.abort(), 150);
      const pluginStarted = Date.now();
      const pluginOut = await pluginRun(
        { change_id: 'chg-p22', type: 'script', ref: 'slow-plugin.sh', dry_run: false, timeout_ms: 10000 },
        { projectRoot, changeId: 'chg-p22', abortSignal: pluginAbort.signal });
      assert.ok(Date.now() - pluginStarted < 3000, 'plugin cancel must kill the script');
      assert.equal(pluginOut.ok, false);
      assert.equal(pluginOut.canceled, true);
      assert.equal(pluginOut.result.canceled, true);
      assert.equal(existsSync(pluginMarker), false);

      // Already-aborted signal never spawns the plugin script.
      const preAbort = new AbortController();
      preAbort.abort();
      const preOut = await pluginRun(
        { change_id: 'chg-p22', type: 'script', ref: 'slow-plugin.sh', dry_run: false, timeout_ms: 10000 },
        { projectRoot, changeId: 'chg-p22', abortSignal: preAbort.signal });
      assert.equal(preOut.canceled, true);
      assert.equal(existsSync(pluginMarker), false);

      // workflow.guard command: killed, no validate/advance.
      const guardAbort = new AbortController();
      setTimeout(() => guardAbort.abort(), 150);
      const guardStarted = Date.now();
      const guardOut = await workflowGuard(
        { phase: 'execute', artifact_path: resolve(projectRoot, 'execute.json'), command: 'sleep 5', timeout_ms: 10000 },
        { projectRoot, changeId: 'chg-g22', phase: { id: 'execute' },
          workflow: { name: 'm22-budget-test', phases: [{ id: 'execute' }] },
          abortSignal: guardAbort.signal });
      assert.ok(Date.now() - guardStarted < 3000, 'guard cancel must kill the command');
      assert.equal(guardOut.ok, false);
      assert.equal(guardOut.canceled, true);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('cancel kills the agent process group and never retries', async () => {
    const originalPath = process.env.PATH || '';
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s22-agent-'));
    try {
      const registry = agentRegistry22(projectRoot, [
        '#!/bin/sh',
        'echo x >> "$PWD/count.txt"',
        'echo \'{"type":"result","subtype":"success","num_turns":3,"usage":{"input_tokens":10,"output_tokens":1}}\'',
        '(sleep 1; echo x > "$PWD/grandchild.txt") &',
        'exec sleep 5',
      ].join('\n'), { retries: 2, retry_delay_ms: 100 });
      process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
      const abort = new AbortController();
      const ex = make22(projectRoot, registry, phase22([{ id: 'A.one' }]), abort.signal);
      const started = Date.now();
      setTimeout(() => abort.abort(), 250);
      await assert.rejects(() => ex.run(), /Workflow execution canceled/);
      assert.ok(Date.now() - started < 3000, 'agent cancel must not wait out the CLI');
      assert.equal(readFileSync(resolve(projectRoot, 'count.txt'), 'utf8').trim().split('\n').length, 1,
        'cancelled attempt must not be retried');
      await wait22(1300);
      assert.equal(existsSync(resolve(projectRoot, 'grandchild.txt')), false,
        'grandchild must die with the group');
      const atomRun = readLog(projectRoot).find((entry) => entry.kind === 'atom_run');
      assert.equal(atomRun.canceled, true);
      assert.equal(ex.runtime.currentPhaseTokens.turns, 3,
        'usage reported before the kill still reaches accounting');
    } finally {
      process.env.PATH = originalPath;
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('cancel during agent retry delay stops the next attempt', async () => {
    const originalPath = process.env.PATH || '';
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s22-retry-'));
    try {
      const registry = agentRegistry22(projectRoot, [
        '#!/bin/sh',
        'echo x >> "$PWD/count.txt"',
        'exit 1',
      ].join('\n'), { retries: 3, retry_delay_ms: 5000 });
      process.env.PATH = `${resolve(projectRoot, 'bin')}:${originalPath}`;
      const abort = new AbortController();
      const started = Date.now();
      setTimeout(() => abort.abort(), 400);
      await assert.rejects(
        () => make22(projectRoot, registry, phase22([{ id: 'A.one' }]), abort.signal).run(),
        /Workflow execution canceled/);
      assert.ok(Date.now() - started < 3000, 'retry delay must be a cancellation point');
      assert.equal(readFileSync(resolve(projectRoot, 'count.txt'), 'utf8').trim().split('\n').length, 1);
    } finally {
      process.env.PATH = originalPath;
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('cancel kills running parallel siblings and launches nothing queued', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s22-parallel-'));
    try {
      const registry = { atoms: {} };
      for (const name of ['one', 'two']) {
        const script = resolve(projectRoot, `${name}.py`);
        writeFileSync(script, [
          'import json, time',
          'time.sleep(5)',
          `open(${JSON.stringify(resolve(projectRoot, `${name}.txt`))}, 'w').write('done')`,
          'print(json.dumps({"ok": True}))',
        ].join('\n'), 'utf8');
        registry.atoms[`P.${name}`] = {
          track: 'lite', type: 'python', script, timeout_ms: 10000, kill_after_ms: 200,
        };
      }
      const workflow = { ...WORKFLOW, parallel: { max_agents: 1, policy: 'weighted' } };
      const abort = new AbortController();
      const started = Date.now();
      setTimeout(() => abort.abort(), 250);
      await assert.rejects(
        () => make22(projectRoot, registry, phase22([
          { id: 'P.one', parallel_group: 'g' },
          { id: 'P.two', parallel_group: 'g' },
        ]), abort.signal, workflow).run(),
        /Workflow execution canceled/);
      assert.ok(Date.now() - started < 3000, 'parallel cancel must kill the running sibling');
      assert.equal(existsSync(resolve(projectRoot, 'one.txt')), false);
      assert.equal(existsSync(resolve(projectRoot, 'two.txt')), false);
      const atomRuns = readLog(projectRoot).filter((entry) => entry.kind === 'atom_run');
      assert.equal(atomRuns.length, 1, 'queued sibling must never launch after cancel');
      assert.equal(atomRuns[0].canceled, true);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

// M22 slice 23 (#299): vacuous gate/condition definitions. A
// deterministic gate with no atom and an artifact-verify gate with
// no required artifacts passed checking nothing; a typo'd
// condition input_field silently skipped a required phase while
// the workflow completed, and an empty condition always ran. The
// loader schema accepted all of these shapes.
describe('M22 slice 23 audit fixes (#299)', () => {
  const phase23 = (over = {}) => ({
    id: 'verify', label: 'verify', required: true,
    atoms: [{ id: 'A.test' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make23(projectRoot, phase, input = {}) {
    seedChange(projectRoot, 'chg-m22s23');
    const marker = resolve(projectRoot, 'marker.txt');
    const registry = mockRegistry(projectRoot, 'A.test',
      `import { writeFileSync } from 'node:fs';\n`
      + `export default async function run() { writeFileSync(${JSON.stringify(marker)}, 'ran'); return { ok: true }; }`);
    return {
      marker,
      executor: new WorkflowExecutor({
        workflow: WORKFLOW, phases: [phase], registry,
        projectRoot, changeId: 'chg-m22s23',
        input: { remote_available: true, ...input }, exitOnFailure: false,
      }),
    };
  }

  test('deterministic gate without an atom fails loud instead of passing', async () => {
    for (const gate of [
      { type: 'deterministic', on_fail: 'stop' },
      { type: 'deterministic', atoms: 'A.test', on_fail: 'stop' },
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s23-detgate-'));
      try {
        const { executor } = make23(projectRoot, phase23({ gate }));
        await assert.rejects(() => executor.run(), /gate_failed/);
        const log = readLog(projectRoot);
        assert.equal(log.some((entry) => entry.kind === 'workflow_completed'), false);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('artifact-verify gate with no required artifacts fails loud', async () => {
    for (const over of [
      { gate: { type: 'artifact-verify', on_fail: 'stop' } },
      { artifacts: [], gate: { type: 'artifact-verify', on_fail: 'stop' } },
      { artifacts: [{ path: 'evidence.json', optional: true }],
        gate: { type: 'artifact-verify', on_fail: 'stop' } },
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s23-artgate-'));
      try {
        const { executor } = make23(projectRoot, phase23(over));
        await assert.rejects(() => executor.run(), /gate_failed/);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('malformed condition fails loud instead of silently skipping or running', async () => {
    for (const condition of [
      { input_filed: 'mode', equals: 'full' },
      {},
      { input_field: 'mode' },
      { equals: 'full' },
      { input_field: '', equals: 'full' },
      { input_field: 'mode', equals: 'full', extra: true },
      'mode=full',
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s23-cond-'));
      try {
        const { executor, marker } = make23(
          projectRoot, phase23({ condition }), { mode: 'full' });
        await assert.rejects(() => executor.run(), /invalid_condition/);
        assert.equal(existsSync(marker), false);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('proper condition still runs on match and skips on mismatch', async () => {
    const condition = { input_field: 'mode', equals: 'full' };
    const matchRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s23-condmatch-'));
    try {
      const { executor, marker } = make23(
        matchRoot, phase23({ condition }), { mode: 'full' });
      await executor.run();
      assert.equal(existsSync(marker), true);
    } finally {
      rmSync(matchRoot, { recursive: true, force: true });
    }
    const missRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s23-condmiss-'));
    try {
      const { executor, marker } = make23(
        missRoot, phase23({ condition }), { mode: 'lite' });
      await executor.run();
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(missRoot, { recursive: true, force: true });
    }
  });

  test('loader rejects vacuous gate and typo condition definitions', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s23-loader-'));
    try {
      const write = (name, phaseLines) => {
        const path = resolve(projectRoot, name);
        writeFileSync(path, [
          'name: probe', 'version: 1', 'track: lite', 'requires: {}', 'phases:',
          '  - id: verify', '    label: verify', '    required: true',
          ...phaseLines, '',
        ].join('\n'), 'utf8');
        return path;
      };
      assert.throws(
        () => loadWorkflow(write('typo.yaml', [
          '    condition: { input_filed: mode, equals: full }',
          '    atoms: []',
          '    gate: { type: deterministic, atoms: A.test, on_fail: stop }',
        ]), { skipRuntimeChecks: true }),
        /schema validation failed/);
      assert.throws(
        () => loadWorkflow(write('detgate.yaml', [
          '    atoms: []',
          '    gate: { type: deterministic, on_fail: stop }',
        ]), { skipRuntimeChecks: true }),
        /deterministic gate has no atom/);
      assert.throws(
        () => loadWorkflow(write('artgate.yaml', [
          '    atoms: []',
          '    artifacts: [{ path: evidence.json, optional: true }]',
          '    gate: { type: artifact-verify, on_fail: stop }',
        ]), { skipRuntimeChecks: true }),
        /artifact-verify gate has no required artifacts/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

// M22 slice 24 (#301): skip markers must not remove the verification
// spine. lite_skip / skip_when_local_only on an I6/J1/J6 atom, or a
// lite_skip phase containing one, completed lite/local-only runs
// with the spine never executed; budget auto-advance also advanced
// past a failed spine gate atom. Loader accepted every shape.
describe('M22 slice 24 audit fixes (#301)', () => {
  const phase24 = (over = {}) => ({
    id: 'verify', label: 'verify', required: true,
    atoms: [{ id: 'J1.tests.run' }], gate: { type: 'skip', on_fail: 'stop' },
    ...over,
  });
  function make24(projectRoot, phase, input = {}, body = null) {
    seedChange(projectRoot, 'chg-m22s24');
    const marker = resolve(projectRoot, 'marker.txt');
    const registry = mockRegistry(projectRoot, 'J1.tests.run', body
      || (`import { writeFileSync } from 'node:fs';\n`
        + `export default async function run() { writeFileSync(${JSON.stringify(marker)}, 'ran'); return { ok: true }; }`));
    return {
      marker,
      executor: new WorkflowExecutor({
        workflow: WORKFLOW, phases: [phase], registry,
        projectRoot, changeId: 'chg-m22s24',
        input: { remote_available: true, ...input }, exitOnFailure: false,
      }),
    };
  }

  test('spine skip markers fail loud instead of completing without the spine', async () => {
    for (const [phase, input] of [
      [phase24({ atoms: [{ id: 'J1.tests.run', lite_skip: true }] }), { lite: true }],
      [phase24({ lite_skip: true }), { lite: true }],
      [phase24({ atoms: [{ id: 'J1.tests.run', skip_when_local_only: true }] }),
        { remote_available: false }],
      [phase24({
        atoms: [{ id: 'J1.tests.run', lite_skip: true }],
        gate: { type: 'deterministic', atom: 'J1.tests.run', on_fail: 'stop' },
      }), { lite: true }],
      // Definition error surfaces even when this run would not skip.
      [phase24({ atoms: [{ id: 'J1.tests.run', lite_skip: true }] }), {}],
    ]) {
      const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s24-spine-'));
      try {
        const { executor, marker } = make24(projectRoot, phase, input);
        await assert.rejects(() => executor.run(), /spine_skip_forbidden/);
        assert.equal(existsSync(marker), false);
        const log = readLog(projectRoot);
        assert.equal(log.some((entry) => entry.kind === 'workflow_completed'), false);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  });

  test('budget auto-advance does not advance past a failed spine gate', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s24-gate-'));
    try {
      const phase = phase24({
        turn_budget: 1, atoms: [],
        gate: { type: 'deterministic', atom: 'J1.tests.run', on_fail: 'stop' },
      });
      const failBody = `export default async function run() { return { ok: false, error: 'red' }; }`;
      const first = make24(projectRoot, phase, {}, failBody);
      await assert.rejects(() => first.executor.run(), /gate_failed/);
      // Second entry exceeds the cap: auto_advance must not wave a
      // failing spine gate through.
      const second = make24(projectRoot, phase, {}, failBody);
      await assert.rejects(() => second.executor.run(), /gate_failed/);
      const log = readLog(projectRoot);
      assert.equal(log.some((entry) => entry.kind === 'workflow_completed'), false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('non-spine skip markers and unmarked spine still behave', async () => {
    const liteRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s24-ctl-'));
    try {
      const { executor, marker } = make24(liteRoot, phase24(), { lite: true });
      await executor.run();
      assert.equal(existsSync(marker), true);
    } finally {
      rmSync(liteRoot, { recursive: true, force: true });
    }
  });

  test('loader rejects spine skip markers', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m22s24-loader-'));
    try {
      const write = (name, phaseLines) => {
        const path = resolve(projectRoot, name);
        writeFileSync(path, [
          'name: probe', 'version: 1', 'track: lite', 'requires: {}', 'phases:',
          '  - id: verify', '    label: verify', '    required: true',
          ...phaseLines, '',
        ].join('\n'), 'utf8');
        return path;
      };
      assert.throws(
        () => loadWorkflow(write('atom.yaml', [
          '    atoms:', '      - id: J1.tests.run', '        lite_skip: true',
          '    gate: { type: skip, on_fail: stop }',
        ]), { skipRuntimeChecks: true }),
        /verification spine and must not carry lite_skip/);
      assert.throws(
        () => loadWorkflow(write('local.yaml', [
          '    atoms:', '      - id: J6.cr.review', '        skip_when_local_only: true',
          '    gate: { type: skip, on_fail: stop }',
        ]), { skipRuntimeChecks: true }),
        /verification spine and must not carry skip_when_local_only/);
      assert.throws(
        () => loadWorkflow(write('phase.yaml', [
          '    lite_skip: true',
          '    atoms:', '      - id: I6a.tdd.run',
          '    gate: { type: skip, on_fail: stop }',
        ]), { skipRuntimeChecks: true }),
        /lite_skip but contains verification-spine atom/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
