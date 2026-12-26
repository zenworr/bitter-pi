import type { Scenario } from 'pi-extcheck';
import { call, native, say, serve, textOf, type Input } from './lib/responses.ts';

const corrections = ['Use exactly Inter, Arial, sans-serif.', 'Report only. Do not edit.'];
const css = (name: string) => Array.from({ length: 1000 }, (_, i) => `.${name}-${i} { font-family: Verdana, sans-serif; }`).join('\n');

export default {
  session: 0,
  files: () => ({
    'project/base.css': css('base'),
    'project/theme.css': css('theme'),
    'agent/extensions/steer.ts': `export default function (pi) {
      pi.on('tool_call', e => {
        if (e.toolName === 'read' && e.input.path === 'base.css') {
          for (const text of ${JSON.stringify(corrections)}) pi.sendUserMessage(text, { deliverAs: 'steer' });
        }
      });
    }`,
  }),
  pi: {
    env: { OPENAI_API_KEY: 'offline-fixture' },
    settings: { steeringMode: 'all', cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 20000 } },
  },
  model({ kind, messages }, t) {
    const text = JSON.stringify(messages);
    t.check(kind === 'main' && text.includes('Portable summary.') && !text.includes('.base-999'), 'expected the converted checkpoint');
    const kept = messages.filter(m => m.role === 'user' && corrections.includes(textOf(m)));
    t.check(kept.length === 2 && kept.every((m, i) => textOf(m) === corrections[i]), 'switch lost, reordered or duplicated steering');
    const result = messages.find(m => m.role === 'toolResult' && textOf(m).includes('.theme-999'));
    t.check(result?.role === 'toolResult' && messages.some(m => m.role === 'assistant' &&
      m.content.some(c => c.type === 'toolCall' && c.id === result.toolCallId && c.arguments.path === 'theme.css')), 'missing recent read or result');
    return 'Report ready.';
  },
  async run(t) {
    let warm: Input[] = [], requests = 0;
    const stop = serve(({ input, cut, checkpoints }) => {
      switch (++requests) {
        case 1: return call('read', { path: 'base.css' });
        case 2:
          warm = input;
          t.check(corrections.every(c => input.some(m => textOf(m) === c)) && JSON.stringify(input).includes('.base-999'), 'missing initial read or steering');
          return call('read', { path: 'theme.css' });
        case 3: return say('Both stylesheets inspected.');
        case 4: {
          const start = warm.findIndex(m => textOf(m) === corrections[0]);
          t.check(cut && JSON.stringify(input.slice(0, -1)) === JSON.stringify(warm.slice(0, start)), 'expected cached prefix ending before both corrections');
          return native('cmp_styles', 'opaque-styles');
        }
        default:
          t.check(requests === 5 && checkpoints.length === 1 && textOf(input.at(-1)!).startsWith('Write a concise handoff') &&
            !corrections.some(c => input.some(m => textOf(m) === c)), 'handoff should receive only the older prompts and checkpoint');
          return say('Portable summary.');
      }
    });
    try {
      await t.prompt('/model openai/gpt-6.3-astra');
      await t.prompt('Compare the fonts in base.css and theme.css.');
      await t.prompt('/compact');
      await t.prompt('/model faux/bench');
      await t.prompt('What did you find?');
      await t.sees(/Report ready/);
      t.check(requests === 5, 'expected a native cut and one handoff');
    } finally { stop(); }
  },
} satisfies Scenario;
