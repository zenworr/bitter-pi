import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent';
import { registerHistory } from '../../src/shared/history-tool.ts';
import { cancelTree, finish, Inbox, resumeInbox } from '../../src/shared/mail.ts';
import { Processes } from '../../src/shared/processes.ts';
import { wait } from '../../src/shared/wait.ts';

function fixture(t) {
  const hooks = {}, tools = {};
  const pi = {
    events: { on() {}, emit() {} }, registerCommand() {}, registerMessageRenderer() {}, getCommands: () => [],
    on(name, fn) { (hooks[name] ??= []).push(fn); },
    registerTool(tool) { tools[tool.name] = tool; },
  };
  const sm = { getSessionId: () => 'synthetic', getHeader: () => undefined, getLeafId: () => null, getSessionName: () => undefined };
  const ctx = { sessionManager: sm, isIdle: () => false, ui: { getEditorText: () => '' } };
  const emit = async (name, data) => {
    let result;
    for (const fn of hooks[name] ?? []) result = await fn(data, ctx);
    return result;
  };
  const hub = new Processes(pi, ctx);
  t.after(() => { if (!hub.disposed) return emit('session_shutdown'); });
  return { hub, tools, pi, sm, ctx, emit };
}

test('a late stop by a supervisor preserves the lead’s notice even for a failed worker', () => {
  for (const failed of [false, true]) {
    const parent = { id: 'lead', invocation: 1, box: new Inbox() };
    parent.box.park();
    const worker = { id: 'child', invocation: 1, parent, box: new Inbox() };
    if (failed) worker.box.park();
    const state = failed ? 'error' : 'completed';
    finish(worker, { state }, () => {});
    cancelTree(worker, 'supervisor');
    assert.equal(parent.box.first()?.message.completion.state, state);
    cancelTree(worker, 'caller');
    assert.equal(parent.box.size, 0);
  }
});

test('a non-delivery follows the sender through a warm recovery, not a fresh inbox', () => {
  const one = { id: 'sender', invocation: 1, box: new Inbox() }, two = { id: one.id, invocation: 2 };
  const peer = { id: 'peer', invocation: 1, box: new Inbox() };
  const sent = peer.box.post(one, { input: 'pending' });
  one.box.park();
  finish(one);
  resumeInbox(one, two);
  peer.box.reject(peer, 'stopped');
  assert.deepEqual(two.box.first()?.message.undelivered, { timestamp: sent, reason: 'stopped' });
  peer.box.post(two, { input: 'later' });
  finish(two);
  const fresh = new Inbox();
  two.box = fresh;
  peer.box.reject(peer, 'stopped');
  assert.equal(fresh.size, 0);
});

test('targeted and wildcard readers compete in arrival order; closing rejects every group', async () => {
  const box = new Inbox(), moves = new Set(), a = { id: 'a' }, b = { id: 'b' };
  const read = line => wait({ box }, line ? { messageFrom: line.id } : {}, () => ({ line }), moves);
  const pending = [read(a), read(), read(b), read(), read(a)];
  const first = box.first.bind(box);
  let probes = 0;
  box.first = id => { probes++; return first(id); };
  for (const [i, source] of [b, a, b, a, a].entries()) box.post(source, { input: String(i) });
  assert.deepEqual((await Promise.all(pending)).map(r => r.message.input), ['1', '0', '2', '3', '4']);
  assert.equal(probes, 5); // A wildcard need not probe unrelated readers.
  const more = [read(a), read(b)];
  probes = 0;
  box.post(b, { input: 'b' });
  box.post(a, { input: 'a' });
  await Promise.all(more);
  assert.equal(probes, 2); // With no wildcard, skip unrelated readers.
  const wildcard = read(), target = read(b);
  box.steering = () => true;
  box.post(b, { input: 'after steering' });
  await assert.rejects(wildcard, /steering/);
  assert.equal((await target).message.input, 'after steering');
  box.steering = undefined;
  const closed = [read(a), read(b), read()].map(p => assert.rejects(p, /disconnected/));
  box.close();
  await Promise.all(closed);
  assert.equal(box.readers.size, 0);
  assert.equal(moves.size, 0);
});

test('steering releases timed script readers without consuming mail or blocking retries', async () => {
  const box = new Inbox(), moves = new Set(), sender = { id: 'sender' };
  const read = (timeout_ms = 30000) => wait({ box }, { timeout_ms }, () => undefined, moves);
  const blocked = [read(), read()];
  box.steering = () => true;
  for (const interrupt of box.interruptible) interrupt();
  box.post(sender, { input: 'arrived after steering' });
  for (const pending of blocked) assert.deepEqual(await pending, { event: 'interrupted' });
  assert.equal(box.readers.size, 0);
  assert.equal(box.interruptible.size, 0);
  assert.equal(moves.size, 0);
  assert.equal((await read()).message.input, 'arrived after steering');
  assert.deepEqual(await read(0), { event: 'timeout' });
  let yielded = false;
  setImmediate(() => { yielded = true; });
  assert.deepEqual(await read(), { event: 'interrupted' });
  assert.ok(yielded, 'retrying a wait must let cancellation run');
  box.steering = undefined;
  assert.deepEqual(await read(1), { event: 'timeout' });
});

test('steering interrupts only the blocking direct selection, even with a shared call ID', async t => {
  const { hub, tools, ctx, sm, emit } = fixture(t);
  const box = hub.root.box, line = { id: 'target' };
  hub.jobs = { target: () => ({ controlled: true, line, view: () => ({ id: line.id }) }) };
  ctx.hasPendingMessages = () => true;
  await emit('agent_start');
  const direct = { completionOf: line.id }, nested = { completionOf: line.id };
  const run = input => tools.wait.execute('/1', input);
  sm.getLeafEntry = () => ({ type: 'message', id: 'batch', message: { role: 'assistant', content: [
    { type: 'toolCall', id: '/1', name: 'wait' }, { type: 'toolCall', id: '', name: 'codemode' }, { type: 'toolCall', id: 'next', name: 'wait' },
  ] } });
  await emit('tool_execution_start', { toolCallId: '/1' });
  const interrupted = assert.rejects(run(direct), /steering/);
  await emit('tool_execution_start', { toolCallId: '' });
  await emit('tool_execution_start', { toolCallId: '/1', parentToolCallId: '' });
  const script = run(nested);
  await emit('input', { streamingBehavior: 'steer', source: 'interactive' });
  await interrupted;
  assert.equal(box.interruptible.size, 0);
  assert.equal(line.listeners.size, 1);
  // Already queued: no interruption if the call would return immediately.
  const poll = { ...direct, timeout_ms: 0 };
  const again = args => tools.wait.execute('next', args);
  await emit('tool_execution_start', { toolCallId: 'next' });
  assert.equal((await again(poll)).structuredContent.event, 'timeout');
  await assert.rejects(again(direct), /steering/);
  line.done = true;
  for (const update of line.listeners) update(line);
  for (const ready of [await script, await again(direct)]) assert.equal(ready.structuredContent.event, 'ready');
  assert.equal(line.listeners.size, 0);
  assert.equal(hub.moves.size, 0);
});

test('idle notices wait for questions and unrelated custom dialogs, not passive progress views', async t => {
  const { hub, ctx, pi, emit } = fixture(t);
  ctx.isIdle = () => true;
  ctx.hasPendingMessages = () => false;
  const sent = [];
  pi.sendMessage = message => sent.push(message);
  await emit('ui_prompt_start', { kind: 'confirm' });
  hub.root.box.post({ id: 'peer' }, { input: 'ready' });
  await tick();
  assert.equal(sent.length, 0);
  await emit('ui_prompt_end', { kind: 'confirm' });
  await emit('ui_prompt_start', { kind: 'custom' });
  await tick();
  assert.equal(sent.length, 0);
  await emit('ui_prompt_end', { kind: 'custom' });
  hub.delivery.monitor(true);
  await emit('ui_prompt_start', { kind: 'custom' });
  hub.delivery.monitor(false); // The Jobs stop prompt is inline.
  await tick();
  assert.equal(sent.length, 0);
  hub.delivery.monitor(true);
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(sent[0].content).input, 'ready');
});

test('visible root inbox transitions follow consumption and navigation, not letter counts', async t => {
  const { hub, sm, emit, tools } = fixture(t);
  const box = hub.root.box, events = [];
  let arrivals = 0;
  box.changed = () => arrivals++;
  box.occupied = () => events.push(!!box.first());
  const sender = { id: 'peer', anchor: 'branch' };
  box.post(sender, { input: 'first' });
  box.post(sender, { input: 'second' });
  await tools.wait.execute('read', {});
  assert.deepEqual(events, [true]);
  sm.getLeafEntry = () => ({ id: 'other' });
  await emit('session_tree');
  box.post(sender, { input: 'hidden' });
  assert.deepEqual(events, [true, false]);
  sm.getLeafEntry = () => ({ id: 'branch' });
  await emit('session_tree');
  await tools.wait.execute('read', {});
  await tools.wait.execute('read', {});
  assert.deepEqual(events, [true, false, true, false]);
  assert.equal(arrivals, 3);
  const waiting = tools.wait.execute('read', {});
  box.post(sender, { input: 'immediate' });
  await waiting;
  box.post(sender, { input: 'shutdown' });
  await emit('session_shutdown');
  assert.deepEqual(events, [true, false, true, false, true]);
});

test('targeted reads and confirmed deliveries do not revisit a hidden prefix for each letter', async t => {
  const { hub, sm, emit, tools } = fixture(t);
  const box = hub.root.box;
  let changes = 0;
  box.occupied = () => changes++;
  await emit('agent_start'); // No idle delivery competes with the readers.
  let probes = 0, hidden = false;
  const old = { id: 'old', anchor: 'old', get away() { probes++; return hidden; }, set away(v) { hidden = v; } };
  const peer = { id: 'peer' };
  for (let i = 0; i < 64; i++) box.post(old, { input: String(i) });
  sm.getLeafEntry = () => ({ id: 'other' });
  await emit('session_tree');
  probes = 0;
  for (let i = 0; i < 32; i++) box.post(peer, { input: String(i) });
  assert.equal(probes, 0);
  for (let i = 0; i < 16; i++) {
    const result = await tools.wait.execute('read', { messageFrom: peer.id });
    assert.equal(result.structuredContent.message.input, String(i));
  }
  const targeted = probes;
  const { message } = await emit('before_agent_start');
  sm.getLeafId = () => null;
  sm.getLeafEntry = () => ({ ...message, type: 'custom_message', id: 'saved' });
  await emit('message_end', { message: { ...message, role: 'custom' } });
  probes = 0;
  await emit('message_start');
  assert.deepEqual({ targeted, confirmed: probes }, { targeted: 0, confirmed: 0 });
  assert.equal(box.queued.size, 64);
  const waiting = tools.wait.execute('read', {});
  sm.getLeafEntry = () => ({ id: 'old' });
  await emit('session_tree');
  assert.equal((await waiting).structuredContent.message.input, '0');
  assert.equal(changes, 5);
});

for (const route of ['submit', 'collect', 'shutdown']) test(`draft input listener released on ${route}`, async t => {
  const { hub, tools, ctx, sm, emit } = fixture(t);
  let listeners = 0;
  ctx.isIdle = () => true;
  ctx.hasPendingMessages = () => false;
  ctx.ui = {
    getEditorText: () => 'draft',
    onTerminalInput() {
      listeners++;
      return () => {
        listeners--;
        if (route === 'shutdown') throw Error('terminal already closed');
      };
    },
  };
  hub.root.box.post({ id: 'peer' }, { input: 'waiting' });
  await tick();
  assert.equal(listeners, 1);
  if (route === 'submit') {
    const { message } = await emit('before_agent_start');
    assert.equal(listeners, 0);
    sm.getLeafId = () => null;
    sm.getLeafEntry = () => ({ ...message, type: 'custom_message', id: 'saved' });
    await emit('message_end', { message: { ...message, role: 'custom' } });
    await emit('message_start');
    assert(!hub.root.box.first());
  } else if (route === 'collect') {
    await tools.wait.execute('read', {});
  } else {
    const { path } = (await tools.processes.execute('list', {})).structuredContent;
    const waiting = assert.rejects(tools.wait.execute('read', { messageFrom: hub.root.id, timeout_ms: 1000 }), /disconnected/);
    await emit('session_shutdown');
    await waiting;
    assert(!existsSync(path));
  }
  assert.equal(listeners, 0);
});

test('process listings reflect rename and name clearing without changing identity', async t => {
  const { sm, tools } = fixture(t);
  for (const name of ['new name', undefined]) {
    sm.getSessionName = () => name;
    const { path, self } = (await tools.processes.execute('list', {})).structuredContent;
    const row = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(row.name, name);
    assert.equal(row.id, self);
  }
});

test('both wait outcome schemas expose termination and log failures', t => {
  const { results, message } = fixture(t).tools.wait.outputSchema.properties;
  for (const row of [results.items, message.properties.completion]) {
    assert.equal(row.properties.outputFileError.type, 'string');
    assert.equal(row.properties.stopReason.type, 'string');
    assert.deepEqual(row.properties.signal.anyOf.map(s => s.type), ['string', 'null']);
    assert(!row.required.includes('outputFileError') && !row.required.includes('signal'));
  }
});

test('large wait batches preserve JSON normalization, duplicates, isolation and exact byte limits', async t => {
  const { hub, tools } = fixture(t);
  const a = { id: 'a', state: 'finished', kind: 'bash', output: '🌱\n"', exitCode: 0, error: undefined };
  const b = { id: 'b', state: 'completed', kind: 'agent', invocation: 2, usage: { cost: { total: NaN, optional: undefined } }, exitCode: null };
  hub.jobs = { target: id => ({ controlled: true, view: () => id === 'a' ? a : b }) };
  const call = async ids => {
    const result = await tools.wait.execute('test', { completionOf: ids });
    const expected = { event: 'ready', results: ids.map(id => id === 'a' ? a : b) };
    assert.deepEqual(result.structuredContent, JSON.parse(JSON.stringify(expected)));
    return { full: result.structuredContent, text: JSON.parse(result.content[0].text) };
  };
  a.output += 'x'.repeat(DEFAULT_MAX_BYTES - 64 - [a,b].reduce((n,r) => n + Buffer.byteLength(JSON.stringify(r)) + 1, 0));
  const exact = await call(['a','b']);
  assert.deepEqual(exact.text, exact.full);
  a.output += 'x';
  const over = await call(['a','b']);
  assert.equal(over.text.truncated, true);
  assert.equal(over.text.results[0].output, undefined);
  Object.assign(b, { state: 'stopped', stopReason: 'user', settling: true, completedAt: 123 });
  const repeated = await call(['b','a','b']);
  assert.equal(repeated.text.results[0].stopReason, 'user');
  assert.equal(repeated.text.results[0].settling, true);
  assert.equal(repeated.text.results[0].completedAt, 123);
  repeated.full.results[0].usage.cost.total = 1;
  assert.equal(repeated.full.results[2].usage.cost.total, null);
  assert(Number.isNaN(b.usage.cost.total));
  b.reason = 'x'.repeat(DEFAULT_MAX_BYTES);
  assert.equal((await call(['b','b'])).text.count, 2);
});

test('branch membership covers retired senders and manager anchors without indexing unrelated IDs', async t => {
  const { hub, sm, emit } = fixture(t);
  const sender = { id: 'retired', anchor: 'old' };
  hub.root.box.post(sender, { input: 'saved' });
  let entries = [{ id: 'other' }, { id: 'agent' }, { id: 'job' }], path;
  let scans = 0;
  sm.getBranch = () => { scans++; return entries; };
  hub.agents = { *anchors() { yield 'agent'; }, restore(_, branch, ids) { assert.equal(branch, entries); path = ids; } };
  hub.jobs = { *anchors() { yield 'job'; }, navigate(ids) { assert.equal(ids, path); } };
  await emit('session_tree');
  assert.deepEqual(path, new Set(['agent','job']));
  assert.equal(hub.root.box.first(), undefined);
  entries = [...entries, { id: 'old' }];
  await emit('session_tree');
  assert.equal(hub.root.box.first().source, sender);
  assert.equal(scans, 2); // One ordered replay per switch; anchors reuse it.
  hub.agents = undefined;
  sm.getBranch = () => assert.fail('jobs alone must not materialize a branch');
  sm.getLeafEntry = () => ({ id: 'job', parentId: 'old' });
  sm.getEntry = id => { assert.equal(id, 'old'); return { id, parentId: 'unneeded' }; };
  hub.jobs.navigate = ids => assert.deepEqual(ids, new Set(['job','old']));
  await emit('session_tree');
});

test('concurrent completions check a divergent leaf once, without masking a veto or later navigation', async t => {
  const { hub, sm, ctx, emit } = fixture(t);
  let leaf = 'new', reads = 0;
  sm.getLeafId = () => leaf;
  sm.getEntry = id => { reads++; return { parentId: id === 'child' ? 'old' : null }; };
  const before = oldLeafId => emit('session_before_tree', { preparation: { oldLeafId } });
  await before('old');
  for (let i = 0; i < 1000; i++) assert(hub.moved());
  assert.equal(reads, 1);
  leaf = 'child';
  assert(!hub.moved());
  ctx.isIdle = () => true;
  assert(!hub.moved());
  assert.equal(reads, 2);
  leaf = 'new';
  assert(!hub.moved());
  await before('new');
  assert(!hub.moved());
  await before('old');
  assert(hub.moved());
  await emit('session_tree');
  assert(!hub.moved());
});

test('opaque IDs with slashes are not parents: use Pi nested-call events for history and process anchors', async t => {
  const { hub, sm, pi, ctx, tools, emit } = fixture(t);
  registerHistory(pi, ctx, { current: async () => ({ path: 'shared', count: 3 }) });
  sm.getLeafEntry = () => ({ type: 'message', id: 'request', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'a/b' }] } });
  sm.getLeafId = () => 'later';
  await emit('tool_execution_start', { toolCallId: 'a/b' });
  const nested = { input: {}, toolName: 'history', toolCallId: 'a/b/1', parentToolCallId: 'a/b' };
  await emit('tool_execution_start', nested);
  await emit('tool_call', nested);
  assert.equal(hub.position('a/b/1'), 'request');
  assert.equal(hub.position('a/1'), 'later');
  const result = await tools.history.execute('a/b/1', nested.input);
  assert.deepEqual(result.content, []);
  assert.deepEqual(result.structuredContent, { path: 'shared', count: 3 });
  await emit('tool_execution_end', nested);
  assert.equal(hub.position('a/b/1'), 'later');
  await emit('turn_start');
  const previous = sm.getLeafEntry();
  sm.getLeafEntry = () => ({ ...previous, id: 'next-turn' });
  await emit('tool_execution_start', { toolCallId: 'a/b' });
  await emit('tool_execution_start', nested);
  await emit('tool_call', nested);
  assert.equal(hub.position('a/b'), 'next-turn');
  assert.equal(hub.position('a/b/1'), 'next-turn');
  await emit('tool_execution_start', { toolCallId: 'a/b/1/1', parentToolCallId: 'a/b/1' });
  assert.equal(hub.position('a/b/1/1'), 'next-turn');
  await emit('tool_execution_end', nested);
  for (const id of ['a/1', 'a/b/1']) {
    const direct = await tools.history.execute(id, {});
    assert.deepEqual(JSON.parse(direct.content[0].text), result.structuredContent);
  }
});

test('an empty parent ID still marks a temporary nested process anchor', async t => {
  const { hub, sm, emit } = fixture(t);
  sm.getLeafEntry = () => ({ type: 'message', id: 'request', message: { role: 'assistant', content: [{ type: 'toolCall', id: '' }] } });
  sm.getLeafId = () => 'later';
  await emit('tool_execution_start', { toolCallId: '' });
  const nested = { toolCallId: '/1', parentToolCallId: '' };
  await emit('tool_execution_start', nested);
  assert.equal(hub.position('/1'), 'request');
  await emit('tool_execution_end', nested);
  assert.equal(hub.position('/1'), 'later');
});

test('a pending reader leaves mail from another branch queued until navigation', async () => {
  const box = new Inbox(), moves = new Set(), source = { id: 'hidden', away: true };
  const pending = wait({ box }, {}, () => undefined, moves);
  const first = box.first;
  box.first = () => assert.fail('inactive mail must not be offered to readers');
  try { box.post(source, { input: 'parked' }); }
  finally {
    box.first = first;
    source.away = false;
    for (const moved of moves) moved();
  }
  assert.equal((await pending).message.input, 'parked');
  assert.equal(box.queued.size, 0);
});

test('bulk admission yields between groups without waiting for launched tasks', async () => {
  const { launchTurns } = await import('../../src/shared/children.ts');
  const admit = launchTurns();
  const seen = [];
  const requests = Array.from({ length: 5 }, (_, i) => admit(2).then(() => seen.push(i)));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await Promise.resolve();
  await tick();
  assert.deepEqual(seen, [0, 1]);
  await tick();
  assert.deepEqual(seen, [0, 1, 2, 3]);
  await Promise.all(requests);
  const fresh = admit(2).then(() => seen.push(5));
  await Promise.resolve();
  assert.deepEqual(seen, [0, 1, 2, 3, 4]); // no stale admission from the previous group
  await fresh;
});

test('draining completions still honor cancellation, deadlines, navigation and child disconnection', async t => {
  const { hub, emit } = fixture(t);
  const line = { id: 'target', invocation: 1 };
  const job = { id: 'job' };
  const lookup = id => ({ controlled: true, line: id === job.id ? job : line, view: () => ({ state: id === job.id ? 'finished' : 'running' }) });
  const collect = (caller, args, signal) => wait(caller, { completionOf: line.id, ...args }, lookup, hub.moves, signal);
  const child = { parent: hub.root, box: new Inbox(), depth: 0 };
  const controller = new AbortController();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const disconnected = assert.rejects(collect(child), /Caller disconnected/);
  const aborted = assert.rejects(collect(hub.root, {}, controller.signal), { name: 'AbortError' });
  const timeout = collect(hub.root, { completionOf: [job.id, line.id], timeout_ms: 10 });
  job.done = true;
  for (const update of job.listeners) update(job);
  const moved = assert.rejects(collect(hub.root), /left the selected branch/);
  child.box.close();
  await emit('session_shutdown');
  await disconnected;
  controller.abort();
  await aborted;
  t.mock.timers.tick(10);
  assert.deepEqual(await timeout, { event: 'timeout', results: [{ state: 'finished' }, { state: 'running' }] });
  line.away = true;
  for (const check of hub.moves) check();
  await moved;
  assert.equal(hub.moves.size, 0);
  assert.equal(line.listeners.size, 0);
});

test('independent cleanup failures reach Pi together, after every owner finishes', async t => {
  const { hub, emit } = fixture(t);
  const errors = [Error('agents failed'), Error('jobs failed')];
  hub.agents = { async close() { throw errors[0]; } };
  hub.jobs = { async close() { await tick(); throw errors[1]; } };
  await assert.rejects(emit('session_shutdown'), error => {
    assert.deepEqual(error.errors, errors);
    // Pi emits only the exception message to the host's onError listener.
    assert.match(error.message, /agents failed/);
    assert.match(error.message, /jobs failed/);
    return true;
  });
  assert.ok(hub.disposed);
});

for (const hasUI of [false, true]) test(`failed delivery keeps the message and diagnostic (UI: ${hasUI})`, async t => {
  const { hub, ctx, pi, tools, emit } = fixture(t);
  const diagnostics = t.mock.method(console, 'error', () => {});
  pi.sendMessage = () => { throw Error('send failed'); };
  ctx.hasPendingMessages = () => false;
  ctx.hasUI = hasUI;
  ctx.ui.notify = () => { throw Error('notify failed'); };
  await emit('agent_start');
  hub.root.box.post({ id: 'peer' }, { input: 'waiting' });
  await emit('agent_end');
  const messages = diagnostics.mock.calls.flatMap(call => call.arguments).map(String).join(' ');
  assert.match(messages, /send failed/);
  assert.equal(messages.includes('notify failed'), hasUI);
  assert.equal((await tools.wait.execute('read', {})).structuredContent.message.input, 'waiting');
});

test('a finished script cannot act or resolve names through a stale process tool', async t => {
  const { hub } = fixture(t);
  let caller = { id: 'script', parent: hub.root, box: new Inbox() };
  const tools = hub.tools(() => caller, hub.files);
  caller = undefined;
  hub.lookup = () => assert.fail('must not inspect a live target without a caller');
  for (const tool of tools) await assert.rejects(tool.execute('late', {}), /no longer active/);
  const state = {};
  tools.find(tool => tool.name === 'wait').renderCall({ completionOf: 'other' }, { fg: (_, text) => text },
    { isPartial: true, executionStarted: true, state });
  assert.equal(state.waiting, 'Waiting for other to finish');
});
