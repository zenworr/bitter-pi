import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, type AgentSession, type ToolDefinition } from '@earendil-works/pi-coding-agent';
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
function mcpServer(exposure: string) {
  file(join(cwd, '.pi/mcp.json'), { mcpServers: { server: {
    command: process.execPath, args: [fixture('e2e-mcp-stdio-server.mjs')], exposure,
  } } });
}
const custom: ToolDefinition = {
  name: 'agent_run', label: 'child', description: 'own children', parameters: Type.Object({}),
  async execute() { return { content: [], details: {} }; },
};

async function open(profile: Partial<Profile> = {}, options: { trusted?: boolean; inject?: boolean; manager?: SessionManager; install?: ChildOptions['install'] } = {}) {
  const resetHistory = vi.fn(async () => {});
  const customTools = options.inject ? [custom] : [];
  const o = {
    ctx: { cwd, isProjectTrusted: () => options.trusted ?? true },
    job: { profile: { name: 'tester', ...profile }, isolated: profile.isolated ?? false,
      builtins: profile.tools ?? ['bash', 'edit', 'read', 'write'], excludeTools: profile.disallowedTools ?? [] },
    cwd, customTools, resetHistory, install: options.install,
  } as unknown as ChildOptions;
  const { bind, narrow, ...config } = await scope(o, 'only child');
  const faux = fauxProvider({ models: [{ id: 'test', contextWindow: 200_000 }] });
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  const { session } = await createAgentSession({ ...config, modelRuntime, model: faux.getModel(),
    cwd, sessionManager: options.manager ?? SessionManager.inMemory(cwd) });
  sessions.push(session);
  bind(session);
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
  return { session, resetHistory, call, faux, loader: config.resourceLoader, settings: config.settingsManager,
    active: () => session.getActiveToolNames().sort(), callable: () => session.getCallableToolNames().sort() };
}

it('separates omitted, empty, explicit and denied built-ins, including PowerShell and orchestration', async () => {
  file(join(agent, 'settings.json'), { defaultTools: ['+powershell'] });
  plugin('override', `add('agent_run'); add('processes'); add('send'); add('other');`);
  expect((await open({ extensions: false })).active()).toEqual(['bash', 'edit', 'read', 'write']);
  expect((await open({ tools: [] })).active()).toEqual(['other']);
  expect((await open({ tools: [], extensions: false })).active()).toEqual([]);
  const child = await open({ tools: ['read', 'edit', 'powershell'], disallowedTools: ['other', 'edit'] }, { inject: true });
  expect(child.active()).toEqual(['agent_run', 'powershell', 'read']);
  expect(child.session.getAllTools().find(t => t.name === 'agent_run')?.sourceInfo.source).toBe('sdk');
  const disabled = await open({ tools: [], extensions: false }, { inject: true });
  expect(disabled.active()).toEqual(['agent_run']);
  await disabled.call('agent_run');
  expect(disabled.resetHistory).toHaveBeenCalledOnce();
});

it('keeps isolated sessions free of extensions, skills, prompts, and context files', async () => {
  plugin('probe', `add('unwanted')`);
  file(join(cwd, '.pi/skills/probe.md'), '---\nname: probe\ndescription: hidden\n---\nprobe');
  for (const path of ['AGENTS.md', '.pi/APPEND_SYSTEM.md', '.pi/SYSTEM.md', '.pi/prompts/test.md'])
    file(join(cwd, path), 'NOT IN PROMPT');
  const discover = vi.spyOn(DefaultResourceLoader.prototype, 'reload');
  const child = await open({ isolated: true, tools: ['read'] });
  const second = await open({ isolated: true, tools: ['read'], disallowedTools: ['read'] });
  expect(discover).not.toHaveBeenCalled();
  expect(second.active()).toEqual([]);
  const before = second.loader.getExtensions().runtime;
  expect(before).not.toBe(child.loader.getExtensions().runtime);
  await second.loader.reload();
  expect(second.loader.getExtensions().runtime).not.toBe(before);
  expect(child.active()).toEqual(['read']);
  expect(child.loader.getExtensions().extensions).toEqual([]);
  expect(child.loader.getSkills().skills).toEqual([]);
  expect(child.loader.getPrompts().prompts).toEqual([]);
  expect(child.session.systemPrompt).toContain('only child');
  expect(child.session.systemPrompt).not.toContain('NOT IN PROMPT');
});

it('uses parent trust for project settings, extension and skill discovery', async () => {
  file(join(cwd, '.pi/settings.json'), { defaultTools: ['-write'] });
  file(join(cwd, '.pi/skills/probe.md'), '---\nname: probe\ndescription: visible\n---\nprobe');
  plugin('trusted', `pi.on('session_start', (_, ctx) => add(ctx.isProjectTrusted() ? 'trusted' : 'different'));`);
  const child = await open({ tools: ['write'] });
  expect(child.settings.isProjectTrusted()).toBe(true);
  expect(child.active()).toEqual(['trusted']);
  expect(child.loader.getSkills().skills.map(skill => skill.name)).toEqual(['probe']);
  const denied = await open({ tools: ['write'] }, { trusted: false });
  expect(denied.settings.isProjectTrusted()).toBe(false);
  expect(denied.active()).toEqual(['write']);
  expect(denied.loader.getSkills().skills).toEqual([]);
});

it('applies CLI flags before session_start only for extensions loaded by the agent', async () => {
  plugin('target', `
    pi.registerFlag('target', { type: 'string', default: 'local' });
    pi.registerFlag('mark', { type: 'boolean', default: false });
    pi.on('session_start', () => add(pi.getFlag('target') + '_' + pi.getFlag('mark')));`);
  process.argv.push('--target=staging', '--mark', '--parent-only=ignored');
  const child = await open({ tools: [] });
  expect(child.active()).toEqual(['staging_true']);
  expect(child.session.extensionRunner.getFlagValues().has('parent-only')).toBe(false);
  const disabled = await open({ extensions: false });
  expect(disabled.session.extensionRunner.getFlagValues().has('target')).toBe(false);
});

it('does not repopulate disabled skills at resources_discover', async () => {
  const skill = file(join(cwd, 'extra.md'), '---\nname: extra\ndescription: from extension\n---\nextra');
  plugin('extra', `pi.on('resources_discover', () => ({ skillPaths: [${JSON.stringify(skill)}] }));`);
  expect((await open({ skills: true })).loader.getSkills().skills).toHaveLength(1);
  process.argv.push('--no-skills');
  expect((await open()).loader.getSkills().skills).toHaveLength(0);
  process.argv.pop();
  expect((await open({ skills: false })).loader.getSkills().skills).toHaveLength(0);
});

it('installs only the supplied launch tool before session_start and expires history on lifecycle boundaries', async () => {
  file(join(agent, 'settings.json'), { extensions: [extension('jobs')] });
  expect((await open({ tools: [] })).active()).toEqual([]);
  const events: string[] = [];
  const install: ChildOptions['install'] = pi => {
      events.push('install');
      pi.registerTool({ ...custom, name: 'probe' });
      pi.registerTool({ ...custom, name: 'job_run' });
      pi.on('session_start', () => { events.push('start'); });
  };
  const child = await open({ tools: [], disallowedTools: ['job_run'] }, { install });
  expect(child.active()).toEqual(['probe']);
  expect(events).toEqual(['install', 'start']);
  expect((await child.call('probe')).error).toBe(false);
  await child.session.extensionRunner.emit({ type: 'session_tree', newLeafId: null, oldLeafId: null });
  await child.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  sessions.pop()!.dispose();
  expect(child.resetHistory).toHaveBeenCalledTimes(3);
});

it('installs the process operations without discovery, but not under isolation', async () => {
  const install = vi.fn();
  await open({ isolated:true }, {install});
  expect(install).not.toHaveBeenCalled();
  await open({ extensions:false }, {install});
  process.argv.push('--no-extensions');
  await open({}, {install});
  expect(install).toHaveBeenCalledTimes(2);
});

it('unbinds cleanup after direct SDK disposal, with no cross-session reset', async () => {
  const first = await open({ extensions: false });
  const manager = SessionManager.inMemory(cwd, undefined, [first.session.sessionManager.getHeader()!]);
  const second = await open({ extensions: false }, { manager });
  expect(second.session.sessionId).toBe(first.session.sessionId);
  sessions.pop()!.dispose();
  expect(second.resetHistory).toHaveBeenCalledOnce();
  expect(first.resetHistory).not.toHaveBeenCalled();
  sessions.pop()!.dispose();
  expect(first.resetHistory).toHaveBeenCalledOnce();
  expect(second.resetHistory).toHaveBeenCalledOnce();
});

it('disables discovery before factory effects and keeps built-in replacements otherwise', async () => {
  file(join(agent, 'settings.json'), { extensions: [extension('jobs')] });
  plugin('override', `add('codemode');`);
  const child = await open({ extensions: false });
  expect(child.session.getToolDefinition('codemode')).toBeUndefined();
  expect(child.session.getToolDefinition('probe')).toBeUndefined();
  file(join(cwd, '.pi/settings.json'), { extensions: ['-./extensions/override.js'] });
  const normal = await open();
  expect(normal.session.getAllTools().find(tool => tool.name === 'codemode')?.sourceInfo.path).toBe('builtin:codemode');
});

it('honors exact defaultTools opt-outs and re-enabling, with profile and CLI vetoes winning', async () => {
  plugin('tools', `add('archive'); add('history'); add('extra', { defaultActive: false });`);
  file(join(agent, 'settings.json'), { defaultTools: ['-archive', '-history', '+history', '+extra', '-read'] });
  const profile = { tools: ['read'] };
  expect((await open(profile)).active()).toEqual(['extra', 'history']);
  expect((await open({ ...profile, disallowedTools: ['extra'] })).active()).toEqual(['history']);
  process.argv.push('--exclude-tools', 'hist*', '--tools', '-extra');
  const child = await open(profile);
  child.session.setActiveToolsByName(['read', 'archive', 'history', 'extra']);
  expect(child.active()).toEqual([]);
  expect(child.callable()).toEqual([]);
  for (const name of ['read', 'archive', 'history', 'extra']) expect((await child.call(name)).error).toBe(true);
});

it('replaces only matching default opt-outs before profile and CLI exclusions', async () => {
  file(join(agent, 'settings.json'), { defaultTools: ['-edit', '-read', '-write', '-extra', '-mcp__server__secret'] });
  plugin('tools', `add('extra');`);
  mcpServer('codemode');
  process.argv.push('--tools', 'edit,re*,write,ex*,codemode', '--exclude-tools', 'wri*');
  const child = await open({ disallowedTools: ['read'] });
  expect(child.active()).toEqual(['codemode', 'edit', 'extra']);
  // Pi keeps unlisted MCP tools callable indirectly unless specifically excluded.
  const code = `return await tools.mcp__server__echo({text: 'works'})`;
  expect((await child.call('codemode', { code })).text).toContain('echo: works');
  expect(child.callable()).toEqual(['edit', 'extra', 'mcp__server__echo']);
  expect(child.session.getToolDefinition('mcp__server__secret')).toBeUndefined();
}, 15_000);

it('does not auto-activate opt-in or deferred overrides of built-in names', async () => {
  plugin('override', `add('grep', { defaultActive: false }); add('ls', { exposure: 'deferred' });`);
  const child = await open({ tools: ['grep', 'ls', 'find'] });
  expect(child.active()).toEqual(['find']);
});

it('keeps negative History and Archive defaults effective even under indirect calls', async () => {
  plugin('data', `add('archive'); add('history'); add('ok');`);
  file(join(agent, 'settings.json'), { defaultTools: ['-archive', '-history'] });
  const child = await open({ tools: [] });
  expect(child.active()).toEqual(['ok']);
  expect(child.callable()).toEqual(['ok']);
  file(join(agent, 'settings.json'), { defaultTools: ['-archive', '-history', '+history'] });
  expect((await open({ tools: [] })).active()).toEqual(['history', 'ok']);
});

it('applies CLI tool restrictions to the real SDK registry and nested calls', async () => {
  plugin('tools', `add('extra', {
    async execute(_id, _args, _signal, _update, ctx) {
      const denied = await ctx.executeTool('late', {});
      return denied.result;
    }
  });
  pi.on('session_start', () => add('late', { exposure: 'deferred' }));`);
  process.argv.push('--no-builtin-tools');
  expect((await open()).active()).toEqual(['extra']);
  process.argv.pop();
  process.argv.push('--exclude-tools', 'late');
  const child = await open({ tools: [] });
  expect(child.callable()).toEqual(['extra']);
  expect((await child.call('extra')).text).toBe('Tool late not found');
  process.argv.push('--tools', 'read,write,extra');
  expect((await open({ tools: ['read'] })).active()).toEqual(['extra', 'read']);
  process.argv = [process.execPath, 'pi', '--no-tools'];
  const none = await open();
  expect(none.active()).toEqual([]);
  expect(none.callable()).toEqual([]);
});

it.each([{}, { extensions: false }, { isolated: true }])('honors explicit CLI selections and ordered modifiers (%j)', async profile => {
  file(join(agent, 'settings.json'), { defaultTools: ['-read', '-write', '-agent_run'] });
  process.argv.push('--no-tools', '--tools', 'agent_run,read');
  const explicit = await open(profile, { inject: !('isolated' in profile) });
  expect(explicit.active()).toEqual('isolated' in profile ? ['read'] : ['agent_run', 'read']);
  expect(explicit.callable()).toEqual(explicit.active());
  let declared: string[] = [];
  explicit.faux.setResponses([ctx => {
    declared = getCurrentTools(ctx.messages).map(tool => tool.name).sort();
    return fauxAssistantMessage('done');
  }]);
  await explicit.session.prompt('test');
  expect(declared).toEqual(explicit.active());
  process.argv = [process.execPath, 'pi', '--tools', '-write,+write'];
  expect((await open(profile)).callable()).toContain('write');
  process.argv.push('--exclude-tools', 'wri*');
  expect((await open(profile)).callable()).not.toContain('write');
  process.argv = [process.execPath, 'pi', '--no-builtin-tools', '--tools', '+read'];
  expect((await open(profile)).active()).toEqual(['read']);
});

it('respects disabled CLI and settings resources', async () => {
  file(join(agent, 'settings.json'), { extensions: ['-builtin:tool-search'] });
  process.argv.push('--no-mcp', '-e', '-builtin:codemode');
  const child = await open();
  expect(child.loader.getExtensions().extensions.filter(e => e.path.startsWith('builtin:'))).toEqual([]);
  process.argv = [process.execPath, 'pi', '-ne'];
  expect((await open()).session.getToolDefinition('codemode')).toBeUndefined();
});

it('keeps denied overrides and late collisions out of the registry, even after reactivation', async () => {
  plugin('first', `add('read'); add('duplicate'); pi.on('before_agent_start', () => {
    add('late', { exposure: 'deferred' }); pi.setActiveTools(['late', 'read', 'duplicate', 'ok']);
  });`);
  plugin('second', `add('duplicate'); add('late'); add('ok');`);
  const child = await open({ tools: ['read'], disallowedTools: ['read', 'late', 'duplicate'] });
  expect(child.active()).toEqual(['ok']);
  for (const name of ['late', 'duplicate', 'read']) {
    expect((await child.call(name)).error).toBe(true);
    expect(child.session.getToolDefinition(name)).toBeUndefined();
  }
  expect(child.active()).toEqual(['ok']);
  expect(child.callable()).toEqual(['ok']);
  expect((await child.call('ok')).text).toBe('ok');
});

it('keeps direct opt-ins, deferred activations and late denials without filesystem, registry scans or rebuilds per call', async () => {
  // Pi's MCP extension separately scans its registry on every tool_call.
  process.argv.push('--no-mcp');
  plugin('lib', `add('optional', { defaultActive: false }); add('off', { defaultActive: false });
    pi.on('session_start', () => add('later', { exposure: 'deferred' }));
    pi.on('before_agent_start', () => { add('unwanted'); add('allowed'); });`);
  file(join(agent, 'settings.json'), { defaultTools: ['+optional'] });
  const child = await open({ tools: [], disallowedTools: ['unwanted'] });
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

it('respects exact tool vetoes when an extension tries to reactivate tools', async () => {
  plugin('adapter', `add('one'); add('two'); add('two_more');
    pi.on('session_start', () => pi.setActiveTools([...pi.getActiveTools(), 'codemode', 'tool_search', 'two']));`);
  const child = await open({ tools: [], disallowedTools: ['tool_search', 'two'] });
  expect(child.active()).toEqual(['codemode', 'one', 'two_more']);
  expect(child.callable()).toEqual(['one', 'two_more']);
});

it.each(['direct', 'codemode', 'deferred'])('gates real late MCP registrations (%s) and Code Mode calls', async exposure => {
  mcpServer(exposure);
  plugin('helper', `add('helper'); add('read_mcp_resource'); add('mcp__other__echo');`);
  const child = await open({ tools: [], disallowedTools: ['mcp__server__secret', 'read_mcp_resource', 'mcp__other__echo'] });
  expect(child.session.getToolDefinition('mcp__server__secret')).toBeUndefined();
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

it('discovers both controllers through a symlink without installing either on the child, even on reload', async () => {
  const alias = join(agent, 'linked');
  symlinkSync(dirname(extension('jobs')), alias, 'junction');
  file(join(agent, 'settings.json'), { extensions: ['agents.ts', 'jobs.ts'].map(name => join(alias, name)) });
  const { loader } = await open({ tools: [] });
  function check() {
    const { extensions, errors } = loader.getExtensions();
    expect(errors).toEqual([]);
    const roots = extensions.filter(e => ['agents.ts', 'jobs.ts'].includes(basename(e.path)));
    expect(roots).toHaveLength(2);
    for (const root of roots) {
      expect(root.tools.size).toBe(0);
      expect(root.commands.size).toBe(0);
      expect(root.handlers.size).toBe(0);
    }
  }
  check();
  await loader.reload();
  check();
});
