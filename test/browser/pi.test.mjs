import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const cli = resolve(root, 'node_modules/.bin/pi');

for (const [mode, flags, change] of [
  ['direct', []],
  ['nested', ['--tools', '+codemode']],
  ['direct', ['--tools', '+codemode'], 'disable'],
  ['excluded', ['--tools', 'read,codemode,browser'], 'before'],
  ['excluded', ['--tools', 'read,codemode,browser'], 'after'],
  ['nested', ['--tools', 'read,codemode,browser']],
  ['nested', ['--tools', 'read,codemode,browser'], 'only'],
  ['excluded', ['--tools', 'read,codemode']],
  ['excluded', [], 'before'],
  ['excluded', [], 'after'],
  ['excluded', ['--tools', '+codemode'], 'before'],
  ['excluded', ['--tools', '+codemode'], 'after'],
  ['excluded', ['--exclude-tools', 'browser']],
  ['excluded', ['--tools', '+codemode', '--exclude-tools', 'browser']],
  ['excluded', ['--no-tools']],
]) {
  const restricted = change === 'before' || change === 'after';
  const label = restricted ? `read-only hook ${change} Browser` : change === 'disable' ? 'direct after disabling Code Mode' : change === 'only' ? 'nested only' : mode;
  test(`Pi: Browser ${label} ${flags.join(' ')}`.trim(), async (t) => {
    const cwd = mkdtempSync(resolve(tmpdir(), 'bb-'));
    if (change === 'only') {
      mkdirSync(`${cwd}/agent`);
      writeFileSync(`${cwd}/agent/settings.json`, JSON.stringify({ codemode: { mode: 'only' } }));
    }
    const path = `${cwd}/socket`;
    const requests = [];
    let connections = 0;
    const event = (target) => ({ ...target, method: 'Runtime.executionContextsCleared', params: {} });
    const server = createServer((socket) => {
      connections++;
      const line = (message) => JSON.stringify(message) + '\n';
      const reply = (id, result, ...events) => socket.write([{ id, result }, ...events].map(line).join(''));
      let evaluation, late;
      createInterface({ input: socket }).on('line', (text) => {
        const args = JSON.parse(text);
        requests.push(args);
        const { id, method, params } = args;
        switch (method) {
          case 'Runtime.evaluate': {
            const result = { result: { type: 'string', value: 'PRIVATE' } };
            if (mode === 'nested') evaluation = () => reply(id, result);
            else reply(id, result);
            break;
          }
          case 'Accessibility.getFullAXTree':
            reply(id, { nodes: Array(5000).fill({ role: 'cell', name: 'intermediate' }) });
            evaluation?.(); // Complete the two concurrent calls in reverse order.
            break;
          case 'tabs.get':
            if (params[0] === 404) socket.write(line({ id, error: { message: 'No such tab' } }));
            else if (mode === 'nested') late = () => reply(id, { id: 7 });
            else reply(id, { id: 7 });
            break;
          case 'tabs.create':
            late(); // The timed-out reply arrives while another call is pending.
            reply(id, { id: 42 });
            break;
          case 'debugger.events': {
            const target = args.tabId ? { tabId: args.tabId } : { targetId: args.targetId };
            reply(id, target, event(target));
            break;
          }
          case 'Page.captureScreenshot':
            reply(id, { data: '/9j/2Q==' }, ...(mode === 'direct' ? [event({ tabId: 7 })] : []));
            // Subscription loss must remain visible even if the next command succeeds.
            if (mode === 'direct') socket.end();
            break;
          default:
            socket.write(line({ id, error: { message: 'Unexpected ' + method } }));
        }
      });
    });
    t.after(() => {
      server.close();
      rmSync(cwd, { recursive: true, force: true });
    });
    server.listen(path);
    await once(server, 'listening');
    const extensions = [resolve(root, 'extensions/browser.ts'), resolve(import.meta.dirname, 'faux.ts')];
    if (change === 'before') extensions.reverse();
    const args = [
      cli, '--offline', '--no-session', '--no-mcp', '-ns', '-np', '-nc', '-ne',
      '-e', 'builtin:codemode',
      ...extensions.flatMap(path => ['-e', path]),
      ...flags, '--provider', 'faux', '--model', 'faux-1', '-p', 'fixture',
    ];
    const run = promisify(execFile)(process.execPath, args, {
      cwd,
      timeout: 20000,
      env: {
        HOME: cwd,
        XDG_RUNTIME_DIR: cwd,
        TMPDIR: cwd,
        PI_CODING_AGENT_DIR: `${cwd}/agent`,
        PI_OFFLINE: '1',
        TEST_BROWSER_MODE: mode,
        TEST_DISABLE_CODEMODE: change === 'disable' ? '1' : '0',
        TEST_READ_ONLY: restricted ? '1' : '0',
        PATH: process.env.PATH,
        BITTER_BROWSER_SOCKET: path,
      },
    });
    run.child.stdin.end();
    await run;
    const messages = JSON.parse(readFileSync(`${cwd}/messages.json`));
    const { toolsAdded = [], sections } = messages[0];
    if (restricted) assert.deepEqual(toolsAdded.map(t => t.name), ['read']);
    assert.equal(
      toolsAdded.some((tool) => tool.name === 'browser'),
      mode === 'direct',
    );
    const code = toolsAdded.find(t => t.name === 'codemode');
    assert.equal(/\bbrowser\b/.test(sections.codemode), change === 'only');
    assert.equal(/tools\.browser/.test(code?.description), mode === 'nested' && change !== 'only');
    const results = messages.filter((m) => m.role === 'toolResult');
    assert.deepEqual(results.filter((r) => r.isError), []);
    assert.equal(connections, { direct: 2, nested: 1, excluded: 0 }[mode]);
    assert.equal(requests.length, { direct: 7, nested: 6, excluded: 0 }[mode]);
    assert.equal(new Set(requests.map((r) => r.id)).size, requests.length);
    assert(requests.every((r) => Number.isInteger(r.id) && !('file' in r) && !('timeoutMs' in r)));
    if (mode === 'excluded') return;
    assert.equal(JSON.stringify(messages).includes('PRIVATE'), mode === 'direct');
    assert(results.flatMap((r) => r.content).some((b) => b.type === 'image' && b.data === '/9j/2Q=='));
    assert.equal(requests[0].params.returnByValue, true);
    assert(!JSON.stringify(messages).includes('intermediate'));
    const firstReply = JSON.parse(results[0].content.at(-1).text);
    const [docs, schema] = mode === 'nested' ? firstReply : [[JSON.stringify(toolsAdded.find(tool => tool.name === 'browser'))], firstReply];
    assert.equal(docs.length, mode === 'nested' ? 2 : 1);
    for (const key of ['schema', 'debugger.getTargets', 'tabId', 'targetId', 'tabs.query', 'positional array', 'CDP takes an object', 'does not cancel']) {
      for (const doc of docs) assert(doc.includes(key), key);
    }
    const reference = resolve(root, 'src/browser/reference');
    assert.deepEqual(schema, {
      browser: `${reference}/browser_protocol.json`,
      javascript: `${reference}/js_protocol.json`,
      extensions: `${reference}/chrome.d.ts`,
      socket: path,
    });
    for (const [file, domain] of [
      [schema.browser, 'Page'],
      [schema.javascript, 'Runtime'],
    ]) {
      assert(JSON.parse(readFileSync(file)).domains.some((d) => d.domain === domain));
    }
    assert.match(readFileSync(schema.extensions, 'utf8'), /namespace tabs/);
    if (mode === 'nested') {
      assert.deepEqual(requests[3].params, [{ active: false }]);
      assert.deepEqual(firstReply.slice(2), [
        7, 5000, 42, 'No reply within 50 ms. The command may still be running.', 'No such tab',
      ]);
    } else {
      const files = JSON.parse(readFileSync(`${cwd}/files.json`));
      const [tree, tab, first, second] = results.slice(2, 6).map((r) => JSON.parse(r.content[0].text).path);
      assert.equal(JSON.parse(files[tree]).nodes.length, 5000);
      assert.deepEqual(JSON.parse(files[tab]), { id: 7 });
      assert.equal(first, second);
      const events = files[first]
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.deepEqual(events, [
        event({ tabId: 7 }),
        event({ targetId: 'worker' }),
        event({ tabId: 7 }),
        { method: 'debugger.onDisconnect' },
      ]);
      for (const file of Object.keys(files)) assert(!existsSync(file), file);
    }
  });
}

async function transport(t, method = 'debugger.events') {
  const cwd = mkdtempSync(resolve(tmpdir(), 'bb-'));
  const path = `${cwd}/socket`;
  const server = createServer();
  const hooks = {};
  let tool;
  t.after(() => {
    hooks.agent_settled?.();
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  for (const [key, value] of Object.entries({ BITTER_BROWSER_SOCKET: path, XDG_CACHE_HOME: cwd })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const { default: browser } = await import(`../../src/browser/index.ts?${encodeURIComponent(path)}`);
  browser({ registerCommand() {}, on(name, fn) { hooks[name] = fn; }, registerTool(def) { tool = def; }, events: { emit() {} } });
  const run = Object.assign(new AbortController(), { sessionManager: { getSessionId: () => 'test' } });
  // Earlier listeners on the shared signal must not prevent run cleanup.
  run.signal.addEventListener('abort', e => e.stopImmediatePropagation());
  hooks.agent_start?.({}, run);
  const call = (method, opts = {}, id = 'a', signal = run.signal, parentToolCallId) => {
    const input = { method, tabId: 7, ...opts };
    hooks.tool_call({ toolName: 'browser', toolCallId: id, parentToolCallId, input });
    return tool.execute(id, input, signal, undefined, run);
  };
  async function start(method) {
    await once(server.listen(path), 'listening');
    const connected = once(server, 'connection');
    const first = call(method);
    const [socket] = await connected;
    const [data] = await once(socket, 'data');
    socket.write(JSON.stringify({ id: JSON.parse(data).id, result: { tabId: 7 } }) + '\n');
    return { cwd, run, call, socket, server, hooks, tool, log: (await first).structuredContent.path };
  }
  return method ? start(method) : { call, start };
}

test('a missing result delimiter is not a shorter success; whitespace uses normal JSON parsing', async t => {
  for (const file of [false, true]) {
    const { call, socket } = await transport(t, 'ping');
    const valid = call('tabs.get', { file });
    socket.write('{"id":2,"result":123}  \r\n');
    const value = (await valid).structuredContent;
    assert.equal(file ? JSON.parse(readFileSync(value.path)) : value, 123);
    const bad = call('tabs.get', { file });
    socket.write(file ? '{"id":3,"result":{"v":123}\n' : '{"id":3,"result":123\n');
    await assert.rejects(bad, SyntaxError);
  }
});

test('failed connections do not add disconnects before the first subscription', async t => {
  const { call, start } = await transport(t, null);
  await assert.rejects(call('debugger.events'), /\/browser/);
  await assert.rejects(call('ping'), /switched on/);
  const log = (await start('debugger.events')).log;
  assert.equal(readFileSync(log, 'utf8'), '');
});

test('a reset after receipt reports uncertainty for every pending request', async t => {
  const { call, socket } = await transport(t);
  socket.on('error', () => {});
  const first = call('tabs.get');
  const second = call('tabs.get', { params: ['x'.repeat(900000)] });
  const [data] = await once(socket, 'data');
  assert.match(data.toString().split('\n')[0], /"id":2/);
  socket.destroy();
  await Promise.all([first, second].map(p => assert.rejects(p, /Commands may have run.*switched access off.*(?:EPIPE|ECONNRESET)/)));
});

for (const failure of ['idle', 'partial', 'disconnect']) test('a failed event log is not silently reused: ' + failure, async t => {
  const partial = failure === 'partial';
  const { call, socket, log, server } = await transport(t);
  const closed = once(socket, 'close');
  const original = fs.writeFileSync;
  const write = t.mock.method(fs, 'writeFileSync', (fd, bytes) => {
    if (partial) original(fd, bytes.subarray(0, 7));
    throw Error('ENOSPC');
  }, { times: partial ? 1 : Infinity });
  syncBuiltinESMExports();
  try {
    const result = partial && call('ping');
    if (failure === 'disconnect') socket.end();
    else socket.write('{"tabId":7,"method":"Fixture.event"}\n');
    if (partial) await assert.rejects(result, /Commands may have run.*ENOSPC/);
    await closed;
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  server.on('connection', peer => createInterface({ input: peer }).on('line', line => {
    const { id } = JSON.parse(line);
    peer.write(JSON.stringify({ id, result: { tabId: 7 } }) + '\n');
  }));
  await call('ping');
  await assert.rejects(call('debugger.events'), /ENOSPC/);
  const next = await call('debugger.events');
  assert.notEqual(next.structuredContent.path, log);
  assert.equal(readFileSync(log, 'utf8'), partial ? '{"tabId' : '');
});

test('aborting the run closes the event stream before unrelated tools settle', async (t) => {
  const { run, socket, log } = await transport(t);
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
  assert(existsSync(log));
  run.abort();
  assert(!existsSync(log));
  await closed;
});

test('fragmented UTF-8 replies preserve file bytes, byte thresholds and live event order', async (t) => {
  const { run, socket, log, call } = await transport(t);
  const { DEFAULT_MAX_BYTES } = await import('@earendil-works/pi-coding-agent');
  const exact = `"🌐${'x'.repeat(DEFAULT_MAX_BYTES - 6)}"`;
  const over = exact.replace('x', 'é');
  const first = '{"tabId":7,"method":"Fixture.event","params":{"text":"雪"}}\n'.repeat(3000);
  const last = '{"method":"Fixture.end","sessionId":"child"}\n';
  const inline = call('Fixture.inline');
  const large = call('Fixture.file');
  const nested = call('Fixture.nested', {}, 'child', run.signal, 'code');
  const shot = call('Page.captureScreenshot', { file: true });
  socket.write(first + '{"i');
  await new Promise(setImmediate);
  const bytes = Buffer.from(`d":3,"result":${over}}\n`);
  const split = bytes.indexOf('🌐') + 2;
  socket.write(bytes.subarray(0, split));
  await new Promise(setImmediate);
  socket.write(bytes.subarray(split, -1));
  await new Promise(setImmediate);
  socket.write(`\n${last}{"id":2,"result":${exact}}\n{"result":${over}, "id":4}\n{"id":5,"result":{"data":"aA=="}}\n`);
  assert.equal((await inline).content[0].text, exact);
  assert.equal(readFileSync(log, 'utf8'), first + last);
  const { path } = (await large).structuredContent;
  assert.equal(statSync(path).mode & 0o777, 0o400);
  assert.equal(readFileSync(path, 'utf8'), over);
  assert.equal((await nested).structuredContent, JSON.parse(over));
  const image = (await shot).structuredContent.path;
  assert.equal(readFileSync(image, 'utf8'), '{"data":"aA=="}');
  run.abort();
  for (const file of [log, image, path]) assert(!existsSync(file));
});

test('a failed save keeps a small result, omits a large one and never replays', async t => {
  const { call, socket, cwd } = await transport(t, 'ping');
  writeFileSync(`${cwd}/bitter-pi`, ''); // Nothing can be saved below a file.
  const requests = [];
  createInterface({ input: socket }).on('line', line => { requests.push(JSON.parse(line).method); });
  const created = call('tabs.create', { file: true });
  socket.write('{"id":2,"result":{"id":78434}}\n');
  await assert.rejects(created, /^Error: The command returned a result, but Pi couldn’t save it\. Result: \{"id":78434\} .*(ENOTDIR|EEXIST)/);
  const large = call('Runtime.evaluate');
  socket.write(`{"id":3,"result":{"value":"${'x'.repeat(60000)}"}}\n`);
  await assert.rejects(large, e => /returned a result.*too large to include\. .*(ENOTDIR|EEXIST)/.test(e.message) && e.message.length < 1000);
  const received = once(socket, 'data');
  const ping = call('ping');
  await received;
  socket.write('{"id":4,"result":"connected"}\n');
  await ping;
  assert.deepEqual(requests, ['tabs.create', 'Runtime.evaluate', 'ping']);
});

test('late and incomplete file replies never create storage', async (t) => {
  const { cwd, socket, call } = await transport(t, 'Runtime.enable');
  const waiting = call('Debugger.resume', { timeoutMs: 0 });
  await assert.rejects(call('Runtime.evaluate', { timeoutMs: 5, file: true }), {
    name: 'TimeoutError', message: 'No reply within 5 ms. The command may still be running.',
  });
  const incomplete = call('Page.captureScreenshot', { file: true });
  socket.write('{"tabId":7,"method":"Fixture.unsolicited"}\n');
  socket.end('{"id":3,"result":false}\n{"id":2,"result":true}\n{"id":4,"result":{"data":"partial');
  assert.equal((await waiting).structuredContent, true);
  await assert.rejects(incomplete, /Browser disconnected/);
  assert(!existsSync(resolve(cwd, 'bitter-pi')));
});

test('cancellation between reply and publication leaves no result or subscription files', async t => {
  for (const method of ['debugger.events', 'tabs.get']) {
    const { call, run, socket, cwd } = await transport(t, 'ping');
    const { signal } = new AbortController();
    signal.removeEventListener = () => run.abort();
    const pending = call(method, { file: true }, 'a', signal);
    socket.write('{"id":2,"result":{"tabId":7}}\n');
    await assert.rejects(pending, /run ended/);
    const cache = resolve(cwd, 'bitter-pi');
    assert.deepEqual(existsSync(cache) ? readdirSync(cache) : [], []);
    await assert.rejects(call('schema', { file: true }, 'b', signal), /run ended/);
  }
});

test('bare SDK calls cannot publish a file after cleanup', async t => {
  const { hooks, tool, socket, run, cwd } = await transport(t, 'ping');
  const { signal } = new AbortController();
  signal.removeEventListener = () => hooks.agent_settled();
  const result = tool.execute('bare', { method: 'tabs.get', file: true }, signal, undefined, run);
  socket.write('{"id":2,"result":true}\n');
  await assert.rejects(result, /run ended.*Commands may have run/);
  assert(!existsSync(resolve(cwd, 'bitter-pi')));
});

test('a provider error retires calls but keeps the socket under abort control', async t => {
  const { hooks, run, socket, log, call } = await transport(t);
  const { signal } = new AbortController();
  signal.removeEventListener = () => hooks.agent_end({ messages: [{ role: 'assistant', stopReason: 'error' }] });
  const pending = call('tabs.get', {}, 'a', signal);
  socket.write('{"id":2,"result":true}\n');
  await assert.rejects(pending, /run ended.*Commands may have run/);
  await assert.rejects(call('schema'), /Command not sent/);
  assert.equal(readFileSync(log, 'utf8'), '');
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
  run.abort();
  assert(!existsSync(log));
  await closed;
});

test('an earlier run abort cannot clean up the new run', async t => {
  const { hooks, run, call } = await transport(t, 'ping');
  hooks.agent_end();
  const current = new AbortController();
  hooks.agent_start({}, current);
  run.abort();
  const result = await call('schema', { file: true }, 'a', current.signal);
  assert(existsSync(result.structuredContent.path));
  current.abort();
  assert(!existsSync(result.structuredContent.path));
});

test('ending the run distinguishes a submitted command from one never sent', async t => {
  const { hooks, call, socket } = await transport(t, 'ping');
  const pending = call('tabs.get');
  await once(socket, 'data');
  hooks.agent_end();
  await assert.rejects(pending, /run ended.*Commands may have run/);
  await assert.rejects(call('tabs.get'), { message: 'The agent’s run ended. Command not sent.' });
});

test('another listener cannot suppress tool cancellation', async (t) => {
  const { socket, call } = await transport(t);
  const ctrl = new AbortController();
  ctrl.signal.addEventListener('abort', e => e.stopImmediatePropagation());
  const pending = call('Runtime.evaluate', {}, 'a', ctrl.signal);
  await once(socket, 'data');
  const cause = Error('Cancelled by caller');
  ctrl.abort(cause);
  const next = call('ping');
  socket.write('{"id":2,"result":true}\n{"id":3,"result":"connected"}\n');
  await assert.rejects(pending, { name: 'AbortError', cause, message: /Cancelled by caller.*Commands may have run/ });
  assert.equal((await next).structuredContent, 'connected');
});
