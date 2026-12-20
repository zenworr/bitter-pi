// Run only in the disposable, empty environment created by run.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxProvider, fauxAssistantMessage, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, getAgentDir, getPackageDir,
  ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import pkg from '../package.json' with { type: 'json' };

const cwd = process.cwd(), agentDir = getAgentDir();
assert(process.env.PI_OFFLINE && process.env.HOME === cwd && agentDir === join(cwd, 'agent'));
globalThis.fetch = Socket.prototype.connect = () => { throw Error('Offline probe'); };
mkdirSync(join(agentDir, 'agents'), { recursive: true });
for (const [name, description, models] of [
  ['worker', 'Complete assigned tasks.', ['example/astra', 'example/terra']],
  ['explorer', 'Locate code and report findings.', ['example/terra', 'example/astra']],
]) {
  writeFileSync(join(agentDir, 'agents', name + '.md'),
    `---
name: ${name}
description: ${description}
model: ${JSON.stringify(models)}
---
${description}
`);
}

const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
const faux = fauxProvider({ tokensPerSecond: 100000 });
modelRuntime.registerNativeProvider(faux.provider);
writeFileSync(join(agentDir, 'agents', 'reader.md'), '---\ndescription: Check evidence.\ntools: read\nextensions: false\nskills: false\n---\nReview.');
async function probe({ browserOnly = false } = {}) {
  const paths = browserOnly ? ['./extensions/browser.ts'] : pkg.pi.extensions;
  const settingsManager = SettingsManager.inMemory({
    defaultTools: browserOnly ? undefined : ['+codemode'], retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noSkills: true, noContextFiles: true, noPromptTemplates: true,
    noThemes: true, noExtensions: true, extensionFactories: browserOnly ? [] : [createCodemodeExtension({ mode: 'on' })],
    additionalExtensionPaths: paths.map(p => fileURLToPath(new URL('../' + p, import.meta.url))),
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
  });
  try {
    const errors = [];
    await session.bindExtensions({ onError: e => errors.push(e) });
    let surface;
    const capture = ({ messages }) => {
      const systemPrompt = getCurrentSystemPrompt(messages).replace(/<model>[^]*?<\/model>/, '');
      surface = { systemPrompt, tools: getCurrentTools(messages) };
      return fauxAssistantMessage('ok');
    };
    faux.setResponses([capture, capture]);
    await session.prompt('fixture');
    const main = surface;
    if (browserOnly) {
      assert(main.tools.some(t => t.name === 'browser' && t.parameters.required?.includes('method')));
      assert(!main.tools.some(t => t.name === 'codemode'));
      assert.deepEqual(errors, []);
      return;
    }
    const invoke = async (name, args) => (await session.getToolDefinition(name).execute('probe', args,
      undefined, undefined, session.extensionRunner.createToolContext('probe'))).structuredContent;
    const { id } = await invoke('agent_run', { subagent_type: 'reader', description: 'Read', prompt: 'Check the file.',
      inherit_context: true, notify: false });
    const { results } = await invoke('wait', { completionOf: id });
    assert.equal(results[0].state, 'completed', results[0].error);
    assert.notEqual(surface, main);
    assert(surface.tools.some(t => t.name === 'history' && t.parameters.required?.includes('id')));
    assert.deepEqual(errors, []);
    assert(surface);
    return { main, delegated: surface };
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
}

const { main, delegated } = await probe();
await probe({ browserOnly: true });
const data = JSON.stringify({ main, delegated }, (_, value) => typeof value === 'string'
  ? value.replaceAll(getPackageDir(), '/opt/pi').replaceAll(cwd, '/project') : value);
assert(!data.includes(cwd) && !data.includes(fileURLToPath(new URL('../', import.meta.url))));
process.stdout.write(data);
