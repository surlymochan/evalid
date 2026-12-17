/**
 * M20 slice 1 (#236): phase rows must trigger in a real external project.
 *
 * M19's 180-cell matrix produced 0/45 named phase rows because the
 * documented entry (`xflow workflow run workflows/yolo.yaml`) does not
 * exist outside this repo, and the one cell that found the alias stopped
 * at the change-init gate: pre-openissue requires issue.md, which the
 * scaffold never created, with an opaque {"ok":false} reason.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = process.cwd();
const CLI = resolve(REPO_ROOT, 'bin/evalid.js');

function tmpProject() {
  return mkdtempSync(join(tmpdir(), 'evalid-m20-'));
}

describe('M20 phase trigger chain', () => {
  test('documented workflows/yolo.yaml path resolves to the builtin in an external project', () => {
    const projectRoot = tmpProject();
    try {
      for (const arg of ['workflows/yolo.yaml', './workflows/corps.yaml', 'builtin:yolo']) {
        const result = spawnSync('node', [CLI, 'workflow', 'validate', arg, '--project-root', projectRoot], {
          cwd: projectRoot,
          encoding: 'utf8',
        });
        assert.equal(result.status, 0, `${arg}: ${result.stderr || result.stdout}`);
        assert.match(result.stdout, /is valid/);
      }
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('a project-local workflows/yolo.yaml still wins over the builtin', () => {
    const projectRoot = tmpProject();
    try {
      mkdirSync(resolve(projectRoot, 'workflows'), { recursive: true });
      writeFileSync(resolve(projectRoot, 'workflows/yolo.yaml'), 'not: [valid workflow\n');
      const result = spawnSync('node', [CLI, 'workflow', 'validate', 'workflows/yolo.yaml', '--project-root', projectRoot], {
        cwd: projectRoot,
        encoding: 'utf8',
      });
      assert.notEqual(result.status, 0, 'local invalid workflow must not be shadowed by the builtin');
      assert.match(result.stderr + result.stdout, /not: \[valid workflow/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('scaffold creates issue.md so the change-init gate can pass on first run', () => {
    const projectRoot = tmpProject();
    try {
      const result = spawnSync('python3', [
        'xflow/yolo/scripts/scaffold_specs_change.py',
        '--project-root', projectRoot,
        '--change-id', 'chg-m20',
        '--title', 'Fix the thing',
      ], { cwd: REPO_ROOT, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const issue = readFileSync(resolve(projectRoot, 'specs/changes/chg-m20/issue.md'), 'utf8');
      assert.match(issue, /Fix the thing/);
      assert.ok(issue.trim().length > 'Fix the thing'.length, 'issue.md must carry body content for the gate');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test('first workflow run in an external project logs named phases past change-init', () => {
    const projectRoot = tmpProject();
    const binDir = tmpProject();
    try {
      symlinkSync(resolve(REPO_ROOT, 'bin/xflow.js'), join(binDir, 'xflow'));
      symlinkSync(CLI, join(binDir, 'evalid'));
      writeFileSync(join(binDir, 'gh'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(binDir, 'gh'), 0o755);
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: projectRoot });
      writeFileSync(resolve(projectRoot, 'README.md'), 'hi\n');
      const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, CHANGE_ID: 'chg-m20-run' };
      const init = spawnSync('node', [CLI, 'init', '--project-root', projectRoot], { cwd: projectRoot, env, encoding: 'utf8' });
      assert.equal(init.status, 0, init.stderr || init.stdout);
      const run = spawnSync('node', [CLI, 'workflow', 'run', 'workflows/yolo.yaml', '--title', 'Fix the thing', '--change-type', 'backend', '--lite'], {
        cwd: projectRoot,
        env,
        encoding: 'utf8',
        timeout: 120_000,
      });
      const logPath = resolve(projectRoot, '.as-xflow/logs/execution.ndjson');
      assert.equal(existsSync(logPath), true, `execution log missing; run output: ${run.stdout}\n${run.stderr}`);
      const entries = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const started = entries.filter((e) => e.kind === 'phase_started').map((e) => e.phase_id);
      assert.ok(started.includes('change-init'), `phase_started missing change-init: ${started}`);
      assert.ok(
        started.some((phase) => phase !== 'change-init'),
        `run never advanced past change-init (started=${started}); output: ${run.stdout}\n${run.stderr}`,
      );
      assert.doesNotMatch(run.stderr, /Resume: xflow workflow run workflows\//);
      // M20 slice 2 (#238): the tdd-red stop must name the missing flags;
      // a bare resume line left the bench driver hand-editing instead.
      assert.match(run.stderr, /Resume: xflow workflow run yolo --tdd-red-command/);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
