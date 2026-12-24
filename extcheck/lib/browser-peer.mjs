// A scripted Bitter Browser with tabs that send more than a person would read.
import { digest, line, Log, pause, report, serve, sha, stats } from './peer.mjs';

const { events, nodes, bodyBytes, imageBytes, actions } = JSON.parse(process.argv[3]);
const BATCH = 1024;
const body = Buffer.from(JSON.stringify({ body: 'Zürich 雪 '.repeat(Math.ceil(bodyBytes / 12)), base64Encoded: false }));
const tree = JSON.stringify({ nodes: Array.from({ length: nodes }, (_, i) => ({ nodeId: String(i), ignored: false,
  role: { type: 'role', value: i % 8 ? 'StaticText' : 'button' }, name: { type: 'computedString', value: `Order ${i} — Zürich` } })) });
const image = JSON.stringify({ data: 'QUJD'.repeat(imageBytes / 4) });
const page = tab => JSON.stringify({ result: { type: 'string', value: `Tab ${tab}: Révision 🌐\n`.repeat(4000) } });
const acted = {}; // How often each click arrived. A client that sends one again can't hide it.
const logs = new Map();
let dropped = false;

serve(process.argv[2], socket => {
  let log, clicks = 0;
  const held = [], allTabs = Promise.withResolvers();
  const batch = (tab, count) => log.batch(count, n =>
    ({ tabId: tab, method: 'Network.dataReceived', params: { requestId: '7.1', sequence: n, name: 'é' } }));
  return {
    async handle({ id, method, tabId, params }) {
      switch (method) {
        case 'ping': return socket.reply(id, '"connected"');
        case 'debugger.events':
          logs.set(tabId, log = new Log());
          // The first event follows the reply in the same write.
          return socket.write(Buffer.concat([line({ id, result: { tabId } }), batch(tabId, 1)]));
        case 'Runtime.evaluate':
          if (params.expression === 'never') return;
          if (params.expression === 'late') return void setTimeout(socket.reply, 150, id, '"late"');
          return socket.reply(id, page(tabId));
        case 'Accessibility.getFullAXTree': return socket.reply(id, tree);
        case 'Page.captureScreenshot': return socket.reply(id, image);
        case 'tabs.get':
          held.push([id, params[0]]);
          if (held.length === 32) allTabs.resolve();
          return;
        case 'Network.getResponseBody': {
          const batches = Math.ceil(events / BATCH);
          for (let i = 0; i < batches; i++) {
            if (i === batches >> 1) await socket.reply(id, body);
            await socket.write(batch(tabId, BATCH));
          }
          await allTabs.promise; // A fast event burst can finish before the last request arrives.
          for (const [get, tab] of held.reverse()) await socket.reply(get, JSON.stringify({ id: tab }));
          return;
        }
        case 'Input.dispatchMouseEvent':
          acted[params.x] = (acted[params.x] ?? 0) + 1;
          if (dropped) return socket.reply(id, '{}');
          // Hang up once, halfway through a reply, while every click is unanswered.
          if (++clicks < actions) return;
          dropped = true;
          await socket.write(`{"id":${id},"result":{"cut`);
          report('dropped', Date.now());
          return socket.end();
        case 'Overlay.watch':
          report('watching');
          while (!socket.gone) {
            await socket.write(batch(tabId, BATCH));
            await pause(5);
          }
          return;
        default: return socket.write(line({ id, error: { message: 'Unexpected ' + method } }));
      }
    },
    closed() { report('closed'); },
  };
}, {
  stats: () => ({ ...stats, acted }),
  body: async ({ file }) => await digest(file) === sha(body),
  page: async ({ file, tab }) => await digest(file) === sha(page(tab)),
  events: ({ file, tab }) => logs.get(tab).matches(file),
  cut: ({ file, tab }) => logs.get(tab).matches(file, '{"method":"debugger.onDisconnect"}\n'),
});
