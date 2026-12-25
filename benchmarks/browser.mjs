// node benchmarks/browser.mjs [--smoke]   (Node 24, POSIX)
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, Server, Socket } from 'node:net';
import { hostname } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

const smoke = process.argv[2] === '--smoke';
assert.equal(process.argv.length, smoke ? 3 : 2, 'expected only optional --smoke');
if (!process.permission) {
  const { runCell } = await import('./offline.mjs');
  const rows = runCell(import.meta.filename, process.argv.slice(2), { large: true });
  for (const row of rows) console.log(JSON.stringify(row));
} else {
  const { HOME: home, PI_CODING_AGENT_DIR: agentDir } = process.env;
  assert(process.env.PI_OFFLINE === '1' && process.cwd() === join(home, 'project') && agentDir === join(home, 'agent'));
  const path = process.env.BITTER_BROWSER_SOCKET = join(home, 'control.sock');
  // The standard cell blocks all sockets. Allow just this fixture in the isolated child.
  let blocked = 0;
  function deny() { blocked++; throw Error('offline benchmark'); }
  globalThis.fetch = deny;
  for (const [proto, key] of [[Server.prototype, 'listen'], [Socket.prototype, 'connect']]) {
    const original = proto[key];
    proto[key] = function (arg, ...rest) {
      const address = Array.isArray(arg) ? arg[0] : arg;
      if ((address?.path ?? address) !== path) deny();
      return original.call(this, arg, ...rest);
    };
  }
  const rows = await measure(home, agentDir, path);
  assert.equal(blocked, 0);
  console.log(JSON.stringify(rows));
}

async function measure(home, agentDir, path) {
  const { fauxProvider, fauxAssistantMessage: reply, fauxToolCall, InMemoryCredentialStore } =
    await import('@earendil-works/pi-ai');
  const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme, ModelRuntime,
    SessionManager, SettingsManager, VERSION } = await import('@earendil-works/pi-coding-agent');
  assert.equal(VERSION, '1.11.0');
  initTheme('dark');
  const cwd = process.cwd();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokenSize: { min: 8, max: 8 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'],
    compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: [resolve(import.meta.dirname, '../extensions/browser.ts')],
    extensionFactories: [createCodemodeExtension()] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), modelRuntime, model: faux.getModel() });
  const runner = session.extensionRunner, errors = [];

  const count = 8192;
  const nodes = Array.from({ length: count }, (_, i) => ({ nodeId: String(i + 1), ignored: false,
    role: { type: 'role', value: i % 8 ? 'StaticText' : 'button' },
    name: { type: 'computedString', value: `Order ${i} — Zürich` }, parentId: '0', backendDOMNodeId: i + 2 }));
  const tree = JSON.stringify({ nodes: [{ nodeId: '0', ignored: false, role: { type: 'role', value: 'RootWebArea' },
    childIds: nodes.map(n => n.nodeId) }, ...nodes] });
  const tab = { id: 7, status: 'complete' };
  const pageTitle = 'Orders';
  const query = { method: 'tabs.query', params: [{ active: true, currentWindow: true }] };
  const get = { method: 'tabs.get', params: [7] };
  const evaluate = { method: 'Runtime.evaluate', tabId: 7, params: { expression: 'document.title', returnByValue: true } };
  const ax = { method: 'Accessibility.getFullAXTree', tabId: 7 };
  const subscribe = { method: 'debugger.events', tabId: 7 };
  const body = { method: 'Network.getResponseBody', tabId: 7, params: { requestId: '7.2' } };
  const scripts = {
    discovery: `return await api('browser')`,
    tabs: `const [{id}] = await tools.browser(${JSON.stringify(query)});
      const [tab, title] = await Promise.all([
        tools.browser({method:'tabs.get', params:[id]}),
        tools.browser({method:'Runtime.evaluate', tabId:id, params:{expression:'document.title', returnByValue:true}})
      ]);
      return [tab.status, title.result.value]`,
    raw: `return await tools.browser(${JSON.stringify(ax)})`,
    summary: `const {nodes} = await tools.browser(${JSON.stringify(ax)});
      const buttons = nodes.filter(n => n.role.value === 'button');
      return [nodes.length, buttons.length, buttons.at(-1).name.value]`,
    file: `return await tools.browser(${JSON.stringify({ ...ax, file: true })})`,
  };

  let connections = 0, resultBytes = 0, bursts, response;
  const expected = { discovery: [], tabs: [query, get, evaluate], stress: [subscribe, get, body] };
  const requests = [], ids = new Set();
  const server = createServer(socket => {
    connections++;
    function send(id, json) {
      resultBytes += Buffer.byteLength(json);
      socket.write(`{"id":${id},"result":${json}}\n`);
    }
    let pending;
    async function stream(id) {
      // Hold tabs.get until the entire stream has passed. Respect socket backpressure.
      assert(Number.isInteger(pending));
      for (const [i, events] of bursts.entries()) {
        if (i === bursts.length / 2) {
          resultBytes += response.length;
          socket.write(`{"id":${id},"result":`);
          socket.write(response);
          if (!socket.write('}\n')) await once(socket, 'drain');
        }
        if (!socket.write(events)) await once(socket, 'drain');
      }
      send(pending, JSON.stringify(tab));
    }
    createInterface({ input: socket }).on('line', line => {
      const { id, ...request } = JSON.parse(line);
      assert(Number.isInteger(id) && !ids.has(id));
      ids.add(id);
      if (!requests.length) {
        const { id: run, session } = request.client;
        assert.match(run, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.match(session, /^[0-9a-f]{8}$/);
        assert.deepEqual(request.client, { id: run, session, name: 'Pi', project: 'project', host: hostname().split('.')[0].slice(0, 64) });
        delete request.client;
      }
      requests.push(request);
      switch (request.method) {
        case query.method: return send(id, JSON.stringify([tab]));
        case get.method: pending = id; return;
        case evaluate.method:
          // Both calls must be in flight on this socket. Answer the second one first.
          assert(Number.isInteger(pending));
          send(id, JSON.stringify({ result: { type: 'string', value: pageTitle } }));
          return send(pending, JSON.stringify(tab));
        case ax.method: return send(id, tree);
        case subscribe.method: return send(id, '{"tabId":7}');
        case body.method: return stream(id);
        default: assert.fail(request.method);
      }
    });
  });
  // Count UTF-8 bytes of the result values, excluding JSONL envelopes. For context,
  // count only the text blocks Pi sends back, including its Code Mode header.
  function verify(profile, result, paths) {
    assert(result.role === 'toolResult' && result.toolName === 'codemode' && !result.isError, JSON.stringify(result.content).slice(0, 500));
    const discovery = profile === 'discovery';
    assert.equal(connections, discovery ? 0 : 1);
    assert.deepEqual(requests, expected[profile] ?? [ax]);
    for (const path of paths) assert(!existsSync(path));
    assert(result.content.every(b => b.type === 'text'));
    const bytes = result.content.reduce((n, b) => n + Buffer.byteLength(b.text), 0);
    const output = result.content.at(-1).text;
    if (discovery) {
      assert.match(output, /tools\.browser\(/);
      assert.match(output, /debugger\.events/);
    } else if (profile === 'raw') {
      // Code Mode truncates the text. Check the preview and the complete spill.
      assert.match(output, /Warning: truncated output/);
      assert(output.includes(tree.slice(0, 1000)) && output.includes(tree.slice(-1000)));
      assert(bytes < resultBytes);
      const spill = session.messages.at(-2).details.fullOutputPath;
      assert(spill.startsWith(home + sep));
      assert(readFileSync(spill, 'utf8') === tree);
    } else {
      assert(bytes < 512);
      const value = JSON.parse(output);
      if (profile === 'tabs') assert.deepEqual(value, [tab.status, pageTitle]);
      if (profile === 'summary') assert.deepEqual(value, [count + 1, count / 8, `Order ${count - 8} — Zürich`]);
      if (profile === 'stress') {
        assert.equal(value.events.tabId, subscribe.tabId);
        assert.deepEqual(value.tab, tab);
      }
    }
    return bytes;
  }

  const samples = smoke ? 2 : 10;
  const rowFor = profile => ({ benchmark: 'browser', profile, node: process.version, sdk: VERSION,
    warm: 1, samples, promptToResultMs: [], toolTextBytes: [] });
  async function run(rows) {
    for (let round = 0; round <= samples; round++) {
      for (const row of round % 2 ? rows.toReversed() : rows) {
        const { profile } = row, code = scripts[profile];
        requests.length = connections = resultBytes = 0;
        const paths = [];
        function checkFile(path, chunks) {
          assert(path.startsWith(home + sep));
          paths.push(path);
          let remaining = readFileSync(path);
          for (const chunk of chunks) {
            assert(remaining.subarray(0, chunk.length).equals(chunk));
            remaining = remaining.subarray(chunk.length);
          }
          assert.equal(remaining.length, 0);
        }
        let elapsed, result, last, stall = 0;
        const sample = now => { stall = Math.max(stall, now - last - 5); last = now; };
        faux.setResponses([reply(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }), async ({ messages }) => {
          const end = performance.now();
          elapsed = end - start;
          clearInterval(timer);
          sample(end);
          result = messages.at(-1);
          // Browser removes the files at settlement. Verify after stopping both clocks.
          if ((profile === 'file' || profile === 'stress') && !result.isError) {
            const value = JSON.parse(result.content.at(-1).text);
            if (profile === 'file') checkFile(value.path, [Buffer.from(tree)]);
            else {
              checkFile(value.events.path, bursts);
              checkFile(value.body, [response]);
            }
          }
          return reply('done');
        }]);
        const start = last = performance.now();
        const timer = profile === 'stress' ? setInterval(() => sample(performance.now()), 5).unref() : undefined;
        await session.prompt(`Inspect orders ${round}: ${profile}`);
        // Faux turns verification failures into assistant errors. Check this turn, not the last text.
        const final = session.messages.at(-1);
        assert.equal(final.stopReason, 'stop', final.errorMessage);
        assert.equal(final.content.at(-1).text, 'done');
        const bytes = verify(profile, result, paths);
        if (!round) {
          row.calls = requests.length;
          row.resultBytes = resultBytes;
        } else {
          assert.equal(resultBytes, row.resultBytes);
          row.promptToResultMs.push(+elapsed.toFixed(3));
          row.toolTextBytes.push(bytes);
          row.maxStallMs?.push(+stall.toFixed(3));
        }
      }
    }
  }
  try {
    server.listen(path);
    await once(server, 'listening');
    await session.bindExtensions({ mode: 'tui', uiContext: runner.getUIContext(), onError: e => errors.push(e) });
    const rows = Object.keys(scripts).map(rowFor);
    await run(rows);

    // Prepare numbered JSONL and a 48 MiB UTF-8 body once, outside the timed prompts.
    const size = smoke ? 4096 : 32768;
    bursts = Array.from({ length: smoke ? 2 : 32 }, (_, i) => Buffer.from(Array.from({ length: size }, (_, j) =>
      `{"tabId":7,"method":"Network.dataReceived","params":{"requestId":"7.1","timestamp":${i * size + j},"dataLength":48,"encodedDataLength":48}}\n`).join('')));
    const events = size * bursts.length;
    response = Buffer.from(`{"body":"${'Zürich '.repeat(6 * events)}","base64Encoded":false}`);
    scripts.stress = `const events = await tools.browser(${JSON.stringify(subscribe)});
      const [tab, body] = await Promise.all([
        tools.browser(${JSON.stringify(get)}),
        tools.browser(${JSON.stringify({ ...body, file: true })})
      ]);
      return {tab, events, body:body.path}`;
    const stress = { ...rowFor('stress'), events,
      eventBytes: bursts.reduce((n, b) => n + b.length, 0), bodyResultBytes: response.length, maxStallMs: [] };
    await run([stress]);
    return [...rows, stress];
  } finally {
    server.close();
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
  }
}
