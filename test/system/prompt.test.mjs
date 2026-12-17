import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, getDocsPath, getExamplesPath,
  getReadmePath, initTheme, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import pkg from '../../package.json' with { type: 'json' };
import system from '../../extensions/system.ts';

initTheme('dark');

// Capture what reaches the model, not the SDK's idle base prompt.
async function fixture(t, { suite = false, link = false, mode, before, after, custom, customTools } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-prompt-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  if (custom) writeFileSync(join(cwd, 'SYSTEM.md'), custom);
  const settingsManager = SettingsManager.inMemory({ defaultTools: mode ? ['+codemode'] : undefined, retry: { enabled: false } });
  const root = resolve(import.meta.dirname, '../..');
  const source = link ? join(cwd, 'linked') : root;
  if (link) symlinkSync(root, source, 'junction');
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [mode && createCodemodeExtension({ mode }), before, !suite && system, after].filter(Boolean),
    additionalExtensionPaths: suite ? pkg.pi.extensions.map(p => resolve(source, p)) : [],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, customTools,
    modelRuntime, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd) });
  const errors = [];
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
  });
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  return async names => {
    if (names) session.setActiveToolsByName(names);
    let sent;
    faux.setResponses([({ messages }) => {
      sent = { text: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages).map(t => t.name),
        systems: messages.filter(m => m.role === 'system').length };
      return fauxAssistantMessage('ok');
    }]);
    await session.prompt('check');
    assert.equal(session.getLastAssistantText(), 'ok');
    return sent;
  };
}

const intro = /^You are a coding agent running inside Pi\./;
const hook = change => pi => { pi.on('before_agent_start', ({ systemPromptOptions }) => change(systemPromptOptions)); };

test('standalone System keeps Pi context, documentation and edit constraints, without advertising other extensions', async t => {
  const prompt = await fixture(t, { before: hook(o => {
    o.contextFiles.push({ path: '/project/AGENTS.md', content: 'Project policy.' });
    o.skills.push({ name: 'review', description: 'Review changes.', filePath: '/review/SKILL.md' });
    o.appendSystemPrompt = 'Appended policy.';
    o.sections.local = 'Local section.';
  }) });
  const { text, tools } = await prompt();
  assert.match(text, intro);
  assert.deepEqual(tools, ['read', 'bash', 'edit', 'write']);
  for (const s of [getReadmePath(), getDocsPath(), getExamplesPath(), 'docs/extensions.md', 'examples/extensions/',
    'Project policy.', 'Appended policy.', 'Local section.', '/review/SKILL.md', '<model>', '<cwd>', 'match exactly once', 'must not overlap']) assert(text.includes(s), s);
  assert.doesNotMatch(text, /Use read|Use edit|Use write|Code Mode runs|subagents|background|compaction|archive tool/);
});

test('the full package tracks tool selection across runs without patching unchanged prompts', async t => {
  const prompt = await fixture(t, { suite: true, mode: 'on' });
  const first = await prompt();
  assert.match(first.text, intro);
  for (const s of ['Code Mode runs', 'batch tool calls', 'concurrently', 'later scripts', 'run Bash commands or Code Mode scripts in the background', 'delegate work',
    'automatic compaction', 'compact tool', 'before compaction', 'archive tool', 'history expires', 'archive expires', 'store_keys']) assert(first.text.includes(s), s);
  assert.doesNotMatch(first.text, /Use codemode to batch/);
  assert.deepEqual(await prompt(), first);
  const reduced = await prompt(['session', 'read']);
  assert.match(reduced.text, /session tool/);
  assert.doesNotMatch(reduced.text, /Code Mode runs|subagents|background|compact tool|history tool|archive tool|expires|oldText|store_keys/);
  assert.deepEqual(reduced.tools.sort(), ['read', 'session']);
  assert.equal((await prompt(first.tools)).text, first.text);
});

test('a symlinked package still describes its tools', async t => {
  const prompt = await fixture(t, { suite: true, link: true });
  const { text } = await prompt();
  assert.match(text, /delegate work/);
  assert.match(text, /session tool/);
  assert.match(text, /history tool/);
});

test('Code Mode only keeps hidden tools out of the direct instructions', async t => {
  const prompt = await fixture(t, { suite: true, mode: 'only' });
  const { text, tools } = await prompt();
  assert.deepEqual(tools.sort(), ['codemode', 'compact']);
  assert.match(text, /Code Mode runs/);
  assert.match(text, /compact tool/);
  assert.match(text, /<codemode>[^]*history/);
  assert.doesNotMatch(text.match(/<bitter_pi>([^]*?)<\/bitter_pi>/)[1], /the history tool|session tool|oldText|archive expires/i);
});

test('preserves third-party snippets, guidelines and sections, even from later handlers and namesakes', async t => {
  const prompt = await fixture(t, {
    customTools: [{ name: 'session', label: 'Calendar', description: 'Calendar', parameters: { type: 'object', properties: {} },
      promptSnippet: 'List meetings', promptGuidelines: ['Private calendar.'], execute: async () => ({ content: [] }) }],
    after: hook(o => {
      o.sections.docs = 'Local docs.';
      o.promptGuidelines.push('Local rule.', 'Local rule.');
      o.toolGuidelines.read.push('Read policy.');
      o.toolSnippets.read = 'Read the remote workspace.';
    }),
  });
  const { text } = await prompt();
  for (const s of ['session: List meetings', 'Private calendar.', 'Local rule.', 'Read policy.', 'read: Read the remote workspace.', 'Local docs.']) assert.equal(text.split(s).length, 2, s);
  assert.doesNotMatch(text, /automatic compaction|Pi manual/);
  assert.doesNotMatch((await prompt(['read'])).text, /List meetings|Private calendar/);
});

test('SYSTEM.md and explicit overrides before or after System take precedence', async t => {
  for (const config of [{ custom: 'Personal policy.' }, ...['before', 'after'].flatMap(position => [
    { [position]: hook(o => { o.customPrompt = 'Personal policy.'; }) },
    { [position]: hook(() => ({ systemPrompt: 'Personal policy.' })) },
  ])]) {
    const prompt = await fixture(t, config);
    const { text } = await prompt();
    assert.match(text, /^Personal policy\./);
    assert.doesNotMatch(text, /<bitter_pi>|<docs>|coding agent/);
  }
});
