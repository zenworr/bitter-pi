import { writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// The same result can arrive via wait or as an automatic notification. Only
// the output distinguishes the two checks; neither click may start any work.
let step = 0, label = '';
export default {
  session: 0,
  model({ messages }, t) {
    const data = () => JSON.parse(contentText(latest(messages).content));
    switch (++step) {
      case 1: return t.call('job_run', { label: 'Lint', command: `printf '%s files checked' 19` });
      case 2: return t.call('wait', { completionOf: data().id });
      case 3: return t.call('job_run', { label: 'Lint', notify: true, timeoutSeconds: 12,
        command: `until test -f gate; do sleep .04; done; printf '%s files checked' 21` });
      case 4: return 'The second check is running.';
      case 5: return 'Both checks are complete.';
      case 6: return t.call('job_run', { command: 'echo unlabelled' });
      case 7: {
        const { id } = data();
        label = 'Job #' + id.slice(4, 10);
        return t.call('wait', { completionOf: id });
      }
      default: return 'Checked the last job.';
    }
  },
  async run(t) {
    await t.prompt('Lint both packages');
    writeFileSync(t.project + '/gate', 'go');
    await t.settle({ within: 4 });
    await t.sees(/Both checks are complete/);
    async function click(n: number, shows?: RegExp, gone?: RegExp) {
      const { lines } = await t.screen();
      const rows = lines.flatMap((line, i) => line.includes('✓ Lint · exit 0') ? [i] : []);
      t.check(rows.length === 2, 'missing check result');
      const y = rows[n];
      // Click different words to avoid Pi’s double-click word selection.
      const x = lines[y].indexOf(gone ? 'exit' : 'Lint');
      const sgr = `\x1b[<0;${x + 1};${y + 1}`;
      await t.press(`${sgr}M${sgr}m`, { shows, gone, within: 2 });
    }
    await click(0, /19 files checked/);
    t.check(!(await t.screen()).find(/21 files checked/), 'first click expanded both');
    await click(0, undefined, /19 files checked/);
    await click(1, /21 files checked/);
    const screen = await t.screen();
    t.check(!screen.find(/19 files checked/), 'second click expanded both');
    t.check(screen.find(/▸ ✓ Lint/) && screen.find(/▾ ✓ Lint/), 'missing disclosure markers');
    await t.resize({ columns: 64, rows: 38 });
    t.check((await t.screen()).find(/21 files checked/), 'resizing closed the selected notice');
    await click(1, undefined, /21 files checked/);
    await t.press('ctrl+o', { shows: /19 files checked/ });
    await t.sees(/21 files checked/);
    await t.press('ctrl+o', { gone: /21 files checked/ });
    await t.gone(/19 files checked/);
    t.check(step === 5, 'expanding started new work');
    await t.prompt('Run another check');
    const { text } = await t.screen();
    t.check(label && text.includes(`↗ ${label}`) && text.includes(`✓ ${label} · exit 0`) && !text.includes('unlabelled'),
      'unlabeled job lost its short name or exposed the command');
  },
} satisfies Scenario;
