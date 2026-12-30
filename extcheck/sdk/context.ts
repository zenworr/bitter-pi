import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { load } from './lib/load.ts';
import { answer } from './lib/reply.ts';
import type { SDKScenario, SDKTools } from 'pi-extcheck/sdk';

// No direct reader. Consume the two exports from a Bash job before the turn
// settles, then use the committed Code Mode store rather than the expired files.
const save = `
  const info = await tools.session({});
  const history = await tools.history({});
  const archive = await tools.archive({});
  const {id} = await tools.job_run({command:'while IFS= read -r path; do cat -- "$path"; done', stdin:true});
  await tools.send({to:id, input:history.path+'\\n'+archive.path+'\\n'});
  await tools.send({to:id, input:null});
  const {results:[done]} = await tools.wait({completionOf:id});
  if (done.exitCode !== 0) throw Error(JSON.stringify(done));
  const rows = done.output.trimEnd().split('\\n').map(line => JSON.parse(line));
  if (rows.length !== history.count + archive.count) throw Error('partial export');
  store('notes', rows.filter(row => row.role === 'user').map(row => row.text));
  return {model:info.model, paths:[history.path,archive.path]};`;
const recall = `return {notes:load('notes'), keys:await tools.store_keys()};`;
const proofs = {
  remove: { id: 'missing-context', root: 'A', phase: 'save' },
  swap: { id: 'wrong-notes', root: 'B', phase: 'recall' },
};
const archived = (root: string) => [
  { type: 'session', id: 'same' },
  { type: 'message', id: 'u', message: { role: 'user', content: `saved-${root}` } },
].map(row => JSON.stringify(row) + '\n').join('');

function open(t: SDKTools, root: string) {
  return t.open(root, async ({ agentDir, cwd }) => {
    const extensions = [];
    if (t.target) {
      for (const name of ['session', 'system', 'store', 'history']) extensions.push((await load(t, name)).default);
      const source = root === 'B' && t.proof === 'swap' ? 'A' : root;
      extensions.push((await load(t, 'archive')).createArchive({
        pi: join(cwd, source, 'sessions'), flat: true, cache: join(cwd, root, 'cache'),
      }));
      const jobs = await load(t, 'jobs');
      extensions.push(jobs.createJobCodemode({ models: false }), jobs.createJobs({
        agentDir, builtins: () => [], childExtensions: [], excludeTools: [], settings: { maxConcurrent: 1 },
        localBash: { PATH: '/bin:/usr/bin' },
      }));
    }
    return { noTools: 'builtin', tools: ['+codemode'], extensionFactories: extensions };
  });
}

export default {
  timeout: 30, proofs,
  files: () => ({ 'project/A/sessions/same.jsonl': archived('A'), 'project/B/sessions/same.jsonl': archived('B') }),
  model({ root, run, attempt, messages, tools, systemPrompt }, t) {
    if (attempt === 1) {
      const has = (name: string) => tools.some(tool => tool.name === name);
      if (!['history', 'archive', 'session', 'codemode', 'job_run'].every(has)) return 'Missing context';
      t.check(!['read', 'bash', 'store_keys'].some(has), 'No direct reader or store listing');
      t.assert(['`history`', '`archive`', 'Bash commands or JavaScript programs'].every(hint => systemPrompt.includes(hint)),
        { id: 'missing-guidance', root, phase: run });
      return t.call('codemode', { code: run === 'save' ? save : recall });
    }
    const result = messages.findLast(m => m.role === 'toolResult');
    return t.ai.contentText(result.content).split(/Output:\n+/).at(-1)!.trim();
  },
  async run(t) {
    process.env.PI_CODEMODE_MAX_WORKERS = '2';
    const hosts = await Promise.all(['A', 'B'].map(async root => {
      const host = await open(t, root);
      await host.prompt(`current-${root}`, 'save');
      return { root, host, text: answer(host) };
    }));
    const missing = hosts.find(host => host.text === 'Missing context');
    t.assert(!missing, { ...proofs.remove, root: missing?.root ?? 'A' });
    if (missing) return;
    await Promise.all(hosts.map(async ({ root, host, text }) => {
      const { model, paths } = JSON.parse(text);
      t.check(model.provider === 'faux' && model.id === 'bench', 'Session identified the scripted provider');
      t.assert(paths.length === 2 && paths.every((path: string) => !existsSync(path)), { id: 'stale-export', root, phase: 'save' });
      await host.prompt('Recall my notes', 'recall');
      const { notes, keys } = JSON.parse(answer(host));
      if (root === 'B' && t.proof === 'swap' && notes.includes('saved-A')) t.injected();
      t.assert(keys.length === 1 && keys[0].key === 'notes' && notes.join() === `current-${root},saved-${root}`,
        { ...proofs.swap, root }, answer(host));
    }));
  },
} satisfies SDKScenario;
