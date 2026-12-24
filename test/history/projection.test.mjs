import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { historyFiles } from '../../src/history/index.ts';
import { messageRows } from '../../src/shared/pi-transcript.mjs';
import { assistant, user } from './history-fixture.mjs';

const text = value => ({ type: 'text', text: value });
const thinking = { type: 'thinking', thinking: 'private-reasoning' };
const call = { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'x' } };
const failed = (stopReason, content, errorMessage) => ({ ...assistant(content), stopReason, errorMessage });
const project = (entry, mode) => JSON.parse(JSON.stringify([...messageRows(entry, mode, entry.id)]));
const strip = rows => rows.map(({ timestamp, ...row }) => { assert(timestamp); return row; });

function exporter(t, sm) {
  const files = historyFiles();
  t.after(files.reset);
  return async () => {
    const { path, count } = await files.get('', sm);
    const raw = await readFile(path, 'utf8');
    const rows = raw.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.length, count);
    return { raw, rows: strip(rows) };
  };
}

test('failed, interrupted and cut-off replies stay identifiable in full transcripts', async t => {
  const sm = SessionManager.inMemory();
  const read = exporter(t, sm);
  const add = (...args) => sm.appendMessage(failed(...args));
  sm.appendMessage(user('go'));
  const empty = add('error', [], 'overloaded');
  await read(); // The rest arrives through the incremental path.
  const hidden = add('aborted', [thinking], 'Request was aborted');
  const partial = add('aborted', [thinking, text('Half an ans'), call, thinking], 'Request was aborted');
  const cut = add('length', [text('Cut off')]);
  const retried = add('error', [text('discarded attempt')], 'retried');
  sm.appendContextEdit(retried, null);
  const done = sm.appendMessage(assistant([text('Recovered')]));

  const expected = [
    { id: empty, role: 'assistant', text: '', stopReason: 'error', errorMessage: 'overloaded' },
    { id: hidden, role: 'assistant', text: '', stopReason: 'aborted', errorMessage: 'Request was aborted' },
    { id: partial + ':2', role: 'assistant', text: 'Half an ans', stopReason: 'aborted' },
    { id: partial + ':3', role: 'toolCall', tool: 'read', callId: 'call', arguments: { path: 'x' },
      stopReason: 'aborted', errorMessage: 'Request was aborted' },
    { id: cut, role: 'assistant', text: 'Cut off', stopReason: 'length' },
    { id: done, role: 'assistant', text: 'Recovered' },
  ];
  const { raw, rows } = await read();
  assert.deepEqual(rows.slice(1), expected);
  assert.doesNotMatch(raw, /private-reasoning|discarded attempt|retried/);
  const session = sm.getEntries().filter(e => e.type === 'message' && e.id !== retried);
  assert.deepEqual(strip(session.flatMap(e => project(e, 'session'))).slice(1), expected, 'Archive detail agrees');
});

test('prose marks partial replies without adding rows or error text', () => {
  const entry = message => ({ type: 'message', id: 'e', timestamp: 'now', message });
  const row = { id: 'e', timestamp: 'now', role: 'assistant' };
  assert.deepEqual(project(entry(failed('aborted', [text('Half')], 'secret')), 'prose'),
    [{ ...row, text: 'Half', stopReason: 'aborted' }]);
  for (const content of [[], [thinking], [text(' ')], [call]])
    assert.deepEqual(project(entry(failed('error', content, 'secret')), 'prose'), []);
  for (const reason of ['stop', 'toolUse'])
    assert.deepEqual(project(entry(failed(reason, [text('Done')])), 'prose'), [{ ...row, text: 'Done' }]);
});

test('a branch summary survives compaction but not an explicit edit', async t => {
  const sm = SessionManager.inMemory();
  const read = exporter(t, sm);
  const root = sm.appendMessage(user('root'));
  sm.appendMessage(user('abandoned work'));
  const id = sm.branchWithSummary(root, 'Tried the other parser.');
  sm.appendCompaction('Compacted.', null, 10);
  const { raw, rows } = await read();
  assert.deepEqual(rows.map(r => r.role), ['user', 'branchSummary', 'compaction']);
  assert.deepEqual(rows[1], { id, role: 'branchSummary', text: 'Tried the other parser.' });
  assert.doesNotMatch(raw, /abandoned work/);
  assert.deepEqual(strip(project(sm.getEntry(id), 'session')), [rows[1]]);
  assert.deepEqual(project(sm.getEntry(id), 'prose'), []);
  // Pi 1.11 won't create this edit via appendContextEdit; simulate a saved chain.
  const edit = { type: 'context_edit', id: 'edit', parentId: sm.getLeafId(), targetId: id, replacement: null };
  sm.getLeafEntry = () => edit;
  assert.deepEqual((await read()).rows.map(r => r.role), ['user', 'compaction']);
});

test('truncated user commands keep the location or loss of their full output', async t => {
  const sm = SessionManager.inMemory();
  const read = exporter(t, sm);
  const run = extra => sm.appendMessage({
    role: 'bashExecution', command: 'build', output: 'tail', exitCode: 0, cancelled: false, truncated: true,
    timestamp: Date.now(), ...extra,
  });
  run({ fullOutputPath: '/tmp/synthetic.log' });
  run({ fullOutputError: 'ENOSPC', fullOutputPath: { private: true } });
  run({ fullOutputPath: '/tmp/hidden.log', excludeFromContext: true });
  const { rows } = await read();
  assert.deepEqual(rows.map(r => [r.fullOutputPath, r.fullOutputError]),
    [['/tmp/synthetic.log', undefined], [undefined, 'ENOSPC']]);
  assert.deepEqual(strip(sm.getEntries().flatMap(e => project(e, 'session'))), rows);
  assert.deepEqual(sm.getEntries().flatMap(e => project(e, 'prose')), []);
});
