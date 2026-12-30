import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { launch, open, workspace } from './fixture.mjs';

for (const fail of [true, false]) test(`initial child name is visible without announcing a change (startup ${fail ? 'fails' : 'succeeds'})`, async t => {
  const trace = [];
  let name;
  const root = await open(t, {
    cwd: workspace(),
    respond() { trace.push('provider'); return 'reply'; },
    childExtensions: [pi => {
      pi.on('session_info_changed', () => { trace.push('changed'); pi.sendUserMessage('greeting'); });
      pi.on('session_start', async (_, ctx) => {
        trace.push('start');
        name = ctx.sessionManager.getSessionName();
        await setImmediate();
        if (fail) throw Error('missing reader');
      });
      pi.on('session_shutdown', () => { trace.push('end'); });
    }],
  });
  const { session } = root;
  async function execute(tool, args) {
    const ctx = session.extensionRunner.createToolContext(tool);
    return (await session.getToolDefinition(tool).execute(tool, args, undefined, undefined, ctx)).structuredContent;
  }
  const { id } = await execute('agent_run', launch('leaf'));
  const [result] = (await execute('wait', { completionOf: id })).results;
  await root.close();
  assert.equal(name, `subagent-leaf#${id.slice(0, 8)}`);
  assert.deepEqual(trace, fail ? ['start', 'end'] : ['start', 'provider', 'end']);
  assert.equal(result.state, fail ? 'error' : 'completed');
  if (fail) assert.match(result.error, /missing reader/);
  else assert.equal(result.result, 'reply');
});
