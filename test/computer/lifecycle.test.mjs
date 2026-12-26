import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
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
  for (const [key, value] of Object.entries({ BITTER_BROWSER_SOCKET: path, BITTER_COMPUTER_SOCKET: path, XDG_CACHE_HOME: cwd })) {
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
    ['retry', [browser, computer]],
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
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: mode === 'retry', baseDelayMs: 1 },
      compaction: { enabled: true, reserveTokens: contextWindow - 9000, keepRecentTokens } });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
      noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [pi => {
        pi.on('session_before_compact', () => { observe('before compact'); });
      }, ...extensions],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session: agent } = await createAgentSession({
      cwd, agentDir: cwd, modelRuntime, model: faux.getModel(), sessionManager, noTools: 'builtin',
      settingsManager, resourceLoader,
    });
    t.after(() => agent.dispose());
    await agent.bindExtensions({ onError: e => errors.push(e.error) });
    agent.subscribe(event => {
      if (event.type === 'compaction_start') observe(event.reason);
      if (event.type === 'message_end' && event.message.role === 'toolResult' && tools.includes(event.message.toolName)) {
        files.push(JSON.parse(event.message.content[0].text).path);
      }
    });
    const start = tools.map(name => call(name, requests[name]));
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
    if (mode === 'retry') {
      const subscribe = () => call('computer', { method: 'atspi.subscribe', params: { events: ['object:state-changed:focused'] } });
      const logs = () => [files[0], files[2]].map(path => readFileSync(path, 'utf8'));
      const ended = ['{"method":"debugger.onDisconnect"}\n', '{"method":"disconnect"}\n'];
      faux.setResponses([
        reply([...start, subscribe()], { stopReason: 'toolUse' }),
        () => reply('', { stopReason: 'error', errorMessage: '529 overloaded_error: Overloaded' }),
        () => {
          observe('retry');
          assert.deepEqual(JSON.parse(readFileSync(files[1])), { submitted: 1 });
          assert.deepEqual(logs(), ended);
          return reply([call('browser', requests.browser), subscribe()], { stopReason: 'toolUse' });
        },
        () => { observe('subscribed again'); assert.deepEqual(logs(), ended); return reply('Done'); },
      ]);
      await agent.prompt('Fixture');
      observe('settled');
      assert.equal(agent.agent.state.messages.at(-1).content[0].text, 'Done', agent.agent.state.errorMessage);
      assert.deepEqual(errors, []);
      assert.deepEqual(observations, [['retry', 0, 3], ['subscribed again', 2, 5], ['settled', 0, 0]]);
      assert.deepEqual(files.slice(3), [files[0], files[2]], 'New subscriptions continue the same event files');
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
