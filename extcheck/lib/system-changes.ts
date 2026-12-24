import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Limit, Scenario, Tools } from 'pi-extcheck';

interface Sent { sessionId: string; dispatched: number; prompt: string; tools: string[]; systems: number }
let sent: Sent[] = [], loop = 0;
const median = (times: number[]) => times.toSorted((a, b) => a - b)[times.length >> 1];
// Pi puts a section that returns after the others. Its text and the rest must be the same.
const sections = (prompt: string) => prompt.split(/\n+(?=<\w+>\n)/).sort();
const described = async (t: Tools): Promise<{ ms: number; chars: number; policies: number }> => {
  await t.prompt('/describe-tools');
  const result = JSON.parse(readFileSync('described.json', 'utf8'));
  strictEqual(result.policies, 1, `expected one System policy reply, got ${result.policies}`);
  return result;
};

const limits: Record<string, Limit> = {
  'selection to dispatch ms': { max: 100, why: 'changing tools and preparing the next request should feel immediate' },
  'dispatch drift ms': { max: 64, why: 'Pi alone adds about 40 ms replaying 100 catalog changes on the dev host' },
  'description reread ms': { max: 5, why: 'reading the prepared prompt sections should take less than one frame' },
  'reread drift ms': { max: 2, why: 'earlier selections must not add work' },
};

/** Switch between two halves of a tool catalog, with overrides, long runs and reloads in between. */
export function changeTools(changes: number, sessions = 1, options: Partial<Scenario> = {}): Scenario {
  return {
  // Dozens of tools are common with MCP servers. The large size has ten times as many.
  grows: 'registered tools, half of them active',
  sizes: [16, 400],
  session: 0,
  pi: { settings: { compaction: { enabled: false } }, extensions: ['builtin:codemode', 'lib/system-catalog.ts'] },
  files: size => ({ 'project/tools.json': String(size) }),
  limits: sessions === 1 ? limits : {
    ...limits,
    'session drift ms': { max: 16, why: 'a fresh conversation should remove the cost of the old tool declarations' },
  },
  model(request, t) {
    const dispatched = performance.now(); // Before the scripted provider reads any lazy fields.
    const { systemPrompt, tools, messages } = request;
    sent.push({ sessionId: request.sessionId, dispatched, prompt: systemPrompt, tools: tools.map(tool => tool.name).sort(), systems: messages.filter(m => m.role === 'system').length });
    return loop-- > 0 ? t.call('read', { path: 'tools.json' }) : t.reply('OK');
  },
  async run(t) {
    async function ask(text = 'check', turns = 1) {
      sent = [];
      loop = turns - 1;
      await t.prompt(text, { ends: 'well' });
      t.check(sent.length === turns, `${sent.length} requests instead of ${turns}`);
      return sent;
    }
    const catalog = Array.from({ length: t.size }, (_, i) => i);
    // Two halves that share no catalog tool, one with Code Mode.
    const halves = [0, 1].map(half => ({ active: catalog.filter(i => i % 2 === half), code: half === 1 }));
    const names = halves.map(({ active, code }) => ['read', ...code ? ['codemode'] : [], ...active.map(i => `catalog_${i}`)]);
    const select = (i: number) => t.prompt(`/use-tools ${names[i].join(' ')}`);
    const prompts: string[] = [];
    for (const [index, half] of halves.entries()) {
      await select(index);
      const [{ prompt, tools }] = await ask();
      deepStrictEqual(tools, names[index].toSorted());
      const lines = prompt.split('<bitter_pi>')[1].split('</bitter_pi>')[0].split('\n');
      const count = (line: string) => lines.filter(l => l === line).length;
      for (const i of catalog) {
        const times = half.active.includes(i) ? 1 : 0;
        t.check(count(`catalog_${i}: Read section ${i} of the catalog`) === times && count(`- Cite catalog ${i} by revision.`) === times, `catalog_${i} is described ${times ? 'wrongly' : 'while inactive'}`);
      }
      t.check(count('- Catalog entries are read-only.') === 1, 'a shared guideline is repeated');
      t.check(prompt.includes('Code Mode runs JavaScript') === half.code, 'Code Mode is described wrongly');
      prompts.push(prompt);
    }

    // The same tools must not change the prompt, or providers lose their cache.
    const [{ systems }] = await ask();
    for (const request of [...await ask('work', 40), ...await ask()]) {
      t.check(request.prompt === prompts[1] && request.systems === systems, 'the prompt changed without a reason');
    }

    const first = await described(t), ids = new Set<string>();
    const dispatch: number[][] = [], rereads: number[][] = [];
    t.check(first.chars > t.size * 20, `too little was described: ${first.chars}`);
    await t.typing('typing while tools change', async () => {
      for (let batch = 0; batch < sessions; batch++) {
        if (batch) await t.prompt('/new');
        let current: string | undefined;
        const elapsed: number[] = [], reads: number[] = [];
        for (let i = 0; i < changes; i++) {
          const half = i % 2;
          // Include eager work in selection or before_agent_start, stopping at the first provider call.
          const start = performance.now();
          await select(half);
          const [{ sessionId, dispatched, prompt, tools }] = await ask();
          elapsed.push(dispatched - start);
          if (i === 0) ids.add(sessionId);
          else strictEqual(sessionId, current, 'changed sessions during the batch');
          current = sessionId;
          deepStrictEqual(tools, names[half].toSorted());
          deepStrictEqual(sections(prompt), sections(prompts[half]), `selection ${i} did not restore its prompt`);
          reads.push((await described(t)).ms);
          if (i % 25 === 24) {
            const [override] = await ask('temporary override');
            t.check(override.prompt.startsWith('Temporary policy.') && !override.prompt.includes('<bitter_pi>'), 'the override was not respected');
            const [restored] = await ask();
            deepStrictEqual(sections(restored.prompt), sections(prompt), 'the override persisted');
          }
        }
        dispatch.push(elapsed);
        rereads.push(reads);
      }
    });
    strictEqual(ids.size, sessions, 'each batch needs a distinct session');
    const quarter = changes >> 2;
    const drift = (times: number[]) => median(times.slice(-quarter)) - median(times.slice(0, quarter));
    t.value('selection to dispatch ms', Math.max(...dispatch.map(median)));
    t.value('dispatch drift ms', Math.max(...dispatch.map(drift)));
    t.value('description reread ms', Math.max(...rereads.map(median)));
    t.value('reread drift ms', Math.max(...rereads.map(drift)));
    if (sessions > 1) t.value('session drift ms', median(dispatch.at(-1)!) - median(dispatch[0]));

    for (let i = 0; i < 4; i++) await t.prompt('/reload');
    await select(1);
    const [{ prompt }] = await ask(), after = await described(t);
    deepStrictEqual(sections(prompt), sections(prompts[1]), 'a reload changed the prompt');
    t.check(after.chars === first.chars, 'the description size changed after reload');
    await t.typing('typing afterwards', () => t.sleep(1500));
  },
  ...options,
  };
}
