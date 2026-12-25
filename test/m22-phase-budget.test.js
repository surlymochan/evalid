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
