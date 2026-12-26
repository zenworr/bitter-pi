import { deepStrictEqual } from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import type { Request, Scenario } from 'pi-extcheck';

// Inspect the provider request, not the idle base prompt or the tool registry.
let switchStep = 0, prefix: Request['messages'] = [];
const requests: Pick<Request, 'systemPrompt' | 'tools'>[] = [];

export default {
  session: 0,
  pi: {
    extensions: ['builtin:codemode', 'lib/system-tools.ts'], contextFiles: true, trust: 'allow',
    models: [{ id: 'bench', contextWindow: 272000 }, { id: 'other', contextWindow: 128000 }],
    settings: { compaction: { reserveTokens: 16384, modelOverrides: { 'faux/other': { reserveTokens: 8000, keepRecentTokens: 4000 } } } },
  },
  files: () => ({ 'project/AGENTS.md': 'Project convention.', 'agent/APPEND_SYSTEM.md': 'Appended policy.' }),
  model({ systemPrompt, tools, model, messages }, t) {
    if (switchStep) {
      // Switch after Pi has already copied the run's initial prompt options.
      const changed = switchStep >= 3;
      t.check(model.id === (changed ? 'other' : 'bench') && systemPrompt.includes(
        'automatically compacts above ' + (changed ? '120,000' : '255,616') + ' tokens') &&
        (!changed || systemPrompt.includes('approximately 4,000 tokens')), 'wrong compaction facts on model switch');
      deepStrictEqual(messages.slice(0, prefix.length), prefix, 'model switch changed the cached prefix');
      prefix = messages;
      return switchStep++ <= 3 ? t.call('read', { path: 'AGENTS.md' }) : 'Updated.';
    }
    requests.push({ systemPrompt, tools });
    return 'OK';
  },
  async run(t) {
    async function inspect(selection: string, override?: string, input = 'check policy') {
      await t.prompt('/select-tools ' + selection);
      await t.prompt(input, { ends: 'well' });
      t.check(requests.length === 1, 'one provider request per inspection');
      const { systemPrompt: prompt, tools } = requests.shift()!;
      const names = selection.split(' '), code = names.includes('codemode');
      const expected = names.filter(name => !code || name !== 'browser').sort();
      const actual = tools.map(tool => tool.name).sort();
      t.check(actual.join() === expected.join(), `expected ${expected}, got ${actual}`);
      const once = (text: string, enabled = true) => t.check(prompt.split(text).length === (enabled ? 2 : 1),
        `${selection}: expected ${text} ${enabled ? 'once' : 'absent'}`);
      once('Project convention.');
      once('Appended policy.');
      once('coding agent running inside Pi', !override);
      once('<bitter_pi>', !override);
      once('[Pi] ctx', !override);
      once('tools +18k/2m18s', !override);
      once('Temporary policy.', override === 'Temporary policy.');
      once('Personal policy.', override === 'Personal policy.');
      if (override) {
        t.check(prompt.startsWith(override), `expected ${override}`);
        return;
      }
      once('Keep local notes.');
      once('Code Mode runs', code);
      once('context usage', names.includes('session'));
      once('Subagents are separate', names.includes('agent_run'));
      once('Background jobs', names.includes('job_run'));
      once('user’s browser', names.includes('browser'));
      once('oldText', false);
      for (const tool of tools) {
        if (tool.name === 'codemode') t.check(tool.description.includes('tools.browser') === names.includes('browser'), 'nested Browser availability');
        if (tool.name === 'browser') t.check(tool.parameters.required.includes('method'), 'direct Browser requires a method');
        if (tool.name === 'edit') t.check(/unique.*must not overlap/.test(tool.parameters.properties.edits.items.properties.oldText.description), 'edit carries match constraints');
      }
    }

    const nested = 'read codemode browser agent_run job_run';
    await inspect(nested);
    await inspect('read codemode session');
    await inspect('edit browser');
    await inspect('read session', 'Temporary policy.', 'temporary override');
    await inspect('read session');

    const path = `${t.home}/agent/SYSTEM.md`;
    writeFileSync(path, 'Personal policy.');
    await t.prompt('/reload');
    await inspect('read session', 'Personal policy.');
    unlinkSync(path);
    await t.prompt('/reload');
    await inspect(nested);
    await inspect('read session');
    switchStep = 1;
    await t.prompt('Check the model change');
    await t.prompt('Continue on the selected model');
    t.check(switchStep === 6, 'extra inference after model switch');
  },
} satisfies Scenario;
