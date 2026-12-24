import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

test('only the switch grants access and the duration picker cannot renew it', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const elements = {};
  global.document = { getElementById: (id) => (elements[id] ??= {}) };
  const calls = [];
  let until = 0;
  global.chrome = {
    storage: { onChanged: { addListener() {} } },
    runtime: {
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
  await import('../../src/browser/extension/popup.js');
  await setImmediate();
  const { access, duration, options } = elements;
  duration.value = '15';
  duration.onchange();
  assert.deepEqual(calls.map((m) => m.action), ['get']);
  access.checked = true;
  access.onchange();
  await setImmediate();
  assert.equal(until, 910000);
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
});
