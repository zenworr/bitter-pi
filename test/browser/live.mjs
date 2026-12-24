// Run with Chrome for Testing. Only the disposable browser's debugger pipe is exposed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

// The pipe drives the toolbar. All page commands go through the Pi extension.
function debuggerPipe(child) {
  const chunks = child.stdio[4].setEncoding('utf8')[Symbol.asyncIterator]();
  let input = '', id = 0;
  return async (method, params, sessionId) => {
    child.stdio[3].write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0');
    for (;;) {
      while (!input.includes('\0')) {
        const chunk = await chunks.next();
        if (chunk.done) throw Error(`Chrome closed during ${method}`);
        input += chunk.value;
      }
      const end = input.indexOf('\0'), msg = JSON.parse(input.slice(0, end));
      input = input.slice(end + 1);
      if (msg.id !== id) continue; // Ignore events.
      if (msg.error) throw Error(`${method}: ${msg.error.message}`);
      return msg.result;
    }
  };
}

async function until(label, check) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw Error(`Timed out waiting for ${label}`);
}

test('Bitter Browser: toolbar → native helper → Pi → page', { timeout: 180000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/bitter-'));
  const extension = `${root}/.local/share/bitter-browser/extension`, profile = `${root}/test profile`;
  Object.assign(process.env, { HOME: root, XDG_RUNTIME_DIR: root, XDG_CACHE_HOME: root, XDG_CONFIG_HOME: root });
  delete process.env.BITTER_BROWSER_SOCKET;
  let child, cleanup, tool, setup;
  t.after(async () => {
    cleanup?.();
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  // Resolve the socket from this temporary home, not an existing browser session.
  const { default: browser } = await import('../../src/browser/index.ts');
  const connections = [];
  browser({
    registerCommand(name, command) { if (name === 'browser') setup = command.handler; },
    on(name, fn) { if (name === 'agent_settled') cleanup = fn; },
    registerTool(def) { tool = def; },
    events: { emit(name, event) { if (name === 'bitter-pi:browser:connection') connections.push(event.connected); } },
  });
  const call = async (method, args) => (await tool.execute('test', { method, ...args }, undefined, undefined,
    { cwd: '/fake/project', sessionManager: { getSessionId: () => 'test', getSessionName: () => 'Example' } })).structuredContent;
  mkdirSync(profile);
  await setup(`--dir "${profile}"`, { mode: 'tui', hasUI: true, ui: { notify: console.log } });
  const [origin] = JSON.parse(readFileSync(`${profile}/NativeMessagingHosts/org.bitter_browser.host.json`)).allowed_origins;
  console.log('Starting Chrome');
  child = spawn(process.argv[2], [
    '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, `--load-extension=${extension}`,
    `--disable-extensions-except=${extension}`, '--no-first-run', '--no-default-browser-check', '--use-mock-keychain',
    '--disable-sync', '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:0', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] });
  await once(child, 'spawn');
  const cdp = debuggerPipe(child);
  async function attach(file) {
    const { targetId } = await until(file, async () =>
      (await cdp('Target.getTargets')).targetInfos.find(t => t.url === origin + file));
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp(method, params, sessionId);
    const evaluate = async expression => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw Error(r.result.description);
      return r.result.value;
    };
    return { evaluate, send };
  }
  console.log('Waiting for extension worker');
  const { evaluate: worker } = await attach('switch.js');
  await until('extension startup', () => worker('!!globalThis.chrome?.action'));
  console.log('Opening popup');
  await worker('chrome.action.openPopup()');
  const { evaluate: ui, send } = await attach('popup.html');
  const state = label => until(label, async () =>
    await ui(`globalThis.document?.getElementById('state')?.textContent`) === label &&
    await worker('chrome.action.getTitle({})') === `Bitter Browser: ${label}`);
  const monitor = () => ui(`document.querySelector('#monitor').checkVisibility()
    ? document.querySelector('#monitor').innerText : ''`);
  await state('Off');
  await until('monitor hidden', async () => !(await monitor()));
  console.log('Enabling access');
  await ui(`document.getElementById('access').click()`);
  await state('On');
  assert.equal(await worker('chrome.action.getBadgeText({})'), '');
  await until('empty monitor', async () => (await monitor()).includes('No agents connected'));
  assert.equal(await call('ping'), 'connected');
  await until('connected Pi', async () => (await monitor()).includes('1 agent connected'));
  assert.match(await monitor(), /Idle.*0 actions/s);
  console.log('Checking page title through Pi');
  const url = 'data:text/html,%3Ctitle%3EBitter%3C/title%3E';
  const { id: tabId, windowId } = await call('tabs.create', { params: [{ url, active: false }] });
  await until('page title', async () =>
    (await call('Runtime.evaluate', { tabId, params: { expression: 'document.title' } })).result.value === 'Bitter');
  console.log('Checking tab metadata and window through Pi');
  const [tab] = await call('tabs.query', { params: [{ title: 'Bitter' }] });
  assert.equal(tab?.id, tabId);
  assert.equal(tab.title, 'Bitter');
  assert.equal(tab.url, url);
  const window = await call('windows.get', { params: [windowId, { populate: true }] });
  assert.equal(window.tabs.find(t => t.id === tabId).url, url);
  const blank = window.tabs.find(t => t.url === 'about:blank');

  console.log('Checking two connections grouped as one more agent');
  const { socket } = await call('schema');
  const client = { id: randomUUID(), name: 'Reviewer', project: 'sample', host: 'dev' };
  function connect(request) {
    const s = createConnection(socket);
    t.after(() => s.destroy());
    s.resume();
    s.write(JSON.stringify({ client, id: 1, ...request }) + '\n');
    return s;
  }
  // Keep the inspection pending while a second socket shares Pi's attachment.
  const inspecting = connect({ method: 'Runtime.evaluate', tabId: blank.id,
    params: { expression: 'window.pending = new Promise(() => {})', awaitPromise: true } });
  const rows = () => ui(`Array.from(document.querySelectorAll('#clients > li'), li => li.innerText)`);
  await until('inspection', async () => (await rows())[1]?.includes('Inspecting page'));
  const listening = connect({ method: 'debugger.events', tabId });
  await until('grouped counter', async () => (await rows())[1]?.includes('2 actions'));
  await until('Pi idle', async () => /Idle.*\ds ago/s.test((await rows())[0]));
  const text = await monitor();
  assert.match(text, /2 agents connected/);
  assert.match(text, /Reviewer · sample.*Inspecting page.*now.*dev · 2 actions/s);
  assert.doesNotMatch(text, /Runtime|evaluate|Promise|document\.title|Bitter|data:text|debugger\.events/);
  assert.ok(!text.includes(client.id));
  const attached = () => worker(`chrome.debugger.getTargets().then(ts =>
    ts.filter(t => [${tabId}, ${blank.id}].includes(t.tabId) && t.attached).length)`);
  assert.equal(await attached(), 2);
  console.log('Disconnecting only the second agent by keyboard');
  // The macOS setting for Tab navigation varies. Activate the focused button with Enter.
  assert.match(await ui(`document.querySelector('#clients > li:nth-child(2) button').focus();
    document.activeElement.getAttribute('aria-label')`), /Disconnect Reviewer/);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13 });
  await until('both selected sockets closed', () => inspecting.closed && listening.closed);
  await until('one remaining agent', async () => (await monitor()).includes('1 agent connected'));
  assert.doesNotMatch(await monitor(), /Reviewer/);
  await state('On');
  await until('only shared attachment remains', async () => (await attached()) === 1);
  assert.equal(await call('ping'), 'connected');
  assert.deepEqual(connections, [true]);
  await call('debugger.events', { tabId: blank.id });
  assert.equal(await attached(), 2);

  console.log('Disabling access');
  await ui(`document.getElementById('access').click()`);
  await state('Off');
  await until('monitor hidden', async () => !(await monitor()));
  await until('debugger detach', async () => (await attached()) === 0);
  await assert.rejects(call('ping'), /disconnected|connect|ECONNRESET|EPIPE/i);
  console.log('Closing Chrome');
  const stopped = once(child, 'exit');
  await cdp('Browser.close');
  assert.equal((await stopped)[0], 0);
});
