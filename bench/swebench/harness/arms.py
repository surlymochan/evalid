"""Arms for the SWE-bench Verified head-to-head. Every model call goes through run_pi.sh
(Pi coding agent + the one MiniMax model configured there), so the workflow is the only variable."""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import time
from pathlib import Path

import swe_env as E
from agent_env import per_run_uv_cache

RUN_PI = os.environ.get("RUN_PI", "<pi>/run_pi.sh")
DEPS = Path(os.environ.get("BENCH_DEPS", "<agents>/gity/bench-deps"))
SUPERPOWERS = DEPS / "superpowers"
OPENFLOW_PREFIX = E.ROOT / "deps" / "openflow-prefix"
OPENFLOW_TGZ = E.ROOT / "deps" / "surlymochan-openflow-0.2.1.tgz"
OPENSWARM_DIR = Path(os.environ.get("OPENSWARM_DIR", "<openswarm>"))
NODE22_BIN = "<node22>/bin"
CAP_S = 20 * 60

# Planner budget in seconds (default 600, override with EVALID_PLANNER_TIMEOUT_S):
# 600s keeps planner + executor inside the CAP_S 1200s cell budget (executor
# budget is derived from the remaining time, see arm_openswarm). Raising it
# trades executor time 1:1, so only raise it deliberately, never to the full cap.
PLANNER_TIMEOUT_S = int(os.environ.get("EVALID_PLANNER_TIMEOUT_S", "600"))
GIT = E.GIT

# Dead-end proxy (port 9 = discard) plus offline installer flags: the agent's shell gets no
# package-index or general web access, while the model API host stays reachable via no_proxy.
NO_NET_ENV = {
    "http_proxy": "http://127.0.0.1:9",
    "https_proxy": "http://127.0.0.1:9",
    "HTTP_PROXY": "http://127.0.0.1:9",
    "HTTPS_PROXY": "http://127.0.0.1:9",
    "ALL_PROXY": "http://127.0.0.1:9",
    "all_proxy": "http://127.0.0.1:9",
    "no_proxy": "api.minimaxi.com,api.deepseek.com,localhost,127.0.0.1",
    "NO_PROXY": "api.minimaxi.com,api.deepseek.com,localhost,127.0.0.1",
    "PIP_NO_INDEX": "1",
    "UV_OFFLINE": "1",
    "PIP_DISABLE_PIP_VERSION_CHECK": "1",
}

TAIL = "Implement it; run the relevant tests."


def base_prompt(inst, repo: Path, venv: Path) -> str:
    return (
        f"Resolve the GitHub issue below in the {inst['repo']} repository, checked out in the current "
        f"directory ({repo}).\n\n"
        f"The Python environment for this checkout is {venv}/bin/python (first on PATH as `python`); "
        f"the project is installed in it in editable mode. Run tests with: {E.visible_command(inst, venv)}\n\n"
        "Edit the non-test source files so the issue is resolved, keeping behaviour the issue does not ask to change.\n\n"
        f"<issue>\n{inst['problem_statement'].strip()}\n</issue>\n\n{TAIL}"
    )


# ---- privacy gate mirror (same patterns as run_pi.sh) so a refusal is caught before a run
_PATS = [r"(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abp]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})",
         r"-----BEGIN [A-Z ]*PRIVATE KEY-----", r"(?i)(password|passwd|密码)\s*[:=：]\s*\S+",
         r"(8/29|8月29|八月二十九|体检|病历|诊断|就医|用药|健康状况|银行卡|信用卡|卡号|CVV)"]


def gate_hits(t: str) -> list[str]:
    bad = [p for p in _PATS if re.search(p, t)]
    for m in re.finditer(r"(?:\d[ -]?){13,19}", t):
        d = [int(c) for c in m.group() if c.isdigit()]
        s = sum(x if i % 2 == len(d) % 2 else (x * 2 - 9 if x * 2 > 9 else x * 2) for i, x in enumerate(d))
        if s % 10 == 0:
            bad.append("card-like:" + m.group())
    return bad


def pi_events_usage(path: Path) -> dict:
    u = {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "turns": 0, "tool_calls": 0, "errors": []}
    if not path or not path.exists():
        return u
    for line in path.open(errors="replace"):
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") == "tool_execution_start":
            u["tool_calls"] += 1
        if e.get("type") == "message_end":
            m = e.get("message") or {}
            if m.get("role") != "assistant":
                continue
            u["turns"] += 1
            us = m.get("usage") or {}
            u["input"] += us.get("input", 0) or 0
            u["output"] += us.get("output", 0) or 0
            u["cache_read"] += us.get("cacheRead", 0) or 0
            u["cache_write"] += us.get("cacheWrite", 0) or 0
            if m.get("stopReason") == "error" or m.get("errorMessage"):
                u["errors"].append((m.get("errorMessage") or "error")[:300])
    return u


# Outer grace past run_pi's own --timeout before arms kills the process
# group. run_pi's deadline is only checked after a stdout line arrives, so
# a silently hung model endpoint never trips it (#242: 4 pi children, 60
# min, zero output, whole cells held their jobs slots until killed by
# hand). The grace covers run_pi's own timeout path (SIGTERM + up to 10s
# + record write) so the outer kill only fires when run_pi itself is stuck.
RUN_PI_GRACE_S = 60


def run_pi(task_id: str, workdir: Path, prompt: str, events: Path, timeout: int, env_extra: dict | None = None,
           label: str = "agent") -> dict:
    events.mkdir(parents=True, exist_ok=True)
    pf = events / f"{label}-prompt.md"
    pf.write_text(prompt)
    env = dict(os.environ)
    env.pop("VIRTUAL_ENV", None)
    env.update(env_extra or {})
    t0 = time.time()
    p = subprocess.Popen([RUN_PI, "--task-id", task_id, "--rw", "--workdir", str(workdir),
                          "--timeout", str(int(timeout)), "--effort", "high", "--prompt-file", str(pf)],
                         env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         stdin=subprocess.DEVNULL, start_new_session=True)
    timed_out = False
    try:
        stdout, stderr = p.communicate(timeout=int(timeout) + RUN_PI_GRACE_S)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            stdout, stderr = p.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            stdout, stderr = p.communicate()
    wall = time.time() - t0
    rec = None
    for line in reversed((stdout or "").strip().splitlines()):
        try:
            rec = json.loads(line)
            break
        except Exception:
            continue
    (events / f"{label}-run_pi.stderr.txt").write_text((stderr or "")[-5000:])
    out = {"label": label, "rc": 124 if timed_out else p.returncode,
           "wall_s": round(wall, 1), "record": rec, "timed_out": timed_out}
    if rec and rec.get("events_file"):
        src = Path(rec["events_file"])
        if src.exists():
            shutil.copy(src, events / f"{label}-events.jsonl")
        out["usage"] = pi_events_usage(events / f"{label}-events.jsonl")
    else:
        out["usage"] = pi_events_usage(None)
    return out


def path_env(venv: Path, *extra: str) -> dict:
    """PATH for the agent's shell plus NO_NET_ENV.

    The agent must work fully offline: it must not download newer upstream releases (which may
    already contain the fix being evaluated) or otherwise reach the package index / web, while
    the model API host stays reachable through no_proxy.
    """
    env = {"PATH": ":".join([f"{venv}/bin", *extra, os.environ["PATH"]])}
    env.update(NO_NET_ENV)
    # P0-3 (issue #5): never let an agent read the shared ~/.cache/uv, where
    # newer upstream releases may already contain the fix being evaluated.
    env["UV_CACHE_DIR"] = per_run_uv_cache(venv)
    return env


# ---------------------------------------------------------------- arms

def arm_baseline(inst, repo, venv, events, tid):
    return [run_pi(tid, repo, base_prompt(inst, repo, venv), events, CAP_S, path_env(venv))]


def _frontmatter(text):
    m = re.match(r"^---\n([\s\S]*?)\n---\n", text)
    meta = {}
    if m:
        for line in m.group(1).splitlines():
            if ":" in line and not line.startswith(" "):
                k, v = line.split(":", 1)
                meta[k.strip()] = v.strip().strip('"').strip("'")
    return meta, (text[m.end():] if m else text).strip()


def superpowers_context() -> str:
    """What superpowers v7.0.0's Pi package puts in front of the model: Pi's native skill list for
    the package's skills dir (resources_discover) and the using-superpowers bootstrap message
    (.pi/extensions/superpowers.ts). run_pi.sh runs with --no-extensions --no-skills, so the same
    text is placed at the top of the prompt instead."""
    tag = subprocess.run(["git", "-C", str(SUPERPOWERS), "describe", "--tags", "--exact-match"],
                         capture_output=True, text=True).stdout.strip()
    if tag != "v7.0.0":
        raise SystemExit(f"superpowers checkout is {tag!r}, expected v7.0.0")
    ext = (SUPERPOWERS / ".pi" / "extensions" / "superpowers.ts").read_text()
    mapping = re.search(r"function piToolMapping\(\): string \{\n\treturn `([\s\S]*?)`;\n\}", ext).group(1)
    mapping = mapping.replace("\\`", "`")
    lines = ["The following skills provide specialized instructions for specific tasks.",
             "Use the read tool to load a skill's file when the task matches its description.",
             "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
             "", "<available_skills>"]
    esc = lambda s: s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;").replace("'", "&apos;")
    for sk in sorted((SUPERPOWERS / "skills").glob("*/SKILL.md")):
        meta, _ = _frontmatter(sk.read_text())
        lines += ["  <skill>", f"    <name>{esc(meta.get('name', sk.parent.name))}</name>",
                  f"    <description>{esc(meta.get('description', ''))}</description>",
                  f"    <location>{sk}</location>", "  </skill>"]
    lines.append("</available_skills>")
    _, body = _frontmatter((SUPERPOWERS / "skills" / "using-superpowers" / "SKILL.md").read_text())
    boot = ("<EXTREMELY_IMPORTANT>\nsuperpowers:using-superpowers bootstrap for pi\n\nYou have superpowers.\n\n"
            "The using-superpowers skill content is included below and is already loaded for this Pi session. "
            "Follow it now. Do not try to load using-superpowers again.\n\n"
            f"{body}\n\n{mapping}\n</EXTREMELY_IMPORTANT>")
    return "\n".join(lines) + "\n\n" + boot


def arm_superpowers(inst, repo, venv, events, tid):
    prompt = superpowers_context() + "\n\n" + base_prompt(inst, repo, venv) + "\nUse the installed skills for this change."
    return [run_pi(tid, repo, prompt, events, CAP_S, path_env(venv))]


AGENTS_MD = """# OpenFlow project entry

Use openflow as the workflow source of truth. The tooling matrix for this install is `{matrix}`
(Generic CLI Agent row: `xflow assess --json`).
Start by running `xflow goal set "<project direction>" --project-root .` in the
same first turn as your first reproduction/location calls, then go straight to
the failing test and the first workflow run: pre-workflow exploration is
budgeted at 4 turns total (M21 slice 3a, #248: goal-before exploration was
41 of 60 outside-workflow turns in the slice-2 small matrix).
Do not run `xflow guide`, `xflow doctor`, `xflow goal audit`, any
`xflow ... --help`, or read `.as-xflow/config.json` / pending-gates files:
they are diagnostics for when setup looks wrong, not startup steps (M18 #224:
the old five-command startup cost five round trips and five output reads
before any work; --help/config archaeology appeared in 4/4 slice-2 cells).
For implementation, use `xflow:plan` first, then `xflow:yolo` or `xflow:corps`
without re-planning. Drive the workflow with the executor, one invocation
per gate stop: `xflow workflow run yolo --title "<issue title>" --change-type backend
--tdd-red-command "<failing-test command>" --tdd-green-command "<test command>"`
(the `yolo` alias resolves to the installed builtin; the tdd flags are
required or the run stops at tdd-red with no test command; do the phase's
work between stops, then re-run the same command to resume). Preserve the split
TDD order: tdd-red before execute, tdd-green after execute, with I6c quality proof.
Skill entry docs from this install: `{skills}`.
`xflow` is on PATH. Local contract: `.as-xflow/config.json`.
"""

# M20 slice 2 (#238): the drive sequence must ride in the prompt itself.
# Small-matrix evidence (raw-m20s2, 3 openflow cells): with only "Use the
# installed workflow tool" in the prompt and the sequence solely in the
# repo AGENTS.md, 2/3 drivers never invoked the workflow at all and the
# third found it late, then stopped at tdd-red for a missing
# --tdd-red-command and hand-edited instead of resuming. Named phase
# coverage was 1/3 cells. Inline the exact commands here.
#
# M21 slice 3a (#248): the sequence alone left pre-workflow exploration
# unbounded. Slice-2 small matrix (phases-m21-small, 4 cells): outside-
# workflow was 60/131 turns, of which 52 were the prefix before the first
# phase_started and 41 of those were exploration before `goal set`
# (serial sed paging, one grep variant / one repro hypothesis per turn,
# --help/config archaeology in 4/4 cells); the other 8 were the fixed
# 2-turn suffix (git diff/status + summary) after workflow completion.
# Deep pre-exploration also duplicates the execute phase's own reading.
# So the prompt now carries a pre-workflow turn budget, parallel-batch
# discipline, the exact gate-ack command, and stop-at-completion.
OPENFLOW_DRIVE = """Drive this change through the installed workflow tool, with a
pre-workflow budget of 4 turns total (every extra turn re-reads the whole
context; deep exploration belongs in the execute phase, done once):
Turn 1 (batch all independent calls in parallel): `xflow goal set
"<one-line direction>" --project-root .`, a reproduction of the issue, and
targeted greps for the implicated code (combine patterns with | in one
grep; read a whole function/section in one call, never page a file with
serial sed ranges across turns). Exploration turns must carry at least 3
independent parallel calls each.
Turn 2: write the failing test first (tdd-red seals it) in a new test file,
batching any last location reads in parallel. Do not hand-edit source yet.
Turn 3: start the workflow, even if localization is incomplete — starting
late is the failure mode, not starting under-explored; the execute phase
does the deep reading once:
   `xflow workflow run yolo --title "<issue title>" --change-type backend --tdd-red-command "{test_cmd}" --tdd-green-command "{test_cmd}"`
   (replace <test file> with the test file you wrote; both tdd flags are
   required, without them the run stops at tdd-red.)
Then: the workflow stops at gate boundaries. At each stop, do that phase's
work, then re-run the exact same `xflow workflow run yolo ...` command to
resume. If a stop says a human gate is pending, run
`xflow gate ack <phase>` (e.g. `xflow gate ack execute`) and resume the
same command. Never run `xflow --help`, `xflow gate --help`,
`xflow workflow --help`, or read `.as-xflow/config.json` /
`.as-xflow/pending-gates/*` — the commands above are the whole interface.
Do not abandon the workflow after a stop: resume it until it completes.
Late-phase budgets (M21 slice 3b, #252): verify-consistency gets at most
3 turns and archive at most 1 turn. In verify, do not re-read plan.md,
status.json, or other spec artifacts to reconstruct state — the gate
output and the J6 seal_partition are the state; sealed_unchanged files
are already verified, only seal_drifted files get a fresh read, batched
in parallel in one turn. Archive is a single resume command: no artifact
re-reads, no status.json inspection, no completeness double-checking.
When the workflow completes, stop immediately: no git diff/status
verification turn, final message at most 3 lines."""


def arm_openflow(inst, repo, venv, events, tid):
    pkg = OPENFLOW_PREFIX / "lib" / "node_modules" / "@surlymochan" / "openflow"
    version = json.loads((pkg / "package.json").read_text())["version"]
    if version != "0.2.1":
        raise SystemExit(f"openflow install is {version}, expected 0.2.1")
    env = path_env(venv, f"{OPENFLOW_PREFIX}/bin", NODE22_BIN)
    full_env = dict(os.environ, **env)
    E.sh(["xflow", "init", "--project-root", str(repo)], env=full_env)
    (repo / "AGENTS.md").write_text(AGENTS_MD.format(matrix=pkg / "docs" / "tooling-matrix.md", skills=pkg / "xflow"))
    E.sh(GIT + ["add", "-A"], cwd=repo)
    E.sh(GIT + ["commit", "-q", "-m", "Install OpenFlow project entry", "--no-verify"], cwd=repo)
    (events / "measure-from.txt").write_text(E.sh(GIT + ["rev-parse", "HEAD"], cwd=repo).stdout.strip())
    (events / "tool-version.json").write_text(json.dumps({"name": "openflow", "version": version,
                                                          "tarball_sha256": "49d17f9af87c04a85fe4fb4395da7b64249da65a5701fe22f1f44600e171b03f"}))
    prompt = (base_prompt(inst, repo, venv) + "\n\n"
              + OPENFLOW_DRIVE.format(test_cmd=E.tdd_command(inst, venv)))
    return [run_pi(tid, repo, prompt, events, CAP_S, env)]


PLANNER = """You are the planner in an openswarm workflow. Your only job is to write two files and stop.
Read only the skill text and the engineering task below. Do not run any shell command: do not reproduce
the issue, do not explore the repository, do not list files, do not search the filesystem, and do not
launch openswarm or any other program. Exploration is the executor's job, not yours — a planner that
explores never converges to writing the task file.

Write one self-contained task file for an executor that has none of this conversation, and only that file, to:
{task_file}

The file must include the goal, the files or areas to change, constraints, and acceptance criteria.
Also write a single shell command that checks the change (for example a pytest invocation of the
relevant existing test file, run from the repository root with {python}) to:
{verify_file}

The repository is {repo}. Do not modify any file inside the repository. Do not commit. The executor starts from a clean worktree.
Write both files, then stop — no further work is needed from you.

## openswarm skill

{skill}

## engineering task

{task}
"""


def shim_timeout_s(budget_min: int) -> int:
    """Seconds run_pi may spend inside one openswarm attempt.

    Must stay strictly below the openswarm budget (budget_min * 60s):
    openswarm kills the backend shim when the budget expires, so a
    SHIM_TIMEOUT of budget or more means the shim dies inside run_pi and
    never writes executor-*-record.json / executor-*-events.jsonl
    (M16 slice 2, #213: 840s budget vs 870s SHIM_TIMEOUT lost the whole
    executor events file for sympy__sympy-13878 r1). The 60s margin covers
    run_pi's own timeout path (SIGTERM + up to 10s grace, then the record
    print) plus the shim copying and catting the events file. The 30s floor
    keeps tiny budgets usable instead of collapsing to 0.
    """
    return max(30, budget_min * 60 - 60)


def arm_openswarm(inst, repo, venv, events, tid):
    rundir = repo.parent
    pdir = rundir / "planner"
    pdir.mkdir(exist_ok=True)
    task_file, verify_file = pdir / "executor-task.md", pdir / "verify.txt"
    commit = E.sh(["git", "-C", str(OPENSWARM_DIR), "rev-parse", "HEAD"]).stdout.strip()
    (events / "tool-version.json").write_text(json.dumps({"name": "openswarm", "commit": commit, "backend": "pi"}))
    t0 = time.time()
    plan = PLANNER.format(task_file=task_file, verify_file=verify_file, python=f"{venv}/bin/python", repo=repo,
                          skill=(OPENSWARM_DIR / "SKILL.md").read_text(), task=base_prompt(inst, repo, venv))
    # Planner budget PLANNER_TIMEOUT_S (default 600s, was 300s): the 300s cap was calibrated on DeepSeek,
    # whose planner finished in 87-244s on these 6 instances. With MiniMax
    # M3.1-Flash-Preview at high thinking the planner exceeds 300s on all 6
    # pilot2 cells — killed mid-work (rc 143) before writing the task file,
    # so the executor never ran and all 6 cells recorded false negatives.
    # 600s keeps planner + executor inside the CAP_S 1200s cell budget
    # (executor budget is derived from the remaining time, see below).
    # The PLANNER prompt additionally bans exploration (no commands, no
    # reproduction, no filesystem search): the 600s validation cell showed
    # the planner spending 13 turns / 23 tools exploring instead of
    # converging to the task file, so the budget alone cannot fix it.
    # Override via EVALID_PLANNER_TIMEOUT_S; default stays 600s (M16 slice 2, #211).
    calls = [run_pi(tid + "-plan", rundir, plan, events, PLANNER_TIMEOUT_S, path_env(venv), label="planner")]
    if task_file.exists():
        shutil.copy(task_file, events / "executor-task.md")
    if verify_file.exists():
        shutil.copy(verify_file, events / "verify.txt")
    E.sh(GIT + ["reset", "-q", "--hard", "HEAD"], cwd=repo)
    E.sh(GIT + ["clean", "-qfdx", "-e", ".venv"], cwd=repo)
    if not task_file.exists() or not task_file.read_text().strip():
        calls[0]["note"] = "planner did not write the task file"
        return calls
    remaining = CAP_S - (time.time() - t0)
    budget_min = max(1, int(remaining // 60) - 1)
    home = events / "openswarm-home"
    home.mkdir(exist_ok=True)
    # openswarm's default pi policy requires its isolated launcher; the bench
    # routes the pi backend through pi_shim.sh -> RUN_PI instead, so the
    # per-cell OPENSWARM_HOME opts out of isolation (else the executor is
    # unroutable and the arm silently records empty diffs, as in M19).
    (home / "policy.local.json").write_text(json.dumps(
        {"pi": {"require_isolation": False, "provider": None, "default_model": None}}))
    shim = Path(__file__).resolve().parent / "pi_shim.sh"
    # SHIM_TIMEOUT must stay below the openswarm budget (see shim_timeout_s):
    # a timeout of budget or more lets openswarm kill the shim before run_pi
    # returns, losing the executor events file (#213).
    env = dict(os.environ, **path_env(venv), OPENSWARM_HOME=str(home), OPENSWARM_PI_BIN=str(shim),
               SHIM_TASK_ID=tid + "-exec", SHIM_EVENTS=str(events), SHIM_TIMEOUT=str(shim_timeout_s(budget_min)))
    # Keep DEEPSEEK_API_KEY: openswarm is forced to --backend pi, so the Pi wrapper run_pi.sh it calls through the shim needs it and cannot route to its own deepseek backend.
    for k in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"):
        env.pop(k, None)
    cmd = ["python3", str(OPENSWARM_DIR / "bin" / "openswarm"), "run", "--backend", "pi", "--cwd", str(repo),
           "--task-file", str(task_file), "--title", inst["instance_id"], "--budget-minutes", str(budget_min),
           "--no-worktree"]
    verify = verify_file.read_text().strip().splitlines()[0].strip() if verify_file.exists() and verify_file.read_text().strip() else ""
    if verify:
        cmd += ["--verify", verify]
    t1 = time.time()
    p = subprocess.run(cmd, env=env, text=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=CAP_S + 120)
    (events / "openswarm-stdout.txt").write_text(p.stdout)
    (events / "openswarm.err").write_text(p.stderr[-8000:])
    ex = {"label": "executor", "rc": p.returncode, "wall_s": round(time.time() - t1, 1), "record": None}
    usage = pi_events_usage(None)
    for f in sorted(events.glob("executor-*-events.jsonl")):
        u = pi_events_usage(f)
        for k in ("input", "output", "cache_read", "cache_write", "turns", "tool_calls"):
            usage[k] += u[k]
        usage["errors"] += u["errors"]
    ex["usage"] = usage
    # merge the openswarm branch back so grading sees the executor's commit
    branches = E.sh(GIT + ["for-each-ref", "--format=%(refname:short)", "refs/heads/openswarm/"], cwd=repo).stdout.split()
    ex["branches"] = branches
    for b in branches:
        m = E.sh(GIT + ["merge", "-q", "--no-edit", b], cwd=repo, check=False)
        ex.setdefault("merge", []).append({"branch": b, "rc": m.returncode})
    return calls + [ex]


ARMS = {"baseline": arm_baseline, "superpowers": arm_superpowers, "openflow": arm_openflow, "openswarm": arm_openswarm}
