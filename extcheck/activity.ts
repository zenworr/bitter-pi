import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// Finish after the parent goes idle. A job that is only awaiting delivery
// must still block maintenance, but it no longer has a running process.
const pipe = 'Check a broken input pipe';
let root = '', job = '', delivered = 0;
export default {
  session: 0,
  pi: { extensions: ['lib/lifecycle.ts', 'builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  model({ turn, messages, sessionId }, t) {
    if (turn === 1) {
      root = sessionId;
      return t.call('job_run', {
        command: 'until test -f release; do sleep .02; done; printf checked', notify: true, timeoutSeconds: 10,
      });
    }
    const last = latest(messages);
    const reading = messages.map(m => contentText(m.content)).findLast(s => s.startsWith('[Pi] ctx '));
    if (turn === 3) t.check(reading?.includes(' • running 1 job • ') && !reading.includes('tools +'),
      'a text-only turn lost its snapshot when the job finished');
    if (turn === 4) t.check(reading && !reading.includes('running'), 'finished job still in the reading');
    if (turn === 4 && contentText(last.content) === pipe) return t.call('codemode', { code: `
      const { id } = await tools.job_run({ command: 'bash -s', stdin: true, notify: false });
      let error;
      try { await tools.send({ to: id, input: 'echo first\\nexit\\n#' + 'x'.repeat(2 << 20) }); }
      catch (e) { error = String(e); }
      const { results: [job] } = await tools.wait({ completionOf: id });
      return [error, job.output, job.exitCode];` });
    if (turn === 5 && last.toolName === 'codemode') {
      const [error, output, exit] = JSON.parse(last.content.at(-1).text);
      t.check(/(?:EPIPE|ECONNRESET).*input may already have reached the job/i.test(error) && output === 'first\n' && exit === 0,
        'broken pipe did not warn of partial delivery');
      return 'Checked';
    }
    const data = JSON.parse(contentText(last.content));
    if (turn === 2) {
      job = data.id;
      return 'Running';
    }
    t.check(data.from === job && data.completion.output === 'checked', 'expected a job completion');
    delivered++;
    return 'Received';
  },
  async run(t) {
    await t.prompt('Run the check');
    writeFileSync(`${t.project}/release`, 'ready');
    await t.settle({ within: 5 });
    t.check(delivered === 1, 'one job notice');
    const states: string[] = [];
    for (const line of readFileSync(`${t.project}/activity.jsonl`, 'utf8').trim().split('\n')) {
      const { status, data } = JSON.parse(line);
      deepStrictEqual(status, data);
      t.check(data.sessionId === root && typeof data.visibleCount === 'number', 'root job status');
      const state = `${data.running}/${data.busy}`;
      if (state !== states.at(-1)) states.push(state);
    }
    deepStrictEqual(states.slice(-3), ['true/true', 'false/true', 'false/false']);
    // A batch larger than the pipe can execute its first command before send fails.
    await t.prompt(pipe);
  },
} satisfies Scenario;
