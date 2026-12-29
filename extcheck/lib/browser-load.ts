import { latest } from './turn.ts';
// Browser under load: one busy tab, direct calls from subagents, a job, a lost connection and a cancelled run.
import { existsSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Limit, Request, Scenario, Tools } from 'pi-extcheck';
import { leftovers, type Peer, startPeer } from './peer.ts';

const path = process.env.BITTER_BROWSER_SOCKET = '/tmp/browser-load.sock';
export interface Load { agents: number; events: number; nodes: number; bodyBytes: number; imageBytes: number; actions: number }
type Options = Pick<Scenario, 'grows' | 'sizes' | 'slow' | 'timeout'> & { limits: Record<string, Limit>; load(size: number): Load };

export function browserLoad({ load, ...options }: Options): Scenario {
  let peer: Peer, checkedAgents = 0;
  const files: string[] = [];
  const value = (messages: any[]) => JSON.parse(latest(messages).content.at(-1).text);
  const browser = (request: object) => `tools.browser(${JSON.stringify(request)})`;

  // Subagents call Browser directly. All of them stay connected until the last one has its page.
  async function agent({ turn, messages }: Request, t: Tools) {
    const tab = 100 + Number(contentText(messages.find(m => m.role === 'user').content).split('tab-').at(-1));
    if (turn === 1) return t.call('browser', { method: 'debugger.events', tabId: tab });
    if (turn === 2) {
      const { tabId, path: log } = value(messages);
      t.check(tabId === tab, 'agent subscribed to its own tab');
      files.push(log);
      return t.call('browser', { method: 'Runtime.evaluate', tabId: tab, params: { expression: 'document.body.innerText' } });
    }
    const saved = value(messages).path, log = files.find(file => file.startsWith(saved.slice(0, saved.lastIndexOf('/'))))!;
    files.push(saved);
    t.check(await peer.ask('page', { file: saved, tab }) === true, `agent page ${tab}`);
    t.check(await peer.ask('events', { file: log, tab }) === true, `agent events ${tab}`);
    checkedAgents++;
    await t.until('agents');
    return t.reply('checked-' + tab);
  }

  async function lead({ turn, messages }: Request, t: Tools) {
    const { agents, nodes, imageBytes, actions } = load(t.size), script = (code: string, more = {}) => t.call('codemode', { code }, more);
    if (turn === 1) return script(`
      const job = await tools.job_run({code: ${JSON.stringify(`const {result} = await ${browser({ method: 'Runtime.evaluate', tabId: 5, params: { expression: 'title' } })}; return 'job:' + result.value.split('\\n').length;`)}});
      const team = await Promise.all(Array.from({length:${agents}}, (_, i) => tools.agent_run({
        prompt: 'tab-' + i, description: 'Tab ' + i, subagent_type: 'visitor', notify: false})));
      store('team', team); store('job', job);
      const log = await ${browser({ method: 'debugger.events', tabId: 7 })};
      const from = Date.now();
      const [body, tree, shot, late, ...tabs] = await Promise.all([
        ${browser({ method: 'Network.getResponseBody', tabId: 7, params: { requestId: '7.2' }, file: true, timeoutMs: 0 })},
        ${browser({ method: 'Accessibility.getFullAXTree', tabId: 7, timeoutMs: 0 })},
        ${browser({ method: 'Page.captureScreenshot', tabId: 7, timeoutMs: 0 })},
        ${browser({ method: 'Runtime.evaluate', tabId: 7, params: { expression: 'late' }, timeoutMs: 40 })}.catch(e => e.message),
        ...Array.from({length:32}, (_, i) => tools.browser({method:'tabs.get', params:[i], timeoutMs:0})),
      ]);
      const ms = Date.now() - from, buttons = tree.nodes.filter(n => n.role.value === 'button');
      return {ms, log: log.path, body: body.path, late, nodes: tree.nodes.length, last: buttons.at(-1).name.value,
        image: shot.data === 'QUJD'.repeat(${imageBytes / 4}), tabs: tabs.map(t => t.id)};`);
    if (turn === 2) {
      const got = value(messages);
      files.push(got.log, got.body);
      t.check(got.nodes === nodes && got.last === `Order ${nodes - 8} — Zürich`, 'whole accessibility tree');
      t.check(got.image === true && got.late.startsWith('No reply within 40 ms'), 'screenshot and timeout');
      t.check(got.tabs.every((id: number, i: number) => id === i) && got.tabs.length === 32, 'replies matched to their calls');
      t.check(await peer.ask('body', { file: got.body }) === true, 'response body, byte for byte');
      t.check(await peer.ask('events', { file: got.log, tab: 7 }) === true, 'every event once and in order');
      t.value('busy tab ms', got.ms);
      await t.arrived('agents', agents);
      t.check((await peer.ask('stats')).open >= agents + 1, 'agents and lead connected together');
      t.signal('agents');
      // The peer hangs up with every click unanswered. They may have run, so none may be sent again.
      return script(`
        const team = load('team'), done = (await tools.wait({completionOf:[...team, load('job')].map(t => t.id)})).results;
        const lost = await Promise.all(Array.from({length:${actions}}, (_, x) =>
          tools.browser({method:'Input.dispatchMouseEvent', tabId:7, params:{type:'mousePressed', x, y:1}, timeoutMs:0})
            .then(() => 'answered', e => e.message)));
        const settled = Date.now(), back = await tools.browser({method:'ping'});
        return {at: Date.now(), settled, back, lost: [...new Set(lost)], count: lost.length, log: ${JSON.stringify(got.log)},
          team: done.slice(0, -1).map(r => r.result), job: done.at(-1).output};`);
    }
    if (turn === 3) {
      const got = value(messages), { acted, droppedAt } = await peer.ask('stats');
      t.check(Number.isFinite(droppedAt) && droppedAt <= got.settled && got.settled <= got.at, 'peer cut the connection before recovery');
      t.check(got.team.length === agents && got.team.every((r: string, i: number) => r === 'checked-' + (100 + i)), 'agent answers');
      t.check(got.job.includes('job:4001'), 'job read its page');
      t.check(got.count === actions && got.lost.length === 1 && got.lost[0] === 'Browser disconnected. Commands may have run. The user may have disconnected this agent or switched access off.', 'all pending clicks rejected');
      t.check(Object.keys(acted).length === actions && Array.from({ length: actions }, (_, i) => acted[i]).every(n => n === 1), 'no click replayed');
      t.check(got.back === 'connected' && await peer.ask('cut', { file: got.log, tab: 7 }) === true, 'log ends with the disconnect, without the cut reply');
      t.value('settle clicks ms', got.settled - droppedAt);
      t.value('reconnect ms', got.at - got.settled);
      t.value('drop to ready ms', got.at - droppedAt);
      return t.reply('Loaded.');
    }
    if (turn === 4) return script(`
      await ${browser({ method: 'debugger.events', tabId: 8 })};
      await Promise.all([${browser({ method: 'Overlay.watch', tabId: 8, timeoutMs: 0 })}, ${browser({ method: 'Runtime.evaluate', tabId: 8, params: { expression: 'never' }, timeoutMs: 0 })}]);`, { mayFail: true });
    if (turn === 5) return script(`return {status: await ${browser({ method: 'ping' })}}`);
    t.check(value(messages).status === 'connected', 'connected after cancelling');
    return t.reply('Back.');
  }

  return {
    ...options,
    session: 0,
    pi: { settings: { defaultTools: ['+codemode'] }, extensions: ['builtin:codemode'] },
    files: size => ({
      'agent/agents/visitor.md': '---\ntools: read\n---\nRead the tab.',
      'agent/subagents.json': JSON.stringify({ maxConcurrent: Math.max(10, load(size).agents) }),
    }),
    model: (request, t) => request.agent ? agent(request, t) : lead(request, t),
    async run(t) {
      peer = await startPeer('./browser-peer.mjs', path, load(t.size));
      try {
        // A single tab can finish before the third typing sample. Include the
        // live debugger stream, then stop typing before Escape cancels it.
        let cancelled!: Promise<void>;
        await t.typing('typing while Browser works', async () => {
          await t.prompt('Read the tabs');
          t.check(checkedAgents === load(t.size).agents, 'every agent checked its page');
          t.check(files.length === 2 * checkedAgents + 2 && !files.some(existsSync) && !leftovers(t.home, 'browser').length, 'result and event files removed');

          const watching = peer.heard('watching');
          cancelled = t.prompt('Watch the tab', { ends: 'aborted' });
          await watching;
          await t.sleep(200); // Let events pile up on both sides.
        });
        t.check(leftovers(t.home, 'browser').length === 1, 'event log open while watching');
        const closed = peer.heard('closed'), from = performance.now();
        await t.press('escape');
        await closed;
        t.value('cancel ms', performance.now() - from);
        await cancelled;
        t.check(!leftovers(t.home, 'browser').length, 'cancelling removed the live event log');
        await t.typing('typing afterwards', async () => { await t.prompt('Check the connection'); await t.sleep(2000); });
        await t.sleep(100);
        const { open } = await peer.ask('stats');
        t.check(open === 0 && !leftovers(t.home, 'browser').length, `connections left open: ${open}`);
      } finally {
        peer.stop();
      }
    },
  };
}
