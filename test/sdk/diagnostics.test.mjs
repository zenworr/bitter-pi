import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { launch, open, workspace } from './fixture.mjs';

function charge(input) {
  return { kind: 'extension', provider: 'probe', model: 'meter',
    usage: { ...fauxAssistantMessage('').usage, input, totalTokens: input } };
}
function totals(manager) {
  return manager.getEntries().filter(e => e.type === 'usage' && e.provider === 'probe').map(e => e.usage.totalTokens);
}

for (const kind of ['agent', 'job']) test(`${kind}: failed binding and cleanup preserve both diagnostics and charges`,
  { timeout: 12000 }, async t => {
    const diagnostics = t.mock.method(console, 'error', () => {});
    let child;
    function meter(pi) {
      pi.on('session_start', (_, ctx) => {
        child = ctx.sessionManager;
        pi.appendUsage(charge(7));
      });
      pi.on('session_shutdown', async () => {
        await setImmediate();
        pi.appendUsage(charge(9));
        throw Error('secondary shutdown error');
      });
    }
    function fail(pi) {
      pi.on('session_start', () => { throw Error('primary startup error'); });
    }
    const root = await open(t, {
      cwd: workspace(), settings: { reportUsage: true }, codemode: true,
      extensions: [createCodemodeExtension({ models: false })], childExtensions: [meter, fail],
    });
    const { session } = root;
    async function execute(name, args) {
      const ctx = session.extensionRunner.createToolContext(name);
      return (await session.getToolDefinition(name).execute(name, args, undefined, undefined, ctx)).structuredContent;
    }
    const { id } = await execute(`${kind}_run`, kind === 'job' ? { code: 'return 3;' } : launch('leaf'));
    const { results: [result] } = await execute('wait', { completionOf: id, timeout_ms: 5000 });
    assert.deepEqual(totals(child), [7, 9]);
    assert.deepEqual(totals(session.sessionManager), [16]);
    await root.close();
    assert.deepEqual(totals(session.sessionManager), [16]);
    assert.deepEqual(root.requests, []);
    assert.match(result.error, /primary startup error/);
    if (kind === 'job') {
      assert.equal(result.reason, 'cleanup_error');
      assert.match(result.error, /secondary shutdown error/);
    } else {
      assert.equal(result.state, 'error');
      assert.equal(result.ownUsage.totalTokens, 16);
      const messages = diagnostics.mock.calls.flatMap(call => call.arguments).map(String).join(' ');
      assert.match(messages, /secondary shutdown error/);
    }
    assert.doesNotMatch(JSON.stringify(root.events), /primary startup error|secondary shutdown error/);
  });
