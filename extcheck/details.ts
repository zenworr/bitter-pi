import type { Scenario } from 'pi-extcheck';

const label = 'Run integration checks with the release candidate on the older supported version of macOS';
const expiry = 'Temporary export · expires when this run ends';

export default {
  session: 0,
  files: () => ({ 'agent/subagents.json': JSON.stringify({ maxConcurrent: 2 }) }),
  pi: { settings: { compaction: { enabled: true, keepRecentTokens: 12345 } } },
  model({ turn }, t) {
    if (turn === 1) return [t.call('session', {}), t.call('history', {}), t.call('archive', {}), t.call('processes', {}),
      t.call('job_run', { command: 'cat', stdin: true, label })];
    return 'Ready.';
  },
  async run(t) {
    await t.resize({ rows: 64 });
    await t.prompt('Inspect the session and start a check');
    const closed = (await t.screen()).text;
    for (const heading of ['Session', 'History', 'Archive', 'Processes'])
      t.check(closed.includes(heading), `missing collapsed ${heading}`);
    t.check(!/target:|Temporary export|worker slots free/.test(closed), 'details leaked into collapsed results');
    await t.press('ctrl+o', { shows: /Auto-compact/ });
    const open = (await t.screen()).text;
    t.check(open.includes('target: 12,345 tokens in addition to the summary'), 'missing configured recent-message target');
    t.check(open.split(expiry).length === 4, 'expected three temporary export labels');
    t.check(open.includes('At export: 2 of 2 worker slots free'), 'missing worker capacity at export');
    await t.press('ctrl+o', { gone: /Auto-compact/ });

    await t.resize({ columns: 52, rows: 30 });
    const viewer = t.prompt('/jobs');
    await t.sees(/› ▶ Run integration/);
    await t.press('enter', { shows: /x stop/ });
    await t.press('i', { shows: /Output file/ });
    t.check((await t.screen()).text.replace(/\s/g, '').includes(('Label: ' + label).replace(/\s/g, '')), 'missing wrapped job label');
    await t.press('escape', { shows: /x stop/ });
    await t.press('x', { shows: /Stop this command/ });
    t.check(/▶ Run inte.*….*macOS/.test((await t.screen()).text), 'stop confirmation lost the platform');
    await t.press('y', { shows: /Run integration.*stopped/ });
    await t.press('i', { shows: /Output file/ });
    const stopped = (await t.screen()).text;
    t.check(stopped.includes('Reason: Stopped by user') && stopped.includes('Signal: SIGKILL'), 'missing user stop or signal');
    await t.press('escape', { gone: /Output file/ });
    await t.press('escape', { shows: /0 live/ });
    await t.press('escape', { gone: /0 live/ });
    await viewer;
  },
} satisfies Scenario;
