// node benchmarks/browser.mjs [--smoke]   (Node 24, POSIX)
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, Server, Socket } from 'node:net';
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

  let connections = 0, resultBytes = 0;
  const requests = [], ids = new Set();
  const server = createServer(socket => {
    connections++;
    function send(id, json) {
      resultBytes += Buffer.byteLength(json);
      socket.write(`{"id":${id},"result":${json}}\n`);
    }
    let pending;
    createInterface({ input: socket }).on('line', line => {
      const { id, ...request } = JSON.parse(line);
      assert(Number.isInteger(id) && !ids.has(id));
      ids.add(id);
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
        default: assert.fail(request.method);
      }
    });
  });
  // Count UTF-8 bytes of the result values, excluding JSONL envelopes. For context,
  // count only the text blocks Pi sends back, including its Code Mode header.
  function verify(profile, result, file) {
    assert(result.role === 'toolResult' && result.toolName === 'codemode' && !result.isError, JSON.stringify(result.content).slice(0, 500));
    const discovery = profile === 'discovery';
    assert.equal(connections, discovery ? 0 : 1);
    assert.deepEqual(requests, discovery ? [] : profile === 'tabs' ? [query, get, evaluate] : [ax]);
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
      if (profile === 'file') {
        assert(file === tree);
        assert(!existsSync(value.path));
      }
    }
    return bytes;
  }

  const profiles = Object.keys(scripts), samples = smoke ? 2 : 10;
  const rows = profiles.map(profile => ({ benchmark: 'browser', profile, node: process.version, sdk: VERSION,
    warm: 1, samples, promptToResultMs: [], toolTextBytes: [] }));
  try {
    server.listen(path);
    await once(server, 'listening');
    await session.bindExtensions({ mode: 'tui', uiContext: runner.getUIContext(), onError: e => errors.push(e) });
    for (let round = 0; round <= samples; round++) {
      for (const row of round % 2 ? rows.toReversed() : rows) {
        const { profile } = row, code = scripts[profile];
        requests.length = connections = resultBytes = 0;
        let elapsed, result, file;
        faux.setResponses([reply(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }), async ({ messages }) => {
          elapsed = performance.now() - start;
          result = messages.at(-1);
          // Browser removes the file at settlement. Read it after stopping the clock.
          if (profile === 'file' && !result.isError) {
            const { path } = JSON.parse(result.content.at(-1).text);
            assert(path.startsWith(home + sep));
            file = readFileSync(path, 'utf8');
          }
          return reply('done');
        }]);
        const start = performance.now();
        await session.prompt(`Inspect orders ${round}: ${profile}`);
        assert.equal(session.getLastAssistantText(), 'done');
        const bytes = verify(profile, result, file);
        if (!round) {
          row.calls = requests.length;
          row.resultBytes = resultBytes;
        } else {
          assert.equal(resultBytes, row.resultBytes);
          row.promptToResultMs.push(+elapsed.toFixed(3));
          row.toolTextBytes.push(bytes);
        }
      }
    }
    return rows;
  } finally {
    server.close();
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
  }
}
