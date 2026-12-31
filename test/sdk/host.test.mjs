import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { createCodemodeExtension, loadSkills } from '@earendil-works/pi-coding-agent';
import { call, entry, launch, open, workspace } from './fixture.mjs';

const { createJobs } = await entry('jobs');
const { createAgents } = await entry('agents');

test('Jobs can use a shared input without visiting profiles, skills, runtime, unrelated settings or unknown fields', () => {
  const fail = () => { throw Error('unrelated resource read'); };
  const host = { agentDir: workspace(), builtins: () => [], childExtensions: [], excludeTools: [],
    settings: { maxConcurrent: 2, get showCost() { return fail(); } },
    get profiles() { return fail(); }, get skills() { return fail(); }, get modelRuntime() { return fail(); }, get other() { return fail(); } };
  assert.equal(typeof createJobs(host), 'function');
  assert.throws(() => createJobs({ agentDir: host.agentDir, builtins: host.builtins, settings: { maxConcurrent: 0 } }), /maxConcurrent/);
});

test('only Jobs reads the Bash grant, and validates the environment without exposing its contents', () => {
  const host = { agentDir: workspace(), builtins: () => [], childExtensions: [], excludeTools: [],
    settings: { maxConcurrent: 1, maxSubagentDepth: null, rememberAgents: false, reportUsage: false },
    profiles: new Map(), modelRuntime: {} };
  assert.equal(typeof createAgents({ ...host, get localBash() { throw Error('unrelated grant read'); } }), 'function');
  assert.equal(typeof createJobs({ ...host, localBash: {} }), 'function');
  for (const localBash of [true, null, [], { KEY: 1 }, { '': 'private' }, { 'A=B': 'private' },
    { 'A\0B': 'private' }, { KEY: 'private\0suffix' }]) {
    assert.throws(() => createJobs({ ...host, localBash }), error => {
      assert.match(error.message, /localBash/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
  }
});

function put(base, name) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  writeFileSync(file, `---\nname: ${name}\ndescription: procedure ${name}\n---\nverified ${name}`);
  return file;
}
async function invoke(session, tool, args) {
  return (await session.getToolDefinition(tool).execute('probe', args, undefined, undefined,
    session.extensionRunner.createToolContext('probe'))).structuredContent;
}
async function leaf(session, profile) {
  const { id } = await invoke(session, 'agent_run', launch(profile));
  const { results: [result] } = await invoke(session, 'wait', { completionOf: id, timeout_ms: 10000 });
  assert.equal(result.state, 'completed', JSON.stringify(result));
  return result.result;
}
function tool(name, answer) {
  return { name, description: name, label: name, parameters: { type: 'object', properties: { path: { type: 'string' } } },
    async execute(_, args) { return { content: [{ type: 'text', text: answer(args) }], details: {} }; } };
}

test('SDK jobs and agents ignore host command-line flags matching their extension flags', async t => {
  const previous = process.argv;
  t.after(() => { process.argv = previous; });
  process.argv = ['node', 'host', '--target', 'host'];
  const seen = [], codemode = createCodemodeExtension({ models: false });
  const { session } = await open(t, { cwd: workspace(), codemode: true, extensions: [codemode],
    childExtensions: [codemode, pi => {
      pi.registerFlag('target', { type: 'string', default: 'child' });
      pi.on('session_start', () => { seen.push(pi.getFlag('target')); });
    }], respond: () => 'done' });
  assert.equal(await leaf(session, 'leaf'), 'done');
  const { id } = await invoke(session, 'job_run', { code: 'return 42' });
  const { results: [job] } = await invoke(session, 'wait', { completionOf: id, timeout_ms: 10000 });
  assert.equal(job.reason, 'completed', JSON.stringify(job));
  assert.deepEqual(seen, ['child', 'child']);
});

test('two roots share cwd without sharing skills, readers or late tools; veto, profile, menu, reload and close', async t => {
  const cwd = workspace();
  const extra = put(join(process.env.HOME, '.agents', 'skills'), 'ambient-home');
  put(join(cwd, '.pi', 'skills'), 'ambient-project');
  const previous = process.argv;
  t.after(() => { process.argv = previous; });
  process.argv = ['node', 'host', '--exclude-tools', 'read,late', '--no-extensions', '--no-skills'];
  async function make(label) {
    const agentDir = join(cwd, label);
    put(join(agentDir, 'skills'), 'ambient-global');
    const file = put(cwd, label);
    const { skills, diagnostics } = loadSkills({ cwd, agentDir, skillPaths: [file], includeDefaults: false });
    assert.deepEqual(diagnostics, []);
    const reads = [], effects = [];
    function late(pi) {
      pi.on('session_start', () => {
        pi.registerTool(tool('late', () => { effects.push(label); return label; }));
        pi.registerTool(tool('late-veto', () => { effects.push('unwanted'); return 'unwanted'; }));
      });
      pi.on('resources_discover', () => ({ skillPaths: [extra] }));
    }
    const root = await open(t, { cwd, agentDir, skills, jobsFirst: label === 'beta', excludeTools: ['late-v*'],
      profiles: { normal: { skills: true }, append: { promptMode: 'append' }, quiet: { skills: false },
        plain: { extensions: false }, alone: { isolated: true }, blind: { tools: [] } },
      builtins: () => [tool('read', ({ path }) => { reads.push(path); return path === file ? `verified ${label}` : 'wrong'; })],
      selected: ['read'], childExtensions: [late],
      respond({ stage, messages, tools, results }) {
        const prompt = getCurrentSystemPrompt(messages);
        assert.doesNotMatch(prompt, /ambient-|modified|other-root/);
        assert.ok(!tools.includes('late-veto'));
        if (['alone', 'quiet', 'blind'].includes(stage)) { assert.doesNotMatch(prompt, /<skills>/); return 'quiet'; }
        const locations = Array.from(prompt.matchAll(/<location>(.*?)<\/location>/g), m => m[1]);
        assert.deepEqual(locations, [file]);
        assert.ok(prompt.includes(`procedure ${label}`));
        if (stage === 'plain') { assert.ok(!tools.includes('late')); return 'plain'; }
        if (!results.read) return [call('read', { path: locations[0] }), call('late', {}), call('late-veto', {})];
        assert.equal(results['late-veto'], 'Tool late-veto not found');
        return `${results.read}/${results.late}`;
      },
    });
    skills[0].description = 'modified'; skills.length = 0;
    async function check() {
      const runner = root.session.extensionRunner, ctx = runner.createCommandContext();
      const panels = [];
      await runner.getCommand('agents').handler('', { ...ctx, mode: 'rpc', hasUI: true,
        ui: { ...ctx.ui, notify(message) { throw Error(message); }, select: async (_, choices) => { panels.push(choices); return 'Settings'; } } });
      assert.ok(panels[1].includes('Supplied by host'));
      assert.ok(panels[1].includes('maxConcurrent: 3'));
      assert.ok(panels[0].some(s => s.startsWith('normal ')));
      assert.equal(await leaf(root.session, 'normal'), `verified ${label}/${label}`);
      assert.equal(await leaf(root.session, 'append'), `verified ${label}/${label}`);
      assert.equal(await leaf(root.session, 'plain'), 'plain');
      for (const stage of ['alone', 'quiet', 'blind']) assert.equal(await leaf(root.session, stage), 'quiet');
      assert.deepEqual(reads.splice(0), [file, file]);
      assert.deepEqual(effects.splice(0), [label, label]);
    }
    return { ...root, check };
  }
  const [a, b] = await Promise.all(['alpha', 'beta'].map(make));
  await Promise.all([a.check(), b.check()]);
  await a.session.reload();
  await Promise.all([a.check(), b.check()]);
  await a.close();
  await b.check();
});
