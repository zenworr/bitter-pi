import { deepStrictEqual } from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// A JavaScript job is acquiring a resource held by an agent. The agent's
// shutdown waits for that resource to be released. Pi runs shutdown hooks
// serially, so both peers need cancellation before either cleanup is joined.
const probe = String.raw`
  import { appendFileSync, readFileSync } from 'node:fs';
  import { basename } from 'node:path';
  import { setTimeout as delay } from 'node:timers/promises';
  export default function (pi) {
    const record = value => appendFileSync('release', value + '\n');
    const seen = text => readFileSync('release', 'utf8').includes(text);
    let owner;
    pi.registerTool({ name: 'hold', label: 'Hold', description: 'Hold the resource',
      parameters: { type: 'object', properties: {} },
      async execute(_, args, signal) {
        owner = 'agent';
        record('using agent');
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        record('stopped agent');
        return { content: [], details: {} };
      },
    });
    pi.on('session_start', async (_, ctx) => {
      // Only the JavaScript job has an in-memory session in this fixture.
      if (ctx.sessionManager.getSessionFile()) return;
      record('opening job');
      const deadline = Date.now() + 15000;
      while (!seen('stopped agent')) {
        if (Date.now() >= deadline) return record('agent did not stop');
        await delay(10);
      }
      owner = 'job';
      record('acquired job');
    });
    pi.on('session_shutdown', async () => {
      if (!owner) return;
      if (owner === 'agent') {
        const deadline = Date.now() + 1000;
        while (!seen('released job')) {
          if (Date.now() >= deadline) return record('job not released');
          await delay(10);
        }
      }
      record('released ' + owner);
    });
    // A tardy cancellation may still report 'cancelled' after the script ran.
    pi.on('tool_call', e => { if (owner === 'job') record('job called ' + e.toolName); });
    pi.on('before_agent_start', (event, ctx) => {
      if (ctx.mode === 'tui' && event.prompt === 'Start')
        record('first ' + basename(pi.getAllTools().find(tool => tool.name === 'wait').sourceInfo.path));
    });
    pi.events.on('bitter-pi:agents:end', e => record(e.state + ' ' + e.id));
    pi.events.on('bitter-pi:jobs:end', e => record(e.reason + ' ' + e.id));
  }`;

const worker = (prompt: string) => ({ subagent_type: 'general-purpose', prompt, description: prompt, notify: false });
let running = '', queued = '', job = '', requests = 0;
export default {
  session: 0,
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  files: () => ({ 'agent/subagents.json': JSON.stringify({ maxConcurrent: 1 }), 'agent/extensions/resource.ts': probe }),
  model({ agent, messages }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      requests++;
      t.check(text === 'Hold', 'unexpected worker request during reload');
      return t.call('hold', {});
    }
    if (last.role === 'user') return text === 'Start' ? t.call('agent_run', worker('Hold')) : t.call('processes', {});
    const data = JSON.parse(text);
    if (last.toolName === 'agent_run') {
      if (!running) {
        deepStrictEqual(data.state, 'running');
        running = data.id;
        return t.call('agent_run', worker('Backlog'));
      }
      deepStrictEqual(data.state, 'queued');
      queued = data.id;
      return t.call('job_run', { code: `await tools.write({ path: 'too-late', content: 'unexpected' })` });
    }
    if (last.toolName === 'job_run') {
      job = data.id;
      return 'Resource in use';
    }
    const rows = readFileSync(data.path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    for (const id of [running, queued]) {
      const row = rows.find(row => row.id === id);
      t.check(row?.state === 'stopped' && row.stopReason === 'session_end', 'lost stopped worker after reload');
    }
    t.check(data.freeSlots === 1 && !rows.some(row => row.id === job), 'reload kept a job or occupied slot');
    return 'Released';
  },
  async run(t) {
    const path = `${t.home}/agent/settings.json`, settings = JSON.parse(readFileSync(path, 'utf8'));
    const [source] = settings.packages;
    if (!source) return t.check(false, 'the package is not installed');
    const log = `${t.project}/release`, events = () => readFileSync(log, 'utf8').trim().split('\n');
    for (const order of [['agents', 'jobs'], ['jobs', 'agents']]) {
      writeFileSync(path, JSON.stringify({ ...settings, packages: [], extensions: order.map(name => `${source}/extensions/${name}.ts`) }));
      await t.prompt('/reload');
      running = queued = job = '';
      requests = 0;
      writeFileSync(log, '');
      await t.prompt('Start');
      t.check(running && queued && job && running !== queued, 'missing launch receipts');
      const deadline = Date.now() + 10000;
      while (events().length < 3 && Date.now() < deadline) await t.sleep(20);
      const before = [`first ${order[0]}.ts`, 'using agent', 'opening job'];
      deepStrictEqual(events().sort(), before.sort(), 'registration order or missing live work');
      await t.prompt('/reload');
      deepStrictEqual(events().sort(), [...before, 'stopped agent', 'acquired job', 'released agent', 'released job',
        `stopped ${running}`, `stopped ${queued}`, `cancelled ${job}`].sort(), 'reload did not stop both peers before joining cleanup');
      t.check(!existsSync(`${t.project}/too-late`), 'job ran after cancellation during startup');
      await t.prompt('Check released resources');
      deepStrictEqual(requests, 1, 'queued worker ran across reload');
    }
  },
} satisfies Scenario;
