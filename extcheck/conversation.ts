import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// One read per report, each long enough that the selected report fills the viewer.
const rows = 40;
const report = (n: number) => Array.from({ length: rows }, (_, i) => `Report ${n} sample ${i + 1}: verified`).join('\n');
const read = (n: number) => ({ path: 'reports.txt', offset: n * rows + 1, limit: rows });
const runs = /Runs +Profiles +Settings/;

export default {
  grows: 'read results in one live agent conversation',
  sizes: [16, 128],
  session: 0,
  timeout: 30,
  pi: { settings: { defaultTools: ['+codemode'] }, extensions: ['builtin:codemode'] },
  files: size => ({
    'agent/agents/reader.md': '---\ntools: read\n---\nCheck the reports.',
    'project/reports.txt': Array.from({ length: size + 2 }, (_, i) => report(i)).join('\n'),
  }),
  async model({ agent, turn, messages }, t) {
    const last = messages.at(-1);
    if (!agent) {
      if (turn === 1) return t.call('codemode', { code: `
        const first = await tools.agent_run({ description: 'Sample audit', prompt: 'Check the batch', subagent_type: 'reader', notify: false });
        const collect = async id => (await tools.wait({ completionOf: id })).results[0];
        const a = await collect(first.id);
        const next = await tools.agent_run({ resume: first.id, description: 'Second audit', prompt: 'Check again', notify: false });
        const b = await collect(next.id);
        if (next.id !== first.id || first.invocation !== 1 || next.invocation !== 2) throw Error('resume');
        return [a.state, a.result, b.state, b.result].join(':');` });
      if (turn !== 2 || last.isError || !contentText(last.content).includes('completed:Batch accepted:completed:Recheck passed'))
        throw Error(`Unexpected audit results: ${contentText(last.content).slice(0, 200)}`);
      await t.until('resumed');
      return t.reply('Audits complete.');
    }
    if (turn === 1) return Array.from({ length: t.size }, (_, i) => t.call('read', read(i)));
    if (turn === 2) {
      const results = messages.filter(m => m.role === 'toolResult');
      t.check(results.length === t.size && results.every((m, i) => !m.isError && contentText(m.content).includes(report(i))), 'all reports read in order');
      await t.until('follow');
      return t.call('read', read(t.size));
    }
    if (turn === 3 || turn === 4) {
      t.check(!last.isError && contentText(last.content).includes(report(t.size + turn - 3)), 'live read');
      if (turn === 3) {
        await t.until('paused');
        return t.call('read', read(t.size + 1));
      }
      await t.until('finish');
      return t.reply('Batch accepted');
    }
    t.check(turn === 5 && last.role === 'user' && contentText(last.content) === 'Check again' &&
      messages.some(m => m.role === 'assistant' && contentText(m.content) === 'Batch accepted') &&
      messages.some(m => m.role === 'toolResult' && contentText(m.content).includes(report(0))), 'resumed conversation');
    return t.reply('Recheck passed');
  },
  async run(t) {
    const audit = t.prompt('Delegate the audits');
    const ready = (name: string) => Promise.race([t.arrived(name), audit.then(() => { throw Error(`Audit ended before ${name}`); })]);
    await ready('follow');
    await t.press('\x1b[200~/agents\x1b[201~\r', { shows: runs });
    await t.press('enter', { shows: /› Conversation/ });
    await t.sees(/Sample audit/);
    const sample = (n: number, line = 1) => new RegExp(`Report ${n} sample ${line}: verified`);
    await t.measure('first preview', 1, () => t.press('c', { shows: sample(t.size - 1) }), { warmup: 0, clock: 'keys' });
    await t.measure('older message', 10, i => t.press('left', { shows: sample(t.size - 2 - i) }), { clock: 'keys' });
    await t.press('home', { shows: /› User/ });
    await t.press('right', { shows: /› Tool call/ });
    await t.press('right', { shows: sample(0) });
    await t.press('end', { shows: sample(t.size - 1, rows) });
    t.signal('follow');
    await ready('paused');
    await t.sees(sample(t.size));
    await t.press('down', { shows: /Conversation +paused/, gone: sample(t.size) });
    t.signal('paused');
    await ready('finish');
    await t.resize({ columns: 84, rows: 26 });
    await t.sees(/› Tool result +2–22\//);
    await t.sees(sample(t.size, 2));
    await t.press('end', { shows: sample(t.size + 1, rows) });
    // Leave the original overlay open across settlement and warm reuse.
    t.signal('finish');
    await ready('resumed');
    await t.sees(/Conversation snapshot +latest/);
    await t.sees(/› Assistant\s+Batch accepted/);
    await t.press('escape', { gone: /Conversation snapshot/ });
    await t.press('escape', { shows: runs });
    await t.press('escape', { gone: runs });
    t.signal('resumed');
    await audit;
    await t.press('editor-ready', { shows: /editor-ready/ });
  },
} satisfies Scenario;
