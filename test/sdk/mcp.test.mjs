import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createCodemodeExtension, createMcpExtension } from '@earendil-works/pi-coding-agent';
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing';
import { call, launch, open, wait, workspace } from './fixture.mjs';

const echo = 'mcp__fast__echo', secret = 'mcp__fast__secret', hostVeto = 'mcp__slow__secret';
const disallowedTools = [secret, 'mcp__slow__admin'], forbidden = [...disallowedTools, hostVeto];
const inputSchema = { type: 'object', properties: { stage: { type: 'string' } }, required: ['stage'] };
const servers = ['fast', 'slow'].map(name => ({ name, source: 'memory', scope: 'extension',
  config: { command: 'in-memory', exposure: name === 'fast' ? 'direct' : 'codemode' } }));

// Hold the indirect catalog, including both vetoed names, until after
// job acceptance: the lead can't have passed these tools in its callable list.
test('late MCP tools keep direct and pending access, profile and host vetoes through agent → job → agent', { timeout: 45000 }, async t => {
  const cwd = workspace(), release = Promise.withResolvers(), effects = [], pending = [];
  const used = new Set(), connected = new Set();
  t.signal.addEventListener('abort', () => release.resolve());
  const mcp = createMcpExtension({
    logPath: join(cwd, 'mcp.log'), loadConfig: () => ({ errors: [], servers }),
    createTransport({ name }) {
      const { client, server } = createInMemoryTransportPair();
      connected.add(server);
      server.onClose(() => connected.delete(server));
      server.onMessage(async ({ method, params, id }) => {
        if (id === undefined) return;
        let result;
        if (method === 'initialize') result = { protocolVersion: params.protocolVersion,
          serverInfo: { name, version: '1' }, capabilities: { tools: {} } };
        if (method === 'tools/list') {
          if (name === 'slow') await release.promise;
          const names = name === 'slow' ? ['echo', 'secret', 'admin'] : ['echo', 'secret'];
          result = { tools: names.map(name => ({ name, inputSchema })) };
        }
        if (method === 'tools/call') {
          const text = `${name}:${params.name}:${params.arguments.stage}`;
          used.add(server);
          effects.push(text);
          result = { content: [{ type: 'text', text }] };
        }
        if (connected.has(server)) await server.send({ jsonrpc: '2.0', id, result });
      });
      void server.start();
      return client;
    },
  });
  function permissions(pi) {
    pi.on('tool_call', ({ toolName, input }) => {
      if (toolName === 'job_run') pending.push(...pi.getPendingNamespaces().map(p => p.namespace.name));
      if (toolName === 'mcp__slow__echo' && input.stage === 'blocked') return { block: true, reason: 'host refused echo' };
    });
  }
  const probe = stage => `
    for (const name of ${JSON.stringify(forbidden)}) {
      try { await tools[name]({stage:'${stage}'}); } catch (e) { text('${stage}:' + String(e)); }
    }
    try { await tools.mcp__slow__echo({stage:'blocked'}); } catch (e) { text('${stage}:' + String(e)); }
    text((await tools.mcp__slow__echo({stage:'${stage}'})).content[0].text);`;
  const code = `${probe('job')}
    text((await tools.mcp__fast__echo({stage:'job'})).content[0].text);
    const child = await tools.agent_run(${JSON.stringify(launch('leaf'))});
    return (await tools.wait({completionOf:child.id})).results[0].result;`;
  const { prompt, close, requests } = await open(t, {
    cwd, codemode: true, extensions: [createCodemodeExtension({ models: false }), mcp, permissions],
    excludeTools: [hostVeto], profiles: {
      lead: { allowedSubagents: ['leaf'], disallowedTools }, leaf: { disallowedTools },
    },
    respond({ stage, results }) {
      if (results.wait) {
        const [done] = JSON.parse(results.wait).results;
        assert.equal(done.reason ?? done.state, 'completed', results.wait);
        return stage === 'root' ? done.result : done.output;
      }
      if (results.agent_run) return wait(results.agent_run);
      if (results.job_run) { release.resolve(); return wait(results.job_run); }
      if (results.codemode) return results.codemode;
      const next = stage === 'root' ? call('agent_run', launch('lead')) : stage === 'lead' ? call('job_run', { code }) :
        call('codemode', { code: probe('leaf') });
      return [call(echo, { stage }), call(secret, { stage }), next];
    },
  });
  const answer = await prompt();
  await close();
  assert.deepEqual(pending, ['mcp__slow']);
  assert.deepEqual(effects.sort(), ['fast:echo:job', 'fast:echo:lead', 'fast:echo:leaf', 'fast:echo:root',
    'fast:secret:root', 'slow:echo:job', 'slow:echo:leaf']);
  assert.equal(used.size, 6); // Fresh fast connections in all four sessions; slow in the job and leaf.
  assert.equal(connected.size, 0);
  for (const stage of ['root', 'lead', 'leaf']) {
    const rows = requests.filter(r => r.stage === stage);
    assert.ok(rows.length, answer);
    for (const { tools } of rows) assert.deepEqual(tools.filter(n => n.startsWith('mcp__')).sort(),
      stage === 'root' ? [echo, secret] : [echo]);
    const { results } = rows.at(-1);
    assert.equal(results[echo], `fast:echo:${stage}`);
    assert.equal(results[secret], stage === 'root' ? 'fast:secret:root' : `Tool ${secret} not found`);
  }
  assert.match(answer, /fast:echo:job/);
  for (const stage of ['job', 'leaf']) {
    assert.ok(answer.includes(`slow:echo:${stage}`), answer);
    assert.match(answer, new RegExp(`${stage}:.*host refused echo`));
    for (const veto of forbidden) assert.match(answer, new RegExp(`${stage}:.*${veto} does not exist`));
  }
});
