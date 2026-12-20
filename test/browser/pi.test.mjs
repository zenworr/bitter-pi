import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const cli = resolve(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');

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
    if (mode === 'nested') {
      assert.deepEqual(requests[3].params, [{ active: false }]);
      assert.match(results[0].content.at(-1).text, /true,7,5000,42.*time.*out.*No such tab/i);
    } else {
      const schema = JSON.parse(results[0].content[0].text);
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

test('aborting the run closes the event stream before unrelated tools settle', async (t) => {
  const cwd = mkdtempSync(resolve(tmpdir(), 'bb-'));
  const path = `${cwd}/socket`;
  const server = createServer(socket => socket.once('data', () => {
    socket.write('{"id":1,"result":{"tabId":7}}\n');
  }));
  const hooks = {};
  let tool;
  t.after(() => {
    hooks.agent_settled?.();
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const old = process.env.BITTER_BROWSER_SOCKET;
  process.env.BITTER_BROWSER_SOCKET = path;
  const { default: browser } = await import('../../src/browser/index.ts');
  if (old === undefined) delete process.env.BITTER_BROWSER_SOCKET;
  else process.env.BITTER_BROWSER_SOCKET = old;
  browser({ on(name, fn) { hooks[name] = fn; }, registerTool(def) { tool = def; } });
  const run = new AbortController();
  hooks.agent_start?.({}, run);
  const { path: log } = (await tool.execute('a', { method: 'debugger.events', tabId: 7 }, run.signal, undefined, run)).structuredContent;
  const [socket] = await connected;
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) });
  assert(existsSync(log));
  run.abort();
  assert(!existsSync(log));
  await closed;
});
