import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// Another extension follows Bitter Pi's public events through ordinary turns,
// real work, a compaction, a reload that stops running tasks and a restart.
const agent = (prompt: string) => ({ subagent_type: 'general-purpose', prompt, description: prompt, notify: false });
const work = (root: string) => `
  const history = await tools.history({});
  await tools.history({ id: 'missing' }).then(() => { throw Error('unexpected export'); }, () => {});
  const archive = await tools.archive({});
  store('note', 1);
  await tools.store_keys({});
  const agent = await tools.agent_run(${JSON.stringify({ ...agent('Inspect ' + root), inherit_context: true })});
  const [child] = (await tools.wait({ completionOf: agent.id })).results;
  if (child.result !== 'Checked') throw Error('missing child result');
  const job = await tools.job_run({ command: 'exit 3' });
  const [bash] = (await tools.wait({ completionOf: job.id })).results;
  if (bash.exitCode !== 3) throw Error('unexpected exit');
  return 'counts:' + JSON.stringify([history.count, archive.count]);`;
const summary = 'Synthetic summary';
let counts: number[] = [];
let root = '', reference = false;
const exportsByChild: { sessionId: string; count: number }[] = [];

export default {
  session: 0,
  pi: {
    settings: { defaultTools: ['+codemode'], compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 256 } },
    extensions: ['builtin:codemode', 'lib/event-probe.ts', '../test/events/consumer.ts'],
    env: { BITTER_EVENTS_FILE: '$PROJECT/events.jsonl', BITTER_COMPUTER_SOCKET: '$PROJECT/offline.sock' },
  },
  // Both subscribers in the JavaScript job see failure and recovery. The root sees only the job.
  // Throwing observers are covered by test/jobs/program.test.mjs: extcheck flags even expected throws.
  files: () => ({
    'agent/extensions/observer.ts': String.raw`
      import { appendFileSync } from 'node:fs';
      export default function (pi) {
        let role, subscriber;
        const record = (event, data) => appendFileSync('deliveries.jsonl',
          JSON.stringify({ role, subscriber, event, data }) + '\n');
        pi.on('session_start', (_, ctx) => {
          subscriber = ctx.sessionManager.getSessionId();
          role = ctx.mode === 'tui' ? 'root' : 'agent';
        });
        // In this fixture only the JavaScript job runs Code Mode outside the TUI.
        pi.on('tool_call', ({ toolName }) => {
          if (role === 'agent' && toolName === 'codemode') {
            role = 'job';
            record('script');
          }
        });
        // No sessionId filter: even a correctly tagged event on a foreign bus is a bug.
        pi.events.on('bitter-pi:history:exported', data => record('history', data));
        for (const listener of ['first', 'second'])
          pi.events.on('bitter-pi:computer:used', data => record(listener, data));
      }`,
  }),
  async model({ kind, messages, sessionId }, t) {
    const last = latest(messages), text = contentText(last.content), user = last.role === 'user';
    if (kind === 'other') return summary;
    if (kind === 'agent') {
      if (text === 'Block') await t.until('reloaded');
      if (last.toolName === 'history') {
        const { count } = JSON.parse(text);
        t.check(!last.isError && count > 0 && sessionId !== root, 'child transcript export');
        exportsByChild.push({ sessionId, count });
      }
      const id = user && /Inspect (\S+)$/.exec(text)?.[1];
      return id ? t.call('history', { id }) : 'Checked';
    }
    root = sessionId;
    if (user) reference = text === 'Reference';
    if (user && reference) return t.call('job_run', {
      code: `
        await tools.computer({ method: 'ping' }).then(() => { throw Error('unexpected connection'); }, () => {});
        return (await tools.computer({ method: 'schema' })).protocol.endsWith('/protocol.md') ? 'checked' : 'missing';`,
    });
    if (reference && last.toolName === 'job_run') return t.call('wait', { completionOf: JSON.parse(text).id });
    if (last.toolName === 'wait') {
      const [row] = JSON.parse(text).results;
      t.check(row.reason === 'completed' && row.output.trim().endsWith('checked'), 'job did not recover');
    }
    if (last.toolName === 'codemode') {
      t.check(!last.isError && text.includes('counts:'), 'script failed');
      counts = JSON.parse(text.split('counts:').at(-1)!);
    }
    if (user && text === 'Work') return t.call('codemode', { code: work(root) });
    if (user && text.startsWith('Compact now')) return t.call('compact', {});
    if (user && text === 'Leave running') return [t.call('agent_run', agent('Block')), t.call('job_run', { command: 'exec sleep 60' })];
    return 'Done';
  },
  run: [async t => {
    await t.prompt('Hello');
    deepStrictEqual(take(t.project), ['system:prepared apply']);
    await t.prompt('Hello again');
    deepStrictEqual(take(t.project), [], 'an ordinary turn');

    const probe = () => readFileSync(`${t.project}/probe.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    await t.prompt('Reference');
    deepStrictEqual(take(t.project), ['jobs:start javascript', 'jobs:end completed null']);
    const deliveries = () => readFileSync(`${t.project}/deliveries.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const job = deliveries()[0].subscriber;
    t.check(job && job !== root, 'a separate JavaScript job session');
    const expected: { role: string; subscriber: string; event: string; data?: object }[] = [
      { role: 'job', subscriber: job, event: 'script' },
      ...[['ping', 'error'], ['schema', 'ok']].flatMap(([action, outcome]) => ['first', 'second'].map(event => ({
        role: 'job', subscriber: job, event, data: { sessionId: job, action, outcome },
      }))),
    ];
    deepStrictEqual(deliveries(), expected, 'job listeners missed a failure or recovery');

    function checkHistory(index: number) {
      deepStrictEqual(exportsByChild.length, index + 1);
      const child = exportsByChild[index];
      expected.push(
        { role: 'root', subscriber: root, event: 'history', data: { sessionId: root, source: 'current', count: counts[0] } },
        { role: 'agent', subscriber: child.sessionId, event: 'history', data: { ...child, source: 'agent' } },
      );
      deepStrictEqual(deliveries(), expected, 'History must reach only the exporting session');
    }

    const exercise = (keys: number) => [
      `history:exported current ${counts[0]}`, `archive:exported index ${counts[1]}`, `store:listed ${keys}`,
      'agents:start running', 'agents:end completed', 'agents:idle', 'jobs:start bash', 'jobs:end exit 3',
    ];
    await t.prompt('Work');
    deepStrictEqual(take(t.project), exercise(0), 'a script lists what was committed before it');
    checkHistory(0);

    await t.prompt('Compact now. ' + 'Recent evidence. '.repeat(100));
    deepStrictEqual(take(t.project), ['workflow:start', 'workflow:end', 'session:continuation success'],
      'compact must release the workflow before reporting its outcome');

    await t.prompt('Leave running');
    await t.arrived('reloaded');
    deepStrictEqual(take(t.project), ['agents:start running', 'jobs:start bash']);
    await t.prompt('/observe-work');
    const running = { sessionId: root, running: true, busy: true };
    const replies = probe();
    t.check([0, 1].includes(replies[1][0].visibleCount), 'one job is active');
    deepStrictEqual(replies, [[running], [{ ...running, visibleCount: replies[1][0].visibleCount }],
      [{ sessionId: root, continuing: false }], [], [], []], 'late subscription and foreign session');
    await t.prompt('/reload');
    t.signal('reloaded');
    const stopped = take(t.project).sort();
    deepStrictEqual(probe().slice(replies.length).sort(), ['agents:end', 'jobs:end']);
    deepStrictEqual(stopped, ['agents:end stopped', 'jobs:end cancelled null'], 'work stopped by a reload');

    // One subscriber and one sender remain. Earlier events are not repeated.
    await t.prompt('Hello');
    deepStrictEqual(take(t.project), ['system:prepared apply']);
    await t.prompt('Work');
    deepStrictEqual(take(t.project), exercise(1));
    checkHistory(1);
    deepStrictEqual(probe().length, replies.length + 2, 'old subscriber survived reload');
    deepStrictEqual(ids.size, 0);
  }, async t => {
    offset = rows(t.project).length;
    await t.prompt('Hello');
    deepStrictEqual(take(t.project), ['system:prepared apply'], 'after a restart');
  }],
} satisfies Scenario;

let offset = 0;
const ids = new Map<string, string>();
function rows(project: string): { event: string; data: any }[] {
  const file = `${project}/events.jsonl`;
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}

// Consecutive snapshots can be combined or repeated. events-load checks their final state.
function take(project: string) {
  const added = rows(project).slice(offset);
  offset += added.length;
  const own = added.filter(row => row.data.sessionId === root);
  const names: string[] = [];
  for (const { event, data } of own) {
    const name = event.replace('bitter-pi:', '');
    if (name === 'jobs:changed') continue;
    if (/:(start|end)$/.test(name)) {
      if (name.startsWith('workflow:')) {
        deepStrictEqual(Object.keys(data).sort(), ['id', 'sessionId']);
        deepStrictEqual(typeof data.id === 'string' && data.id.length > 0, true, 'missing workflow ID');
      } else deepStrictEqual(data.parentId, root);
      if (name.endsWith('start')) {
        deepStrictEqual(ids.has(data.id), false);
        ids.set(data.id, name);
      } else {
        deepStrictEqual(ids.get(data.id), name.replace(':end', ':start'), 'an end without its start');
        ids.delete(data.id);
      }
    }
    if (name.endsWith(':exported')) deepStrictEqual(data.count > 0, true, name);
    const detail = {
      'system:prepared': data.policy, 'store:listed': data.count, 'session:continuation': data.outcome,
      'agents:start': data.state, 'agents:end': data.state, 'jobs:start': data.kind, 'jobs:end': `${data.reason} ${data.exitCode}`,
    }[name] ?? (name.endsWith(':exported') ? `${data.source} ${data.count}` : undefined);
    names.push(detail === undefined ? name : `${name} ${detail}`);
  }
  return names;
}
