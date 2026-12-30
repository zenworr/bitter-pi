import { load } from './lib/load.ts';
import { answer, results } from './lib/reply.ts';
import type { SDKRoot, SDKScenario, SDKTools } from 'pi-extcheck/sdk';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// B is an independent SDK conversation opened *inside* the startup of A's
// delegate. Neither the asynchronous origin nor the shared cwd makes it a child.
const peer = Promise.withResolvers<SDKRoot>();
const leaves = new Set<string>(), together = Promise.withResolvers<void>();
const effects: string[] = [];
const filter = { id: 'inner-effect', root: 'B', phase: 'leaf' };
const outer = `
  const {id} = await tools.agent_run({subagent_type:'leaf', prompt:'go', description:'go', notify:false});
  const {results:[done]} = await tools.wait({completionOf:id});
  if (done.state !== 'completed') throw Error(JSON.stringify(done));
  return done.result;`;

function open(t: SDKTools, root: string): Promise<SDKRoot> {
  return t.open(root, async ({ agentDir, modelRuntime }) => {
    const driver = t.sdk.createCodemodeExtension({ models: false });
    const host = (pi: ExtensionAPI) => pi.registerTool({
      name: 'mark', label: 'Mark', description: 'Record an effect', parameters: { type: 'object', properties: {} },
      async execute() {
        effects.push(root);
        return { content: [{ type: 'text', text: `internal-${root}` }], details: {} };
      },
    });
    const init = (pi: ExtensionAPI) => {
      // A nested tool call must pass through Pi's result filter too.
      if (!(root === 'B' && t.proof === 'unfilter')) pi.on('tool_result', event => {
        if (event.toolName !== 'mark') return;
        const text = t.ai.contentText(event.content).replace('internal-', 'did-');
        return { content: [{ type: 'text', text }] };
      });
      if (root === 'A') pi.on('session_start', async () => { peer.resolve(await open(t, 'B')); });
    };
    const inputs = {
      agentDir, modelRuntime, builtins: () => [], excludeTools: [], childExtensions: [driver, host, init],
      settings: { maxConcurrent: 1, maxSubagentDepth: 1, reportUsage: false, rememberAgents: false },
      profiles: new Map([['leaf', { name: 'leaf', prompt: 'leaf', description: 'leaf', inheritContext: false }]]),
    };
    const controllers = t.target ? [(await load(t, 'agents')).createAgents(inputs),
      (await load(t, 'jobs')).createJobs(inputs)] : [];
    return { mode: 'print', systemPrompt: 'root', noTools: 'builtin', tools: ['codemode', 'agent_run', 'job_run', 'mark', 'wait'],
      extensionFactories: [host, driver, ...(root === 'A' ? controllers : controllers.reverse())] };
  });
}

export default {
  timeout: 30,
  proofs: { remove: { id: 'missing-controllers', root: 'A', phase: 'root' }, unfilter: filter, stall: { window: 'pair' } },
  limits: { pair: { worstMs: 3000, why: 'Two waiting parent scripts and their delegates should finish within one leaf script deadline' } },
  async model(req, t) {
    const result = results(req)[0];
    if (result) return t.ai.contentText(result.content);
    if (req.kind === 'main') {
      const available = ['agent_run', 'job_run', 'wait'].every(name => req.tools.some(tool => tool.name === name));
      t.assert(available, { id: 'missing-controllers', root: req.root, phase: 'root' });
      return available ? t.call('codemode', { code: outer }) : 'No delegation';
    }
    t.check(req.agent && req.systemPrompt.includes('<active_agent name="leaf"'), 'leaf provider request');
    leaves.add(req.root);
    if (leaves.size === 2) together.resolve();
    await together.promise;
    t.check(leaves.size === 2, 'Both delegated requests must overlap');
    return t.call('codemode', { code: '// @options: {"timeout_ms":3000}\nreturn await tools.mark({});' });
  },
  async run(t) {
    // Provision the fixture, not a capacity policy: two waiting parents plus two leaves.
    process.env.PI_CODEMODE_MAX_WORKERS = '4';
    const a = await open(t, 'A');
    await t.measure('pair', async () => {
      const first = a.prompt('A').finally(() => together.resolve());
      const b = await Promise.race([peer.promise, first]);
      if (!b) {
        t.check(answer(a) === 'No delegation', 'A completed before B opened');
        return;
      }
      await Promise.all([first, b.prompt('B').finally(() => together.resolve())]);
      for (const [id, root] of [['A', a], ['B', b]] as const) {
        const text = answer(root);
        const once = effects.filter(mark => mark === id).length === 1;
        if (id === 'B' && t.proof === 'unfilter' && once && text.includes('internal-B')) t.injected();
        t.assert(leaves.has(id) && once && text.includes(`did-${id}`) && !text.includes('internal-'),
          { ...filter, root: id }, `${effects}: ${text.slice(-260)}`);
      }
      await b.close();
    });
    await a.close();
  },
} satisfies SDKScenario;
