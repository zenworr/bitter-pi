import { readFileSync, writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Keep the same lead through streaming, overlapping calls, delegate settlement and a warm retry.
const task = (prompt: string) => ({ prompt, description: prompt, notify: false, subagent_type: 'lead' });
let id = '', retried = false, peerChecked = false;
let row: any;
function listed(text: string) {
  const file = JSON.parse(text).path;
  return readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)).find(r => r.id === id);
}

export default {
  session: 0,
  files: () => ({ 'agent/agents/lead.md': '---\nallowed_subagents: [lead]\n---\nReview the task.' }),
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'], retry: { enabled: true, baseDelayMs: 2000 } } },
  async model({ agent, messages }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      if (text === 'Review') return t.stream('review');
      if (last.toolName === 'codemode') {
        t.check(text.includes('continue'), 'nested wait missed the message');
        return t.call('agent_run', task('Inspect'));
      }
      if (last.toolName === 'agent_run') return 'Reviewed';
      if (text === 'Inspect') return t.call('processes', {});
      if (last.toolName === 'processes') {
        const peer = listed(text);
        t.check(peer && !['activity', 'toolName', 'lastProgressAt', 'activityStartedAt'].some(k => k in peer), 'activity leaked to a peer');
        peerChecked = true;
        await t.until('helper');
        return 'Inspected';
      }
      t.check(text === 'Again', 'unexpected worker request');
      if (!retried) { retried = true; await t.until('backoff'); return t.fail('overloaded_error'); }
      return t.stream('retry');
    }
    if (text === 'Start') return t.call('agent_run', task('Review'));
    if (text === 'Resume') return t.call('agent_run', { resume: id, prompt: 'Again', description: 'Again', notify: false });
    if (text === 'List') return t.call('processes', {});
    if (text === 'Release') return t.call('send', { to: id, input: 'continue' });
    if (text === 'Poll' || text === 'Collect') return t.call('wait', { completionOf: id, ...(text === 'Poll' && { timeout_ms: 0 }) });
    if (last.toolName === 'agent_run') id = JSON.parse(text).id;
    if (last.toolName === 'processes') row = listed(text);
    if (last.toolName === 'wait') row = JSON.parse(text).results[0];
    return 'Checked';
  },
  async run(t) {
    await t.prompt('Start');
    await t.delta('review', { thinking: 'Considering' });
    await t.prompt('List');
    t.check(row.activity === 'inference' && row.startedAt <= row.activityStartedAt && row.activityStartedAt <= row.lastProgressAt,
      'missing inference clock');
    const first = row;
    await t.delta('review', { thinking: ' the change' });
    await t.prompt('Poll');
    t.check(row.activityStartedAt === first.activityStartedAt && row.lastProgressAt > first.lastProgressAt, 'reasoning did not advance progress');
    const thought = row;
    const code = `const [,message] = await Promise.all([
      tools.bash({ command: 'until test -f release; do sleep .02; done', timeout: 15 }),
      tools.wait({ timeout_ms: 15000 })]); return message;`;
    await t.delta('review', { tool: 'codemode', json: JSON.stringify({ code }) });
    await t.prompt('List');
    t.check(row.activity === 'inference' && !row.toolName && row.lastProgressAt > thought.lastProgressAt, 'tool arguments did not advance progress');
    await t.finish('review');
    const menu = t.prompt('/agents');
    await t.sees(/Runs +Profiles +Settings/);
    await t.press('enter', { shows: /Activity +Running bash/ });
    await t.sees(/Last progress +.* ago/);
    writeFileSync(`${t.project}/release`, 'ready');
    await t.sees(/Activity +Waiting for mail or results/);
    await t.press('escape', { shows: /Runs +Profiles +Settings/ });
    await t.press('escape', { gone: /Runs +Profiles +Settings/ });
    await menu;
    await t.prompt('Poll');
    t.check(row.activity === 'waiting' && row.toolName === 'wait', 'nested wait lost its name or phase');
    await t.prompt('Release');
    await t.arrived('helper');
    await t.prompt('List');
    t.check(peerChecked && row.activity === 'waiting' && !('toolName' in row), 'delegate wait confused with a tool or settlement');
    t.signal('helper');
    await t.prompt('Collect');
    t.check(row.result === 'Reviewed' && !row.activity && !row.lastProgressAt, 'completed run still appears active');
    await t.prompt('Resume');
    await t.arrived('backoff');
    t.signal('backoff');
    await t.prompt('Poll');
    t.check(row.invocation === 2 && row.activity === 'retrying' && row.activityStartedAt >= row.startedAt, 'missing retry backoff on resume');
    await t.delta('retry', 'Done');
    await t.prompt('List');
    t.check(row.activity === 'inference' && row.activityStartedAt > first.activityStartedAt, 'retry stream stuck in backoff');
    await t.finish('retry');
    await t.prompt('Collect');
    t.check(row.result === 'Done' && !row.activity, 'missing resumed answer');
  },
} satisfies Scenario;
