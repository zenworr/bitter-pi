import assert from 'node:assert/strict';
import test from 'node:test';
import { contentText } from '@earendil-works/pi-ai';
import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { entry, open, workspace } from './fixture.mjs';

const { createJobCodemode } = await entry('jobs');
const output = text => text.split(/Output:\n+/).at(-1).trim();
const usage = { input: 5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
  cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } };
const classify = `await models.classify({provider:'fixture',id:'judge'}, {
  state:{},questions:{ok:{type:'bool',instructions:'OK?',criteria:{true:'yes',false:'no'}}}
});`;

async function driver(t, { models, factory = createJobCodemode, child = 'same', renamed = true }) {
  const options = { models };
  const selected = factory(options);
  const description = models ? 'Run JavaScript' : 'No `models` in this console.';
  const root = pi => selected({ ...pi, registerTool(tool) {
    pi.registerTool(renamed ? { ...tool, description } : tool);
  } });
  const childExtensions = child === 'missing' ? [] : child === 'same' ? [root] : [createJobCodemode({ models: !models })];
  const { session, requests } = await open(t, {
    cwd: workspace(), codemode: true, extensions: [root], childExtensions,
    respond: () => assert.fail('scripted jobs must not prompt the model'),
  });
  t.after(() => assert.equal(requests.length, 0));
  let classifications = 0, serial = 0;
  const registry = session.extensionRunner.getModelRegistry();
  registry.getModelOfType = (type, provider, id) => ({ type, provider, id });
  registry.classify = async () => { classifications++; return { answers: {}, stopReason: 'stop', usage }; };
  function call(name, args) {
    const id = `probe-${++serial}`;
    return session.getToolDefinition(name).execute(id, args, undefined, undefined, session.extensionRunner.createToolContext(id));
  }
  return {
    async foreground() { return output(contentText((await call('codemode', { code: 'return typeof models' })).content)); },
    async start(code) { return (await call('job_run', { code })).structuredContent.id; },
    async read(id) {
      const [result] = (await call('wait', { completionOf: id, timeout_ms: 5000 })).structuredContent.results;
      assert.equal(result.reason, 'completed', JSON.stringify(result));
      return output(result.output);
    },
    deselect() {
      options.models = !models;
      session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== 'codemode'));
    },
    classifications: () => classifications,
    charges: () => session.sessionManager.getBranch().filter(e => e.type === 'usage').map(e => [e.note, e.usage.totalTokens]),
  };
}

for (const models of [true, false]) {
  for (const renamed of [false, true]) test(`model grant follows the driver, not prose (models=${models}, renamed=${renamed})`, async t => {
    const root = await driver(t, { models, renamed });
    const foreground = await root.foreground();
    assert.equal(foreground, models ? 'object' : 'undefined');
    assert.equal(await root.read(await root.start('return typeof models')), foreground);
  });

  for (const child of ['missing', 'opposite', 'same']) test(`nested jobs keep launch model grant and pay once (models=${models}, child=${child})`, async t => {
    const root = await driver(t, { models, child });
    const inner = `if (typeof models !== 'undefined') ${classify} return typeof models;`;
    const id = await root.start(`return await tools.job_run({code:${JSON.stringify(inner)}})`);
    root.deselect();
    const nested = JSON.parse(await root.read(id));
    assert.equal(await root.read(nested.id), models ? 'object' : 'undefined');
    assert.equal(root.classifications(), models ? 1 : 0);
    assert.deepEqual(root.charges(), models ? [[nested.id, 5]] : []);
  });
}

test('an unmarked SDK driver grants no job model access even with models enabled in the foreground', async t => {
  const root = await driver(t, { models: true, factory: createCodemodeExtension, renamed: false });
  assert.equal(await root.foreground(), 'object');
  assert.equal(await root.read(await root.start('return typeof models')), 'undefined');
});
