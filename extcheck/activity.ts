import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// Finish after the parent goes idle. A job that is only awaiting delivery
// must still block maintenance, but it no longer has a running process.
let root = '', job = '', delivered = 0;
export default {
  session: 0,
  pi: { extensions: ['lib/lifecycle.ts'] },
  model({ turn, messages, sessionId }, t) {
    if (turn === 1) {
      root = sessionId;
      return t.call('job_run', {
        command: 'until test -f release; do sleep .02; done; printf checked', notify: true, timeoutSeconds: 10,
      });
    }
    const data = JSON.parse(contentText(messages.at(-1).content));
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
  },
} satisfies Scenario;
