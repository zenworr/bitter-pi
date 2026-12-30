import { join } from 'node:path';
import { load } from './lib/load.ts';
import { answer, collect, results } from './lib/reply.ts';
import type { SDKScenario, SDKTools } from 'pi-extcheck/sdk';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const proofs = {
  remove: { id: 'missing-agents', root: 'A', phase: 'root' },
  swap: { id: 'wrong-skill', root: 'B', phase: 'catalog' },
  allow: { id: 'wrong-skill', root: 'A', phase: 'quiet' },
};
const skill = (name: string, owner: string) => `---\nname: ${name}\ndescription: guide for ${owner}\n---\nreceipt-${owner}`;
const file = (cwd: string, root: string) => join(cwd, root, 'guide', 'SKILL.md');

function open(t: SDKTools, root: string) {
  return t.open(root, async ({ agentDir, modelRuntime, cwd }) => {
    const selected = root === 'B' && t.proof === 'swap' ? 'A' : root;
    const { skills, diagnostics } = t.sdk.loadSkills({ cwd, agentDir, includeDefaults: false, skillPaths: [file(cwd, selected)] });
    t.check(!diagnostics.length && skills.length === 1, 'One host descriptor');
    const builtins = (dir: string) => [t.sdk.createReadToolDefinition(dir)];
    const app = (pi: ExtensionAPI) => {
      pi.on('resources_discover', () => ({ skillPaths: [join(cwd, 'unlisted', 'SKILL.md')] }));
      pi.registerTool({ name: 'host', label: 'Host', description: 'Host operation', parameters: { type: 'object', properties: {} },
        async execute() { return { content: [{ type: 'text', text: root }], details: {} }; } });
    };
    const profiles = {
      normal: {}, plain: { extensions: false }, quiet: { skills: root === 'A' && t.proof === 'allow' },
      blind: { tools: [] }, alone: { isolated: true },
    };
    const inputs = {
      agentDir, modelRuntime, skills, builtins, excludeTools: [], childExtensions: [app],
      settings: { maxConcurrent: 1, maxSubagentDepth: 1, rememberAgents: false, reportUsage: false },
      profiles: new Map(Object.entries(profiles).map(([name, options]) => [name, {
        name, prompt: name, description: name, inheritContext: false, ...options,
      }])),
    };
    const controllers = t.target ? [(await load(t, 'agents')).createAgents(inputs)] : [];
    skills[0].description = 'mutated';
    skills.length = 0;
    return { tools: ['read', 'agent_run', 'wait'], extensionFactories: controllers };
  });
}

export default {
  timeout: 30, proofs,
  files: () => ({
    'project/A/guide/SKILL.md': skill('guide', 'A'),
    'project/B/guide/SKILL.md': skill('guide', 'B'),
    'project/unlisted/SKILL.md': skill('unlisted', 'extension'),
    'project/.pi/skills/local/SKILL.md': skill('local', 'project'),
    'agent/skills/global/SKILL.md': skill('global', 'user'),
  }),
  model(req, t) {
    const { root, run, systemPrompt, tools } = req;
    const has = (name: string) => tools.some(tool => tool.name === name);
    const replies = results(req);
    const text = (index: number) => t.ai.contentText(replies[index].content);
    if (req.kind === 'main') {
      t.check(!has('job_run') && !systemPrompt.includes('<skills>'), 'Agents only; no child catalog in the root');
      if (!has('agent_run')) return 'No Agents';
      if (!replies.length) return t.call('agent_run', { subagent_type: run, prompt: run, description: run, notify: false });
      if (replies.length === 1) return collect(t, JSON.parse(text(0)).id);
      const [done] = JSON.parse(text(1)).results;
      if (done.state !== 'completed') throw Error(text(1));
      return done.result;
    }
    t.check(req.agent && systemPrompt.includes(`<active_agent name="${run}"`), `${root}: ${run} delegate`);
    const paths = [...systemPrompt.matchAll(/<location>(.*?)<\/location>/g)].map(match => match[1]);
    const visible = run === 'normal' || run === 'plain';
    const phase = visible ? 'catalog' : run;
    t.assert(has('read') === (run !== 'blind') && has('host') === !['plain', 'alone'].includes(run),
      { id: 'wrong-tools', root, phase }, tools.map(tool => tool.name).join());
    if (paths.length && has('read') && !replies.length) return t.call('read', { path: paths[0] });
    const body = replies.length ? text(0) : '';
    const expected = visible ? paths.length === 1 && paths[0] === file(t.project, root) &&
      systemPrompt.includes(`guide for ${root}`) && !systemPrompt.includes('receipt-') : !paths.length && !systemPrompt.includes('<skills>');
    if (root === 'B' && t.proof === 'swap' && body.includes('receipt-A')) t.injected();
    if (root === 'A' && t.proof === 'allow' && run === 'quiet' && body.includes('receipt-A')) t.injected();
    t.assert(expected, { id: 'wrong-skill', root, phase }, `${run}: ${paths}`);
    return body || 'no catalog';
  },
  async run(t) {
    const a = await open(t, 'A');
    async function check(host: typeof a, root: string, run: string) {
      await host.prompt(`Consult the guide as ${run}`, run);
      const text = answer(host);
      t.assert(text !== 'No Agents', { ...proofs.remove, root });
      if (text === 'No Agents') return false;
      const visible = run === 'normal' || run === 'plain';
      t.assert(visible ? text.includes(`receipt-${root}`) : text === 'no catalog',
        { id: 'wrong-skill', root, phase: visible ? 'catalog' : run }, text);
      return true;
    }
    if (!await check(a, 'A', 'normal')) return;
    const b = await open(t, 'B');
    await a.session.reload();
    for (const profile of ['plain', 'quiet', 'blind', 'alone']) {
      await Promise.all([check(a, 'A', profile), check(b, 'B', profile)]);
    }
    await a.close();
    await check(b, 'B', 'normal');
  },
} satisfies SDKScenario;
