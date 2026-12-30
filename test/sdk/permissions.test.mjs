import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { createCodemodeExtension, createReadToolDefinition } from '@earendil-works/pi-coding-agent';
import { call, entry, launch, open, wait, workspace } from './fixture.mjs';

const { createBrowser } = await entry('browser');
const { default: store } = await entry('store');
const codeMode = createCodemodeExtension({ models: false });

// A script gets callable operations, not the model's declarations. A delegate can
// still inherit a model-only reader, even though its immediate caller can't use it.
test('jobs preserve a positive snapshot, model-only inheritance and host exclusions without adding a shell', async t => {
  const cwd = workspace();
  const reads = [];
  const code = `
    const blocked = {};
    for (const [name,args] of Object.entries({browser:{method:'schema'}, history:{}, read:{path:'job'},
      bash:{command:'touch bad'}, job_run:{command:'touch bad'}})) {
      try { await tools[name](args); } catch (e) { blocked[name] = String(e); }
    }
    const child = await tools.agent_run(${JSON.stringify(launch('leaf'))});
    const [leaf] = (await tools.wait({completionOf:child.id})).results;
    return {blocked, store:await tools.store_keys({}), leaf};`;
  const root = await open(t, {
    cwd, extensions: [createBrowser(join(cwd, 'offline')), store, codeMode], codemode: true,
    selected: ['read'], excludeTools: ['history', 'bash'],
    builtins: () => [{ name: 'read', label: 'Reader', description: 'Read one item', exposure: 'model-only',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      async execute(_, { path }) {
        reads.push(path);
        return { content: [{ type: 'text', text: `host:${path}` }], details: {} };
      } }],
    respond({ stage, tools, results }) {
      assert.ok(tools.includes('read'));
      if (stage === 'leaf') return results.read ?? call('read', { path: 'leaf' });
      if (results.wait) return results.wait;
      if (results.job_run) return wait(results.job_run);
      return [call('read', { path: 'root' }), call('job_run', { code })];
    },
  });
  const { session } = root;
  assert.ok(session.getCallableToolNames().includes('browser'));
  session.setActiveToolsByName(session.getActiveToolNames().filter(n => n !== 'browser'));
  assert.ok(!session.getCallableToolNames().includes('browser'));
  assert.equal(session.getToolDefinition('job_run').parameters.properties.command, undefined);
  const [job] = JSON.parse(await root.prompt()).results;
  assert.equal(job.reason, 'completed', JSON.stringify(job));
  const { blocked, leaf, store: keys } = JSON.parse(job.output.split(/Output:\n+/).at(-1));
  assert.equal(leaf.state, 'completed');
  assert.equal(leaf.result, 'host:leaf');
  assert.deepEqual(reads, ['root', 'leaf']);
  assert.deepEqual(keys, []);
  for (const name of ['browser', 'history', 'read', 'bash'])
    assert.match(blocked[name] ?? '', /does not exist/, `Unexpected job access to ${name}`);
  assert.match(blocked.job_run, /command|code/);
  assert.ok(!existsSync(join(cwd, 'bad')));
});

test('missing implementations fail agent and job setup before execution; the peer can use Pi’s local reader', async t => {
  const cwd = workspace();
  writeFileSync(join(cwd, 'proof'), 'local evidence');
  async function run(available) {
    let supplied = true;
    const root = await open(t, {
      cwd, extensions: [codeMode], codemode: true, selected: ['read'],
      builtins: cwd => supplied ? [createReadToolDefinition(cwd)] : [],
      respond({ stage, results }) {
        if (stage === 'leaf') return results.read ?? call('read', { path: 'proof' });
        if (results.wait) return results.wait;
        if (results.agent_run) return call('wait', {
          completionOf: [JSON.parse(results.agent_run).id, JSON.parse(results.job_run).id], timeout_ms: 15000,
        });
        return [call('agent_run', launch('leaf')), call('job_run', { code: `return await tools.read({path:'proof'})` })];
      },
    });
    supplied = available; // Simulate a host unable to construct a *fresh* definition.
    const [leaf, job] = JSON.parse(await root.prompt()).results;
    if (available) {
      assert.equal(leaf.result, 'local evidence');
      assert.equal(job.reason, 'completed');
      assert.match(job.output, /local evidence/);
    } else {
      assert.equal(leaf.state, 'error');
      assert.equal(job.reason, 'start_error');
      assert.match(leaf.error, /Host did not supply read/);
      assert.match(job.error, /Host did not supply read/);
      assert.ok(root.requests.every(r => r.stage === 'root'));
      assert.ok(!job.startedAt);
    }
  }
  await Promise.all([run(true), run(false)]);
});

test('extensions off keeps peer controls; profile and host vetoes override pins', async t => {
  const root = await open(t, {
    cwd: workspace(), extensions: [codeMode], excludeTools: ['bash'],
    profiles: { peer: { tools: ['read', 'bash'], disallowedTools: ['read'], extensions: false } },
    respond({ stage, results, tools }) {
      if (stage === 'root') {
        assert.ok(!tools.includes('codemode'));
        if (results.wait) return results.wait;
        return results.agent_run ? wait(results.agent_run) : call('agent_run', launch('peer'));
      }
      assert.deepEqual(tools.toSorted(), ['processes', 'send', 'stop', 'wait']);
      if (!results.processes) return [call('processes', {}), call('read', { path: 'item' })];
      assert.equal(results.read, 'Tool read not found');
      return JSON.parse(results.processes).self;
    },
  });
  const [peer] = JSON.parse(await root.prompt()).results;
  assert.equal(peer.state, 'completed');
  assert.equal(peer.result, peer.id);
});

test('tool images reach the child provider only when enabled for that root', async t => {
  const cwd = workspace();
  const image = { type: 'image', mimeType: 'image/png', data: 'AA==' };
  function preview(pi) {
    pi.registerTool({ name: 'preview', label: 'Preview', description: 'Image fixture',
      parameters: { type: 'object', properties: {} }, async execute() { return { content: [image], details: {} }; } });
  }
  async function check(blockImages) {
    const root = await open(t, {
      cwd, extensions: [preview], piSettings: { images: { blockImages, autoResize: false } },
      respond({ stage, results }) {
        if (results.preview === undefined) return call('preview', {});
        if (stage === 'leaf') return 'finished';
        if (results.wait) return results.wait;
        return results.agent_run ? wait(results.agent_run) : call('agent_run', launch('leaf'));
      },
    });
    const [leaf] = JSON.parse(await root.prompt()).results;
    assert.equal(leaf.state, 'completed');
    for (const stage of ['root', 'leaf']) {
      const { messages } = root.requests.findLast(r => r.stage === stage);
      const result = messages.find(m => m.role === 'toolResult' && m.toolName === 'preview');
      assert.deepEqual(result.content, [blockImages ? { type: 'text', text: 'Image reading is disabled.' } : image]);
    }
  }
  await Promise.all([check(false), check(true)]);
});

test('Code Mode only and image settings survive delegation through a script job', async t => {
  const observed = [];
  function settings(pi) {
    pi.on('session_start', () => {
      const { images, codemode } = pi.getSettings();
      observed.push([images?.blockImages, codemode?.mode]);
    });
  }
  const job = `
    const child = await tools.agent_run(${JSON.stringify(launch('leaf'))});
    return (await tools.wait({completionOf:child.id})).results[0].result;`;
  const root = await open(t, {
    cwd: workspace(), codemode: true, extensions: [codeMode, settings],
    piSettings: { codemode: { mode: 'only' }, images: { blockImages: true } },
    respond({ stage, results }) {
      if (stage === 'leaf') return 'leaf reached';
      return results.codemode ?? call('codemode', { code: `
        const job = await tools.job_run({code:${JSON.stringify(job)}});
        return (await tools.wait({completionOf:job.id})).results[0].output;` });
    },
  });
  assert.match(await root.prompt(), /leaf reached/);
  assert.deepEqual(root.requests.map(r => r.stage), ['root', 'leaf', 'root']);
  for (const { tools } of root.requests) assert.deepEqual(tools, ['codemode']);
  assert.deepEqual(observed, [[true, 'only'], [true, 'only'], [true, 'only']]);
});

test('System only advertises SDK jobs with Code Mode active and never promises a local shell', async t => {
  const { default: system } = await entry('system');
  const snapshots = [];
  const root = await open(t, {
    cwd: workspace(), name: null, extensions: [system, codeMode], codemode: true,
    respond({ messages, tools }) {
      snapshots.push({ prompt: getCurrentSystemPrompt(messages), tools });
      return 'ok';
    },
  });
  await root.prompt();
  root.session.setActiveToolsByName(root.session.getActiveToolNames().filter(n => n !== 'codemode'));
  await root.prompt();
  assert.ok(snapshots[0].tools.includes('job_run'));
  assert.match(snapshots[0].prompt, /Background jobs run JavaScript programs\./);
  assert.ok(!snapshots[1].tools.includes('job_run'));
  assert.doesNotMatch(snapshots[1].prompt, /Background jobs run/);
});
