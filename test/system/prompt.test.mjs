import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, createToolSearchExtension, DefaultResourceLoader, getDocsPath, getExamplesPath,
  getReadmePath, initTheme, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import pkg from '../../package.json' with { type: 'json' };
import system from '../../extensions/system.ts';

initTheme('dark');

// Capture what reaches the model, not the SDK's idle base prompt.
async function fixture(t, { suite = false, link = false, mode, before, after, custom, customTools, excludeTools } = {}) {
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
    additionalExtensionPaths: suite ? (suite === true ? pkg.pi.extensions : suite.map(name => `extensions/${name}.ts`))
      .map(p => resolve(source, p)) : [],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, customTools, excludeTools,
    modelRuntime, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd) });
  const errors = [];
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
  });
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  return async (names, ...responses) => {
    if (names) session.setActiveToolsByName(names);
    let sent;
    faux.setResponses([...responses, ({ messages }) => {
      const declarations = getCurrentTools(messages);
      sent = { active: session.getActiveToolNames(), text: getCurrentSystemPrompt(messages), tools: declarations.map(t => t.name), declarations,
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

test('standalone System keeps Pi context and documentation, leaving edit constraints to the tool', async t => {
  const prompt = await fixture(t, { before: hook(o => {
    o.contextFiles.push({ path: '/project/AGENTS.md', content: 'Project policy.' });
    o.skills.push({ name: 'review', description: 'Review changes.', filePath: '/review/SKILL.md' });
    o.appendSystemPrompt = 'Appended policy.';
    o.sections.local = 'Local section.';
  }) });
  const { text, tools, declarations } = await prompt();
  assert.match(text, intro);
  assert.deepEqual(tools, ['read', 'bash', 'edit', 'write']);
  for (const s of [getReadmePath(), getDocsPath(), getExamplesPath(), 'docs/extensions.md', 'examples/extensions/',
    'Project policy.', 'Appended policy.', 'Local section.', '/review/SKILL.md', '<model>', '<cwd>']) assert(text.includes(s), s);
  const edit = declarations.find(t => t.name === 'edit');
  assert.match(edit.parameters.properties.edits.items.properties.oldText.description, /unique.*must not overlap/);
  assert.match(text, /Pi automatically compacts above [\d,]+ tokens\. Compaction summarizes older messages/);
  assert.doesNotMatch(text, /oldText|Use read|Use edit|Use write|Code Mode|Subagents|Background|across projects|browser|desktop/i);
});

test('the prompt decodes turn readings exactly once, even when the session tool is excluded', async t => {
  for (const excludeTools of [[], ['session']]) {
    const prompt = await fixture(t, { suite: ['system', 'session'], excludeTools });
    const { text } = await prompt();
    assert.equal(text.match(/\[Pi\] ctx/g)?.length, 1);
    assert.doesNotMatch(text, /jobs and other agents/);
    assert.match(text, /estimated tokens used \(including tool results\) \/ context window/);
    assert.match(text, /tools \+18k\/2m18s.*18,000 tokens.*whole batch.*UTC.*\? means unknown/);
  }
  const standalone = await fixture(t);
  assert.doesNotMatch((await standalone()).text, /\[Pi\] ctx/);
});

test('additional built-ins do not repeat their stock snippets', async t => {
  const prompt = await fixture(t);
  const names = ['find', 'grep', 'ls'];
  const { text, tools } = await prompt(names);
  assert.deepEqual(tools.sort(), names);
  assert.doesNotMatch(text, /^(find|grep|ls):/m);
});

test('a reaching namesake with similar prose is not Code Mode', async t => {
  const prompt = await fixture(t, { customTools: [{ name: 'codemode', label: 'Coverage', exposure: 'model-only',
    description: 'Run JavaScript in a sandbox to report coverage', parameters: { type: 'object', properties: {} },
    reachesTools: () => 'all', promptSnippet: 'Report coverage', execute: async () => ({ content: [] }) }] });
  const { text } = await prompt(['codemode']);
  assert.match(text, /codemode: Report coverage/);
  assert.doesNotMatch(text, /Code Mode runs|store values/);
});

test('tool_search changes declarations immediately; the next run describes only visible tools', async t => {
  for (const hidden of [false, true]) {
    const prompt = await fixture(t, { before: createToolSearchExtension(), customTools: [{
      name: 'inches', label: 'Inches', description: 'Measure distance', exposure: 'deferred',
      parameters: { type: 'object', properties: {} }, promptSnippet: 'Measure length', promptGuidelines: ['Inputs in inches.'],
      prepareLoadout: () => hidden ? { hiddenDeclarations: ['inches'] } : undefined,
      execute: async () => ({ content: [] }),
    }] });
    const found = await prompt(['tool_search'], fauxAssistantMessage([fauxToolCall('tool_search', { query: 'inches' })], { stopReason: 'toolUse' }));
    assert(found.active.includes('inches'));
    assert.equal(found.tools.includes('inches'), !hidden);
    if (hidden) assert.doesNotMatch(found.text, /Measure length|Inputs in inches/);
    const next = await prompt();
    for (const fact of ['inches: Measure length', 'Inputs in inches.']) assert.equal(next.text.includes(fact), !hidden);
  }
});

test('the full package tracks tool selection across runs without patching unchanged prompts', async t => {
  const prompt = await fixture(t, { suite: true, mode: 'on' });
  const first = await prompt();
  assert.match(first.text, intro);
  assert.match(first.text, /“running” counts jobs and other agents on this branch.*\+1 queued/);
  for (const s of ['Code Mode runs', 'concurrently', 'store values', 'Bash commands or JavaScript programs',
    'Subagents are separate', 'exchange messages', 'collect results', 'cancel work', 'automatic compaction',
    'compact your working context', 'before compaction', 'across projects', 'store_keys', 'the user’s browser', 'the user’s desktop']) assert(first.text.includes(s), s);
  assert.match(instructions(first, 'history'), /(?:history|Path) expires at run end/);
  assert.doesNotMatch(instructions(first, 'history'), /script end/);
  assert.match(instructions(first, 'archive'), /Archive result paths expire at the end of the run|File expires at run end/);
  assert.doesNotMatch(first.text, /Use codemode to batch/);
  assert.deepEqual(await prompt(), first);
  const reduced = await prompt(['session', 'read']);
  assert.match(reduced.text, /context usage/);
  assert.doesNotMatch(reduced.text, /Code Mode|Subagents|Background|compact your|transcript|across projects|expire|oldText|store_keys|browser|desktop/i);
  assert.deepEqual(reduced.tools.sort(), ['read', 'session']);
  assert.equal((await prompt(first.active)).text, first.text);
});

for (const [name, target, contract] of [
  ['browser', 'browser', /Chrome DevTools Protocol/],
  ['computer', 'desktop', /desktop/i],
]) {
  const capability = `You can inspect and control the user’s ${target} when access is enabled.`;
  const mentioned = new RegExp(`tools\\.${name}\\b|user’s ${target}`, 'i');
  test(`System describes ${name} only when available, directly or through Code Mode`, async t => {
    const suite = ['system', name];
    const prompt = await fixture(t, { suite, mode: 'on' });
    const nested = await prompt();
    assert(!nested.tools.includes(name));
    assert.match(nested.declarations.find(t => t.name === 'codemode').description, new RegExp(`tools\\.${name}\\b`));
    assert.equal(nested.text.split(capability).length, 2);

    const off = await prompt(nested.active.filter(tool => tool !== name));
    assert.doesNotMatch(off.text, mentioned);
    assert.doesNotMatch(off.declarations.find(t => t.name === 'codemode').description, mentioned);

    const direct = await prompt(nested.active.filter(tool => tool !== 'codemode'));
    const tool = direct.declarations.find(tool => tool.name === name);
    assert.match(tool.description, contract);
    assert.deepEqual(tool.parameters.required, ['method']);
    assert.equal(direct.text.split(capability).length, 2);
    assert.doesNotMatch(direct.text, /<codemode>/);
    assert.equal((await prompt(nested.active)).text, nested.text);

    const namesake = await fixture(t, { mode: 'on', customTools: [{ name, label: 'Files',
      description: 'Browse files', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) }] });
    assert.doesNotMatch((await namesake()).text, mentioned);

    const excluded = await fixture(t, { suite, mode: 'on', excludeTools: [name] });
    for (const names of [undefined, ['read']]) {
      const { text, tools } = await excluded(names);
      assert(!tools.includes(name));
      assert.doesNotMatch(text, mentioned);
    }
  });
}

test('Browser and Computer are described together in both declaration modes', async t => {
  const suite = ['system', 'browser', 'computer'];
  const prompt = await fixture(t, { suite, mode: 'on' });
  const nested = await prompt();
  assert(!nested.tools.includes('browser') && !nested.tools.includes('computer'));
  const { description } = nested.declarations.find(t => t.name === 'codemode');
  for (const pattern of [/tools\.browser\b/, /tools\.computer\b/]) assert.match(description, pattern);
  for (const target of ['browser', 'desktop']) assert(nested.text.includes(`control the user’s ${target} when`), target);
});

test('shared controls describe only visible operations, independently of launch tools', async t => {
  const prompt = await fixture(t, { suite: true });
  for (const [tool, expected] of [['send', 'send messages'], ['wait', 'receive messages and collect results'],
    ['processes', 'discover live peers and inspect results'], ['stop', 'cancel work']]) {
    const { text } = await prompt([tool]);
    assert.equal(text.match(/Processes have unique IDs. You can ([^.]+)\./)?.[1], expected);
    assert.equal(text.includes('wake the idle main session'), tool === 'send');
    assert.doesNotMatch(text, /Background jobs|Subagents are separate|Code Mode/);
  }
});

test('a symlinked package describes Bash-only jobs and direct branch history without Code Mode', async t => {
  const prompt = await fixture(t, { suite: true, link: true });
  const { text, declarations } = await prompt();
  assert.match(text, /Subagents are separate/);
  assert.match(text, /Background jobs run Bash commands independently/);
  assert.match(text, /context usage/);
  assert.match(text, /transcript of this conversation branch/);
  assert.doesNotMatch(text, /Code Mode|script end|JavaScript/);
  assert.doesNotMatch(JSON.stringify(declarations), /Code Mode|JavaScript|tools.sleep/);
  const history = declarations.find(t => t.name === 'history');
  assert.doesNotMatch(history.parameters.properties.id.description, /parentId|snapshot/);
});

test('independent extensions describe only the transcripts they can export', async t => {
  for (const ext of ['archive', 'history', 'agents']) {
    const prompt = await fixture(t, { suite: ['system', ext] });
    const { text, declarations } = await prompt();
    assert.equal(text.includes('across projects'), ext === 'archive');
    assert.equal(text.includes('before compaction'), ext === 'history');
    const archive = declarations.find(t => t.name === 'archive');
    assert.doesNotMatch(text.split('<bitter_pi>')[1], /Claude Code|Codex|OpenCode|Code Mode|script end/i);
    if (ext === 'archive') {
      assert.match(archive.description, /Codex: sessions\/ only, not archived_sessions\//);
      assert.doesNotMatch(JSON.stringify(archive), /Claude Code|OpenCode|Code Mode|script end/i);
    } else assert.equal(archive, undefined);
    const history = declarations.find(t => t.name === 'history');
    if (ext === 'archive') assert.equal(history, undefined);
    if (ext === 'history') assert.deepEqual(history.parameters.properties, {});
    if (ext === 'agents') {
      assert.deepEqual(history.parameters.required, ['id']);
      assert.doesNotMatch(JSON.stringify(history), /current (conversation )?branch|snapshot|parentId/);
    }
  }
});

function instructions({ text, declarations }, name) {
  return text + '\n' + declarations.find(tool => tool.name === name).description;
}

test('standalone History states path lifetimes across Code Mode changes', async t => {
  const prompt = await fixture(t, { suite: ['history'], mode: 'on' });
  for (const names of [undefined, ['history'], ['history', 'codemode']]) {
    const request = await prompt(names);
    const history = instructions(request, 'history');
    assert.match(history, /(?:history|Path) expires at run end/);
    assert.match(history, /refresh can extend or replace.*at export time/);
    assert.doesNotMatch(history, /script end/);
  }
});

test('Code Mode only keeps hidden tools out of the direct instructions', async t => {
  const prompt = await fixture(t, { suite: true, mode: 'only' });
  const { text, tools } = await prompt();
  assert.deepEqual(tools.sort(), ['codemode', 'compact']);
  assert.match(text, /Code Mode runs/);
  assert.match(text, /compact your working context/);
  assert.match(text, /<codemode>[^]*history[^]*Path expires at run end/);
  assert.match(text, /<codemode>[^]*?\bbrowser\b/);
  assert.match(text, /<codemode>[^]*?\bcomputer\b/);
  assert.doesNotMatch(text.match(/<bitter_pi>([^]*?)<\/bitter_pi>/)[1], /transcript|context usage|oldText|archive|Background jobs|Subagents|Processes|browser|desktop/);
});

test('preserves third-party snippets, guidelines and sections, even from later handlers and namesakes', async t => {
  const prompt = await fixture(t, {
    customTools: [{ name: 'session', label: 'Calendar', description: 'Calendar', parameters: { type: 'object', properties: {} },
      promptSnippet: 'List meetings', promptGuidelines: ['Private calendar.'], execute: async () => ({ content: [] }) }],
    after: hook(o => {
      o.sections.docs = 'Local docs.';
      o.promptGuidelines.push('Local rule.', 'Local rule.');
      o.toolGuidelines.read.push('Read policy.');
      o.toolGuidelines.edit.push('Edit policy.');
      o.toolSnippets.read = 'Read the remote workspace.';
    }),
  });
  const { text } = await prompt();
  for (const s of ['session: List meetings', 'Private calendar.', 'Local rule.', 'Read policy.', 'Edit policy.', 'read: Read the remote workspace.', 'Local docs.']) assert.equal(text.split(s).length, 2, s);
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
