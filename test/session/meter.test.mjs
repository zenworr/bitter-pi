import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { contentText, fauxAssistantMessage as reply, fauxProvider, fauxToolCall as call, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, estimateTokens, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import sessionTools from '../../extensions/session.ts';

const batch = (...calls) => reply(calls, { stopReason: 'toolUse' });
const meters = messages => messages.filter(m => m.role === 'user' && contentText(m.content).startsWith('[Pi] ctx ')).map(m => contentText(m.content));
const sample = value => call('sample', { value });

async function fixture(t, retry = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'bitter-meter-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const faux = fauxProvider({ models: [{ id: 'one', contextWindow: 256000 }, { id: 'two', contextWindow: 128000 }] });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ['+codemode'], cacheWarming: 'off', retry: { enabled: retry, baseDelayMs: 1, maxRetries: 1 }, compaction: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true,
    extensionFactories: [sessionTools, createCodemodeExtension({ models: false }), pi => pi.registerTool({
      name: 'sample', label: 'Sample', description: 'Sample', parameters: Type.Object({ value: Type.Number() }),
      async execute(_id, { value }) {
        if (value === -1) throw Error('failed sample');
        const block = value ? { type: 'text', text: 'z'.repeat(value) }
          : { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', mimeType: 'image/png' };
        return { content: [block], details: { value } };
      },
    })],
  });
  await resourceLoader.reload();
  const sm = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel('one'), sessionManager: sm, settingsManager, resourceLoader });
  const requests = [], errors = [];
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
  });
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  const respond = (...answers) => faux.setResponses(answers.map(answer => ctx => {
    requests.push(structuredClone(ctx.messages.filter(m => m.role !== 'system')));
    return answer;
  }));
  return { session, sm, requests, respond, faux };
}

test('one model-only reading after the entire batch, stable on later calls and across a reload', async t => {
  const { session, requests, respond } = await fixture(t);
  respond(batch(sample(4000), sample(8000)), batch(sample(24)), reply('Finished.'), reply('Again.'));
  await session.prompt('two tools');
  assert.equal(requests.length, 3);
  const [first, second, third] = requests;
  assert.deepEqual(meters(first), []);
  assert.deepEqual(second.map(m => m.role), ['user', 'assistant', 'toolResult', 'toolResult', 'user']);
  assert.equal(contentText(second[2].content), 'z'.repeat(4000));
  assert.deepEqual(second[3].details, { value: 8000 });
  assert.match(meters(second)[0], /^\[Pi\] ctx [\d.]+k\/256k • tools \+3k\/\d+ms • \d\d:\d\d:\d\d UTC$/);
  assert.deepEqual(third.slice(0, second.length), second);
  assert.equal(meters(third).length, 2);
  assert.match(meters(third)[1], /tools \+6\//);
  assert.equal(session.getLastAssistantText(), 'Finished.');
  assert.deepEqual(session.messages.filter(m => m.role === 'user').map(m => contentText(m.content)), ['two tools']);
  assert(!session.messages.some(m => m.role === 'custom'));
  await session.reload();
  await session.prompt('again');
  assert.equal(requests.length, 4);
  const fourth = requests[3];
  assert.deepEqual(fourth.slice(0, third.length), third);
  assert.equal(meters(fourth).length, 3);
  assert.doesNotMatch(meters(fourth).at(-1), /tools/);
  assert.equal(contentText(fourth.at(-1).content), 'again');
});

test('only the returned Code Mode output counts, not private nested results', async t => {
  const { session, requests, respond } = await fixture(t);
  respond(batch(call('codemode', { code: `await Promise.all([tools.sample({value:4000}), tools.sample({value:8000})]); return 'done';` })), reply('ok'));
  await session.prompt('script');
  const input = requests[1], result = input.find(m => m.role === 'toolResult');
  assert(!result.isError, contentText(result.content));
  assert.equal(meters(input).length, 1);
  assert(meters(input)[0].includes(`tools +${estimateTokens(result)}/`), meters(input)[0]);
  assert.doesNotMatch(JSON.stringify(input), /zzzzzz/);
});

test('image and failed calls count once; retry reuses the original reading', async t => {
  const { session, requests, respond } = await fixture(t, true);
  respond(batch(sample(0), sample(-1)), reply('', { stopReason: 'error', errorMessage: '503 Service Unavailable' }), reply('ok'));
  await session.prompt('retry');
  const results = requests[1].filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(r => r.isError), [false, true]);
  assert.equal(results[0].content[0].type, 'image');
  assert.equal(meters(requests[1]).length, 1);
  const added = results.reduce((sum, m) => sum + estimateTokens(m), 0);
  assert(meters(requests[1])[0].includes(`tools +${Math.round(added / 100) / 10}k/`));
  assert.deepEqual(meters(requests[2]), meters(requests[1]));
  assert.equal(session.getLastAssistantText(), 'ok');
});

test('one wall-clock interval, exact aggregate with cached input, and no stale reading at the cut', async t => {
  const { registerMeter } = await import('../../src/session/meter.ts');
  const on = {};
  registerMeter({ on(name, fn) { on[name] = fn; } });
  const ctx = { model: { provider: 'test', id: 'm', contextWindow: 272000 } };
  const end = message => on.message_end({ message }, ctx)?.message;
  const project = messages => on.context_with_system({ messages }, ctx)?.messages ?? messages;
  const assistant = { role: 'assistant', provider: 'test', model: 'm', stopReason: 'toolUse',
    content: [sample(40000), sample(32000)], usage: { input: 40000, cacheRead: 120000, cacheWrite: 1000, output: 1000 } };
  const result = size => ({ role: 'toolResult', timestamp: 100, content: [{ type: 'text', text: 'a'.repeat(size) }] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  assert.equal(end(assistant), undefined);
  on.tool_execution_start({});
  now = 600;
  on.tool_execution_start({});
  now = 2000;
  assert.equal(end(result(40000)), undefined);
  now = 138000;
  const last = end(result(32000));
  const [clean, note] = project([last]);
  assert.deepEqual(clean, result(32000));
  assert.match(note.content, /^\[Pi\] ctx 180k\/272k • tools \+18k\/2m18s • \d\d:\d\d:\d\d UTC$/);
  const cut = { role: 'compactionSummary', timestamp: 100 };
  assert.deepEqual(project([cut, last]), [cut, clean]);
  assert.deepEqual(project([last]), [clean, note]); // The uncut branch keeps its original prefix.
  const unknown = end({ ...assistant, stopReason: 'stop', usage: { totalTokens: 0 }, content: [], timestamp: 101 });
  assert.match(project([cut, last, unknown]).at(-1).content, /^\[Pi\] ctx \?\/272k • \d\d:/);
});

test('work is sampled once per turn, never for a partial batch or when replaying it', async () => {
  const { registerMeter } = await import('../../src/session/meter.ts');
  const on = {}, ctx = { sessionManager: {}, model: { provider: 'test', id: 'm', contextWindow: 272000 } };
  let jobs = 2, agents = 3, queued = 1, samples = 0;
  registerMeter({ on(name, fn) { on[name] = fn; }, events: { emit(_key, request) {
    assert.equal(request.manager, ctx.sessionManager);
    request.accept(() => { samples++; return { jobs, agents, queued }; });
  } } });
  on.agent_start({}, ctx);
  const end = message => on.message_end({ message: { ...message, provider: 'test', model: 'm', timestamp: 1 } }, ctx)?.message;
  const project = messages => on.context_with_system({ messages }, ctx).messages.at(-1).content;
  const output = { role: 'toolResult', content: [{ type: 'text', text: 'result' }] };
  end(batch(sample(1), sample(2)));
  end(output);
  assert.equal(samples, 0);
  const last = end(output);
  jobs = agents = 0;
  assert.match(project([last]), / • running 2 jobs, 3 agents \(\+1 queued\) • /);
  assert.equal(samples, 1);
  assert.match(project([end(reply('Looking'))]), / • 1 agent queued • /);
  queued = 0;
  assert.doesNotMatch(project([end(reply('Done'))]), /running|queued/);
  assert.equal(samples, 3);
});

test('an interrupted batch does not leave a partial cost or an extra request', async t => {
  const { session, requests, respond } = await fixture(t);
  respond(batch(sample(8000), sample(4000)), reply('new answer'));
  const off = session.subscribe(e => {
    if (e.type === 'tool_execution_start') { off(); void session.abort(); }
  });
  await session.prompt('cancel');
  assert.equal(requests.length, 1);
  await session.prompt('resume');
  assert.equal(requests.length, 2);
  assert.deepEqual(meters(requests[1]), []);
  assert.equal(session.getLastAssistantText(), 'new answer');
});

test('a reading belongs to the model that issued the calls, not the next selection', async t => {
  const { session, requests, respond, faux } = await fixture(t);
  respond(batch(sample(8000)), reply('done'), batch(sample(8000)), reply('done'));
  await session.prompt('before');
  await session.setModel(faux.getModel('two'));
  await session.prompt('after');
  assert.deepEqual(meters(requests[3]).map(s => s.match(/\/(\d+k)/)[1]), ['256k', '256k', '128k']);
});

test('Copilot still receives an agent-initiated tool continuation, not a trailing user note', async () => {
  const { registerMeter } = await import('../../src/session/meter.ts');
  const on = {};
  registerMeter({ on(name, fn) { on[name] = fn; } });
  const model = { provider: 'github-copilot', id: 'example', contextWindow: 200000 };
  const messages = [{ role: 'toolResult', 'bitter-pi:meter': '[Pi] ctx 200/200k • tools +100/2ms • 02:10:30 UTC', timestamp: 42 }];
  const project = ctx => on.context_with_system({ messages }, ctx)?.messages ?? messages;
  assert.equal(project({ model }).at(-1).role, 'toolResult');
  assert.equal(project({ model: { api: 'pi-virtual' }, modelRegistry: { getAvailable: () => [model] } }).at(-1).role, 'toolResult');
  assert.equal(project({ model: { api: 'pi-virtual' }, modelRegistry: { getAvailable: () => [] } }).at(-1).role, 'custom');
});
