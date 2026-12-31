/**
 * Phase cost accounting (issue #5 P1-1).
 *
 * A workflow run records one entry per executed phase: how long the phase
 * took and, when an atom reported usage, how many tokens it burned. The
 * report compares the sum of phase durations against the run's wall clock;
 * the two must agree within tolerance (default 5%) or the accounting itself
 * is flagged as incomplete — an overhead number that cannot account for the
 * wall clock is not evidence.
 *
 * M18 slice 2 (#224): entries also carry turns / cache_read / cache_write,
 * the report carries the workflow run id, and `phaseCostLedgerRows`
 * flattens a report into one row per phase so a run can append its phases
 * to a durable per-phase ledger (`.as-xflow/phase-cost-ledger.jsonl`)
 * instead of leaving them only inside the per-run report artifact.
 */

export const PHASE_COST_TOLERANCE_PCT = 5;

// M22 slice 13 (#279): Gemini usageMetadata field spellings
// (promptTokenCount / candidatesTokenCount / totalTokenCount /
// cachedContentTokenCount) dropped like a missing report.
const TOTAL_KEYS = ['total_tokens', 'totalTokens', 'tokens_total', 'tokens', 'totalTokenCount'];
// M22 slice 14 (#281): Bedrock Converse spellings (inputTokenCount /
// outputTokenCount / cacheReadInputTokenCount /
// cacheWriteInputTokenCount) and Gemini thoughtsTokenCount dropped
// like a missing report, same alias hole as slice 13.
const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'promptTokenCount', 'inputTokenCount', 'prompt_eval_count'];
// M22 slice 15 (#283): Ollama eval_count, Gemini completionTokenCount,
// Vercel reasoningTokens and thinking_tokens dropped the same way.
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'candidatesTokenCount', 'outputTokenCount', 'thoughtsTokenCount', 'reasoning_tokens', 'eval_count', 'completionTokenCount', 'reasoningTokens', 'thinking_tokens'];
// M22 slice 10 (#273): num_turns is the Claude Agent SDK result
// field; total_turns / turns_used / numTurns are the same report
// under other SDK spellings. Missing them dropped the report.
// M22 slice 14 (#281): steps / iterations / api_calls are the same
// count under agent-framework spellings.
// M22 slice 15 (#283): OpenAI Agents usage.requests, CrewAI
// successful_requests, stepCount/num_steps/rounds are the same count.
const TURNS_KEYS = ['turns', 'turn_count', 'turnCount', 'num_turns', 'numTurns', 'total_turns', 'turns_used', 'steps', 'step_count', 'stepCount', 'num_steps', 'iterations', 'api_calls', 'request_count', 'num_requests', 'requests', 'successful_requests', 'rounds'];
// M22 slice 15 (#283): Bedrock JS cacheReadInputTokens, Vercel
// cachedInputTokens/cacheReadTokens, DeepSeek prompt_cache_hit_tokens.
const CACHE_READ_KEYS = ['cache_read', 'cacheRead', 'cache_read_tokens', 'cached_input_tokens', 'cache_read_input_tokens', 'cachedContentTokenCount', 'cacheReadInputTokenCount', 'cached_tokens', 'cacheReadInputTokens', 'cachedInputTokens', 'cacheReadTokens', 'prompt_cache_hit_tokens'];
const CACHE_WRITE_KEYS = ['cache_write', 'cacheWrite', 'cache_write_tokens', 'cache_creation_input_tokens', 'cacheWriteInputTokenCount', 'cacheWriteInputTokens', 'cacheWriteTokens'];

// M22 slice 4 (#261): only real numbers and plain numeric strings
// count. Number() coercion turned '' into 0, true into 1 and [99]
// into 99 — malformed reports must be ignored, not reinterpreted.
// M22 slice 9 (#271): sign/exponent numeric strings ("+99", "1e2")
// are plain numeric reports too — dropping them evaded the
// reported-turns cap exactly like a missing field. A non-finite
// report (JS Infinity, JSON 1e400, "1e400") reads as huge, not as
// absent — it is unambiguously over any cap. Capped at
// MAX_SAFE_INTEGER so the ledger stays JSON-representable.
// M22 slice 10 (#273): a BigInt report (99n) is a real count from
// a JS atom — typeof dropped it like a missing field.
// M22 slice 11 (#275): the BigInt/Infinity readings applied to
// turns only; token fields dropped the same reports entirely.
function pickValue(source, key) {
  if (!source || typeof source !== 'object') return null;
  // M22 slice 13 (#279): a throwing getter on a JS atom result
  // escaped extractTokenUsage and run() raw — read defensively,
  // an unreadable field is absent, never a crash.
  let raw;
  try { raw = source[key]; } catch { return null; }
  if (raw === Infinity) return Number.MAX_SAFE_INTEGER;
  if (typeof raw === 'bigint') {
    return raw > 0n
      ? Number(raw > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : raw)
      : null;
  }
  // M22 slice 15 (#283): the string 'Infinity' dropped while the
  // number and '1e400' read huge; a finite 1e308 entered uncapped
  // and overflowed the ledger to null on accumulation.
  if (typeof raw === 'string' && /^[+]?Infinity$/.test(raw.trim())) {
    return Number.MAX_SAFE_INTEGER;
  }
  const value = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string'
      && /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(raw.trim())
      ? Number(raw.trim()) : NaN);
  if (value === Infinity) return Number.MAX_SAFE_INTEGER;
  return Number.isFinite(value) && value >= 0
    ? Math.min(value, Number.MAX_SAFE_INTEGER)
    : null;
}

function pickTurnsValue(source, key) {
  return pickValue(source, key);
}

// Bare `input` / `output` are the normalized agent-stream usage shape
// ({ input, output, cache_read, cache_write }), but on an atom result those
// same field names usually hold payload text — only accept real numbers so
// a result like { output: "42" } is never misread as token usage.
function pickBareNumber(source, key) {
  if (!source || typeof source !== 'object') return null;
  let value;
  try { value = source[key]; } catch { return null; }
  // M22 slice 12 (#277): the bare agent-stream shape gets the same
  // Infinity/BigInt reading as the suffixed fields (slice 11) —
  // `input: Infinity` / `output: 999999n` were dropped entirely.
  // Strings stay rejected (payload text, see above).
  if (value === Infinity) return Number.MAX_SAFE_INTEGER;
  if (typeof value === 'bigint') {
    return value > 0n
      ? Number(value > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : value)
      : null;
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Extract a normalized token usage from an atom result, looking at the
 * result itself and at common nested containers (`usage`, `token_usage`,
 * `metrics`). Returns null when the atom reported nothing usable.
 *
 * M18 slice 2 (#224): the normalized shape also carries `turns`,
 * `cache_read` and `cache_write` — the two factors the M18 metering needs
 * per phase (cache_read is ~95% of the openflow arm's tokens, and it
 * decomposes as turns x per-turn footprint). When no explicit total is
 * reported, the total follows the bench caliber: input + output +
 * cache_read + cache_write.
 */
export function extractTokenUsage(result) {
  if (!result || typeof result !== 'object') return null;
  // M22 slice 9 (#271): array containers flatten — a report shaped
  // [{turns: 99}] or usage: [{turns: 99}] lost its turns entirely.
  // M22 slice 10 (#273): flatten recursively — usage: [[{turns}]]
  // nested one level deeper dropped the report the same way.
  // M22 slice 18 (#289): a revoked-proxy result threw out of
  // Array.isArray instead of reading as no usage, and
  // shared-reference nested arrays multiplied flatten entries
  // without bound (fanout 6 x depth 7 ~1s, deeper hangs the run
  // inside capture). Cap the flattened container count; a real
  // usage report never needs anywhere near the cap.
  let flattenBudget = 1024;
  const flatten = (value, depth = 0) => {
    let isArray = false;
    try { isArray = Array.isArray(value); } catch { return []; }
    if (isArray) {
      if (depth >= 8 || flattenBudget <= 0) return [];
      const out = [];
      let entries;
      try { entries = [...value]; } catch { return []; }
      for (const entry of entries) {
        if (flattenBudget <= 0) break;
        out.push(...flatten(entry, depth + 1));
      }
      return out;
    }
    if (value && typeof value === 'object') {
      if (flattenBudget <= 0) return [];
      flattenBudget -= 1;
      return [value];
    }
    return [];
  };
  const safeField = (obj, key) => {
    try { return obj?.[key]; } catch { return undefined; }
  };
  // M22 slice 15 (#283): a usage container carried as a JSON string
  // (usage: '{"turns":99}') dropped its whole report.
  const flattenParsed = (value) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try { return flatten(JSON.parse(trimmed)); } catch { return []; }
      }
      return [];
    }
    return flatten(value);
  };
  // M22 slice 13 (#279): LangChain usage_metadata, Gemini
  // usageMetadata and tokenUsage containers dropped their whole
  // report — same container-alias hole as slice 10's turns keys.
  const containers = [
    ...flatten(result),
    ...flattenParsed(safeField(result, 'usage')),
    ...flattenParsed(safeField(result, 'token_usage')),
    ...flattenParsed(safeField(result, 'usage_metadata')),
    ...flattenParsed(safeField(result, 'usageMetadata')),
    ...flattenParsed(safeField(result, 'tokenUsage')),
    ...flattenParsed(safeField(result, 'metrics')),
    // M22 slice 15 (#283): CrewAI usage_metrics, LangChain
    // response_metadata and llm_output.token_usage containers.
    ...flattenParsed(safeField(result, 'usage_metrics')),
    ...flattenParsed(safeField(result, 'response_metadata')),
    ...flattenParsed(safeField(safeField(result, 'llm_output'), 'token_usage')),
  ];
  // M22 slice 14 (#281): OpenAI nests the cache count one level
  // down (usage.prompt_tokens_details.cached_tokens) — the details
  // objects are usage-shaped containers too.
  for (const container of [...containers]) {
    for (const key of ['prompt_tokens_details', 'input_tokens_details', 'completion_tokens_details', 'output_tokens_details', 'billed_units', 'inputTokenDetails', 'outputTokenDetails']) {
      containers.push(...flatten(safeField(container, key)));
    }
  }
  // M22 slice 9 (#271): generic wrapper containers (data / result)
  // contribute turns only — token fields keep accounting semantics
  // on the usage-shaped containers above, so payload tokens under
  // data are never misread as usage, but a wrapped turns report
  // still feeds the budget check. M22 slice 10 (#273): the wrapper
  // may itself wrap a usage container (data.usage.turns) — walk
  // wrapper/usage nesting for turns, bounded, turns-only.
  const turnContainers = [...containers];
  const walkWrappers = (value, depth) => {
    if (depth > 4 || turnContainers.length >= 1024) return;
    for (const entry of flatten(value)) {
      turnContainers.push(entry);
      for (const key of ['data', 'result', 'usage', 'token_usage', 'usage_metadata', 'usageMetadata', 'tokenUsage', 'metrics', 'meta', 'metadata', 'response', 'stats', 'payload', 'body', 'output', 'response_metadata', 'usage_metrics']) {
        const nested = safeField(entry, key);
        if (nested && typeof nested === 'object') walkWrappers(nested, depth + 1);
      }
    }
  };
  // M22 slice 13 (#279): meta / metadata / response / stats
  // wrappers hid turns the same way data/result did (slice 9).
  // M22 slice 14 (#281): payload / body / output wrappers too.
  for (const key of ['data', 'result', 'meta', 'metadata', 'response', 'stats', 'payload', 'body', 'output', 'response_metadata', 'usage_metrics']) {
    walkWrappers(safeField(result, key), 0);
  }
  // M22 slice 4 (#261): merge across containers. Returning the
  // first container with any field let a stray top-level
  // { tokens: 1 } shadow usage.turns and evade the phase-budget
  // check. M22 slice 11 (#275): first-non-null per field still let
  // a stray { total_tokens: 1 } / bare { input: 5 } shadow the
  // real usage.* report in the ledger — token fields take the max
  // across containers and aliases, the same fail-safe reading
  // turns got in slice 7. Divergent duplicates are a malformed
  // report; the larger value is the honest ledger entry.
  const pickAcross = (keys, bareKey = null) => {
    let best = null;
    for (const container of containers) {
      for (const key of keys) {
        const value = pickValue(container, key);
        if (value !== null && (best === null || value > best)) best = value;
      }
      if (bareKey) {
        const value = pickBareNumber(container, bareKey);
        if (value !== null && (best === null || value > best)) best = value;
      }
    }
    return best;
  };
  const input = pickAcross(INPUT_KEYS, 'input');
  const output = pickAcross(OUTPUT_KEYS, 'output');
  const cacheRead = pickAcross(CACHE_READ_KEYS);
  let cacheWrite = pickAcross(CACHE_WRITE_KEYS);
  // M22 slice 14 (#281): Anthropic reports cache creation as an
  // object (cache_creation: {ephemeral_5m_input_tokens,
  // ephemeral_1h_input_tokens}) — the scalar key list never saw it
  // and the ledger recorded cache_write 0. The two TTL buckets sum.
  for (const container of containers) {
    for (const key of ['cache_creation', 'cacheCreation']) {
      const creation = safeField(container, key);
      if (!creation || typeof creation !== 'object') continue;
      const sum = ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']
        .reduce((acc, field) => acc + (pickValue(creation, field) || 0), 0);
      if (sum > 0 && (cacheWrite === null || sum > cacheWrite)) cacheWrite = sum;
    }
  }
  // M22 slice 7 (#267): turns is the budget-checked field, so it
  // takes the max across containers and aliases — first-non-null
  // let a stray { turns: 0 } shadow usage.turns / turn_count and
  // evade the reported-turns cap. Divergent duplicates are a
  // malformed report; the larger value is the fail-safe reading.
  // Token fields keep first-non-null accounting semantics.
  let turns = null;
  for (const container of turnContainers) {
    for (const key of TURNS_KEYS) {
      const value = pickTurnsValue(container, key);
      if (value !== null && (turns === null || value > turns)) turns = value;
    }
  }
  let total = pickAcross(TOTAL_KEYS);
  if (total === null && (input !== null || output !== null || cacheRead !== null || cacheWrite !== null)) {
    total = (input || 0) + (output || 0) + (cacheRead || 0) + (cacheWrite || 0);
  }
  // M22 slice 12 (#277): an explicit total smaller than its own
  // components is a malformed report shadowing the ledger the same
  // way slice 11's stray fields did — {total_tokens: 1,
  // input_tokens: 999999} recorded total 1, and total 0 dropped
  // the tokens from the phase-cost row entirely. The floor is
  // max(input+output, cache_read+cache_write): under both the
  // Anthropic caliber (cache separate) and the OpenAI caliber
  // (cache a subset of input) a real total is never below it.
  if (total !== null) {
    const floor = Math.max((input || 0) + (output || 0), (cacheRead || 0) + (cacheWrite || 0));
    if (floor > total) total = floor;
  }
  // M22 slice 3 (#259): turns alone is a usable report — an atom
  // that reports only { turns } must still feed the phase-budget
  // check, not be dropped for lack of token counts.
  if (total !== null || input !== null || output !== null || cacheRead !== null || cacheWrite !== null || turns !== null) {
    return {
      input: input || 0,
      output: output || 0,
      cache_read: cacheRead || 0,
      cache_write: cacheWrite || 0,
      turns: turns || 0,
      total: total || 0,
    };
  }
  return null;
}

export function emptyTokenUsage() {
  return { input: 0, output: 0, cache_read: 0, cache_write: 0, turns: 0, total: 0 };
}

export function addTokenUsage(accumulator, usage) {
  if (!usage) return accumulator;
  accumulator.input += usage.input || 0;
  accumulator.output += usage.output || 0;
  accumulator.cache_read = (accumulator.cache_read || 0) + (usage.cache_read || 0);
  accumulator.cache_write = (accumulator.cache_write || 0) + (usage.cache_write || 0);
  accumulator.turns = (accumulator.turns || 0) + (usage.turns || 0);
  accumulator.total += usage.total || 0;
  return accumulator;
}

/**
 * Build the per-phase cost report for one workflow run.
 *
 * phases: [{ phase_id, status, duration_ms, tokens? }]
 * wallClockMs: measured wall clock of the whole run.
 */
export function buildPhaseCostReport({ phases = [], wallClockMs = null, tolerancePct = PHASE_COST_TOLERANCE_PCT, recordedAt = null, workflowRunId = null, changeId = null } = {}) {
  const entries = phases.map((phase) => {
    const durationMs = Number.isFinite(Number(phase.duration_ms)) ? Math.max(0, Math.round(Number(phase.duration_ms))) : 0;
    return {
      phase_id: phase.phase_id || phase.id || 'unknown',
      status: phase.status || 'completed',
      duration_ms: durationMs,
      tokens: phase.tokens
        ? {
            input: phase.tokens.input || 0,
            output: phase.tokens.output || 0,
            cache_read: phase.tokens.cache_read || 0,
            cache_write: phase.tokens.cache_write || 0,
            turns: phase.tokens.turns || 0,
            total: phase.tokens.total || 0,
          }
        : null,
    };
  });

  const totalPhaseMs = entries.reduce((sum, entry) => sum + entry.duration_ms, 0);
  const wall = Number.isFinite(Number(wallClockMs)) && Number(wallClockMs) >= 0 ? Math.round(Number(wallClockMs)) : null;
  const unaccountedMs = wall === null ? null : wall - totalPhaseMs;
  const driftPct = wall !== null && wall > 0
    ? Math.round((Math.abs(unaccountedMs) / wall) * 10000) / 100
    : null;

  for (const entry of entries) {
    entry.duration_share = totalPhaseMs > 0
      ? Math.round((entry.duration_ms / totalPhaseMs) * 10000) / 100
      : 0;
  }

  const tokens = entries.reduce(
    (acc, entry) => (entry.tokens ? addTokenUsage(acc, entry.tokens) : acc),
    emptyTokenUsage(),
  );
  // M22 slice 4 (#261): a turns-only report is still accounting
  // evidence; gating on total > 0 dropped it from the report/ledger.
  // M22 slice 12 (#277): any reported field is accounting evidence
  // — gating on total/turns dropped input-only reports.
  const anyTokens = entries.some((entry) => entry.tokens
    && Object.values(entry.tokens).some((value) => value > 0));

  return {
    workflow_run_id: workflowRunId || null,
    change_id: changeId || null,
    phases: entries,
    total_phase_ms: totalPhaseMs,
    wall_clock_ms: wall,
    unaccounted_ms: unaccountedMs,
    drift_pct: driftPct,
    tolerance_pct: tolerancePct,
    within_tolerance: driftPct === null ? null : driftPct <= tolerancePct,
    tokens: anyTokens ? tokens : null,
    recorded_at: recordedAt || new Date().toISOString(),
  };
}

/**
 * Flatten a phase cost report into ledger rows: one row per phase, keyed
 * by the workflow run id so rows can be joined back to the run (and, in
 * the bench harness, to the runs jsonl row of the same run). Phases whose
 * atoms reported no usage still get a row, with zeroed token fields — the
 * phase boundary itself is metering evidence.
 */
export function phaseCostLedgerRows(report) {
  if (!report || !Array.isArray(report.phases)) return [];
  return report.phases.map((phase) => ({
    workflow_run_id: report.workflow_run_id || null,
    change_id: report.change_id || null,
    phase: phase.phase_id,
    status: phase.status,
    duration_ms: phase.duration_ms,
    turns: phase.tokens?.turns || 0,
    input: phase.tokens?.input || 0,
    output: phase.tokens?.output || 0,
    cache_read: phase.tokens?.cache_read || 0,
    cache_write: phase.tokens?.cache_write || 0,
    total: phase.tokens?.total || 0,
    recorded_at: report.recorded_at || null,
  }));
}
