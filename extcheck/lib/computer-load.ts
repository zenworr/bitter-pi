import { latest } from './turn.ts';
// Computer under load: captures, a large accessibility tree, events and input at once. Then a stalled
// input batch, a lost connection and a cancelled run. No desktop: the scripted peer records what arrives.
import { existsSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Limit, Request, Scenario, Tools } from 'pi-extcheck';
import { leftovers, type Peer, startPeer } from './peer.ts';

const path = process.env.BITTER_COMPUTER_SOCKET = '/tmp/computer-load.sock';
export interface Load { agents: number; events: number; nodes: number; imageBytes: number; batches: number }
type Options = Pick<Scenario, 'grows' | 'sizes' | 'slow' | 'timeout'> & { limits: Record<string, Limit>; load(size: number): Load };
const EVENTS = 64;
const focus = ['object:state-changed:focused'];

export function computerLoad({ load, ...options }: Options): Scenario {
  let peer: Peer, checkedAgents = 0, separate: boolean | undefined;
  const files: string[] = [];
  const value = (messages: any[]) => JSON.parse(latest(messages).content.at(-1).text);
  const computer = (request: object) => `tools.computer(${JSON.stringify(request)})`;
  const batch = (text: string) => [{ type: 'move', x: 412.5, y: 230 }, { type: 'button', button: 272 }, { type: 'text', text }];

  // Subagents call Computer directly: capture, act on the view, then read the tree.
  async function agent({ turn, messages }: Request, t: Tools) {
    const n = Number(contentText(messages.find(m => m.role === 'user').content).split('window-').at(-1)), app = ':1.' + (100 + n);
    if (turn === 1) return t.call('computer', { method: 'capture', params: { source: 100 + n } });
    if (turn === 2) {
      const [image, text] = latest(messages).content, { view } = JSON.parse(text.text);
      t.check(image.type === 'image' && image.mimeType === 'image/png' &&
        image.data === Buffer.alloc(64 * 1024, 100 + n).toString('base64') && view.source === 100 + n, 'agent capture as an image with its view');
      return t.call('computer', { method: 'input', params: { view, events: batch('agent-' + n) } });
    }
    if (turn === 3) {
      t.check(value(messages).submitted === 3, 'agent input');
      return t.call('computer', { method: 'atspi.subscribe', params: { app, events: focus } });
    }
    if (turn === 4) {
      files.push(value(messages).path);
      return t.call('computer', { method: 'atspi.tree', params: { ref: [app, '/'] }, file: true, timeoutMs: 0 });
    }
    const saved = value(messages).path, log = files.find(file => file.startsWith(saved.slice(0, saved.lastIndexOf('/'))))!;
    files.push(saved);
    t.check(await peer.ask('window', { file: saved, app }) === true, 'agent tree as JSONL');
    t.check(await peer.ask('events', { file: log, app }) === true, 'agent events');
    checkedAgents++;
    await t.until('agents');
    return t.reply('checked-' + n);
  }

  async function lead({ turn, messages }: Request, t: Tools) {
    const { agents, nodes, imageBytes, batches } = load(t.size), script = (code: string, more = {}) => t.call('codemode', { code }, more);
    if (turn === 1) return script(`
      const job = await tools.job_run({code: ${JSON.stringify(`return 'job:' + (await ${computer({ method: 'atspi.tree', timeoutMs: 0 })}).length;`)}});
      const team = await Promise.all(Array.from({length:${agents}}, (_, i) => tools.agent_run({
        prompt: 'window-' + i, description: 'Window ' + i, subagent_type: 'operator', notify: false})));
      store('team', team); store('job', job);
      const log = await ${computer({ method: 'atspi.subscribe', params: { app: ':1.7', events: focus } })};
      const {view} = await ${computer({ method: 'capture' })};
      const from = Date.now();
      const [tree, saved, shot, file, ...sent] = await Promise.all([
        ${computer({ method: 'atspi.tree', timeoutMs: 0 })},
        ${computer({ method: 'atspi.tree', file: true, timeoutMs: 0 })},
        ${computer({ method: 'capture', timeoutMs: 0 })},
        ${computer({ method: 'capture', file: true, timeoutMs: 0 })},
        ...Array.from({length:${batches}}, (_, i) => tools.computer({method:'input', timeoutMs:0, params:{view, events:[
          ...Array.from({length:${EVENTS - 1}}, (_, n) => ({type:'move', x:n, y:i % 720})), {type:'text', text:'lead-' + i}]}})),
      ]);
      const ms = Date.now() - from, buttons = tree.filter(n => n.role === 'push button');
      return {ms, log: log.path, tree: saved.path, image: file.path, view: file.view.pixels, nodes: tree.length, last: buttons.at(-1).name,
        chars: shot.data.length, submitted: sent.reduce((n, r) => n + r.submitted, 0)};`);
    if (turn === 2) {
      const got = value(messages);
      files.push(got.log, got.tree, got.image);
      t.check(got.nodes === nodes && got.last === `Zeile ${nodes - 8} — Zürich`, 'whole accessibility tree');
      t.check(got.chars === Math.ceil(imageBytes / 3) * 4 && got.view[0] === 1280, 'inline capture and view');
      t.check(got.submitted === batches * EVENTS, 'all input submitted');
      t.check(await peer.ask('image', { file: got.image }) === true, 'decoded capture, byte for byte');
      t.check(await peer.ask('tree', { file: got.tree }) === true, 'tree as JSONL');
      t.check(await peer.ask('events', { file: got.log, app: ':1.7' }) === true, 'every event once and in order');
      t.value('busy desktop ms', got.ms);
      await t.arrived('agents', agents);
      separate = (await peer.ask('stats')).open >= 2 * agents + 2;
      t.signal('agents');
      if (!separate) return t.reply('Missing input connection.');
      // Start the short timeout last. Dispatching a thousand siblings can itself take longer
      // than 100 ms; calls made after a timeout would use a fresh connection instead.
      return script(`
        const team = load('team'), done = (await tools.wait({completionOf:[...team, load('job')].map(t => t.id)})).results;
        const read = ${computer({ method: 'atspi.tree', params: { depth: 0 }, timeoutMs: 10000 })};
        const message = e => e.message, send = (text, timeoutMs) => tools.computer({method:'input', timeoutMs, params:{events:[{type:'text', text}]}}).then(() => 'answered', message);
        const from = Date.now(), siblings = Array.from({length:${batches}}, (_, i) => send('sibling-' + i, 10000));
        const stalled = await Promise.all([send('stall', 100), ...siblings]);
        const survived = await read.then(nodes => nodes.length, message), again = await send('after-stall', 5000), recovery = Date.now() - from;
        const lost = await Promise.all([${computer({ method: 'atspi.drop', timeoutMs: 10000 })}.catch(message), ${computer({ method: 'atspi.tree', params: { depth: 1 }, timeoutMs: 10000 })}.catch(message)]);
        const back = await ${computer({ method: 'ping' })}, at = Date.now();
        return {at, back, survived, again, recovery, lost, stalled: [stalled[0], ...new Set(stalled.slice(1))], still: await send('after-drop', 5000),
          log: ${JSON.stringify(got.log)}, team: done.slice(0, -1).map(r => r.result), job: done.at(-1).output};`);
    }
    if (turn === 3) {
      const got = value(messages), { batches: arrived, wrong, droppedAt } = await peer.ask('stats');
      t.check(Number.isFinite(droppedAt) && droppedAt <= got.at, 'peer cut the connection before recovery');
      t.check(got.team.length === agents && got.team.every((r: string, i: number) => r === 'checked-' + i), 'agent answers');
      t.check(got.job.includes('job:' + nodes), 'job read the tree');
      t.check(got.stalled.length === 2 && got.stalled[0].startsWith('No reply within 100 ms') && got.stalled.every((e: string) => e.includes('may have been delivered')) && !got.stalled[1].includes('No reply'), 'stalled input and its siblings reported as uncertain');
      t.check(got.survived === 1, 'a read outlived the input connection');
      t.check(got.lost.every((e: string) => e.startsWith('Computer disconnected')), 'pending reads rejected');
      t.check(got.back === 'connected' && got.again === 'answered' && got.still === 'answered', 'both connections work again');
      const expected = ['stall', 'after-stall', 'after-drop', ...Array.from({ length: agents }, (_, i) => 'agent-' + i),
        ...Array.from({ length: batches }, (_, i) => ['lead-' + i, 'sibling-' + i]).flat()];
      t.check(Object.keys(arrived).length === expected.length && expected.every(key => arrived[key] === 1), 'each batch sent exactly once');
      t.check(wrong === 0, 'ordered input with unchanged views on its own connection');
      t.check(await peer.ask('cut', { file: got.log, app: ':1.7' }) === true, 'log ends with the disconnect');
      t.value('input recovery ms', got.recovery);
      t.value('reconnect ms', got.at - droppedAt);
      return t.reply('Loaded.');
    }
    if (turn === 4) return script(`
      await ${computer({ method: 'atspi.subscribe', params: { app: ':1.8', events: focus } })};
      await Promise.all([${computer({ method: 'atspi.watch', timeoutMs: 0 })}, ${computer({ method: 'input', timeoutMs: 0, params: { events: [{ type: 'text', text: 'stall-cancel' }] } })}]);`, { mayFail: true });
    if (turn === 5) return script(`
      const status = await ${computer({ method: 'ping' })};
      const failed = await ${computer({ method: 'atspi.subscribe', params: {
        app: ':1.9', events: [...focus, 'object:text-changed', 'object:property-change'],
      } })}.then(() => 'answered', e => e.message);
      return {status, failed};`);
    const { status, failed } = value(messages);
    t.check(status === 'connected', 'connected after cancelling');
    const [error, file] = failed.split('\nEvent log: ');
    t.check(error === 'Registry timeout {"timedOut":true,"events":["object:state-changed:focused"],"unconfirmed":"object:text-changed","handlerInstalled":true,"notAttempted":["object:property-change"]}',
      'partial subscription keeps the registration error');
    t.check(!!file && await peer.ask('events', { file, app: ':1.9' }) === true, 'partial subscription exposes the recorded event');
    return t.reply('Back.');
  }

  return {
    ...options,
    session: 0,
    pi: { settings: { defaultTools: ['+codemode'] }, extensions: ['builtin:codemode'] },
    files: size => ({
      'agent/agents/operator.md': '---\ntools: read\n---\nOperate the window.',
      'agent/subagents.json': JSON.stringify({ maxConcurrent: Math.max(10, load(size).agents) }),
    }),
    model: (request, t) => request.agent ? agent(request, t) : lead(request, t),
    async run(t) {
      peer = await startPeer('./computer-peer.mjs', path, load(t.size));
      try {
        await t.sleep(200);
        t.check((await peer.ask('stats')).connections === 0, 'nothing connects before the first call');
        await t.typing('typing while Computer works', () => t.prompt('Operate the windows'));
        // With a shared socket, waiting for both close events below would just time out.
        if (separate === false) throw Error('expected two connections for each agent and the lead');
        t.check(checkedAgents === load(t.size).agents, 'every agent checked its window');
        t.check(files.length === 2 * checkedAgents + 3 && !files.some(existsSync) && !leftovers(t.home, 'computer').length, 'result and event files removed');

        const watching = peer.heard('watching');
        const cancelled = t.prompt('Watch the desktop', { ends: 'aborted' });
        await watching;
        await t.sleep(200); // Let events pile up on both sides.
        t.check(leftovers(t.home, 'computer').length === 1, 'event log open while watching');
        const closed = Promise.all([peer.heard('closed input'), peer.heard('closed shared')]), from = performance.now();
        await t.press('escape');
        await closed;
        t.value('cancel ms', performance.now() - from);
        await cancelled;
        t.check(!leftovers(t.home, 'computer').length, 'cancelling removed the live event log');
        await t.typing('typing afterwards', async () => { await t.prompt('Check the connection'); await t.sleep(2000); });
        await t.sleep(100);
        const { open, batches } = await peer.ask('stats');
        t.check(open === 0 && !leftovers(t.home, 'computer').length, `connections left open: ${open}`);
        t.check(batches['stall-cancel'] === 1, 'cancelled input not sent again');
      } finally {
        peer.stop();
      }
    },
  };
}
