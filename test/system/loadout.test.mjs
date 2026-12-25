import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme, ModelRuntime,
  SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import browser from '../../extensions/browser.ts';
import computer from '../../extensions/computer.ts';
import system from '../../extensions/system.ts';
import { isCodeMode, ours, owns } from '../../src/shared/loadout.ts';

initTheme('dark');
const root = resolve(import.meta.dirname, '../..');
const names = ['browser', 'computer'];

async function request(t, { factories = [], paths = [], mode = 'on', customTools, excludeTools }) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-loadout-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], codemode: { mode } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [system, ...factories, ...(!customTools?.some(t => t.name === 'codemode') ? [createCodemodeExtension({ mode })] : [])],
    additionalExtensionPaths: paths,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, customTools, excludeTools,
    modelRuntime, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd) });
  try {
    await session.bindExtensions({});
    let tools, text;
    faux.setResponses([({ messages }) => {
      tools = new Map(getCurrentTools(messages).map(t => [t.name, t.description]));
      text = getCurrentSystemPrompt(messages);
      return fauxAssistantMessage('ok');
    }]);
    await session.prompt('check');
    assert.equal(session.getLastAssistantText(), 'ok');
    const registered = new Map(session.getAllTools().map(t => [t.name, t]));
    for (const [name, info] of registered) assert.equal(info.parameters, session.getToolDefinition(name).parameters, name);
    return { tools, text, registered };
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
}

function nested({ tools, registered, text }) {
  assert(isCodeMode(registered.get('codemode')));
  for (const target of ['browser', 'desktop']) assert(text.includes(`control the user’s ${target}`));
  for (const name of names) {
    assert(!tools.has(name));
    assert.equal(tools.get('codemode').split(`tools.${name}`).length, 2, name);
  }
}

test('inline SDK factories preserve both nested tools in either order', async t => {
  for (const factories of [[browser, computer], [computer, browser]]) nested(await request(t, { factories }));
});

test('independent source roots preserve both nested tools in either order', async t => {
  const copy = mkdtempSync(join(tmpdir(), 'bitter-computer-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  for (const path of ['extensions/computer.ts', 'src/computer/index.ts', 'src/shared']) {
    cpSync(join(root, path), join(copy, path), { recursive: true });
  }
  const paths = [join(root, 'extensions/browser.ts'), join(copy, 'extensions/computer.ts')];
  for (const order of [paths, paths.toReversed()]) nested(await request(t, { paths: order }));
});

const foreign = name => ({ name, label: name, description: 'Run JavaScript in a sandbox',
  parameters: Object.freeze({ type: 'object', properties: {} }), execute: async () => ({ content: [] }) });

test('foreign Code Mode namesakes leave both declarations direct', async t => {
  const parameters = { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] };
  const reaching = { ...foreign('codemode'), exposure: 'model-only', reachesTools: () => ['other'], parameters };
  const formatter = { ...reaching, parameters: { ...parameters, required: ['code', 'language'],
    properties: { ...parameters.properties, language: { type: 'string' } } } };
  assert(isCodeMode({ ...formatter, parameters: { ...formatter.parameters, required: ['code'] } }));
  for (const driver of [formatter, foreign('codemode'),
    { ...reaching, exposure: 'direct' }, { ...reaching, reachesTools: undefined },
    { ...reaching, parameters: { ...parameters, properties: { code: { type: 'number' } } } },
    { ...reaching, parameters: { ...parameters, required: [] } },
    { ...reaching, parameters: { ...parameters, type: undefined } }]) {
    const { tools } = await request(t, { factories: [browser, computer], customTools: [driver] });
    for (const name of names) assert(tools.has(name), name);
    assert.equal(tools.get('codemode'), driver.description);
  }
});

test('only uses Pi documentation; exclusions and foreign siblings are not advertised', async t => {
  const factories = [browser, computer];
  const only = await request(t, { factories, mode: 'only' });
  for (const name of names) {
    assert(!only.tools.has(name));
    assert(only.text.includes(only.registered.get(name).description));
    assert(!only.tools.get('codemode').includes(`tools.${name}`));
  }
  const excluded = await request(t, { factories, excludeTools: ['browser'] });
  assert(!excluded.tools.get('codemode').includes('tools.browser'));
  assert(excluded.tools.get('codemode').includes('tools.computer'));
  const direct = await request(t, { factories, excludeTools: ['codemode'] });
  for (const name of names) assert(direct.tools.has(name));
  const sibling = foreign('computer');
  const mixed = await request(t, { factories: [browser], customTools: [sibling] });
  assert.equal(mixed.tools.get('computer'), sibling.description);
  assert(!mixed.tools.get('codemode').includes('tools.computer'));
  assert(mixed.tools.get('codemode').includes('tools.browser'));
  assert(!owns(mixed.registered.get('computer')));
  assert.deepEqual(Reflect.ownKeys(sibling.parameters), ['type', 'properties']);
});

test('ownership stays local to the schema and off the wire', () => {
  const schema = { type: 'object', properties: {} };
  const json = JSON.stringify(schema);
  assert.equal(ours(schema), schema);
  assert(owns({ parameters: schema }));
  assert(!owns({ parameters: { ...schema } }));
  assert(!owns(undefined));
  assert.equal(JSON.stringify(schema), json);
});
