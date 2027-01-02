// Bounded subprocess execution for deterministic (non-agent) surfaces.
//
// M22 slice 20 (#293): slice 19 (#291) bounded agent_invoke, but the
// deterministic execution surfaces never got the same bounds —
// python/shell atoms ran spawnSync with no timeout and inherited
// stdin (a hung or stdin-reading atom held the run lock forever, no
// cost row, and spawnSync blocked the executor event loop so a
// parallel batch / abort could not progress), the workflow guard
// command had no timeout at all, plugin.run Number()-coerced its
// timeout (true -> 1ms, 'abc' -> raw ERR_OUT_OF_RANGE), and the
// live-claims verify replay wrapped huge/NaN timeouts to ~1ms while
// retaining output without bound. This helper is the one bounded
// runner those surfaces share: own POSIX process group so kills
// reach grandchildren, stdin ignored, per-stream retained-output
// cap, and timeout resolution that never Number()-coerces.
// M22 slice 22 (#297): cancellation reaches in-flight processes —
// an AbortSignal kills the group the same way a timeout does, and
// an already-aborted signal never spawns at all. Before this the
// executor only checked the signal between atoms, so cancel could
// not stop the expensive part of a run.

import { spawn } from 'node:child_process';

export const MAX_TIMER_MS = 2147483647;
export const DEFAULT_PROCESS_TIMEOUT_MS = 1800000;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_KILL_AFTER_MS = 2000;
export const DEFAULT_DRAIN_MS = 500;

// Only a real number or a plain numeric string counts — Number()
// turned true into a 1ms timeout and [5000] into 5000 (slice 19).
// The result is clamped to the Node timer max so a huge configured
// timeout bounds the process instead of wrapping to ~1ms. Anything
// malformed (bool/array/object/NaN/<=0) falls back to the default:
// a bound that cannot be read must never become "no bound".
export function resolveBoundedTimeoutMs(value, defaultMs = DEFAULT_PROCESS_TIMEOUT_MS) {
  const fallback = positiveClamped(defaultMs) ?? DEFAULT_PROCESS_TIMEOUT_MS;
  return positiveClamped(value) ?? fallback;
}

export function resolveBoundedMaxOutputBytes(value, defaultBytes = DEFAULT_MAX_OUTPUT_BYTES) {
  const fallback = positiveClamped(defaultBytes) ?? DEFAULT_MAX_OUTPUT_BYTES;
  return positiveClamped(value) ?? fallback;
}

function positiveClamped(value) {
  const parsed = typeof value === 'string'
    && /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())
    ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(MAX_TIMER_MS, Math.floor(parsed));
}

/**
 * Run a command with hard bounds. Never rejects; resolves
 * { status, signal, stdout, stderr, timedOut, aborted, forceKilled,
 *   outputLimitExceeded, error }.
 *
 * Options: cwd, env, timeoutMs, killAfterMs (SIGTERM->SIGKILL grace),
 * maxOutputBytes (per stream, retained), drainMs (post-exit pipe
 * drain grace before the group is killed), capture (false inherits
 * stdout/stderr instead of piping them), signal (AbortSignal; abort
 * kills the group like a timeout, already-aborted never spawns).
 */
export function runBoundedProcess(command, args = [], options = {}) {
  const timeoutMs = resolveBoundedTimeoutMs(options.timeoutMs);
  const killAfterMs = resolveBoundedTimeoutMs(options.killAfterMs, DEFAULT_KILL_AFTER_MS);
  const maxOutputBytes = resolveBoundedMaxOutputBytes(options.maxOutputBytes);
  const drainMs = resolveBoundedTimeoutMs(options.drainMs, DEFAULT_DRAIN_MS);
  const capture = options.capture !== false;
  const abortSignal = options.signal
    && typeof options.signal.addEventListener === 'function'
    ? options.signal : null;
  return new Promise((resolvePromise) => {
    if (abortSignal?.aborted) {
      resolvePromise({
        status: null, signal: null, stdout: '', stderr: '',
        timedOut: false, aborted: true, forceKilled: false,
        outputLimitExceeded: false, error: null,
      });
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        // stdin is never inherited: an atom reading stdin blocked on
        // the driver's terminal/pipe with no bound at all.
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
        // Own process group on POSIX so a timeout / output-limit
        // kill reaches backgrounded grandchildren — killing only
        // the direct child let them keep burning and hold the pipe.
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolvePromise({
        status: null, signal: null, stdout: '', stderr: '',
        timedOut: false, aborted: false, forceKilled: false,
        outputLimitExceeded: false, error,
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let forceKilled = false;
    let outputLimitExceeded = false;
    let spawnError = null;
    let exitStatus = null;
    let exitSignal = null;
    let settled = false;
    let timeoutHandle = null;
    let killHandle = null;
    let drainHandle = null;
    const killTree = (signal) => {
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, signal); return; } catch { /* group gone; fall through */ }
      }
      try { child.kill(signal); } catch { /* already gone */ }
    };
    const scheduleForceKill = () => {
      if (killHandle) clearTimeout(killHandle);
      killHandle = setTimeout(() => {
        if (settled) return;
        forceKilled = true;
        killTree('SIGKILL');
      }, killAfterMs);
    };
    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      killTree('SIGTERM');
      scheduleForceKill();
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killHandle) clearTimeout(killHandle);
      if (drainHandle) clearTimeout(drainHandle);
      if (abortSignal) {
        try { abortSignal.removeEventListener('abort', onAbort); } catch { /* signal-like */ }
      }
      resolvePromise({
        status: exitStatus, signal: exitSignal, stdout, stderr,
        timedOut, aborted, forceKilled, outputLimitExceeded, error: spawnError,
      });
    };
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
      // The signal may have fired between the pre-spawn check and
      // listener registration.
      if (abortSignal.aborted) onAbort();
    }
    // Retained output is capped per stream; past the cap the run is
    // killed and fails loud instead of buffering a runaway process
    // into driver memory. Chunks keep draining (discarded) so the
    // pipe never deadlocks the kill.
    const noteOutput = (stream, chunk) => {
      const bytes = chunk.length;
      if (stream === 'stdout') stdoutBytes += bytes; else stderrBytes += bytes;
      const seen = stream === 'stdout' ? stdoutBytes : stderrBytes;
      if (seen <= maxOutputBytes) {
        if (stream === 'stdout') stdout += chunk.toString(); else stderr += chunk.toString();
        return;
      }
      const room = maxOutputBytes - (seen - bytes);
      if (room > 0) {
        const kept = chunk.subarray(0, room).toString();
        if (stream === 'stdout') stdout += kept; else stderr += kept;
      }
      if (!outputLimitExceeded) {
        outputLimitExceeded = true;
        killTree('SIGTERM');
        scheduleForceKill();
      }
    };
    if (capture) {
      child.stdout?.on('data', (chunk) => noteOutput('stdout', chunk));
      child.stderr?.on('data', (chunk) => noteOutput('stderr', chunk));
    }
    child.on('error', (error) => {
      spawnError = error;
      settle();
    });
    child.on('exit', (code, signal) => {
      exitStatus = code;
      exitSignal = signal;
      // The direct child is gone but a backgrounded grandchild can
      // hold the stdout/stderr pipes open indefinitely, and 'close'
      // waits for the pipes. Give buffered output a short drain
      // grace, then kill the group and settle with the child's own
      // exit — the atom's bound must not be the grandchild's life.
      if (capture && !settled) {
        drainHandle = setTimeout(() => {
          killTree('SIGKILL');
          settle();
        }, drainMs);
      }
    });
    child.on('close', (code, signal) => {
      if (exitStatus === null && code !== null) exitStatus = code;
      if (!exitSignal && signal) exitSignal = signal;
      settle();
    });
    timeoutHandle = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree('SIGTERM');
      scheduleForceKill();
    }, timeoutMs);
  });
}
