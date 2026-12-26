import { latest } from './lib/turn.ts';
// Exercise the real Code Mode loadout and Browser transport. Only the Unix peer is scripted.
import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { deepStrictEqual } from 'node:assert/strict';
import type { Scenario } from 'pi-extcheck';
import { notifications, observe } from './lib/notifications.ts';

const path = process.env.BITTER_BROWSER_SOCKET = '/tmp/browser.sock';
const page = { result: { type: 'string', value: 'Révision 🌐\n'.repeat(8000) } };
const events = [
  { tabId: 7, method: 'Page.loadEventFired', params: { timestamp: 42 } },
  { method: 'Runtime.consoleAPICalled', targetId: 'worker', params: { args: [{ value: '雪' }] } },
];
const line = (value: unknown) => JSON.stringify(value) + '\n';
const ids: number[] = [];
let connections = 0, files: string[] = [], sessionId = '';

export default {
  files: () => observe('bitter-pi:browser:connection'),
  pi: { settings: { defaultTools: ['+codemode'] }, extensions: ['builtin:codemode'] },
  async model({ turn, messages, tools, sessionId: root }, t) {
    const script = (code: string) => t.call('codemode', { code });
    if (turn === 1) {
      sessionId = root;
      t.check(tools.some(tool => tool.name === 'codemode' && tool.description.includes('tools.browser')) &&
        !tools.some(tool => tool.name === 'browser'), 'Browser advertised once through Code Mode');
      // No listener yet: schema must work, ping must not.
      return script(`
        const schema = await tools.browser({method:'schema'});
        const offline = await tools.browser({method:'ping'}).catch(e => e.message);
        return {schema, offline};`);
    }
    const result = JSON.parse(latest(messages).content.at(-1).text);
    if (turn === 2) {
      const { schema, offline } = result;
      t.check(schema.socket === path && offline.includes('switched on'), 'offline schema and disabled access diagnostic');
      for (const [file, domain] of [[schema.browser, 'Page'], [schema.javascript, 'Runtime']]) {
        t.check(JSON.parse(readFileSync(file, 'utf8')).domains.some((d: { domain: string }) => d.domain === domain), domain);
      }
      t.check(/namespace tabs/.test(readFileSync(schema.extensions, 'utf8')), 'Chrome tabs reference');
      deepStrictEqual(notifications(t.project), [], 'failed connection announced');
      bridge.listen(path);
      await once(bridge, 'listening');
      return script(`
        const tab = await tools.browser({method:'debugger.events', tabId:7});
        const worker = await tools.browser({method:'debugger.events', targetId:'worker'});
        const [page, tabs] = await Promise.all([
          tools.browser({method:'Runtime.evaluate', tabId:7, params:{expression:'document.title'}, file:true, timeoutMs:5000}),
          tools.browser({method:'tabs.query', params:[{active:true}], timeoutMs:5000})
        ]);
        const lost = await tools.browser({method:'ping'}).catch(e => e.message);
        const back = await tools.browser({method:'ping'});
        return {tab, worker, page, tabs, lost, back};`);
    }
    const { tab, worker, page: saved, tabs, lost, back } = result;
    t.check(tab.tabId === 7 && worker.targetId === 'worker' && tab.path === worker.path, 'shared event file');
    t.check(tabs.length === 1 && tabs[0].id === 7 && readFileSync(saved.path, 'utf8') === JSON.stringify(page), 'reversed replies and UTF-8 bytes');
    t.check(lost.includes('Browser disconnected') && back === 'connected', 'pending request rejected, then reconnected');
    const expected = [...events, { method: 'debugger.onDisconnect' }].map(line).join('');
    t.check(readFileSync(tab.path, 'utf8') === expected, 'ordered events and disconnect, without replies');
    files = [tab.path, saved.path];
    t.check(files.every(file => !(statSync(file).mode & 0o222)), 'read-only files');
    return t.reply('Checked.');
  },
  async run(t) {
    await t.prompt('Check Browser');
    t.check(files.length === 2 && !files.some(existsSync), 'run settlement removed result and event files');
    if (bridge.listening) {
      // Server close waits for the reconnected client to release its socket.
      const closed = once(bridge, 'close', { signal: AbortSignal.timeout(3000) });
      bridge.close();
      await closed;
    }
    t.check(connections === 2, 'connection reuse and cleanup');
    deepStrictEqual(notifications(t.project), [
      { sessionId, connected: true }, { sessionId, connected: false, reason: 'lost' },
      { sessionId, connected: true }, { sessionId, connected: false, reason: 'ended' },
    ], 'browser connection transitions');
    t.check(ids.length === 6 && ids.every(Number.isSafeInteger) && new Set(ids).size === 6, 'unique wire IDs, no local options');
  },
} satisfies Scenario;

const bridge = createServer(socket => {
  const connection = ++connections;
  const batch: string[] = [];
  createInterface({ input: socket }).on('line', text => {
    const request = JSON.parse(text), { id, method, tabId, targetId, params } = request;
    ids.push('file' in request || 'timeoutMs' in request ? NaN : id);
    if (method === 'debugger.events') socket.write(line({ id, result: { tabId, targetId } }));
    else if (method === 'ping') {
      if (connection === 1) socket.end();
      else socket.write(line({ id, result: 'connected' }));
    } else {
      // Neither call can finish until both are in flight on this socket.
      const result = method === 'Runtime.evaluate' && tabId === 7 && params.expression === 'document.title' ? page
        : method === 'tabs.query' && params[0].active ? [{ id: 7 }] : null;
      batch.push(line({ id, result }));
      if (batch.length === 2) socket.write(line(events[0]) + batch[1] + line(events[1]) + batch[0]);
    }
  });
});
