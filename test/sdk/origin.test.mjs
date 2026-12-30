import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createCodemodeExtension, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { call, entry, launch, open, wait, workspace } from './fixture.mjs';

const codeMode = createCodemodeExtension({ models: false });
const names = root => root.session.getAllTools().map(t => t.name).sort();
const child = job => ({ stage, results }) => {
  if (stage === 'leaf') return 'leaf answered';
  if (results.wait) return results.wait;
  if (results.agent_run || results.job_run) return wait(results.agent_run ?? results.job_run);
  return job ? call('job_run', { code: `return 'job answered'` }) : call('agent_run', launch('leaf'));
};

for (const job of [false, true]) for (const phase of ['factory', 'session_start']) {
  test(`independent SDK roots opened during and after ${job ? 'job' : 'agent'} ${phase}`, async t => {
    const release = Promise.withResolvers();
    const independent = () => open(t, { cwd: workspace(), respond: child(false), jobsFirst: job });
    const outside = release.promise.then(independent);
    let nested, later;
    async function start() {
      later = release.promise.then(independent);
      nested = await independent();
    }
    const a = await open(t, {
      cwd: workspace(), respond: child(job), codemode: job, extensions: job ? [codeMode] : [],
      childExtensions: [pi => phase === 'factory' ? start() : void pi.on('session_start', start)],
    });
    const [done] = JSON.parse(await a.prompt()).results;
    assert.equal(done.reason ?? done.state, 'completed', JSON.stringify(done));
    await a.close();
    release.resolve();
    const [control, deferred] = await Promise.all([outside, later]);
    assert.deepEqual(names(control), ['agent_run', 'history', 'job_run', 'processes', 'send', 'stop', 'wait']);
    assert.deepEqual([names(nested), names(deferred)], [names(control), names(control)]);
    assert.equal(JSON.parse(await deferred.prompt()).results[0].result, 'leaf answered');
  });
}

// A factory in childExtensions has a child API, not an independent root's API.
for (const job of [false, true]) test(`accidentally composed controllers stay inert in ${job ? 'jobs' : 'agents'}`, async t => {
  const { createAgents } = await entry('agents');
  const { createJobs } = await entry('jobs');
  const cwd = workspace();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  t.after(() => modelRuntime.dispose());
  const inputs = { agentDir: cwd, modelRuntime, profiles: new Map(), settings: { maxConcurrent: 1, maxSubagentDepth: null, rememberAgents: false, reportUsage: true },
    builtins: () => [], childExtensions: [], excludeTools: [] };
  const installed = [];
  let loaded = 0;
  const root = await open(t, {
    cwd, respond: child(job), codemode: job, extensions: job ? [codeMode] : [],
    childExtensions: [pi => {
      loaded++;
      const api = { ...pi, registerTool: t => installed.push(t.name), registerCommand: n => installed.push(n) };
      createAgents(inputs)(api);
      createJobs(inputs)(api);
    }],
  });
  const [done] = JSON.parse(await root.prompt()).results;
  assert.equal(loaded, 1);
  assert.deepEqual(installed, []);
  assert.equal(done.reason ?? done.state, 'completed', JSON.stringify(done));
});

test('after A shuts down a deferred B can run its own script and delegate through it', async t => {
  const release = Promise.withResolvers();
  let later;
  const a = await open(t, {
    cwd: workspace(), respond: child(false), childExtensions: [pi => pi.on('session_start', () => {
      later = release.promise.then(() => open(t, {
        cwd: workspace(), codemode: true, extensions: [codeMode], jobsFirst: true,
        profiles: { other: {} },
        respond({ stage, results }) {
          if (stage === 'other') return 'B delegated';
          if (results.wait) return results.wait;
          if (results.job_run) return wait(results.job_run);
          return call('job_run', { code: `const { id } = await tools.agent_run(${JSON.stringify(launch('other'))});
            return (await tools.wait({ completionOf: id })).results[0].result;` });
        },
      }));
    })],
  });
  assert.equal(JSON.parse(await a.prompt()).results[0].result, 'leaf answered');
  await a.close();
  release.resolve();
  const b = await later;
  assert.ok(names(b).includes('job_run'));
  const [done] = JSON.parse(await b.prompt()).results;
  assert.equal(done.reason, 'completed', JSON.stringify(done));
  assert.match(done.output, /B delegated/);
});
