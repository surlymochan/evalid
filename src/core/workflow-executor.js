/**
 * WorkflowExecutor — iterates phases and dispatches atoms.
 *
 * Gate type dispatch:
 *   deterministic  → run gate.atom via runAtomSync(), expect exit 0 + JSON {ok: true}
 *   artifact-verify → check all phase.artifacts exist and are non-empty
 *   llm-judge      → on yolo track: return {verdict: 'needs-human', reason: 'llm-judge phases require corps track'}
 *                    on corps track: delegate to agent_team runner (D3a/I1/E4 atoms)
 *   human          → write gate_decision row, pause and wait for xflow gate ack or manual gate override
 *   skip           → no gate check
 *
 * E6 ≡ E1+E2 invariant enforced: executor routes ALL deterministic gate checks
 * through E6.gate.local_precheck Python atom, never re-implementing logic here.
 *
 * M4 lite fast track (evalid #97): when input.lite is true, phases and atoms
 * marked `lite_skip: true` in the workflow YAML are skipped (the spec ritual:
 * J4a/J4b/J4d), while the verification spine (TDD run + proof seal + i6d
 * gate + full test run + CR review) still runs. Skips are logged as
 * `phase_skipped` / `atom_skipped` with reason `lite_track`, and a
 * deterministic gate whose gate atom is lite-skipped passes with verdict
 * `lite_skipped` instead of re-running the spec check.
 *
 * M21 slice 1 (evalid #246): ceremony compression + phase turn budgets.
 * Atoms marked `skip_when_local_only: true` (A1/A2/A4/A5/A6 plus archive
 * K6/K3/K4) are conditionally skipped when gh or the git remote is
 * unavailable — the executor probes once per run, logs `atom_skipped`
 * with reason `remote_unavailable`, and synthesizes the local-only
 * status bookkeeping (remote_ceremony marker, branch/checkout, archive
 * close-out) so downstream E6 gates still see a complete local record.
 * Phases may declare `turn_budget`: the executor counts phase entries
 * (one per workflow invocation/resume, persisted in workflow state)
 * against the cap and prints the budget for the driver at phase start.
 * NOTE the unit: `turn_budget` counts phase ENTRIES, not driver turns
 * spent inside the phase between invocations — the executor cannot see
 * those; SKILL.md driver-turn discipline is the in-phase target, the
 * YAML cap is the mechanical entry limit (M22 slice 1, #255).
 * Exceeding it logs `budget_exceeded`. The consequence is per phase
 * (`budget_action`): `auto_advance` (default; ceremony phases — atoms
 * skipped, gate stops become advance-with-warning) or `fail_loud`
 * (execute / tdd-green / verify-consistency — the run stops with
 * `phase_budget_exceeded` before any atom runs, instead of looping or
 * silently advancing). Verification-spine atom failures (I6/J1/J6) and
 * human gates (execute) never auto-advance either way. A driver who
 * has fixed the root cause resumes with `--budget-override` (input
 * `budget_override`), which resets that phase's entry counter and logs
 * `budget_override` — the override is explicit and on the record,
 * never inferred, and only bites when the next entry would exceed the
 * cap (M22 slice 2, #257); a fail-loud stop itself burns no entry. Atom-reported turns (phase-cost ledger) are checked
 * against the same cap after atoms run: exceeding it logs
 * `budget_exceeded` with source `atom_reported_turns` and, on
 * fail_loud phases, stops the run. M22 slice 3 (#259): precondition
 * failures burn no entry; state writes are atomic and a corrupt
 * state file stops loud instead of silently resetting counters;
 * one active run per project (pid run lock, stale locks taken
 * over); turns-only atom usage reports feed the budget check.
 * M22 slice 4 (#261): rerun preparation and workflow-state
 * round-trips preserve counters; non-object state JSON and a
 * deleted status.json no longer reset them; human-gate approvals
 * are scoped to their change; gate-atom turns are checked too;
 * unknown --budget-override phase names warn instead of silently
 * doing nothing.
 * M22 slice 5 (#263): the budget policy itself (turn_budget /
 * budget_action / skip markers) is integrity-checked on resume,
 * so raising a cap in the workflow YAML mid-change stops loud
 * instead of waving past a fail-loud stop; deleting
 * workflow-state.json or switching changes A→B→A restores the
 * counters from the status.json mirror instead of resetting
 * them; a Python atom's non-zero exit can no longer be overridden
 * by an {"ok":true} stdout, and log lines before its JSON report
 * no longer drop reported turns; change ids with path separators
 * are rejected instead of writing status outside specs/changes/.
 * M22 slice 6 (#265): state and status-mirror counters merge by
 * per-phase max on load, so editing one file's counter down (or a
 * crash between the two writes) no longer refunds entries; a
 * phase id'd `__proto__` persists its counter as an own property
 * instead of vanishing into the prototype setter; duplicate
 * phase ids are rejected instead of sharing one counter.
 * M22 slice 8 (#269): a mirror without change_id is path-attributed
 * (deleting the field no longer skips the max-merge or the stamp
 * check); python-atom reported turns merge by max across stdout
 * JSON candidates (trailing JSON log lines and long log tails no
 * longer shadow the report); --budget-override array entries are
 * comma-split/trimmed like the string form; phase ids with path
 * separators are rejected. J1 dedupe also voids on ignored-tree
 * drift and assume-unchanged/skip-worktree entries (j1_tests_run.py).
 * M22 slice 9 (#271): non-finite counters/turns (1e400) read as
 * huge instead of refunding/dropping; reported turns also read
 * sign/exponent strings, data/result wrappers and array-form
 * reports; malformed --budget-override forms warn instead of
 * silently no-oping; mirror attribution accepts case-only
 * change_id differences; CLI nested keys reject prototype-pollution
 * segments; J1 dedupe also voids on deleted-at-seal files restored,
 * sealed-file mode/symlink drift, and empty-directory drift.
 * M22 slice 10 (#273): reported turns also read num_turns-style
 * aliases, nested wrappers/arrays, BigInt and JSON-string reports;
 * mirror attribution and --budget-override matching fold Unicode
 * normalization (NFC/NFD); phase ids unique under case/normalization
 * folding; Windows-alias id forms rejected; a v2 execution-policy
 * digest covers atom/gate `with` args and agent config; J1 dedupe
 * re-hashes sealed/ignored files instead of trusting stat anchors.
 * M22 slice 11 (#275): token fields merge by max like turns (no
 * stray-field shadowing, BigInt/Infinity read); python candidates
 * merge token fields by max; format-char ids rejected; failing
 * atom/gate over-cap turns still log budget_exceeded; a thrown
 * JS/agent atom becomes a failed result carrying its usage.
 * M22 slice 12 (#277): on_fail retry (schema-valid, unimplemented)
 * no longer silently advances past a failed atom/gate/human gate;
 * malformed ok forms (python "false", JS null/'False') fail the
 * atom; JS array reports and thrown atoms carry token/cache
 * fields; an explicit total below its components is floored;
 * import-time throws convert like handler throws; gate results
 * stringify safely (BigInt/circular).
 * M22 slice 13 (#279): verdict synonyms without ok (passed /
 * success / all_passed false, status/verdict fail) fail the atom
 * (explicit ok still wins); remaining malformed ok forms
 * ('no'/'off'/'fail', 0n, []/{}) fail; LangChain/Gemini usage
 * containers and meta/response/stats turns wrappers read;
 * throwing getters convert to atom_failed; python stderr JSON
 * reports merge turns/tokens; a stale rerun request fails loud
 * instead of completing a phase with zero atoms; a human-gate
 * approval naming another phase does not wave through.
 * M22 slice 14 (#281): verdict synonyms round 2 (failed/error/
 * exit_code/timed_out/state/outcome, ok:NaN/negative/Symbol,
 * nested-array and JSON-string array elements); a spoofed
 * AbortError throw converts like any atom throw; python
 * NaN/Infinity JSON literals no longer drop the report;
 * cache-creation/details/Bedrock usage shapes read; artifact
 * evidence must be a regular file inside the project; llm-judge
 * no longer default-passes garbage artifacts; the resume
 * position cross-checks the status mirror; a skip-filtered rerun
 * target fails loud; precondition predicates all implemented.
 * M22 slice 15 (#283): agent_invoke CLI usage (claude num_turns /
 * codex turn.completed, summed across retries) reaches the budget
 * and ledger; a python pretty report before a JSON heartbeat keeps
 * its turns; wrapper verdicts and llm-judge failure fields are
 * read; verdict residuals round 3 and bare scalar failure returns
 * fail; usage aliases/containers round 3, finite-huge capping,
 * prototype-getter and thrown-cause usage; the resume clamp no
 * longer needs mirror phase_attempts; artifact evidence symlinks
 * must resolve inside the project.
 * M22 slice 16 (#285): agent_invoke stale artifacts no longer
 * early-exit/recover (freshness checked, failure artifacts do not
 * pass); shell atoms pipe and parse their JSON report like python
 * atoms; parallel-batch abort drains siblings instead of crashing
 * the driver in a finally; integrity v3 covers precondition
 * equals values and stub_config; rerun prep and gate ack refuse
 * under a live run lock; pending-gate symlinks are refused;
 * manual human-gate approvals are consumed on use; agent_invoke
 * expected artifacts outside the project are refused.
 * M22 slice 17 (#287): shell reports get the python forms
 * (pretty/scalar/double-encoded/array); reported turns stop a
 * fail_loud phase before the next atom burns; agent failure
 * artifacts and CLI error results do not pass on exit 0; agent
 * retries are capped; auto human-gate approvals do not replay
 * after auto mode ends; a symlinked .as-xflow state dir is
 * refused; dangling-symlink artifacts are not written through;
 * rerun/atom ids cannot traverse outside their directories.
 * M22 slice 19 (#291): agent_invoke execution bounds — timeout
 * config clamped to the timer max (no 1ms wrap, no boolean/array
 * coercion), unknown adapters fail loud instead of stubbing ok,
 * the post-exit artifact wait only runs when the outcome can
 * still change, timeout/early-exit/output-limit kills reach the
 * whole process group, retained CLI output is capped (kill +
 * fail loud, no retry), and non-finite CLI usage reads huge.
 * M22 slice 20 (#293): deterministic atom execution bounds — the
 * slice-19 bounds reach python/shell atoms (bounded async spawn:
 * def.timeout_ms / def.max_output_bytes, process-group kill, stdin
 * ignored, output cap; spawnSync no longer blocks the event loop
 * or holds the run lock unbounded) and js atoms (handler timeout
 * race); integrity v4 covers the atom bound config.
 * M22 slice 22 (#297): cancellation reaches in-flight atoms — the
 * abortSignal was only checked between atoms, so a cancel could
 * not stop a running python/shell/js/agent atom and a single-phase
 * run completed after cancellation. The signal now kills bounded
 * subprocess groups, races JS handlers, propagates into
 * agent_invoke / plugin / guard subprocesses via context, and the
 * executor rejects AbortError instead of advancing the phase.
 * M22 slice 23 (#299): vacuous gate/condition definitions fail loud — a
 * deterministic gate with no atom and an artifact-verify gate
 * with no required artifacts passed checking nothing, a typo'd
 * condition input_field silently skipped a required phase while
 * the workflow completed, and an empty condition always ran.
 * Loader schema/semantic checks reject the same shapes at load.
 * M22 slice 24 (#301): skip markers must not remove the
 * verification spine — lite_skip / skip_when_local_only on an
 * I6/J1/J6 atom, or a lite_skip phase containing one (atom or
 * gate atom), silently dropped the spine from lite/local-only
 * runs, and budget auto-advance advanced past a failed spine
 * GATE atom (the atom path already checked isSpineAtom, the
 * gate path did not). Loader rejects the shapes; the executor
 * fails loud `spine_skip_forbidden` on direct construction.
 */

import { appendFileSync, copyFileSync, existsSync, lstatSync, realpathSync, statSync, writeFileSync, readFileSync, mkdirSync, renameSync, unlinkSync, openSync, writeSync, fsyncSync, closeSync } from 'fs';
import { resolve, dirname, relative, isAbsolute, sep } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { randomUUID } from 'crypto';
import { appendExecutionLog, appendExecutionLogSync } from './execution-log.js';
import { addTokenUsage, buildPhaseCostReport, emptyTokenUsage, extractTokenUsage, phaseCostLedgerRows } from './phase-cost.js';
import { createConcurrencyPolicy } from './concurrency-policy.js';
import { buildWorkflowManifest, isSpineAtom, spineSkipViolations } from './workflow-integrity.js';

export { isSpineAtom };
import { isValidIdSegment, foldIdSegment } from './id-segment.js';
import { assertNotSymlink, assertStateDirNotSymlink, assertStatePathNotSymlink, isSymlinkPath } from './run-lock.js';
import {
  runBoundedProcess,
  resolveBoundedTimeoutMs,
  resolveBoundedMaxOutputBytes,
  DEFAULT_PROCESS_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_KILL_AFTER_MS,
} from './bounded-process.js';

// M22 slice 20 (#293): deterministic atom bounds from the registry
// def. Malformed config falls back to the default bound — it must
// never read as "no bound" (see bounded-process.js).
export function resolveAtomTimeoutMs(def) {
  return resolveBoundedTimeoutMs(def?.timeout_ms, DEFAULT_PROCESS_TIMEOUT_MS);
}

export function resolveAtomMaxOutputBytes(def) {
  return resolveBoundedMaxOutputBytes(def?.max_output_bytes, DEFAULT_MAX_OUTPUT_BYTES);
}

function resolveAtomKillAfterMs(def) {
  return resolveBoundedTimeoutMs(def?.kill_after_ms, DEFAULT_KILL_AFTER_MS);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');

// M22 slice 14 (#281): python json.dumps emits bare NaN / Infinity
// / -Infinity literals by default (allow_nan), which JSON.parse
// rejects — the whole report (ok, turns) was dropped and a zero
// exit completed the phase. Strict parse first; on failure retry
// with the literals mapped to JSON numbers (Infinity -> 1e400,
// which parses back to Infinity and reads as huge; NaN -> null).
function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(String(text)
      .replace(/-Infinity\b/g, '-1e400')
      .replace(/\bInfinity\b/g, '1e400')
      .replace(/\bNaN\b/g, 'null'));
  }
}

function tail(value, maxChars = 4000) {
  if (value == null) return null;
  const text = String(value);
  if (!text) return null;
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

// M22 slice 12 (#277): one reading of a malformed `ok` verdict.
// Slice 5 normalized JS 'false'/0; python {"ok":"false"} on a zero
// exit, JS {ok:null} and {ok:'False'} still completed the phase.
// An absent ok (undefined) is no verdict and passes, as before.
export function isFailedOk(value) {
  if (value === false || value === 0 || value === null) return true;
  // M22 slice 13 (#279): the remaining malformed ok forms —
  // 'no'/'off'/'fail' strings, BigInt zero, and non-verdict
  // array/object values — read as truthy and completed the phase.
  if (typeof value === 'bigint') return value <= 0n;
  if (value !== undefined && typeof value === 'object') return true;
  // M22 slice 14 (#281): NaN, negative numbers, symbols and
  // functions are not verdicts either — all read as truthy and
  // completed the phase.
  if (typeof value === 'number') return !(value > 0);
  if (typeof value === 'symbol' || typeof value === 'function') return true;
  if (typeof value !== 'string') return false;
  const text = value.trim().toLowerCase();
  // M22 slice 18 (#289): an empty ok and the human-gate pending
  // words are not verdicts of success — {ok:''} / {ok:'pending_human'}
  // completed the phase while the same words failed as status.
  if (!text) return true;
  // M22 slice 15 (#283): ok:'failure'/'rejected'/'0.0'/'-1' passed
  // while the same words/numbers failed as status/number forms.
  if (/^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
    return !(Number(text) > 0);
  }
  return ['false', '0', 'no', 'off', 'fail', 'failed', 'failure', 'error',
    'rejected', 'reject', 'blocked', 'timeout', 'timed_out', 'cancelled',
    'canceled', 'aborted', 'incomplete', 'denied',
    'pending', 'pending_human', 'needs_human'].includes(text);
}

// M22 slice 13 (#279): a JS atom result field read must not throw
// out of run() — a throwing getter is a malformed result.
export function readResultField(result, key) {
  try { return result?.[key]; } catch { return undefined; }
}

// M22 slice 13 (#279): verdict synonyms with no `ok` field at all
// ({passed:false}, {success:false}, {all_passed:false},
// {status:'failed'}, {verdict:'fail'}) completed the phase on a
// zero exit. Only consulted when ok is absent — an explicit
// ok:true still wins (i6a red phase reports passed:false with
// expectation met).
export function verdictSynonymFailed(result) {
  if (!result || typeof result !== 'object') return false;
  for (const key of ['passed', 'success', 'all_passed']) {
    const value = readResultField(result, key);
    if (value !== undefined && isFailedOk(value)) return true;
  }
  // M22 slice 14 (#281): the boolean/exit-code/error synonyms —
  // {failed:true}, {timed_out:true}, {exit_code:1}, a non-empty
  // error string or errors list, all with no ok, completed the
  // phase on a zero exit. Still only consulted when ok is absent.
  // M22 slice 15 (#283): truthy spellings of the boolean synonyms
  // ({failed:'true'}, {timed_out:1}), the Claude SDK is_error flag,
  // string/BigInt exit codes, agent-invoke's own code/signal fields,
  // OpenAI-shaped error objects and a bare errors string all passed.
  for (const key of ['failed', 'failure', 'timed_out', 'timeout', 'cancelled', 'canceled', 'aborted', 'is_error']) {
    const value = readResultField(result, key);
    if (value === true || value === 1
      || (typeof value === 'string' && ['true', 'yes'].includes(value.trim().toLowerCase()))) {
      return true;
    }
  }
  for (const key of ['exit_code', 'exitCode', 'returncode', 'return_code', 'code']) {
    const value = readResultField(result, key);
    if (typeof value === 'number' && value !== 0) return true;
    if (typeof value === 'bigint' && value !== 0n) return true;
    if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())
      && Number(value.trim()) !== 0) return true;
  }
  const signal = readResultField(result, 'signal');
  if (typeof signal === 'string' && signal.trim()) return true;
  const subtype = readResultField(result, 'subtype');
  if (typeof subtype === 'string' && subtype.trim().toLowerCase().startsWith('error')) return true;
  const error = readResultField(result, 'error');
  if (typeof error === 'string' && error.trim()) return true;
  if (error && typeof error === 'object') {
    const message = readResultField(error, 'message');
    if (typeof message === 'string' && message.trim()) return true;
  }
  const errors = readResultField(result, 'errors');
  if (Array.isArray(errors) && errors.length > 0) return true;
  if (typeof errors === 'string' && errors.trim()) return true;
  for (const key of ['status', 'verdict', 'state', 'outcome']) {
    const raw = readResultField(result, key);
    const value = raw && typeof raw === 'object' ? readResultField(raw, 'status') : raw;
    // M22 slice 15 (#283): {status:false}/{verdict:0} and the
    // human-gate state words reported by an atom passed.
    if (value === false || value === 0) return true;
    if (typeof value === 'string'
      && ['fail', 'failed', 'failure', 'error', 'errored', 'rejected', 'reject', 'blocked',
        'timeout', 'timed_out', 'cancelled', 'canceled', 'aborted', 'incomplete',
        'denied', 'needs_human', 'pending_human', 'pending']
        .includes(value.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

// The one ok reading for JS/agent atom results: explicit ok
// decides; absent ok falls to the verdict synonyms.
export function atomResultOk(result, depth = 0) {
  const ok = readResultField(result, 'ok');
  if (ok !== undefined) return !isFailedOk(ok);
  if (verdictSynonymFailed(result)) return false;
  // M22 slice 15 (#283): wrapper turns were wired in slices 9-14
  // but wrapper verdicts were not — {data:{ok:false}} completed
  // the phase under cap. Same wrapper set as the turns walk; an
  // explicit top-level ok above still wins.
  if (depth < 4 && result && typeof result === 'object') {
    for (const key of ['data', 'result', 'meta', 'metadata', 'response',
      'stats', 'payload', 'body', 'output']) {
      const nested = readResultField(result, key);
      if (nested && typeof nested === 'object' && !atomResultOk(nested, depth + 1)) {
        return false;
      }
    }
  }
  return true;
}

// M22 slice 12 (#277): a gate result carrying a BigInt or circular
// field crashed gate_failed handling on JSON.stringify before the
// failure (and its phase-cost row) was recorded.
function safeJson(value) {
  try {
    return JSON.stringify(value, (key, v) => (typeof v === 'bigint' ? `${v}n` : v));
  } catch {
    return String(value);
  }
}

// Verification spine (M21 #246, M22 slice 24 #301): isSpineAtom /
// spineSkipViolations live in workflow-integrity.js, shared with
// the loader; re-exported above for existing importers.

// M22 slice 1 (#255): what exceeding a phase turn_budget does.
// `auto_advance` is the M21 ceremony behaviour; `fail_loud` stops the
// run before atoms execute. Anything unrecognized falls back to the
// M21 default (the workflow schema rejects other values at load).
export function phaseBudgetAction(phase) {
  return phase?.budget_action === 'fail_loud' ? 'fail_loud' : 'auto_advance';
}

// M22 slice 1 (#255): explicit driver override of a phase entry
// counter. Accepts input.budget_override === true / 'true' (all
// phases), a phase id string, or a list of phase ids (CLI:
// `--budget-override` / `--budget-override execute,verify-consistency`
// arrives as the string form).
export function budgetOverrideApplies(input, phaseId) {
  const override = input?.budget_override;
  if (override === true) return true;
  // M22 slice 8 (#269): normalize every form the same way the
  // unknown-phase warning does — comma-split and trim string entries
  // in arrays too. Repeated flags (`--budget-override execute,verify
  // --budget-override plan`) parse to ['execute,verify', 'plan'];
  // without the split the named phases silently never reset and the
  // warning (which does split) said nothing. A 'true' part in any
  // form is the bare all-phases override.
  const entries = Array.isArray(override) ? override : [override];
  const parts = [];
  for (const entry of entries) {
    if (entry === true) return true;
    if (typeof entry === 'string') {
      // M22 slice 10 (#273): fold Unicode normalization — an NFD
      // spelling of an NFC phase id looks identical in the warning
      // yet never matched, looping the driver against the stop.
      // Case still must match (the unknown-phase warning names it).
      parts.push(...entry.split(',').map((part) => part.trim().normalize('NFC')));
    }
  }
  return parts.includes('true')
    || (typeof phaseId === 'string' && parts.includes(phaseId.normalize('NFC')));
}

// M22 slice 4 (#261): phase names in --budget-override that match no
// phase in this workflow (typos, empty value). Silently ignoring
// them left the driver looping against the fail-loud stop with no
// hint the flag did nothing — same trap as the slice-2 `=` form.
// M22 slice 6 (#265): write a phase-entry counter as an own data
// property. Plain assignment `attempts['__proto__'] = 1` invokes the
// Object.prototype setter, which silently drops a numeric value —
// a phase literally id'd `__proto__` (the schema allows any string
// id) never persisted its counter and its fail-loud cap never bit.
export function setPhaseAttempt(attempts, phaseId, value) {
  Object.defineProperty(attempts, phaseId, {
    value, writable: true, enumerable: true, configurable: true,
  });
}

export function budgetOverrideUnknownPhases(input, phaseIds) {
  const override = input?.budget_override;
  if (override === undefined || override === null || override === true) return [];
  const known = new Set((phaseIds || []).map(
    (id) => (typeof id === 'string' ? id.normalize('NFC') : id)));
  // M22 slice 9 (#271): malformed forms (false, a number, an object,
  // non-string array entries) used to no-op silently with no warning
  // — the slice-4 driver-loop trap in its remaining forms. Surface
  // them through the same unknown-phase warning.
  const malformed = (value) => `(${Array.isArray(value) ? 'array' : typeof value} form)`;
  let names = [];
  if (typeof override === 'string') {
    names = override.split(',').map((part) => part.trim().normalize('NFC'));
  } else if (Array.isArray(override)) {
    for (const entry of override) {
      if (entry === true) continue;
      if (typeof entry === 'string') {
        names.push(...entry.split(',').map((part) => part.trim().normalize('NFC')));
      } else {
        names.push(malformed(entry));
      }
    }
  } else {
    return [malformed(override)];
  }
  return names.filter((name) => name !== 'true' && !known.has(name));
}

// M22 slice 9 (#271): a persisted counter of 1e400 (valid JSON,
// parses to Infinity) sanitized to 0 and refunded the cap. A
// non-finite positive counter is unambiguously over any cap — read
// it as huge (fail-safe), never as a fresh start. Negative/NaN/
// string counters still sanitize to 0 (slice 2/4 semantics).
export function sanitizePhaseAttempt(value) {
  if (value === Infinity) return Number.MAX_SAFE_INTEGER;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

// M22 slice 9 (#271): change attribution for the status mirror. The
// mirror lives under specs/changes/<id>/, so the path attributes it;
// on a case-insensitive filesystem the same change dir presents with
// a case-only-different change_id inside status.json, and rejecting
// it as another change's mirror reset the counters. Exact-different
// ids still reject.
export function sameChangeId(a, b) {
  // M22 slice 10 (#273): normalization-insensitive filesystems
  // present the same change dir with an NFD change_id inside;
  // rejecting it as another change's mirror reset the counters,
  // the normalization twin of the slice-9 case hole.
  return typeof a === 'string' && typeof b === 'string'
    && foldIdSegment(a) === foldIdSegment(b);
}

// M22 slice 9 (#271): a JS/agent atom returning an array report
// ([{ok:true, turns:99}]) spread into {0: {...}, ok: true} and its
// turns never reached the budget check — same array-form hole as
// the python stdout path. Normalize arrays explicitly: any
// ok:false element fails, turns carry over for enforcement.
export function normalizeAtomOutput(output, depth = 0) {
  // M22 slice 10 (#273): a JS/agent atom returning its report as a
  // JSON string ('{"ok":true,"turns":99}') wrapped as {value: ...}
  // and its turns never reached the budget check. Parse one level
  // of JSON object/array string; plain text stays a value.
  // M22 slice 15 (#283): double-encoded JSON strings and bare
  // scalar failure returns (false / 0 / 'false' / an Error) passed
  // as success — the scalar itself is the verdict.
  if (typeof output === 'string') {
    const trimmed = output.trim();
    if (depth < 4 && ((trimmed.startsWith('{') && trimmed.endsWith('}'))
      || (trimmed.startsWith('[') && trimmed.endsWith(']'))
      || (trimmed.startsWith('"') && trimmed.endsWith('"')))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') return normalizeAtomOutput(parsed, depth + 1);
        if (typeof parsed === 'string' && parsed !== output) {
          return normalizeAtomOutput(parsed, depth + 1);
        }
      } catch { /* plain text value */ }
    }
    if (isFailedOk(output)) return { ok: false, value: output };
  }
  // M22 slice 18 (#289): a revoked-proxy result threw out of
  // instanceof/Array.isArray and escaped run() raw instead of
  // converting to a failed atom like other malformed results.
  let isError = false;
  try { isError = output instanceof Error; } catch {
    return { ok: false, error: 'unreadable atom result' };
  }
  if (isError) {
    return { ok: false, error: output.message || String(output) };
  }
  // M22 slice 18 (#289): bare NaN passed as success while
  // isFailedOk(NaN) fails — the slice-15 bare-scalar reading.
  if (output === false || output === 0 || output === null
    || (typeof output === 'number' && Number.isNaN(output))) {
    return { ok: false, value: output };
  }
  let outputIsArray = false;
  try { outputIsArray = Array.isArray(output); } catch {
    return { ok: false, error: 'unreadable atom result' };
  }
  if (outputIsArray) {
    // M22 slice 12 (#277): carry the full usage, not just turns —
    // a JS array report's token fields were dropped while python
    // candidates merge them (slice 11).
    const usage = extractTokenUsage(output);
    // M22 slice 14 (#281): recurse into nested arrays and
    // JSON-string elements — [[{ok:false}]] and ['{"ok":false}']
    // passed while the python candidate scan already recursed.
    const entryFailed = (entry, depth = 0) => {
      if (depth > 8) return false;
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}'))
          || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
          try { return entryFailed(JSON.parse(trimmed), depth + 1); } catch { return false; }
        }
        return false;
      }
      if (Array.isArray(entry)) return entry.some((inner) => entryFailed(inner, depth + 1));
      return Boolean(entry && typeof entry === 'object'
        && (isFailedOk(readResultField(entry, 'ok'))
          || (readResultField(entry, 'ok') === undefined && verdictSynonymFailed(entry))));
    };
    return {
      ok: !output.some((entry) => entryFailed(entry)),
      value: output,
      ...(usage?.turns ? { turns: usage.turns } : {}),
      ...(usage?.total ? { total_tokens: usage.total } : {}),
      ...(usage?.input ? { input_tokens: usage.input } : {}),
      ...(usage?.output ? { output_tokens: usage.output } : {}),
      ...(usage?.cache_read ? { cache_read_input_tokens: usage.cache_read } : {}),
      ...(usage?.cache_write ? { cache_creation_input_tokens: usage.cache_write } : {}),
    };
  }
  if (output && typeof output === 'object') {
    // M22 slice 15 (#283): prototype/non-enumerable getter usage
    // (class-instance SDK results) was lost when the caller spread
    // the result — capture read the copy, not the original. Merge
    // the extracted usage as own fields so it survives the spread.
    const usage = extractTokenUsage(output);
    if (!usage) return output;
    return {
      ...output,
      ...(usage.turns ? { turns: Math.max(usage.turns, extractTokenUsage({ turns: readResultField(output, 'turns') })?.turns || 0) } : {}),
      ...(usage.total ? { total_tokens: usage.total } : {}),
      ...(usage.input ? { input_tokens: usage.input } : {}),
      ...(usage.output ? { output_tokens: usage.output } : {}),
      ...(usage.cache_read ? { cache_read_input_tokens: usage.cache_read } : {}),
      ...(usage.cache_write ? { cache_creation_input_tokens: usage.cache_write } : {}),
    };
  }
  return { ok: true, value: output };
}

/**
 * Probe whether the remote ceremony (gh issue/branch/project/PR chain)
 * can run here. Local-only when gh is missing, the project has no git
 * remote, a previous phase already recorded local-only degradation, or
 * the caller explicitly passes input.remote_available=false (the
 * explicit true form forces the remote path, e.g. mock-atom tests).
 */
export function detectRemoteCeremony({ projectRoot, input = {}, status = null } = {}) {
  if (input?.remote_available === true) {
    return { available: true, local_only: false, reasons: [], source: 'input' };
  }
  const reasons = [];
  if (input?.remote_available === false) {
    reasons.push('remote_unavailable_input');
  }
  const marker = status?.remote_ceremony;
  if (marker && typeof marker === 'object' && marker.mode === 'local_only') {
    for (const reason of marker.reasons || []) {
      if (!reasons.includes(reason)) reasons.push(reason);
    }
    if (reasons.length === 0) reasons.push('status_local_only');
    return { available: false, local_only: true, reasons, source: 'status' };
  }
  if (reasons.length > 0) {
    return { available: false, local_only: true, reasons, source: 'input' };
  }
  const gh = spawnSync('which', ['gh'], { encoding: 'utf8' });
  if (gh.status !== 0) reasons.push('gh_not_found');
  const remote = spawnSync('git', ['config', '--get', 'remote.origin.url'], {
    cwd: projectRoot || process.cwd(),
    encoding: 'utf8',
  });
  if (remote.status !== 0 || !String(remote.stdout || '').trim()) {
    reasons.push('no_git_remote');
  }
  return {
    available: reasons.length === 0,
    local_only: reasons.length > 0,
    reasons,
    source: 'probe',
  };
}

export class WorkflowExecutor {
  constructor({ workflow, phases, registry, workflowPath = null, projectRoot, changeId, input = {}, exitOnFailure = true, maxParallelAgentsOverride = null, abortSignal = null }) {
    this.workflow = workflow;
    this.phases = phases;
    this.registry = registry;
    this.workflowPath = workflowPath;
    this.workflowManifest = buildWorkflowManifest({ workflowPath, workflow, phases, registry });
    this.projectRoot = projectRoot || process.cwd();
    this.changeId = changeId || input.change_id || process.env.CHANGE_ID;
    // M22 slice 5 (#263): the change id becomes a path segment
    // (specs/changes/<id>/status.json). An id with separators or a
    // dot segment (`../escape`, `..`) wrote status outside
    // specs/changes/ and aliased another change's mirror — reject
    // it loud instead of normalizing silently, so the driver sees
    // the id they actually passed is not the id on disk.
    if (this.changeId != null && !isValidIdSegment(this.changeId)) {
      throw new Error(
        `invalid change_id ${JSON.stringify(this.changeId)}: `
        + 'must be a single path segment (no separators, trailing dot/space, '
        + '":" or reserved device names)');
    }
    // M22 slice 6 (#265): duplicate phase ids share one budget
    // counter, one resume position and one human-gate file — two
    // `execute` phases capped at 1 each fail-louded the second on
    // its first entry. Reject loud instead of miscounting.
    const seenPhaseIds = new Set();
    for (const phase of this.phases || []) {
      // M22 slice 8 (#269): a phase id becomes a path segment too
      // (pending-gates/<phase>.json, <phase>.json judge artifacts) —
      // the symmetric hole to the slice-5 change_id rejection. A
      // separator id wrote the human-gate record outside
      // pending-gates/ instead of pausing where gate ack looks.
      if (!isValidIdSegment(phase.id)) {
        throw new Error(
          `invalid phase id ${JSON.stringify(phase.id)}: `
          + 'must be a single path segment (no separators, trailing dot/space, '
          + '":" or reserved device names)');
      }
      // M22 slice 10 (#273): uniqueness under case/normalization
      // folding — `execute`/`Execute` (or NFC/NFD twins) share one
      // pending-gates file on insensitive filesystems, so one
      // phase's human-gate approval waved the other through.
      const folded = foldIdSegment(phase.id);
      if (seenPhaseIds.has(folded)) {
        throw new Error(`duplicate phase id ${JSON.stringify(phase.id)} in workflow "${workflow?.name || 'unknown'}"`);
      }
      seenPhaseIds.add(folded);
      // M22 slice 17 (#287): atom ids become path segments too
      // (agent_invoke pending-tasks/<phase>.<atom>.json) — a
      // traversal atom id wrote task files outside pending-tasks/.
      for (const atomRef of phase.atoms || []) {
        if (!isValidIdSegment(atomRef.id)) {
          throw new Error(
            `invalid atom id ${JSON.stringify(atomRef.id)}: `
            + 'must be a single path segment (no separators, trailing dot/space, '
            + '":" or reserved device names)');
        }
      }
      if (phase.gate?.atom && !isValidIdSegment(phase.gate.atom)) {
        throw new Error(
          `invalid atom id ${JSON.stringify(phase.gate.atom)}: `
          + 'must be a single path segment (no separators, trailing dot/space, '
          + '":" or reserved device names)');
      }
    }
    this.input = input;
    this.exitOnFailure = exitOnFailure;
    this.stateFile = resolve(this.projectRoot, '.as-xflow', 'workflow-state.json');
    this.changeStatusFile = this.changeId
      ? resolve(this.projectRoot, 'specs', 'changes', this.changeId, 'status.json')
      : null;
    this.abortSignal = abortSignal;
    this.concurrencyPolicy = createConcurrencyPolicy({ workflow, maxParallelAgentsOverride });
    this.maxParallelAgents = this.concurrencyPolicy.maxAgents;
    this.runtime = {
      missionId: null,
      workflowRunId: `wf_${randomUUID()}`,
      phaseRunId: null,
      phaseRunSessionId: null,
      lastAtomResult: null,
      atomResults: {},
      phaseCosts: [],
      currentPhaseTokens: null,
      workflowStartedAtMs: null,
      costReport: null,
      remoteCeremony: null,
    };
  }

  // ─── Main execution loop ─────────────────────────────────────────────────

  // M4 lite fast track: `input.lite === true` engages it. Slice 1 set this
  // only from the explicit `--lite` flag; slice 3 (evalid #101) lets the
  // CLI resolve it first -- `decideLiteTrack` in lite-track-auto.js runs
  // the classifier when no explicit flag is given and sets `input.lite`
  // when the verdict is lite, so the executor itself never decides. The
  // decision itself arrives as `input.lite_track_decision` and is recorded
  // in the workflow_started / workflow_completed events.
  isLiteFastTrack() {
    return this.input?.lite === true;
  }

  // M21 slice 1 (#246): probe gh + git remote once per run; the verdict
  // drives conditional ceremony-atom skips for every phase.
  remoteCeremonyState() {
    if (!this.runtime.remoteCeremony) {
      this.runtime.remoteCeremony = detectRemoteCeremony({
        projectRoot: this.projectRoot,
        input: this.input,
        status: this.readChangeStatus(),
      });
    }
    return this.runtime.remoteCeremony;
  }

  readChangeStatus() {
    if (!this.changeStatusFile || !existsSync(this.changeStatusFile)) return null;
    // M22 slice 18 (#289): a symlinked status.json (or change dir)
    // fed forged mirror counters from outside the project.
    if (isSymlinkPath(this.changeStatusFile) || isSymlinkPath(dirname(this.changeStatusFile))) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.changeStatusFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  phaseTurnBudget(phase) {
    const budget = phase?.turn_budget;
    return Number.isInteger(budget) && budget > 0 ? budget : null;
  }

  /**
   * Local-only status bookkeeping for skipped ceremony atoms (M21 #246).
   * Mirrors what the Python local-degradation paths recorded (#240) so E6
   * gates and later phases see branch/checkout/marker/archive fields
   * without invoking A1/A2/A4/A5/A6 at all. Best-effort: bookkeeping
   * must never fail the run; the gate remains the arbiter.
   */
  applyLocalCeremonyBookkeeping(phase, skippedAtomIds, reasons) {
    if (!this.changeId || !this.changeStatusFile) return;
    try {
      const status = this.readChangeStatus() || {};
      const marker = status.remote_ceremony && typeof status.remote_ceremony === 'object'
        ? { ...status.remote_ceremony }
        : {};
      const mergedReasons = [...(marker.reasons || [])];
      for (const reason of reasons || []) {
        if (!mergedReasons.includes(reason)) mergedReasons.push(reason);
      }
      const mergedSkipped = [...(marker.skipped || [])];
      for (const atomId of skippedAtomIds || []) {
        if (!mergedSkipped.includes(atomId)) mergedSkipped.push(atomId);
      }
      status.remote_ceremony = {
        ...marker,
        mode: 'local_only',
        degraded: true,
        reasons: mergedReasons,
        skipped: mergedSkipped,
        recorded_at: new Date().toISOString(),
      };
      if (!status.branch_name) {
        const branch = spawnSync('git', ['branch', '--show-current'], {
          cwd: this.projectRoot, encoding: 'utf8',
        });
        status.branch_name = String(branch.stdout || '').trim() || `local-${this.changeId}`;
      }
      if (!status.checkout_path) status.checkout_path = this.projectRoot;
      const title = status.issue_title || status.title || this.input?.title || this.changeId;
      if (!status.issue_title) status.issue_title = title;
      if (status.target_repo === 'owner/internal-tracker') status.target_repo = null;
      if (status.issue_repo === 'owner/internal-tracker') status.issue_repo = null;

      // issue.md is a gate artifact in every ceremony phase; scaffold a
      // minimal local record if the driver never wrote one.
      const changeRoot = dirname(this.changeStatusFile);
      mkdirSync(changeRoot, { recursive: true });
      const issuePath = resolve(changeRoot, 'issue.md');
      if (!existsSync(issuePath)) {
        writeFileSync(
          issuePath,
          `# ${title}\n\nLocal-only change \`${this.changeId}\` (remote ceremony skipped: ${mergedReasons.join(', ') || 'local_only'}).\n`,
          'utf8',
        );
      }

      if (phase.id === 'openissue') {
        status.status = 'active';
        status.archival_status = status.archival_status || 'not_ready';
        status.next_action = 'Continue locally; remote issue/branch ceremony was skipped (see remote_ceremony in status.json).';
      } else if (phase.id === 'set-in-progress') {
        status.status = 'active';
        status.current_stage = 'tdd';
        status.verification_status = status.verification_status === 'passed'
          ? status.verification_status
          : 'running';
        status.execution_started = true;
        status.next_action = 'Implement locally, then verify and archive.';
      } else if (phase.id === 'archive') {
        status.current_stage = 'archive';
        if (status.status !== 'blocked') status.status = 'done';
        status.archival_status = 'archived';
        status.git_publish = {
          commit: 'skipped_local_only',
          push: 'skipped_local_only',
          remote_url: null,
        };
        status.next_action = 'Archive complete (local-only; remote publish/PR skipped).';
      }
      // Atomic like saveState (M22 slice 5, #263): a crash during
      // this direct write truncated status.json, and the next
      // saveState silently overwrote the corrupt mirror.
      this.writeJsonAtomic(this.changeStatusFile, status);
    } catch {
      // Gate checks surface any real bookkeeping gap.
    }
  }

  // ─── Phase cost accounting ─────────────────────────────────────────────

  recordPhaseCost(phase, status, startedAtMs) {
    const entry = {
      phase_id: phase?.id || 'unknown',
      status,
      duration_ms: Math.max(0, Date.now() - startedAtMs),
      // M22 slice 4 (#261): turns-only reports (total 0) still
      // belong in the ledger — gating on total dropped their turns.
      // M22 slice 12 (#277): any reported field belongs in the
      // ledger — total/turns gating dropped input-only reports.
      tokens: this.runtime.currentPhaseTokens
        && Object.values(this.runtime.currentPhaseTokens).some((value) => value > 0)
        ? { ...this.runtime.currentPhaseTokens }
        : null,
    };
    this.runtime.phaseCosts.push(entry);
    this.runtime.currentPhaseTokens = emptyTokenUsage();
    return entry;
  }

  buildCostReport() {
    const wallClockMs = this.runtime.workflowStartedAtMs
      ? Date.now() - this.runtime.workflowStartedAtMs
      : null;
    this.runtime.costReport = buildPhaseCostReport({
      phases: this.runtime.phaseCosts,
      wallClockMs,
      workflowRunId: this.runtime.workflowRunId,
      changeId: this.changeId || null,
    });
    this.persistCostReport(this.runtime.costReport);
    return this.runtime.costReport;
  }

  // The cost report is run evidence (issue #5 P1-1): besides riding on the
  // terminal execution-log event, persist it as a standalone artifact so a
  // reader never has to mine the ndjson log for the per-phase breakdown.
  // M18 slice 2 (#224): also append one ledger row per phase to
  // phase-cost-ledger.jsonl in the same directory — the per-run artifact
  // is overwritten by the next run in the same project, while the ledger
  // accumulates every run's phases keyed by workflow_run_id, which is
  // what per-phase acceptance accounting (and the bench harness) joins on.
  // Best-effort by design — accounting must never fail the run itself.
  persistCostReport(report) {
    try {
      // M22 slice 18 (#289): pre-planted phase-cost symlinks
      // overwrote/appended files outside the project.
      assertStatePathNotSymlink(this.projectRoot, ['phase-cost.json']);
      assertStatePathNotSymlink(this.projectRoot, ['phase-cost-ledger.jsonl']);
      const dir = resolve(this.projectRoot, '.as-xflow');
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, 'phase-cost.json'), JSON.stringify(report, null, 2));
      const rows = phaseCostLedgerRows(report);
      if (rows.length > 0) {
        appendFileSync(
          resolve(dir, 'phase-cost-ledger.jsonl'),
          rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
          'utf8',
        );
      }
    } catch {
      // The execution-log event still carries the report.
    }
  }

  // M22 slice 3 (#259): one active run per project. The server
  // guards its own run keys, but two CLI processes (or two server
  // runs of different workflows in one project) could enter the
  // same phase concurrently: both counted from the same prior
  // attempts, the atom ran twice under a cap of 1, and the counter
  // lost an update. The lock is a pid+run_id file created O_EXCL;
  // a lock whose owner pid is dead (killed driver) is taken over,
  // a live owner fails loud with its identity. Released on every
  // run() exit path, including human-gate pauses.
  acquireRunLock() {
    assertStateDirNotSymlink(this.projectRoot);
    const lockFile = resolve(this.projectRoot, '.as-xflow', 'workflow.lock');
    mkdirSync(dirname(lockFile), { recursive: true });
    const owner = {
      pid: process.pid,
      run_id: this.runtime.workflowRunId,
      change_id: this.changeId || null,
      started_at: new Date().toISOString(),
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        writeFileSync(lockFile, JSON.stringify(owner, null, 2), { flag: 'wx' });
        this.runLockFile = lockFile;
        return;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      let existing = null;
      try { existing = JSON.parse(readFileSync(lockFile, 'utf8')); } catch { existing = null; }
      const ownerPid = Number(existing?.pid);
      let ownerAlive = false;
      if (Number.isInteger(ownerPid) && ownerPid > 0) {
        try { process.kill(ownerPid, 0); ownerAlive = true; }
        catch (error) { ownerAlive = error?.code === 'EPERM'; }
      }
      if (ownerAlive) {
        this.fail(null, 'workflow_run_locked',
          `another run is active in this project (pid ${ownerPid}, run ${existing?.run_id || 'unknown'}, `
          + `started ${existing?.started_at || 'unknown'}); wait for it or, if that pid is not a workflow run, delete ${lockFile}`);
      }
      // Stale lock (owner dead or unreadable): take over. Re-read
      // first and only unlink the exact lock we judged stale — if
      // another process already took over, its fresh lock must not
      // be deleted from under it (M22 slice 4, #261; a residual
      // TOCTOU window between re-read and unlink remains).
      let current = null;
      try { current = JSON.parse(readFileSync(lockFile, 'utf8')); } catch { current = null; }
      if (current && (current.pid !== existing?.pid || current.run_id !== existing?.run_id)) {
        continue;
      }
      try { unlinkSync(lockFile); } catch { /* raced removal; retry create */ }
    }
    this.fail(null, 'workflow_run_locked', `could not acquire ${lockFile}`);
  }

  releaseRunLock() {
    if (!this.runLockFile) return;
    try {
      const existing = JSON.parse(readFileSync(this.runLockFile, 'utf8'));
      if (existing?.run_id === this.runtime.workflowRunId) unlinkSync(this.runLockFile);
    } catch { /* already gone or replaced; nothing to release */ }
    this.runLockFile = null;
  }

  async run() {
    this.acquireRunLock();
    try {
      return await this.runInner();
    } finally {
      this.releaseRunLock();
    }
  }

  async runInner() {
    this.runtime.workflowStartedAtMs = Date.now();
    this.runtime.currentPhaseTokens = emptyTokenUsage();
    const state = this.loadState();
    let startIdx = 0;
    const rerunRequest = state.rerun && typeof state.rerun === 'object' ? state.rerun : null;
    // M22 slice 13 (#279): rerun preparation clears the integrity
    // stamp, so a workflow edit after prep had no guard — a rerun
    // atom removed from its phase filtered to zero atoms and the
    // phase completed without running anything, and an unknown
    // rerun phase silently re-ran from phase 1. A stale rerun
    // request fails loud; re-prepare it against the current
    // workflow.
    if (state.rerun !== undefined && state.rerun !== null) {
      const rerunPhase = rerunRequest?.phase_id
        ? this.phases.find((phase) => phase.id === rerunRequest.phase_id)
        : null;
      if (!rerunPhase) {
        this.fail(null, 'rerun_phase_not_found',
          `rerun request names phase ${JSON.stringify(rerunRequest?.phase_id ?? null)}, `
          + 'which is not in this workflow; re-prepare the rerun');
      }
      if (rerunRequest.atom_id
        && !(rerunPhase.atoms || []).some((atomRef) => atomRef.id === rerunRequest.atom_id)) {
        this.fail(rerunPhase, 'rerun_atom_not_found',
          `rerun request names atom ${JSON.stringify(rerunRequest.atom_id)}, `
          + `which is not in phase "${rerunPhase.id}"; re-prepare the rerun`);
      }
    }
    this.ensureNotAborted();

    await this.logExecutionEvent('workflow_started', {
      workflow_run_id: this.runtime.workflowRunId,
      workflow: this.workflow.name,
      track: this.workflow.track,
      lite_fast_track: this.isLiteFastTrack(),
      // M4 slice 3: how the track was chosen (auto / explicit-lite /
      // explicit-full / auto-fallback-full); null when the run was started
      // without the CLI decision step (e.g. direct executor use).
      lite_track_decision: this.input?.lite_track_decision ?? null,
      workflow_integrity: this.workflowManifest,
      max_parallel_agents: this.maxParallelAgents,
      parallel_policy: this.concurrencyPolicy.mode,
      parallel_source: this.concurrencyPolicy.source,
      change_id: this.changeId || null,
      mission_id: this.runtime.missionId || null,
      resume_from_phase: state.last_completed_phase || null,
      rerun_phase: rerunRequest?.phase_id || null,
      rerun_atom: rerunRequest?.atom_id || null,
      // M21 slice 1 (#246): gh/remote probe verdict for ceremony skips.
      remote_ceremony: this.remoteCeremonyState(),
    });

    // M22 slice 4 (#261): warn on override names that match no
    // phase instead of silently doing nothing.
    const unknownOverridePhases = budgetOverrideUnknownPhases(
      this.input, this.phases.map((phase) => phase.id));
    if (unknownOverridePhases.length > 0) {
      console.warn(
        `  ⚠ --budget-override names no phase in this workflow: `
        + `${unknownOverridePhases.map((name) => JSON.stringify(name)).join(', ')} `
        + `(phases: ${this.phases.map((phase) => phase.id).join(', ')})`);
      await this.logExecutionEvent('budget_override_unknown', {
        workflow_run_id: this.runtime.workflowRunId,
        workflow: this.workflow.name,
        track: this.workflow.track,
        unknown_phases: unknownOverridePhases,
        change_id: this.changeId || null,
        mission_id: this.runtime.missionId || null,
        workflow_integrity_digest: this.workflowManifest.digest,
      });
    }

    if (rerunRequest?.phase_id) {
      const idx = this.phases.findIndex((phase) => phase.id === rerunRequest.phase_id);
      if (idx >= 0) {
        startIdx = idx;
        console.log(`\nRerunning from phase ${startIdx + 1}/${this.phases.length} ("${rerunRequest.phase_id}")`);
      }
    } else if (state.last_completed_phase) {
      // Resume from last completed phase
      const idx = this.phases.findIndex(p => p.id === state.last_completed_phase);
      if (idx >= 0) {
        startIdx = idx + 1;
        console.log(`\nResuming from phase ${startIdx + 1}/${this.phases.length} (after "${state.last_completed_phase}")`);
      }
    }

    for (let i = startIdx; i < this.phases.length; i++) {
      this.ensureNotAborted();
      const phase = this.phases[i];
      const phaseStartedAtMs = Date.now();
      console.log(`\n${'═'.repeat(60)}`);
      console.log(`Phase ${i + 1}/${this.phases.length}: ${phase.label || phase.id}`);
      console.log('═'.repeat(60));
      await this.logExecutionEvent('phase_started', {
        workflow_run_id: this.runtime.workflowRunId,
        workflow: this.workflow.name,
        track: this.workflow.track,
        phase_id: phase.id,
        phase_label: phase.label || null,
        phase_index: i,
        change_id: this.changeId || null,
        mission_id: this.runtime.missionId || null,
        workflow_integrity_digest: this.workflowManifest.digest,
      });

      // M22 slice 24 (#301): skip markers must not remove the
      // verification spine. lite_skip / skip_when_local_only on an
      // I6/J1/J6 atom (or a lite_skip phase containing one) made
      // lite and local-only runs complete with the spine never
      // executed; the deterministic-gate lite_skipped verdict
      // passed a spine gate the same way. The loader rejects
      // these shapes; this is the direct-construction backstop,
      // checked before condition/lite handling so the definition
      // error surfaces instead of being skipped past.
      const spineViolations = spineSkipViolations(phase);
      if (spineViolations.length > 0) {
        this.recordPhaseCost(phase, 'failed', phaseStartedAtMs);
        this.fail(phase, 'spine_skip_forbidden',
          `phase "${phase.id}": ${spineViolations.join('; ')} — fix the workflow definition`);
        return;
      }

      // M22 slice 23 (#299): a malformed condition must fail loud, not
      // silently decide the phase. A typo'd input_field read
      // input[undefined] !== equals and skipped a required phase
      // while the workflow completed; an empty condition {}
      // compared undefined === undefined and always ran. The
      // loader schema rejects these shapes too; this is the
      // direct-construction backstop (same class as slice 14's
      // unknown precondition predicate).
      if (phase.condition !== undefined && phase.condition !== null) {
        const condition = phase.condition;
        const unknownKeys = (condition && typeof condition === 'object' && !Array.isArray(condition))
          ? Object.keys(condition).filter((key) => key !== 'input_field' && key !== 'equals')
          : [];
        if (!condition || typeof condition !== 'object' || Array.isArray(condition)
          || typeof condition.input_field !== 'string' || condition.input_field.length === 0
          || !Object.hasOwn(condition, 'equals') || unknownKeys.length > 0) {
          this.recordPhaseCost(phase, 'failed', phaseStartedAtMs);
          this.fail(phase, 'invalid_condition',
            `phase "${phase.id}" condition must be { input_field: <non-empty string>, equals: <value> } `
            + `with no other keys; got ${safeJson(condition)} — fix the workflow definition`);
          return;
        }
      }

      // Condition check (skip if not applicable)
      if (phase.condition) {
        const inputVal = this.input[phase.condition.input_field];
        if (inputVal !== phase.condition.equals) {
          // M22 slice 14 (#281): an explicitly prepared rerun of
          // this phase must not be silently skipped past — the
          // rerun request would never be satisfied or cleared.
          if (rerunRequest?.phase_id === phase.id) {
            this.fail(phase, 'rerun_phase_skipped',
              `rerun of phase "${phase.id}" cannot run: condition `
              + `${phase.condition.input_field} !== ${JSON.stringify(phase.condition.equals)}; `
              + 'fix the input or re-prepare the rerun');
          }
          console.log(`  ↷ Skipping (condition: ${phase.condition.input_field} !== ${phase.condition.equals})`);
          await this.logExecutionEvent('phase_skipped', {
            workflow_run_id: this.runtime.workflowRunId,
            workflow: this.workflow.name,
            track: this.workflow.track,
            phase_id: phase.id,
            phase_label: phase.label || null,
            phase_index: i,
            reason: 'condition_mismatch',
            change_id: this.changeId || null,
            mission_id: this.runtime.missionId || null,
            workflow_integrity_digest: this.workflowManifest.digest,
          });
          this.recordPhaseCost(phase, 'skipped', phaseStartedAtMs);
          this.saveState({ ...state, last_completed_phase: phase.id });
          continue;
        }
      }

      // M4 lite fast track: skip whole phases marked lite_skip (the spec
      // ritual). Logged like a condition skip so proof still sees the phase
      // as accounted for; the reason distinguishes the two.
      if (phase.lite_skip && this.isLiteFastTrack()) {
        if (rerunRequest?.phase_id === phase.id) {
          this.fail(phase, 'rerun_phase_skipped',
            `rerun of phase "${phase.id}" cannot run on the lite fast track; `
            + 'run full track or re-prepare the rerun');
        }
        console.log(`  ↷ Skipping (lite fast track: phase "${phase.id}" is spec ritual)`);
        await this.logExecutionEvent('phase_skipped', {
          workflow_run_id: this.runtime.workflowRunId,
          workflow: this.workflow.name,
          track: this.workflow.track,
          phase_id: phase.id,
          phase_label: phase.label || null,
          phase_index: i,
          reason: 'lite_track',
          change_id: this.changeId || null,
          mission_id: this.runtime.missionId || null,
          workflow_integrity_digest: this.workflowManifest.digest,
        });
        this.recordPhaseCost(phase, 'skipped', phaseStartedAtMs);
        this.saveState({ ...state, last_completed_phase: phase.id });
        continue;
      }

      // Preconditions (M22 slice 3, #259): checked before the budget
      // counter — a phase whose precondition fails was never entered,
      // so it must not burn an entry (same rule as condition/lite
      // skips above); otherwise repeated resumes exhaust the cap and
      // the budget stop masks the precondition root cause.
      if (phase.preconditions?.length > 0) {
        const precondOk = this.checkPreconditions(phase.preconditions);
        if (!precondOk) {
          this.recordPhaseCost(phase, 'failed', phaseStartedAtMs);
          this.fail(phase, 'precondition_failed');
          return;
        }
      }

      // M21 slice 1 (#246): phase turn budget. One attempt per workflow
      // invocation entering the phase (resumes included), persisted in
      // workflow state so a stop-loop across driver turns is visible to
      // the executor, not just to the driver. The budget line is printed
      // for the driver; exceeding it logs budget_exceeded and switches
      // this phase to auto-advance (ceremony atoms skipped, gate stops
      // become advance-with-warning) below.
      const turnBudget = this.phaseTurnBudget(phase);
      const budgetAction = phaseBudgetAction(phase);
      let phaseAttempt = null;
      let budgetExceeded = false;
      if (turnBudget) {
        // M22 slice 2 (#257): sanitize the persisted counter map — a
        // legacy/hand-edited state file (string/float/negative values,
        // non-object map) must not misfire the cap ("2" + 1 = "21"
        // fail-louded execute on its first real entry).
        const rawAttempts = state.phase_attempts;
        state.phase_attempts = (rawAttempts && typeof rawAttempts === 'object' && !Array.isArray(rawAttempts))
          ? { ...rawAttempts }
          : {};
        const rawPrior = state.phase_attempts[phase.id];
        // M22 slice 4 (#261): a positive float counter floors
        // instead of resetting to 0 (hand-edited 2.5 must not evade
        // a cap of 2); strings/negatives still sanitize to 0.
        const priorAttempts = sanitizePhaseAttempt(rawPrior);
        // M22 slice 1 (#255): explicit --budget-override resets the
        // entry counter for this phase; logged, never silent.
        // M22 slice 2 (#257): only when the next entry would exceed
        // the cap (prior >= cap). Resetting an under-cap phase would
        // let a bare --budget-override aimed at execute silently
        // re-arm tdd-green/verify counters entered later in the run.
        if (priorAttempts >= turnBudget && budgetOverrideApplies(this.input, phase.id)) {
          phaseAttempt = 1;
          setPhaseAttempt(state.phase_attempts, phase.id, phaseAttempt);
          this.saveState(state);
          console.log(
            `  Turn budget: phase "${phase.id}" entry counter reset by `
            + `--budget-override (was ${priorAttempts}, cap ≤${turnBudget} entries)`,
          );
          await this.logExecutionEvent('budget_override', {
            workflow_run_id: this.runtime.workflowRunId,
            workflow: this.workflow.name,
            track: this.workflow.track,
            phase_id: phase.id,
            phase_label: phase.label || null,
            phase_index: i,
            turn_budget: turnBudget,
            prior_attempts: priorAttempts,
            change_id: this.changeId || null,
            mission_id: this.runtime.missionId || null,
            workflow_integrity_digest: this.workflowManifest.digest,
          });
        } else {
          phaseAttempt = priorAttempts + 1;
          budgetExceeded = phaseAttempt > turnBudget;
          // M22 slice 2 (#257): a fail-loud stop does not burn an
          // entry — persist the counter unchanged at the cap instead
          // of incrementing on every resume against the stop
          // (attempts cap+1, cap+2, ... in the ledger). The reported
          // phase_attempt is still prior + 1, and --budget-override
          // (prior >= cap) still resets.
          setPhaseAttempt(state.phase_attempts, phase.id,
            (budgetExceeded && budgetAction === 'fail_loud') ? priorAttempts : phaseAttempt);
          this.saveState(state);
          console.log(
            `  Turn budget: phase "${phase.id}" ≤${turnBudget} phase entries `
            + `(attempt ${phaseAttempt}/${turnBudget})`
            + (budgetExceeded
              ? (budgetAction === 'fail_loud'
                ? ' — budget_exceeded: fail-loud stop, fix the root cause then resume with --budget-override'
                : ' — budget_exceeded: auto-advancing, do not retry the same gate')
              : ''),
          );
          if (budgetExceeded) {
            await this.logExecutionEvent('budget_exceeded', {
              workflow_run_id: this.runtime.workflowRunId,
              workflow: this.workflow.name,
              track: this.workflow.track,
              phase_id: phase.id,
              phase_label: phase.label || null,
              phase_index: i,
              turn_budget: turnBudget,
              phase_attempt: phaseAttempt,
              action: budgetAction,
              source: 'phase_entries',
              change_id: this.changeId || null,
              mission_id: this.runtime.missionId || null,
              workflow_integrity_digest: this.workflowManifest.digest,
            });
            // M22 slice 1 (#255): fail_loud phases (execute /
            // tdd-green / verify) stop here, before any atom runs —
            // no silent advance past a human gate or the spine, and
            // no unbounded stop/resume loop either.
            if (budgetAction === 'fail_loud') {
              this.recordPhaseCost(phase, 'failed', phaseStartedAtMs);
              this.fail(
                phase,
                'phase_budget_exceeded',
                `phase "${phase.id}" entered ${phaseAttempt} times, cap is ${turnBudget}; `
                + 'fix the root cause, then resume with --budget-override to reset the counter',
              );
              return;
            }
          }
        }
      }

      if (phase.id === 'plan') {
        this.ensurePlanArtifact();
      }

      // Run atoms (M4 lite: atoms marked lite_skip are filtered out first
      // and logged individually, so mixed phases keep their spine).
      const atomsToRun = rerunRequest?.phase_id === phase.id && rerunRequest?.atom_id
        ? (phase.atoms || []).filter((atomRef) => atomRef.id === rerunRequest.atom_id)
        : (phase.atoms || []);
      const runnableAtoms = [];
      // M21 slice 1 (#246): ceremony atoms skip when the remote ceremony
      // cannot run here (no gh / no remote) or the phase turn budget is
      // exceeded. Local bookkeeping is synthesized once, before any
      // remaining atom (doctor/status write) reads status.json.
      const ceremony = this.remoteCeremonyState();
      const ceremonySkippedIds = atomsToRun
        .filter((atomRef) => atomRef.skip_when_local_only
          && !(atomRef.lite_skip && this.isLiteFastTrack())
          && (ceremony.local_only || budgetExceeded))
        .map((atomRef) => atomRef.id);
      let ceremonyBookkeepingApplied = false;
      for (const atomRef of atomsToRun) {
        // M22 slice 14 (#281): slice 13 made a stale rerun fail
        // loud; a rerun whose target atom is skip-filtered
        // (lite/ceremony) still completed the phase with zero
        // atoms and cleared the rerun as if it had run.
        if (rerunRequest?.phase_id === phase.id && rerunRequest?.atom_id === atomRef.id
          && ((atomRef.lite_skip && this.isLiteFastTrack())
            || ceremonySkippedIds.includes(atomRef.id))) {
          this.fail(phase, 'rerun_atom_skipped',
            `rerun atom "${atomRef.id}" in phase "${phase.id}" would be skipped `
            + '(lite fast track or local-only ceremony); restore the remote '
            + 'ceremony / full track, or re-prepare the rerun');
        }
        if (atomRef.lite_skip && this.isLiteFastTrack()) {
          console.log(`  ↷ Skipping atom (lite fast track): ${atomRef.id}`);
          await this.logExecutionEvent('atom_skipped', {
            workflow_run_id: this.runtime.workflowRunId,
            workflow: this.workflow.name,
            track: this.workflow.track,
            phase_id: phase.id,
            phase_label: phase.label || null,
            atom_id: atomRef.id,
            reason: 'lite_track',
            change_id: this.changeId || null,
            mission_id: this.runtime.missionId || null,
            workflow_integrity_digest: this.workflowManifest.digest,
          });
          continue;
        }
        if (ceremonySkippedIds.includes(atomRef.id)) {
          const reason = ceremony.local_only ? 'remote_unavailable' : 'budget_exceeded';
          console.log(`  ↷ Skipping atom (${reason}): ${atomRef.id}`);
          if (!ceremonyBookkeepingApplied) {
            this.applyLocalCeremonyBookkeeping(
              phase,
              ceremonySkippedIds,
              ceremony.local_only ? ceremony.reasons : ['budget_exceeded'],
            );
            ceremonyBookkeepingApplied = true;
          }
          await this.logExecutionEvent('atom_skipped', {
            workflow_run_id: this.runtime.workflowRunId,
            workflow: this.workflow.name,
            track: this.workflow.track,
            phase_id: phase.id,
            phase_label: phase.label || null,
            atom_id: atomRef.id,
            reason,
            reasons: ceremony.local_only ? ceremony.reasons : ['budget_exceeded'],
            turn_budget: turnBudget,
            phase_attempt: phaseAttempt,
            change_id: this.changeId || null,
            mission_id: this.runtime.missionId || null,
            workflow_integrity_digest: this.workflowManifest.digest,
          });
          continue;
        }
        runnableAtoms.push(atomRef);
      }
      let turnsCheckedAt = 0;
      if (runnableAtoms.length > 0) {
        for (const batch of this.buildAtomBatches(runnableAtoms)) {
          this.ensureNotAborted();
          const results = batch.parallel
            ? await this.runParallelBatch(batch.atoms, phase)
            : [await this.runAtom(batch.atoms[0], phase)];

          for (let index = 0; index < batch.atoms.length; index += 1) {
            const atomRef = batch.atoms[index];
            const result = results[index];
            if (!result.ok) {
              console.error(`  ✗ Atom ${atomRef.id} failed`);
              // M22 slice 12 (#277): on_fail 'retry' is schema-valid
              // but has no retry mechanism — it (and an absent
              // on_fail) silently advanced past the failed atom.
              // Only advance-with-warning advances; everything else
              // stops, and resume is the retry.
              if (phase.gate?.on_fail !== 'advance-with-warning') {
                // M21 #246: budget-exceeded auto-advance never bypasses
                // the verification spine (I6/J1/J6) or a human gate.
                if (budgetExceeded && !isSpineAtom(atomRef.id) && phase.gate?.type !== 'human') {
                  console.warn(`  ⚠ budget_exceeded: advancing past failed atom ${atomRef.id} in phase "${phase.id}"`);
                } else {
                  // M22 slice 11 (#275): a failing atom that
                  // reported turns over cap returned here before
                  // enforceReportedTurns ever ran — the over-cap
                  // report left no budget_exceeded record.
                  await this.enforceReportedTurns({
                    phase, phaseIndex: i, turnBudget, budgetAction, phaseAttempt,
                    phaseStartedAtMs, logOnly: true,
                  });
                  this.recordPhaseCost(phase, 'failed', phaseStartedAtMs);
                  this.fail(phase, 'atom_failed', atomRef.id);
                  return;
                }
              }
            } else {
              console.log(`  ✓ Atom ${atomRef.id}`);
            }
          }
          // M22 slice 17 (#287): the reported-turns check ran only
          // after every atom in the phase — an atom reporting 99
          // turns against a cap of 10 still let the next atom burn
          // before the fail_loud stop. Check between batches.
          turnsCheckedAt = await this.enforceReportedTurns({
            phase, phaseIndex: i, turnBudget, budgetAction, phaseAttempt,
            phaseStartedAtMs, alreadyChecked: turnsCheckedAt,
          });
        }
      }

      // M22 slice 1 (#255): phase-cost enforcement (see
      // enforceReportedTurns). Checked after atoms and again after
      // the gate — a deterministic gate atom reporting turns used
      // to escape the check entirely (M22 slice 4, #261).
      turnsCheckedAt = await this.enforceReportedTurns({
        phase, phaseIndex: i, turnBudget, budgetAction, phaseAttempt,
        phaseStartedAtMs, alreadyChecked: turnsCheckedAt,
      });

      // Gate check
      const gateResult = await this.runGate(phase);
      await this.logExecutionEvent('gate_check', {
        workflow_run_id: this.runtime.workflowRunId,
        workflow: this.workflow.name,
        track: this.workflow.track,
        phase_id: phase.id,
        phase_label: phase.label || null,
        ok: gateResult.ok !== false,
        status: gateResult.status || null,
        verdict: gateResult.verdict || null,
        gate_type: phase.gate?.type || 'skip',
        turn_budget: turnBudget,
        phase_attempt: phaseAttempt,
        budget_exceeded: budgetExceeded,
        change_id: this.changeId || null,
        mission_id: this.runtime.missionId || null,
        workflow_integrity_digest: this.workflowManifest.digest,
      });
      if (!gateResult.ok) {
        const onFail = phase.gate?.on_fail || 'stop';
        // M22 slice 12 (#277): 'retry' (and any unrecognized value)
        // is stop-like — it used to fall through both branches and
        // advance past a failed gate, human gates included.
        const stopLike = onFail !== 'advance-with-warning';
        if (stopLike && budgetExceeded && phase.gate?.type !== 'human'
          && !isSpineAtom(phase.gate?.atom)) {
          // M21 #246: turn budget exceeded — auto-advance with the
          // M22 slice 24 (#301): except past a failed spine gate
          // atom — the atom path already refused to auto-advance
          // spine failures, the gate path advanced past them.
          // budget_exceeded event already logged, instead of another
          // stop/resume loop on the same gate. Human gates excluded.
          console.warn(`  ⚠ budget_exceeded: gate soft-failed, auto-advancing phase "${phase.id}": ${safeJson(gateResult)}`);
        } else if (stopLike) {
          // M22 slice 11 (#275): same hole on the gate path — a
          // failing gate atom's over-cap turns never reached the
          // second enforceReportedTurns below.
          await this.enforceReportedTurns({
            phase, phaseIndex: i, turnBudget, budgetAction, phaseAttempt,
            phaseStartedAtMs, alreadyChecked: turnsCheckedAt, logOnly: true,
          });
          this.recordPhaseCost(phase, 'failed', phaseStartedAtMs);
          this.fail(phase, 'gate_failed', safeJson(gateResult));
          return;
        } else if (onFail === 'advance-with-warning') {
          console.warn(`  ⚠ Gate soft-failed, advancing with warning: ${safeJson(gateResult)}`);
        }
      } else {
        console.log(`  ✓ Gate: ${phase.gate?.type || 'skip'}`);
      }

      turnsCheckedAt = await this.enforceReportedTurns({
        phase, phaseIndex: i, turnBudget, budgetAction, phaseAttempt,
        phaseStartedAtMs, alreadyChecked: turnsCheckedAt,
      });

      // M22 slice 22 (#297): cancel landing during the gate / turns
      // check must not mark the phase completed.
      this.ensureNotAborted();

      // Advance
      state.last_completed_phase = phase.id;
      state.completed_phases = [...(state.completed_phases || []), phase.id];
      if (rerunRequest?.phase_id === phase.id) {
        delete state.rerun;
      }
      state.updated_at = new Date().toISOString();
      this.saveState(state);
      const phaseCost = this.recordPhaseCost(phase, 'completed', phaseStartedAtMs);
      await this.logExecutionEvent('phase_completed', {
        workflow_run_id: this.runtime.workflowRunId,
        workflow: this.workflow.name,
        track: this.workflow.track,
        phase_id: phase.id,
        phase_label: phase.label || null,
        phase_index: i,
        change_id: this.changeId || null,
        mission_id: this.runtime.missionId || null,
        workflow_integrity_digest: this.workflowManifest.digest,
        duration_ms: phaseCost.duration_ms,
        turn_budget: turnBudget,
        phase_attempt: phaseAttempt,
        budget_exceeded: budgetExceeded,
        cost: phaseCost,
      });
    }

    this.ensureNotAborted();

    console.log(`\n${'═'.repeat(60)}`);
    console.log(`✓ Workflow "${this.workflow.name}" completed`);
    console.log('═'.repeat(60));
    await this.logExecutionEvent('workflow_completed', {
      workflow_run_id: this.runtime.workflowRunId,
      workflow: this.workflow.name,
      track: this.workflow.track,
      lite_fast_track: this.isLiteFastTrack(),
      lite_track_decision: this.input?.lite_track_decision ?? null,
      workflow_integrity: this.workflowManifest,
      change_id: this.changeId || null,
      mission_id: this.runtime.missionId || null,
      completed_phases: this.phases.map((phase) => phase.id),
      cost: this.buildCostReport(),
    });
  }

  // ─── Atom dispatch ────────────────────────────────────────────────────────

  ensurePlanArtifact() {
    const changeRoot = resolve(this.projectRoot, 'specs', 'changes', this.changeId);
    const planPath = resolve(changeRoot, 'plan.md');
    const currentPlan = existsSync(planPath) ? readFileSync(planPath, 'utf8') : '';

    if (this.isReusablePlan(currentPlan)) {
      return { reused: true, generated: false, path: planPath };
    }

    const proposalPath = resolve(changeRoot, 'proposal.md');
    const proposalText = existsSync(proposalPath) ? readFileSync(proposalPath, 'utf8') : '';
    const title = this.input.title || this.workflow.name || this.changeId;
    const objective = this.extractSection(proposalText, ['Objective', 'Target Outcome', 'Problem / Context', 'Problem']) || title;
    const chosenPath = this.extractSection(proposalText, ['Chosen Path', 'Scope', 'In Scope']) || 'Use the accepted proposal as the implementation baseline.';
    const inScope = this.extractSection(proposalText, ['In Scope', 'Scope']) || '- Follow the frozen proposal scope.';
    const outOfScope = this.extractSection(proposalText, ['Out of Scope']) || '- Everything outside the accepted proposal scope.';
    const verification = this.defaultVerificationCommands();
    const mainRisk = this.extractSection(proposalText, ['Main Risk', 'Risks', 'Risk']) || 'Plan drift or missing verification commands will block execution.';

    mkdirSync(changeRoot, { recursive: true });
    const content = [
      '# Plan',
      '',
      '## Target Outcome',
      '',
      objective.trim(),
      '',
      '## Chosen Path',
      '',
      chosenPath.trim(),
      '',
      '## In Scope',
      '',
      inScope.trim(),
      '',
      '## Out of Scope',
      '',
      outOfScope.trim(),
      '',
      '## Verification Commands',
      '',
      '```bash',
      verification,
      '```',
      '',
      '## Main Risk',
      '',
      mainRisk.trim(),
      '',
    ].join('\n');
    writeFileSync(planPath, content, 'utf8');
    return { reused: false, generated: true, path: planPath };
  }

  isReusablePlan(text) {
    const normalized = (text || '').trim();
    if (!normalized) return false;
    if (normalized.length < 120) return false;
    if (/## Task Slices\b/.test(normalized)) return false;
    if (/^\s*-\s*$/m.test(normalized)) return false;
    if (/## Verification Commands\s*\n\s*```bash\s*# Fill in the smallest proof commands\s*```/.test(normalized)) return false;
    return true;
  }

  extractSection(text, headings) {
    if (!text) return '';
    const lines = text.split(/\r?\n/);
    const headingSet = new Set(headings.map((heading) => heading.toLowerCase()));
    let capture = false;
    const collected = [];

    for (const line of lines) {
      const headingMatch = line.match(/^##\s+(.+)$/);
      if (headingMatch) {
        const current = headingMatch[1].trim().toLowerCase();
        if (capture) {
          break;
        }
        capture = headingSet.has(current);
        continue;
      }
      if (capture) {
        collected.push(line);
      }
    }

    return collected.join('\n').trim();
  }

  defaultVerificationCommands() {
    if (this.workflow.track === 'heavy') {
      return 'npm test';
    }
    return 'npm test';
  }

  async runAtom(atomRef, phase = null) {
    this.ensureNotAborted();
    const def = this.registry.atoms[atomRef.id];
    if (!def) {
      return { ok: false, error: `Unknown atom: ${atomRef.id}` };
    }

    // Resolve template variables in `with`
    const withArgs = this.buildAtomArgs(atomRef, phase);
    const startedAt = Date.now();
    const logBase = {
      workflow_run_id: this.runtime.workflowRunId,
      workflow: this.workflow.name,
      track: this.workflow.track,
      phase_id: phase?.id || null,
      phase_label: phase?.label || null,
      atom_id: atomRef.id,
      atom_type: def.type,
      parallel_group: atomRef.parallel_group || null,
      parallel_weight: atomRef.parallel_group ? this.concurrencyPolicy.weightFor(atomRef, this.registry) : null,
    };

    if (def.type === 'python') {
      const scriptPath = resolve(ROOT, def.script);
      if (!existsSync(scriptPath)) {
        return { ok: false, error: `Script not found: ${scriptPath}` };
      }
      const args = this.objectToCliArgs(withArgs);
      args.push('--project-root', this.projectRoot);
      if (this.changeId) args.push('--change-id', this.changeId);

      console.log(`     → python3 ${def.script} ${args.slice(0, 4).join(' ')}${args.length > 4 ? ' ...' : ''}`);
      // M22 slice 13 (#279): stderr is piped (and passed through
      // below) so a JSON report logged only to stderr still feeds
      // the turns/token merge.
      // M22 slice 20 (#293): bounded async spawn — spawnSync had no
      // timeout and inherited stdin, so a hung or stdin-reading
      // atom held the run lock forever with no cost row, and the
      // blocked event loop stalled parallel batches and aborts.
      // def.timeout_ms / def.max_output_bytes bound it (defaults
      // 30min / 64MiB per stream); kills reach the process group.
      const result = await runBoundedProcess('python3', [scriptPath, ...args], {
        timeoutMs: resolveAtomTimeoutMs(def),
        maxOutputBytes: resolveAtomMaxOutputBytes(def),
        killAfterMs: resolveAtomKillAfterMs(def),
        signal: this.abortSignal,
      });
      const stdout = result.stdout || '';
      const stderr = result.stderr || '';
      if (stderr) process.stderr.write(stderr);
      // M22 slice 5 (#263): atoms that print log lines before their
      // JSON report used to lose the report entirely (whole-stdout
      // JSON.parse failed), silently dropping reported turns from
      // the budget check. Fall back to the last stdout line that
      // parses as a JSON object.
      let parsed = {};
      const turnCandidates = [];
      // M22 slice 9 (#271): array-form reports ([{"ok":true,
      // "turns":99}]) flatten into candidates — rejecting arrays
      // lost the turns entirely while the exit code waved the atom
      // through. The first object element claims `parsed` (an
      // ok:false element fails the atom, fail-safe); turns merge
      // by max across every candidate below.
      const noteCandidate = (candidate, scalarVerdict = false) => {
        // M22 slice 15 (#283): a python atom printing a bare scalar
        // (json.dumps(False) / 0) on a zero exit completed the
        // phase — whole-stdout scalars are the verdict. Log-line
        // scalars never claim this (scalarVerdict only from the
        // whole-stdout parse, propagated through arrays).
        if (scalarVerdict && (typeof candidate === 'boolean'
          || typeof candidate === 'number' || candidate === null)) {
          return { ok: candidate === true
            || (typeof candidate === 'number' && candidate > 0) };
        }
        // M22 slice 10 (#273): double-encoded JSON stdout
        // ("{\"ok\":true,\"turns\":99}") parsed to a string and
        // dropped its turns while the exit code waved it through.
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if ((trimmed.startsWith('{') && trimmed.endsWith('}'))
            || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try { return noteCandidate(parseJsonLoose(trimmed)); } catch { return null; }
          }
          return null;
        }
        if (Array.isArray(candidate)) {
          let first = null;
          for (const entry of candidate) {
            const noted = noteCandidate(entry, scalarVerdict);
            if (noted && !first) first = noted;
          }
          if (candidate.some((entry) => entry && typeof entry === 'object'
            && (isFailedOk(entry.ok) || (entry.ok === undefined && verdictSynonymFailed(entry))))) {
            return { ok: false };
          }
          return first;
        }
        if (candidate && typeof candidate === 'object') {
          turnCandidates.push(candidate);
          return candidate;
        }
        return null;
      };
      const maxCandidateTurns = () => Math.max(0,
        ...turnCandidates.map((c) => extractTokenUsage(c)?.turns || 0));
      try {
        const whole = parseJsonLoose(stdout.trim());
        const noted = noteCandidate(whole, true);
        if (noted) parsed = (whole && typeof whole === 'object' && !Array.isArray(whole)) ? whole : noted;
      } catch {
        const lines = stdout.trim().split('\n');
        // M22 slice 8 (#269): collect every JSON-object line in the
        // tail, not just the last — a trailing JSON log line
        // ({"ok":true} heartbeat) after the report shadowed the
        // report's turns under last-object-wins. The last object
        // still wins for ok/fields; turns merge by max below, the
        // same fail-safe reading as slice 7's container max.
        const floor = Math.max(0, lines.length - 5000);
        for (let i = lines.length - 1; i >= floor; i -= 1) {
          try {
            const candidate = noteCandidate(parseJsonLoose(lines[i].trim()));
            if (candidate && Object.keys(parsed).length === 0) parsed = candidate;
          } catch { /* keep scanning upward */ }
        }
        // M22 slice 7 (#267): a pretty-printed (multi-line) JSON
        // report after log lines parsed neither whole nor per
        // line, silently dropping reported turns again. Scan
        // brace-delimited blocks in the tail, latest block first
        // (same last-report-wins rule as the per-line scan),
        // with a bounded attempt count. Slice 8: the window is the
        // same 5000-line tail — 600 trailing log lines used to push
        // the report past the old 500-line floor — and the scan also
        // runs when a trailing JSON line already claimed `parsed`
        // but no candidate reported turns yet.
        {
          // M22 slice 15 (#283): a pretty-printed report followed
          // by a single-line JSON heartbeat lost its turns — the
          // scan stopped at the first block from the tail (the
          // heartbeat) and the maxCandidateTurns gate skipped the
          // scan entirely when the heartbeat reported turns:3.
          // Collect the first parseable block per start line;
          // turns/tokens merge by max across all candidates.
          let attempts = 0;
          outer: for (let start = lines.length - 1; start >= floor; start -= 1) {
            if (!lines[start].trim().startsWith('{')) continue;
            for (let end = start; end < lines.length; end += 1) {
              if (!lines[end].trim().endsWith('}')) continue;
              attempts += 1;
              if (attempts > 2000) break outer;
              try {
                const candidate = noteCandidate(
                  parseJsonLoose(lines.slice(start, end + 1).join('\n')));
                if (candidate) {
                  if (Object.keys(parsed).length === 0) parsed = candidate;
                  break;
                }
              } catch { /* not a JSON block; keep scanning */ }
            }
          }
        }
      }
      // M22 slice 13 (#279): stderr JSON candidates merge turns/
      // tokens by max like stdout candidates, but never claim
      // `parsed` — a stderr log line must not decide ok, only
      // accounting. Whole-text, per-line and brace-block forms,
      // same shapes as the stdout scan.
      if (stderr.trim()) {
        let stderrParsed = false;
        try {
          noteCandidate(parseJsonLoose(stderr.trim()));
          stderrParsed = true;
        } catch { /* scan lines/blocks below */ }
        if (!stderrParsed) {
          const lines = stderr.trim().split('\n');
          const floor = Math.max(0, lines.length - 5000);
          for (let i = lines.length - 1; i >= floor; i -= 1) {
            try { noteCandidate(parseJsonLoose(lines[i].trim())); } catch { /* keep scanning */ }
          }
          // M22 slice 15 (#283): same collect-all scan as stdout —
          // a pretty stderr report before a heartbeat line was
          // shadowed the same way.
          let attempts = 0;
          outerStderr: for (let start = lines.length - 1; start >= floor; start -= 1) {
            if (!lines[start].trim().startsWith('{')) continue;
            for (let end = start; end < lines.length; end += 1) {
              if (!lines[end].trim().endsWith('}')) continue;
              attempts += 1;
              if (attempts > 2000) break outerStderr;
              try {
                if (noteCandidate(parseJsonLoose(lines.slice(start, end + 1).join('\n')))) break;
              } catch { /* not a JSON block; keep scanning */ }
            }
          }
        }
      }
      // Turns merge by max across candidates on every parse path
      // (whole-stdout array form included, slice 9 #271).
      const reportedTurns = maxCandidateTurns();
      if (reportedTurns > (extractTokenUsage(parsed)?.turns || 0)) {
        parsed = { ...parsed, turns: reportedTurns };
      }
      // M22 slice 11 (#275): token fields merge by max across
      // candidates too — a trailing heartbeat JSON claimed
      // `parsed` and the real token report recorded as 0 while
      // its turns (merged above) survived.
      const mergedUsage = {};
      for (const candidate of turnCandidates) {
        const usage = extractTokenUsage(candidate);
        if (!usage) continue;
        for (const field of ['input', 'output', 'cache_read', 'cache_write', 'total']) {
          if (usage[field] > (mergedUsage[field] || 0)) mergedUsage[field] = usage[field];
        }
      }
      if (Object.keys(mergedUsage).length > 0) {
        parsed = {
          ...parsed,
          ...(mergedUsage.input ? { input_tokens: mergedUsage.input } : {}),
          ...(mergedUsage.output ? { output_tokens: mergedUsage.output } : {}),
          ...(mergedUsage.cache_read ? { cache_read_input_tokens: mergedUsage.cache_read } : {}),
          ...(mergedUsage.cache_write ? { cache_creation_input_tokens: mergedUsage.cache_write } : {}),
          ...(mergedUsage.total ? { total_tokens: mergedUsage.total } : {}),
        };
      }
      if (stdout.trim()) console.log(`     ← ${stdout.trim().slice(0, 120)}`);
      // M20 slice 1 (#236): a failing gate atom's stdout carries the
      // [FAIL] check lines the driver needs to act; truncating to 120
      // chars left only {"ok":false} and drivers abandoned the run.
      if (result.status !== 0 && stdout.trim()) {
        console.log(stdout.trim().slice(0, 4000));
      }
      // M22 slice 5 (#263): the exit code is authoritative — a
      // non-zero exit printing {"ok":true} used to override the
      // failure (parsed spread after ok), waving a failed atom or
      // gate through and dodging the retry entries the budget
      // counts. {"ok":false} on a zero exit still fails the atom.
      // M22 slice 20 (#293): a timed-out / output-capped / spawn-
      // failed atom fails even if its partial report claims ok —
      // the bound, not the report, decides. Reported turns above
      // still merge into accounting.
      const output = {
        ...parsed,
        ok: result.status === 0 && !result.timedOut && !result.aborted
          && !result.outputLimitExceeded
          && !result.error && atomResultOk(parsed),
        ...(result.timedOut ? { timed_out: true, error: `python atom timed out after ${resolveAtomTimeoutMs(def)}ms` } : {}),
        ...(result.aborted ? { canceled: true, status: 'canceled', error: 'python atom canceled' } : {}),
        ...(result.outputLimitExceeded ? { output_limit_exceeded: true, error: `python atom output exceeded ${resolveAtomMaxOutputBytes(def)} bytes` } : {}),
        ...(result.error ? { error: String(result.error.message || result.error) } : {}),
      };
      if (result.status !== 0 && stdout.trim() && !output.stdout_tail) {
        output.stdout_tail = stdout.trim().slice(-2000);
      }
      this.captureAtomResult(atomRef.id, output);
      await this.logAtomRun({
        ...logBase,
        ok: output.ok !== false,
        exit_code: result.status ?? 1,
        signal: result.signal || null,
        timed_out: result.timedOut === true,
        canceled: result.aborted === true,
        output_limit_exceeded: result.outputLimitExceeded === true,
        error: output.error || null,
        duration_ms: Date.now() - startedAt,
      });
      return this.finishAtom(output);

    } else if (def.type === 'shell') {
      const scriptPath = resolve(ROOT, def.script);
      const args = [atomRef.with?.subcommand || '', ...(atomRef.with?.args || [])].filter(Boolean);
      // M22 slice 16 (#285): shell atoms ran with stdio inherit and
      // returned only the exit code — a JSON report carrying
      // ok:false / turns:99 on a zero exit completed the phase
      // under cap, the slice-15 agent_invoke hole in shell form.
      // Pipe both streams (passed through below), parse JSON
      // candidates like the python branch, exit code authoritative.
      // M22 slice 20 (#293): bounded async spawn like the python
      // branch — no timeout / inherited stdin held the run lock
      // unbounded and blocked the event loop.
      const result = await runBoundedProcess('bash', [scriptPath, ...args], {
        timeoutMs: resolveAtomTimeoutMs(def),
        maxOutputBytes: resolveAtomMaxOutputBytes(def),
        killAfterMs: resolveAtomKillAfterMs(def),
        signal: this.abortSignal,
      });
      const stdout = result.stdout || '';
      const stderr = result.stderr || '';
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
      const candidates = [];
      // M22 slice 17 (#287): slice 16 parsed only whole-text and
      // single-line JSON — a pretty-printed report after a log
      // line, a bare scalar (false), a double-encoded report and
      // an array with a later ok:false element all completed the
      // phase, the python forms from slices 7/9/10/15 in shell
      // dress. Mirror the python candidate reading.
      const noteShellCandidate = (candidate, scalarVerdict = false) => {
        if (scalarVerdict && (typeof candidate === 'boolean'
          || typeof candidate === 'number' || candidate === null)) {
          return { ok: candidate === true
            || (typeof candidate === 'number' && candidate > 0) };
        }
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if ((trimmed.startsWith('{') && trimmed.endsWith('}'))
            || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try { return noteShellCandidate(parseJsonLoose(trimmed)); } catch { return null; }
          }
          return null;
        }
        if (Array.isArray(candidate)) {
          let first = null;
          for (const entry of candidate) {
            const noted = noteShellCandidate(entry, scalarVerdict);
            if (noted && !first) first = noted;
          }
          if (candidate.some((entry) => entry && typeof entry === 'object'
            && (isFailedOk(entry.ok) || (entry.ok === undefined && verdictSynonymFailed(entry))))) {
            return { ok: false };
          }
          return first;
        }
        if (candidate && typeof candidate === 'object') {
          candidates.push(candidate);
          return candidate;
        }
        return null;
      };
      let parsed = {};
      for (const text of [stdout, stderr]) {
        if (!text.trim()) continue;
        const claim = (noted) => {
          if (noted && Object.keys(parsed).length === 0 && text === stdout) parsed = noted;
        };
        try {
          claim(noteShellCandidate(parseJsonLoose(text.trim()), true));
          continue;
        } catch { /* scan lines/blocks below */ }
        const lines = text.trim().split('\n');
        for (const line of lines) {
          try { claim(noteShellCandidate(parseJsonLoose(line.trim()))); } catch { /* not a JSON line */ }
        }
        let attempts = 0;
        outerShell: for (let start = lines.length - 1; start >= 0; start -= 1) {
          if (!lines[start].trim().startsWith('{')) continue;
          for (let end = start; end < lines.length; end += 1) {
            if (!lines[end].trim().endsWith('}')) continue;
            attempts += 1;
            if (attempts > 2000) break outerShell;
            try {
              if (noteShellCandidate(parseJsonLoose(lines.slice(start, end + 1).join('\n')))) {
                claim(candidates.at(-1));
                break;
              }
            } catch { /* not a JSON block; keep scanning */ }
          }
        }
      }
      const mergedUsage = {};
      for (const candidate of candidates) {
        const usage = extractTokenUsage(candidate);
        if (!usage) continue;
        for (const field of ['turns', 'input', 'output', 'cache_read', 'cache_write', 'total']) {
          if (usage[field] > (mergedUsage[field] || 0)) mergedUsage[field] = usage[field];
        }
      }
      const output = {
        ...parsed,
        ...(mergedUsage.turns ? { turns: mergedUsage.turns } : {}),
        ...(mergedUsage.input ? { input_tokens: mergedUsage.input } : {}),
        ...(mergedUsage.output ? { output_tokens: mergedUsage.output } : {}),
        ...(mergedUsage.cache_read ? { cache_read_input_tokens: mergedUsage.cache_read } : {}),
        ...(mergedUsage.cache_write ? { cache_creation_input_tokens: mergedUsage.cache_write } : {}),
        ...(mergedUsage.total ? { total_tokens: mergedUsage.total } : {}),
        // M22 slice 20 (#293): bound outcomes fail the atom even
        // when the partial report claims ok (see python branch).
        ok: result.status === 0 && !result.timedOut && !result.aborted
          && !result.outputLimitExceeded
          && !result.error && atomResultOk(parsed),
        ...(result.timedOut ? { timed_out: true, error: `shell atom timed out after ${resolveAtomTimeoutMs(def)}ms` } : {}),
        ...(result.aborted ? { canceled: true, status: 'canceled', error: 'shell atom canceled' } : {}),
        ...(result.outputLimitExceeded ? { output_limit_exceeded: true, error: `shell atom output exceeded ${resolveAtomMaxOutputBytes(def)} bytes` } : {}),
        ...(result.error ? { error: String(result.error.message || result.error) } : {}),
      };
      if (result.status !== 0 && stdout.trim() && !output.stdout_tail) {
        output.stdout_tail = stdout.trim().slice(-2000);
      }
      this.captureAtomResult(atomRef.id, output);
      await this.logAtomRun({
        ...logBase,
        ok: output.ok !== false,
        exit_code: result.status ?? 1,
        signal: result.signal || null,
        timed_out: result.timedOut === true,
        canceled: result.aborted === true,
        output_limit_exceeded: result.outputLimitExceeded === true,
        error: output.error || null,
        duration_ms: Date.now() - startedAt,
      });
      return this.finishAtom(output);

    } else if (def.type === 'js') {
      const modulePath = resolve(ROOT, def.module);
      if (!existsSync(modulePath)) {
        return { ok: false, error: `Module not found: ${modulePath}` };
      }
      if (def.requires_http && !this.httpAvailable()) {
        return { ok: false, error: `Atom ${atomRef.id} requires HTTP server (xflow serve)` };
      }
      console.log(`     → js ${def.module}#${def.export || 'default'}`);
      const handlerInput = { ...this.input, ...withArgs };
      let output;
      try {
        // M22 slice 12 (#277): import-time throws (and a missing
        // export) convert like handler throws — they escaped run()
        // raw, bypassing gate on_fail and the phase-cost row.
        // M22 slice 20 (#293): the handler was awaited unbounded —
        // a never-resolving handler hung the run with no atom_failed
        // and no cost row. Race it against def.timeout_ms (default
        // 30min); on timeout the atom fails loud and the run moves
        // on. The handler itself cannot be killed in-process (its
        // late result/rejection is consumed by the race), so the
        // bound is on run progression and accounting.
        // M22 slice 22 (#297): race cancellation the same way, and
        // hand the handler the signal so subprocess-spawning JS
        // atoms (plugin.run, workflow.guard) kill their child
        // instead of leaving it running past the cancel.
        const timeoutMs = resolveAtomTimeoutMs(def);
        let timeoutHandle = null;
        let onAbort = null;
        const timedOut = Symbol('js-atom-timeout');
        const canceled = Symbol('js-atom-canceled');
        try {
          output = await Promise.race([
            (async () => {
              const mod = await import(pathToFileURL(modulePath).href);
              const handler = mod[def.export || 'default'];
              if (typeof handler !== 'function') {
                throw new Error(`Export "${def.export || 'default'}" not found in ${def.module}`);
              }
              return handler(handlerInput, {
                workflow: this.workflow,
                phase,
                registry: this.registry,
                projectRoot: this.projectRoot,
                changeId: this.changeId,
                input: this.input,
                runtime: this.runtime,
                abortSignal: this.abortSignal,
              });
            })(),
            new Promise((resolvePromise) => {
              timeoutHandle = setTimeout(() => resolvePromise(timedOut), timeoutMs);
            }),
            new Promise((resolvePromise) => {
              if (!this.abortSignal) return;
              if (this.abortSignal.aborted) {
                resolvePromise(canceled);
                return;
              }
              onAbort = () => resolvePromise(canceled);
              this.abortSignal.addEventListener('abort', onAbort, { once: true });
            }),
          ]);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (onAbort && this.abortSignal) {
            try { this.abortSignal.removeEventListener('abort', onAbort); } catch { /* signal-like */ }
          }
        }
        if (output === timedOut) {
          output = { ok: false, timed_out: true, error: `js atom timed out after ${timeoutMs}ms` };
        } else if (output === canceled) {
          output = { ok: false, canceled: true, status: 'canceled', error: 'js atom canceled' };
        }
      } catch (error) {
        output = this.thrownAtomOutput(error);
      }
      // M22 slice 5 (#263): normalize ok to a real boolean — a
      // malformed ok: 'false' / 0 spread after the computed value
      // used to read as truthy/falsy by accident, not by intent.
      // M22 slice 13 (#279): a throwing getter anywhere on the
      // result (spread reads every key) converts to a failed atom
      // instead of escaping run() past on_fail and the cost row.
      let finalOutput;
      try {
        const normalized = normalizeAtomOutput(output);
        // M22 slice 15 (#283): decide ok from the spread copy —
        // a stateful ok getter read false in the spread and true
        // in atomResultOk, completing the phase.
        const copy = { ...normalized };
        finalOutput = { ...copy, ok: atomResultOk(copy) };
      } catch (error) {
        finalOutput = { ok: false, error: `malformed atom result: ${error?.message || error}` };
      }
      this.captureAtomResult(atomRef.id, finalOutput);
      await this.logAtomRun({
        ...logBase,
        ok: finalOutput.ok !== false,
        status: finalOutput.status || null,
        adapter: finalOutput.adapter || null,
        adapter_reason: finalOutput.adapter_reason || null,
        artifact_type: finalOutput.artifact?.type || null,
        timed_out: finalOutput.timed_out === true,
        canceled: finalOutput.canceled === true,
        error: typeof finalOutput.error === 'string' ? finalOutput.error : null,
        duration_ms: Date.now() - startedAt,
      });
      return this.finishAtom(finalOutput);
    } else if (def.type === 'agent_invoke') {
      const modPath = resolve(ROOT, def.module);
      if (!existsSync(modPath)) {
        return { ok: false, error: `Module not found: ${modPath}` };
      }
      console.log(`     → agent_invoke ${def.module}`);
      let output;
      try {
        // M22 slice 12 (#277): import-time throws convert like
        // handler throws (see the js branch).
        const { default: handler } = await import(pathToFileURL(modPath).href);
        output = await handler(withArgs, {
          workflow: this.workflow,
          phase,
          registry: this.registry,
          projectRoot: this.projectRoot,
          changeId: this.changeId,
          input: this.input,
          runtime: this.runtime,
          abortSignal: this.abortSignal,
          atomDef: { id: atomRef.id, ...def },
        });
      } catch (error) {
        output = this.thrownAtomOutput(error);
      }
      // M22 slice 5 (#263): normalize ok to a real boolean — a
      // malformed ok: 'false' / 0 spread after the computed value
      // used to read as truthy/falsy by accident, not by intent.
      // M22 slice 13 (#279): a throwing getter anywhere on the
      // result (spread reads every key) converts to a failed atom
      // instead of escaping run() past on_fail and the cost row.
      let finalOutput;
      try {
        const normalized = normalizeAtomOutput(output);
        // M22 slice 15 (#283): decide ok from the spread copy —
        // a stateful ok getter read false in the spread and true
        // in atomResultOk, completing the phase.
        const copy = { ...normalized };
        finalOutput = { ...copy, ok: atomResultOk(copy) };
      } catch (error) {
        finalOutput = { ok: false, error: `malformed atom result: ${error?.message || error}` };
      }
      this.captureAtomResult(atomRef.id, finalOutput);
      await this.logAtomRun({
        ...logBase,
        ok: finalOutput.ok !== false,
        status: finalOutput.status || null,
        adapter: finalOutput.adapter || null,
        adapter_reason: finalOutput.adapter_reason || null,
        artifact_type: finalOutput.artifact?.type || null,
        exit_code: finalOutput.code ?? null,
        signal: finalOutput.signal || null,
        timed_out: finalOutput.timed_out === true,
        canceled: finalOutput.canceled === true,
        force_killed: finalOutput.force_killed === true,
        output_limit_exceeded: finalOutput.output_limit_exceeded === true,
        attempts: finalOutput.attempts || null,
        retries_used: finalOutput.retries_used || null,
        error: finalOutput.error || null,
        stdout_tail: tail(finalOutput.stdout),
        stderr_tail: tail(finalOutput.stderr),
        duration_ms: Date.now() - startedAt,
      });
      return this.finishAtom(finalOutput);
    }

    return { ok: false, error: `Unknown atom type: ${def.type}` };
  }

  async logAtomRun(entry) {
    await this.logExecutionEvent('atom_run', entry);
  }

  async logExecutionEvent(kind, entry) {
    try {
      await appendExecutionLog(this.projectRoot, {
        kind,
        change_id: this.changeId || null,
        mission_id: this.runtime.missionId || null,
        ...entry,
      });
    } catch {
      // Logging is best-effort and must not break workflow execution.
    }
  }

  // M22 slice 1 (#255): turns atoms reported during this phase entry
  // (the ledger's turns factor) are checked against the same cap —
  // accounting with a threshold, not just a post-hoc report. Dormant
  // when no atom reports turns (the current yolo path), mechanical
  // when one does. fail_loud phases stop; auto_advance phases only
  // log. Returns the turns value now checked, so a second call after
  // the gate only re-fires when the gate atom added turns (#261).
  async enforceReportedTurns({ phase, phaseIndex, turnBudget, budgetAction, phaseAttempt, phaseStartedAtMs, alreadyChecked = 0, logOnly = false }) {
    const reportedTurns = this.runtime.currentPhaseTokens?.turns || 0;
    if (!turnBudget || reportedTurns <= turnBudget || reportedTurns <= alreadyChecked) {
      return Math.max(alreadyChecked, reportedTurns);
    }
    await this.logExecutionEvent('budget_exceeded', {
      workflow_run_id: this.runtime.workflowRunId,
      workflow: this.workflow.name,
      track: this.workflow.track,
      phase_id: phase.id,
      phase_label: phase.label || null,
      phase_index: phaseIndex,
      turn_budget: turnBudget,
      phase_attempt: phaseAttempt,
      reported_turns: reportedTurns,
      action: budgetAction,
      source: 'atom_reported_turns',
      change_id: this.changeId || null,
      mission_id: this.runtime.missionId || null,
      workflow_integrity_digest: this.workflowManifest.digest,
    });
    // M22 slice 11 (#275): logOnly is for the atom_failed /
    // gate_failed return paths — the phase is already stopping,
    // but the over-cap report must still land on the record
    // instead of vanishing with the failure.
    if (budgetAction === 'fail_loud' && !logOnly) {
      this.recordPhaseCost(phase, 'failed', phaseStartedAtMs);
      this.fail(
        phase,
        'phase_budget_exceeded',
        `phase "${phase.id}" atoms reported ${reportedTurns} turns, cap is ${turnBudget}`,
      );
    }
    console.warn(`  ⚠ budget_exceeded: phase "${phase.id}" atoms reported ${reportedTurns} turns (cap ${turnBudget})`);
    return reportedTurns;
  }

  // ─── Gate dispatch ────────────────────────────────────────────────────────

  async runGate(phase) {
    const gate = phase.gate;
    // M22 slice 23 (#299): unknown gate keys are a typo'd definition
    // (e.g. `atoms:` for `atom:`, `on_fial:` for `on_fail:`) —
    // the gate must fail loud instead of silently checking
    // nothing or defaulting its failure mode. The loader schema
    // rejects these too; this covers direct construction.
    if (gate && typeof gate === 'object') {
      const unknownKeys = Object.keys(gate)
        .filter((key) => !['type', 'atom', 'with', 'on_fail'].includes(key));
      if (unknownKeys.length > 0) {
        return { ok: false, verdict: 'gate_misconfigured',
          error: `phase "${phase.id}" gate has unknown key(s) ${unknownKeys.join(', ')} — fix the workflow definition` };
      }
    }
    if (!gate || gate.type === 'skip') return { ok: true };

    switch (gate.type) {
      case 'deterministic': {
        // M4 lite: a gate whose atom is lite-skipped in this phase must not
        // re-run the spec check it gates — the skip is the verdict.
        if (gate.atom && this.isLiteFastTrack()
          && (phase.atoms || []).some((atomRef) => atomRef.id === gate.atom && atomRef.lite_skip)) {
          return { ok: true, verdict: 'lite_skipped' };
        }
        // Route through E6 (Python) for ALL structural checks — invariant enforced
        if (gate.atom) {
          const result = await this.runAtom({ id: gate.atom, with: gate.with }, phase);
          return result;
        }
        // M22 slice 23 (#299): no gate atom used to pass — a deterministic
        // gate that checks nothing is a definition error (typo'd
        // or dropped `atom:`), not a verdict.
        return { ok: false, verdict: 'gate_misconfigured',
          error: `phase "${phase.id}" deterministic gate has no atom — it would check nothing and pass` };
      }

      case 'artifact-verify': {
        const artifacts = phase.artifacts || [];
        // M22 slice 23 (#299): with no required artifacts the loop below
        // finds nothing missing and passes vacuously — the gate
        // verified no evidence at all.
        if (!artifacts.some((art) => !art.optional)) {
          return { ok: false, verdict: 'gate_misconfigured',
            error: `phase "${phase.id}" artifact-verify gate has no required artifacts — it would pass vacuously` };
        }
        const missing = [];
        for (const art of artifacts) {
          if (art.optional) continue;
          const artPath = this.resolveArtifactPath(art.path);
          if (!this.artifactInsideProject(artPath)) {
            missing.push(`${artPath} (outside project)`);
          } else if (!existsSync(artPath)) {
            missing.push(artPath);
          } else if (!statSync(artPath).isFile()) {
            // M22 slice 14 (#281): a directory's stat size is
            // typically >= 5, so an empty directory named like the
            // artifact passed verification with no evidence in it.
            missing.push(`${artPath} (not a file)`);
          } else if (statSync(artPath).size < 5) {
            missing.push(`${artPath} (too small)`);
          }
        }
        if (missing.length > 0) {
          return { ok: false, verdict: 'artifact-missing', missing };
        }
        return { ok: true, verdict: 'pass' };
      }

      case 'llm-judge': {
        if (this.workflow.track === 'lite') {
          // Lite track cannot run LLM judge phases — requires corps
          return {
            ok: false,
            verdict: 'needs-corps',
            message: `Phase "${phase.id}" requires llm-judge gate. Use workflows/corps.yaml for this phase.`,
          };
        }
        return this.runHeavyJudge(phase);
      }

      case 'human': {
        // Write a gate decision record and pause
        const gateFile = resolve(this.projectRoot, '.as-xflow', 'pending-gates', `${phase.id}.json`);
        // M22 slice 16 (#285): a symlinked gate file/dir reads an
        // approval from (and writes the pending record to) outside
        // the project — refuse instead of following it.
        for (const candidate of [dirname(gateFile), gateFile]) {
          try {
            if (lstatSync(candidate).isSymbolicLink()) {
              return { ok: false, verdict: 'gate_symlink', gate_file: gateFile,
                error: `pending-gate path is a symlink, refusing to follow it: ${candidate}` };
            }
          } catch { /* absent is fine; created below */ }
        }
        const autoApproveHumanGates = ['1', 'true', 'yes'].includes(String(process.env.XFLOW_AUTO_HUMAN_GATES || '').toLowerCase());
        if (existsSync(gateFile)) {
          try {
            const pending = JSON.parse(readFileSync(gateFile, 'utf8'));
            // M22 slice 4 (#261): an approval is scoped to the
            // change it was granted for — the gate file is keyed by
            // phase only and approvals are never consumed, so a
            // previous change's approval used to wave the next
            // change's human gate straight through.
            // M22 slice 13 (#279): an approval naming another
            // phase (gate file copied across phases) is not this
            // phase's approval — slice 4 scoped approvals to their
            // change, this scopes them to their phase too.
            // M22 slice 17 (#287): an auto approval is not a human
            // decision — it only stands while auto mode is on.
            // Honoring the file after XFLOW_AUTO_HUMAN_GATES was
            // turned off replayed it on every re-entry with no ack.
            if (pending.status === 'approved'
              && (pending.approved_by !== 'xflow-auto-human-gate' || autoApproveHumanGates)
              && (!pending.phase || pending.phase === phase.id)
              && (!this.changeId || sameChangeId(pending.change_id, this.changeId))) {
              // M22 slice 16 (#285): a manual approval is one human
              // decision for one entry — consume it so a later
              // re-entry cannot replay it without a new ack.
              // Auto-approvals (env mode) stay on file as before.
              if (pending.approved_by !== 'xflow-auto-human-gate') {
                try {
                  writeFileSync(gateFile, JSON.stringify({
                    ...pending, status: 'consumed', consumed_at: new Date().toISOString(),
                  }, null, 2));
                } catch (error) {
                  return { ok: false, verdict: 'gate_consume_failed', gate_file: gateFile,
                    error: `could not consume human-gate approval: ${error?.message || error}` };
                }
              }
              console.log(`  ✓ Human gate approved: ${phase.id}`);
              return { ok: true, verdict: 'approved', gate_file: gateFile };
            }
          } catch {
            // Fall through and rewrite the pending gate record.
          }
        }
        mkdirSync(dirname(gateFile), { recursive: true });
        const gatePayload = autoApproveHumanGates
          ? {
              phase: phase.id,
              change_id: this.changeId || null,
              status: 'approved',
              created_at: new Date().toISOString(),
              approved_at: new Date().toISOString(),
              approved_by: 'xflow-auto-human-gate',
              instructions: `Automatically approved in scripted workflow mode.`,
            }
          : {
              phase: phase.id,
              change_id: this.changeId || null,
              status: 'pending_human',
              created_at: new Date().toISOString(),
              instructions: `Review phase "${phase.id}" and run: xflow gate ack ${phase.id}`,
            };
        writeFileSync(gateFile, JSON.stringify(gatePayload, null, 2));
        if (autoApproveHumanGates) {
          console.log(`  ✓ Human gate auto-approved: ${phase.id}`);
          return { ok: true, verdict: 'approved', gate_file: gateFile, auto_approved: true };
        }
        console.log(`\n  ⏸  Human gate: phase "${phase.id}"`);
        console.log(`     Pending gate written to: ${gateFile}`);
        console.log(`     To continue: xflow gate ack ${phase.id}`);
        return { ok: false, verdict: 'pending_human', gate_file: gateFile };
      }

      default:
        return { ok: false, error: `Unknown gate type: ${gate.type}` };
    }
  }

  // ─── State management ─────────────────────────────────────────────────────

  loadState() {
    // M22 slice 18 (#289): a symlinked state file read forged
    // phase_attempts from outside; a symlinked status mirror /
    // change dir did the same for the mirror counters.
    assertStatePathNotSymlink(this.projectRoot, ['workflow-state.json']);
    if (this.changeStatusFile) {
      assertNotSymlink(dirname(this.changeStatusFile), 'change dir');
      assertNotSymlink(this.changeStatusFile, 'status mirror');
    }
    if (existsSync(this.stateFile)) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      } catch {
        parsed = undefined;
      }
      // M22 slice 3 (#259): an unparseable state file must not
      // silently reset resume position and phase-budget counters
      // (a crash mid-write used to evade a fail-loud cap with no
      // warning). Preserve the corrupt bytes for forensics and
      // stop loud; deleting the file is the explicit fresh start.
      // M22 slice 4 (#261): valid JSON that is not an object
      // (`[]`, `123`, `null`) is corrupt too — `[]` used to reset
      // counters silently, scalars crashed with an unnamed error.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || (typeof parsed.version === 'number' && parsed.version > 1)) {
        const preserved = `${this.stateFile}.corrupt-${Date.now()}`;
        try { renameSync(this.stateFile, preserved); } catch { /* keep original path in message */ }
        this.fail(null, 'workflow_state_corrupt',
          `${this.stateFile} is not a valid workflow state object (preserved as ${preserved}); `
          + 'inspect it, then delete it to start fresh — budget counters were not silently reset');
      }
      {
        if (this.changeId && parsed?.change_id && !sameChangeId(parsed.change_id, this.changeId)) {
          // M22 slice 5 (#263): switching changes A→B→A used to
          // reset A's counters — the global state file held B's,
          // and A's own status.json mirror was never consulted.
          // Restore this change's counters from its mirror (resume
          // position still starts fresh, as before).
          return this.freshStateWithMirrorCounters();
        }
        // M22 slice 5 (#263): integrity is checked before the
        // missing-status branch below — deleting status.json used
        // to skip the digest check entirely, so a workflow edit
        // (raised cap) plus one deleted file bypassed it. The
        // budget-policy digest (turn_budget / budget_action / skip
        // markers) is checked the same way when the stored state
        // carries one; legacy state without it is stamped on the
        // next save.
        this.checkIntegrityDigests(parsed?.workflow_integrity, 'state');
        // M22 slice 7 (#267): state with no change_id at all (an
        // E1/E2 round-trip through workflow-state.js, or the field
        // deleted by hand) is still this change's state for budget
        // purposes — requiring strict equality skipped the mirror
        // max-merge and the counter carry-over below, so deleting
        // one field plus lowering one counter refunded entries
        // past a fail-loud cap. The mirror itself is verified by
        // its own change_id (mirrorCounters), and merging counters
        // only ever raises them, so treating absent as same-change
        // is the fail-safe side.
        const sameChange = Boolean(this.changeId)
          && (!parsed?.change_id || sameChangeId(parsed.change_id, this.changeId));
        // M22 slice 7 (#267): a state stamp that is missing (or
        // missing its policy digest) no longer launders a workflow
        // edit — the mirror stamp is checked instead. The one
        // sanctioned stamp-clearing path, rerun preparation, marks
        // the state with a rerun request, so it stays exempt; a
        // legacy mirror without a stamp still passes and is
        // re-stamped on the next save. When the state stamp is
        // complete the mirror is not re-checked: a crash between
        // saveState's two writes legitimately leaves it one save
        // behind.
        const stamp = parsed?.workflow_integrity;
        if (sameChange && !(parsed?.rerun && typeof parsed.rerun === 'object' && parsed.rerun.phase_id)
          && (!stamp?.digest || !stamp?.execution_policy_digest
            || !stamp?.execution_policy_v2_digest
            || !stamp?.execution_policy_v3_digest
            || !stamp?.execution_policy_v4_digest)) {
          const status = this.readChangeStatus();
          // M22 slice 8 (#269): a mirror without change_id is still
          // this change's mirror — it lives under
          // specs/changes/<id>/, so the path attributes it (ceremony
          // bookkeeping also writes status.json before any saveState
          // stamps the field). Requiring strict equality let deleting
          // the field skip both this stamp check and the counter
          // max-merge below. A *different* change_id still rejects.
          if (status && (!status.change_id || sameChangeId(status.change_id, this.changeId))) {
            this.checkIntegrityDigests(status.workflow_integrity, 'status mirror');
          }
        }
        // M22 slice 4 (#261): a missing status.json still resets
        // the resume position of stale global state (the change was
        // never initialized or was deleted), but the phase-budget
        // counters of this change carry over — deleting one of the
        // two state files was a silent counter reset past a
        // fail-loud cap.
        if (this.changeStatusFile && !existsSync(this.changeStatusFile)) {
          return {
            workflow: this.workflow.name,
            change_id: this.changeId,
            started_at: new Date().toISOString(),
            completed_phases: [],
            last_completed_phase: null,
            ...(sameChange
              && parsed.phase_attempts && typeof parsed.phase_attempts === 'object'
              ? { phase_attempts: parsed.phase_attempts }
              : {}),
          };
        }
        // M22 slice 5 (#263): the phase_attempts field itself
        // deleted from an otherwise-valid state file is the same
        // one-file reset in miniature — restore from the mirror.
        // M22 slice 6 (#265): editing a counter *down* in one file
        // while the mirror still holds the capped value is the
        // same reset again (and a crash between saveState's two
        // writes diverges the files the same way). Counters only
        // ever grow — the one legitimate decrease, --budget-
        // override, is written to both files in the same save — so
        // merge state and mirror per phase by max. A crash inside
        // that override save resurrects the old counter and the
        // driver overrides once more; that is the fail-safe side.
        // The mirror's policy digest is not re-checked here when
        // the state stamp is complete (slice 7 above covers the
        // incomplete-stamp case): a sanctioned rerun after a
        // workflow edit clears the state stamp while the mirror
        // still carries the old one.
        if (sameChange) {
          const mirror = this.mirrorCounters({ checkIntegrity: false });
          if (mirror) {
            const merged = {};
            const sanitize = sanitizePhaseAttempt;
            const fromState = (parsed.phase_attempts && typeof parsed.phase_attempts === 'object'
              && !Array.isArray(parsed.phase_attempts)) ? parsed.phase_attempts : {};
            for (const phaseId of new Set([...Object.keys(fromState), ...Object.keys(mirror)])) {
              setPhaseAttempt(merged, phaseId,
                Math.max(sanitize(fromState[phaseId]), sanitize(mirror[phaseId])));
            }
            parsed.phase_attempts = merged;
          }
          // M22 slice 14 (#281): counters max-merge against the
          // mirror but the resume position never did — hand-editing
          // last_completed_phase in the state file alone (plan2 ->
          // verify) skipped execute+verify and completed the
          // workflow while the mirror still said plan2. saveState
          // writes state then mirror in one call, so a crash can
          // legitimately leave the state one phase ahead; more
          // than that is not a crash, clamp to the mirror.
          const status = this.readChangeStatus();
          // M22 slice 15 (#283): requiring mirror phase_attempts
          // disabled the clamp entirely when that one field was
          // deleted from status.json — the same one-field edit
          // the clamp exists to catch.
          if (status && (!status.change_id || sameChangeId(status.change_id, this.changeId))) {
            const order = this.phases.map((phase) => phase.id);
            const stateIdx = order.indexOf(parsed.last_completed_phase);
            const mirrorIdx = order.indexOf(status.last_completed_phase);
            if (stateIdx > mirrorIdx + 1) {
              console.warn(
                `  ⚠ resume position ${JSON.stringify(parsed.last_completed_phase)} is ahead of `
                + `the status mirror (${JSON.stringify(status.last_completed_phase ?? null)}); `
                + 'clamping to the mirror');
              parsed.last_completed_phase = status.last_completed_phase ?? null;
              if (Array.isArray(status.completed_phases)) {
                parsed.completed_phases = status.completed_phases;
              }
            }
          }
        }
        return parsed;
      }
    }
    // M22 slice 5 (#263): deleting workflow-state.json alone used
    // to reset the counters even though saveState mirrors them
    // into this change's status.json — the symmetric half of the
    // slice-4 deleted-status.json fix. A fresh start now means
    // deleting both files (or --budget-override on the record).
    return this.freshStateWithMirrorCounters();
  }

  // Stored manifest vs current: structural digest (pre-existing)
  // plus the budget-policy digest (M22 slice 5, #263). Absent
  // digests are legacy state and pass; present-but-different
  // stops loud — a mid-change workflow edit must be an explicit
  // operator act (rerun preparation clears the stamp), never a
  // silent cap raise past a fail-loud stop.
  checkIntegrityDigests(stored, source) {
    if (stored?.digest && stored.digest !== this.workflowManifest.digest) {
      this.fail(null, 'workflow_integrity_mismatch',
        `${source} digest ${stored.digest} != current ${this.workflowManifest.digest}`);
    }
    if (stored?.execution_policy_digest
      && stored.execution_policy_digest !== this.workflowManifest.execution_policy_digest) {
      this.fail(null, 'workflow_integrity_mismatch',
        `${source} budget-policy digest ${stored.execution_policy_digest} != current `
        + `${this.workflowManifest.execution_policy_digest} — turn_budget / budget_action / `
        + 'skip markers changed mid-change; restore the workflow, or prepare an explicit '
        + 'rerun / delete both state files to start fresh');
    }
    // M22 slice 10 (#273): v2 policy (atom/gate with-args, agent
    // config, condition-equals presence, parallel config). Absent
    // is a pre-v2 stamp: accepted once, stamped on the next save.
    if (stored?.execution_policy_v2_digest
      && stored.execution_policy_v2_digest !== this.workflowManifest.execution_policy_v2_digest) {
      this.fail(null, 'workflow_integrity_mismatch',
        `${source} execution-policy v2 digest ${stored.execution_policy_v2_digest} != current `
        + `${this.workflowManifest.execution_policy_v2_digest} — atom/gate arguments, agent `
        + 'config or parallel policy changed mid-change; restore the workflow, or prepare '
        + 'an explicit rerun / delete both state files to start fresh');
    }
    // M22 slice 16 (#285): v3 policy (precondition equals value,
    // stub_config). Absent is a pre-v3 stamp: accepted once,
    // stamped on the next save.
    if (stored?.execution_policy_v3_digest
      && stored.execution_policy_v3_digest !== this.workflowManifest.execution_policy_v3_digest) {
      this.fail(null, 'workflow_integrity_mismatch',
        `${source} execution-policy v3 digest ${stored.execution_policy_v3_digest} != current `
        + `${this.workflowManifest.execution_policy_v3_digest} — precondition values or stub `
        + 'config changed mid-change; restore the workflow, or prepare an explicit rerun / '
        + 'delete both state files to start fresh');
    }
    // M22 slice 20 (#293): v4 policy (deterministic atom timeout /
    // output-cap / kill-grace bounds). Absent is a pre-v4 stamp:
    // accepted once, stamped on the next save.
    if (stored?.execution_policy_v4_digest
      && stored.execution_policy_v4_digest !== this.workflowManifest.execution_policy_v4_digest) {
      this.fail(null, 'workflow_integrity_mismatch',
        `${source} execution-policy v4 digest ${stored.execution_policy_v4_digest} != current `
        + `${this.workflowManifest.execution_policy_v4_digest} — atom execution bounds `
        + 'changed mid-change; restore the workflow, or prepare an explicit rerun / '
        + 'delete both state files to start fresh');
    }
  }

  // This change's phase_attempts as mirrored into status.json by
  // saveState, or null when there is no usable mirror. Restoring
  // counters also verifies the mirror's budget policy, so deleting
  // the global state file cannot launder a cap edit either.
  mirrorCounters({ checkIntegrity = true } = {}) {
    if (!this.changeId || !this.changeStatusFile) return null;
    const status = this.readChangeStatus();
    // M22 slice 8 (#269): missing change_id = path-attributed (see
    // loadState); a different change_id is another change's mirror
    // copied in and still rejects.
    if (!status || (status.change_id && !sameChangeId(status.change_id, this.changeId))) return null;
    const attempts = status.phase_attempts;
    if (!attempts || typeof attempts !== 'object' || Array.isArray(attempts)) return null;
    if (checkIntegrity) this.checkIntegrityDigests(status.workflow_integrity, 'status mirror');
    return { ...attempts };
  }

  freshStateWithMirrorCounters() {
    const mirror = this.mirrorCounters();
    return {
      workflow: this.workflow.name,
      change_id: this.changeId,
      started_at: new Date().toISOString(),
      completed_phases: [],
      last_completed_phase: null,
      ...(mirror ? { phase_attempts: mirror } : {}),
    };
  }

  // M22 slice 3 (#259): write-then-rename so a crash/kill mid-write
  // can never leave a truncated state file behind (which used to
  // silently reset budget counters on the next load).
  writeJsonAtomic(file, value) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    // M22 slice 5 (#263): fsync the tmp file before rename and the
    // directory after — write-then-rename alone survives a process
    // kill but not a power loss, which could roll the counter file
    // back to its previous contents (a one-entry budget refund).
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, JSON.stringify(value, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    try {
      const dirFd = openSync(dirname(file), 'r');
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch { /* directory fsync is best-effort (not all platforms) */ }
  }

  saveState(state) {
    // M22 slice 18 (#289): never write state/mirror through a
    // symlinked change dir or state path (see loadState).
    assertStatePathNotSymlink(this.projectRoot, ['workflow-state.json']);
    if (this.changeStatusFile) {
      assertNotSymlink(dirname(this.changeStatusFile), 'change dir');
      assertNotSymlink(this.changeStatusFile, 'status mirror');
    }
    const payload = { ...state, updated_at: new Date().toISOString() };
    // M22 slice 7 (#267): stamp the change attribution when the
    // loaded state carried none, so the counters on disk are never
    // left unattributable for the next load's mirror merge.
    if (this.changeId && !payload.change_id) payload.change_id = this.changeId;
    // Stamp digests only: the full execution_policy stays in the
    // workflow_started log event. Stamping it into state also
    // mirrors it into specs/changes/<id>/status.json, where its
    // ~200 lines blew the J6 CR loop budget in demo projects
    // (M22 slice 5, #263, first CI run).
    payload.workflow_integrity = {
      ...this.workflowManifest,
      execution_policy: undefined,
      execution_policy_v2: undefined,
      execution_policy_v3: undefined,
      execution_policy_v4: undefined,
    };
    this.writeJsonAtomic(this.stateFile, payload);
    if (this.changeStatusFile) {
      let existingStatus = {};
      if (existsSync(this.changeStatusFile)) {
        try {
          const parsedStatus = JSON.parse(readFileSync(this.changeStatusFile, 'utf8'));
          if (!parsedStatus || typeof parsedStatus !== 'object' || Array.isArray(parsedStatus)) {
            throw new Error('status is not a JSON object');
          }
          existingStatus = parsedStatus;
        } catch {
          // M22 slice 5 (#263): a corrupt status.json used to be
          // silently overwritten with just the payload, destroying
          // the mirror counters and ceremony fields with no trace.
          // Preserve the bytes (same convention as corrupt state)
          // before replacing it.
          const preserved = `${this.changeStatusFile}.corrupt-${Date.now()}`;
          try { copyFileSync(this.changeStatusFile, preserved); } catch { /* best-effort */ }
          console.warn(`  ⚠ status.json was corrupt; preserved as ${preserved} before overwrite`);
          existingStatus = {};
        }
      }
      this.writeJsonAtomic(this.changeStatusFile, {
        ...existingStatus,
        ...payload,
      });
    }
  }

  fail(phase, reason, detail = '') {
    try {
      appendExecutionLogSync(this.projectRoot, {
        kind: 'workflow_failed',
        workflow_run_id: this.runtime.workflowRunId,
        workflow: this.workflow.name,
        track: this.workflow.track,
        workflow_integrity_digest: this.workflowManifest.digest,
        change_id: this.changeId || null,
        mission_id: this.runtime.missionId || null,
        phase_id: phase?.id || null,
        phase_label: phase?.label || null,
        reason,
        detail: detail || null,
        cost: this.buildCostReport(),
      });
    } catch {
      // Failure logging is best-effort and must not hide the real stop reason.
    }
    const phaseId = phase?.id || 'workflow';
    console.error(`\n✗ Workflow "${this.workflow.name}" stopped at phase "${phaseId}"`);
    console.error(`  Reason: ${reason}${detail ? ` — ${detail}` : ''}`);
    // Alias form: workflows/<name>.yaml only exists inside the evalid
    // repo; the alias resolves to the package builtin anywhere (#236).
    // M20 slice 2 (#238): a tdd stop almost always means the driver never
    // passed the test commands (bench cell sympy-18199 stopped exactly
    // here and hand-edited instead of resuming). Name the missing flags.
    const tddHint = phaseId.startsWith('tdd-')
      ? ' --tdd-red-command "<failing-test command>" --tdd-green-command "<test command>"'
      : '';
    console.error(`  Resume: xflow workflow run ${this.workflow.name}${tddHint}`);
    if (this.exitOnFailure) {
      process.exit(1);
    }
    throw new Error(`Workflow "${this.workflow.name}" stopped at phase "${phaseId}": ${reason}${detail ? ` — ${detail}` : ''}`);
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  resolveTemplateValue(value) {
    if (typeof value === 'string') {
      return value
        .replace(/\$\{change_id\}/g, this.changeId || '')
        .replace(/\$\{input\.(\w+)\}/g, (_, key) => this.input[key] || '')
        .replace(/\$\{runtime\.mission_id\}/g, this.runtime.missionId || '')
        .replace(/\$\{runtime\.phase_run_id\}/g, this.runtime.phaseRunId || '')
        .replace(/\$\{runtime\.phase_run_session_id\}/g, this.runtime.phaseRunSessionId || '');
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.resolveTemplateValue(entry));
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.resolveTemplateValue(v)]));
    }
    return value;
  }

  resolveTemplates(obj) {
    return this.resolveTemplateValue(obj || {});
  }

  buildAtomArgs(atomRef, phase = null) {
    const withArgs = this.resolveTemplates(atomRef.with || {});
    const needsMissionId = ['B7.change_mission.bind', 'D2b.mission.show', 'D3a.phase_run.start', 'D3b.phase_run.persist', 'D3c.phase_run.complete', 'D3d.phase_run.fail']
      .includes(atomRef.id);
    if (needsMissionId && !withArgs.mission_id && this.runtime.missionId) {
      withArgs.mission_id = this.runtime.missionId;
    }
    if (['D3b.phase_run.persist', 'D3c.phase_run.complete', 'D3d.phase_run.fail'].includes(atomRef.id)) {
      if (!withArgs.session_id && this.runtime.phaseRunSessionId) {
        withArgs.session_id = this.runtime.phaseRunSessionId;
      }
      if (!withArgs.phase_run_id && this.runtime.phaseRunId) {
        withArgs.phase_run_id = this.runtime.phaseRunId;
      }
    }
    if (!withArgs.phase && phase?.id && atomRef.id.startsWith('D3')) {
      withArgs.phase = phase.id;
    }
    return withArgs;
  }

  buildAtomBatches(atomRefs = []) {
    const batches = [];
    let currentParallelGroup = null;
    let currentBatch = null;

    for (const atomRef of atomRefs) {
      const group = atomRef.parallel_group || null;
      if (!group) {
        currentParallelGroup = null;
        currentBatch = null;
        batches.push({ parallel: false, atoms: [atomRef] });
        continue;
      }

      if (currentParallelGroup !== group || !currentBatch) {
        currentParallelGroup = group;
        currentBatch = { parallel: true, group, atoms: [atomRef] };
        batches.push(currentBatch);
      } else {
        currentBatch.atoms.push(atomRef);
      }
    }

    return batches;
  }

  async runParallelBatch(atomRefs = [], phase = null) {
    const results = new Array(atomRefs.length);
    let cursor = 0;
    let running = 0;
    let usedBudget = 0;
    let completed = 0;
    // M22 slice 16 (#285): ensureNotAborted threw inside the
    // finally-launched launchReady, crashing the driver process
    // uncaught (lock left behind); and a rejected batch returned
    // while sibling atoms were still running, so run() released
    // the run lock with atoms still writing. Record the first
    // error, launch nothing new after it, and settle only once
    // every launched sibling has drained.
    let firstError = null;

    return new Promise((resolveBatch, rejectBatch) => {
      const settle = () => {
        if (running > 0) return;
        if (firstError) { rejectBatch(firstError); return; }
        if (completed >= atomRefs.length) resolveBatch(results);
      };
      const launchReady = () => {
        if (!firstError) {
          try {
            this.ensureNotAborted();
          } catch (error) {
            firstError = error;
          }
        }
        if (firstError) { settle(); return; }
        while (cursor < atomRefs.length) {
          const atomRef = atomRefs[cursor];
          const charge = this.concurrencyPolicy.chargeFor(atomRef, this.registry);
          if (running > 0 && usedBudget + charge > this.maxParallelAgents) {
            break;
          }
          const index = cursor;
          cursor += 1;
          running += 1;
          usedBudget += charge;
          Promise.resolve()
            .then(() => {
              this.ensureNotAborted();
              return this.runAtom(atomRef, phase);
            })
            .then((result) => {
              results[index] = result;
            })
            .catch((error) => {
              if (!firstError) firstError = error;
            })
            .finally(() => {
              running -= 1;
              usedBudget -= charge;
              completed += 1;
              launchReady();
            });
        }
        settle();
      };
      launchReady();
    });
  }

  // M22 slice 11 (#275): a JS/agent_invoke atom that threw escaped
  // run() entirely — no capture, no phase-cost row, gate on_fail
  // semantics bypassed, and any usage the SDK attached to the
  // error (error.usage / error.turns) never reached the budget
  // check or the ledger. Convert the throw into a failed atom
  // result carrying that usage; cancellation still propagates.
  thrownAtomOutput(error) {
    // M22 slice 14 (#281): only a real abort propagates — an atom
    // throwing an error merely *named* AbortError (signal not
    // aborted) escaped run() raw past on_fail and the cost row,
    // and a throwing name getter crashed the conversion itself.
    if (this.abortSignal?.aborted) throw error;
    // M22 slice 15 (#283): usage on the standard Error.cause chain
    // or inside a thrown JSON string never reached the budget.
    let usage = null;
    const mergeUsage = (candidate) => {
      const found = candidate ? extractTokenUsage(candidate) : null;
      if (!found) return;
      usage = usage || { input: 0, output: 0, cache_read: 0, cache_write: 0, turns: 0, total: 0 };
      for (const field of Object.keys(usage)) {
        usage[field] = Math.max(usage[field], found[field] || 0);
      }
    };
    if (error && typeof error === 'object') {
      mergeUsage(error);
      let cause = readResultField(error, 'cause');
      for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth += 1) {
        mergeUsage(cause);
        cause = readResultField(cause, 'cause');
      }
    } else if (typeof error === 'string') {
      const trimmed = error.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try { mergeUsage(JSON.parse(trimmed)); } catch { /* plain message */ }
      }
    }
    return {
      ok: false,
      error: readResultField(error, 'message') || String(error),
      ...(usage?.turns ? { turns: usage.turns } : {}),
      ...(usage?.total ? { total_tokens: usage.total } : {}),
      ...(usage?.input ? { input_tokens: usage.input } : {}),
      ...(usage?.output ? { output_tokens: usage.output } : {}),
      // M22 slice 12 (#277): cache fields too — the total kept
      // them but the ledger row showed cache 0.
      ...(usage?.cache_read ? { cache_read_input_tokens: usage.cache_read } : {}),
      ...(usage?.cache_write ? { cache_creation_input_tokens: usage.cache_write } : {}),
    };
  }

  captureAtomResult(atomId, result) {
    this.runtime.lastAtomResult = result;
    this.runtime.atomResults[atomId] = result;
    if (this.runtime.currentPhaseTokens) {
      addTokenUsage(this.runtime.currentPhaseTokens, extractTokenUsage(result));
    }
    // M22 slice 13 (#279): safe reads — a throwing mission/session
    // getter must not escape capture after the atom already ran.
    this.runtime.missionId = readResultField(readResultField(result, 'mission'), 'mission_id')
      || readResultField(result, 'mission_id')
      || readResultField(readResultField(result, 'binding'), 'mission_id')
      || this.runtime.missionId;
    this.runtime.phaseRunId = readResultField(readResultField(result, 'phase_run'), 'phase_run_id')
      || readResultField(result, 'phase_run_id') || this.runtime.phaseRunId;
    this.runtime.phaseRunSessionId = readResultField(readResultField(result, 'session'), 'session_id')
      || readResultField(readResultField(result, 'phase_run_session'), 'session_id')
      || this.runtime.phaseRunSessionId;
  }

  resolveArtifactPath(pathTemplate) {
    const resolved = pathTemplate
      .replace(/\$\{change_id\}/g, this.changeId || '')
      .replace(/\$\{input\.(\w+)\}/g, (_, key) => this.input[key] || '');
    return resolve(this.projectRoot, resolved);
  }

  // M22 slice 14 (#281): artifact evidence must live inside the
  // project — a template resolving outside (../../etc/hosts, or an
  // ${input.*} value carrying ../) passed artifact-verify on any
  // existing system file.
  artifactInsideProject(artPath) {
    const inside = (root, target) => {
      const rel = relative(root, target);
      return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
    };
    if (!inside(resolve(this.projectRoot), artPath)) return false;
    // M22 slice 15 (#283): a symlink inside the project pointing
    // outside passed artifact-verify/preconditions on the target
    // file — slice 14 fixed path traversal, not symlink targets.
    try {
      return inside(realpathSync(this.projectRoot), realpathSync(artPath));
    } catch {
      return true; // nonexistent: the existence check reports it
    }
  }

  ensureNotAborted() {
    if (this.abortSignal?.aborted) {
      const error = new Error('Workflow execution canceled');
      error.name = 'AbortError';
      throw error;
    }
  }

  // M22 slice 22 (#297): an atom that was cancelled in flight (or
  // finished just as cancel landed) must not let the phase advance
  // or the workflow complete. Capture/log/cost already happened in
  // the branch; only then does cancellation reject the run.
  finishAtom(output) {
    this.ensureNotAborted();
    return output;
  }

  loadArtifactPayload(artPath) {
    if (!existsSync(artPath)) {
      return null;
    }
    try {
      const raw = readFileSync(artPath, 'utf8');
      return raw.trim() ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  deriveJudgeVerdict(payload, artPath) {
    if (!payload || typeof payload !== 'object') {
      return null;
    }

    // M22 slice 15 (#283): explicit failure fields ({ok:false},
    // {passed:false}, {error}, {is_error:true}) fell through to
    // the summary rationale and passed; a bare verdict string
    // ({verdict:'fail'}) was never read either. Slice 14 fixed
    // status:'error' only.
    if (isFailedOk(payload.ok) || isFailedOk(payload.passed)
      || isFailedOk(payload.success) || isFailedOk(payload.all_passed)
      || payload.is_error === true
      || (typeof payload.error === 'string' && payload.error.trim())
      || (Array.isArray(payload.errors) && payload.errors.length > 0)) {
      return { ok: false, verdict: 'fail', source: artPath };
    }
    const verdictField = payload.team_run?.verdict ?? payload.verdict;
    const explicitVerdict = (typeof verdictField === 'string' ? verdictField : verdictField?.status)
      || payload.qa_status
      || payload.recommendation
      || payload.status
      || null;

    if (explicitVerdict) {
      const normalized = String(explicitVerdict).toLowerCase();
      if (['accept', 'accepted', 'pass', 'passed', 'completed', 'ready', 'active'].includes(normalized)) {
        return { ok: true, verdict: 'pass', source: artPath };
      }
      // M22 slice 14 (#281): error/timeout/cancelled verdicts fell
      // through to the rationale fallback, so {status:'error',
      // summary:'it broke'} passed the judge gate.
      if (['reject', 'rejected', 'fail', 'failed', 'blocked', 'error',
        'timeout', 'timed_out', 'cancelled', 'canceled', 'aborted'].includes(normalized)) {
        return { ok: false, verdict: 'fail', source: artPath };
      }
      if (['needs_human', 'pending_human'].includes(normalized)) {
        return { ok: false, verdict: 'needs_human', source: artPath };
      }
      // An explicit but unrecognized verdict is not evidence of a
      // pass — do not let a rationale/summary override it.
      return { ok: false, verdict: 'needs_human', source: artPath };
    }

    const rationale = payload.team_run?.verdict?.rationale || payload.summary || '';
    if (typeof rationale === 'string' && rationale.trim()) {
      return { ok: true, verdict: 'pass', source: artPath };
    }

    return null;
  }

  runHeavyJudge(phase) {
    const candidates = [];

    for (const art of (phase.artifacts || [])) {
      candidates.push(this.resolveArtifactPath(art.path));
    }

    candidates.push(resolve(this.projectRoot, 'specs', 'changes', this.changeId || '', `${phase.id}.json`));
    // M22 slice 15 (#283): judge evidence outside the project
    // (path traversal or symlink) is not evidence, same rule as
    // artifact-verify.
    const uniqueCandidates = [...new Set(candidates.filter(Boolean))]
      .filter((artPath) => this.artifactInsideProject(artPath));

    for (const artPath of uniqueCandidates) {
      const payload = this.loadArtifactPayload(artPath);
      const derived = this.deriveJudgeVerdict(payload, artPath);
      if (derived) {
        return derived;
      }
    }

    // M22 slice 14 (#281): an existing but unreadable/empty/{}
    // artifact used to default the judge gate to pass — existence
    // is not a verdict. No derivable verdict means needs_human.
    const existing = uniqueCandidates.find((artPath) => existsSync(artPath));
    if (existing) {
      return {
        ok: false,
        verdict: 'needs_human',
        source: existing,
        message: `Artifact ${existing} carries no derivable judge verdict`,
      };
    }

    return {
      ok: false,
      verdict: 'needs_human',
      message: `No artifact evidence found for llm-judge phase "${phase.id}"`,
    };
  }

  objectToCliArgs(obj) {
    const args = [];
    for (const [k, v] of Object.entries(obj || {})) {
      if (v === null || v === undefined || v === '') continue;
      const flag = `--${k.replace(/_/g, '-')}`;
      if (typeof v === 'boolean') {
        if (v) args.push(flag);
      } else if (Array.isArray(v)) {
        for (const item of v) args.push(flag, String(item));
      } else if (typeof v === 'object') {
        args.push(flag, JSON.stringify(v));
      } else {
        args.push(flag, String(v));
      }
    }
    return args;
  }

  checkPreconditions(preconditions) {
    for (const pre of preconditions) {
      // M22 slice 14 (#281): only 'exists' was implemented — the
      // schema-valid nonempty/equals/truthy predicates (and any
      // unknown predicate, or a missing phase_artifact) silently
      // passed, so the precondition gated nothing.
      if (!pre.phase_artifact) {
        console.error('  Precondition failed: missing phase_artifact');
        return false;
      }
      const artPath = this.resolveArtifactPath(pre.phase_artifact);
      const predicate = pre.predicate || 'exists';
      if (!['exists', 'nonempty', 'equals', 'truthy'].includes(predicate)) {
        console.error(`  Precondition failed: unknown predicate ${JSON.stringify(predicate)}`);
        return false;
      }
      if (!this.artifactInsideProject(artPath) || !existsSync(artPath)
        || !statSync(artPath).isFile()) {
        console.error(`  Precondition failed: ${artPath} does not exist`);
        return false;
      }
      if (predicate === 'exists') continue;
      const raw = readFileSync(artPath, 'utf8');
      if (predicate === 'nonempty') {
        if (!raw.trim()) {
          console.error(`  Precondition failed: ${artPath} is empty`);
          return false;
        }
        continue;
      }
      let value;
      try { value = JSON.parse(raw); } catch { value = raw.trim(); }
      if (predicate === 'truthy' && !value) {
        console.error(`  Precondition failed: ${artPath} is not truthy`);
        return false;
      }
      if (predicate === 'equals'
        && JSON.stringify(value) !== JSON.stringify(pre.value)) {
        console.error(`  Precondition failed: ${artPath} does not equal ${JSON.stringify(pre.value)}`);
        return false;
      }
    }
    return true;
  }

  httpAvailable() {
    // Check if agentos HTTP server is reachable
    // For now, assume available if AGENTOS_HTTP env is set
    return !!process.env.AGENTOS_HTTP || !!process.env.AS_XFLOW_HTTP;
  }
}
