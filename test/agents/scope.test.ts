import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRuntime, SessionManager, type AgentSession, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scope } from '../../src/agents/scope.ts';
import type { ChildOptions, Profile } from '../../src/agents/types.ts';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

let home: string, agent: string, cwd: string;
const sessions: AgentSession[] = [];
const argv = process.argv;
const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);
const extension = (name: string) => resolve(import.meta.dirname, '../../extensions', `${name}.ts`);
function file(path: string, data: string | object) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
  return path;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'child-scope-'));
  cwd = join(home, 'project');
  agent = join(home, '.pi', 'agent');
  mkdirSync(cwd);
  mkdirSync(agent, { recursive: true });
  vi.stubEnv('HOME', home).stubEnv('PI_CODING_AGENT_DIR', agent).stubEnv('PI_OFFLINE', '1');
  process.argv = [process.execPath, 'pi'];
});

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const registration = `function add(name, extra = {}) {
  pi.registerTool({ name, label: name, description: name, parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: name }], details: {} }; }, ...extra });
}`;
const plugin = (name: string, code: string) => file(join(cwd, '.pi/extensions', `${name}.js`),
  `export default function(pi) { ${registration}\n${code}\n }`);
const custom: ToolDefinition = {
  name: 'Agent', label: 'child', description: 'own children', parameters: Type.Object({}),
  async execute() { return { content: [], details: {} }; },
};

async function open(profile: Partial<Profile> = {}, options: { trusted?: boolean; target?: string; inject?: boolean } = {}) {
  const target = options.target ?? cwd;
  const resetHistory = vi.fn(async () => {});
  const notify = vi.fn();
  const customTools = options.inject ? [custom] : [];
  const o = {
    ctx: { cwd, isProjectTrusted: () => options.trusted ?? true, ui: { notify } },
    job: { profile: { name: 'tester', ...profile }, isolated: profile.isolated ?? false },
    cwd: target, config: { cwd }, customTools, resetHistory,
  } as unknown as ChildOptions;
  const { bind, narrow, ...config } = await scope(o, 'only child');
  const faux = fauxProvider({ models: [{ id: 'test', contextWindow: 200_000 }] });
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  const { session } = await createAgentSession({ ...config, modelRuntime, model: faux.getModel(), customTools,
    cwd: target, sessionManager: SessionManager.inMemory(target) });
  sessions.push(session);
  const bridge = bind(session);
  const errors: string[] = [];
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  narrow(session);
  expect(errors).toEqual([]);
  async function call(name: string, args = {}) {
    faux.setResponses([fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
    await session.prompt('test');
    const result = session.messages.findLast(m => m.role === 'toolResult');
    if (result?.role !== 'toolResult' || result.toolName !== name) throw Error(`Missing result for ${name}`);
    return { error: result.isError, text: result.content.map(part => part.type === 'text' ? part.text : '').join('') };
  }
  return { session, bridge, resetHistory, notify, call, loader: config.resourceLoader, settings: config.settingsManager,
    active: () => session.getActiveToolNames().sort(), callable: () => session.getCallableToolNames().sort() };
}

it('separates omitted, empty, explicit and denied built-ins, including PowerShell and orchestration', async () => {
  file(join(agent, 'settings.json'), { defaultTools: ['+powershell'] });
  plugin('override', `add('Agent'); add('parent_history_file'); add('steer_subagent'); add('glob');`);
  expect((await open({ extensions: false })).active()).toEqual(['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
  expect((await open({ tools: [] })).active()).toEqual(['glob']);
  const child = await open({ tools: ['Read', 'Glob', 'PowerShell', 'MultiEdit'], disallowedTools: ['glob', 'Edit'] }, { inject: true });
  expect(child.active()).toEqual(['Agent', 'powershell', 'read']);
  expect(child.session.getAllTools().find(t => t.name === 'Agent')?.sourceInfo.source).toBe('sdk');
  const disabled = await open({ tools: [], extensions: false }, { inject: true });
  expect(disabled.active()).toEqual(['Agent']);
  await disabled.call('Agent');
  expect(disabled.resetHistory).toHaveBeenCalledOnce();
});

it('identifies delegated sessions to loaded extensions before session_start, even without Jobs', async () => {
  const probe = plugin('delegation', `
    let child = false;
    pi.events.on('bitter-pi:delegated', () => { child = true; });
    pi.on('session_start', () => { if (!child) throw Error('Missing child marker'); });
  `);
  await open({ extensions: [probe], tools: ['read'] });
});

it('keeps isolated sessions free of extensions, skills, prompts, and context files', async () => {
  plugin('probe', `add('unwanted')`);
  file(join(cwd, '.pi/skills/probe.md'), '---\nname: probe\ndescription: hidden\n---\nprobe');
  for (const path of ['AGENTS.md', '.pi/APPEND_SYSTEM.md', '.pi/SYSTEM.md', '.pi/prompts/test.md'])
    file(join(cwd, path), 'NOT IN PROMPT');
  const child = await open({ isolated: true, extensions: ['*', extension('jobs')], tools: ['read', 'ext:probe'] });
  expect(child.active()).toEqual(['read']);
  expect(child.loader.getExtensions().extensions).toEqual([]);
  expect(child.loader.getSkills().skills).toEqual([]);
  expect(child.loader.getPrompts().prompts).toEqual([]);
  expect(child.session.systemPrompt).toContain('only child');
  expect(child.session.systemPrompt).not.toContain('NOT IN PROMPT');
  expect(child.bridge).toBeUndefined();
});

it('uses the parent trust decision for discovery, never for a different execution directory', async () => {
  const target = join(home, 'other');
  file(join(cwd, '.pi/settings.json'), { sessionDir: 'from-parent' });
  file(join(target, '.pi/settings.json'), { sessionDir: 'wrong' });
  file(join(cwd, '.pi/skills/probe.md'), '---\nname: probe\ndescription: visible\n---\nprobe');
  plugin('trusted', `pi.on('session_start', (_, ctx) => add(ctx.isProjectTrusted() ? 'trusted' : 'different'));`);
  const child = await open({ tools: [] }, { target });
  expect(child.settings.getSessionDir()).toBe('from-parent');
  expect(child.active()).toEqual(['different']);
  expect(child.loader.getSkills().skills.map(skill => skill.name)).toEqual(['probe']);
  const denied = await open({ tools: [], extensions: ['./.pi/extensions/trusted.js'] }, { trusted: false });
  expect(denied.settings.getSessionDir()).toBeUndefined();
  expect(denied.active()).toEqual([]);
  expect(denied.loader.getSkills().skills).toEqual([]);
});

it('does not repopulate disabled or already preloaded skills at resources_discover', async () => {
  const skill = file(join(cwd, 'extra.md'), '---\nname: extra\ndescription: from extension\n---\nextra');
  plugin('extra', `pi.on('resources_discover', () => ({ skillPaths: [${JSON.stringify(skill)}] }));`);
  expect((await open({ skills: true })).loader.getSkills().skills).toHaveLength(1);
  expect((await open({ skills: ['extra'] })).loader.getSkills().skills).toHaveLength(0);
  expect((await open({ skills: false })).loader.getSkills().skills).toHaveLength(0);
});

it('does not turn a file path into permission for discovered extensions with the same basename', async () => {
  const path = './local/peer.js';
  file(join(cwd, path), `export default function(pi) { ${registration} add('selected') }`);
  plugin('peer', `add('unrelated')`);
  plugin('other', `add('other')`);
  const direct = await open({ extensions: [path], tools: ['ext:peer'] });
  expect(direct.active()).toEqual(['selected']);
  expect(direct.session.getToolDefinition('unrelated')).toBeUndefined();
  const mixed = await open({ extensions: [path, 'other'], tools: [] });
  expect(mixed.active()).toEqual(['other', 'selected']);
  const excluded = await open({ extensions: [path, 'other'], excludeExtensions: ['PEER'], tools: [] });
  expect(excluded.active()).toEqual(['other']);
  expect((await open({ extensions: [path, 'peer'], tools: [] })).active()).toEqual(['selected', 'unrelated']);
});

it('uses declared package and migration aliases only for their own entries, with excludes winning', async () => {
  for (const name of ['history', 'checkpoints', 'jobs', 'archive', 'store', 'agents', 'loose']) plugin(name, `add('${name}')`);
  file(join(cwd, '.pi/package.json'), { name: '@scope/bitter-pi', pi: {
    extensions: ['history', 'checkpoints', 'jobs', 'archive', 'store', 'agents'].map(name => `./extensions/${name}.js`),
  } });
  const child = await open({ tools: ['ext:PI-native-compaction', 'ext:codemode-store'], extensions: ['bitter-pi'],
    excludeExtensions: ['History'] });
  expect(child.active()).toEqual(['checkpoints', 'store']);
  expect(child.session.getToolDefinition('loose')).toBeUndefined();
  const second = await open({ tools: [], extensions: ['*'], excludeExtensions: ['src', 'pi-subagents'] });
  expect(second.active()).toEqual(['loose', 'store']);
});

it('checks the nearest manifest anew for each child, including a newly nested package', async () => {
  const path = plugin('entry', `add('owned')`);
  file(join(cwd, 'package.json'), { name: 'outer', pi: { extensions: ['.pi/extensions'] } });
  const first = await open({ extensions: [path], tools: ['ext:outer'] });
  expect(first.active()).toEqual(['owned']);
  file(join(cwd, '.pi/package.json'), { name: 'inner', pi: { extensions: ['./extensions/entry.js'] } });
  const second = await open({ extensions: [path], tools: ['ext:inner'] });
  expect(second.active()).toEqual(['owned']);
  const excluded = await open({ extensions: [path], tools: [], excludeExtensions: ['inner'] });
  expect(excluded.session.getToolDefinition('owned')).toBeUndefined();
});

it('attaches real Jobs before session_start and expires history on lifecycle boundaries', async () => {
  const child = await open({ extensions: [extension('jobs')], tools: ['ext:pi-background/background_list'] });
  expect(child.active()).toEqual(['background_list']);
  expect(child.bridge).toBeDefined();
  child.bridge!.open();
  expect(child.bridge!.poll()).toBeUndefined();
  expect((await child.call('background_list')).error).toBe(false);
  child.bridge!.close();
  await child.session.extensionRunner.emit({ type: 'session_tree', newLeafId: null, oldLeafId: null });
  await child.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  sessions.pop()!.dispose();
  expect(child.resetHistory).toHaveBeenCalledTimes(3);
});

it('unbinds cleanup after direct SDK disposal, with no cross-session reset', async () => {
  const first = await open({ extensions: false });
  const second = await open({ extensions: false });
  sessions.pop()!.dispose();
  expect(second.resetHistory).toHaveBeenCalledOnce();
  expect(first.resetHistory).not.toHaveBeenCalled();
  sessions.pop()!.dispose();
  expect(first.resetHistory).toHaveBeenCalledOnce();
  expect(second.resetHistory).toHaveBeenCalledOnce();
});

it('excludes before factory side effects, preserving the SDK replacement and omitting the Jobs bridge', async () => {
  plugin('override', `add('codemode');`);
  const child = await open({ extensions: ['*', extension('jobs')], excludeExtensions: ['pi-background', 'override'] });
  expect(child.bridge).toBeUndefined();
  expect(child.session.getAllTools().find(tool => tool.name === 'codemode')?.sourceInfo.path).toBe('builtin:codemode');
});

it('keeps history replacement opt-outs across settings, profiles and CLI, and honors explicit re-enabling', async () => {
  plugin('old', `add('global_history_file'); add('history_file')`);
  const profile = { tools: [], extensions: ['old'] };
  expect((await open({ ...profile, disallowedTools: ['memory_search', 'recall'] })).active()).toEqual([]);
  file(join(agent, 'settings.json'), { defaultTools: ['-memory_search', '-recall', '+history_file'] });
  expect((await open(profile)).active()).toEqual(['history_file']);
  process.argv.push('--exclude-tools', 'recall', '--tools', '-memory_search');
  expect((await open(profile)).active()).toEqual([]);
});

it('respects disabled CLI and settings resources', async () => {
  file(join(agent, 'settings.json'), { extensions: ['-builtin:tool-search'] });
  process.argv.push('--no-mcp', '-e', '-builtin:codemode');
  const child = await open();
  expect(child.loader.getExtensions().extensions.filter(e => e.path.startsWith('builtin:'))).toEqual([]);
  process.argv = [process.execPath, 'pi', '-ne'];
  expect((await open()).session.getToolDefinition('codemode')).toBeUndefined();
});

it('warns for orphaned selectors, refusing only unintentional zero-tool profiles', async () => {
  const profile = { extensions: ['missing'], tools: ['ext:other', 'Typo'] };
  await expect(open(profile)).rejects.toThrow(/zero tools.*Typo.*ext:other/);
  expect((await open({ extensions: false, tools: [] })).active()).toEqual([]);
  const child = await open({ ...profile, tools: ['read', ...profile.tools] });
  expect(child.notify).toHaveBeenCalledTimes(3);
  expect(child.active()).toEqual(['read']);
});

it('gates the effective source, even when a muted extension overrides a built-in or wins a late collision', async () => {
  const first = plugin('first', `add('read'); add('duplicate'); pi.on('before_agent_start', () => {
    add('late', { exposure: 'deferred' }); pi.setActiveTools(['late', 'read', 'duplicate', 'ok']);
  });`);
  const second = plugin('second', `add('duplicate'); add('late'); add('ok');`);
  const child = await open({ tools: ['read', 'ext:second'], extensions: [first, second] });
  expect(child.active()).toEqual(['late', 'ok']);
  expect((await child.call('late')).error).toBe(true);
  expect(child.session.getAllTools().find(t => t.name === 'late')?.sourceInfo.path).toBe(first);
  expect(child.active()).toEqual(['ok']);
  expect(child.callable()).toEqual(['ok']);
  expect((await child.call('ok')).text).toBe('ok');
});

it('keeps direct opt-ins, deferred activations and late denials without filesystem, registry scans or rebuilds per call', async () => {
  const path = plugin('lib', `add('optional', { defaultActive: false }); add('off', { defaultActive: false });
    pi.on('session_start', () => add('later', { exposure: 'deferred' }));
    pi.on('before_agent_start', () => { add('unwanted'); add('allowed', {defaultActive: false}); });`);
  const manifest = realpathSync.native(file(join(cwd, '.pi/package.json'), {
    name: '@test/pkg', pi: { extensions: ['./extensions'] },
  }));
  const reads = () => vi.mocked(readFileSync).mock.calls.filter(([file]) => file === manifest).length;
  await open();
  expect(reads()).toBe(0);
  const child = await open({ tools: ['ext:pkg', 'ext:pkg/optional', 'ext:pkg/later', 'ext:pkg/allowed'], extensions: [path] });
  expect(reads()).toBe(1);
  expect(child.active()).toEqual(['optional']);
  expect(child.callable()).toEqual(['later', 'optional']);
  child.session.setActiveToolsByName(['later', 'optional']);
  expect((await child.call('allowed')).error).toBe(false);
  expect(child.active()).toEqual(['allowed', 'later', 'optional']);
  const scan = vi.spyOn(child.session, 'getAllTools');
  const rebuild = vi.spyOn(child.session, 'setActiveToolsByName');
  vi.mocked(readFileSync).mockClear();
  for (let i = 0; i < 50; i++) {
    const event = { type: 'tool_call' as const, toolName: 'allowed', toolCallId: `call-${i}`, input: {} };
    expect((await child.session.extensionRunner.emitToolCall(event))?.block).not.toBe(true);
    expect(await child.session.extensionRunner.emitToolCall({ ...event, parentToolCallId: 'outer', toolName: 'unwanted' }))
      .toMatchObject({ block: true });
  }
  expect(readFileSync).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
  expect(rebuild).not.toHaveBeenCalled();
});

it('allows bare MCP servers without broadening extension selectors or re-admitting denied tools', async () => {
  plugin('adapter', `add('mcp__test__one'); add('mcp__test__two'); add('mcp__test2__one'); add('sibling');
    pi.on('session_start', () => pi.setActiveTools([...pi.getActiveTools(), 'codemode', 'tool_search']));`);
  const child = await open({ tools: ['mcp__test', 'ext:absent'], disallowedTools: ['tool_search', 'mcp__test__two'] });
  expect(child.active()).toEqual(['codemode', 'mcp__test__one']);
  expect(child.callable()).toEqual(['mcp__test__one']);
});

it.each(['direct', 'codemode', 'deferred'])('gates real late MCP registrations (%s) and Code Mode calls', async exposure => {
  file(join(cwd, '.pi/mcp.json'), { mcpServers: { server: {
    command: process.execPath, args: [fixture('e2e-mcp-stdio-server.mjs')], exposure,
  } } });
  plugin('helper', `add('helper'); add('read_mcp_resource'); add('mcp__other__echo');`);
  const child = await open({ tools: ['ext:helper', 'mcp__server__e*o'] });
  if (exposure === 'direct') {
    expect((await child.call('mcp__server__echo', { text: 'works' })).text).toContain('echo: works');
    expect((await child.call('mcp__server__secret')).error).toBe(true);
  } else {
    if (exposure === 'deferred') {
      expect(child.active()).toContain('tool_search');
      await child.call('tool_search', { query: 'echo' });
      expect(child.active()).toContain('mcp__server__echo');
      expect(child.active()).not.toContain('mcp__server__secret');
    } else {
      expect(child.active()).toContain('codemode');
      const code = `return await tools.mcp__server__echo({text: 'works'})`;
      expect((await child.call('codemode', { code })).text).toContain('echo: works');
      expect((await child.call('codemode', { code: 'return await tools.mcp__server__secret({})' })).text)
        .not.toContain('secret: called');
      expect(child.active()).not.toContain('mcp__server__echo');
    }
  }
  expect(child.callable()).toEqual(['helper', 'mcp__server__echo']);
}, 15_000);
