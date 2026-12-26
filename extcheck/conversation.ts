import { writeFileSync } from 'node:fs';
import { latest } from './lib/turn.ts';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// One read per report, each long enough that the selected report fills the viewer.
const rows = 40;
const report = (n: number) => Array.from({ length: rows }, (_, i) => `Report ${n} sample ${i + 1}: verified`).join('\n');
const read = (n: number) => ({ path: 'reports.txt', offset: n * rows + 1, limit: rows });
const invalid = read(999);
const runs = /Runs +Profiles +Settings/;

export default {
  grows: 'read results in one live agent conversation',
  sizes: [16, 128],
  session: 0,
  timeout: 30,
  pi: { settings: { defaultTools: ['+codemode'] }, extensions: ['builtin:codemode'] },
  files: size => ({
    'agent/agents/reader.md': '---\ntools: read, bash, grep\n---\nCheck the reports.',
    'project/reports.txt': Array.from({ length: size + 2 }, (_, i) => report(i)).join('\n'),
  }),
  async model({ agent, turn, messages }, t) {
    const last = latest(messages);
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
    if (turn === 1) return [t.reply('Checking the reports.'), ...Array.from({ length: t.size }, (_, i) => t.call('read', read(i)))];
    if (turn === 2) {
      const results = messages.filter(m => m.role === 'toolResult');
      t.check(results.length === t.size && results.every((m, i) => !m.isError && contentText(m.content).includes(report(i))), 'all reports read in order');
      await t.until('follow');
      return [
        t.call('bash', { command: 'until test -f release; do sleep .02; done', timeout: 12 }),
        t.call('grep', { pattern: 'sample 1:', path: 'reports.txt', limit: 1 }),
        t.call('job_run', { label: 'Archive check', command: 'printf private-marker', notify: false }),
        t.call('read', read(t.size)),
      ];
    }
    if (turn === 3 || turn === 4) {
      t.check(!last.isError && contentText(last.content).includes(report(t.size + turn - 3)), 'live read');
      if (turn === 3) {
        await t.until('paused');
        return [t.call('read', invalid, { mayFail: true }), t.call('read', read(t.size + 1))];
      }
      t.check(messages.some(m => m.role === 'toolResult' && m.isError && contentText(m.content).includes('beyond end')), 'expected failed read');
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
    const selected = (n: number) => new RegExp(`› ✓ read +reports[.]txt:${read(n).offset} ▸`);
    const paused = /View paused · End for latest/;
    await t.measure('first preview', 1, () => t.press('c', { shows: selected(t.size - 1) }), { warmup: 0, clock: 'keys' });
    await t.sees(/Conversation +Following/);
    await t.sees(/Enter open/);
    t.check(!/sample \d+: verified/.test((await t.screen()).text), 'tool output visible before opening');
    await t.measure('older message', 10, i => t.press('left', { shows: selected(t.size - 2 - i) }), { clock: 'keys' });
    await t.sees(paused);
    await t.press('home', { shows: /› User/ });
    await t.press('right', { shows: /› Assistant\s+Checking the reports[.]/ });
    await t.press('right', { shows: selected(0) });
    await t.press('enter', { shows: sample(0) });
    await t.sees(/read\(path="reports[.]txt"/);
    await t.sees(/Enter close/);
    await t.press('enter', { shows: selected(0), gone: sample(0) });
    await t.press('end', { shows: selected(t.size - 1) });
    t.signal('follow');
    try {
      await t.sees(new RegExp(`› . read +reports[.]txt:${read(t.size).offset} ▸`));
      const batch = (await t.screen()).text;
      t.check(/› … read/.test(batch), 'missing pending call indicator');
      t.check(/… grep +sample 1:/.test(batch), 'missing search pattern');
      t.check(/… job_run +Archive check/.test(batch) && !batch.includes('private-marker'), 'expected job label without its command');
      await t.press('enter', { shows: /No result yet/ });
    } finally { writeFileSync(`${t.project}/release`, 'ready'); }
    await ready('paused');
    await t.press('end', { gone: /No result yet/ });
    await t.sees(selected(t.size));
    await t.press('enter', { shows: sample(t.size) });
    await t.sees(paused);
    await t.resize({ columns: 32, rows: 24 });
    await t.sees(paused);
    await t.resize({ columns: 84, rows: 26 });
    await t.press('down', { shows: /2–22\// });
    t.signal('paused');
    await ready('finish');
    await t.resize({ columns: 88, rows: 26 });
    await t.sees(sample(t.size, 2));
    await t.press('end', { shows: selected(t.size + 1), gone: paused });
    await t.sees(new RegExp(`✗ read +reports[.]txt:${invalid.offset} · Offset ${invalid.offset} is beyond end`));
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
