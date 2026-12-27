import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  WorkflowExecutor,
  budgetOverrideApplies,
  phaseBudgetAction,
} from '../src/core/workflow-executor.js';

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
