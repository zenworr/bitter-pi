import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createReadToolDefinition, DefaultResourceLoader, type ExtensionFactory,
  ModelRuntime, SettingsManager, VERSION } from '@earendil-works/pi-coding-agent';
import { createAgents, type ExecutionInputs, type Profile, type Settings } from 'bitter-pi/agents';
import { createJobCodemode, createJobs, type JobInputs } from 'bitter-pi/jobs';
import { createArchive, type ArchiveSources } from 'bitter-pi/archive';
import { createBrowser } from 'bitter-pi/browser';
import { createComputer } from 'bitter-pi/computer';
import checkpoints from 'bitter-pi/checkpoints';
import history from 'bitter-pi/history';
import session from 'bitter-pi/session';
import store from 'bitter-pi/store';
import system from 'bitter-pi/system';

// A factory with ambient terminal defaults or an untyped input isn't the SDK contract.
function negativeTypes() {
  // @ts-expect-error Required host
  createAgents();
  // @ts-expect-error Incomplete host
  createJobs({ agentDir: '/' });
  // @ts-expect-error Local shell requires an environment, not a flag
  const shell: JobInputs['localBash'] = true;
  // @ts-expect-error Explicit boolean capability
  createJobCodemode({ models: 'off' });
  // @ts-expect-error Skill descriptors, not paths
  const skills: ExecutionInputs['skills'] = ['/skills'];
  // @ts-expect-error Implementations, not just tool names
  const names: ExecutionInputs['builtins'] = () => ['read'];
  // @ts-expect-error Missing cache directory
  createArchive({ pi: '/' });
  // @ts-expect-error Required destination
  createBrowser();
  // @ts-expect-error Path, not a settings object
  createComputer({ socket: '/' });
}

const cwd = process.cwd();
const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, 'empty'), modelsPath: null,
  modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false });
try {
  const sources: ArchiveSources = { cache: join(cwd, 'cache'), pi: join(cwd, 'sessions'), flat: true };
  const profile: Profile = { name: 'leaf', description: 'test', prompt: 'test', tools: [] };
  const settings: Settings = { maxConcurrent: 2, maxSubagentDepth: 1, rememberAgents: false,
    reportUsage: false };
  const jobs: JobInputs = { agentDir: cwd, settings: { maxConcurrent: 2 }, builtins: () => [],
    childExtensions: [createJobCodemode({ models: false })], excludeTools: [], localBash: {} };
  createJobs(jobs);
  const childExtensions: ExtensionFactory[] = [session, store, system, checkpoints, history,
    createArchive(sources), createBrowser(join(cwd, 'browser')), createComputer(join(cwd, 'computer'))];
  const inputs: ExecutionInputs = { agentDir: cwd, settings, modelRuntime, builtins: dir => [createReadToolDefinition(dir)],
    profiles: new Map([[profile.name, profile]]), skills: [], childExtensions, excludeTools: [] };
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [...childExtensions, createAgents(inputs), createJobs(inputs)] });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 10);
  assert.throws(() => import.meta.resolve('bitter-pi/src/agents/runner.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  console.log(`Loaded ${extensions.length} SDK extensions with Pi ${VERSION} on ${process.version}`);
} finally { await modelRuntime.dispose(); }
