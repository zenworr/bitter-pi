import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const cli = join(import.meta.dirname, '../../benchmarks/session.mjs');
const timestamp = '2025-03-01T10:00:00.000Z';
const text = text => ({ type: 'text', text });
const result = (toolName, fields = {}) => ({
  type: 'message', timestamp, id: '1234abcd', parentId: 'deadbeef',
  message: { role: 'toolResult', toolName, content: [], isError: false, ...fields },
});
function fixture(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'PRIVATE-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'PRIVATE.jsonl');
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\r\n'));
  return path;
}
function run(...args) {
  const proc = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.doesNotMatch(proc.stdout + proc.stderr, /PRIVATE/);
  return proc;
}
function report(...args) {
  const proc = run(...args);
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stderr, '');
  return JSON.parse(proc.stdout);
}

test('all physical results since the cutoff; only recorded timings and top-level text', t => {
  const path = fixture(t, [
    { type: 'session', cwd: '/PRIVATE' }, { type: 'message', message: { role: 'assistant', model: 'PRIVATE' } },
    { ...result('edit'), timestamp: '2025-03-01T09:59:59Z' },
    result('read', { durationMs: 0, content: [text('ab'), { type: 'image', data: 'PRIVATE' }, text('c')] }),
    { ...result('read', { isError: true, durationMs: 10, content: [text('x'.repeat(10000))] }), id: '00000002' },
    result('/PRIVATE', { content: [text('x'.repeat(10001))], details: { durationMs: 99, calls: [{ name: 'read' }] } }),
  ]);
  const r = report(path, '--since', '2025-03-01T11:00:00+01:00');
  assert.equal(r.results, 3);
  assert.equal(r.textChars, 20004);
  assert.equal(r.oversizedShare, 1 / 3);
  assert.equal(r.oversizedCharShare, 10001 / 20004);
  assert.deepEqual(r.topLevel.read, { count: 2, errors: 1, timed: 2, medianMs: 5, p95Ms: 10, maxMs: 10,
    textChars: 10003, maxTextChars: 10000 });
  assert.equal(r.topLevel.other.medianMs, null);
  assert.deepEqual(r.nested, {});
  assert.equal(report(path, '--since', '2025-03-02').oversizedShare, 0);
});

test('attributes named calls once, even on untimed scripts, without exposing tool payloads', t => {
  const failure = { name: 'bash', status: 'error', args: 'PRIVATE', error: 'PRIVATE', durationMs: 7 };
  const calls = [failure, failure, { name: 'PRIVATE', status: 'ok', durationMs: 8.5 }, { durationMs: 999 }];
  const r = report(fixture(t, [
    result('codemode', { durationMs: 10, content: [text('PRIVATE')], provider: 'PRIVATE', toolCallId: 'PRIVATE',
      details: { calls, fullOutputPath: '/PRIVATE' }, nestedCalls: { calls } }),
    result('codemode', { isError: true, details: { calls: [failure, { name: 'bash', status: 'cancelled' }] } }),
    { ...result('codemode', { durationMs: 4 }), id: '/PRIVATE', timestamp: 'PRIVATE' },
  ]));
  assert.equal(r.successfulScriptsWithErrors, 1);
  assert.deepEqual(r.nested.bash, { count: 4, errors: 3, timed: 3, medianMs: 7, p95Ms: 7, maxMs: 7 });
  assert.equal(r.nested.other.count, 1);
  assert.deepEqual(r.slowestScripts, [
    { timestamp, parentEntryId: '1234abcd', durationMs: 10, nestedErrors: 2, slowestNested: { name: 'other', durationMs: 8.5 } },
    { timestamp: null, parentEntryId: null, durationMs: 4, nestedErrors: 0, slowestNested: null },
  ]);
});

test('ranks by parent time, with nearest-rank p95 and bounded examples', t => {
  const rows = Array.from({ length: 20 }, (_, i) => result('codemode', { durationMs: 20 - i,
    details: { calls: [{ name: 'read', status: 'ok', durationMs: i }] } }));
  const r = report(fixture(t, rows.reverse()));
  assert.deepEqual(r.slowestScripts.map(s => s.durationMs), [20, 19, 18, 17, 16]);
  assert.deepEqual(r.slowestScripts[0].slowestNested, { name: 'read', durationMs: 0 });
  assert.equal(r.nested.read.p95Ms, 18);
  assert.equal(r.topLevel.codemode.p95Ms, 19);
});

test('usage, I/O and JSON errors never echo paths, arguments or input', t => {
  const path = fixture(t, []);
  writeFileSync(path, 'not JSON: PRIVATE');
  for (const args of [[], [path, path], [path, '--since', 'PRIVATE'], [path + '.missing'], [path]]) {
    const proc = run(...args);
    assert.equal(proc.status, 1);
    assert.equal(proc.stdout, '');
    assert.match(proc.stderr, /^(Usage:|Unable to read)/);
  }
});
