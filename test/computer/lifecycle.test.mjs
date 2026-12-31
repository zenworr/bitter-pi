import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall as call, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import session from '../../extensions/session.ts';

const down = { type: 'key', keycode: 29, down: true };
const requests = {
  computer: { method: 'input', params: { events: [down] }, file: true },
  browser: { method: 'debugger.events', tabId: 7 },
};

test('desktop clients in real Pi runs', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bp-'));
  const path = join(cwd, 'socket');
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  // The modules resolve their sockets on import. Both point only at this private peer.
  for (const [key, value] of Object.entries({ BITTER_BROWSER_SOCKET: path, BITTER_COMPUTER_SOCKET: path, XDG_CACHE_HOME: cwd, PI_CODING_AGENT_DIR: cwd })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const { default: browser } = await import('../../extensions/browser.ts');
  const { default: computer } = await import('../../extensions/computer.ts');
  const server = createServer(socket => {
    createInterface({ input: socket }).on('line', line => {
      const { id, method, params, tabId } = JSON.parse(line);
      if (method === 'input') assert.deepEqual(params.events, [down]);
      else if (method === 'debugger.events') assert.equal(tabId, 7);
      else assert.equal(method, 'atspi.subscribe');
      const result = method === 'input' ? { submitted: 1 } : tabId ? { tabId } : { events: params.events };
      socket.write(JSON.stringify({ id, result }) + '\n');
    });
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(() => server.close());

  for (const [mode, extensions] of [
    ['manual', [session, browser, computer]],
    ['manual', [computer, browser, session]],
    ['threshold', [browser]],
    ['threshold', [computer]],
    ['mid-loop', [browser, computer]],
    ['abort', [browser, computer]],
    ['settle', [computer, browser]],
    ['shared bus', [computer, browser]],
    ['print', [browser, computer]],
    ['json', [computer, browser]],
    ['retry', [browser, computer]],
    ['abort during retry', [browser, computer]],
    ['cancel retry', [browser, computer]],
    ['retry disabled', [browser, computer]],
    ['overflow', [browser, computer]],
  ]) await t.test(`${mode}: ${extensions.map(e => e.name).join(', ')}`, { timeout: 10000 }, async t => {
    const tools = extensions.filter(e => e !== session).map(e => e.name);
    const sockets = [], files = [], observations = [], errors = [];
    function observe(stage) {
      observations.push([stage, sockets.filter(s => !s.destroyed).length, files.filter(existsSync).length]);
    }
    // Peer EOF is asynchronous. Inspect local destruction at the actual SDK boundary,
    // without yielding a tick that could let a later cleanup hide the bug.
    const clients = channel('net.client.socket');
    const track = ({ socket }) => sockets.push(socket);
    clients.subscribe(track);
    t.after(() => clients.unsubscribe(track));
    // Keep the 9000-token threshold but leave room for the mid-loop prompt
    // and tool results, including long macOS temporary paths, without overflow.
    const contextWindow = mode === 'mid-loop' ? 20000 : 10000;
    const faux = fauxProvider({ tokenSize: { min: 10000, max: 10000 }, models: [{ id: 'offline', contextWindow }] });
    const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
      modelsPath: null, modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const sessionManager = SessionManager.inMemory(cwd);
    sessionManager.appendMessage({ role: 'user', content: 'Previous task', timestamp: Date.now() });
    sessionManager.appendMessage(reply('Previous answer. '.repeat(mode === 'mid-loop' ? 1200 : 100)));
    // In mid-loop mode, summarizing the previous task drops below threshold.
    // Keep the cut before the recent prompt even with long tool result paths.
    const keepRecentTokens = mode === 'threshold' ? 8500 : mode === 'mid-loop' ? 1000 : 256;
    const backoff = mode === 'abort during retry' || mode === 'cancel retry';
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off',
      retry: { enabled: mode === 'retry' || backoff, baseDelayMs: backoff ? 30000 : 1 },
      compaction: { enabled: true, reserveTokens: contextWindow - 9000, keepRecentTokens } });
    const headless = mode === 'print' || mode === 'json';
    let agents;
    const bus = new EventEmitter();
    const eventBus = {
      emit: (name, data) => bus.emit(name, data),
      on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); },
    };
    const load = () => new DefaultResourceLoader({
      eventBus: mode === 'shared bus' ? eventBus : undefined,
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
      noPromptTemplates: true, noContextFiles: true,
      additionalExtensionPaths: headless ? [join(import.meta.dirname, '../../extensions/agents.ts')] : [],
      extensionFactories: [pi => {
        if (headless) pi.on('session_start', (_, ctx) => pi.events.emit('bitter-pi:processes', {
          manager: ctx.sessionManager, accept: hub => { agents = hub.agents; },
        }));
        pi.on('session_before_compact', () => { observe('before compact'); });
      }, ...extensions],
    });
    async function open(sessionManager) {
      const resourceLoader = load();
      await resourceLoader.reload();
      assert.deepEqual(resourceLoader.getExtensions().errors, []);
      const { session: agent } = await createAgentSession({
        cwd, agentDir: cwd, modelRuntime, model: faux.getModel(), sessionManager, noTools: 'builtin',
        settingsManager, resourceLoader,
      });
      t.after(() => agent.dispose());
      await agent.bindExtensions({ mode: headless ? mode : undefined, onError: e => errors.push(e.error) });
      return agent;
    }
    const agent = await open(sessionManager);
    agent.subscribe(event => {
      if (event.type === 'compaction_start') observe(event.reason);
      if (event.type === 'message_end' && event.message.role === 'toolResult' && tools.includes(event.message.toolName)) {
        files.push(JSON.parse(event.message.content[0].text).path);
      }
    });
    const start = tools.map(name => call(name, requests[name]));
    if (mode === 'shared bus') {
      const drain = 'bitter-pi:before-drain', checkpoint = 'bitter-pi:before-checkpoint';
      const listeners = () => [bus.listenerCount(drain), bus.listenerCount(checkpoint)];
      await agent.reload();
      assert.deepEqual(listeners(), [2, 1]);
      const other = await open(SessionManager.inMemory(cwd));
      // Both sessions open sockets. Only the outer session's files are tracked.
      const useBoth = () => reply(tools.map(name => call(name, requests[name])), { stopReason: 'toolUse' });
      faux.setResponses([useBoth(), async () => {
        await other.prompt('Other');
        other.dispose();
        observe('disposed');
        return reply('Done');
      }, useBoth(), () => {
        observe('both');
        bus.emit(checkpoint, other.agent.signal);
        observe('compacting');
        bus.emit(drain, other.agent.signal);
        observe('waiting');
        return reply('Done');
      }]);
      await agent.prompt('Fixture');
      observe('settled');
      assert.deepEqual(observations, [
        ['both', 4, 2], ['compacting', 3, 2], ['waiting', 2, 2], ['disposed', 2, 2], ['settled', 0, 0],
      ]);
      assert.deepEqual(listeners(), [2, 1]);
      await agent.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      assert.deepEqual(listeners(), [0, 0]);
      assert.deepEqual(errors, []);
      return;
    }
    if (headless) {
      // Wait inside the real drain, not just an earlier observer of agent_end.
      const gate = Promise.withResolvers();
      const drain = agents.drain;
      t.mock.method(agents, 'drain', function () {
        const waiting = drain.call(this);
        observe('waiting');
        gate.resolve();
        return waiting;
      });
      const respond = async ({ messages }) => {
        if (messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('Child'))) {
          await gate.promise;
          observe('child');
        }
        return reply('Done');
      };
      faux.setResponses([
        reply([...start, call('agent_run', { subagent_type: 'general-purpose', description: 'fixture', prompt: 'Child', notify: false })], { stopReason: 'toolUse' }),
        respond, respond,
      ]);
      await agent.prompt('Parent');
      observe('settled');
      assert.deepEqual(errors, []);
      assert.deepEqual(observations, [['waiting', 0, 2], ['child', 0, 2], ['settled', 0, 0]]);
      return;
    }
    if (mode === 'mid-loop') {
      // The two tasks together exceed the threshold before the next tool turn. The
      // observer above runs first, before Computer can release its input socket.
      const subscribe = () => call('computer', { method: 'atspi.subscribe', params: { events: ['object:state-changed:focused'] } });
      faux.setResponses([
        reply([...start, subscribe()], { stopReason: 'toolUse' }),
        () => { observe('summary'); return reply('Synthetic summary'); },
        () => { observe('next turn'); return reply([call('browser', requests.browser), subscribe()], { stopReason: 'toolUse' }); },
        () => reply('Done'),
      ]);
      await agent.prompt('Recent evidence. '.repeat(1200));
      observe('settled');
      assert.deepEqual(errors, []);
      assert.deepEqual(observations, [
        ['threshold', 3, 3], ['before compact', 3, 3], ['summary', 2, 3], ['next turn', 2, 3], ['settled', 0, 0],
      ]);
      assert.equal(sessionManager.getEntries().filter(e => e.type === 'compaction').length, 1);
      assert.equal(sockets.length, 3, 'Both subscriptions must reuse their connections');
      assert.equal(files.length, 5);
      assert.deepEqual(files.slice(3), [files[0], files[2]], 'Both subscriptions must reuse their event files');
      return;
    }
    if (mode === 'overflow') {
      faux.setResponses([
        reply(start, { stopReason: 'toolUse' }),
        () => reply('', { stopReason: 'error', errorMessage: 'context_length_exceeded: maximum context length' }),
        () => { observe('summary'); return reply('Synthetic summary'); },
        () => { observe('continuation'); return reply('Finished'); },
      ]);
      await agent.prompt('Fixture');
      observe('settled');
      assert.deepEqual(errors, []);
      // Our observer runs before Browser's compaction hook, but neither
      // connection should survive into summarization or the continuation.
      assert.deepEqual(observations, [
        ['overflow', 1, 2], ['before compact', 1, 2], ['summary', 0, 2], ['continuation', 0, 2], ['settled', 0, 0],
      ]);
      return;
    }
    if (mode === 'retry' || backoff || mode === 'retry disabled') {
      const subscribe = () => call('computer', { method: 'atspi.subscribe', params: { events: ['object:state-changed:focused'] } });
      const logs = () => [files[0], files[2]].map(path => readFileSync(path, 'utf8'));
      const logsAfterError = ['', '{"method":"disconnect"}\n'];
      faux.setResponses([
        reply([...start, subscribe()], { stopReason: 'toolUse' }),
        () => reply('', { stopReason: 'error', errorMessage: '529 overloaded_error: Overloaded' }),
        () => {
          observe('retry');
          assert.deepEqual(JSON.parse(readFileSync(files[1])), { submitted: 1 });
          assert.deepEqual(logs(), logsAfterError);
          return reply([call('browser', requests.browser), subscribe()], { stopReason: 'toolUse' });
        },
        () => { observe('subscribed again'); assert.deepEqual(logs(), logsAfterError); return reply('Done'); },
      ]);
      if (backoff) agent.subscribe(event => {
        // Pi emits auto_retry_start before installing the backoff controller.
        if (event.type === 'auto_retry_start') setImmediate(() => {
          assert(agent.isRetrying);
          observe('backoff');
          if (mode === 'cancel retry') agent.abortRetry();
          else void agent.abort();
        });
      });
      await agent.prompt('Fixture');
      observe('settled');
      assert.deepEqual(errors, []);
      if (mode !== 'retry') {
        assert.deepEqual(observations, [...(backoff ? [['backoff', 1, 3]] : []), ['settled', 0, 0]]);
        assert.equal(sockets.length, 3);
        return;
      }
      assert.equal(agent.agent.state.messages.at(-1).content[0]?.text, 'Done', agent.agent.state.errorMessage);
      assert.equal(sockets.length, 4, 'Only the Computer subscription should reconnect');
      assert.deepEqual(observations, [['retry', 1, 3], ['subscribed again', 2, 5], ['settled', 0, 0]]);
      assert.deepEqual(files.slice(3), [files[0], files[2]], 'Both subscriptions continue the same event files');
      return;
    }
    const compact = mode === 'manual' || mode === 'threshold';
    faux.setResponses([
      reply(start, { stopReason: 'toolUse' }),
      async () => {
        observe('next turn');
        if (mode === 'settle') await agent.followUp('One more thing');
        if (mode === 'threshold') return reply('a'.repeat(32000));
        if (mode === 'abort') {
          void agent.abort();
          observe('abort');
        }
        return mode === 'manual' ? reply(call('compact', {}), { stopReason: 'toolUse' }) : reply('Done');
      },
      () => {
        if (mode === 'settle') { observe('follow-up'); return reply('Done'); }
        observe('summary');
        return reply('Synthetic summary');
      },
      () => { observe('continuation'); return reply('Finished'); },
    ]);
    await agent.prompt('Recent evidence. '.repeat(mode === 'threshold' ? 500 : 100));
    observe('settled');
    assert.deepEqual(errors, []);
    assert.equal(sockets.length, tools.length);
    assert(agent.isIdle);
    // Files last until Browser and Computer see the run settle. Session compacts in the same event.
    const kept = mode === 'threshold' || extensions[0] === session ? tools.length : 0;
    assert.deepEqual(observations, [
      ['next turn', tools.length, tools.length],
      ...(mode === 'settle' ? [['follow-up', tools.length, tools.length]] : []),
      ...(mode === 'abort' ? [['abort', 0, 0]] : []),
      ...(compact ? [[mode, 0, kept], ['before compact', 0, kept], ['summary', 0, kept]] : []),
      ...(mode === 'manual' ? [['continuation', 0, 0]] : []),
      ['settled', 0, 0],
    ]);
    assert.equal(sessionManager.getEntries().filter(e => e.type === 'compaction').length, Number(compact));
  });
});
