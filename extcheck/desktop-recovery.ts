// A retry keeps Browser recording but releases Computer input. Both keep their files.
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

const env = { BITTER_BROWSER_SOCKET: 'browser.sock', BITTER_COMPUTER_SOCKET: 'computer.sock' };
const page = { result: { type: 'string', value: 'x'.repeat(60_000) } };
const tree = [{ name: 'fixture' }];
const navigation = { tabId: 1, method: 'Page.frameNavigated', params: {} };
const loaded = { tabId: 1, method: 'Page.loadEventFired', params: { timestamp: 1 } };
const change = { method: 'atspi.event', params: { event: 'object:children-changed:add' } };
const line = (value: unknown) => JSON.stringify(value) + '\n';
const inputs: number[] = [];
let requests = 0, paths: string[] = [], history = '', reading = '';

function peer() {
  return createServer(socket => {
    let held = false, listening = false;
    createInterface({ input: socket }).on('line', text => {
      const { id, method, params } = JSON.parse(text);
      requests++;
      let result: unknown = {};
      if (method === 'input') {
        const event = params.events[0];
        inputs.push(held ? -1 : event.keycode ?? event.button);
        held = event.down === true;
        result = { submitted: 1 };
      } else if (method === 'Runtime.evaluate') result = page;
      else if (method === 'tabs.create') result = { id: 78434 };
      else if (method === 'atspi.tree') result = tree;
      else if (method === 'atspi.subscribe') socket.write(line(change));
      else if (method === 'debugger.events') {
        listening = true;
        socket.write(line(navigation));
      } else if (method === 'Page.reload' && listening) socket.write(line(loaded));
      socket.write(line({ id, result }));
    });
  });
}

export default {
  session: 0,
  pi: { env, settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 50 } } },
  files: () => ({ 'project/notdir': 'not a directory' }),
  model({ turn, messages }, t) {
    const evaluate = { method: 'Runtime.evaluate', tabId: 1, params: { expression: 'document.body.innerText' } };
    if (turn === 1) return [
      t.call('browser', evaluate),
      t.call('browser', { method: 'debugger.events', tabId: 1 }),
      t.call('computer', { method: 'atspi.subscribe', params: { events: ['object:children-changed'] } }),
      t.call('computer', { method: 'atspi.tree', file: true }),
      t.call('computer', { method: 'input', params: { events: [{ type: 'key', keycode: 29, down: true }] } }),
      t.call('history', {}),
    ];
    const results = messages.filter(m => m.role === 'toolResult');
    if (turn === 2 || turn === 3) {
      const notes = messages.map(m => contentText(m.content)).filter(text => text.startsWith('[Pi] ctx '));
      if (turn === 2) reading = notes[0];
      t.check(notes.length === 1 && notes[0] === reading, 'retry changed the only batch reading');
      const files = results.map(m => JSON.parse(contentText(m.content)).path).filter(Boolean);
      if (turn === 2) paths = files;
      t.check(files.length === 5 && files.every((p, i) => p === paths[i] && existsSync(p)), 'retry lost result files');
      const [saved, browser, computer, nodes, branch] = files.map(p => readFileSync(p, 'utf8'));
      t.check(saved === JSON.stringify(page) && nodes === line(tree[0]), 'wrong desktop results');
      t.check(browser === line(navigation), 'retry lost Browser subscription');
      t.check(computer === line(change) + (turn === 3 ? line({ method: 'disconnect' }) : ''), 'missing Computer event or retry boundary');
      if (turn === 2) {
        history = branch;
        return t.fail('529 overloaded_error: Overloaded');
      }
      t.check(history && branch === history, 'history changed across retry');
      return [
        t.call('browser', { method: 'Page.reload', tabId: 1 }),
        t.call('computer', { method: 'input', params: { events: [{ type: 'key', keycode: 31 }] } }),
      ];
    }
    if (turn === 4) {
      t.check(readFileSync(paths[1], 'utf8') === line(navigation) + line(loaded), 'retry lost Browser subscription');
      return 'Retry checked.';
    }
    if (turn === 5) {
      process.env.XDG_CACHE_HOME = `${t.project}/notdir`;
      return [
        t.call('browser', evaluate, { mayFail: true }),
        t.call('browser', { method: 'tabs.create', params: [{}], file: true }, { mayFail: true }),
        t.call('computer', { method: 'input', params: { events: [{ type: 'button', button: 272 }] }, file: true }, { mayFail: true }),
      ];
    }
    const failed = results.slice(-3);
    const errors = failed.map(m => contentText(m.content));
    t.check(failed.every(m => m.isError) && errors.every(text => text.length < 2000 && text.includes('ENOTDIR') &&
      text.includes('returned a result')), 'save failure must distinguish a completed request from a failed action');
    t.check(/too large/.test(errors[0]) && /78434/.test(errors[1]) && /"submitted":1/.test(errors[2]), 'save failure lost result size, tab ID or input count');
    return 'Save failures checked.';
  },
  async run(t) {
    const cache = process.env.XDG_CACHE_HOME;
    const peers = Object.values(env).map(path => peer().listen(path));
    try {
      await Promise.all(peers.map(server => once(server, 'listening')));
      await t.prompt('Observe the desktop and hold a key.');
      t.check(paths.length === 5 && !paths.some(existsSync), 'files must expire after settlement');
      t.check(requests === 7 && inputs.join() === '29,31', 'retry replayed a request or kept the key held');
      await t.prompt('Save the results.');
      t.check(requests === 10 && inputs.join() === '29,31,272', 'replayed action after save failure');
    } finally {
      if (cache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = cache;
      for (const server of peers) server.close();
    }
  },
} satisfies Scenario;
