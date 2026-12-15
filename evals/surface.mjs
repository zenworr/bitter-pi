// Run only in the disposable, empty environment created by run.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxProvider, fauxAssistantMessage, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, getAgentDir, getPackageDir,
  ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { captureHistory, historyFiles } from '../src/agents/history.ts';
import pkg from '../package.json' with { type: 'json' };

const cwd = process.cwd(), agentDir = getAgentDir();
assert(process.env.PI_OFFLINE && process.env.HOME === cwd && agentDir === join(cwd, 'agent'));
globalThis.fetch = () => { throw Error('Offline probe'); };
mkdirSync(join(agentDir, 'agents'), { recursive: true });
writeFileSync(join(agentDir, 'subagents.json'), JSON.stringify({ disableDefaultAgents: true }));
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
async function probe(customTools = []) {
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noSkills: true, noContextFiles: true, noPromptTemplates: true,
    noThemes: true, noExtensions: true, extensionFactories: [createCodemodeExtension({ mode: 'on' })],
    additionalExtensionPaths: pkg.pi.extensions.map(p => fileURLToPath(new URL('../' + p, import.meta.url))),
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(), customTools,
    sessionManager: SessionManager.inMemory(cwd),
  });
  try {
    const errors = [];
    await session.bindExtensions({ onError: e => errors.push(e) });
    let surface;
    faux.setResponses([({ messages }) => {
      const systemPrompt = getCurrentSystemPrompt(messages).replace(/<model>[^]*?<\/model>/, '');
      surface = { systemPrompt, tools: getCurrentTools(messages) };
      return fauxAssistantMessage('ok');
    }]);
    await session.prompt('fixture');
    assert.deepEqual(errors, []);
    assert(surface);
    return surface;
  } finally {
    session.dispose();
  }
}

const main = await probe();
const parent = historyFiles().parentTool(captureHistory(SessionManager.inMemory(cwd)));
const delegated = await probe([parent]);
const data = JSON.stringify({ main, delegated }, (_, value) => typeof value === 'string'
  ? value.replaceAll(getPackageDir(), '/opt/pi').replaceAll(cwd, '/project') : value);
assert(!data.includes(cwd) && !data.includes(fileURLToPath(new URL('../', import.meta.url))));
process.stdout.write(data);
