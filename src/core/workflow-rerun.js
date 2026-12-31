import { existsSync, readFileSync, renameSync, rmSync, mkdirSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { assertNoLiveRunLock, assertStateDirNotSymlink, assertStatePathNotSymlink } from './run-lock.js';
import { isValidIdSegment } from './id-segment.js';

function nowIso() {
  return new Date().toISOString();
}

function loadExecutorState(stateFile) {
  if (!existsSync(stateFile)) {
    return null;
  }
  // M22 slice 4 (#261): corrupt state fails loud instead of being
  // treated as empty — preparing a rerun over a silently-reset
  // state wiped the phase-budget counters with it.
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    throw new Error(`workflow_state_corrupt: ${stateFile} is not valid JSON; inspect it, then delete it to start fresh`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`workflow_state_corrupt: ${stateFile} is not a JSON object; inspect it, then delete it to start fresh`);
  }
  return parsed;
}

function saveExecutorState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  // Atomic write-then-rename, same as the executor's saveState.
  const tmp = `${stateFile}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, `${JSON.stringify({ ...state, updated_at: nowIso() }, null, 2)}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, stateFile);
}

function trimCompletedPhases(completedPhases = [], allowedPhaseIds = new Set()) {
  return (Array.isArray(completedPhases) ? completedPhases : []).filter((entry) => {
    if (typeof entry === 'string') {
      return allowedPhaseIds.has(entry);
    }
    if (entry && typeof entry === 'object') {
      return allowedPhaseIds.has(entry.phase);
    }
    return false;
  });
}

export function prepareWorkflowRerun({
  workflow,
  phases,
  projectRoot = process.cwd(),
  changeId = null,
  phaseId,
  atomId = null,
}) {
  // M22 slice 17 (#287): the phase id becomes a pending-gates path
  // segment below — a traversal id deleted a .json file outside
  // pending-gates/ (the executor validates phase ids, rerun prep
  // standalone did not).
  if (!isValidIdSegment(phaseId)) {
    throw new Error(`Invalid phase ${JSON.stringify(phaseId)}: must be a single path segment`);
  }
  if (changeId != null && !isValidIdSegment(changeId)) {
    throw new Error(`Invalid change_id ${JSON.stringify(changeId)}: must be a single path segment`);
  }
  assertStateDirNotSymlink(projectRoot);
  const targetPhase = phases.find((phase) => phase.id === phaseId);
  if (!targetPhase) {
    throw new Error(`Unknown rerun phase: ${phaseId}`);
  }

  if (atomId && !(targetPhase.atoms || []).some((atomRef) => atomRef.id === atomId)) {
    throw new Error(`Atom "${atomId}" is not present in phase "${phaseId}"`);
  }

  assertNoLiveRunLock(projectRoot, 'prepare a rerun');
  // M22 slice 18 (#289): a symlinked pending-gates dir made the
  // gate cleanup below delete a .json outside the project, and a
  // symlinked state file fed forged counters into the rerun state.
  assertStatePathNotSymlink(projectRoot, ['pending-gates']);
  assertStatePathNotSymlink(projectRoot, ['workflow-state.json']);
  const phaseOrder = phases.map((phase) => phase.id);
  const phaseIndex = phaseOrder.indexOf(phaseId);
  const previousPhase = phaseIndex > 0 ? phaseOrder[phaseIndex - 1] : null;
  const allowedCompleted = new Set(previousPhase ? phaseOrder.slice(0, phaseIndex) : []);
  const stateFile = resolve(projectRoot, '.as-xflow', 'workflow-state.json');
  const current = loadExecutorState(stateFile) || {};
  const effectiveChangeId = changeId || current.change_id || null;
  const nextState = {
    // M22 slice 4 (#261): preserve executor-owned fields
    // (phase_attempts above all) — a rerun is an explicit re-entry
    // that must burn budget, not a counter reset. Counters from a
    // different change do not carry over.
    ...current,
    ...(current.change_id && effectiveChangeId !== current.change_id
      ? { phase_attempts: undefined }
      : {}),
    // Integrity digest is re-stamped by the executor on its next
    // save; an operator rerun after a workflow edit must not be
    // blocked by the stale digest it is explicitly re-entering past.
    workflow_integrity: undefined,
    workflow: workflow.name,
    change_id: effectiveChangeId,
    started_at: current.started_at || nowIso(),
    status: 'active',
    completed_phases: trimCompletedPhases(current.completed_phases, allowedCompleted),
    last_completed_phase: previousPhase,
    rerun: {
      phase_id: phaseId,
      atom_id: atomId || null,
      requested_at: nowIso(),
    },
  };

  saveExecutorState(stateFile, nextState);

  const pendingGateFile = resolve(projectRoot, '.as-xflow', 'pending-gates', `${phaseId}.json`);
  rmSync(pendingGateFile, { force: true });

  return {
    state_file: stateFile,
    state: nextState,
    rerun: nextState.rerun,
  };
}
