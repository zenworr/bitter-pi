import { load } from './lib/load.ts';
import { answer, collect, results } from './lib/reply.ts';
import type { SDKScenario, SDKTools } from 'pi-extcheck/sdk';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

// A and C both permit foreground classifiers. Only A grants them to jobs.
const proofs = {
  remove: { id: 'missing-jobs', root: 'A', phase: 'root' },
  untag: { id: 'model-access', root: 'A', phase: 'nested' },
  grant: { id: 'model-access', root: 'C', phase: 'nested' },
};
const inner = `
  if (typeof models === 'undefined') return 'disabled';
  const result = await models.classify({ provider:'fixture', id:'judge' }, {
    state:{}, questions:{ ok:{ type:'bool', instructions:'OK?', criteria:{true:'yes', false:'no'} } }
  });
  return result.answers.ok.probability;`;
const outer = `
  const child = await tools.job_run({ code: ${JSON.stringify(inner)} });
  return { id: child.id, access: typeof models };`;
const output = (text: string) => text.split(/Output:\n+/).at(-1)!.trim();
const calls = new Map<string, number>();

function open(t: SDKTools, root: string) {
  return t.open(root, async ({ agentDir, modelRuntime }) => {
    // Register a classifier, not a stand-in for Code Mode or ModelRuntime.
    const fake = t.ai.fauxProvider({ provider: 'fixture' });
    modelRuntime.registerNativeProvider({
      ...fake.provider,
      getAllModels: () => [{ ...fake.getModel(), id: 'judge', type: 'classifier', api: 'fixture' }],
      async classify({ api, provider, id }, context) {
        t.check(id === 'judge' && context.questions.ok.type === 'bool', 'Classifier request');
        calls.set(root, (calls.get(root) ?? 0) + 1);
        return { api, provider, model: id, stopReason: 'stop', timestamp: Date.now(),
          answers: { ok: { type: 'bool', probability: 0.875 } },
          usage: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      },
    });
    await modelRuntime.setRuntimeApiKey('fixture', 'offline');
    const jobs = t.target && await load(t, 'jobs');
    const marked = root === 'C' ? t.proof === 'grant' : !(root === 'A' && t.proof === 'untag');
    const factory = marked && jobs ? jobs.createJobCodemode : t.sdk.createCodemodeExtension;
    const models = root !== 'B';
    const driver: ExtensionFactory = factory({ models });
    const misleading: ExtensionFactory = pi => driver({ ...pi, registerTool(tool) {
      pi.registerTool({ ...tool, description: root === 'A' ? 'Run JavaScript' : 'No `models` in this console.' });
    } });
    const extensions = [misleading];
    if (jobs) extensions.push(jobs.createJobs({
      agentDir, builtins: () => [], excludeTools: [], settings: { maxConcurrent: 2 },
      childExtensions: [t.sdk.createCodemodeExtension({ models: !models })],
    }));
    return { noTools: 'builtin', tools: ['codemode', 'job_run', 'wait'], extensionFactories: extensions };
  });
}

export default {
  timeout: 30, proofs,
  model(req, t) {
    const replies = results(req);
    const text = (index: number) => t.ai.contentText(replies[index].content);
    if (!replies.length) return t.call('codemode', { code: 'return typeof models' });
    if (replies.length === 1) {
      t.check(output(text(0)) === (req.root === 'B' ? 'undefined' : 'object'), 'Foreground grant');
      if (!req.tools.some(tool => tool.name === 'job_run')) return 'No Jobs';
      return t.call('job_run', { code: outer });
    }
    if (replies.length === 2) return collect(t, JSON.parse(text(1)).id);
    const [parent] = JSON.parse(text(2)).results;
    if (parent.reason !== 'completed') throw Error(text(2));
    const { id, access } = JSON.parse(output(parent.output));
    if (replies.length === 3) return collect(t, id);
    const [child] = JSON.parse(text(3)).results;
    t.check(child.id === id && child.parentId === parent.id && child.reason === 'completed', text(3));
    return JSON.stringify({ id, access, value: output(child.output) });
  },
  async run(t) {
    process.env.PI_CODEMODE_MAX_WORKERS = '2'; // Outer and inner job; roots run sequentially.
    for (const root of ['A', 'B', 'C']) {
      const host = await open(t, root);
      await host.prompt('Check the classifier from a nested job');
      const text = answer(host);
      t.assert(text !== 'No Jobs', { ...proofs.remove, root });
      if (text === 'No Jobs') return;
      const { id, access, value } = JSON.parse(text);
      const charges = host.session.sessionManager.getBranch().filter(entry => entry.type === 'usage');
      const billed = charges.length === 1 && charges[0].kind === 'job' && charges[0].note === id && charges[0].usage.totalTokens === 5;
      const enabled = access === 'object' && value === '0.875' && calls.get(root) === 1 && billed;
      const disabled = access === 'undefined' && value === 'disabled' && !calls.has(root) && !charges.length;
      if ((root === 'A' && t.proof === 'untag' && disabled) || (root === 'C' && t.proof === 'grant' && enabled)) t.injected();
      t.assert(root === 'A' ? enabled : disabled, { ...proofs.grant, root }, JSON.stringify({ text, calls: calls.get(root), charges }));
      await host.close();
    }
  },
} satisfies SDKScenario;
