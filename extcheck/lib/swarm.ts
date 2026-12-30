import { isInput } from './turn.ts';
// Agents that come and go for a long time. Every generation overlaps the one before it. Leads
// delegate to workers that edit files, one lead is cancelled with its worker and a running job,
// and one agent is resumed again and again. Later, editors and a job keep working while the main
// agent fixes a file. The live work stays the same. Only the number of finished agents grows.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { heapMiB as retainedHeap } from './heap.ts';
import { contentText } from '@earendil-works/pi-ai';
import type { Reply, Request, Scenario, Tools } from 'pi-extcheck';

type Options = Pick<Scenario, 'grows' | 'sizes' | 'limits' | 'slow' | 'timeout'> & { leads: number; workers: number; heapMiB?: number };

const document = (revision: number) => `revision ${revision}\n` + 'The sample passed every check.\n'.repeat(200);
const FEW = 4; // Generations. No size may be smaller.
const must = (ok: unknown, what: string) => { if (!ok) throw Error(what); };

export function swarm({ leads, workers, heapMiB, ...options }: Options): Scenario {
  // Pi loads one size per process, so this state belongs to one run.
  let generation = 0, fixes = 0, watched = 0, wakes = 0, finished = 0, inventory = 0;
  let editing = false, tools = 0, summaries = 0;
  const passes = Array<number>(leads * workers).fill(0);
  let steward = '', log = '', baseline = { fds: 0, threads: 0 };
  const strays = new Map<number, PromiseWithResolvers<number>>();
  const path = (i: number) => `work/${Math.floor(i / workers)}-${i % workers}.txt`;
  const stray = (n: number) => {
    if (!strays.has(n)) strays.set(n, Promise.withResolvers());
    return strays.get(n)!;
  };
  const held = () => ({
    fds: readdirSync('/proc/self/fd').length,
    threads: Number(/^Threads:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))![1]),
  });
  /** What came back since the last instruction, and that instruction. */
  function conversation(messages: any[]) {
    const from = messages.findLastIndex(m => m.role === 'user'), results = messages.slice(from + 1).filter(m => m.role === 'toolResult');
    const [task, ...numbers] = contentText(messages[from].content).split(' ');
    return { task, numbers: numbers.map(Number), results, step: results.length, last: results.length ? contentText(results.at(-1).content) : '' };
  }
  const delegate = (prompt: string, subagent_type: string) => ({ prompt, description: prompt, subagent_type, notify: false });

  async function worker({ messages }: Request, t: Tools): Promise<Reply | string> {
    const { task, numbers: [n, lead, own], step, last } = conversation(messages);
    if (task === 'Block') {
      if (!step) return t.call('job_run', { command: `echo $$ > stray-${n}.pid; exec sleep 600` });
      if (step === 1) {
        log = `${t.home}/.cache/bitter-pi`;
        const file = `${t.project}/stray-${n}.pid`;
        while (!existsSync(file) || !readFileSync(file, 'utf8').endsWith('\n')) await t.sleep(5);
        stray(n).resolve(Number(readFileSync(file, 'utf8')));
        return t.call('wait', { completionOf: JSON.parse(last).id }, { mayFail: true });
      }
      throw Error('the blocked worker went on');
    }
    const path = `work/${lead}-${own}.txt`;
    if (!step) {
      await t.until(`go-${n}`);
      return t.call('read', { path });
    }
    if (step === 1) {
      must(last.startsWith(document(n - 1).trimEnd()), `${path} is not at revision ${n - 1}`);
      return t.call('edit', { path, edits: [{ oldText: `revision ${n - 1}\n`, newText: `revision ${n}\n` }] });
    }
    if (step === 2) return t.call('bash', { command: `head -1 ${path}` });
    must(last.trim() === `revision ${n}`, `${path} did not change`);
    return `Edited ${n} ${lead} ${own}`;
  }

  /** Works at the pace of a very fast model until the fixes are done. */
  async function editor({ messages }: Request, t: Tools) {
    const { numbers: [own], step, last } = conversation(messages), path = `busy/${own}.txt`;
    if (step % 2) must(last.startsWith(document(passes[own]).trimEnd()), `${path} is not at revision ${passes[own]}`);
    if (step) tools++;
    if (step === 1) t.signal(`editor-${own}`);
    if (step % 2 && !editing) return `Stopped ${own} ${passes[own]}`;
    await t.sleep(15 + own % 4 * 5); // Not in step with each other
    if (step % 2 === 0) return t.call('read', { path });
    const from = passes[own]++;
    return t.call('edit', { path, edits: [{ oldText: `revision ${from}\n`, newText: `revision ${from + 1}\n` }] });
  }

  function lead({ messages }: Request, t: Tools): Reply | string | Reply[] {
    const { task, numbers: [n, own], results, step, last } = conversation(messages);
    const failed = results.find(m => m.toolName === 'agent_run' && m.isError);
    if (failed) throw Error(contentText(failed.content));
    if (task === 'Stray') return step
      ? t.call('wait', { completionOf: JSON.parse(last).id }, { mayFail: true })
      : t.call('agent_run', delegate(`Block ${n}`, 'worker'));
    if (!step) return Array.from({ length: workers }, (_, i) => t.call('agent_run', delegate(`Edit ${n} ${own} ${i}`, 'worker')));
    if (step === workers) return t.call('wait', { completionOf: results.map(m => JSON.parse(contentText(m.content)).id) });
    const rows = JSON.parse(last).results;
    must(rows.length === workers && rows.every((r: any, i: number) => r.state === 'completed' && r.result === `Edited ${n} ${own} ${i}`), `bad results: ${last.slice(0, 200)}`);
    return `Reviewed ${n} ${own}`;
  }

  const record: string[] = [];
  async function reader({ messages }: Request, t: Tools) {
    const { task, numbers: [n, invocation] } = conversation(messages);
    // A resumed agent must have its whole conversation, and only its own.
    const history = messages.filter(m => m.role === 'user' || m.role === 'assistant');
    const prompt = `${task} ${n} ${invocation}`;
    must(invocation === record.length / 2 + 1 && history.length === record.length + 1 &&
      history.every((m, i) => m.role === (i % 2 ? 'assistant' : 'user') && contentText(m.content) === (record[i] ?? prompt)),
      `invocation ${invocation} lost its conversation`);
    record.push(prompt, `${task} ${n} noted`);
    if (task === 'Watch') await t.until(`watch-${n}`);
    return `${task} ${n} noted`;
  }

  const script = (t: Tools, code: string) => t.call('codemode', { code });
  /** Checks the leads of a generation inside the script, so that the results don't have to come back to the model. */
  const collect = (n: number, more = '') => `
    const leads = load('gen-${n}') ?? [];
    ${more}
    const { event, results } = await tools.wait({ completionOf: [...extra, ...leads] });
    if (event !== 'ready') throw Error(event);
    const rows = results.slice(extra.length);
    if (rows.length !== ${n ? leads : 0} || !rows.every((r, i) => r.state === 'completed' && r.result === 'Reviewed ${n} ' + i))
      throw Error('bad generation ${n}: ' + JSON.stringify(rows).slice(0, 300));`;

  async function main({ messages }: Request, t: Tools): Promise<Reply | string> {
    const { task, numbers: [n], step, last, results } = conversation(messages);
    must(!results.at(-1)?.isError, last.slice(0, 300));
    if (task.startsWith('{')) {
      const { from, invocation, completion } = JSON.parse(contentText(messages.findLast(m => m.role === 'user').content));
      must(from === steward && invocation === generation + watched && completion.result === `Watch ${watched} noted`, 'wrong notice');
      wakes++;
      return `Noted ${watched}`;
    }
    if (task === 'Generation') {
      if (!step) return script(t, `
        const run = (prompt, subagent_type) => tools.agent_run({ prompt, subagent_type, description: prompt, notify: false });
        const leads = await Promise.all(Array.from({ length: ${leads} }, (_, i) => run('Review ${n} ' + i, 'lead')));
        const stray = await run('Stray ${n}', 'lead');
        const steward = await tools.agent_run({ ${n > 1 ? `resume: '${steward}'` : `subagent_type: 'reader'`},
          prompt: 'Record ${n} ${n}', description: 'Keep the record', notify: false });
        if (steward.invocation !== ${n}) throw Error('invocation ' + steward.invocation);
        store('gen-${n}', leads.map(r => r.id));
        return steward.id + ' ' + stray.id;`);
      if (step === 1) {
        const [id, blocked] = last.trim().split('\n').at(-1)!.split(' ');
        steward = id;
        // Everyone of this generation is at work before the previous one may finish.
        // Diagnose a leaked slot before the scenario times out. Don't list the whole
        // fleet on every generation: that would add a growing cost to the benchmark.
        const ready = Promise.all([t.arrived(`go-${n}`, leads * workers), stray(n).promise]);
        let timer: NodeJS.Timeout;
        const stalled = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 10_000); });
        try {
          if (!await Promise.race([ready, stalled])) return t.call('processes', {});
        } finally { clearTimeout(timer!); }
        t.signal(`go-${n - 1}`);
        return script(t, collect(n - 1, `const extra = ['${blocked}', '${id}'];
          await tools.stop({ id: extra[0] });`) + `
          if (results[0].state !== 'stopped') throw Error('not cancelled: ' + results[0].state);
          if (results[1].invocation !== ${n} || results[1].result !== 'Record ${n} noted') throw Error('bad record');
          store('gen-${n - 1}', undefined);`);
      }
      if (results.at(-1)?.toolName === 'processes') {
        const rows = readFileSync(JSON.parse(last).path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        must(!rows.some(r => r.kind === 'agent' && r.state === 'queued'), `Generation ${n} queued despite spare slots`);
        throw Error(`Generation ${n} failed to start`);
      }
      return `Generation ${n} is at work`;
    }
    if (task === 'Busy') {
      if (!step) return script(t, `
        const agents = await Promise.all(Array.from({ length: ${passes.length} }, (_, i) =>
          tools.agent_run({ prompt: 'Keep ' + i, subagent_type: 'worker', description: 'Keep editing', notify: false })));
        const job = await tools.job_run({ command: 'n=0; until test -f quiet; do echo tick $((n++)); sleep .02; done; echo $n > ticks', label: 'Ticks' });
        store('busy', [job.id, ...agents.map(r => r.id)]);`);
      await Promise.all(passes.map((_, i) => t.until(`editor-${i}`)));
      return 'Everyone is busy';
    }
    if (task === 'Quiet') {
      if (!step) return script(t, `
        const { results: [job, ...agents] } = await tools.wait({ completionOf: load('busy') });
        const lines = (await tools.read({ path: job.outputFile })).trim().split('\\n');
        const count = Number(await tools.read({ path: 'ticks' }));
        if (job.exitCode !== 0 || job.outputIncomplete || !count || lines.length !== count || !lines.every((l, i) => l === 'tick ' + i)) throw Error('bad job log');
        return agents.map(r => r.result).join();`);
      must(last.trim().split('\n').at(-1) === passes.map((n, i) => `Stopped ${i} ${n}`).join(), `editors: ${last.slice(0, 300)}`);
      return 'Quiet again';
    }
    if (task === 'Finish') {
      if (!step) {
        t.signal(`go-${n}`);
        return script(t, collect(n, 'const extra = [];'));
      }
      if (step === 1) return t.call('processes', {});
      const { path, count } = JSON.parse(last), rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      must(rows.length === count, 'incomplete listing');
      finished = rows.filter(r => r.kind === 'agent' && r.state === 'completed').length;
      inventory = rows.filter(r => r.kind === 'agent').length;
      must(!rows.some(r => ['running', 'queued', 'stopping'].includes(r.state)), 'something is still running');
      return 'All collected';
    }
    if (task === 'Watch') return step ? 'Watching'
      : t.call('agent_run', { resume: steward, prompt: `Watch ${n} ${generation + n}`, description: 'Keep the record', notify: true });
    must(task === 'Fix', `unexpected task ${task}`);
    if (!step) return t.call('read', { path: 'limit.js' });
    if (step === 1) {
      must(last.trim() === `export const limit = ${n - 1};`, `unexpected limit: ${last}`);
      return t.call('edit', { path: 'limit.js', edits: [{ oldText: `limit = ${n - 1};`, newText: `limit = ${n};` }] });
    }
    if (step === 2) return t.call('bash', { command: 'cat limit.js' });
    must(last.trim() === `export const limit = ${n};`, 'the fix is missing');
    return `Fixed ${n}`;
  }

  return {
    ...options,
    // Two Pi branch reads per wake. Five measured wakes, plus three warmups
    // and one cold resume outside the measurement. Don't accept extra walks.
    accept: [10, 8].map(n => ({
      finding: `: getBranch walks the whole branch, ${n} times in all`,
      why: 'Pi checks for compaction whenever a run starts, and a notice starts one',
    })),
    pi: {
      heapMiB,
      extensions: ['builtin:codemode'],
      settings: { defaultTools: ['+codemode'], compaction: { keepRecentTokens: 2000 } },
    },
    files: () => ({
      'project/limit.js': 'export const limit = 0;\n',
      ...Object.fromEntries(passes.flatMap((_, i) => [[`project/${path(i)}`, document(0)], [`project/busy/${i}.txt`, document(0)]])),
      'agent/agents/lead.md': '---\ntools: read\nallowed_subagents: [worker]\n---\nDelegate the edits and check the reports.',
      'agent/agents/worker.md': '---\ntools: read, bash, edit\n---\nEdit the file and check it.',
      'agent/agents/reader.md': '---\ntools: read\n---\nKeep the record.',
      // Room for two generations and the resumed agent. A slot that isn't released makes a later launch fail.
      'agent/subagents.json': JSON.stringify({ maxConcurrent: 2 * leads * (1 + workers) + 6, rememberAgents: true }),
    }),
    model: (request, t) => {
      if (request.kind === 'other') { summaries++; return 'The earlier generations are done.'; }
      request = { ...request, messages: request.messages.filter(isInput) };
      if (!request.agent) return main(request, t);
      const [task] = contentText(request.messages.findLast(m => m.role === 'user').content).split(' ');
      return task === 'Keep' ? editor(request, t) : task === 'Edit' || task === 'Block' ? worker(request, t) : task === 'Review' || task === 'Stray' ? lead(request, t) : reader(request, t);
    },
    async run(t) {
      const next = async () => {
        const n = ++generation;
        await t.prompt(`Generation ${n}`);
        const pid = await stray(n).promise, end = performance.now() + 2000;
        while (existsSync(`/proc/${pid}`) && performance.now() < end) await t.sleep(2);
        must(!existsSync(`/proc/${pid}`), `the job of generation ${n} outlived its agent`);
      };
      const fix = () => t.prompt(`Fix ${++fixes}`);
      const watch = async () => {
        await t.prompt(`Watch ${++watched}`);
        t.signal(`watch-${watched}`);
        await t.settle({ within: 10 });
      };
      baseline = held();
      // What is still in use, not what the process hasn't given back yet.
      const memory = async () => {
        await t.sleep(100);
        return retainedHeap();
      };
      const fresh = await memory();
      let early = 0;
      for (let i = 1; i <= t.size; i++) {
        await next();
        await fix();
        if (i === FEW) early = await memory();
      }
      t.value('memory growth MiB', await memory() - early);
      // From here on, both sizes do the same work with the same agents running. A longer
      // chat costs time without any agents too, so shorten it first, as Pi does by itself.
      await t.prompt('/compact');
      t.check(summaries > 0, 'the chat was not compacted');
      const cpu = process.cpuUsage();
      await t.typing('typing while agents come and go', async () => {
        for (let i = 0; i < FEW; i++) { await next(); await fix(); }
      });
      const used = process.cpuUsage(cpu);
      t.value('CPU ms per generation', (used.user + used.system) / 1000 / FEW);
      editing = true;
      await t.prompt('Busy');
      const calls: number[] = []; // Of the editors, during each fix
      await t.measure('fix while agents edit', 10, async () => {
        const before = tools;
        await fix();
        calls.push(tools - before);
      });
      calls.splice(0, 3); // Warming up
      t.check(calls.length === 10 && calls.every(n => n > 0), `the editors did nothing during some fixes: ${calls}`);
      t.value('their tool calls per fix', calls.reduce((a, b) => a + b) / calls.length);
      editing = false;
      writeFileSync(`${t.project}/quiet`, '');
      await t.prompt('Quiet');
      await t.measure('one more generation', 5, next);
      await t.measure('wake for a finished agent', 5, watch);
      await t.prompt(`Finish ${generation}`);
      await t.measure('fix afterwards', 10, fix);
      t.check(wakes === watched, `${wakes} wakes for ${watched} notices`);
      t.check(inventory === generation * (leads + 1) + passes.length + 1 && finished === inventory - generation, `listed ${inventory} agents, ${finished} completed`);
      t.check(readFileSync(`${t.project}/limit.js`, 'utf8') === `export const limit = ${fixes};\n`, 'a fix was lost');
      passes.forEach((revision, i) => {
        t.check(readFileSync(`${t.project}/${path(i)}`, 'utf8') === document(generation), `${path(i)} lost an edit`);
        t.check(revision > 0 && readFileSync(`${t.project}/busy/${i}.txt`, 'utf8') === document(revision), `busy/${i}.txt lost an edit`);
      });
      for (const dir of ['work', 'busy']) t.check(readdirSync(`${t.project}/${dir}`).length === passes.length, `unexpected files in ${dir}`);
      // Nested workers are memory-only by default: their conversations remain resumable,
      // not leaked, until reload. The saved reader must still resume with its entire record.
      const before = await memory();
      await t.prompt('/reload');
      const after = await memory();
      t.value('memory kept after a reload MiB', after - fresh);
      t.check(after - fresh < (before - fresh) / 2, `a reload freed less than half the added heap: ${fresh} MiB fresh, ${before} before, ${after} after`);
      await watch();
      t.check(wakes === watched, 'no wake after the reload');
      await fix();
      await t.typing('typing afterwards', () => t.sleep(1500));
      t.value('peak memory MiB', process.resourceUsage().maxRSS / 1024);
    },
    exit(t) {
      const now = held();
      t.check(!existsSync(log) || !readdirSync(log).length, 'exports or logs remain after exit');
      t.check(now.fds <= baseline.fds + 2, `file descriptors remain open: ${baseline.fds} before, ${now.fds} after`);
      t.check(now.threads <= baseline.threads + 2, `workers still running: ${baseline.threads} threads before, ${now.threads} after`);
    },
  };
}
