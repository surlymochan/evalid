import { resolve } from 'node:path';

import { resolveChangePath, writeJsonFile } from '../../change-artifacts.js';
import {
  runBoundedProcess,
  resolveBoundedTimeoutMs,
  resolveBoundedMaxOutputBytes,
} from '../../bounded-process.js';

export async function pluginRun(input = {}, context = {}) {
  const projectRoot = context.projectRoot || process.cwd();
  const changeId = context.changeId || input.change_id;
  if (!changeId) throw new Error('change_id is required for plugin.run');

  const type = input.type || 'script';
  const ref = input.ref || '';
  const dryRun = input.dry_run !== false;
  const payload = input.payload || {};
  // M22 slice 20 (#293): timeout resolution never Number()-coerces
  // (true used to become a 1ms kill, 'abc'/negative threw raw
  // ERR_OUT_OF_RANGE out of spawnSync); malformed falls back to the
  // 60s default and huge values clamp instead of wrapping.
  const result = dryRun
    ? dryRunResult(type, ref, payload)
    : await executePlugin({
      type, ref, payload, projectRoot,
      timeoutMs: resolveBoundedTimeoutMs(input.timeout_ms, 60000),
      maxOutputBytes: resolveBoundedMaxOutputBytes(input.max_output_bytes),
      signal: context.abortSignal || null,
    });

  const output = {
    version: 1,
    change_id: changeId,
    type,
    ref,
    dry_run: dryRun,
    generated_at: new Date().toISOString(),
    result,
  };
  const outputPath = resolveChangePath(projectRoot, changeId, `plugin/${sanitizeFilePart(type)}-${sanitizeFilePart(ref || 'plugin')}.json`);
  writeJsonFile(outputPath, output);
  return {
    ok: result.status !== 'error',
    canceled: result.canceled === true,
    plugin_result_file: outputPath,
    result,
  };
}

function dryRunResult(type, ref, payload) {
  if (!['script', 'webhook', 'agent', 'skill', 'interactive'].includes(type)) {
    return { status: 'error', error: `Unknown plugin type: ${type}` };
  }
  return {
    status: 'dry_run',
    type,
    ref,
    payload_preview: payload,
    message: 'Plugin execution was recorded without external side effects.',
  };
}

async function executePlugin({ type, ref, payload, projectRoot, timeoutMs, maxOutputBytes, signal = null }) {
  if (type !== 'script') {
    return { status: 'error', error: `Non-dry-run ${type} plugins are not supported by the generic v1 provider` };
  }
  const scriptPath = resolve(projectRoot, ref);
  const started = Date.now();
  // M22 slice 20 (#293): bounded runner — process-group kill on
  // timeout, stdin ignored, retained output capped (the spawnSync
  // default 1MB maxBuffer killed chatty plugins ENOBUFS with no
  // flag distinguishing it from a real failure).
  const result = await runBoundedProcess('bash', [scriptPath], {
    cwd: projectRoot,
    timeoutMs,
    maxOutputBytes,
    signal,
    env: {
      ...process.env,
      PAYLOAD: JSON.stringify(payload),
    },
  });
  const ok = result.status === 0 && !result.timedOut && !result.aborted
    && !result.outputLimitExceeded && !result.error;
  return {
    status: ok ? 'ok' : 'error',
    exit_code: result.status,
    signal: result.signal || null,
    timed_out: result.timedOut === true,
    canceled: result.aborted === true,
    output_limit_exceeded: result.outputLimitExceeded === true,
    ...(result.error ? { error: String(result.error.message || result.error) } : {}),
    duration_ms: Date.now() - started,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function sanitizeFilePart(value) {
  return String(value || 'plugin').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
}
