import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { attach, cancelTree, finish, Inbox } from '../../src/shared/mail.ts';
import { wait } from '../../src/shared/wait.ts';
import { setup } from './harness.mjs';

function fixture() {
  const nodes = new Map(), moves = new Set(), stopped = [];
  function create(id, parent, invocation) {
    const line = { id, parent, invocation, box: new Inbox() };
    if (parent) attach(line, () => stopped.push(id));
    nodes.set(id,line);
    return line;
  }
  const root = create('root');
  const lookup = id => nodes.has(id) && { line: nodes.get(id), controlled:true, view:()=>({id}) };
  return {root, create, moves, stopped, read: (args, signal, who=root) => wait(who, args, lookup, moves, signal)};
}

test('a program gets a job notice first; an unclaimed notice follows original invocations, not a resumed ID', async () => {
  const {root, create, read}=fixture();
  const a=create('a',root,1), p=create('js',a), job=create('j',p);
  finish(job,{exitCode:0},()=>{});
  assert.equal(job.notice.recipient, p.box);
  finish(p);
  assert.equal(job.notice.recipient, a.box);
  finish(a);
  const resumed=create('a',root,2);
  assert.equal((await read({timeout_ms:0},undefined,resumed)).event,'timeout');
  assert.equal((await read({messageFrom:'j'})).message.completion.exitCode,0);
  assert.equal((await read({messageFrom:'j'})).event,'closed');
  assert.equal(a.children.size,0);
});
test('stopping an active tree withdraws descendant notices and traverses a finished intermediate only', () => {
  const {root, create, stopped}=fixture();
  const a=create('a',root,1), middle=create('middle',a), child=create('child',middle);
  create('live',middle); create('other',root);
  finish(middle); finish(child,{reason:'exit'},()=>{});
  cancelTree(middle);
  assert.ok(a.box.first());
  cancelTree(a);
  assert.equal(a.box.first(),undefined);
  assert.deepEqual(stopped,['a','live']);
});
test('closed is final for a bound invocation even when the ID resumes immediately', async () => {
  const {root, create, read}=fixture();
  const a=create('a',root,1);
  const pending=read({messageFrom:'a'});
  finish(a); const b=create('a',root,2); root.box.post(b,{input:'new'});
  assert.equal((await pending).event,'closed');
  assert.equal((await read({messageFrom:'a'})).message.invocation,2);
});
test('selective receives leave unmatched messages in order, even during strict waits',async()=>{
  const {root,create,read}=fixture();
  const a=create('a',root,1),b=create('b',root,1);
  const strict=read({completionOf:'a'});
  for(let i=0;i<2000;i++)root.box.post(a,{input:String(i)});
  root.box.post(b,{input:'only'});
  assert.equal((await read({messageFrom:'b'})).message.input,'only');
  finish(a);
  assert.equal((await strict).event,'ready');
  for(let i=0;i<2000;i++)assert.equal((await read({})).message.input,String(i));
});
test('concurrent collection never steals an already claimed message or strands another reader', async () => {
  const {create,root,read}=fixture();
  const a=create('a',root,1);
  const waits=[read({messageFrom:'a'}),read({completionOf:'a'}),read({messageFrom:'a'})];
  const sent=[];finish(a,{state:'completed'},v=>sent.push(v));
  assert.deepEqual((await Promise.all(waits)).map(x=>x.event),['ready','ready','closed']);
  assert.deepEqual(sent,[true]);
  assert.equal(root.box.first(),undefined);
});
test('thousands of expired or aborted waits leave no listeners', async () => {
  const {root,create,read,moves}=fixture();
  const a=create('a',root,1);
  for(let i=0;i<2000;i++) {
    const c=new AbortController();
    const p=read(i%2 ? {completionOf:'a',timeout_ms:1}:{messageFrom:'a'},c.signal);
    if(i%2===0){c.abort();await assert.rejects(p,/abort/i);}
    else assert.equal((await p).event,'timeout');
    assert.equal(getEventListeners(c.signal,'abort').length,0);
  }
  assert.equal(moves.size,0); assert.equal(root.box.readers.size,0); assert.equal(a.listeners.size,0);
});

test('cancellation closes the sender immediately, without claiming that slow cleanup has finished', async () => {
  const {create,root,read}=fixture();
  const agent=create('a',root,1);
  const mail=read({messageFrom:'a'}),done=read({completionOf:'a'});
  cancelTree(agent);
  assert.equal((await mail).event,'closed');
  assert.equal((await read({completionOf:'a',timeout_ms:0})).event,'timeout');
  finish(agent);
  assert.equal((await done).event,'ready');
});

test('a selective receive waits for the user-stopped run, not its descendants', async () => {
  const { root, create, read } = fixture();
  const selected = create('selected', root, 1), child = create('child', selected), peer = create('peer', root);
  const received = read({ messageFrom: selected.id });
  const unrelated = read({ messageFrom: selected.id }, undefined, peer);
  cancelTree(selected, 'user');
  assert.equal((await unrelated).event, 'closed');
  finish(selected, { stopReason: 'user' }, () => {});
  finish(child, { reason: 'cancelled' }, () => {});
  assert.equal((await received).message.completion.stopReason, 'user');
  assert.equal(root.box.first(), undefined);
});

test('collecting a menu-stopped job withdraws its only notice; opt-out stays quiet', async t => {
  const p = await setup(t);
  for (const notify of [true, false]) {
    const id = await p.start('cat', { stdin: true, notify });
    const collected = notify ? p.end(id) : p.call('wait', { messageFrom: id, timeout_ms: 5000 });
    cancelTree(p.hub.lookup(id, p.hub.root).line, 'user');
    if (!notify) assert.equal((await collected).event, 'closed');
    const result = notify ? await collected : await p.end(id);
    assert.equal(result.stopReason, 'user');
    assert.equal(result.reason, 'cancelled');
    assert.equal(result.notice, 'off');
    assert.equal((await p.call('wait', { timeout_ms: 0 })).event, 'timeout');
  }
});

test('a grandchild notice skips intermediate programs on its way to a surviving agent', async () => {
  const {root, create, read}=fixture();
  const agent=create('a',root,1), outer=create('outer',agent), inner=create('inner',outer);
  const early=create('early',inner), late=create('late',inner);
  finish(early,{exitCode:0},()=>{});
  assert.equal(early.notice.recipient,inner.box);
  finish(inner);
  finish(late,{exitCode:0},()=>{});
  assert.equal(outer.box.first(),undefined);
  assert.equal((await read({},undefined,agent)).message.from,'early');
  assert.equal((await read({},undefined,agent)).message.from,'late');
});

test('peer discovery lists live jobs without iterating unrelated finished records', async t => {
  const p = await setup(t);
  const { hub } = p;
  const peer = { id: 'peer', parent: hub.root };
  const finished = await p.start('true');
  await p.end(finished);
  const live = await p.start('cat', { stdin: true });
  const values = t.mock.method(Map.prototype, 'values');
  const rows = [...hub.jobs.rows(peer)];
  values.mock.restore();
  assert.deepEqual(rows.map(r => r.id), [live]);
  assert.equal(values.mock.calls.some(call => call.this.has(finished)), false);
});

test('a resumed agent discovers and collects earlier jobs without claiming the root notice', async t => {
  const p = await setup(t);
  const { hub } = p;
  const agent = { id: 'a', invocation: 1, parent: hub.root, box: new Inbox(), anchor: 'launch' };
  const resumed = { ...agent, invocation: 2, box: new Inbox() };
  const peer = { ...agent, id: 'peer', box: new Inbox() };
  let run;
  hub.jobs.install({ registerTool(tool) { run = tool; }, on() {} }, () => agent);
  const ctx = { ...p.ctx, sessionManager: { getSessionId: () => 'child', getSessionFile: () => undefined } };
  const { id } = (await run.execute('launch', { command: 'cat; printf "$PI_SESSION_ID"', stdin: true, notify: true },
    undefined, undefined, ctx)).structuredContent;
  finish(agent);
  const row = who => [...hub.rows(who)].find(r => r.id === id);
  assert.equal(row(peer).cwd, undefined);
  assert.equal(row(resumed).cwd, p.cwd);
  const collect = who => wait(who, { completionOf: id }, key => hub.lookup(key, who), hub.moves);
  await assert.rejects(collect(peer), /uncontrolled/);
  // Snapshot writes can pause the iterator while the job finishes.
  const listing = hub.jobs.rows(resumed);
  assert.equal(listing.next().value.id, id);
  await p.send(id, null);
  const { results } = await collect(resumed);
  assert.equal(listing.next().done, true);
  assert.equal(row(peer), undefined);
  assert.equal(row(resumed).parentInvocation, 1);
  assert.equal(results[0].output, 'child');
  assert.equal((await p.call('wait', { messageFrom: id })).message.completion.id, id);
  await hub.jobs.navigate(new Set());
  assert.equal(row(resumed), undefined);
  assert.equal(hub.lookup(id, resumed), undefined);
});
