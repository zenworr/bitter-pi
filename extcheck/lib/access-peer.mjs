// Run the actual Browser worker against Chrome API fixtures. Pi connects through the
// native port; the clock and chrome global stay in this process, not Pi's.
import { mock } from 'node:test';
import { line, serve } from './peer.mjs';

mock.timers.enable({ apis: ['Date'], now: new Date(2030, 0, 2, 15, 44, 12) });
const event = () => ({ addListener(fn) { this.fire = fn; } });
let title, legacy, requests = 0;
const port = {
  onMessage: event(), onDisconnect: event(),
  postMessage([socket, reply]) { socket.write(line(reply)); },
};
const runtime = {
  id: 'fixture', getURL: path => `chrome-extension://fixture/${path}`, connectNative: () => port,
  onMessage: event(), onConnect: event(), onStartup: event(), onInstalled: event(),
};
globalThis.chrome = {
  runtime,
  action: { setTitle(details) { title = details.title; }, setIcon() {} },
  storage: { local: { get: async () => ({}), set: async () => {} } },
  debugger: { onEvent: event(), onDetach: event(), attach: async () => {},
    getTargets: async () => [{ tabId: 7, url: 'https://example.org/' }] },
};
await import('../../src/browser/extension/switch.js');
const popup = { id: runtime.id, url: runtime.getURL('popup.html') };
serve(process.argv[2], socket => ({
  handle(request) {
    requests++;
    if (legacy) return socket.write(line({ id: request.id, result: { tabId: request.tabId } }));
    return port.onMessage.fire([socket, request]);
  },
}), {
  async grant({ ms }) {
    const { status } = await new Promise(resolve => runtime.onMessage.fire({ action: 'on', ms }, popup, resolve));
    if (status === 'connecting') await port.onMessage.fire({ ready: 4 });
    return title;
  },
  legacy() { legacy = true; },
  requests: () => requests,
});
