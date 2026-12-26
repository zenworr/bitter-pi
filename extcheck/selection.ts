import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Request, Scenario, Tools } from 'pi-extcheck';
import { native, say, serve } from './lib/responses.ts';

// Load each extension alone and in pairs that share tools, the way `pi config`
// does it: filter the package in settings.json, then reload.
const shared = ['processes', 'send', 'stop', 'wait'];
const provides: Record<string, string[]> = {
  agents: ['agent_run', 'history', ...shared], jobs: ['job_run', ...shared], checkpoints: [], history: ['history'],
  archive: ['archive'], store: ['store_keys'], session: ['compact', 'session'], browser: ['browser'], computer: ['computer'], system: [],
};
const builtin = ['bash', 'edit', 'read', 'write'];
const every = Object.keys(provides);
const subsets = [
  ...every.filter(name => name !== 'checkpoints').map(name => [name]),
  ['agents', 'jobs'], ['history', 'agents'], ['jobs', 'browser'], ['browser', 'computer'], ['store', 'system'],
  every, ['checkpoints'],
];

const evidence = 'Evidence 7Q';
const wait = 'const [row] = (await tools.wait({ completionOf: task.id })).results;';
const agent = { subagent_type: 'general-purpose', prompt: 'Inspect', description: 'Inspect', notify: false };
// One use of each extension, as a direct call and from a script. Checkpoints and System have no tools.
const uses: Record<string, { name: string; args: object; script: string; verify(result: any): boolean }> = {
  agents: { name: 'agent_run', args: agent, script: `const task = await tools.agent_run(${JSON.stringify(agent)}); ${wait} return row;`,
    verify: row => row.state === 'completed' && row.result === 'Checked' },
  jobs: { name: 'job_run', args: { command: 'printf checked' }, script: `const task = await tools.job_run({ command: 'printf checked' }); ${wait} return row;`,
    verify: row => row.exitCode === 0 && row.output === 'checked' },
  // The transcript expires with the script, so search it there.
  history: { name: 'history', args: {}, script: `const { path } = await tools.history({});
      return { found: Number((await tools.bash({ command: \`grep -c '"role":"user".*${evidence}' '\${path}'\` })).output) };`,
    verify: ({ path, found }) => path ? readFileSync(path, 'utf8').includes(evidence) : found > 0 },
  archive: { name: 'archive', args: {}, script: 'return await tools.archive({});', verify: file => readFileSync(file.path, 'utf8').includes(evidence) },
  session: { name: 'session', args: {}, script: 'return await tools.session({});', verify: info => info.model.id === 'bench' && info.compactions.count === 0 },
  browser: { name: 'browser', args: { method: 'schema' }, script: "return await tools.browser({ method: 'schema' });",
    verify: schema => JSON.parse(readFileSync(schema.browser, 'utf8')).domains.length > 0 },
  computer: { name: 'computer', args: { method: 'schema' }, script: "return await tools.computer({ method: 'schema' });",
    verify: schema => readFileSync(schema.protocol, 'utf8').startsWith('# Bitter Computer protocol') },
  store: { name: '', args: {}, script: 'return await tools.store_keys({});', verify: rows => Array.isArray(rows) && rows.length === 0 },
};

// Set by run() before each prompt.
let loaded: string[] = [], code = false, queue: string[] = [], used: string[] = [], children = 0;

function next(t: Tools) {
  const [name] = queue;
  if (!name) return `Finished ${used.length}`;
  return code ? t.call('codemode', { code: uses[name].script }) : t.call(uses[name].name, uses[name].args);
}

// Children only inherit from what is loaded, so they face the same checks.
function inspect({ agent, systemPrompt, tools }: Request, t: Tools) {
  const names = tools.map(tool => tool.name).sort(), own = [...new Set(loaded.flatMap(name => provides[name]))];
  // Pi lists nested-only tools in the Code Mode description or prompt instead.
  const nested = code ? ['store_keys', 'browser', 'computer'] : ['store_keys'];
  const direct = own.filter(name => !nested.includes(name));
  if (agent) {
    const allowed = [...builtin, 'find', 'grep', 'ls', 'codemode', ...own], needed = [...provides.agents, ...loaded.includes('jobs') ? ['job_run'] : []];
    t.check(names.every(name => allowed.includes(name)) && needed.every(name => names.includes(name)), `${loaded}: a child received ${names}`);
    return;
  }
  deepStrictEqual(names, [...builtin, ...code ? ['codemode'] : [], ...direct].sort(), `${loaded} declared other tools`);
  const text = systemPrompt + '\n' + tools.find(tool => tool.name === 'codemode')?.description;
  if (code) for (const name of nested) t.check(new RegExp(`tools\\.${name}\\b|scripts can call:[^\\n]*\\b${name}\\b`).test(text) === own.includes(name), `${loaded}: ${name} in Code Mode`);
  t.check(systemPrompt.includes('You are a coding agent running inside Pi') === loaded.includes('system'), `${loaded}: system prompt`);
}

export default {
  session: 0,
  timeout: 180,
  pi: {
    env: { OPENAI_API_KEY: 'offline-fixture' },
    settings: { defaultTools: ['+codemode'], compaction: { enabled: false, keepRecentTokens: 40 } },
    extensions: ['builtin:codemode', 'lib/system-tools.ts'],
  },
  model(request, t) {
    const last = latest(request.messages), text = contentText(last.content);
    if (request.agent) {
      children++;
      inspect(request, t);
      return 'Checked';
    }
    if (last.role === 'user') {
      inspect(request, t);
      return next(t);
    }
    t.check(!last.isError, `${loaded}: ${text.slice(0, 200)}`);
    const [name] = queue;
    let result = JSON.parse(code ? text.slice(text.search(/[[{]/)) : text);
    if (!code && last.toolName === uses[name].name && 'id' in result && ['agents', 'jobs'].includes(name))
      return t.call('wait', { completionOf: result.id });
    if (last.toolName === 'wait') [result] = result.results;
    t.check(uses[name].verify(result), `${loaded}: ${name} did not work`);
    used.push(queue.shift()!);
    return next(t);
  },
  run: [async t => {
    const file = `${t.home}/agent/settings.json`, settings = JSON.parse(readFileSync(file, 'utf8'));
    const [source] = settings.packages;
    t.check(source, 'the package is not in settings.json');
    for (const subset of subsets) {
      loaded = subset;
      settings.packages = [{ source, extensions: subset.map(name => `extensions/${name}.ts`) }];
      writeFileSync(file, JSON.stringify(settings));
      await t.prompt('/reload');
      const own = [...new Set(subset.flatMap(name => provides[name]))];
      for (code of [true, false]) {
        // Naming store_keys here would expose it to the model directly.
        const names = own.filter(name => name !== 'store_keys');
        await t.prompt(`/select-tools ${[...builtin, ...code ? ['codemode'] : [], ...names].join(' ')}`);
        queue = subset.filter(name => uses[name] && (code || uses[name].name));
        used = [];
        const before = children, expected = queue.length;
        await t.prompt(`${evidence}: ${subset}`);
        t.check(used.length === expected, `${subset}: used ${used}`);
        t.check(children - before === Number(subset.includes('agents')), `${subset}: subagents`);
      }
    }
    // Checkpoints has no tool. Compact with only that extension loaded and replay the cut.
    let requests = 0;
    const stop = serve(({ cut, checkpoints, body }) => {
      if (++requests === 1) {
        t.check(cut && body.includes(evidence), 'missing native cut');
        return native('cmp_selection', 'opaque-selection');
      }
      t.check(!cut && checkpoints.length === 1 && checkpoints[0].encrypted_content === 'opaque-selection' &&
        body.includes('continue-selection'), 'missing checkpoint replay');
      return say('Replayed selection');
    });
    try {
      await t.prompt('/model openai/gpt-5.4');
      await t.prompt('/compact');
      await t.prompt('continue-selection');
      t.check(requests === 2, 'expected a cut and replay');
      await t.prompt('/model faux/bench');
    } finally { stop(); }
    // Leave one extension selected for the restart.
    settings.packages = [{ source, extensions: ['extensions/history.ts'] }];
    writeFileSync(file, JSON.stringify(settings));
  }, async t => {
    loaded = ['history'];
    code = true;
    queue = ['history'];
    await t.prompt('/select-tools read bash edit write codemode history');
    await t.prompt(`${evidence}: Check after restart`);
    t.check(used.length === 1, 'History did not run after the restart');
  }],
} satisfies Scenario;
