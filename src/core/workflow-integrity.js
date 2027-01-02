import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

// Verification spine (M21 #246): these atoms' failures are never
// auto-advanced past, even when a phase turn budget is exceeded.
// M22 slice 24 (#301): they are also never skippable — lite_skip /
// skip_when_local_only markers on a spine atom (or a lite_skip phase
// containing one, as atom or gate atom) silently removed the full
// test run / TDD seal / CR review from lite and local-only runs,
// and the loader accepted the shapes. Shared by loader (reject at
// load) and executor (fail loud on direct construction).
const SPINE_ATOM_PREFIXES = ['I6', 'J1.', 'J6.'];

export function isSpineAtom(atomId) {
  return SPINE_ATOM_PREFIXES.some((prefix) => String(atomId || '').startsWith(prefix));
}

export function spineSkipViolations(phase) {
  const violations = [];
  if (!phase || typeof phase !== 'object') return violations;
  for (const atomRef of phase.atoms || []) {
    if (!isSpineAtom(atomRef?.id)) continue;
    if (atomRef.lite_skip) {
      violations.push(`atom "${atomRef.id}" is verification spine and must not carry lite_skip`);
    }
    if (atomRef.skip_when_local_only) {
      violations.push(`atom "${atomRef.id}" is verification spine and must not carry skip_when_local_only`);
    }
  }
  if (phase.lite_skip) {
    const spineAtom = (phase.atoms || []).find((atomRef) => isSpineAtom(atomRef?.id));
    if (spineAtom) {
      violations.push(`phase is lite_skip but contains verification-spine atom "${spineAtom.id}"`);
    } else if (isSpineAtom(phase.gate?.atom)) {
      violations.push(`phase is lite_skip but its gate atom "${phase.gate.atom}" is verification spine`);
    }
  }
  return violations;
}

export const STRICT_CORPS_FORBIDDEN_ADAPTERS = new Set(['stub']);
export const STRICT_CORPS_FORBIDDEN_STATUSES = new Set(['task_queued', 'pencil_stubbed']);

export function stableStringify(value) {
  return JSON.stringify(sortForStableStringify(value));
}

function sortForStableStringify(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => sortForStableStringify(entry));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, sortForStableStringify(entry)]),
    );
  }
  return value;
}

export function hashPayload(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function buildLogEntryHash(entry) {
  const { entry_hash: _entryHash, ...payload } = entry || {};
  return hashPayload(payload);
}

export function validateExecutionLogChain(entries = [], options = {}) {
  const issues = [];
  let previousHash = options.initialPreviousHash || null;
  const allowExternalPreviousHash = options.allowExternalPreviousHash === true;
  entries.forEach((entry, index) => {
    const expectedPrevious = previousHash || null;
    if (!(index === 0 && allowExternalPreviousHash) && (entry.prev_hash || null) !== expectedPrevious) {
      issues.push(`execution_log_chain_prev_mismatch:${index}`);
    }
    const expectedHash = buildLogEntryHash(entry);
    if (entry.entry_hash !== expectedHash) {
      issues.push(`execution_log_chain_hash_mismatch:${index}`);
    }
    previousHash = entry.entry_hash || expectedHash;
  });
  return {
    ok: issues.length === 0,
    issues,
    entries_checked: entries.length,
  };
}

export function buildWorkflowManifest({ workflowPath = null, workflow = {}, phases = [], registry = {} }) {
  const referencedAtomIds = new Set();
  for (const phase of phases) {
    for (const atomRef of phase.atoms || []) {
      referencedAtomIds.add(atomRef.id);
    }
    if (phase.gate?.atom) {
      referencedAtomIds.add(phase.gate.atom);
    }
  }

  const atomEntries = [...referencedAtomIds].sort().map((atomId) => {
    const def = registry.atoms?.[atomId] || {};
    return {
      id: atomId,
      track: def.track || null,
      type: def.type || null,
      script: def.script || null,
      module: def.module || null,
      export: def.export || null,
      expected_artifact: def.expected_artifact || null,
      prompt_template: def.prompt_template || null,
      agent_adapter: def.agent_config?.adapter || null,
      requires_http: def.requires_http === true,
    };
  });

  const body = {
    version: 1,
    workflow_name: workflow.name || null,
    track: workflow.track || null,
    phase_count: phases.length,
    phase_ids: phases.map((phase) => phase.id),
    phases: phases.map((phase) => ({
      id: phase.id,
      required: phase.required !== false,
      atom_ids: (phase.atoms || []).map((atomRef) => atomRef.id),
      gate: {
        type: phase.gate?.type || 'skip',
        atom: phase.gate?.atom || null,
        on_fail: phase.gate?.on_fail || null,
      },
      artifacts: (phase.artifacts || []).map((artifact) => ({
        path: artifact.path || null,
        optional: artifact.optional === true,
      })),
    })),
    atoms: atomEntries,
  };

  // M22 slice 5 (#263): the manifest digest above never covered the
  // budget policy — editing turn_budget / budget_action (or adding
  // lite_skip / a condition) in the workflow YAML mid-change left
  // the digest unchanged, so the executor's integrity check waved
  // a raised cap straight past a fail-loud stop. The policy gets
  // its own digest, stamped into state alongside the manifest and
  // checked on resume. It is deliberately NOT folded into `digest`:
  // changing that formula would brick every in-flight change on
  // upgrade; a legacy state without a policy digest is accepted
  // once and stamped on its next save. Values are normalized the
  // way the executor reads them (phaseTurnBudget /
  // phaseBudgetAction), so a no-op YAML edit (absent vs explicit
  // auto_advance) does not trip the check.
  const executionPolicy = phases.map((phase) => {
    const budget = phase?.turn_budget;
    const turnBudget = Number.isInteger(budget) && budget > 0 ? budget : null;
    return {
      id: phase.id,
      turn_budget: turnBudget,
      budget_action: turnBudget
        ? (phase?.budget_action === 'fail_loud' ? 'fail_loud' : 'auto_advance')
        : null,
      lite_skip: phase?.lite_skip === true,
      condition: phase?.condition
        ? {
          input_field: phase.condition.input_field || null,
          equals: phase.condition.equals ?? null,
        }
        : null,
      preconditions: (phase?.preconditions || []).map((pre) => ({
        phase_artifact: pre?.phase_artifact || null,
        predicate: pre?.predicate || null,
      })),
      atoms: (phase?.atoms || []).map((atomRef) => ({
        id: atomRef.id,
        lite_skip: atomRef.lite_skip === true,
        skip_when_local_only: atomRef.skip_when_local_only === true,
      })),
    };
  });

  // M22 slice 10 (#273): the v1 policy never covered the arguments
  // atoms/gates run with, the registry agent config beyond the
  // adapter name, parallel grouping, or whether condition.equals
  // is present at all (absent vs null normalize identically in v1
  // but skip differently in the executor). Editing a verify
  // command in `with:` or swapping the agent model mid-change
  // left every digest unchanged. The v2 policy covers them; it
  // gets its own digest with the slice-5 migration semantics —
  // a stored stamp without v2 is accepted once and re-stamped,
  // a present-but-different v2 stops loud. Folding these into
  // the v1 digest would brick every in-flight change on upgrade.
  const executionPolicyV2 = {
    version: 2,
    parallel: workflow.parallel ?? null,
    phases: phases.map((phase) => ({
      id: phase.id,
      condition: phase?.condition
        ? {
          input_field: phase.condition.input_field || null,
          has_equals: Object.hasOwn(phase.condition, 'equals'),
          equals: phase.condition.equals ?? null,
        }
        : null,
      gate_with: phase?.gate?.with ?? null,
      atoms: (phase?.atoms || []).map((atomRef) => ({
        id: atomRef.id,
        with: atomRef.with ?? null,
        parallel_group: atomRef.parallel_group ?? null,
        parallel_weight: atomRef.parallel_weight ?? null,
        agent_config: registry.atoms?.[atomRef.id]?.agent_config ?? null,
        registry_parallel_weight: registry.atoms?.[atomRef.id]?.parallel_weight ?? null,
      })),
      gate_agent_config: phase?.gate?.atom
        ? (registry.atoms?.[phase.gate.atom]?.agent_config ?? null)
        : null,
    })),
  };

  // M22 slice 16 (#285): the v1/v2 policies never covered the
  // precondition `equals` value or the registry stub_config —
  // editing either mid-change (a stub verdict/summary that
  // fabricates a pass, a precondition target that always matches)
  // left every digest unchanged. The v3 policy covers them with
  // the same migration semantics as v2: a stored stamp without v3
  // is accepted once and re-stamped, a present-but-different v3
  // stops loud.
  const executionPolicyV3 = {
    version: 3,
    phases: phases.map((phase) => ({
      id: phase.id,
      preconditions: (phase?.preconditions || []).map((pre) => ({
        phase_artifact: pre?.phase_artifact || null,
        predicate: pre?.predicate || null,
        has_value: Boolean(pre) && Object.hasOwn(pre, 'value'),
        value: pre?.value ?? null,
      })),
      atoms: (phase?.atoms || []).map((atomRef) => ({
        id: atomRef.id,
        stub_config: registry.atoms?.[atomRef.id]?.stub_config ?? null,
      })),
      gate_stub_config: phase?.gate?.atom
        ? (registry.atoms?.[phase.gate.atom]?.stub_config ?? null)
        : null,
    })),
  };

  // M22 slice 20 (#293): the v1-v3 policies never covered the
  // deterministic atom execution bounds (registry timeout_ms /
  // max_output_bytes / kill_after_ms) — raising an atom timeout
  // mid-change left every digest unchanged. The v4 policy covers
  // them with the same migration semantics as v2/v3: a stored stamp
  // without v4 is accepted once and re-stamped, a present-but-
  // different v4 stops loud.
  const atomBounds = (atomId) => {
    const def = registry.atoms?.[atomId] || {};
    return {
      timeout_ms: def.timeout_ms ?? null,
      max_output_bytes: def.max_output_bytes ?? null,
      kill_after_ms: def.kill_after_ms ?? null,
    };
  };
  const executionPolicyV4 = {
    version: 4,
    phases: phases.map((phase) => ({
      id: phase.id,
      atoms: (phase?.atoms || []).map((atomRef) => ({
        id: atomRef.id,
        ...atomBounds(atomRef.id),
      })),
      gate_bounds: phase?.gate?.atom ? atomBounds(phase.gate.atom) : null,
    })),
  };

  return {
    ...body,
    workflow_path: workflowPath ? resolve(workflowPath) : null,
    digest: hashPayload(body),
    execution_policy: executionPolicy,
    execution_policy_digest: hashPayload(executionPolicy),
    execution_policy_v2: executionPolicyV2,
    execution_policy_v2_digest: hashPayload(executionPolicyV2),
    execution_policy_v3: executionPolicyV3,
    execution_policy_v3_digest: hashPayload(executionPolicyV3),
    execution_policy_v4: executionPolicyV4,
    execution_policy_v4_digest: hashPayload(executionPolicyV4),
  };
}
