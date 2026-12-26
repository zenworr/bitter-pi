import { latest } from './lib/turn.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { truncateTail } from '@earendil-works/pi-coding-agent';
import type { Scenario } from 'pi-extcheck';

// 16 bytes per row. The large stream wraps the job's in-memory ring.
const row = (n: number) => `record ${String(n).padStart(5, '0')} ok`;
const records = (count: number) => Array.from({ length: count }, (_, i) => row(i + 1) + '\n').join('');
const progress = 'scan 25%\rscan 50%\n';
const extra = 'next batch done\n'.repeat(64) + 'scan 75%\n';
let id: string, log: string;

export default {
  grows: 'number of numbered rows written by one live Bash job',
  sizes: [128, 16384],
  session: 0,
  files: size => ({
    'project/records': records(size),
    'project/more': extra,
    'project/writer': `set -e
mkfifo gate
exec 3<>gate
echo $$ > writer.pid
cat records
printf 'scan 25%%'
read -r <&3
printf '\\rscan 50%%\\n'
read -r <&3
cat more
read -r <&3`,
  }),
  model({ turn, messages }, t) {
    if (turn === 1) return t.call('job_run', { command: 'exec bash writer', label: 'Batch scan' });
    if (turn === 2) {
      id = JSON.parse(latest(messages).content[0].text).id;
      t.check(id?.startsWith('job_'), 'job receipt');
      return t.reply('Started.');
    }
    if (turn === 3) return t.call('wait', { completionOf: id, timeout_ms: 0 });
    const { event, results: [job] } = JSON.parse(latest(messages).content[0].text);
    t.check(turn === 4 && event === 'ready', 'wait returned a terminal result');
    t.check(job.id === id && job.state === 'finished' && job.reason === 'cancelled' &&
      job.signal === 'SIGKILL' && job.exitCode === null, 'confirmed stop killed the writer');
    log = job.outputFile;
    const raw = records(t.size) + progress + extra;
    t.check(!job.outputIncomplete && !job.outputFileError && readFileSync(log, 'utf8') === raw, 'complete raw log');
    const preview = truncateTail(raw);
    t.check(Boolean(job.truncated) === preview.truncated && job.output === preview.content, 'exact collected preview');
    return t.reply('Collected.');
  },
  async run(t) {
    // Open read/write so even a failed writer cannot leave the driver blocked in open().
    const advance = () => writeFileSync(`${t.project}/gate`, '\n', { flag: 'r+' });
    await t.prompt('Launch the scan');
    const viewer = t.prompt('/jobs');
    await t.sees(/› ▶ Batch scan/);
    await t.press('enter', { shows: /Following/ });
    await t.sees(/scan 25%/);
    const pid = Number(readFileSync(`${t.project}/writer.pid`, 'utf8'));
    const alive = () => existsSync(`/proc/${pid}`);
    t.check(alive(), 'writer running');
    advance();
    await t.sees(/scan 50%/);
    const live = await t.screen();
    t.check(!live.text.includes('scan 25%') && live.text.includes(row(t.size)), 'CR replaced progress, kept last row');
    t.check(live.text.includes('Showing only the latest output') === (t.size > 2000), 'viewer identifies a bounded tail');
    await t.press('f', { shows: /Following paused/ });
    let top = Number(/record (\d+) ok/.exec(live.text)![1]);
    await t.measure('scroll paused log', 12, () => t.press('up', { shows: new RegExp(row(--top)), within: 2 }), { clock: 'keys' });

    advance();
    // The byte counter advances even when the displayed body is frozen.
    await t.sees(new RegExp(`Batch scan.* ${t.size / 64 + 1} KiB`));
    await t.resize({ columns: 96, rows: 22 });
    const paused = await t.screen();
    const visible = paused.text.match(/record \d+ ok/g) ?? [];
    t.check(paused.text.includes('Following paused') && visible[0] === row(top) &&
      visible.length < live.text.match(/record \d+ ok/g)!.length && !paused.text.includes('scan 75%'),
      'shorter viewport preserved the paused position while the job advanced');
    // Unlike scrolling cached rows, resuming has to decode the new tail. Exclude the writer and refresh timer.
    await t.measure('resume live log', 1, () => t.press('f', { shows: /scan 75%/, within: 2 }), { warmup: 0, clock: 'keys' });
    await t.sees(/Following/);
    await t.press('i', { shows: /Output file/ });
    await t.sees(new RegExp(id));
    await t.press('escape', { shows: /scan 75%/ });
    const confirm = /Stop this command/;
    await t.press('x', { shows: confirm });
    await t.press('n', { gone: confirm });
    t.check(alive(), 'declining stop left writer running');
    await t.press('x', { shows: confirm });
    await t.press('y', { shows: /Batch scan.*stopped/ });
    await t.press('escape', { shows: /0 live · 1 finished/ });
    await t.press('escape', { gone: /0 live · 1 finished/ });
    await viewer;
    await t.prompt('Collect the result');
    t.check(log && !alive(), 'writer exited and result collected');
  },
  exit(t) {
    t.check(!existsSync(log), 'job log removed on shutdown');
  },
} satisfies Scenario;
