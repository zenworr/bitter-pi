import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// A factory with side effects must be excluded before Pi calls it. Its
// neighbor should still run once in the root, program and both agents.
const fixture = (name: string, register = '') => `
  import { appendFileSync } from 'node:fs';
  export default function (pi) {
    appendFileSync('loads', '${name}');
    ${register}
  }`;

export default {
  session: 0,
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  files: () => ({
    'agent/extensions/display.ts': fixture('D'),
    'agent/extensions/neighbor.ts': fixture('N', `
      pi.on('session_start', (_, ctx) => {
        if (ctx.mode !== 'tui') return;
        pi.events.on('bitter-pi:children:root-only', exclude => exclude(process.env.PI_CODING_AGENT_DIR + '/extensions/display.ts'));
      });`),
  }),
  model({ agent, messages, tools }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (last.role === 'user') {
      if (!agent) {
        const program = tools.find(tool => tool.name === 'job_run')?.parameters.properties.code.description;
        t.check(/subagents.*stop when the job ends/i.test(program), 'job caller not told when delegated work stops');
        return t.call('job_run', { code: `
          const pool = await tools.processes();
          const agent = await tools.agent_run({ subagent_type: 'general-purpose', prompt: 'Delegate', description: 'Delegate', notify: false });
          if (pool.depth !== 0 || pool.freeSlots !== 10 || agent.depth !== 1 || agent.freeSlots !== 9) throw Error('job capacity');
          return (await tools.wait({ completionOf: agent.id })).results[0].result;` });
      }
      if (text === 'Inspect') return 'Checked';
      return t.call('agent_run', { subagent_type: 'general-purpose', prompt: 'Inspect', description: 'Inspect', notify: false });
    }
    const data = JSON.parse(text);
    if (last.toolName === 'agent_run') t.check(data.depth === 2 && data.freeSlots === 8, 'wrong worker depth or count');
    if (last.toolName !== 'wait') return t.call('wait', { completionOf: data.id });
    const [row] = data.results;
    if (agent) return row.result;
    t.check(row.reason === 'completed' && row.output.trim().endsWith('Checked'), 'missing nested result at the root: ' + row.error);
    return 'Collected';
  },
  async run(t) {
    const loads = () => [...readFileSync(`${t.project}/loads`, 'utf8')].sort().join('');
    deepStrictEqual(loads(), 'DN');
    await t.prompt('Run');
    deepStrictEqual(loads(), 'DNNNN');
    await t.prompt('/reload');
    deepStrictEqual(loads(), 'DDNNNNN');
    await t.prompt('Repeat');
    deepStrictEqual(loads(), 'DDNNNNNNNN');
  },
} satisfies Scenario;
