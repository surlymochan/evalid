import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ackPendingGate, listPendingGates, resolvePendingGatesDir } from '../src/core/pending-gates.js';

function makeProjectRoot() {
  return mkdtempSync(join(tmpdir(), 'evalid-pending-gates-'));
}

function writeGate(root, name, content) {
  const dir = resolvePendingGatesDir(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, name), typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  return resolve(dir, name);
}

test('resolves pending gates dir under .as-xflow', () => {
  assert.equal(resolvePendingGatesDir('/tmp/project'), resolve('/tmp/project', '.as-xflow', 'pending-gates'));
});

test('lists no gates when the directory does not exist', () => {
  const root = makeProjectRoot();
  try {
    assert.deepEqual(listPendingGates(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('skips non-json and invalid json files and attaches gate_file', () => {
  const root = makeProjectRoot();
  try {
    const gateFile = writeGate(root, 'design.json', { phase: 'design', status: 'pending' });
    writeGate(root, 'notes.txt', { phase: 'notes', status: 'pending' });
    writeGate(root, 'broken.json', '{not json');

    assert.deepEqual(listPendingGates(root), [{ phase: 'design', status: 'pending', gate_file: gateFile }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('excludes approved gates and sorts by created_at newest first', () => {
  const root = makeProjectRoot();
  try {
    writeGate(root, 'old.json', { phase: 'old', status: 'pending', created_at: '2026-01-01T00:00:00.000Z' });
    writeGate(root, 'new.json', { phase: 'new', status: 'pending', created_at: '2026-03-01T00:00:00.000Z' });
    writeGate(root, 'mid.json', { phase: 'mid', status: 'pending', created_at: '2026-02-01T00:00:00.000Z' });
    writeGate(root, 'done.json', { phase: 'done', status: 'approved', created_at: '2026-04-01T00:00:00.000Z' });

    assert.deepEqual(listPendingGates(root).map((gate) => gate.phase), ['new', 'mid', 'old']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ack throws for a missing gate and for invalid json', () => {
  const root = makeProjectRoot();
  try {
    assert.throws(() => ackPendingGate(root, 'design'), /^Error: Pending gate not found: .*design\.json$/);
    writeGate(root, 'design.json', '{not json');
    assert.throws(() => ackPendingGate(root, 'design'), /^Error: Pending gate is invalid JSON: .*design\.json$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ack approves the gate, persists it, and removes it from the pending list', () => {
  const root = makeProjectRoot();
  try {
    const gateFile = writeGate(root, 'design.json', { phase: 'design', status: 'pending' });
    writeGate(root, 'review.json', { phase: 'review', status: 'pending' });

    const acked = ackPendingGate(root, 'design');
    assert.equal(acked.status, 'approved');
    assert.equal(acked.approved_by, 'control-plane');
    assert.ok(!Number.isNaN(Date.parse(acked.approved_at)));
    assert.equal(acked.gate_file, gateFile);

    const persisted = JSON.parse(readFileSync(gateFile, 'utf8'));
    assert.equal(persisted.status, 'approved');
    assert.equal(persisted.approved_at, acked.approved_at);
    assert.equal(persisted.approved_by, 'control-plane');
    assert.deepEqual(listPendingGates(root).map((gate) => gate.phase), ['review']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ack honors approved_by and approvedBy options', () => {
  const root = makeProjectRoot();
  try {
    writeGate(root, 'design.json', { phase: 'design', status: 'pending' });
    writeGate(root, 'review.json', { phase: 'review', status: 'pending' });

    assert.equal(ackPendingGate(root, 'design', { approved_by: 'alice' }).approved_by, 'alice');
    assert.equal(ackPendingGate(root, 'review', { approvedBy: 'bob' }).approved_by, 'bob');
    assert.equal(JSON.parse(readFileSync(resolve(resolvePendingGatesDir(root), 'review.json'), 'utf8')).approved_by, 'bob');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
