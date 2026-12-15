import assert from 'node:assert/strict';
import test from 'node:test';
import receipts from '../../extensions/receipts.ts';
import { fixture } from '../history/history-fixture.mjs';

let observe;
receipts({ on(name, fn) { assert.equal(name, 'tool_result'); observe = fn; } });
const header = { type: 'text', text: 'Script completed\nWall time 1.2 seconds\nOutput:\n' };
const output = { type: 'text', text: 'explicit output' };
const event = (calls, extra) => ({ toolName: 'codemode', content: [header, output], details: { calls }, ...extra });
const failed = { name: 'bash', status: 'error', args: 'private args', error: 'private error' };
const ok = { name: 'read', status: 'ok', durationMs: 6 };

test('no patch for other tools, failed scripts, quick successes, hidden or incompatible results', () => {
  for (const extra of [{ toolName: 'bash' }, { parentToolCallId: 'p' }, { isError: true },
    { structuredContent: false }, { content: [] }, { content: [output] }, { details: {} }]) {
    assert.equal(observe(event([failed], extra)), undefined);
  }
  for (const calls of [null, [], [ok, ok], [ok, { ...ok, durationMs: 4999 }], [{ ...ok, durationMs: 5000 }], [null, { durationMs: Infinity }]])
    assert.equal(observe(event(calls)), undefined);
});

test('bounded receipt identifies launch order, not sums of concurrent spans; passes through original blocks', () => {
  const calls = [ok, { ...ok, name: 'global_history_file', durationMs: 10359.1 }, { ...ok, durationMs: 1135 }];
  const result = observe(event(calls));
  assert.match(result.content[0].text, /longest #2 global_history_file 10359ms/);
  assert.equal(result.content[1], output);
  const issues = [ok, failed, { ...failed, name: 'PRIVATE', status: 'cancelled' }, ...Array(101).fill(failed)];
  assert.equal(observe(event(issues)).content[0].text,
    'Script completed\nWall time 1.2 seconds [Nested: #2 bash error; #3 other cancelled; #4 bash error; +100 more]\nOutput:\n');
});

test('real QuickJS: resolved nonzero Bash stays usable; next inference sees status, not discarded output', async t => {
  const f = await fixture(() => {}, [receipts]);
  t.after(() => f.close());
  const { text, sent } = await f.run(`
    const result = await tools.bash({command: 'echo PRIVATE; exit 7'});
    if (result.exit_code !== 7) throw Error('lost exit code');
    return {handled: true};`);
  assert.match(text, /\[Nested: #1 bash error\]/);
  assert.deepEqual(JSON.parse(text.split('\nOutput:\n')[1]), {handled: true});
  assert.doesNotMatch(text, /PRIVATE/);
  const result = sent.findLast(m => m.role === 'toolResult');
  assert.equal(result.isError, false);
  assert.deepEqual(result.content.map(x => x.text).join('\n'), text);
  const clean = await f.run('return (await tools.bash({command: String.raw`printf "abc(\\n" | grep -Ec "\\("`})).output.trim()');
  assert.match(clean.text, /\n1$/);
  assert.doesNotMatch(clean.text, /Nested:/);
});
