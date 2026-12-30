import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { loadSkills, createReadToolDefinition } from '@earendil-works/pi-coding-agent';
import { call, launch, open, workspace } from './fixture.mjs';

test('a supplied skill is readable and its command metadata is private to each child', async t => {
  const cwd = workspace(), agentDir = join(cwd, 'agent'), dir = join(cwd, 'procedure');
  mkdirSync(dir);
  const path = join(dir, 'SKILL.md');
  writeFileSync(path, '---\nname: procedure\ndescription: complete an inspection\n---\nFILE-CONTENT');
  const { skills, diagnostics } = loadSkills({ cwd, agentDir, skillPaths: [path], includeDefaults: false });
  assert.deepEqual(diagnostics, []);
  const catalogs = [];
  const root = await open(t, { cwd, agentDir, skills,
    profiles: { normal: {}, disabled: { skills: false }, next: {} },
    builtins: dir => [createReadToolDefinition(dir)], selected: ['read'],
    childExtensions: [pi => pi.on('before_agent_start', () => {
      const command = pi.getCommands().find(c => c.name === 'skill:procedure');
      catalogs.push(command?.sourceInfo.source);
      if (command) command.sourceInfo.source = 'changed';
    })],
    respond({ messages, tools, results }) {
      const p = getCurrentSystemPrompt(messages);
      if (!p.includes(path)) return 'absent';
      if (!tools.includes('read')) return 'visible-without-reader';
      if (!results.read) return call('read', { path });
      return results.read.includes('FILE-CONTENT') ? 'read' : 'missing';
    },
  });
  async function invoke(tool, args) {
    return (await root.session.getToolDefinition(tool).execute('probe', args, undefined, undefined,
      root.session.extensionRunner.createToolContext('probe'))).structuredContent;
  }
  const observed = {};
  for (const stage of ['normal', 'disabled', 'next']) {
    const { id } = await invoke('agent_run', launch(stage));
    const { results: [leaf] } = await invoke('wait', { completionOf: id, timeout_ms: 10000 });
    assert.equal(leaf.state, 'completed', JSON.stringify(leaf));
    observed[stage] = leaf.result;
  }
  assert.deepEqual(observed, { normal: 'read', disabled: 'absent', next: 'read' });
  assert.ok(catalogs[0]);
  assert.deepEqual(catalogs, [catalogs[0], undefined, catalogs[0]]);
});
