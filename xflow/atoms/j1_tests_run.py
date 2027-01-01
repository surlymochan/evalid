#!/usr/bin/env python3
"""
J1.tests.run — Run planned verification commands, capture pass/fail proof.
Reads commands from plan.md (lines starting with ` ``` bash` blocks or --commands arg).

M7 slice 1 (#139): the proof also records which agent/model executed the
run, so `xflow trend` can group real ledgers by agent/model instead of
always showing unknown. Resolution order per field (agent, model):

  1. explicit --agent / --model flag — the executor passes its own real
     identity when it invokes J1;
  2. EVALID_AGENT / EVALID_MODEL environment variable;
  3. "unknown" — never invented; blank values count as missing.

`xflow trend` already treats a missing field as unknown, so proofs written
before M7 keep grouping under unknown without any backfill.

M22 slice 1 (#255): de-duplicate against the I6a green proof. When a
planned command is byte-identical to the sealed green command, the
green proof passed with its expectation met and a valid binding, and
the tree is unchanged since the seal (every sealed hash still matches,
same git HEAD, no unsealed dirty/untracked path outside the change
dir), J1 records the result as `deduplicated: true` instead of
re-running the full suite on the identical tree. Any drift — different
command, changed file, new unsealed file, moved HEAD, broken binding —
falls back to a real run. J1 stays a spine atom: it still attests the
same command on the same tree, it just stops paying for it twice.

M22 slice 8 (#269): drift invisible to `git status` also voids dedupe
— gitignored files created/edited after the seal (anchors recorded in
snapshot_scope at seal time), files hidden via .git/info/exclude, and
tracked files under --assume-unchanged / --skip-worktree. Status is
parsed with -z so non-ASCII sealed names dedupe instead of always
re-running.

M22 slice 9 (#271): deleted-at-seal files restored to HEAD content,
sealed-file mode/symlink drift, and empty-directory drift also void
dedupe.
"""
import sys, os, json, argparse, subprocess, re
from datetime import datetime, timezone

UNKNOWN = 'unknown'

def resolve_identity(flag_value, env_name):
    """Resolve one identity field: explicit flag > env var > 'unknown'."""
    for candidate in (flag_value, os.environ.get(env_name)):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return UNKNOWN

def extract_commands_from_plan(plan_path):
    """Extract bash commands from plan.md code blocks."""
    if not os.path.exists(plan_path):
        return []
    content = open(plan_path).read()
    # Find ```bash ... ``` blocks
    blocks = re.findall(r'```bash\n(.*?)```', content, re.DOTALL)
    commands = []
    for block in blocks:
        for line in block.strip().splitlines():
            line = line.strip()
            if line and not line.startswith('#'):
                commands.append(line)
    return commands

def normalize_commands(value):
    if isinstance(value, str):
        command = value.strip()
        return [command] if command else []
    if isinstance(value, list):
        commands = []
        for item in value:
            if isinstance(item, str) and item.strip():
                commands.append(item.strip())
            elif isinstance(item, dict) and isinstance(item.get('command'), str) and item.get('command').strip():
                commands.append(item['command'].strip())
        return commands
    return []

def extract_commands_from_change_contract(project_root, change_id):
    change_dir = os.path.join(project_root, 'specs', 'changes', change_id)
    candidates = [
        'plan.json',
        'corps-input.json',
        'yolo-input.json',
        'input.json',
        'intake.json',
    ]
    command_keys = [
        'verification_commands',
        'test_commands',
        'qa_commands',
        'commands',
    ]
    fallback_keys = [
        'tdd_green_command',
    ]
    for filename in candidates:
        path = os.path.join(change_dir, filename)
        if not os.path.exists(path):
            continue
        try:
            data = json.load(open(path))
        except (OSError, json.JSONDecodeError):
            continue
        for key in command_keys:
            commands = normalize_commands(data.get(key))
            if commands:
                return commands
        for key in fallback_keys:
            commands = normalize_commands(data.get(key))
            if commands:
                return commands
    return []

def load_green_proof(project_root, change_id):
    """Return the sealed I6a green proof dict, or None if unusable."""
    proof_path = os.path.join(
        project_root, 'specs', 'changes', change_id, 'tdd', 'green-0.json')
    try:
        with open(proof_path) as f:
            proof = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(proof, dict):
        return None
    if proof.get('phase') != 'green' or not proof.get('passed'):
        return None
    if not proof.get('expectation_met') or not proof.get('command'):
        return None
    if not isinstance(proof.get('file_hashes'), dict) or not proof['file_hashes']:
        return None
    try:
        import tdd_lib
        if tdd_lib.compute_binding(proof) != proof.get('binding'):
            return None
    except Exception:
        return None
    return proof


def green_proof_covers(project_root, change_id, command, proof):
    """True only when `proof` attests `command` on the current tree."""
    if proof is None or command != proof.get('command'):
        return False
    try:
        from pathlib import Path
        import tdd_lib
        root = Path(project_root).resolve()
        scope = proof.get('snapshot_scope') or {}
        stats = scope.get('file_stats') if isinstance(scope, dict) else None
        # M22 slice 10 (#273): force the re-hash — the stat anchor
        # alone is forgeable (same-size rewrite + ns mtime restore)
        # and dedupe skips the suite on this verdict.
        verdict = tdd_lib.verify_hashes_by_stat(
            root, proof['file_hashes'], stats, force_hash=True)
        if verdict['mismatched']:
            return False
        sealed_head = proof.get('git_head')
        if sealed_head and tdd_lib.git_head(root) != sealed_head:
            return False
        change_prefix = f'specs/changes/{change_id}/'
        # M22 slice 8 (#269): git status cannot see ignored files, so
        # ignored drift (created/edited after the seal, or hidden via
        # .git/info/exclude) deduped past a moved tree. The seal
        # records ignored-file anchors in snapshot_scope; require the
        # same set with the same anchors. A scoped proof without the
        # record (sealed before slice 8) cannot prove the ignored
        # tree — run for real once. Non-git legacy proofs (no scope)
        # keep the walk fallback below.
        if isinstance(scope, dict) and scope:
            sealed_ignored = scope.get('ignored', 'missing')
            if sealed_ignored == 'missing' or sealed_ignored is None:
                return False
            if tdd_lib.ignored_file_anchors(root) != sealed_ignored:
                return False
            # Tracked files hidden from status by --assume-unchanged
            # (lowercase tag) or --skip-worktree ('S') can drift
            # invisibly the same way; any such entry voids dedupe.
            ls = subprocess.run(
                ['git', 'ls-files', '-v', '-z'],
                cwd=project_root, capture_output=True, timeout=30)
            if ls.returncode != 0:
                return False
            for entry in ls.stdout.decode('utf-8', errors='replace').split('\0'):
                if len(entry) >= 2 and (entry[0].islower() or entry[0] == 'S'):
                    return False
            # M22 slice 9 (#271): a file deleted at seal time and
            # restored to its HEAD content afterwards leaves git
            # status clean and is not in file_hashes — the recorded
            # scope.deleted set was never checked, so dedupe
            # attested a tree without the file while it sat back
            # on disk. Deleted-at-seal paths must still be absent.
            for rel in scope.get('deleted') or []:
                if (root / rel).exists() or (root / rel).is_symlink():
                    return False
            # M22 slice 9 (#271): empty directories are invisible
            # to git status and ignored-file anchors alike; the
            # seal records the set, dedupe requires the same set.
            # A scoped proof without the record (sealed before
            # slice 9) cannot prove it — run for real once.
            sealed_empty = scope.get('empty_dirs', 'missing')
            if sealed_empty == 'missing' or sealed_empty is None:
                return False
            if tdd_lib.empty_dir_paths(root) != sealed_empty:
                return False
        # A file created/changed after the seal is not in file_hashes;
        # any dirty or untracked path outside the change dir that the
        # seal does not cover means the tree moved — run for real.
        # M22 slice 8 (#269): -z porcelain, like tdd_lib — the plain
        # form C-quotes non-ASCII paths, which never matched
        # file_hashes and silently disabled dedupe for such trees.
        status = subprocess.run(
            ['git', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
            cwd=project_root, capture_output=True, timeout=30)
        if status.returncode == 0:
            entries = status.stdout.decode('utf-8', errors='replace').split('\0')
            index = 0
            while index < len(entries):
                entry = entries[index]
                index += 1
                if len(entry) < 4:
                    continue
                code, path = entry[:2], entry[3:]
                if 'R' in code or 'C' in code:
                    index += 1  # rename/copy source path follows
                if not path or path.startswith(change_prefix):
                    continue
                # M22 slice 9 (#271): a sealed deletion is part of
                # the attested tree — status still lists it, but the
                # scope.deleted absence check above is its guard.
                if isinstance(scope, dict) and path in (scope.get('deleted') or []):
                    continue
                if path not in proof['file_hashes']:
                    return False
        else:
            # M22 slice 2 (#257): git status unavailable (non-git
            # project, dubious ownership, git error) must not skip
            # the unsealed-file check — a file created after the seal
            # is in neither file_hashes nor any status output, and
            # deduping past it attests a tree that never ran. Walk
            # the tree instead: any file outside the change dir that
            # the seal does not cover means the tree moved.
            for rel, _full in tdd_lib.iter_project_files(
                    root, change_prefix.rstrip('/')):
                if rel.startswith(change_prefix):
                    continue
                if rel not in proof['file_hashes']:
                    return False
        return True
    except Exception:
        return False


def verification_command_env():
    env = os.environ.copy()
    # J1's own orchestration change id should not alter the behavior of the
    # verification commands it runs. Commands that need a CHANGE_ID must set it.
    env.pop('CHANGE_ID', None)
    return env

def main():
    p = argparse.ArgumentParser()
    p.add_argument('--project-root', default='.')
    p.add_argument('--change-id', required=True)
    p.add_argument('--commands', nargs='*', help='Explicit commands to run')
    p.add_argument('--agent', default=None, help='Executing agent identity (e.g. pi, codex); defaults to EVALID_AGENT, else unknown')
    p.add_argument('--model', default=None, help='Executing model identity (e.g. minimax-m3.1-flash); defaults to EVALID_MODEL, else unknown')
    args = p.parse_args()

    commands = args.commands
    if not commands:
        plan_md = os.path.join(args.project_root, 'specs', 'changes', args.change_id, 'plan.md')
        commands = extract_commands_from_plan(plan_md)
    if not commands:
        commands = extract_commands_from_change_contract(args.project_root, args.change_id)

    if not commands:
        print(json.dumps({'ok': False, 'verdict': 'no_commands', 'message': 'No test commands found in plan.md or change contract'}))
        sys.exit(1)

    results = []
    all_passed = True
    command_env = verification_command_env()
    green_proof = load_green_proof(args.project_root, args.change_id)
    for cmd in commands:
        # M22 slice 1 (#255): same command, same sealed tree as the
        # I6a green proof — attest from the seal, don't re-run.
        if green_proof_covers(args.project_root, args.change_id, cmd, green_proof):
            results.append({
                'command': cmd,
                'exit_code': green_proof.get('exit_code', 0),
                'passed': True,
                'stdout_tail': (green_proof.get('stdout_tail') or '')[-1000:],
                'deduplicated': True,
                'deduplicated_from': 'i6a_green_proof',
            })
            continue
        # M22 slice 21 (#295): bounded runner. A timeout used to
        # crash the atom with a traceback and leave the previous
        # verify_proof.json in place — a stale all_passed proof
        # surviving a timed-out verify. Now it is a failed result
        # and the fresh proof below overwrites the stale one.
        import tdd_lib
        try:
            r = tdd_lib.run_bounded(cmd, shell=True, cwd=args.project_root, timeout=120, env=command_env)
            entry = {
                'command': cmd,
                'exit_code': r.returncode,
                'passed': r.returncode == 0,
                'stdout_tail': r.stdout[-1000:] if r.stdout else '',
            }
            if getattr(r, 'output_limit_exceeded', False):
                entry['output_limit_exceeded'] = True
        except subprocess.TimeoutExpired as exc:
            entry = {
                'command': cmd,
                'exit_code': -1,
                'passed': False,
                'timed_out': True,
                'stdout_tail': (exc.output or '')[-1000:],
            }
        all_passed = all_passed and entry['passed']
        results.append(entry)

    proof = {
        'all_passed': all_passed,
        'agent': resolve_identity(args.agent, 'EVALID_AGENT'),
        'model': resolve_identity(args.model, 'EVALID_MODEL'),
        'results': results,
        'recorded_at': datetime.now(timezone.utc).isoformat(),
    }

    proof_dir = os.path.join(args.project_root, 'specs', 'changes', args.change_id)
    os.makedirs(proof_dir, exist_ok=True)
    proof_file = os.path.join(proof_dir, 'verify_proof.json')
    with open(proof_file, 'w') as f:
        json.dump(proof, f, indent=2)

    print(json.dumps({'ok': all_passed, 'proof_file': proof_file, 'total': len(results), 'passed': sum(1 for r in results if r['passed'])}))
    sys.exit(0 if all_passed else 1)

if __name__ == '__main__':
    main()
