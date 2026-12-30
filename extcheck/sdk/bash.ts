import { readFileSync } from 'node:fs';
import { load } from './lib/load.ts';
import { answer, collect, results } from './lib/reply.ts';
import type { SDKScenario, SDKTools } from 'pi-extcheck/sdk';

// Jobs alone, with Bash (A), Bash + Code Mode (B), or Code Mode alone (C).
const proofs = {
  remove: { id: 'missing-jobs', root: 'A', phase: 'open' },
  inherit: { id: 'wrong-output', root: 'B', phase: 'finish' },
  grant: { id: 'unexpected-shell', root: 'C', phase: 'denied' },
};
const ids = new Map<string, string>();
const ended = new Map<string, string>();
const command = `printf '%s:%s:%s:' "$SCOPE" "\${AMBIENT-unset}" "$PATH"
IFS= read -r line && printf '<%s>' "$line"
IFS= read -r tail || printf '<%s>' "$tail"
exit 17`;

function open(t: SDKTools, root: string) {
  return t.open(root, async ({ agentDir }) => {
    const env = { PATH: '/bin:/usr/bin', SCOPE: root,
      ...(root === 'B' && t.proof === 'inherit' && { AMBIENT: process.env.AMBIENT }) };
    const extensions = root === 'A' ? [] : [t.sdk.createCodemodeExtension({ models: false })];
    if (t.target) extensions.push((await load(t, 'jobs')).createJobs({
      agentDir, builtins: () => [], childExtensions: [], excludeTools: [], settings: { maxConcurrent: 1 },
      localBash: root === 'C' && t.proof !== 'grant' ? undefined : env,
    }));
    env.SCOPE = 'mutated'; // Only the grant at registration should reach Bash.
    extensions.push(pi => {
      pi.events.on('bitter-pi:jobs:end', event => {
        const { id, reason } = event as { id: string; reason: string };
        ended.set(id, reason);
      });
    });
    return { noTools: 'builtin', tools: ['job_run', 'processes', 'send', 'wait', 'codemode'], extensionFactories: extensions };
  });
}

export default {
  timeout: 30, proofs,
  model(req, t) {
    const { run, root, tools } = req;
    const replies = results(req);
    const text = (index: number) => t.ai.contentText(replies[index].content);
    const schema = tools.find(tool => tool.name === 'job_run')?.parameters.properties;
    t.check(!tools.some(tool => ['bash', 'agent_run'].includes(tool.name)), 'No direct Bash or Agents');
    if (run === 'denied') {
      if (!replies.length) return t.call('job_run', { command: 'printf unexpected' }, { mayFail: true });
      if (!replies[0].isError && replies.length === 1) return collect(t, JSON.parse(text(0)).id);
      if (t.proof === 'grant' && replies.length === 2 && JSON.parse(text(1)).results[0].output === 'unexpected') t.injected();
      t.assert(schema?.code && !schema.command && !schema.stdin && replies[0].isError, proofs.grant, text(0));
      return 'checked';
    }
    if (run === 'foreign') {
      if (!replies.length) return t.call('send', { to: ids.get('A'), input: 'foreign' }, { mayFail: true });
      t.assert(replies[0].isError, { id: 'cross-root-write', root, phase: run }, text(0));
      return 'checked';
    }
    if (run === 'finish') {
      const to = ids.get(root)!;
      const chunks = [`${root} π`, ' \\x\nno newline', null];
      if (replies.length < chunks.length) return t.call('send', { to, input: chunks[replies.length] });
      if (replies.length === chunks.length) return collect(t, to);
      const [job] = JSON.parse(text(3)).results;
      if (t.proof === 'inherit' && root === 'B' && job.output.startsWith('B:ambient:')) t.injected();
      t.assert(job.id === to && job.reason === 'exit' && job.exitCode === 17 && ended.get(to) === 'exit' &&
        job.output === `${root}:unset:/bin:/usr/bin:<${root} π \\x><no newline>`, { ...proofs.inherit, root }, text(3));
      return job.output;
    }
    if (!schema) return 'No Jobs';
    if (!replies.length) {
      t.assert(schema.command && schema.stdin && !!schema.code === (root === 'B'), { id: 'wrong-schema', root, phase: run });
      return t.call('job_run', { command, stdin: true });
    }
    const { id } = JSON.parse(text(0));
    if (replies.length === 1) return t.call('processes', {});
    const { path, self } = JSON.parse(text(1));
    const rows = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const live = rows.filter(row => row.kind === 'bash' && row.accepts === 'stdin');
    t.assert(rows[0].id === self && !rows[0].socket && rows.slice(1).every(row => row.parentId === self) &&
      live.length === 1 && live[0].id === id, { id: 'wrong-roster', root, phase: run }, JSON.stringify(rows));
    ids.set(root, id);
    return id;
  },
  async run(t) {
    process.env.AMBIENT = 'ambient';
    const a = await open(t, 'A');
    await a.prompt('Open a pipe', 'open');
    t.assert(answer(a) === ids.get('A'), proofs.remove);
    if (!ids.has('A')) return;
    const [b, c] = await Promise.all([open(t, 'B'), open(t, 'C')]);
    await b.prompt('Open a pipe', 'open');
    t.check(answer(b) === ids.get('B') && ids.get('A') !== ids.get('B'), 'Two live pipes');
    await c.prompt('Try a command', 'denied');
    await c.prompt('Try writing to A', 'foreign');
    await Promise.all([a, b].map(root => root.prompt('Write, close stdin and collect', 'finish')));
    answer(a); answer(b);
    await a.prompt('Open another pipe', 'retire');
    const held = answer(a);
    await a.close();
    t.assert(ended.get(held) === 'cancelled', { id: 'live-after-disposal', root: 'A', phase: 'retire' }, held);
  },
} satisfies SDKScenario;
