import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import test from 'node:test';
import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { devices } from '../computer/devices.mjs';
import { call, entry, launch, open, wait, workspace } from './fixture.mjs';

const { createArchive } = await entry('archive');
const { createBrowser } = await entry('browser');
const { createComputer } = await entry('computer');
const { default: store } = await entry('store');

// Both roots have the same cwd, session key, operation names and provider/model ID.
// Only the application implementations, data sources and destinations distinguish them.
async function owner(t, cwd, name, barrier) {
  const helper = await devices(t, cwd, name);
  const pi = join(cwd, name, 'sessions'), cache = join(cwd, name, 'cache');
  mkdirSync(pi, { recursive: true });
  writeFileSync(join(pi, 'same.jsonl'), [
    { type: 'session', id: 'same' },
    { type: 'message', id: 'u', message: { role: 'user', content: `index-${name}` } },
    { type: 'message', id: 'a', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'c', name: 'probe', arguments: { proof: `detail-${name}` } },
    ] } },
  ].map(row => JSON.stringify(row) + '\n').join(''));
  const effects = [], paths = [], readers = [];
  function builtins() {
    const read = { name: 'read', label: 'Read', description: 'Read host data',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      async execute(_, { path }) {
        readers.push(read);
        return { content: [{ type: 'text', text: `${name}:${path}` }], details: {} };
      } };
    return [read];
  }
  function host(api) {
    api.registerTool({
      name: 'inspect_rows', label: 'Inspect', description: 'Read one scoped export', exposure: 'codemode',
      outputSchema: { type: 'array', items: { type: 'string' } },
      parameters: { type: 'object', properties: { path: { type: 'string' }, stage: { type: 'string' } } },
      async execute(_, { path, stage }, _signal, _update, ctx) {
        assert.equal(dirname(dirname(path)), cache);
        paths.push(path);
        const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        effects.push({ stage, session: ctx.sessionManager.getSessionId() });
        const values = rows.map(r => r.text ?? r.arguments.proof);
        return { content: [{ type: 'text', text: JSON.stringify(values) }], structuredContent: values, details: {} };
      },
    });
  }
  const probe = stage => `
    const browser = await tools.browser({method:'tabs.query', params:[{}]});
    const computer = await tools.computer({method:'capabilities'});
    const {path} = await tools.archive(${stage === 'root' ? '{}' : JSON.stringify({ session: `${hostname()}:pi:same` })});
    const rows = await tools.inspect_rows({path, stage:'${stage}'});
    const store = await tools.store_keys({});`;
  const code = `${probe('job')}
    const read = await tools.read({path:'job'});
    const child = await tools.agent_run(${JSON.stringify(launch('leaf'))});
    const [leaf] = (await tools.wait({completionOf:child.id, timeout_ms:10000})).results;
    return {read, browser, computer, rows, store, child, leaf};`;
  const slots = name === 'A' ? 2 : 3;
  const root = await open(t, {
    cwd, name, agentDir: join(cwd, name), settings: { maxConcurrent: slots }, codemode: true,
    extensions: [createBrowser(helper.browser), createComputer(helper.computer), createArchive({ pi, flat: true, cache }),
      store, host, createCodemodeExtension({ models: false })],
    builtins, selected: name === 'A' ? [] : ['read'], excludeTools: ['history'],
    profiles: {
      lead: { allowedSubagents: ['leaf'], ...(name === 'A' && { tools: ['read'] }) },
      leaf: name === 'A' ? {} : { tools: [] },
    },
    async respond({ stage, results }) {
      if (!results.codemode) {
        if (stage === 'leaf') await barrier(name);
        return [call('codemode', { code: `${probe(stage)}\nreturn {browser, computer, rows, store};` }),
          call('read', { path: stage }), call('history', {}),
          ...(stage === 'root' ? [call('agent_run', launch('lead'))] : stage === 'lead' ? [call('job_run', { code })] : [])];
      }
      if (stage === 'leaf') return results.codemode;
      if (!results.wait) return wait(results.agent_run ?? results.job_run);
      const [done] = JSON.parse(results.wait).results;
      assert.equal(done.reason ?? done.state, 'completed', results.wait);
      return stage === 'root' ? done.result : done.output;
    },
  });
  assert.equal(helper.sockets.size, 0);
  const output = text => JSON.parse(text.split(/Output:\n+/).at(-1));
  function verify(stage, observed) {
    assert.deepEqual(observed.browser, { owner: name, method: 'tabs.query' });
    assert.deepEqual(observed.computer, { owner: name, method: 'capabilities' });
    assert.deepEqual(observed.rows, stage === 'root' ? [`index-${name}`] : [`index-${name}`, `detail-${name}`]);
    assert.deepEqual(observed.store, []);
  }
  const result = output(await root.prompt());
  verify('job', result);
  assert.equal(result.read, `${name}:job`);
  assert.equal(result.child.slotLimit, slots);
  assert.equal(result.child.depth, 2);
  assert.equal(result.leaf.state, 'completed');
  assert.equal(result.leaf.parentId, JSON.parse(root.requests.find(r => r.results.job_run).results.job_run).id);
  verify('leaf', output(result.leaf.result));
  for (const stage of ['root', 'lead', 'leaf']) {
    const canRead = name === 'A' ? stage !== 'root' : stage !== 'leaf';
    const rows = root.requests.filter(r => r.stage === stage);
    assert.ok(rows.length, `Missing ${name} ${stage} request`);
    for (const { tools } of rows) {
      assert.equal(tools.includes('read'), canRead);
      assert.ok(tools.includes('codemode'));
      const absent = ['bash', 'powershell', 'write', 'edit', 'ls', 'grep', 'find', 'history', 'store_keys', 'inspect_rows'];
      assert.deepEqual(tools.filter(n => absent.includes(n)), []);
    }
    const { results } = rows.at(-1);
    verify(stage, output(results.codemode));
    assert.equal(results.history, 'Tool history not found');
    assert.equal(results.read, canRead ? `${name}:${stage}` : 'Tool read not found');
  }
  assert.equal(root.events.length, 6);
  assert.ok(root.events.every(e => e.sessionId === root.session.sessionManager.getSessionId()));
  assert.deepEqual(effects.map(e => e.stage).sort(), ['job', 'lead', 'leaf', 'root']);
  assert.equal(new Set(effects.map(e => e.session)).size, 4);
  assert.equal(readers.length, 3);
  assert.equal(new Set(readers).size, 3);
  for (const device of ['browser', 'computer']) {
    const clients = helper.requests.filter(r => r.device === device).map(r => r.client.name);
    assert.deepEqual(clients.sort(), ['Job', 'Pi', 'lead', 'leaf'], `Unexpected ${device} traffic at ${name}`);
  }
  await root.close();
  await t.waitFor(() => assert.equal(helper.sockets.size, 0));
  assert.ok(paths.every(path => !existsSync(path)));
}

test('concurrent SDK roots keep their readers, scoped archives and device destinations through agent → job → agent',
  { timeout: 45000 }, async t => {
    const cwd = workspace(), leaves = new Set(), both = Promise.withResolvers();
    const priorLimit = process.env.PI_CODEMODE_MAX_WORKERS;
    let overlappingLimit;
    t.signal.addEventListener('abort', () => both.resolve());
    writeFileSync(join(cwd, 'job'), 'unwanted local reader');
    function barrier(name) {
      leaves.add(name);
      if (leaves.size === 2) {
        overlappingLimit = process.env.PI_CODEMODE_MAX_WORKERS;
        both.resolve();
      }
      return both.promise;
    }
    const runs = await Promise.allSettled(['A', 'B'].map(name => owner(t, cwd, name, barrier).finally(both.resolve)));
    for (const run of runs) if (run.status === 'rejected') throw run.reason;
    // Maximum configured capacity (3), a foreground worker and two live scripts.
    assert.equal(overlappingLimit, priorLimit ?? '6');
    assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, priorLimit);
  });
