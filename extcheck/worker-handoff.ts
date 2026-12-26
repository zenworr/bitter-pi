import { existsSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario, Tools } from 'pi-extcheck';
import { call, native, refuse, say, serve, textOf } from './lib/responses.ts';
import { latest } from './lib/turn.ts';

const work = 'Evidence before compaction W321', assignment = 'New assignment A212';
const requests: string[] = [];
let phase: 'warm' | 'failure' | 'preflight' | 'save' | 'cold';

const denied = () => phase === 'failure' || phase === 'preflight';

function source(t: Tools) {
  return serve(({ input, cut, model, checkpoints }) => {
    const last = textOf(latest(input));
    const opaque = `opaque-${phase === 'cold' ? 'save' : phase}`;
    t.check(model === 'gpt-5.4' && !JSON.stringify(input).includes(assignment), 'new assignment sent to the source');
    if (cut) {
      requests.push('cut');
      return native(`cmp-${phase}`, opaque);
    }
    if (last.startsWith(work)) {
      requests.push('work');
      return call('bash', { command: 'printf "evidence: %0300d" 1' });
    }
    if (last.startsWith('evidence:')) {
      requests.push('tool');
      return call('compact', {});
    }
    t.check(checkpoints.length === 1 && checkpoints[0].encrypted_content === opaque, 'wrong worker checkpoint');
    if (last.startsWith('Write a concise handoff')) {
      requests.push('handoff');
      return denied() ? refuse(403, 'access_denied', 'Source access denied J891') : say('Converted history J891');
    }
    // The destination can only prepare another cut if there is work after the checkpoint.
    if (denied() && last.startsWith('Context compacted.')) {
      requests.push('log');
      return call('bash', { command: 'printf "log entry %020000d" 1' });
    }
    t.check(last.startsWith(denied() ? 'log entry' : 'Context compacted.'), 'unexpected source request');
    requests.push('reply');
    return say('Original report A000', phase === 'preflight' ? 190_000 : 150_000);
  });
}

export default {
  session: 0, timeout: 40,
  files: () => ({
    'agent/extensions/preflight.ts': `
      import { writeFileSync } from 'node:fs';
      export default function (pi) {
        pi.on('session_compact_failed', (e, ctx) => {
          if (!ctx.signal && ctx.model?.id === 'second' && e.reason === 'threshold') writeFileSync('preflight', '');
        });
      }`,
  }),
  pi: {
    models: [{ id: 'bench' }, { id: 'second', contextWindow: 200_000 }], env: { OPENAI_API_KEY: 'offline-fixture' },
    settings: { cacheWarming: 'off', compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 40 }, retry: { enabled: false } },
  },
  model({ agent, model, messages }, t) {
    if (agent) {
      requests.push('destination');
      const body = JSON.stringify(messages);
      t.check(model.id === 'second' && body.includes('Converted history J891') && body.includes('Original report A000') &&
        body.includes(assignment) && !/opaque-|Earlier history is in a native checkpoint/.test(body), 'unsafe or incomplete worker handoff');
      return 'Updated report';
    }
    const last = latest(messages);
    const resume = (resume: string) => t.call('agent_run', { resume, model: 'faux/second', notify: false, description: 'Resume', prompt: assignment });
    if (last.role === 'user') {
      if (phase === 'cold') {
        const receipt = messages.findLast(m => m.role === 'toolResult' && m.toolName === 'agent_run');
        return resume(JSON.parse(contentText(receipt.content)).id);
      }
      return t.call('agent_run', { subagent_type: 'general-purpose', model: 'openai/gpt-5.4', notify: false, description: 'Review', prompt: work });
    }
    const data = JSON.parse(contentText(last.content));
    if (last.toolName === 'agent_run') return t.call('wait', { completionOf: data.id });
    const [row] = data.results;
    if (row.invocation === 1) {
      t.check(row.state === 'completed' && row.result === 'Original report A000', 'initial worker did not finish');
      if (phase !== 'save') return resume(row.id);
    } else if (denied()) {
      t.check(existsSync(`${t.project}/preflight`) === (phase === 'preflight'), `wrong preflight path: ${phase}`);
      t.check(row.state === 'error' && row.error?.includes('Source access denied J891'), `lost handoff failure (${phase}): ${row.error}`);
    } else t.check(row.state === 'completed' && row.result === 'Updated report', 'worker did not resume');
    return 'Collected';
  },
  run: [async t => {
    const stop = source(t);
    try {
      for (phase of ['warm', 'failure', 'preflight', 'save'] as const) {
        requests.length = 0;
        await t.prompt(`Review: ${phase}`);
        const suffix = phase === 'warm' ? ',handoff,destination' : denied() ? ',handoff' : '';
        t.check(requests.join() === `work,tool,cut,${denied() ? 'log,' : ''}reply${suffix}`, `${phase} requests: ${requests}`);
      }
    } finally { stop(); }
  }, async t => {
    phase = 'cold';
    const stop = source(t);
    try {
      await t.prompt('Reopen the saved worker');
      t.check(requests.join() === 'handoff,destination', `cold requests: ${requests}`);
    } finally { stop(); }
  }],
} satisfies Scenario;
