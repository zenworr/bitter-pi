import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fauxProvider, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { isChild } from '../../src/shared/children.ts';
import { program } from '../../src/jobs/program.ts';
import history from '../../extensions/history.ts';
import store from '../../extensions/store.ts';
import system from '../../extensions/system.ts';

const result = text => ({ content: [{ type: 'text', text }], details: {} });
const tool = (name, execute) => ({ name, label: name, description: name, parameters: Type.Object({}), execute });
const tokens = input => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input,
  cost: { input, output: 0, cacheRead: 0, cacheWrite: 0, total: input } });

async function fixture(t, allowOfflineProvider = false) {
  const home = mkdtempSync(join(tmpdir(), 'program-sdk-'));
  const cwd = join(home, 'project'), agent = join(home, 'agent');
  mkdirSync(join(cwd, '.pi', 'extensions'), { recursive: true });
  mkdirSync(agent);
  const env = process.env, argv = process.argv;
  process.env = { ...env, HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', TMPDIR: home };
  process.argv = [process.execPath, 'pi'];
  t.after(() => {
    process.env = env;
    process.argv = argv;
    rmSync(home, { recursive: true, force: true });
  });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ models: [{ id: 'offline', contextWindow: 8 }] });
  runtime.registerNativeProvider(faux.provider);
  const forbidden = [];
  for (const method of allowOfflineProvider ? [] : ['resolveModel', 'streamSimple', 'stream', 'complete', 'checkAuth', 'getAuth'])
    runtime[method] = () => { forbidden.push(method); throw Error(`Unscripted ${method}`); };
  t.after(() => { assert.deepEqual(forbidden, []); assert.equal(faux.state.callCount, 0); });
  const ctx = { cwd, trusted: true, model: faux.getModel(), modelRegistry: new ModelRegistry(runtime), tools: [] };
  const controller = new AbortController(), output = [], usage = [];
  const options = { ctx, signal: controller.signal, customTools: [], models: false,
    bind(api) { assert.ok(isChild(api)); }, output: (...args) => output.push(args), usage: (...args) => usage.push(args) };
  const run = (code, extra) => program({ ...options, code, ...extra });
  function extension(body) {
    writeFileSync(join(cwd, '.pi/extensions/job.js'), `export default function(pi) { ${body} }`);
  }
  return { ctx, cwd, agent, controller, run, output, usage, extension, runtime };
}

test('credential-free, virtual and missing models: one stock call, isolated store and no prompt expansion', async t => {
  const { ctx, agent, run, output, usage } = await fixture(t);
  let pi;
  for (const model of [ctx.model, { ...ctx.model, api: 'pi-virtual' }, undefined]) {
    ctx.model = model;
    await run(`text([typeof models, load('unique') ?? 'empty']); store('unique', 'new');
      await tools.sleep({seconds: 0.001}); return { note: '/new', value: load('unique') };`, {
      bind(api) { pi = api; assert.ok(isChild(api)); },
    });
    assert.throws(() => pi.getActiveTools(), /stale/);
    const [text, incomplete] = output.at(-1);
    assert.match(text, /\["undefined","empty"\][\s\S]*\{"note":"\/new","value":"new"\}$/);
    assert.equal(incomplete, false);
  }
  assert.equal(output.length, 3);
  assert.equal(usage.length, 0);
  assert.equal(existsSync(join(agent, 'settings.json')), false);
  assert.equal(existsSync(join(agent, 'sessions')), false);
});

test('--no-extensions keeps explicitly selected builtin:codemode but does not enable it alone', async t => {
  const { run, output } = await fixture(t);
  process.argv.push('--no-extensions', '--tools', '+codemode');
  await assert.rejects(run('return 42'), /Code Mode is unavailable/);
  process.argv.push('-e', 'builtin:codemode');
  await run('return 42');
  assert.match(output[0][0], /42$/);
});

test('job tools see CLI extension flags at startup and execution, including empty strings and boolean presence', async t => {
  const { ctx, run, output, extension } = await fixture(t);
  extension(`
    pi.registerFlag('target', { type: 'string', default: 'local' });
    pi.registerFlag('mark', { type: 'boolean', default: false });
    const flags = () => [pi.getFlag('target'), pi.getFlag('mark')];
    let started;
    pi.on('session_start', () => { started = flags(); });
    pi.registerTool({ name: 'probe', label: 'probe', description: 'probe', parameters: { type: 'object', properties: {} },
      async execute() { return { content: [{ type: 'text', text: JSON.stringify([started, flags()]) }], details: {} }; } });`);
  ctx.tools = ['probe'];
  for (const [args, expected] of [
    [[], ['local', false]],
    [['--target', 'staging', '--mark=false'], ['staging', true]],
    [['--target='], ['', false]],
  ]) {
    process.argv = [process.execPath, 'pi', ...args];
    await run('return await tools.probe({})');
    const [text] = output.at(-1);
    assert.ok(text.endsWith(JSON.stringify([expected, expected])), text);
  }
});

test('provider and virtual model registrations in a job never replace parent handlers', async t => {
  const { ctx, runtime, run } = await fixture(t, true);
  const router = { provider: 'fixture', id: 'router', name: 'parent', route() { throw Error('parent route'); } };
  runtime.registerVirtualModel(router);
  ctx.model = runtime.getModel('fixture', 'router');
  const replacement = fauxProvider({ models: [{ id: 'child-only' }] });
  let child;
  await run('return 42', { bind(pi) {
    pi.registerVirtualModel({ ...router, name: 'child', route() { pi.getActiveTools(); throw Error('child route'); } });
    pi.registerProvider(replacement.provider);
    pi.on('session_start', (_, c) => {
      child = [c.modelRegistry.find('fixture', 'router')?.name, c.modelRegistry.find('faux', 'child-only')?.id];
      pi.unregisterProvider('faux');
    });
  } });
  assert.deepEqual(child, ['child', 'child-only']);
  assert.equal(runtime.getModel('faux', 'offline')?.id, 'offline');
  assert.equal(runtime.getModel('fixture', 'router')?.name, 'parent');
  await assert.rejects(runtime.resolveModel(ctx.model, [], { reason: 'direct', thinkingLevel: 'off' }), /parent route/);
});

test('snapshot keeps callable and delegated tools, never SDK defaults, hidden, model-only or untrusted tools', async t => {
  const { ctx, run, output, extension } = await fixture(t);
  extension(`
    const add = (name, exposure) => pi.registerTool({ name, label: name, description: name, exposure,
      parameters: {type:'object',properties:{}}, async execute(){return {content:[{type:'text', text:name}],details:{}}} });
    add('deferred', 'deferred'); add('hidden', 'hidden'); add('solo', 'model-only');
    pi.on('session_start', () => { add('indirect', 'codemode'); add('extra', 'direct'); });
    pi.on('tool_result', e => e.toolName === 'indirect' ? { content:[{type:'text', text:'edited'}] } : undefined);
  `);
  ctx.tools = ['job_run', 'agent_run', 'deferred', 'indirect', 'hidden', 'solo'];
  const customTools = [tool('job_run', async () => result('nested')), tool('agent_run', async () => result('delegated')),
    tool('stop', async () => assert.fail('not supplied by caller'))];
  const pending = run(`text(await tools.deferred({})); text(await tools.indirect({}));
    text(await tools.job_run({})); text(await tools.agent_run({})); return ALL_TOOLS.map(t => t.name).sort();`, { customTools });
  ctx.tools.push('extra', 'bash');
  await pending;
  assert.match(output[0][0], /deferred[\s\S]+edited[\s\S]+nested[\s\S]+delegated/);
  assert.doesNotMatch(output[0][0], /extra|hidden|solo|bash|stop|read/);
  ctx.trusted = false;
  await assert.rejects(run('return await tools.indirect({})'), /indirect/);
});

test('real late stdio MCP registration, aliases and approval denial before the server sees a call', async t => {
  const { cwd, ctx, run, output, extension, controller } = await fixture(t);
  const log = join(cwd, 'calls');
  const server = join(cwd, 'server.mjs');
  writeFileSync(server, `
    import { createInterface } from 'node:readline';
    import { appendFileSync } from 'node:fs';
    createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line); if(id === undefined) return;
      let result = {};
      if(method === 'initialize') result = {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fake',version:'1'}};
      if(method === 'tools/list') result = {tools:['echo','ask','deny','secret','hang'].map(name=>({name,inputSchema:{type:'object',properties:{}}}))};
      if(method === 'tools/call') {
        appendFileSync(${JSON.stringify(log)}, params.name+'\\n');
        if (params.name === 'hang') { appendFileSync(${JSON.stringify(log)}, String(process.pid)); return; }
        result = {content:[{type:'text',text:'echoed'}]};
      }
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    });`);
  extension(`pi.on('tool_call', async (e,ctx) => {
    if (e.toolName.endsWith('__ask')) await ctx.ui.confirm('OK?', 'Approve');
    if (e.toolName.endsWith('__deny')) return {block:true,reason:'denied by child'};
  });`);
  for (const exposure of ['codemode', 'direct', 'deferred']) {
    writeFileSync(join(cwd, '.pi/mcp.json'), JSON.stringify({mcpServers:{fake:{command:process.execPath,args:[server],exposure}}}));
    ctx.tools = exposure === 'direct' ? ['mcp__fake__echo', 'mcp__fake__ask', 'mcp__fake__deny', 'mcp__fake__hang'] : [];
    await run(`for(const name of ['ask','deny','secret']) {
      try { await tools['mcp__fake__'+name]({}); throw Error('allowed'); } catch(e) { text(String(e)); }
    } return await tools.mcp.fake.echo({})`, {
      pending: exposure === 'direct' ? [] : ['mcp__fake'], excludeTools: ['mcp__fake__secret'],
    });
    const text = output.at(-1)[0];
    assert.match(text, /cannot open Pi dialogs[\s\S]+denied by child[\s\S]+secret[\s\S]+echoed/);
    assert.doesNotMatch(text, /Error: allowed/);
  }
  process.argv.push('--tools', 'job_run,codemode');
  writeFileSync(join(cwd, '.pi/mcp.json'), JSON.stringify({mcpServers:{fake:{command:process.execPath,args:[server],
    exposure:'codemode',toolExposure:{secret:'direct'}}}}));
  await run(`try { await tools.mcp.fake.secret({}); } catch { return await tools.mcp.fake.echo({}); }`, {pending:['mcp__fake']});
  assert.match(output.at(-1)[0], /echoed/);
  process.argv.splice(2, 2, '--tools', 'job_run,codemode,mcp__fake__hang', '--exclude-tools', 'mcp__fake__secret');
  await assert.rejects(run('return await tools.mcp.fake.echo({})', { pending: ['mcp__fake'] }), /echo/);
  process.argv.splice(2, 4, '--no-tools', '--tools', '+job_run,+codemode,+mcp__fake__hang');
  await assert.rejects(run('return await tools.mcp.fake.echo({})', { pending: ['mcp__fake'] }), /echo/);
  process.argv[4] += ',+mcp__fake__echo,-mcp__fake__echo';
  await assert.rejects(run('return await tools.mcp.fake.echo({})', { pending: ['mcp__fake'] }), /echo/);
  process.argv[4] += ',+mcp__fake__echo';
  await run('return await tools.mcp.fake.echo({})', { pending: ['mcp__fake'] });
  assert.match(output.at(-1)[0], /echoed/);
  process.argv.splice(2, 3, '--exclude-tools', 'mcp__fake__echo');
  ctx.tools = ['mcp__fake__echo', 'mcp__fake__hang'];
  await assert.rejects(run('return await tools.mcp.fake.echo({})'), /echo/);
  assert.equal(readFileSync(log, 'utf8'), 'echo\n'.repeat(5));

  // Cancel after dispatch, before the server replies. Closing the child must also close stdio.
  const pending = run('await tools.mcp.fake.hang({}); await tools.mcp.fake.deny({})');
  const pid = await t.waitFor(() => {
    const match = readFileSync(log, 'utf8').match(/hang\n(\d+)$/);
    assert.ok(match);
    return Number(match[1]);
  });
  controller.abort();
  await assert.rejects(pending, /abort/i);
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }));
});

function classifiers(runtime) {
  runtime.getModelOfType = (type, provider, id) => ({ type, provider, id });
  runtime.classify = async m => ({ stopReason: 'stop', answers: {}, usage: tokens(m.id === 'one' ? 3 : 7) });
  return `for (const id of ['one','two']) await models.classify({provider:'test',id}, {
    state:{},questions:{ok:{type:'bool',instructions:'OK?',criteria:{true:'yes',false:'no'}}}
  });`;
}

test('Code Mode catalog calls preserve private registry receivers and metering', async t => {
  const { ctx, run, runtime, usage } = await fixture(t);
  class Registry extends ModelRegistry {
    #calls = [];
    get calls() { return this.#calls; }
    getModelsOfType() { this.#calls.push('all'); return []; }
    async getAvailableOfType() { this.#calls.push('available'); return []; }
    getModelOfType(...args) { this.#calls.push('find'); return super.getModelOfType(...args); }
  }
  ctx.modelRegistry = new Registry(runtime);
  await run(`await models.getModelsOfType('classifier'); await models.getAvailableOfType('classifier');
    ${classifiers(runtime)}`, { models: true });
  assert.deepEqual(ctx.modelRegistry.calls, ['all', 'available', 'find', 'find']);
  assert.deepEqual(usage.map(([v]) => v.totalTokens), [10]);
});

test('mixed explicit model and nested tool usage counted once even on script error', async t => {
  const { runtime, ctx, run, output, usage } = await fixture(t);
  ctx.tools = ['meter'];
  await assert.rejects(run(`${classifiers(runtime)} text(await tools.meter({})); throw Error('script broke');`, {
    models: true, customTools: [tool('meter', async () => ({ ...result('before failure'), usage: tokens(5) }))],
    bind(pi) { pi.on('session_start', () => pi.appendUsage({kind:'fixture',provider:'a',model:'b',usage:tokens(2)})); },
  }), /script broke/);
  assert.equal(output.length, 1);
  assert.match(output[0][0], /before failure[\s\S]*script broke/);
  assert.deepEqual(usage.map(([v,p,m]) => [v.totalTokens,p,m]), [[2,'a','b'],[15,undefined,undefined]]);
});

test('user cancellation during sleep preserves both completed classifiers as one unattributed usage', async t => {
  const { runtime, run, usage, controller } = await fixture(t);
  const sleeping = Promise.withResolvers();
  const work = run(`${classifiers(runtime)} await tools.sleep({seconds:60});`, {
    models: true,
    bind(pi) { pi.on('tool_call', e => { if (e.toolName === 'sleep') sleeping.resolve(); }); },
  });
  await sleeping.promise;
  await delay(20); // let the nested call enter its timer before the user's abort
  controller.abort();
  await assert.rejects(work, /abort/i);
  assert.deepEqual(usage.map(([v,p,m]) => [v.totalTokens,v.cost.total,p,m]), [[10,10,undefined,undefined]]);
});

const classify = `models.classify({provider:'fixture',id:'judge'}, {
  state:{},questions:{ok:{type:'bool',instructions:'OK?',criteria:{true:'yes',false:'no'}}}
})`;
const images = `models.generateImages({provider:'fixture',id:'draw'}, {input:[{type:'text',text:'fixture'}]})`;

// Exercise Pi's own provider lookup, auth and Code Mode limiter without credentials or network.
function offlineModels(runtime, finish) {
  const faux = fauxProvider({ provider: 'fixture', models: [{ id: 'offline' }] });
  const judge = { ...faux.getModel(), id: 'judge', type: 'classifier' };
  const draw = { ...faux.getModel(), id: 'draw', type: 'image', output: ['image'] };
  runtime.registerNativeProvider({ ...faux.provider, getAllModels: () => [judge, draw],
    classify: async (_, __, { signal }) => ({ answers: {}, stopReason: 'stop', usage: await finish('judge', signal) }),
    generateImages: async (_, __, { signal }) => ({ output: [], stopReason: 'stop', usage: await finish('draw', signal) }),
  });
}

for (const mode of ['cancel', 'return']) test(`${mode} drains and charges in-flight classifier and image calls once`, async t => {
  const { runtime, ctx, controller, run, usage } = await fixture(t, true);
  const finished = [];
  let calls = 0;
  offlineModels(runtime, async (id, signal) => {
    if (++calls === 1) return tokens(2); // already included in Code Mode's tool result
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await delay(30); // provider reports final usage after the worker has exited
    finished.push(id);
    return tokens(id === 'judge' ? 7 : 11);
  });
  ctx.tools = ['barrier'];
  const started = () => t.waitFor(() => assert.equal(calls, 3));
  const barrier = tool('barrier', async () => { await started(); return result('started'); });
  const work = run(`await ${classify}; void ${classify}; void ${images}; await tools.barrier({});
    ${mode === 'cancel' ? 'await tools.sleep({seconds:60});' : ''} return 42;`, { models: true, customTools: [barrier] });
  if (mode === 'cancel') {
    await started();
    controller.abort();
    await assert.rejects(work, /abort/i);
  } else await work;
  assert.deepEqual(finished.sort(), ['draw','judge']);
  assert.deepEqual(usage.map(([v]) => [v.totalTokens, v.cost.total]), [[20,20]]);
});

test('a provider ignoring cancellation has bounded cleanup and cannot rewrite the recorded cost', async t => {
  const { runtime, run, controller, usage } = await fixture(t, true);
  const blocked = Promise.withResolvers();
  let calls = 0;
  offlineModels(runtime, async () => ++calls === 1 ? tokens(3) : blocked.promise);
  const work = run(`await ${classify}; await ${classify}`, { models: true });
  await t.waitFor(() => assert.equal(calls, 2));
  controller.abort();
  try { await assert.rejects(work, { name: 'CleanupError' }); }
  finally { blocked.resolve(tokens(11)); }
  await delay(10);
  assert.deepEqual(usage.map(([v]) => v.totalTokens), [3]);
});

test('only explicit Code Mode model calls use the creator’s classifier and meter', async t => {
  const { runtime, ctx, run, usage } = await fixture(t, true);
  let requests = 0;
  offlineModels(runtime, async () => { requests++; return tokens(6); });
  ctx.tools = ['meter'];
  const meter = tool('meter', async (_id, _p, _signal, _update, c) => {
    assert.equal(c.modelRegistry.getModelOfType('classifier','fixture','judge'), undefined);
    return { ...result('nested'), usage: tokens(7) };
  });
  const options = { models: true, customTools: [meter], bind(pi) {
    pi.on('session_start', (_, c) => {
      assert.equal(c.modelRegistry.getModelOfType('classifier','fixture','judge'), undefined);
    });
  } };
  await run('return 42', options);
  assert.equal(requests, 0);
  await run(`await ${classify}; for(let i=0;i<32;i++) await tools.meter({});`, options);
  assert.equal(requests, 1);
  assert.deepEqual(usage.map(([v]) => v.totalTokens), [6 + 32 * 7]);
});

test('provider-authenticated MCP lookups use Pi’s live resolver independently of models access', async t => {
  const { ctx, run } = await fixture(t);
  let reads = 0;
  ctx.modelRegistry.getApiKeyForProvider = async () => `fixture-${++reads}`;
  for (const models of [true, false]) await run('return 42', { models, bind(pi) {
    pi.on('session_start', async (_, c) => {
      assert.equal(await c.modelRegistry.getApiKeyForProvider('fixture'), `fixture-${reads}`);
    });
  } });
  assert.equal(reads, 2);
});

test('Code Mode spill and image references remain readable after disposal', async t => {
  const { run, output } = await fixture(t);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await run(`image({type:'image', mimeType:'image/png', data:'${png}'}); return 'x'.repeat(50000)`);
  const [[text, incomplete]] = output;
  assert.equal(incomplete, true);
  const spill = text.match(/Full output: (.+?) \(read/)[1], image = text.match(/Image saved to (.+?) \(image/)[1];
  assert.equal(readFileSync(spill, 'utf8'), 'x'.repeat(50000));
  assert.equal(readFileSync(image, 'base64'), png);
});

test('bad sleep values fail; cancellation aborts sleep with no subsequent call or duplicate charge', async t => {
  const { ctx, run, output, controller, usage } = await fixture(t);
  await run(`for(const seconds of [-1,0,2147483.648,1e15]) { try { await tools.sleep({seconds}); } catch { text('rejected'); } }`);
  assert.equal(output[0][0].match(/rejected/g)?.length, 4);
  ctx.tools = ['probe'];
  let calls = 0;
  const ready = Promise.withResolvers();
  const customTools = [tool('probe', async () => { calls++; return { ...result('ok'), usage: tokens(8) }; })];
  const work = run(`await tools.probe({}); await tools.sleep({seconds:60}); await tools.probe({});`, {
    customTools, bind(pi) { pi.on('tool_call', e => { if (e.toolName === 'sleep') ready.resolve(); }); },
  });
  await ready.promise;
  controller.abort();
  await assert.rejects(work, /abort/i);
  await assert.rejects(run(`await tools.probe({})`, { customTools }), /abort/i);
  assert.equal(calls, 1);
  assert.deepEqual(usage.map(([v]) => v.totalTokens), [8]);
});

test('a cut-off nested call drains on normal return, and an uncooperative one reports cleanup failure', async t => {
  const { ctx, run } = await fixture(t);
  ctx.tools = ['slow'];
  let stopped = 0;
  const slow = tool('slow', async (_id, _p, signal) => {
    await delay(5000, undefined, {signal}).catch(() => {});
    await delay(40);
    stopped++;
    return result('done');
  });
  const code = `void tools.slow({}); await tools.sleep({seconds:0.03}); return 12`;
  await run(code, { customTools: [slow] });
  assert.equal(stopped, 1);
  await assert.rejects(run(code, { customTools: [tool('slow', () => new Promise(() => {}))] }), { name: 'CleanupError' });
});

test('no extension-initiated prompt, compaction, substituted call, extra step or mismatched result', async t => {
  const { ctx, run, output } = await fixture(t);
  let calls = 0;
  ctx.tools = ['probe'];
  const customTools = [tool('probe', async () => { calls++; return result('ok'); })];
  for (const hook of [
    pi => pi.on('session_start', () => { pi.sendUserMessage('another prompt'); }),
    pi => pi.on('session_start', () => { pi.sendMessage({ customType: 'turn', content: 'go', display: false }, { triggerTurn: true }); }),
    pi => pi.on('session_start', (_e, c) => { c.compact(); }),
    pi => pi.on('tool_call', e => { if (!e.parentToolCallId) e.input.code = 'return 99'; }),
    pi => pi.on('message_end', ({message:m}) => m.role === 'assistant' ? {message:{...m, content:[...m.content,...m.content]}} : undefined),
    pi => pi.on('message_end', ({message:m}) => m.role === 'assistant' ? {message:{...m, content:[]}} : undefined),
  ]) {
    await assert.rejects(run('return await tools.probe({})', {customTools, bind:hook}), /unexpected internal step/);
  }
  assert.equal(calls, 0);
  await assert.rejects(run('return 42', { bind(pi) {
    pi.on('message_end', ({message:m}) => m.role === 'toolResult' ? { message:{...m, toolCallId:'wrong'} } : undefined);
  } }), /unexpected internal step/);
  assert.equal(output.length, 0);
});

for (const [mode, fail] of [
  ['throws', () => { throw Error('observer broke'); }],
  ['rejects', async () => { throw Error('observer broke'); }],
]) test(`a notification listener that ${mode} cannot fail a job or drop its output`, async t => {
  const { ctx, run, output } = await fixture(t);
  ctx.tools = ['store_keys', 'history'];
  const heard = [];
  await run('await tools.store_keys({}); await tools.history({}); return "kept";', { bind(pi) {
    for (const extension of [system, store, history]) extension(pi);
    for (const name of ['system:prepared', 'store:listed', 'history:exported'])
      pi.events.on(`bitter-pi:${name}`, () => { heard.push(name); return fail(); });
  } });
  assert.deepEqual(heard, ['system:prepared', 'store:listed', 'history:exported']);
  assert.match(output[0][0], /kept$/);
  assert.doesNotMatch(output[0][0], /observer broke/);
});

test('failed hooks and listeners on every other channel still fail the job', async t => {
  const { run } = await fixture(t);
  const fail = () => { throw Error('gate broke'); };
  for (const channel of ['other:gate', 'store:listed', 'bitter-pi:processes', 'bitter-pi:store:listed:extra']) {
    await assert.rejects(run('return 42', { bind(pi) {
      pi.events.on(channel, fail);
      pi.on('session_start', () => pi.events.emit(channel, {}));
    } }), { message: `events:${channel}: gate broke` });
  }
  for (const hook of ['session_start', 'before_agent_start', 'message_start'])
    await assert.rejects(run('return 42', { bind(pi) { pi.on(hook, fail); } }), { message: `${hook}: gate broke` });
});

for (const hook of ['tool_execution_end', 'message_start', 'turn_end', 'agent_end']) test(`a late ${hook} failure keeps the program’s output`, async t => {
  const { run, output } = await fixture(t);
  const bind = pi => pi.on(hook, e => {
    if (hook !== 'message_start' || e.message.role === 'toolResult') throw Error('late hook broke');
  });
  await assert.rejects(run(`text('evidence'); return 42`, { bind }), { message: `${hook}: late hook broke` });
  assert.equal(output.length, 1);
  assert.match(output[0][0], /evidence[\s\S]*42$/);
  // The hook failure stays the outcome when the script fails too.
  await assert.rejects(run(`text('partial'); throw Error('script broke')`, { bind }), { message: `${hook}: late hook broke` });
  assert.match(output[1][0], /partial[\s\S]*script broke/);
});

test('output is withheld when a hook that can edit results fails', async t => {
  const { ctx, run, output } = await fixture(t);
  ctx.tools = ['probe'];
  const customTools = [tool('probe', async () => result('unfiltered'))];
  for (const [hook, matches] of [
    ['tool_result', e => e.toolName === 'codemode'],
    ['tool_result', e => e.toolName === 'probe'],
    ['message_end', e => e.message.role === 'toolResult'],
  ]) await assert.rejects(run('return await tools.probe({})', { customTools, bind(pi) {
    pi.on(hook, e => { if (matches(e)) throw Error('filter broke'); });
    pi.on('agent_end', () => { throw Error('late'); });
  } }), { message: `${hook}: filter broke` });
  // An earlier failure must not hide a failed filter.
  await assert.rejects(run('return await tools.probe({})', { customTools, bind(pi) {
    pi.on('tool_execution_end', e => { if (e.toolName === 'probe') throw Error('early'); });
    pi.on('tool_result', e => { if (e.toolName === 'codemode') throw Error('filter broke'); });
  } }), { message: 'tool_result: filter broke' });
  assert.deepEqual(output, []);
});

test('a rejected result stays out of the log when a hook has also failed', async t => {
  const { run, output } = await fixture(t);
  await assert.rejects(run('return 42', { bind(pi) {
    pi.on('tool_execution_end', () => { throw Error('hook broke'); });
    pi.on('message_end', ({message:m}) => m.role === 'toolResult' ? { message:{...m, toolCallId:'wrong'} } : undefined);
  } }), /unexpected internal step/);
  await assert.rejects(run('return 42', { bind(pi) {
    pi.on('tool_call', e => { e.input.code = 'return 99'; });
    pi.on('agent_end', () => { throw Error('hook broke'); });
  } }), /unexpected internal step/);
  assert.deepEqual(output, []);
});

test('a failing listener does not hide a later hook failure or open a permission gate', async t => {
  const { ctx, run } = await fixture(t);
  ctx.tools = ['store_keys', 'probe'];
  const customTools = [tool('probe', async () => assert.fail('the gate must block this call'))];
  let heard = 0;
  const bind = gate => pi => {
    store(pi);
    pi.events.on('bitter-pi:store:listed', () => { heard++; throw Error('observer broke'); });
    gate(pi);
  };
  await assert.rejects(run('await tools.store_keys({}); await tools.probe({});', { customTools, bind: bind(pi => {
    pi.on('tool_call', e => { if (e.toolName === 'probe') throw Error('gate broke'); });
  }) }), /gate broke/);
  await assert.rejects(run('await tools.store_keys({}); return 42;', { bind: bind(pi => {
    pi.on('tool_execution_end', e => { if (e.toolName === 'store_keys') throw Error('hook broke'); });
  }) }), { message: 'tool_execution_end: hook broke' });
  assert.equal(heard, 2);
});

test('aborting in a slow approval hook cannot execute the tool after the hook returns', async t => {
  const { ctx, run, controller } = await fixture(t);
  ctx.tools = ['probe'];
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let calls = 0, closed = 0;
  const work = run('return await tools.probe({})', {
    customTools: [tool('probe', async () => { calls++; return result('bad'); })],
    bind(pi) {
      pi.on('session_shutdown', () => { closed++; });
      pi.on('tool_call', e => { if (e.toolName === 'probe') { entered.resolve(); return resume.promise; } });
    },
  });
  await entered.promise;
  controller.abort();
  resume.resolve();
  await assert.rejects(work, /abort/i);
  assert.equal(calls, 0);
  assert.equal(closed, 1);
});

test('worker admission timeout and cancellation do not retry scripts', async t => {
  const { ctx, run, controller } = await fixture(t);
  process.env.PI_CODEMODE_MAX_WORKERS = '1';
  const active = Promise.withResolvers(), queued = Promise.withResolvers();
  const holding = new AbortController();
  const first = run('await tools.sleep({seconds: 60})', {
    signal: holding.signal,
    bind(pi) { pi.on('tool_call', e => { if (e.toolName === 'sleep') active.resolve(); }); },
  });
  let runs = 0;
  try {
    await active.promise;
    ctx.tools = ['probe'];
    const customTools = [tool('probe', async () => { runs++; return result('bad'); })];
    await assert.rejects(run('// @options: {"timeout_ms": 50}\nreturn await tools.probe({})', {customTools}), /waiting for a free codemode worker/);
    const waiting = run('return await tools.probe({})', { customTools, bind(pi) {
      pi.on('tool_execution_start', e => { if (e.toolName === 'codemode') queued.resolve(); });
      pi.on('tool_execution_update', () => assert.fail('private script progress was published'));
    } });
    await queued.promise;
    controller.abort();
    await assert.rejects(waiting, /abort/i);
  } finally {
    holding.abort();
    await assert.rejects(first, /abort/i);
  }
  assert.equal(runs, 0);
});

test('shutdown errors remain distinguishable from a script error', async t => {
  const { run } = await fixture(t);
  await assert.rejects(run('return 42', { bind(pi) {
    pi.on('session_shutdown', () => { throw Error('fixture cleanup failed'); });
  } }), { name: 'CleanupError', message: /fixture cleanup failed/ });
});

// A cooperative acquisition may settle on either side of the caller's existing
// deadline. Always shut down exactly once after it settles, never run the script.
for (const hook of ['session_start', 'before_agent_start']) for (const late of [false, true]) {
  test(`cancellation during ${hook} (past deadline: ${late})`, { timeout: 5000 }, async t => {
    const { ctx, agent, run, output, controller, usage } = await fixture(t);
    ctx.tools = ['probe'];
    const entered = Promise.withResolvers(), resume = Promise.withResolvers(), closed = Promise.withResolvers();
    const events = [];
    function acquire(pi) {
      const meter = n => pi.appendUsage({ kind: 'fixture', provider: 'fake', model: 'test', usage: tokens(n) });
      pi.on(hook, async () => {
        meter(7);
        entered.resolve();
        await resume.promise;
        events.push('opened');
        meter(3);
      });
      pi.on('session_shutdown', () => {
        events.push('closed');
        meter(9);
        closed.resolve();
      });
    }
    const inputs = { agentDir: agent, settings: { maxConcurrent: 1 }, excludeTools: [], builtins: () => [], childExtensions: [acquire] };
    const work = run('return await tools.probe({})', { inputs,
      customTools: [tool('probe', async () => { events.push('effect'); return result('bad'); })] });
    await entered.promise;
    controller.abort();
    if (late) {
      try {
        await assert.rejects(work, { name: 'CleanupError', message: /final usage .*unconfirmed/i });
        assert.deepEqual(events, []);
      } finally { resume.resolve(); }
    } else {
      resume.resolve();
      await assert.rejects(work, { name: 'AbortError' });
    }
    await closed.promise;
    assert.deepEqual(events, ['opened', 'closed']);
    assert.deepEqual(output, []);
    assert.deepEqual(usage.map(([v]) => v.totalTokens), [late ? 7 : 19]);
  });
}
