import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

// M20 slice 3 prerequisite (#240): without gh / without a git remote /
// with the placeholder issue repo, the remote-ceremony chain
// (openissue -> set-in-progress -> E6 gates -> archive -> PR create)
// must complete locally with the degradation recorded in status.json
// instead of hard-failing into a driver resume loop. With gh + remote +
// a real repo configured, behavior is unchanged.

const REPO_ROOT = process.cwd();
const PY = spawnSync('which', ['python3'], { encoding: 'utf8' }).stdout.trim();
const GIT = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();

function makeBin(dir, { withGh = false, ghLog = null } = {}) {
  mkdirSync(dir, { recursive: true });
  symlinkSync(PY, join(dir, 'python3'));
  symlinkSync(GIT, join(dir, 'git'));
  if (withGh) {
    const gh = join(dir, 'gh');
    writeFileSync(gh, [
      '#!/bin/sh',
      ghLog ? `echo "$@" >> "${ghLog}"` : ':',
      'case "$1 $2" in',
      '  "issue create") echo "https://github.com/owner/real/issues/7" ;;',
      '  "issue view") echo \'{"number":7,"url":"https://github.com/owner/real/issues/7","title":"Real issue"}\' ;;',
      '  "api graphql") echo \'{"data":{"repository":{"issue":{"projectItems":{"nodes":[]}}}}}\' ;;',
      '  api\\ *)',
      '    case "$*" in',
      '      *"--method POST"*|*"--method PATCH"*) echo \'{"id":1}\' ;;',
      '      *) echo \'[]\' ;;',
      '    esac ;;',
      '  *) echo \'{}\' ;;',
      'esac',
      '',
    ].join('\n'), 'utf8');
    chmodSync(gh, 0o755);
  }
  return dir;
}

function env(binDir, home, extra = {}) {
  return {
    ...extra,
    PATH: binDir,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

function run(cmd, args, { cwd, env: e }) {
  return spawnSync(cmd, args, { cwd, env: e, encoding: 'utf8' });
}

function git(args, cwd, e) {
  const r = run(GIT, args, { cwd, env: e });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function py(script, args, cwd, e) {
  return run(PY, [resolve(REPO_ROOT, script), ...args], { cwd, env: e });
}

function initRepo(root, e) {
  mkdirSync(root, { recursive: true });
  git(['init', '-b', 'main', '.'], root, e);
  writeFileSync(join(root, 'tracked.txt'), 'base\n', 'utf8');
  git(['add', '.'], root, e);
  git(['commit', '-m', 'base'], root, e);
}

function readStatus(root, changeId) {
  return JSON.parse(readFileSync(
    resolve(root, 'specs', 'changes', changeId, 'status.json'), 'utf8'));
}

describe('openissue local degradation (#240)', () => {
  test('no gh / no remote / placeholder repo: full chain completes locally', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'evalid-local-degrade-'));
    try {
      const bin = makeBin(join(tmp, 'bin'));
      const e = env(bin, tmp);
      const root = join(tmp, 'repo');
      initRepo(root, e);
      const changeId = 'chg-local';

      // A1: placeholder repo exactly as yolo.yaml passes it, no title/body.
      let r = py('xflow/atoms/a1_issue_create_or_patch.py',
        ['--project-root', root, '--change-id', changeId, '--repo', 'owner/internal-tracker'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      let status = readStatus(root, changeId);
      assert.equal(status.remote_ceremony.mode, 'local_only');
      assert.deepEqual(
        [...status.remote_ceremony.reasons].sort(),
        ['gh_not_found', 'no_git_remote', 'placeholder_issue_repo']);
      assert.equal(status.issue_number, undefined);
      assert.equal(status.branch_name, 'main');
      assert.equal(status.checkout_path, root);
      assert.ok(existsSync(resolve(root, 'specs', 'changes', changeId, 'issue.md')));

      // A2 re-invokes the same flow: idempotent skip, no stop.
      r = py('xflow/atoms/a2_branch_create_and_link.py',
        ['--project-root', root, '--change-id', changeId, '--repo', 'owner/internal-tracker'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      assert.match(r.stdout, /already_prepared_local_only/);

      // E6 post-openissue gate passes (warn-visible degradation).
      r = py('xflow/atoms/e6_gate_local_precheck.py',
        ['--project-root', root, '--change-id', changeId, '--phase', 'post-openissue', '--json'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      let gate = JSON.parse(r.stdout);
      assert.equal(gate.ok, true);
      assert.ok(gate.checks.some((c) => c.name === 'remote-ceremony-local-only' && c.severity === 'warn'));

      // A4 set-in-progress + A3 doctor complete locally.
      r = py('xflow/atoms/a4_project_set_status.py',
        ['--project-root', root, '--change-id', changeId, '--target-status', 'In Progress'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      status = readStatus(root, changeId);
      assert.equal(status.execution_started, true);
      r = py('xflow/atoms/a3_repo_doctor.py',
        ['--project-root', root, '--change-id', changeId, '--json'], root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      assert.equal(JSON.parse(r.stdout).ok, true);

      // E6 pre-exec gate passes.
      r = py('xflow/atoms/e6_gate_local_precheck.py',
        ['--project-root', root, '--change-id', changeId, '--phase', 'pre-exec', '--json'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      assert.equal(JSON.parse(r.stdout).ok, true);

      // Archive with unstaged tracked changes (bench driver state):
      // local bookkeeping completes, push/close skipped, no refusal.
      writeFileSync(join(root, 'tracked.txt'), 'driver edit\n', 'utf8');
      const statusPath = resolve(root, 'specs', 'changes', changeId, 'status.json');
      status = readStatus(root, changeId);
      status.current_stage = 'verify';
      status.verification_status = 'passed';
      writeFileSync(statusPath, JSON.stringify(status, null, 2), 'utf8');
      r = py('xflow/atoms/a5_archive_commit_push_close.py',
        ['--project-root', root, '--change-id', changeId, '--push', '--close-issue'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      status = readStatus(root, changeId);
      assert.equal(status.archival_status, 'archived');
      assert.equal(status.git_publish.push, 'skipped_local_only');
      assert.ok(status.remote_ceremony.skipped.includes('archive_push'));

      // E6 pre-archive gate passes; A6 PR create skips cleanly.
      r = py('xflow/atoms/e6_gate_local_precheck.py',
        ['--project-root', root, '--change-id', changeId, '--phase', 'pre-archive', '--json'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      assert.equal(JSON.parse(r.stdout).ok, true);
      r = py('xflow/atoms/a6_pr_create.py',
        ['--project-root', root, '--change-id', changeId], root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      assert.equal(JSON.parse(r.stdout).skipped, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('placeholder repo degrades even when gh and remote exist; real repo keeps remote behavior', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'evalid-remote-ceremony-'));
    try {
      const ghLog = join(tmp, 'gh.log');
      const bin = makeBin(join(tmp, 'bin'), { withGh: true, ghLog });
      const root = join(tmp, 'repo');
      const bare = join(tmp, 'bare.git');
      // insteadOf via env config: fetch/push hit the local bare repo
      // while the recorded remote URL stays github-shaped.
      const e = env(bin, tmp, {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/owner/real.git',
      });
      initRepo(root, e);
      git(['init', '--bare', '-b', 'main', bare], tmp, e);
      git(['remote', 'add', 'origin', 'https://github.com/owner/real.git'], root, e);
      git(['push', 'origin', 'main'], root, e);

      // Placeholder repo: degrade, and never call gh.
      let r = py('xflow/openissue/scripts/open_issue_flow.py',
        ['--project-root', root, '--change-id', 'chg-placeholder',
         '--repo', 'owner/internal-tracker', '--title', 'T', '--body', 'B'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      let status = readStatus(root, 'chg-placeholder');
      assert.equal(status.remote_ceremony.mode, 'local_only');
      assert.deepEqual(status.remote_ceremony.reasons, ['placeholder_issue_repo']);
      assert.equal(existsSync(ghLog), false);

      // Real repo + gh + remote: original remote behavior, no marker.
      r = py('xflow/openissue/scripts/open_issue_flow.py',
        ['--project-root', root, '--change-id', 'chg-real',
         '--repo', 'owner/real', '--title', 'Real issue', '--body', 'Body'],
        root, e);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      status = readStatus(root, 'chg-real');
      assert.equal(status.remote_ceremony, undefined);
      assert.equal(status.issue_number, 7);
      assert.equal(status.issue_repo, 'owner/real');
      assert.match(status.branch_name, /^issue-7-chg-real$/);
      assert.match(readFileSync(ghLog, 'utf8'), /issue create --repo owner\/real/);
      // Linked branch was pushed to the (rewritten) remote.
      assert.match(git(['branch', '-r'], root, e), /origin\/issue-7-chg-real/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
