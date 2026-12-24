import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

test('only the switch grants access; a deliberate duration choice resets an active grant', async (t) => {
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
  const { access, duration, hours, options } = elements;
  duration.value = '15';
  duration.onchange();
  assert.deepEqual(calls.map((m) => m.action), ['get']);
  access.checked = true;
  access.onchange();
  await setImmediate();
  assert.equal(until, 910000);
  assert.equal(options.hidden, false);
  assert.equal(duration.value, '');
  for (const value of ['60', '-1', '60']) {
    duration.value = value;
    duration.onchange();
  }
  assert.equal(calls.length, 2);
  duration.onkeydown({ key: 'Enter', preventDefault() {} });
  await setImmediate();
  assert.deepEqual(calls.at(-1), { action: 'renew', ms: 3600000, until: 910000 });
  assert.equal(access.checked, true);
  assert.equal(duration.value, '');
  hours.focus = () => {};
  duration.value = 'custom';
  duration.onchange();
  hours.reportValidity = () => false;
  hours.onkeydown({ key: 'Enter', preventDefault() {} });
  hours.reportValidity = () => true;
  hours.valueAsNumber = 1.5;
  hours.onkeydown({ key: 'Tab' });
  hours.onchange?.();
  assert.equal(calls.length, 3);
  hours.onkeydown({ key: 'Enter', preventDefault() {} });
  await setImmediate();
  assert.deepEqual(calls.at(-1), { action: 'renew', ms: 5400000, until: 3610000 });
  access.checked = false;
  access.onchange();
  await setImmediate();
  assert.equal(duration.value, '15');
  assert.deepEqual(calls.map((m) => m.action), ['get', 'on', 'renew', 'renew', 'off']);
});
