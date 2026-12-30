import { expect, it, vi } from 'vitest';
import type { ModelRuntime, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { bindInputs, capturedBuiltins, executionSettings, resolveBuiltins, terminalSelection } from '../../src/shared/execution.ts';
import type { ExecutionInputs, Profile } from '../../extensions/agents.ts';

function inputs() {
  const profiles = new Map<string, Profile>([['worker', {
    name: 'worker', description: 'Delegate', prompt: '', allowedSubagents: ['worker'], tools: ['read'],
  }]]);
  return {
    agentDir: '/private', modelRuntime: {} as ModelRuntime, profiles,
    settings: { maxConcurrent: 2, maxSubagentDepth: null, rememberAgents: false, reportUsage: false,
      widgetMode: 'off', showModel: false, showCost: false },
    builtins: vi.fn((_cwd: string) => [{ name: 'read' }, { name: 'ls' }] as ToolDefinition[]),
    childExtensions: [vi.fn()], excludeTools: ['wri*'],
  } satisfies ExecutionInputs;
}

it('takes a root-local configuration snapshot, not copies of application implementations', () => {
  const host = inputs(), bound = bindInputs(host);
  host.profiles.get('worker')!.tools!.push('bash');
  host.profiles.clear();
  host.settings.maxConcurrent = 1;
  host.excludeTools.length = host.childExtensions.length = 0;
  expect(bound.profiles.get('worker')?.tools).toEqual(['read']);
  expect(bound.settings.maxConcurrent).toBe(2);
  expect(bound.excludeTools).toEqual(['wri*']);
  expect(bound.childExtensions).toHaveLength(1);
  expect(bound.builtins).toBe(host.builtins);
  expect(bound.modelRuntime).toBe(host.modelRuntime);
  expect(bound.builtins).not.toHaveBeenCalled();
});

it('rejects invalid limits and unknown built-in pins instead of accepting an unusable queue or false receipt', () => {
  const host = inputs();
  host.profiles.get('worker')!.tools = ['list'];
  expect(() => bindInputs(host)).toThrow(/unknown built-in: list/);
  host.settings.maxConcurrent = 0;
  expect(() => bindInputs(host)).toThrow(/maxConcurrent/);
});

it('distinguishes selected names from implementations and never substitutes an SDK default', () => {
  const host = inputs();
  const names = capturedBuiltins(['read', 'codemode'], [{ name: 'ls' }, { name: 'host' }, { name: 'write' }]);
  expect(names).toEqual(['read', 'write', 'ls']);
  const selected = resolveBuiltins(host, '/task', names, ['ls']);
  expect(host.builtins).toHaveBeenCalledExactlyOnceWith('/task');
  expect(selected.customTools).toEqual([{ name: 'read' }]);
  expect(selected.excludeTools).toEqual(expect.arrayContaining(['ls', 'write', 'powershell', 'bash', 'wri*']));
  expect(selected.excludeTools).not.toContain('read');
  expect(() => resolveBuiltins(host, '/task', ['bash'])).toThrow(/Host did not supply bash/);
  expect(resolveBuiltins(undefined, '/task', ['bash']).excludeTools).not.toContain('bash');
});

it('keeps terminal replacement, wildcard, modifier, and explicit profile veto precedence', () => {
  const settings = ['-read', '-edit', '-archive'];
  const { selected } = terminalSelection({ tools: ['r*', 'edit', 'write'], excludeTools: ['wri*'] }, settings, ['edit']);
  expect(['read', 'write', 'edit', 'bash', 'archive'].filter(n => selected(n))).toEqual(['read']);
  const mods = terminalSelection({ tools: ['-read', '+read', '-archive'], noTools: true }, settings);
  expect(['read', 'bash', 'archive'].filter(n => mods.selected(n))).toEqual(['read']);
});

it('inherits Pi turn and transport choices, never discovery, shell, local defaults or model selection', () => {
  const effective = {
    images: { blockImages: true }, codemode: { mode: 'only' as const }, retry: { enabled: false },
    compaction: { reserveTokens: 4096 }, thinkingBudgets: { high: 16384 }, transport: 'sse' as const,
    httpIdleTimeoutMs: 12345, websocketConnectTimeoutMs: 34567,
    steeringMode: 'all' as const, followUpMode: 'one-at-a-time' as const,
  };
  expect(executionSettings({ ...effective, defaultTools: ['+bash'], shellCommandPrefix: 'prefix',
    packages: ['/personal'], sessionDir: '/other', defaultModel: 'local', cacheWarming: 'idle',
  })).toStrictEqual(effective);
});

it('prevents malformed depth limits from granting a level or advertising an unlimited receipt', () => {
  const host: ExecutionInputs = inputs();
  for (const depth of [0, 1, null]) {
    host.settings.maxSubagentDepth = depth;
    expect(bindInputs(host).settings.maxSubagentDepth).toBe(depth);
  }
  for (const depth of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    host.settings.maxSubagentDepth = depth;
    expect(() => bindInputs(host)).toThrow(/maxSubagentDepth/);
  }
});

it('uses the values it validated and does not send unrelated application settings to the menu', () => {
  const host = inputs();
  let calls = 0;
  const settings = { ...host.settings, get maxConcurrent() { return ++calls === 1 ? 2 : 0; }, unrelated: 'host only' };
  const bound = bindInputs({ ...host, settings });
  expect(bound.settings.maxConcurrent).toBe(2);
  expect(bound.settings).not.toHaveProperty('unrelated');
  expect(calls).toBe(1);
});
