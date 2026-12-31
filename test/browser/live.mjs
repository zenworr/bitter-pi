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
  let child, tool, setup;
  const hooks = {};
  t.after(async () => {
    hooks.agent_settled?.();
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
    on(name, fn) { hooks[name] = fn; },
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
  const state = (label, title = label) => until(label, async () =>
    await ui(`globalThis.document?.getElementById('state')?.textContent`) === label &&
    await worker('chrome.action.getTitle({})') === `Bitter Browser: ${title}`);
  const monitor = () => ui(`document.querySelector('#monitor').checkVisibility()
    ? document.querySelector('#monitor').innerText : ''`);
  await state('Off');
  await until('monitor hidden', async () => !(await monitor()));
  assert.equal(await ui(`document.getElementById('access').labels[0].textContent.trim()`), 'Browser access');
  assert.ok(await ui(`(() => {
    const control = document.getElementById('access');
    const label = control.labels[0].getBoundingClientRect();
    const toggle = control.getBoundingClientRect();
    const duration = document.getElementById('duration').getBoundingClientRect();
    const privacy = document.getElementById(control.getAttribute('aria-describedby'));
    return label.left < toggle.left && label.top < toggle.bottom && label.bottom > toggle.top &&
      document.getElementById('state').getBoundingClientRect().top >= label.bottom &&
      duration.bottom <= privacy.getBoundingClientRect().top && privacy.checkVisibility();
  })()`), 'Switch beside its label, state below it, privacy visible after duration');
  console.log('Enabling access');
  await ui(`document.getElementById('access').click()`);
  await until('timed grant', async () => await ui(`document.getElementById('state').textContent`) === 'On');
  const deadline = await ui(`chrome.storage.local.get('debugUntil').then(({ debugUntil }) => {
    const end = new Date(debugUntil);
    return end.toDateString() === new Date().toDateString() ? end.toLocaleTimeString() :
      end.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  })`);
  await state('On', `On until ${deadline}`);
  assert.equal(await worker('chrome.action.getBadgeText({})'), '');
  await until('empty monitor', async () => (await monitor()).includes('No agents connected'));
  assert.equal(await call('ping'), 'connected');
  await until('connected Pi', async () => (await monitor()).includes('1 agent connected'));
  assert.match(await monitor(), /Idle.*0 requests/s);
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

  const { socket } = await call('schema');
  const client = { id: randomUUID(), session: '1234abcd', name: 'Reviewer', project: 'sample', host: 'dev' };
  function connect(request) {
    const s = createConnection(socket);
    t.after(() => s.destroy());
    s.resume();
    s.write(JSON.stringify({ client, id: 1, ...request }) + '\n');
    return s;
  }
  const rows = () => ui(`Array.from(document.querySelectorAll('#clients > li'), li => li.innerText)`);
  const active = n => ui(`document.querySelectorAll('#clients > li')[${n}].classList.contains('active')`);
  console.log('Checking a quiet subscription until another agent detaches it');
  await call('debugger.events', { tabId });
  await until('quiet listener', async () => /Listening.*\ds ago/s.test((await rows())[0]));
  assert.equal(await active(0), false);
  const detaching = connect({ method: 'debugger.detach', tabId });
  await until('no listener', async () => /Idle.*\ds ago/s.test((await rows())[0]));
  await call('Runtime.evaluate', { tabId, params: { expression: '1' } });

  console.log('Checking three connections grouped as one more agent');
  // Keep an evaluation pending while another socket shares Pi's attachment.
  const evaluating = connect({ method: 'Runtime.evaluate', tabId: blank.id,
    params: { expression: 'window.pending = new Promise(() => {})', awaitPromise: true } });
  await until('evaluation', async () => /Browser action.*2 requests/s.test((await rows())[1]));
  for (const [id, method, params] of [[2, 'Input.insertText', { text: 'secret' }], [3, 'Page.captureScreenshot']])
    evaluating.write(JSON.stringify({ id, method, tabId: blank.id, params }) + '\n');
  const listening = connect({ method: 'debugger.events', tabId });
  await until('grouped counter', async () => (await rows())[1]?.includes('5 requests'));
  await until('Pi idle', async () => /Idle.*\ds ago/s.test((await rows())[0]));
  const text = await monitor();
  assert.match(text, /2 agents connected/);
  assert.match(text, /Reviewer · sample.*Browser action.*now.*dev · 5 requests/s);
  assert.doesNotMatch(text, /Runtime|evaluate|Promise|secret|document\.title|Bitter|data:text|debugger\.events/);
  // Only the popup can open this port. It never receives the full run ID.
  const snapshot = () => ui(`new Promise(resolve => {
    const port = chrome.runtime.connect({ name: 'monitor' });
    port.onMessage.addListener(state => { port.disconnect(); resolve(state); });
  })`);
  const { clients } = await snapshot();
  assert.ok(!JSON.stringify(clients).includes(client.id));
  const { id: handle, at, ...reviewer } = clients[1];
  assert.deepEqual(reviewer, {
    name: 'Reviewer', project: 'sample', host: 'dev', actions: 5, action: 'Browser action', active: true,
    captures: 1, inputs: 1, calls: 3, session: '1234abcd', run: client.id.slice(0, 8), listening: true,
  });
  for (const c of clients) {
    assert.equal(c.captures + c.inputs + c.calls, c.actions);
    for (const alias of [c.session, c.run]) assert.match(alias, /^([0-9a-f]{8})?$/);
  }
  assert.equal(await ui(`document.querySelector('#clients > li:nth-child(2) b').title`),
    `Reviewer · sample · dev\nSession 1234abcd · Run ${client.id.slice(0, 8)}\n1 capture · 1 input · 3 browser calls`);
  const attached = () => worker(`chrome.debugger.getTargets().then(ts =>
    ts.filter(t => [${tabId}, ${blank.id}].includes(t.tabId) && t.attached).length)`);
  assert.equal(await attached(), 2);
  console.log('Disconnecting only the second agent by keyboard');
  // The macOS setting for Tab navigation varies. Activate the focused button with Enter.
  assert.match(await ui(`document.querySelector('#clients > li:nth-child(2) button').focus();
    document.activeElement.getAttribute('aria-label')`), /Disconnect Reviewer/);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13 });
  await until('both selected sockets closed', () => [detaching, evaluating, listening].every(s => s.closed));
  await until('one remaining agent', async () => (await monitor()).includes('1 agent connected'));
  assert.doesNotMatch(await monitor(), /Reviewer/);
  assert.equal(await ui('document.activeElement.id'), 'count');
  await state('On', `On until ${deadline}`);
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
  hooks.agent_settled();
  console.log('Enabling without a deadline');
  await ui(`document.getElementById('duration').value = '-1'; document.getElementById('access').click()`);
  await state('On until you turn it off');

  console.log('Checking that a provider retry preserves print emulation without an event subscription');
  hooks.agent_start({}, new AbortController());
  const printing = async () => (await call('Runtime.evaluate', { tabId, params: { expression: `matchMedia('print').matches` } })).result.value;
  assert.equal(await printing(), false);
  await call('Emulation.setEmulatedMedia', { tabId, params: { media: 'print' } });
  assert.equal(await printing(), true);
  hooks.agent_end({ messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded_error' }] });
  hooks.agent_start({}, new AbortController());
  assert.equal(await printing(), true);
  hooks.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] });
  hooks.agent_settled();
  await until('debugger detach after retry', async () => (await attached()) === 0);
  await ui(`document.getElementById('access').click()`);
  await state('Off');
  console.log('Closing Chrome');
  const stopped = once(child, 'exit');
  await cdp('Browser.close');
  assert.equal((await stopped)[0], 0);
});
