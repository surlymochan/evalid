import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isValidIdSegment } from './id-segment.js';
import { assertNoLiveRunLock, assertStateDirNotSymlink, statePathHasSymlink } from './run-lock.js';

function nowIso() {
  return new Date().toISOString();
}

export function resolvePendingGatesDir(projectRoot = process.cwd()) {
  return resolve(projectRoot, '.as-xflow', 'pending-gates');
}

function readGateFile(filePath) {
  try {
    const payload = JSON.parse(readFileSync(filePath, 'utf8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

export function listPendingGates(projectRoot = process.cwd()) {
  // M22 slice 18 (#289): ack refused a symlinked pending-gates dir
  // (slice 16) but listing still read forged gates through it.
  if (statePathHasSymlink(projectRoot, ['pending-gates'])) return [];
  const dir = resolvePendingGatesDir(projectRoot);
  if (!existsSync(dir)) {
    return [];
  }

  return readdirSync(dir)
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => {
      const gate = readGateFile(resolve(dir, entry));
      return gate ? { ...gate, gate_file: resolve(dir, entry) } : null;
    })
    .filter((gate) => gate && gate.status !== 'approved')
    .sort((left, right) => String(right.created_at || '').localeCompare(String(left.created_at || '')));
}

export function ackPendingGate(projectRoot = process.cwd(), phase, options = {}) {
  // M22 slice 8 (#269): the phase argument becomes a path segment —
  // a separator form (`../workflow-state`) acked (rewrote) files
  // outside pending-gates/ instead of a pending gate.
  if (!isValidIdSegment(phase)) {
    throw new Error(`Invalid phase ${JSON.stringify(phase)}: must be a single path segment`);
  }
  assertStateDirNotSymlink(projectRoot);
  const gateFile = resolve(resolvePendingGatesDir(projectRoot), `${phase}.json`);
  // M22 slice 16 (#285): ack writes through a symlinked gate file
  // (or pending-gates dir) to a file outside the project.
  for (const candidate of [resolvePendingGatesDir(projectRoot), gateFile]) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        throw new Error(`Pending gate path is a symlink, refusing to ack through it: ${candidate}`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  assertNoLiveRunLock(projectRoot, 'ack a pending gate');
  if (!existsSync(gateFile)) {
    throw new Error(`Pending gate not found: ${gateFile}`);
  }

  const pending = readGateFile(gateFile);
  if (!pending) {
    throw new Error(`Pending gate is invalid JSON: ${gateFile}`);
  }
  // M22 slice 13 (#279): a gate file naming another phase (copied
  // across phases) must not be acked as this phase's approval.
  if (pending.phase && pending.phase !== phase) {
    throw new Error(
      `Pending gate phase mismatch: ${gateFile} names phase ${JSON.stringify(pending.phase)}, not ${JSON.stringify(phase)}`);
  }

  mkdirSync(resolvePendingGatesDir(projectRoot), { recursive: true });
  const approved = {
    ...pending,
    status: 'approved',
    approved_at: nowIso(),
    approved_by: options.approved_by || options.approvedBy || 'control-plane',
  };
  writeFileSync(gateFile, `${JSON.stringify(approved, null, 2)}\n`, 'utf8');
  return { ...approved, gate_file: gateFile };
}
