import { startPeer } from './lib/peer.ts';
import { latest } from './lib/turn.ts';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

const env = { BITTER_BROWSER_SOCKET: 'browser.sock', BITTER_COMPUTER_SOCKET: 'computer.sock' };
let browser: number | null | undefined, computer: number | null | undefined;
let requests = 0;

function desktopPeer() {
  return createServer(socket => {
    createInterface({ input: socket }).on('line', text => {
      const request = JSON.parse(text);
      requests++;
      const result = request.method === 'capabilities' ? { platform: 'linux', accessRemainingMs: computer } : {};
      socket.write(JSON.stringify({ id: request.id, result }) + '\n');
    });
  }).listen(env.BITTER_COMPUTER_SOCKET);
}

export default {
  pi: { env },
  model({ messages, tools }, t) {
    if (latest(messages)?.role !== 'toolResult') {
      for (const name of ['browser', 'computer']) {
        const description = tools.find(tool => tool.name === name)?.parameters.properties.method.description ?? '';
        t.check(/accessRemainingMs.*reply time.*null means unlimited.*absent means unknown/.test(description),
          `${name} must explain measurement time, unlimited and unknown access`);
      }
      return [t.call('browser', { method: 'debugger.events', tabId: 7 }), t.call('computer', { method: 'capabilities' })];
    }
    const [recording, desktop] = messages.filter(m => m.role === 'toolResult').slice(-2).map(m => JSON.parse(contentText(m.content)));
    t.check(recording.tabId === 7 && existsSync(recording.path) && recording.accessRemainingMs === browser,
      'recording lost the target, file or access time');
    t.check(desktop.platform === 'linux' && desktop.accessRemainingMs === computer, 'desktop lost platform or access time');
    return 'Checked.';
  },
  async run(t) {
    const toolbar = await startPeer('./access-peer.mjs', env.BITTER_BROWSER_SOCKET, {});
    const desktop = desktopPeer();
    try {
      await once(desktop, 'listening');
      const timed = new Date(2030, 0, 2, 15, 45, 12).toLocaleTimeString();
      const renewed = new Date(2030, 0, 3, 15, 44, 12).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
      const grants = [
        [60000, null, timed], [86400000, 1250, renewed],
        [null, 1250, 'you turn it off'], [undefined, undefined, undefined],
      ] as const;
      for (const [ms, desktopMs, label] of grants) {
        browser = ms;
        computer = desktopMs;
        if (ms === undefined) await toolbar.ask('legacy');
        else {
          const title = await toolbar.ask('grant', { ms: ms ?? -1 });
          t.check(title === `Bitter Browser: On until ${label}`, `toolbar lost deadline for ${ms}: ${title}`);
        }
        await t.prompt('Check recording and desktop access.');
      }
      t.check(requests === grants.length && await toolbar.ask('requests') === grants.length,
        'unexpected extra desktop or browser requests');
    } finally {
      desktop.close();
      toolbar.stop();
    }
  },
} satisfies Scenario;
