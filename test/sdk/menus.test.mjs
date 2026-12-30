import assert from 'node:assert/strict';
import test from 'node:test';
import { open, workspace } from './fixture.mjs';

test('concurrent first /agents Settings on independent same-cwd roots', async t => {
  const cwd = workspace();
  const roots = await Promise.all(['alpha','beta'].map(name => open(t, { cwd, profiles: { [name]: {} } })));
  async function check({ session }, name) {
    const runner = session.extensionRunner, ctx = runner.createCommandContext();
    const panels = [];
    await runner.getCommand('agents').handler('', { ...ctx, mode: 'rpc', hasUI: true,
      ui: { ...ctx.ui, notify(message) { throw Error(message); }, select: async (_, choices) => { panels.push(choices); return 'Settings'; } } });
    assert.ok(panels[0].some(s => s.startsWith(name + ' ')));
    assert.ok(panels[1].includes('Supplied by host'));
  }
  await Promise.all([check(roots[0], 'alpha'), check(roots[1], 'beta')]);
});
