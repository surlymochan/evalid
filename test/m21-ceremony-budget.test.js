import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { load } from '../src/core/workflow-loader.js';
import { WorkflowExecutor, detectRemoteCeremony, isSpineAtom } from '../src/core/workflow-executor.js';

// M21 slice 1 (#246): ceremony phase conditional skip (no gh / no remote
// skips A1/A2/A4/A5/A6, archive slims to K1 + local close-out) and phase
// turn budgets (openissue ≤3, set-in-progress ≤2, archive ≤3, verify ≤3,
// plan ≤6; exceeding logs budget_exceeded and auto-advances). The
// verification spine (I6/J1/J6) and the execute human gate never move.

const CEREMONY_ATOMS = [
  'A1.issue.create_or_patch',
  'A2.branch.create_and_link',
  'A4.project.set_status',
  'K6.aha.merge',
  'K3.handoff.refresh',
  'K4.mem.lesson_persist',
  'A5.archive.commit_push_close',
  'A6.pr.create',
];

describe('yolo.yaml ceremony + budget wiring (M21 #246)', () => {
  test('turn budgets and conditional skips are declared; spine untouched', () => {
    const { workflow, phases } = load('workflows/yolo.yaml', { skipRuntimeChecks: true });
    assert.equal(workflow.requires.gh, false, 'gh is optional once ceremony skips conditionally');
    const byId = new Map(phases.map((phase) => [phase.id, phase]));
    assert.equal(byId.get('plan').turn_budget, 6);
    assert.equal(byId.get('openissue').turn_budget, 3);
    assert.equal(byId.get('set-in-progress').turn_budget, 2);
    // M22 slice 1 (#255): verify tightened 4 -> 3, execute/tdd-green
    // gained fail-loud budgets (see m22-phase-budget.test.js).
    assert.equal(byId.get('verify-consistency').turn_budget, 3);
    assert.equal(byId.get('archive').turn_budget, 3);
    assert.equal(byId.get('execute').turn_budget, 6);
    assert.equal(byId.get('execute').budget_action, 'fail_loud');
    assert.equal(byId.get('tdd-green').turn_budget, 3);
    assert.equal(byId.get('tdd-green').budget_action, 'fail_loud');
    assert.equal(byId.get('verify-consistency').budget_action, 'fail_loud');
    assert.equal(byId.get('execute').gate.type, 'human', 'execute human gate stays');

    const atomById = new Map();
    for (const phase of phases) {
      for (const atomRef of phase.atoms || []) atomById.set(atomRef.id, atomRef);
    }
    for (const atomId of CEREMONY_ATOMS) {
      assert.equal(atomById.get(atomId)?.skip_when_local_only, true, `${atomId} must skip local-only`);
    }
    for (const atomId of ['I6a.tdd.run', 'I6b.tdd.proof_validate', 'J1.tests.run', 'J6.cr.review', 'K1.artifacts.complete_check', 'A3.repo.doctor']) {
      assert.equal(atomById.get(atomId)?.skip_when_local_only, undefined, `${atomId} must not skip local-only`);
    }
    assert.ok(isSpineAtom('J1.tests.run') && isSpineAtom('J6.cr.review') && isSpineAtom('I6a.tdd.run'));
    assert.ok(!isSpineAtom('A5.archive.commit_push_close'));
  });

  test('probe reports no_git_remote outside a git checkout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'evalid-m21-probe-'));
    try {
      const verdict = detectRemoteCeremony({ projectRoot: dir, input: {} });
      assert.equal(verdict.local_only, true);
      assert.ok(verdict.reasons.includes('no_git_remote'));
      assert.equal(detectRemoteCeremony({ projectRoot: dir, input: { remote_available: true } }).available, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── executor behaviour with mock atoms ─────────────────────────────────────

function writeMockAtoms(projectRoot, atomIds, { fail = [] } = {}) {
  const mockDir = resolve(projectRoot, 'mock-atoms');
  mkdirSync(mockDir, { recursive: true });
  writeFileSync(resolve(mockDir, 'mock-common.mjs'), `
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { dirname, resolve } from 'node:path';
    export function appendEvent(context, atom) {
      const eventPath = resolve(context.projectRoot, '.as-xflow', 'mock-events.json');
      mkdirSync(dirname(eventPath), { recursive: true });
      const events = existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8')) : [];
      events.push({ atom, index: events.length });
      writeFileSync(eventPath, JSON.stringify(events, null, 2));
      return { ok: true, status: 'completed' };
    }
  `, 'utf8');
  const registry = { atoms: {} };
  for (const atomId of atomIds) {
    const file = `${atomId.replaceAll('.', '-')}.mjs`;
    const body = fail.includes(atomId)
      ? `export default async function run() { return { ok: false, error: 'mock failure' }; }`
      : `
        import { appendEvent } from './mock-common.mjs';
        export default async function run(input = {}, context = {}) {
          return appendEvent(context, '${atomId}');
        }`;
    writeFileSync(resolve(mockDir, file), body, 'utf8');
    registry.atoms[atomId] = { track: 'lite', type: 'js', module: resolve(mockDir, file) };
  }
  return registry;
}

function ceremonyWorkflow() {
  return {
    workflow: { name: 'm21-ceremony-test', track: 'lite', requires: { agentos_http: false, gh: false, pencil: false } },
    phases: [
      {
        id: 'openissue', label: 'openissue', required: true, turn_budget: 3,
        atoms: [
          { id: 'A1.issue.create_or_patch', skip_when_local_only: true },
          { id: 'A2.branch.create_and_link', skip_when_local_only: true },
          { id: 'B2b.status.write' },
        ],
        gate: { type: 'skip', on_fail: 'stop' },
      },
      {
        id: 'set-in-progress', label: 'set-in-progress', required: true, turn_budget: 2,
        atoms: [
          { id: 'A4.project.set_status', skip_when_local_only: true },
          { id: 'A3.repo.doctor' },
        ],
        gate: { type: 'skip', on_fail: 'stop' },
      },
      {
        id: 'archive', label: 'archive', required: true, turn_budget: 3,
        atoms: [
          { id: 'K1.artifacts.complete_check' },
          { id: 'K6.aha.merge', skip_when_local_only: true },
          { id: 'K3.handoff.refresh', skip_when_local_only: true },
          { id: 'K4.mem.lesson_persist', skip_when_local_only: true },
          { id: 'A5.archive.commit_push_close', skip_when_local_only: true },
          { id: 'A6.pr.create', skip_when_local_only: true },
        ],
        gate: { type: 'skip', on_fail: 'stop' },
      },
    ],
  };
}

const ALL_MOCK_ATOMS = [...CEREMONY_ATOMS, 'B2b.status.write', 'A3.repo.doctor', 'K1.artifacts.complete_check'];

function seedChange(projectRoot, changeId) {
  const changeRoot = resolve(projectRoot, 'specs', 'changes', changeId);
  mkdirSync(changeRoot, { recursive: true });
  writeFileSync(resolve(changeRoot, 'status.json'), JSON.stringify({
    change_id: changeId,
    title: 'M21 ceremony test',
    current_stage: 'plan',
    status: 'active',
    verification_status: 'passed',
    target_repo: 'owner/internal-tracker',
  }, null, 2), 'utf8');
  writeFileSync(resolve(changeRoot, 'issue.md'), '# M21 ceremony test\n\nBody.\n', 'utf8');
  return changeRoot;
}

function readLog(projectRoot) {
  const logPath = resolve(projectRoot, '.as-xflow', 'logs', 'execution.ndjson');
  return readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function readMockEvents(projectRoot) {
  const eventPath = resolve(projectRoot, '.as-xflow', 'mock-events.json');
  return existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8')).map((e) => e.atom) : [];
}

describe('WorkflowExecutor ceremony conditional skip (M21 #246)', () => {
  test('no remote: A1/A2/A4/K6/K3/K4/A5/A6 skipped, local bookkeeping synthesized', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m21-local-'));
    try {
      const changeId = 'chg-m21-local';
      const changeRoot = seedChange(projectRoot, changeId);
      const registry = writeMockAtoms(projectRoot, ALL_MOCK_ATOMS);
      const { workflow, phases } = ceremonyWorkflow();
      const executor = new WorkflowExecutor({
        workflow, phases, registry, projectRoot, changeId,
        input: { title: 'M21 ceremony test', remote_available: false },
        exitOnFailure: false,
      });
      await executor.run();

      const ran = readMockEvents(projectRoot);
      for (const atomId of CEREMONY_ATOMS) {
        assert.ok(!ran.includes(atomId), `${atomId} must not run local-only, ran: ${ran.join(', ')}`);
      }
      assert.deepEqual(ran, ['B2b.status.write', 'A3.repo.doctor', 'K1.artifacts.complete_check']);

      const log = readLog(projectRoot);
      const skipped = log.filter((entry) => entry.kind === 'atom_skipped');
      assert.deepEqual(skipped.map((entry) => entry.atom_id).sort(), [...CEREMONY_ATOMS].sort());
      assert.ok(skipped.every((entry) => entry.reason === 'remote_unavailable'));
      const started = log.find((entry) => entry.kind === 'workflow_started');
      assert.equal(started.remote_ceremony.local_only, true);

      const status = JSON.parse(readFileSync(resolve(changeRoot, 'status.json'), 'utf8'));
      assert.equal(status.remote_ceremony.mode, 'local_only');
      for (const atomId of CEREMONY_ATOMS) {
        assert.ok(status.remote_ceremony.skipped.includes(atomId), `status must record skipped ${atomId}`);
      }
      assert.ok(status.branch_name, 'branch_name synthesized');
      assert.equal(status.checkout_path, projectRoot);
      assert.equal(status.target_repo, null, 'placeholder repo cleared');
      assert.equal(status.execution_started, true);
      assert.equal(status.archival_status, 'archived');
      assert.equal(status.git_publish.push, 'skipped_local_only');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('remote available: ceremony atoms run, nothing skipped', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m21-remote-'));
    try {
      const changeId = 'chg-m21-remote';
      seedChange(projectRoot, changeId);
      const registry = writeMockAtoms(projectRoot, ALL_MOCK_ATOMS);
      const { workflow, phases } = ceremonyWorkflow();
      const executor = new WorkflowExecutor({
        workflow, phases, registry, projectRoot, changeId,
        input: { title: 'M21 ceremony test', remote_available: true },
        exitOnFailure: false,
      });
      await executor.run();
      const ran = readMockEvents(projectRoot);
      for (const atomId of CEREMONY_ATOMS) {
        assert.ok(ran.includes(atomId), `${atomId} must run when remote is available`);
      }
      assert.ok(!readLog(projectRoot).some((entry) => entry.kind === 'atom_skipped'));
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('WorkflowExecutor phase turn budget (M21 #246)', () => {
  test('exceeding the budget logs budget_exceeded and auto-advances past the gate', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m21-budget-'));
    try {
      const changeId = 'chg-m21-budget';
      seedChange(projectRoot, changeId);
      const registry = writeMockAtoms(projectRoot, ['B3.status.transition']);
      const workflow = { name: 'm21-budget-test', track: 'lite', requires: { agentos_http: false, gh: false, pencil: false } };
      const phases = [{
        id: 'plan', label: 'plan', required: true, turn_budget: 1,
        atoms: [{ id: 'B3.status.transition' }],
        // tasks.md (not plan.md, which the executor auto-scaffolds)
        artifacts: [{ path: 'specs/changes/${change_id}/tasks.md', optional: false }],
        gate: { type: 'artifact-verify', on_fail: 'stop' },
      }];
      const make = () => new WorkflowExecutor({
        workflow, phases, registry, projectRoot, changeId,
        input: { remote_available: true }, exitOnFailure: false,
      });
      // Attempt 1 (within budget): missing artifact stops the run.
      await assert.rejects(() => make().run(), /gate_failed/);
      // Attempt 2 (budget exceeded): auto-advance instead of stop-looping.
      await make().run();
      const log = readLog(projectRoot);
      const exceeded = log.filter((entry) => entry.kind === 'budget_exceeded');
      assert.equal(exceeded.length, 1);
      assert.equal(exceeded[0].phase_id, 'plan');
      assert.equal(exceeded[0].turn_budget, 1);
      assert.equal(exceeded[0].phase_attempt, 2);
      assert.equal(exceeded[0].action, 'auto_advance');
      const completed = log.filter((entry) => entry.kind === 'phase_completed');
      assert.equal(completed.at(-1).budget_exceeded, true);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('budget exceeded never auto-advances past a J1 spine failure', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'evalid-m21-spine-'));
    try {
      const changeId = 'chg-m21-spine';
      seedChange(projectRoot, changeId);
      const registry = writeMockAtoms(projectRoot, ['J1.tests.run', 'J6.cr.review'], { fail: ['J1.tests.run'] });
      const workflow = { name: 'm21-spine-test', track: 'lite', requires: { agentos_http: false, gh: false, pencil: false } };
      const phases = [{
        id: 'verify-consistency', label: 'verify', required: true, turn_budget: 1,
        atoms: [{ id: 'J1.tests.run' }, { id: 'J6.cr.review' }],
        gate: { type: 'skip', on_fail: 'stop' },
      }];
      const make = () => new WorkflowExecutor({
        workflow, phases, registry, projectRoot, changeId,
        input: { remote_available: true }, exitOnFailure: false,
      });
      await assert.rejects(() => make().run(), /atom_failed/);
      await assert.rejects(() => make().run(), /atom_failed/, 'J1 failure must stop even over budget');
      assert.ok(readLog(projectRoot).some((entry) => entry.kind === 'budget_exceeded'));
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
