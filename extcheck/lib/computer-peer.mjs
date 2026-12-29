// A scripted Bitter Computer. It records every input batch, so lost, repeated or reordered input shows.
import { digest, line, Log, pause, report, serve, sha, stats } from './peer.mjs';

const { events, nodes, imageBytes, agents, batches: count } = JSON.parse(process.argv[3]);
const BATCH = 256;
const tree = Array.from({ length: nodes }, (_, i) => ({ ref: [':1.7', '/org/a11y/atspi/accessible/' + i],
  parent: i ? [':1.7', '/org/a11y/atspi/accessible/' + (i - 1 >> 3)] : null, name: `Zeile ${i} — Zürich`,
  role: i % 8 ? 'label' : 'push button', states: ['enabled', 'showing', 'visible'],
  interfaces: ['org.a11y.atspi.Accessible', 'org.a11y.atspi.Component'], childCount: Math.max(0, Math.min(8, nodes - 1 - i * 8)) }));
const lines = nodes => sha(nodes.map(node => JSON.stringify(node) + '\n').join(''));
// The desktop grows with the load. An agent's own window doesn't, or the work would grow with the square.
const json = JSON.stringify(tree);
const window = app => tree.slice(0, 256).map(node => ({ ...node, ref: [app, node.ref[1]], parent: node.parent && [app, node.parent[1]] }));
const image = Buffer.alloc(imageBytes, 'Bitter'), data = image.toString('base64');
const batches = {}; // Marker → how often it arrived.
const logs = new Map(), kinds = { input: 0, shared: 0 };
let shots = 0, wrong = 0;
const inputClosed = Promise.withResolvers();
const views = new Map();

serve(process.argv[2], socket => {
  let kind, log, app, stalled = false;
  // Closing before the second request arrives can give the client EPIPE instead of EOF.
  const pendingRead = Promise.withResolvers();
  const batch = count => log.batch(count, n =>
    ({ method: 'atspi.event', params: { event: 'object:state-changed:focused', ref: [app, '/' + n], detail1: 1, detail2: 0, data: 'é' } }));
  return {
    async handle({ id, method, params }) {
      const mine = method === 'input' ? 'input' : 'shared';
      if (!kind) kinds[kind = mine]++;
      else if (kind !== mine) wrong++; // Closing the input connection would take a read with it.
      switch (method) {
        case 'ping': return socket.reply(id, '"connected"');
        case 'capture': {
          // Every view is different. Input has to bring the right one back unchanged.
          const view = { source: params?.source ?? 1, geometry: 'g' + ++shots, logical: [0, 0, 1706.6666666666667, 960], pixels: [1280, 720], frame: [2560, 1440] };
          views.set(view.geometry, JSON.stringify(view));
          // Each agent gets a fixed-size thumbnail rather than 100 copies of the full desktop.
          const capture = params?.source ? Buffer.alloc(64 * 1024, params.source).toString('base64') : data;
          return socket.reply(id, JSON.stringify({ data: capture, mimeType: 'image/png', view }));
        }
        case 'atspi.subscribe':
          app = params.app;
          logs.set(app, log = new Log());
          if (app === ':1.9') return socket.write(Buffer.concat([batch(1), line({ id, error: {
            message: 'Registry timeout', timedOut: true, events: params.events.slice(0, 1), unconfirmed: params.events[1],
            handlerInstalled: true, notAttempted: params.events.slice(2),
          } })]));
          return socket.write(Buffer.concat([batch(1), line({ id, result: { events: params.events } })])); // May precede the reply.
        case 'atspi.tree':
          if (params?.depth === 0) {
            await inputClosed.promise;
            return socket.reply(id, JSON.stringify([tree[0]]));
          }
          if (params?.depth === 1) return pendingRead.resolve();
          for (let sent = 0; log && sent < (params?.ref ? BATCH : events / 2); sent += BATCH) await socket.write(batch(BATCH));
          return socket.reply(id, params?.ref ? JSON.stringify(window(params.ref[0])) : json);
        case 'atspi.watch':
          report('watching');
          while (!socket.gone) {
            await socket.write(batch(BATCH));
            await pause(5);
          }
          return;
        case 'atspi.drop':
          await pendingRead.promise;
          await socket.write(`{"id":${id},"result":{"cut`);
          stats.droppedAt = Date.now();
          return socket.end();
        case 'input': {
          const { text } = params.events.at(-1);
          batches[text] = (batches[text] ?? 0) + 1;
          const index = Number(text.split('-')[1]);
          if (text.startsWith('lead-')) {
            if (!(index >= 0 && index < count) || params.view?.source !== 1 || params.events.length !== 64 ||
                !params.events.slice(0, -1).every((e, n) => e.type === 'move' && e.x === n && e.y === index % 720)) wrong++;
          } else if (text.startsWith('agent-')) {
            const [move, click] = params.events;
            if (!(index >= 0 && index < agents) || params.view?.source !== 100 + index || params.events.length !== 3 ||
                move.type !== 'move' || move.x !== 412.5 || move.y !== 230 || click.type !== 'button' || click.button !== 272) wrong++;
          } else if (params.events.length !== 1) wrong++;
          if (params.events.at(-1).type !== 'text' || (params.view && views.get(params.view.geometry) !== JSON.stringify(params.view))) wrong++;
          // A stalled batch holds up the ones sent with it, but not a batch that arrives a second time.
          if (text === 'stall') stalled = true;
          if (batches[text] === 1 && /^(stall|sibling)/.test(text)) return;
          return socket.reply(id, JSON.stringify({ submitted: params.events.length }));
        }
        default: return socket.write(line({ id, error: { message: 'Unexpected ' + method } }));
      }
    },
    closed() {
      report('closed ' + kind);
      // A read that outlives the input connection is answered only now.
      if (stalled) inputClosed.resolve();
    },
  };
}, {
  stats: () => ({ ...stats, kinds, batches, wrong }),
  image: async ({ file }) => await digest(file) === sha(image),
  tree: async ({ file }) => await digest(file) === lines(tree),
  window: async ({ file, app }) => await digest(file) === lines(window(app)),
  events: ({ file, app }) => logs.get(app).matches(file),
  cut: ({ file, app }) => logs.get(app).matches(file, '{"method":"disconnect"}\n'),
});
