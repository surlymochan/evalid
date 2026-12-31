import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// M22 slice 16 (#285): the executor's run lock only gated other
// executor runs. Rerun preparation and gate ack rewrote state/gate
// files while a live run held the lock — a mid-run rerun prep was
// overwritten by the run's next saveState (or vice versa), and an
// ack during the atoms pre-approved a human gate before the work
// it gates existed. Both now refuse while the lock owner is alive;
// a stale lock (dead pid) does not block, same reading as the
// executor's takeover.
export function liveRunLock(projectRoot = process.cwd()) {
  const lockFile = resolve(projectRoot, '.as-xflow', 'workflow.lock');
  if (!existsSync(lockFile)) return null;
  let existing = null;
  try { existing = JSON.parse(readFileSync(lockFile, 'utf8')); } catch { return null; }
  const ownerPid = Number(existing?.pid);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) return null;
  try {
    process.kill(ownerPid, 0);
  } catch (error) {
    if (error?.code !== 'EPERM') return null;
  }
  return { ...existing, pid: ownerPid, lock_file: lockFile };
}

export function assertNoLiveRunLock(projectRoot, action) {
  const lock = liveRunLock(projectRoot);
  if (lock) {
    throw new Error(
      `workflow_run_locked: cannot ${action} while a workflow run is active in this project `
      + `(pid ${lock.pid}, run ${lock.run_id || 'unknown'}, started ${lock.started_at || 'unknown'}); `
      + 'wait for it to finish or pause at its gate');
  }
}

// M22 slice 17 (#287): slice 16 refused a symlinked pending-gates
// dir/file, but the parent .as-xflow itself could be a symlink —
// state, lock, cost and gate writes all landed outside the project
// while every per-file check passed. Refuse the symlinked state
// dir at every entry point that writes under it.
export function assertStateDirNotSymlink(projectRoot = process.cwd()) {
  const stateDir = resolve(projectRoot, '.as-xflow');
  try {
    if (lstatSync(stateDir).isSymbolicLink()) {
      throw new Error(
        `workflow state dir is a symlink, refusing to follow it: ${stateDir}`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}
