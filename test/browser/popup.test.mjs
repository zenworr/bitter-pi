import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

async function popup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 });
  const elements = {};
  global.document = { getElementById: (id) => (elements[id] ??= {}) };
  const calls = [];
  const messages = [];
  const port = {
    onMessage: { addListener(fn) { port.show = fn; } },
    onDisconnect: { addListener(fn) { port.close = fn; } },
    postMessage(message) { messages.push(message); },
  };
  let until = 0;
  global.chrome = {
    storage: { onChanged: { addListener() {} } },
    runtime: {
      connect({ name }) {
        port.opens = (port.opens ?? 0) + 1;
        assert.equal(name, 'monitor');
        return port;
      },
      onMessage: { addListener() {} },
      async sendMessage(message) {
        calls.push(message);
        if (message.action === 'off') until = 0;
        if (message.ms) until = message.ms === -1 ? -1 : Date.now() + message.ms;
        return { until, status: until ? 'on' : 'off' };
      },
    },
  };
  t.after(() => {
    delete global.chrome;
    delete global.document;
  });
  await import(`../../src/browser/extension/popup.js?${t.name}`);
  await setImmediate();
  return { elements, port, messages, calls, get until() { return until; } };
}

test('only the switch grants access and the duration picker cannot renew it', async (t) => {
  const view = await popup(t);
  const { elements, calls } = view;
  const { access, duration, options } = elements;
  duration.value = '15';
  duration.onchange();
  assert.deepEqual(calls.map((m) => m.action), ['get']);
  access.checked = true;
  access.onchange();
  await setImmediate();
  assert.equal(view.until, 910000);
  assert.equal(options.hidden, true);
  duration.value = '-1';
  duration.onchange();
  duration.onkeydown?.({ key: 'Enter', preventDefault() {} });
  assert.equal(calls.length, 2);
  access.checked = false;
  access.onchange();
  await setImmediate();
  assert.equal(options.hidden, false);
  assert.deepEqual(calls.map((m) => m.action), ['get', 'on', 'off']);
  view.port.close(); // Worker went idle with access off.
  assert.equal(view.port.opens, 1);
  access.checked = true;
  access.onchange();
  await setImmediate();
  assert.equal(view.port.opens, 2);
});

test('connecting is not On and the same switch cancels the request', async (t) => {
  const { elements: { access, duration, state, options }, port } = await popup(t);
  const actions = [];
  chrome.runtime.sendMessage = async ({ action }) => {
    actions.push(action);
    if (action === 'off') return { status: 'off', until: 0 };
    return { status: action === 'on' ? 'connecting' : 'on', until: -1 };
  };
  duration.value = '-1';
  access.checked = true;
  access.onchange();
  assert.equal(access.checked, false);
  await setImmediate();
  assert.match(state.textContent, /^Connecting/);
  assert.equal(access.checked, false);
  assert.equal(access.disabled, false);
  assert.equal(options.hidden, true);
  assert.equal(port.opens, undefined);
  access.checked = true;
  access.onchange();
  assert.equal(state.textContent, 'Cancelling…');
  access.checked = true;
  access.onchange();
  assert.equal(access.checked, false);
  await setImmediate();
  t.mock.timers.tick(1000);
  assert.deepEqual(actions, ['on', 'off']);
  assert.equal(state.textContent, 'Off');
  access.checked = true;
  access.onchange();
  await setImmediate();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(state.textContent, 'On until you turn it off');
  assert.equal(access.checked, true);
  assert.equal(port.opens, 1);
});

test('a stale response cannot override a failed save warning after cancel', async (t) => {
  const { elements: { access, duration, state, problem } } = await popup(t);
  const grant = Promise.withResolvers();
  chrome.runtime.sendMessage = ({ action }) => action === 'on' ? grant.promise : { status: 'unsaved', until: 0 };
  duration.value = '15';
  access.checked = true;
  access.onchange();
  access.checked = true;
  access.onchange();
  await setImmediate();
  grant.resolve({ status: 'on', until: 910000 });
  await setImmediate();
  assert.equal(access.checked, false);
  assert.equal(state.textContent, 'Off for now');
  assert.match(problem.textContent, /may turn back on/);
  access.checked = true;
  access.onchange();
  await setImmediate();
  assert.equal(state.textContent, 'On');
  assert.equal(problem.textContent, '');
});

test('monitor updates details and quiet subscriptions without replacing focused rows', async (t) => {
  const { elements, port, messages } = await popup(t);
  elements.access.checked = true;
  elements.duration.value = '-1';
  elements.access.onchange();
  await setImmediate();
  const rows = new Set();
  elements.clients = { append: row => rows.add(row) };
  elements.count = { focus() { document.activeElement = this; } };
  function cloneNode() {
    const button = { setAttribute(key, value) { this[key] = value; } };
    const parts = { button, b: {}, span: {}, time: {}, small: {} };
    return {
      classList: { toggle(key, value) { this[key] = value; } },
      querySelector: key => parts[key],
      contains: el => el === button,
      remove() { rows.delete(this); },
    };
  }
  elements.row = { content: { firstElementChild: { cloneNode } } };
  const client = {
    id: 'local', name: 'Worker', project: 'demo', host: 'dev', session: 'ffffffff', run: 'ae21189b',
    actions: 4, captures: 1, inputs: 2, calls: 1, active: false, action: 'Keyboard input', at: Date.now(), listening: true,
  };
  port.show({ on: true, canDisconnect: true, clients: [client] });
  const [row] = rows;
  const button = row.querySelector('button');
  const details = 'Worker · demo · dev\nSession ffffffff · Run ae21189b\n1 capture · 2 inputs · 1 browser call';
  assert.equal(row.querySelector('b').title, details);
  assert.equal(button['aria-description'], details);
  assert.equal(row.querySelector('span').textContent, 'Keyboard input');
  assert.equal(row.classList.active, true);
  t.mock.timers.tick(3000);
  assert.equal(row.querySelector('span').textContent, 'Listening');
  assert.equal(row.classList.active, false);
  document.activeElement = button;
  port.show({ on: true, canDisconnect: true, clients: [{ ...client, actions: 5, calls: 2, listening: false }] });
  assert.equal(row.querySelector('span').textContent, 'Idle');
  assert.match(button['aria-description'], /2 browser calls$/);
  assert.equal(button['aria-description'], row.querySelector('b').title);
  assert.equal(document.activeElement, button);
  button.onclick();
  assert.deepEqual(messages, [{ disconnect: 'local' }]);
  const unknown = { ...client, id: 'other', name: 'Unknown client', project: '', host: '', session: '', run: '' };
  port.show({ on: true, canDisconnect: false, clients: [unknown] });
  assert.equal(document.activeElement, elements.count);
  const [other] = rows;
  assert.equal(other.querySelector('button').hidden, true);
  assert.equal(other.querySelector('b').title, 'Unknown client\n1 capture · 2 inputs · 1 browser call');
  port.show({ on: true, clients: [] });
  assert.equal(elements.count.textContent, 'No agents connected');
  assert.equal(rows.size, 0);
  port.close();
  assert.equal(elements.monitor.hidden, true);
  // With access on, losing the worker restarts it and reopens the monitor.
  await setImmediate();
  assert.equal(elements.state.textContent, 'On until you turn it off');
  assert.equal(port.opens, 2);
});
