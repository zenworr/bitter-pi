import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import { onSessionClose } from '../../src/shared/session-close.ts';

test('session cleanup follows the current owner and unregisters on shutdown or SDK disposal', async () => {
  const hooks = {};
  const start = id => hooks.session_start({}, { sessionManager: { getSessionId: () => id } });
  let calls = 0;
  onSessionClose({ on: (name, fn) => { hooks[name] = fn; } }, async () => { calls++; });
  start('old');
  start('new');
  cleanupSessionResources('old');
  assert.equal(calls, 0);
  cleanupSessionResources('new');
  cleanupSessionResources('new');
  assert.equal(calls, 1);
  start('last');
  await hooks.session_shutdown();
  cleanupSessionResources('last');
  assert.equal(calls, 2);
});
