import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { test } from 'node:test';
import { monitorClient, setMonitorName } from '../../src/shared/monitor-client.ts';

const context = name => ({ cwd: '/private/work/  Project  ', sessionManager: {
  getSessionId: () => 'raw-session-id', getSessionName: () => name,
} });

test('only explicit agent names, never session titles or paths', () => {
  for (const title of [undefined, 'Fix the private thing', 'https://private', 'raw-session-id', 'a'.repeat(33)]) {
    assert.equal(monitorClient(context(title), {}).name, 'Pi');
  }
  const ctx = context('  user-1  ');
  assert.equal(monitorClient(ctx, {}).name, 'Pi');
  for (const unsafe of ['/private/path', 'C:\x5cprivate', 'a\nb', 'a\u202eb', 'a\u2028b', 'a\ud800b', 'raw-session-id']) {
    setMonitorName(ctx.sessionManager, unsafe);
    assert.equal(monitorClient(ctx, {}).name, 'Pi');
  }
  setMonitorName(ctx.sessionManager, '  Code Review  ');
  const { name, project } = monitorClient(ctx, {});
  assert.equal(name, 'Code Review');
  assert.equal(project, 'Project');
  ctx.cwd = homedir();
  assert.equal(monitorClient(ctx, {}).project, '');
  const long = '𐐀'.repeat(65);
  setMonitorName(ctx.sessionManager, long);
  ctx.cwd = '/private/' + long;
  const client = monitorClient(ctx, {});
  assert.equal(client.name, '𐐀'.repeat(64));
  assert.equal(client.project, client.name);
});
