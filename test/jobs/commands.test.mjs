import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';
import { setup } from './harness.mjs';
const plain = { fg: (_, s) => s };

test('job_run hides the command on collapse, shows actual arguments on expansion and caches the last width', async t => {
  const f = await setup(t);
  assert.deepEqual([...f.tools.keys()], ['job_run', 'processes', 'send', 'wait', 'stop']);
  const tool = f.tools.get('job_run');
  const args = { command: 'printf private', label: 'Check\tthe release', notify: true };
  const value = await f.call('job_run', args);
  const content = [{type:'text', text: JSON.stringify(value)}];
  const ctx = { args, state: {} };
  const card = tool.renderResult({ content }, {}, plain, ctx);
  const wide = card.render(80);
  assert.deepEqual(wide, ['▸ ↗ Check the release · notify when done']);
  assert.equal(card.render(80), wide);
  assert.ok(visibleWidth(card.render(10)[0]) <= 10);
  assert.match(tool.renderCall(args, plain, {expanded:true}).render(100).join('\n'), /command: printf private/);
  assert.doesNotMatch(card.render(100).join(''), /private/);
  assert.deepEqual(tool.renderCall(args, plain, ctx).render(40), []);
  await f.end(value.id);
});

for (const mode of ['print', 'json', 'rpc']) test('/jobs diagnostics in ' + mode, async t => {
  const messages = [];
  const f = await setup(t, { mode, hasUI: mode === 'rpc', ui: { notify: (...args) => messages.push(args) } });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  await f.commands.get('jobs').handler('', f.ctx);
  const summary = 'No active background jobs in this conversation branch';
  assert.deepEqual(messages, mode === 'rpc' ? [[summary, 'info']] : []);
  assert.deepEqual(stderr.mock.calls.map(c => c.arguments[0]), mode === 'rpc' ? [] : ['Bitter Pi: ' + summary + '\n']);
});
