import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { createCodemodeExtension, SessionManager } from '@earendil-works/pi-coding-agent';
import { call, entry, launch, open, wait, workspace } from './fixture.mjs';

const { default: checkpoints } = await entry('checkpoints');

function run(resume) {
  return ({ stage, messages, results }) => {
    if (stage === 'leaf') return 'finished';
    const last = messages.findLast(m => m.role === 'user' || m.role === 'toolResult');
    if (last.toolName === 'wait') return results.wait;
    if (last.toolName === 'agent_run') return wait(results.agent_run);
    return call('agent_run', launch('leaf', { resume }));
  };
}

function charge(input) {
  return { kind: 'extension', provider: 'reader', model: 'index',
    usage: { ...fauxAssistantMessage('').usage, input, totalTokens: input } };
}

for (const reportUsage of [true, false]) test(`failed child setup counts committed usage (reportUsage=${reportUsage})`, async t => {
  const root = await open(t, { cwd: workspace(), settings: { reportUsage }, respond: run(), childExtensions: [pi => {
    pi.on('session_start', () => { pi.appendUsage(charge(7)); throw Error('reader failed'); });
    pi.on('session_shutdown', () => { pi.appendUsage(charge(9)); });
  }] });
  const [failed] = JSON.parse(await root.prompt()).results;
  assert.match(failed.error, /reader failed/);
  assert.ok(root.requests.every(r => r.stage === 'root'));
  assert.equal(failed.ownUsage.totalTokens, 16);
  assert.deepEqual(failed.usage, failed.ownUsage);
  const charges = root.session.sessionManager.getEntries().filter(e => e.type === 'usage');
  assert.deepEqual(charges.map(e => [e.kind, e.provider, e.model, e.usage.totalTokens]),
    reportUsage ? [['subagent', 'reader', 'index', 16]] : []);
});

test('a required child factory cannot fail silently', async t => {
  const root = await open(t, {
    cwd: workspace(), respond: run(), childExtensions: [() => { throw Error('missing application reader'); }],
  });
  const [result] = JSON.parse(await root.prompt()).results;
  assert.equal(result.state, 'error');
  assert.match(result.error, /load extension .*missing application reader/);
  assert.ok(root.requests.every(r => r.stage === 'root'));
});

test('a failed Checkpoints binding on reopen stops before the child prompt and cleans up only the copy', async t => {
  const cwd = workspace(), dir = join(cwd, 'sessions'), settings = { rememberAgents: true };
  let original;
  // Seed the same encrypted placeholder that would be sent if its reader were missing.
  const first = await open(t, { cwd, settings, sessionManager: SessionManager.create(cwd, dir), respond: run(),
    childExtensions: [checkpoints, pi => {
      pi.on('agent_end', (_, { sessionManager: sm }) => {
        original = sm.getSessionFile();
        sm.appendCompaction('Earlier history is in a native checkpoint.', sm.getLeafId(), 50000, {
          native: 'test', window: { item: { type: 'compaction', encrypted_content: 'opaque' }, users: [] },
        });
      });
    }],
  });
  const [saved] = JSON.parse(await first.prompt()).results;
  assert.equal(saved.state, 'completed');
  const parent = first.session.sessionFile;
  await first.close();
  const before = readFileSync(original, 'utf8');
  let copy;
  const events = [];
  const next = await open(t, { cwd, settings, sessionManager: SessionManager.open(parent, dir), respond: run(saved.id),
    childExtensions: [pi => {
      checkpoints(pi);
      pi.on('session_start', (_, { sessionManager: sm }) => {
        copy = sm.getSessionFile();
        if (sm.getBranch().some(e => e.type === 'compaction' && e.details?.window?.item?.encrypted_content === 'opaque'))
          throw Error('Checkpoints binding failed');
      });
      pi.on('before_agent_start', () => { events.push('prompt'); });
      pi.on('session_shutdown', () => { events.push('shutdown'); });
    }, pi => {
      // Pi still invokes later listeners after reporting the binding error.
      pi.on('session_start', async () => {
        pi.sendUserMessage('schedule initial welcome');
        await new Promise(resolve => setImmediate(resolve));
      });
    }],
  });
  const [failed] = JSON.parse(await next.prompt()).results;
  assert.equal(failed.state, 'error');
  assert.match(failed.error, /bind extension .*session_start.*Checkpoints binding failed/);
  assert.deepEqual(events, ['shutdown']);
  assert.ok(next.requests.every(r => r.stage === 'root'));
  assert.ok(copy && copy !== original && !existsSync(copy));
  assert.equal(readFileSync(original, 'utf8'), before);
});

for (const isolated of [false, true]) test(`SDK delegates keep the host reader, not inactive Code Mode or excluded history (isolated=${isolated})`, async t => {
  const cwd = workspace(), reads = [];
  let loaded = false;
  const root = await open(t, {
    cwd, profiles: { leaf: { tools: ['read'], isolated, inheritContext: true } }, excludeTools: ['hist*'],
    extensions: [createCodemodeExtension({ models: false })],
    childExtensions: [createCodemodeExtension({ models: false }), () => { loaded = true; }],
    builtins: dir => [{ name: 'read', label: 'Read', description: 'Read host data',
      parameters: { type: 'object', properties: {} },
      async execute() {
        reads.push(dir);
        return { content: [{ type: 'text', text: 'host data' }], details: {} };
      } }],
    respond(request) {
      if (request.stage === 'root') return run()(request);
      assert.ok(!request.tools.includes('codemode'));
      if (isolated) assert.deepEqual(request.tools, ['read']);
      assert.doesNotMatch(JSON.stringify(request.messages), /private caller text/);
      return request.results.read ?? call('read', {});
    },
  });
  const [result] = JSON.parse(await root.prompt('private caller text')).results;
  assert.equal(result.result, 'host data');
  assert.deepEqual(reads, [cwd]);
  assert.equal(loaded, !isolated);
});

test('closing during a child binding waits for cleanup and prevents the first prompt', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), events = [];
  const root = await open(t, { cwd: workspace(), respond: run(), childExtensions: [pi => {
    pi.on('session_start', async () => { pi.appendUsage(charge(7)); started.resolve(); await release.promise; });
    pi.on('before_agent_start', () => { events.push('prompt'); });
    pi.on('session_shutdown', () => { events.push('shutdown'); });
  }] });
  const ctx = root.session.extensionRunner.createToolContext('launch', undefined);
  await root.session.getToolDefinition('agent_run').execute('launch', launch('leaf'), undefined, undefined, ctx);
  await started.promise;
  const closing = root.close().then(() => events.push('closed'));
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await closing;
  assert.deepEqual(events, ['shutdown', 'closed']);
  const saved = root.session.sessionManager.getEntries().findLast(e => e.customType === 'subagents:record');
  assert.equal(saved.data.ownUsage.totalTokens, 7);
  assert.deepEqual(root.requests, []);
});

for (const enabled of [true, false]) test(`child inherits the root's retry and compaction settings (enabled=${enabled})`, async t => {
  const retry = { enabled, maxRetries: 2, baseDelayMs: 1 }, compaction = { enabled, keepRecentTokens: 4096 };
  let settings, attempts = 0;
  const root = await open(t, {
    cwd: workspace(), piSettings: { retry, compaction },
    childExtensions: [pi => { pi.on('session_start', () => { settings = pi.getSettings(); }); }],
    respond(request) {
      if (request.stage === 'leaf' && ++attempts === 1)
        return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 service unavailable: overloaded' });
      return run()(request);
    },
  });
  const [result] = JSON.parse(await root.prompt()).results;
  assert.deepEqual(settings.retry, retry);
  assert.deepEqual(settings.compaction, compaction);
  assert.equal(attempts, enabled ? 2 : 1);
  if (enabled) assert.equal(result.result, 'finished');
  else assert.match(result.error, /503 service unavailable/);
});

for (const action of ['abort', 'shutdown']) test(`child session_start ${action} prevents dispatch`, async t => {
  const root = await open(t, {
    cwd: workspace(), respond: run(), childExtensions: [pi => { pi.on('session_start', (_, ctx) => ctx[action]()); }],
  });
  const [result] = JSON.parse(await root.prompt()).results;
  assert.equal(result.state, 'error');
  assert.match(result.error, /stopped the agent during startup/);
  assert.ok(root.requests.every(r => r.stage === 'root'));
});
