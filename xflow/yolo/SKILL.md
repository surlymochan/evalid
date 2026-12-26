---
name: xflow:yolo
description: "轻量轨交付工作流：从 change-init 到 archive。适用于后端、文档、基础设施和小型 UI 改动。可复用 xflow:plan 产物，或在缺少 plan 时先补一轮通用规划。"
---

# Superflow Yolo — Track Execution Driver

This skill drives the lite workflow. It does not own a separate planning
track; planning is shared with `xflow:plan`.

## How to run

```bash
xflow workflow validate yolo
```

Then execute the workflow phases in order.

For a full run:

```bash
xflow workflow run yolo --title "<中文标题>" --change-type backend
```

Drive the run with one `workflow run` invocation per gate stop. Do not
step atoms one by one: every atom-by-atom round trip re-reads the whole
context, and the executor already runs each phase's atoms in one pass.

Driver turn discipline (M21 slice 3a, #248): pre-workflow exploration is
budgeted at 4 turns total — first turn batches `goal set` with the
reproduction and targeted greps in parallel, then the failing test, then
the first `workflow run`. Exploration turns carry at least 3 independent
parallel calls; read a whole function/section in one call instead of
paging a file with serial ranges across turns, and combine grep patterns
in one call. Deep exploration belongs in the execute phase, done once —
pre-workflow deep reading duplicates it. Never spend turns on
`xflow ... --help` or reading `.as-xflow/config.json` / pending-gates
files; a human-gate stop is cleared with `xflow gate ack <phase>` and the
same resume command. Incomplete localization is not a reason to delay the
first `workflow run` past turn 3 — starting late is the failure mode.
Late phases carry the same discipline (M21 slice 3b, #252):
verify-consistency at most 3 turns, archive at most 1 turn. In verify,
never re-read `plan.md` / `status.json` / spec artifacts to reconstruct
state; gate output plus the J6 `seal_partition` are the state, and only
`seal_drifted` files get a fresh read, batched in parallel. Archive is a
single resume command — no artifact re-reads or completeness
double-checking. When the workflow completes, stop: no diff/status
verification turn, final summary at most 3 lines. (Evidence: slice-2
small matrix outside-workflow was 60/131 turns, 41 of them exploration
before `goal set`; small2 verify+archive was 35/92 turns, 41% of
tokens, with the prefix still at 5–18 turns per cell.)

When `--change-id` is omitted and the current branch cannot provide one
(e.g. `main`), the run derives the change id from `--title` and prints it;
pass `--change-id` explicitly to override.

## Plan reuse rule

Planning rules (reuse, merged red-proof pass, boundaries) live in
`xflow:plan` and are not restated here. The yolo-specific duty: read
`.xflow/GOAL.md` before execution when present, and state in the final
verification summary whether the change
aligns with it, intentionally narrows it, or conflicts with it.

## State and context

- Project root: `process.env.XFLOW_PROJECT_ROOT || cwd`
- Project goal: `.xflow/GOAL.md` when present; use it as direction context only
- Change root: `specs/changes/${CHANGE_ID}/`
- Status file: `specs/changes/${CHANGE_ID}/status.json`

## Phase playbook

1. `change-init`
2. `brainstorm`
3. `design-check` if the change is frontend/UI
4. `proposal-freeze`
5. `proposal-consistency-check`
6. `plan`
7. `tdd` (red proof — sealed in the same pass as the plan, see below)
8. `openissue`
9. `set-in-progress`
10. `execute`
11. `verify-consistency`
12. `archive`

On the lite track, `brainstorm`, `proposal-freeze` and
`proposal-consistency-check` are skipped as ceremony (`lite_skip` in the
YAML): the proposal is scaffolded in `change-init` and consumed by `plan`
directly, direction decisions happen inside the plan pass, and no
human-gate stop is spent on brainstorm. The verification spine — tdd-red
and tdd-green seals, I6d, J1, J6 — is unchanged on both tracks.

On the lite track the red proof is sealed immediately after planning: the
pass that writes the plan also writes the failing test, so `tdd-red` only
runs and seals it — no second exploration pass, and the issue/branch
ceremony no longer sits between planning and the red proof.

Ceremony compression (M21 slice 1, #246): without `gh` or a git remote,
the executor conditionally skips the remote-ceremony atoms — A1/A2 in
`openissue`, A4 in `set-in-progress`, and K6/K3/K4/A5/A6 in `archive`
(archive slimming: K1 completeness + local status close-out only) — and
records `remote_ceremony.mode: local_only` in status.json. Do not retry
those steps manually in a local-only cell; there is no remote to reach.
Each phase also carries a `turn_budget` in the YAML. The unit is phase
ENTRIES (one per `workflow run` invocation/resume entering the phase),
not driver turns spent inside the phase — the executor cannot see
those; the driver-turn discipline above (verify ≤3, archive ≤1) is the
in-phase target, the YAML cap is the mechanical entry limit. Caps:
plan ≤6, openissue ≤3, set-in-progress ≤2, execute ≤6, tdd-green ≤3,
verify-consistency ≤3, archive ≤3. Exceeding a cap logs
`budget_exceeded`; ceremony/plan/archive auto-advance instead of
stop-looping on the same gate, while execute/tdd-green/verify are
`budget_action: fail_loud` — the run stops with
`phase_budget_exceeded` before atoms run. Fix the root cause, then
resume with `--budget-override` to reset that phase's entry counter
(logged as `budget_override`; it only bites on a phase at/over its
cap, so it cannot re-arm other phases); do not loop resumes against a
fail-loud stop. The verification spine (I6/J1/J6) and the `execute`
human gate never auto-advance. J1 de-duplicates against the sealed
I6a green proof when the command and tree are identical
(`deduplicated: true` in verify_proof.json); any tree drift re-runs
for real, so do not hand-run the full suite again in verify.

In `verify-consistency`, run the deterministic gates first. The J6 proof
(`specs/changes/${CHANGE_ID}/cr/review-0.json`) carries a `seal_partition`:
files whose bytes still match the green proof's sealed hashes
(`sealed_unchanged`) are exactly what the TDD gate verified — the review
pass does not re-read them. Only `seal_drifted` files (changed after the
green seal, or never sealed) get a fresh read. When `seal_partition` is
null there is no green seal to trust, and the review re-reads everything.

The workflow YAML is the canonical execution source for atom order, gates, and
artifact checks. This skill only explains the contract.

## Guardrails

- Planning rules live in `xflow:plan`; this skill does not restate them
- Do not treat `.xflow/GOAL.md` as executable scope; it is alignment context
  that must be reflected in the final verification summary
- Do not enter `set-in-progress` or `execute` unless doctor confirms the linked branch and checkout are ready
- Do not expose deleted top-level xflow utility skills as entry points
