import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Both workers accept the same profile and history grant. Change Pi's disk
// defaults *without* /reload (which would stop both) before the second opens.
const profile = '---\nisolated: true\ntools: read\n---\nAudit the release.';
const task = (prompt: string) => ({ subagent_type: 'audit', prompt, description: prompt, inherit_context: true, notify: false });
let first = '', second = '', collected = false;

export default {
  session: 0,
  files: () => ({
    'agent/subagents.json': JSON.stringify({ maxConcurrent: 1 }),
    'agent/agents/audit.md': profile,
    'project/version': '42',
  }),
  async model({ agent, messages, systemPrompt, tools }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      t.check(systemPrompt.includes('Audit the release.'), 'worker lost its accepted profile');
      if (last.toolName === 'read') {
        t.check(text.includes('42'), 'first worker could not read the version');
        await t.until('checked');
        return 'Version checked';
      }
      if (text.endsWith('Verify version')) {
        t.check(text.includes('Private release date'), 'first worker did not inherit the parent text');
        deepStrictEqual(tools.map(tool => tool.name), ['read']);
        return t.call('read', { path: 'version' });
      }
      deepStrictEqual(text, 'Review layout', 'queued worker received parent history after -history');
      deepStrictEqual(tools.map(tool => tool.name), [], 'queued worker kept read or gained edit');
      return 'Layout checked';
    }
    if (last.role === 'user') {
      if (text === 'Collect') return t.call('wait', { completionOf: [first, second] });
      return t.call('agent_run', task(first ? 'Review layout' : 'Verify version'));
    }
    const data = JSON.parse(text);
    if (last.toolName === 'agent_run') {
      deepStrictEqual(data.builtins, ['read']);
      if (!first) {
        deepStrictEqual(data.state, 'running');
        first = data.id;
        return 'Checking version';
      }
      deepStrictEqual(data.state, 'queued');
      second = data.id;
      return t.call('wait', { completionOf: second, timeout_ms: 0 });
    }
    const rows = data.results.map(({ id, state, inheritContext, builtins, result }) => [id, state, inheritContext, builtins, result]);
    if (data.event === 'timeout') {
      deepStrictEqual(rows, [[second, 'queued', true, ['read'], undefined]]);
      return 'Layout queued';
    }
    deepStrictEqual(rows, [[first, 'completed', true, ['read'], 'Version checked'],
      [second, 'completed', false, ['read'], 'Layout checked']], 'wrong acceptance or effective history in the results');
    collected = true;
    return 'Collected';
  },
  async run(t) {
    await t.prompt('Private release date: Friday. Verify the version.');
    await t.arrived('checked');
    await t.prompt('Add a layout review');
    const path = `${t.home}/agent/settings.json`, settings = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...settings, defaultTools: ['-read', '-history', '+edit'] }));
    writeFileSync(`${t.home}/agent/agents/audit.md`, '---\ntools: edit\n---\nRevise the release.');
    t.signal('checked');
    await t.prompt('Collect');
    t.check(collected, 'missing worker results');
  },
} satisfies Scenario;
