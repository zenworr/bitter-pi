import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { listing } from '../shared/listing.mjs';
import { call, open, workspace } from './fixture.mjs';

test('idle menu inherits model-only and indirect built-ins without activating a deselected tool or an external inbox',
  { timeout: 15000 }, async t => {
    const effects = [], ended = Promise.withResolvers();
    function tool(name, exposure) {
      return { name, exposure, label: name, description: name, parameters: { type: 'object', properties: {} },
        async execute() {
          effects.push(name);
          return { content: [{ type: 'text', text: `app-${name}` }], details: {} };
        } };
    }
    const { session, requests } = await open(t, {
      cwd: workspace(), codemode: true,
      builtins: () => [{ ...tool('read', 'model-only'), defaultActive: false }, { ...tool('find', 'direct'), defaultActive: false },
        tool('grep', 'codemode'), tool('ls', 'direct')],
      selected: ['read', 'grep', 'ls', 'find'], extensions: [createCodemodeExtension({ models: false }), pi => {
        pi.events.on('bitter-pi:agents:end', event => ended.resolve(event));
      }],
      respond({ stage, results }) {
        if (stage === 'root') return 'received';
        if (results.read) return 'done';
        return [call('read', {}), call('find', {}), call('codemode', { code: 'return await tools.grep({})' })];
      },
    });
    const runner = session.extensionRunner;
    const processes = session.getToolDefinition('processes');
    assert.doesNotMatch(processes.description, /socket/);
    const snapshot = await processes.execute('list', {}, undefined, undefined, runner.createToolContext('list'));
    assert.equal('socket' in listing(snapshot.structuredContent)[0], false);
    assert.ok(!session.getActiveToolNames().includes('read'));
    session.setActiveToolsByName([...session.getActiveToolNames().filter(n => n !== 'ls'), 'read', 'find']);
    const ctx = runner.createCommandContext();
    await runner.getCommand('agents').handler('', { ...ctx, mode: 'rpc', hasUI: true, ui: { ...ctx.ui,
      select: async (_, choices) => choices.find(s => s.startsWith('leaf ')) ?? 'Start agent', editor: async () => 'check',
    } });
    assert.equal((await ended.promise).state, 'completed');
    const child = requests.filter(r => r.stage === 'leaf');
    assert.deepEqual(child[0].tools.filter(n => ['read', 'grep', 'ls', 'find'].includes(n)).sort(), ['find', 'read']);
    assert.equal(child.at(-1).results.read, 'app-read');
    assert.equal(child.at(-1).results.find, 'app-find');
    assert.match(child.at(-1).results.codemode, /app-grep/);
    assert.deepEqual(effects.sort(), ['find', 'grep', 'read']);
  });
