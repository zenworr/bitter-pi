import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

const extensions = ['agents', 'jobs', 'session', 'history'].map(name => resolve(import.meta.dirname, `../../extensions/${name}.ts`));

async function fixture(t, tui = false, paths = extensions) {
  const cwd = mkdtempSync(join(tmpdir(), 'same-id-')), agentDir = join(cwd, 'home');
  mkdirSync(agentDir);
  const env = { HOME: cwd, XDG_CACHE_HOME: cwd, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: cwd, PI_OFFLINE: '1',
    PI_CODEMODE_MAX_WORKERS: undefined };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  delete process.env.PI_CODEMODE_MAX_WORKERS;
  const sessions = new Set(), errors = [];
  const answer = Promise.withResolvers();
  t.after(() => {
    answer.resolve(reply('cleanup'));
    for (const s of sessions) s.dispose();
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(cwd, { force: true, recursive: true, maxRetries: 10 });
  });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  faux.setResponses(Array.from({ length: 4 }, () => () => answer.promise));
  async function open(sessionManager, additionalExtensionPaths = extensions) {
    const eventBus = createEventBus(), events = [];
    for (const name of ['agents:end', 'jobs:end', 'session:continuation'])
      eventBus.on(`bitter-pi:${name}`, data => events.push({ name, data }));
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, eventBus, noExtensions: true,
      noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true, additionalExtensionPaths });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir, sessionManager, settingsManager, resourceLoader,
      modelRuntime, model: faux.getModel() });
    sessions.add(session);
    const panel = { mounts: 0, renders: 0, inputs: new Set() };
    const uiContext = tui ? {
      getEditorText: () => panel.draft ?? '',
      onTerminalInput(listener) {
        panel.inputs.add(listener);
        return () => {
          panel.inputs.delete(listener);
          if (panel.closed) throw Error('terminal already closed');
        };
      },
      setWidget(name, factory) {
        if (name !== 'bitter:activity' || !factory) return;
        panel.mounts++;
        factory({ requestRender() { panel.renders++; } }, {});
      },
    } : undefined;
    await session.bindExtensions({ mode: tui ? 'tui' : undefined, uiContext, onError: e => errors.push(e.error) });
    const run = async (name, args = {}, id = 'sdk') => (await session.getToolDefinition(name).execute(id, args, undefined, undefined,
      session.extensionRunner.createToolContext(id))).structuredContent;
    function status(name) {
      const replies = [];
      eventBus.emit(`bitter-pi:${name}:status`, { sessionId: session.sessionId, respond: value => replies.push(value) });
      return replies.map(({ sessionId, ...state }) => { assert.equal(sessionId, session.sessionId); return state; });
    }
    return { session, eventBus, events, run, status, panel, dispose() { sessions.delete(session); session.dispose(); } };
  }
  const sm = SessionManager.create(cwd, cwd);
  sm.appendMessage({ role: 'user', content: 'hello', timestamp: Date.now() });
  sm.appendMessage(reply('ready'));
  return { cwd, sm, answer, errors, live: await open(sm, paths), duplicate: paths => open(SessionManager.open(sm.getSessionFile(), cwd), paths) };
}
const task = { prompt: 'work', description: 'work', subagent_type: 'general-purpose', notify: false };

test('direct disposal disconnects readers and removes listings even when draft unsubscription throws', async t => {
  const { live, errors } = await fixture(t, true, [extensions[1]]);
  const { path, self } = await live.run('processes');
  live.panel.draft = 'unsent';
  const manager = live.session.extensionRunner.createToolContext('draft').sessionManager;
  live.eventBus.emit('bitter-pi:processes', { manager, accept: hub => hub.root.box.post({ id: 'peer' }, { input: 'pending' }) });
  await t.waitFor(() => assert.equal(live.panel.inputs.size, 1));
  const waiting = assert.rejects(live.run('wait', { messageFrom: self, timeout_ms: 1000 }), /disconnected/);
  live.panel.closed = true;
  live.dispose();
  await waiting;
  await t.waitFor(() => assert(!existsSync(path)));
  assert.equal(live.panel.inputs.size, 0);
  assert.deepEqual(errors, []);
});

test('direct SDK disposal releases the shared activity clock and terminal input only for its own TUI', async t => {
  const { live, duplicate, errors } = await fixture(t, true);
  const [agents, jobs] = extensions;
  await live.run('agent_run', task);
  const stopped = [];
  for (const paths of [[agents, jobs], [jobs, agents], [agents], [jobs]]) {
    const host = await duplicate(paths);
    assert.equal(host.session.sessionId, live.session.sessionId);
    if (paths.includes(agents)) await host.run('agent_run', task);
    if (paths.includes(jobs)) await host.run('job_run', { command: 'exec sleep 60' });
    assert.equal(host.panel.mounts, 1);
    assert.equal(host.panel.inputs.size, Number(paths.includes(agents)));
    host.panel.closed = paths.length === 1;
    stopped.push([host.panel, host.panel.renders]);
    host.dispose();
  }
  const running = live.panel.renders;
  await new Promise(resolve => setTimeout(resolve, 1100));
  for (const [panel, renders] of stopped) {
    assert.equal(panel.renders, renders);
    assert.equal(panel.inputs.size, 0);
  }
  assert.ok(live.panel.renders > running);
  assert.equal(live.panel.inputs.size, 1);
  live.dispose();
  assert.equal(live.panel.inputs.size, 0);
  assert.deepEqual(errors, []);
});

// Two SDK sessions can open one saved session. Pi broadcasts disposal by ID to both,
// even when each has its own event bus.
test('disposing a same-ID peer leaves a live session’s work, requests and events alone', { timeout: 30000 }, async t => {
  const { cwd, sm, answer, errors, live, duplicate } = await fixture(t);
  const peer = await duplicate();
  assert.equal(live.session.sessionId, peer.session.sessionId);

  const agent = await live.run('agent_run', task);
  const job = await live.run('job_run', { command: `until test -f '${cwd}/release'; do sleep .02; done; exit 7` });
  const { path } = await live.run('history');
  // A standalone compact call, accepted but not yet settled.
  const workflows = [];
  for (const phase of ['start', 'end']) live.eventBus.on(`bitter-pi:workflow:${phase}`, () => workflows.push(phase));
  sm.appendMessage(reply([fauxToolCall('compact', {}, { id: 'compact' })], { stopReason: 'toolUse' }));
  await live.run('compact', {}, 'compact');
  assert.deepEqual(live.status('session'), [{ continuing: true }]);

  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '11');
  peer.dispose();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(live.status('session'), [{ continuing: true }], 'Session still answers and keeps the request');
  assert.deepEqual(live.status('agents'), [{ running: true, busy: true }]);
  assert.partialDeepStrictEqual(live.status('jobs'), [{ running: true, busy: true }]);
  assert.ok(existsSync(path), 'history export survives');
  assert.deepEqual(live.events, []);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '11', 'worker limit survives');

  answer.resolve(reply('checked'));
  await live.run('job_run', { command: `touch '${cwd}/release'` });
  const { results } = await live.run('wait', { completionOf: [agent.id, job.id], timeout_ms: 10000 });
  assert.deepEqual(results.map(r => r.result ?? r.exitCode), ['checked', 7]);
  const ends = id => live.events.filter(e => e.data.id === id).map(({ name, data }) => [name, data.state ?? data.reason]);
  assert.deepEqual(ends(agent.id), [['agents:end', 'completed']]);
  assert.deepEqual(ends(job.id), [['jobs:end', 'exit']]);
  assert.deepEqual(peer.events, []);

  // The survivor still cleans up after its own disposal.
  const last = await live.run('job_run', { command: 'exec sleep 60' });
  const { outputFile } = (await live.run('wait', { completionOf: last.id, timeout_ms: 0 })).results[0];
  await t.waitFor(() => assert.ok(existsSync(outputFile)));
  const next = await live.run('agent_run', task);
  const disconnected = [last, next].map(({ id }) => assert.rejects(live.run('wait', { completionOf: id }), /Caller disconnected/));
  live.dispose();
  await Promise.all(disconnected);
  await t.waitFor(() => assert.ok(!existsSync(outputFile) && !existsSync(path)));
  for (const name of ['session', 'agents', 'jobs']) assert.deepEqual(live.status(name), []);
  assert.deepEqual(ends(last.id), []);
  assert.deepEqual(workflows, ['start'], 'disposal is silent, including disposal of a same-ID peer');
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, undefined);
  assert.deepEqual(errors, []);
});

for (const [kind, tool, args] of [['agents', 'agent_run', task], ['jobs', 'job_run', { command: 'exec sleep 60' }]])
  test(`${kind}: disposal from an end listener during shutdown silences the remaining work`, { timeout: 30000 }, async t => {
    const { errors, live } = await fixture(t);
    const rejections = [];
    const reject = error => rejections.push(error.message);
    process.on('unhandledRejection', reject);
    t.after(() => process.off('unhandledRejection', reject));
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await live.run(tool, args)).id);
    const pending = live.run('wait', { completionOf: ids });
    const disconnected = kind === 'jobs' && assert.rejects(pending, /Caller disconnected/);
    assert.partialDeepStrictEqual(live.status(kind), [{ running: true }]);
    let disposed = false;
    live.eventBus.on(`bitter-pi:${kind}:end`, () => {
      if (disposed) return;
      disposed = true;
      live.dispose();
    });
    const began = Date.now();
    await live.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    if (disconnected) await disconnected;
    else assert.partialDeepStrictEqual(await pending, { event: 'ready', results: ids.map(id => ({ id, state: 'stopped' })) });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual([...rejections, ...errors], []);
    assert.equal(live.events.length, 1);
    assert.ok(Date.now() - began < 5000, 'shutdown must not reach the 9-second job fallback');
  });

for (const jobsFirst of [false, true]) for (const notify of [false, true])
  test(`shutdown disconnects delivery before agent cleanup: jobsFirst=${jobsFirst}, notify=${notify}`, { timeout: 15000 }, async t => {
    const [agents, jobs] = extensions;
    const { cwd, live, errors } = await fixture(t, false, jobsFirst ? [jobs, agents] : [agents, jobs]);
    const { session, eventBus, events, run, status } = live;
    const manager = session.extensionRunner.createToolContext('shutdown').sessionManager;
    let hub;
    eventBus.emit('bitter-pi:processes', { manager, accept: value => { hub = value; } });
    const changes = [], mail = [], snapshots = [];
    session.sendCustomMessage = async (message, options) => mail.push([message.customType, options.triggerTurn]);
    const { id } = await run('job_run', { command: 'until test -d release; do sleep .01; done', notify });
    await t.waitFor(() => assert.ok(hub.jobs.target(id, hub.root).view(false).startedAt));
    const pending = assert.rejects(run('wait', { completionOf: id }), /Caller disconnected/);
    const off = hub.root.box.listen(undefined, () => { off(); snapshots.push(status('agents')[0].busy); });
    eventBus.on('bitter-pi:jobs:changed', s => changes.push(s.busy));
    eventBus.on('bitter-pi:jobs:end', () => snapshots.push(status('jobs')[0].busy));
    // Hold agent cleanup while Bash finishes, unless Jobs already drained first.
    const close = hub.agents.close.bind(hub.agents);
    let reached = false;
    hub.agents.close = async () => {
      reached = true;
      mkdirSync(join(cwd, 'release'));
      await t.waitFor(() => assert.equal(events.length, 1));
      await new Promise(resolve => setImmediate(resolve));
      await close();
    };
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    assert.ok(reached);
    assert.deepEqual(errors, []);
    await pending;
    assert.deepEqual(events.map(e => e.data.id), [id]);
    assert.deepEqual({ changes, mail, snapshots }, { changes: [], mail: [], snapshots: [true, true] });
  });

const [agents, jobs] = extensions;
for (const paths of [[agents], [jobs], [agents, jobs], [jobs, agents]])
  test(`shutdown drains bound results only: ${paths.map(path => path.split('/').at(-1)).join(', ')}`, { timeout: 15000 }, async t => {
    const { live, errors } = await fixture(t, false, paths);
    const { session, eventBus, run } = live;
    const changes = [];
    const job = paths.includes(jobs) && await run('job_run', { command: 'exec sleep 60', notify: true });
    const agent = paths.includes(agents) && await run('agent_run', { ...task, notify: true });
    const completionOf = agent ? agent.id : job.id;
    const result = agent && run('wait', { completionOf });
    const readers = [{}, { messageFrom: completionOf }].map(args => assert.rejects(run('wait', args), /Caller disconnected/));
    if (job) readers.push(assert.rejects(run('wait', { completionOf: agent ? [agent.id, job.id] : job.id }), /Caller disconnected/));
    for (const name of ['agents:idle', 'jobs:changed']) eventBus.on(`bitter-pi:${name}`, () => changes.push(name));
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    await Promise.all(readers);
    if (agent) assert.partialDeepStrictEqual(await result, { event: 'ready', results: [{ id: agent.id, state: 'stopped', stopReason: 'session_end' }] });
    await assert.rejects(run('wait', { completionOf }), /no longer active/);
    assert.deepEqual([...errors, ...changes], []);
  });
