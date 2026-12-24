import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '../..');

// Two Pi processes, each with a main session, a subagent and a job, share one scripted peer.
test('sessions, subagents and jobs operate one desktop concurrently', { timeout: 60000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bc-suite-'));
  const path = join(cwd, 'socket');
  const callers = ['a-main', 'a-agent', 'a-job', 'b-main', 'b-agent', 'b-job'];
  const connections = [], waiting = [], inputs = [];
  const server = createServer(socket => {
    const connection = { socket, methods: [], closed: once(socket, 'close') };
    connections.push(connection);
    socket.on('error', () => {});
    createInterface({ input: socket }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      connection.methods.push(method);
      const reply = result => socket.write(JSON.stringify({ id, result }) + '\n');
      if (method === 'input') {
        inputs.push(params.events[0].text);
        reply({ submitted: 1 });
      } else {
        // Nobody gets an answer until every caller is connected at the same time.
        waiting.push(() => reply('connected'));
        if (waiting.length === callers.length) for (const answer of waiting) answer();
      }
    });
  });
  t.after(() => {
    for (const { socket } of connections) socket.destroy();
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, 'listening');

  const operate = name => `
    const ping = await tools.computer({ method: 'ping' });
    const { submitted } = await tools.computer({ method: 'input', params: { events: [{ type: 'text', text: '${name}' }] } });
    return ping + submitted;`;
  writeFileSync(join(cwd, 'faux.ts'), `import { fauxProvider, fauxAssistantMessage as reply, fauxToolCall as call, contentText } from '@earendil-works/pi-ai';
    const operate = ${operate};
    const session = process.env.TEST_SESSION;
    const run = code => reply(call('codemode', { code }), { stopReason: 'toolUse' });
    const main = \`
      const agent = await tools.agent_run({ subagent_type: 'general-purpose', prompt: 'CHILD', description: 'operate', notify: false });
      const job = await tools.job_run({ code: \${JSON.stringify(operate(session + '-job'))} });
      const own = await (async () => { \${operate(session + '-main')} })();
      const { results } = await tools.wait({ completionOf: [agent.id, job.id] });
      return [own, results[0].result, results[1].output];\`;
    export default pi => {
      const faux = fauxProvider();
      // Parent and child share this queue, so choose each reply from its own transcript.
      const answer = ({ messages }) => {
        const last = messages.at(-1);
        if (last.role === 'toolResult') return reply(contentText(last.content));
        return run(JSON.stringify(messages.filter(m => m.role === 'user')).includes('CHILD') ? operate(session + '-agent') : main);
      };
      faux.setResponses(Array(4).fill(answer));
      pi.registerProvider(faux.provider);
    };`);
  const pi = session => {
    // Subagents and jobs load extensions from settings, not from the parent's -e flags.
    mkdirSync(join(cwd, session));
    writeFileSync(join(cwd, session, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'],
      packages: [{ source: root, extensions: ['agents', 'jobs', 'computer'].map(name => `extensions/${name}.ts`) }] }));
    const run = promisify(execFile)(process.execPath, [
      join(root, 'node_modules/.bin/pi'), '--offline', '--no-session', '--no-mcp', '-ns', '-np', '-nc',
      '-e', join(cwd, 'faux.ts'), '--provider', 'faux', '--model', 'faux-1', '--api-key', 'offline-test-only', '-p', 'MAIN',
    ], {
      cwd, timeout: 40000,
      env: { HOME: cwd, PATH: process.env.PATH, TMPDIR: cwd, PI_CODING_AGENT_DIR: join(cwd, session), PI_OFFLINE: '1',
        TEST_SESSION: session, BITTER_COMPUTER_SOCKET: path },
    });
    run.child.stdin.end();
    return run;
  };
  const answers = await Promise.all(['a', 'b'].map(pi));
  for (const { stdout } of answers) assert.equal(stdout.match(/connected1/g)?.length, 3, stdout);
  // Each input arrives exactly once.
  assert.deepEqual(inputs.toSorted(), callers.toSorted());
  // Each caller owns its connections, with input apart from everything else.
  assert.deepEqual(connections.map(c => c.methods.join()).sort(), [...callers.map(() => 'input'), ...callers.map(() => 'ping')]);
  await Promise.all(connections.map(c => c.closed));
});
