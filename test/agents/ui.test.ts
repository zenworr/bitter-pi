import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, InputEvent } from '@earendil-works/pi-coding-agent';
import { CombinedAutocompleteProvider, type AutocompleteProvider, type Component, visibleWidth } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { profiles, settings } from '../../src/agents/profiles.ts';
import type { Context, Job, Profile } from '../../src/agents/types.ts';
import { ui } from '../../src/agents/ui.ts';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function job(fields: Partial<Job> = {}) {
  return {
    id: 'job-1', handle: 'explore', type: 'Explore', description: 'Find things', status: 'running',
    startedAt: Date.now(), done: Promise.resolve(), turns: 2, toolUses: 1, ...fields,
  } as Job;
}

function setup(jobs: Job[] = [], mode: Context['mode'] = 'tui') {
  const cwd = mkdtempSync(join(process.cwd(), '.ui-test-'));
  roots.push(cwd);
  vi.stubEnv('PI_CODING_AGENT_DIR', join(cwd, 'global'));
  const hooks: Record<string, (event: unknown, ctx: Context) => unknown> = {};
  const commands: Record<string, { handler(args: string, ctx: Context): Promise<void> }> = {};
  const pi = {
    on: (name: string, hook: typeof hooks[string]) => { hooks[name] = hook; },
    registerCommand: (name: string, command: typeof commands[string]) => { commands[name] = command; },
  } as unknown as ExtensionAPI;
  const choices: string[] = [];
  const widgets = new Map<string, Component | string[] | undefined>();
  const tui = { getFocusedComponent: vi.fn<() => object>(() => ({ getText: () => '' })) };
  const unsubscribe = vi.fn();
  let key: (data: string) => { consume?: boolean } | undefined;
  let provider: AutocompleteProvider;
  const files = new CombinedAutocompleteProvider([], cwd, null);
  const screen = {
    notify: vi.fn(), setStatus: vi.fn(), getEditorText: vi.fn(() => ''),
    select: vi.fn(async (_title: string, rows: string[]) => {
      const choice = choices.shift();
      return rows.find(row => choice && row.startsWith(choice));
    }),
    confirm: vi.fn(async () => true), editor: vi.fn<Context['ui']['editor']>(), input: vi.fn<Context['ui']['input']>(),
    setWidget: vi.fn((name: string, widget) => widgets.set(name, typeof widget === 'function' ? widget(tui) : widget)),
    onTerminalInput: vi.fn(listener => { key = listener; return unsubscribe; }),
    addAutocompleteProvider: vi.fn(factory => { provider = factory(files); }),
  };
  const hasUI = mode === 'tui' || mode === 'rpc';
  const ctx = { cwd, mode, hasUI, ui: screen, isProjectTrusted: () => true } as unknown as Context;
  const config = settings(cwd);
  const app = {
    settings: config, profiles: vi.fn<() => Profile[]>(() => [...profiles(cwd, config, true).values()]),
    list: vi.fn(() => jobs), mention: vi.fn(async () => {}), stop: vi.fn(() => true),
    steer: vi.fn(() => true), detach: vi.fn(() => false),
  };
  app.settings.packageAgents = false;
  const view = ui(pi, app);
  const start = () => hooks.session_start({}, ctx);
  start();
  return { ...view, app, ctx, screen, widgets, files, tui, unsubscribe, start,
    key: (data: string) => key(data),
    input: (text: string, fields: Partial<InputEvent> = {}) => hooks.input({ source: 'interactive', text, ...fields }, ctx),
    menu: (...steps: string[]) => { choices.push(...steps); return commands.agents.handler('', ctx); },
    complete: (text: string) => provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal }),
  };
}

describe('TUI mentions', () => {
  it('sends direct multiline messages to known aliases, handles, IDs and profiles only', async () => {
    const { app, input, ctx } = setup([job({ alias: 'scout' })]);
    for (const handle of ['scout', 'explore', 'job-1', 'plan']) {
      expect(await input(`@${handle.toUpperCase()} first\nsecond  `)).toEqual({ action: 'handled' });
      expect(app.mention).toHaveBeenLastCalledWith(ctx, handle, 'first\nsecond');
    }
    await input('@agent-scout next');
    expect(app.mention).toHaveBeenLastCalledWith(ctx, 'scout', 'next');
    for (const prompt of ['@src/path look', '@README look', '@plan', '@plan   ', 'ask @plan please']) {
      expect(await input(prompt)).toBeUndefined();
    }
    await input('@plan x', { source: 'extension' });
    await input('@plan x', { source: 'rpc' });
    expect(app.mention).toHaveBeenCalledTimes(5);
  });

  it('preserves @main attachments and consumes dispatch failures without a main-model fallback', async () => {
    const { app, input, screen } = setup();
    const images = [{ type: 'image' as const, data: '', mimeType: 'image/png' }];
    expect(await input('@Main @plan here', { images })).toEqual({ action: 'transform', text: '@plan here', images });
    app.mention.mockRejectedValueOnce(new Error('Unavailable'));
    expect(await input('@plan help')).toEqual({ action: 'handled' });
    expect(screen.notify).toHaveBeenCalledWith(expect.stringContaining('Unavailable'), 'error');
  });

  it('adds agent rows to Pi file completion once and respects opt-out for both completion and routing', async () => {
    const { app, screen, start, complete, files, input } = setup([job({ alias: 'scout' })]);
    start();
    expect(screen.addAutocompleteProvider).toHaveBeenCalledTimes(1);
    const file = { value: '@src', label: 'src' };
    vi.spyOn(files, 'getSuggestions').mockResolvedValue({ prefix: '@S', items: [file] });
    expect((await complete('ask @S'))?.items.map(i => i.value)).toEqual(['@scout', '@src']);
    app.settings.agentMentions = 'off';
    expect((await complete('@S'))?.items).toEqual([file]);
    expect(await input('@scout test')).toBeUndefined();
    expect(await input('@main test')).toBeUndefined();
    expect(app.mention).not.toHaveBeenCalled();
  });

  it('uses only dialogs and text widgets in RPC, never intercepting @ input', async () => {
    const { input, screen, app, refresh, menu, widgets } = setup([job({ background: true })], 'rpc');
    await input('@explore help', { source: 'rpc' });
    await input('@explore help');
    refresh();
    expect(screen.onTerminalInput).not.toHaveBeenCalled();
    expect(screen.addAutocompleteProvider).not.toHaveBeenCalled();
    expect(app.mention).not.toHaveBeenCalled();
    expect(widgets.get('subagents')).toEqual([expect.stringContaining('@explore')]);
    expect(widgets.get('subagents-fleet')).toEqual([expect.stringContaining('Fleet')]);
    expect(screen.setWidget.mock.calls.every(([, value]) => Array.isArray(value))).toBe(true);
    expect(screen.setStatus).toHaveBeenCalledWith('subagents', '1 active · /agents');
    await menu('1.', 'Details');
    expect(screen.editor.mock.calls[0][1]).toContain('job-1');
    screen.editor.mockResolvedValueOnce('new goal');
    await menu('1.', 'Steer');
    expect(app.steer).toHaveBeenCalledWith('job-1', 'new goal');
  });

  it.each(['print', 'json'] as const)('leaves %s input and UI alone', async mode => {
    const { input, screen, app, refresh, menu } = setup([job()], mode);
    await input('@explore help');
    await menu('Fleet');
    refresh();
    expect(screen.onTerminalInput).not.toHaveBeenCalled();
    expect(screen.addAutocompleteProvider).not.toHaveBeenCalled();
    expect(screen.setWidget).not.toHaveBeenCalled();
    expect(screen.select).not.toHaveBeenCalled();
    expect(app.mention).not.toHaveBeenCalled();
  });
});

describe('fleet', () => {
  it('does no startup scans, shows only background work above the prompt, and releases controls', async () => {
    const background = job({ id: 'two', handle: 'helper', background: true, lastTool: 'grep' });
    const { app, refresh, widgets, screen, key, tui, dispose, unsubscribe } = setup([job(), background]);
    expect(app.list).not.toHaveBeenCalled();
    expect(app.profiles).not.toHaveBeenCalled();
    refresh();
    const above = widgets.get('subagents') as string[];
    expect(above).toHaveLength(1);
    expect(above[0]).toContain('grep');
    const below = widgets.get('subagents-fleet') as Component;
    expect(below.render(100).join('')).toMatch(/@main.*@explore.*@helper/);
    expect(visibleWidth(below.render(10)[0])).toBeLessThanOrEqual(10);
    expect(screen.setStatus).toHaveBeenCalledWith('subagents', expect.stringContaining('ctrl+b'));
    expect(key('\x02')).toBeUndefined();
    app.detach.mockReturnValue(true);
    expect(key('\x02')).toEqual({ consume: true });
    tui.getFocusedComponent.mockReturnValueOnce({});
    expect(key('\x02')).toBeUndefined();
    expect(key('\x1b[B')).toEqual({ consume: true });
    expect(screen.select).toHaveBeenCalledWith(expect.stringContaining('Fleet'), expect.any(Array));
    app.list.mockReturnValue([]);
    refresh();
    expect(widgets.get('subagents')).toBeUndefined();
    expect(widgets.get('subagents-fleet')).toBeUndefined();
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', undefined);
    expect(key('\x02')).toBeUndefined();
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each(['tui', 'rpc'] as const)('updates changed surfaces only and clears once in %s', mode => {
    const work = job({ background: true, completedAt: Date.now() });
    const { screen, refresh, dispose } = setup([work], mode);
    refresh();
    refresh();
    expect(screen.setStatus).toHaveBeenCalledTimes(1);
    expect(screen.setWidget).toHaveBeenCalledTimes(2);
    work.lastTool = 'grep';
    refresh();
    expect(screen.setWidget).toHaveBeenCalledTimes(3);
    expect(screen.setWidget.mock.calls.at(-1)?.[0]).toBe('subagents');
    expect(screen.setStatus).toHaveBeenCalledTimes(1);
    dispose();
    dispose();
    refresh();
    expect(screen.setWidget).toHaveBeenCalledTimes(5);
    expect(screen.setStatus).toHaveBeenCalledTimes(2);
  });

  it('applies model, cost, fleet and widget settings on refresh without hiding the active status', () => {
    const live = job({
      model: { id: 'my-model' } as Job['model'], thinking: 'high',
      usage: { totalTokens: 50, cost: { total: 0.003 } } as Job['usage'],
    });
    const { app, refresh, widgets, screen, key } = setup([live]);
    Object.assign(app.settings, { widgetMode: 'all', showCost: true, showModel: true, fleetView: false });
    refresh();
    expect(widgets.get('subagents')).toEqual([expect.stringContaining('my-model:high 50 tokens ~$0.0030')]);
    expect(widgets.get('subagents-fleet')).toBeUndefined();
    expect(key('\x1b[B')).toBeUndefined();
    app.settings.widgetMode = 'off';
    refresh();
    expect(widgets.get('subagents')).toBeUndefined();
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', expect.stringContaining('1 active'));
  });

  it('never offers control of children or routes their private handles and IDs', async () => {
    const child = job({ id: 'child-id', handle: 'inner', alias: 'nested', owner: job(), detached: vi.fn() });
    const { app, menu, input, complete, screen } = setup([child]);
    app.profiles.mockReturnValue([{ name: 'child-id', description: 'collides', prompt: '' }]);
    await menu('1.', 'Stop');
    expect(screen.select.mock.calls.at(-1)?.[1]).toEqual(['Conversation', 'Details & usage']);
    for (const target of ['nested', 'inner', 'child-id']) await input(`@${target} hi`);
    expect((await complete('@'))?.items ?? []).toEqual([]);
    for (const fn of [app.mention, app.stop, app.steer, app.detach, child.detached]) expect(fn).not.toHaveBeenCalled();
  });

  it('does not send a stale menu action to a replacement with the same ID', async () => {
    const live = job();
    const { app, screen, menu } = setup([live]);
    screen.editor.mockImplementationOnce(async () => {
      app.list.mockReturnValue([job({ owner: job({ id: 'other' }) })]);
      return 'new goal';
    });
    await menu('1.', 'Steer');
    expect(app.steer).not.toHaveBeenCalled();
    expect(app.mention).not.toHaveBeenCalled();
  });

  it('controls an active job by ID, supports cancel, and resumes an existing conversation directly', async () => {
    const live = job({ status: 'queued' });
    const { app, menu, screen, ctx } = setup([live]);
    screen.editor.mockResolvedValueOnce('  adjust this ');
    await menu('1.', 'Steer');
    expect(app.steer).toHaveBeenCalledWith(live.id, 'adjust this');
    screen.confirm.mockResolvedValueOnce(false);
    await menu('1.', 'Stop');
    expect(app.stop).not.toHaveBeenCalled();
    await menu('1.', 'Stop');
    expect(app.stop).toHaveBeenCalledWith(live.id);
    live.detached = vi.fn();
    await menu('1.', 'Detach');
    expect(live.detached).toHaveBeenCalledOnce();
    expect(app.detach).not.toHaveBeenCalled();
    live.status = 'completed';
    live.sessionFile = join(ctx.cwd, 'not-read.jsonl');
    screen.editor.mockResolvedValueOnce('next');
    await menu('1.', 'Resume');
    expect(app.mention).toHaveBeenCalledWith(ctx, 'explore', 'next');
  });

  it('shows the saved branch, tool activity and usage without provider internals or consuming the answer', async () => {
    const saved = job({ status: 'completed', settled: true, usage: { totalTokens: 321 } as Job['usage'] });
    const { menu, screen, ctx } = setup([saved]);
    saved.sessionFile = join(ctx.cwd, 'test.jsonl');
    saved.sessionLeaf = 'answer';
    const messages = [
      { type: 'session', version: 3, cwd: ctx.cwd, id: 'test' },
      { type: 'message', id: 'start', parentId: null, message: { role: 'user', content: 'hello' } },
      { type: 'message', id: 'tool', parentId: 'start', message: { role: 'assistant', content: [
        { type: 'toolCall', name: 'read', arguments: { path: 'example' } },
      ] } },
      { type: 'message', id: 'answer', parentId: 'tool', message: { role: 'toolResult',
        content: [{ type: 'text', text: 'result' }], details: { secret: true } } },
      { type: 'message', id: 'other', parentId: 'start', message: { role: 'user', content: 'other branch' } },
    ];
    writeFileSync(saved.sessionFile, messages.map(m => JSON.stringify(m)).join('\n'));
    await menu('1.', 'Conversation');
    expect(screen.editor.mock.calls[0][0]).toContain('long tool results truncated');
    const body = screen.editor.mock.calls[0][1];
    expect(body).toMatch(/hello[\s\S]*read[\s\S]*result/);
    expect(body).not.toMatch(/secret|other branch/);
    await menu('1.', 'Details');
    expect(screen.editor.mock.calls[1][1]).toContain('321');
    expect(saved.consumed).toBeFalsy();
  });
});

describe('configuration', () => {
  it('creates a project Markdown profile and toggles only the header, without model involvement', async () => {
    const { app, ctx, menu, screen } = setup();
    const dir = join(ctx.cwd, '.pi');
    const file = join(dir, 'agents', 'custom.md');
    const content = '\uFEFF---\r\nname: My Reviewer\r\nenabled: true # keep\r\n---\r\nenabled: true\r\n';
    screen.input.mockResolvedValueOnce('custom');
    screen.editor.mockResolvedValueOnce(content);
    await menu('Create agent', dir);
    expect(readFileSync(file, 'utf8')).toBe(content);
    await menu('My Reviewer', 'Disable');
    expect(readFileSync(file, 'utf8')).toBe(content.replace('true', 'false'));
    await menu('My Reviewer', 'Enable');
    expect(readFileSync(file, 'utf8')).toBe(content);
    expect(app.mention).not.toHaveBeenCalled();
  });

  it('shadows built-ins without editing installed files and restores them on delete', async () => {
    const { app, ctx, menu } = setup();
    const dir = join(ctx.cwd, 'global');
    await menu('Explore', 'Disable', dir);
    const explore = () => app.profiles().find(p => p.name === 'Explore');
    expect(explore()?.enabled).toBe(false);
    expect(explore()?.tools).toContain('read');
    await menu('Explore', 'Delete');
    expect(explore()?.path).toBeUndefined();
    expect(existsSync(join(ctx.cwd, '.pi'))).toBe(false);
  });

  it('applies scoped settings and routes explicitly selected profiles without another turn', async () => {
    const { app, ctx, menu, screen, input } = setup();
    const dir = join(ctx.cwd, '.pi');
    screen.editor.mockResolvedValueOnce('{"agentMentions":"off","widgetMode":"all"}');
    await menu('Settings', dir);
    expect(app.settings.widgetMode).toBe('all');
    await input('@plan ignored');
    expect(app.mention).not.toHaveBeenCalled();
    screen.editor.mockResolvedValueOnce('prepare a plan');
    await menu('Plan', 'Message');
    expect(app.mention).toHaveBeenCalledWith(ctx, 'plan', 'prepare a plan');
  });

  it('rejects unsafe names, invalid settings and overwriting a concurrent change', async () => {
    const { ctx, menu, screen } = setup();
    const dir = join(ctx.cwd, '.pi');
    const file = join(dir, 'subagents.json');
    screen.input.mockResolvedValueOnce('../bad');
    await menu('Create agent', dir);
    expect(screen.editor).not.toHaveBeenCalled();
    screen.editor.mockResolvedValueOnce('not JSON');
    await menu('Settings', dir);
    expect(existsSync(file)).toBe(false);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, '{}');
    screen.editor.mockImplementationOnce(async () => {
      writeFileSync(file, '{"maxConcurrent":5}');
      return '{"agentMentions":"off"}';
    });
    await menu('Settings', dir);
    expect(settings(ctx.cwd).maxConcurrent).toBe(5);
    expect(screen.notify).toHaveBeenLastCalledWith(expect.stringContaining('Changed'), 'error');
  });
});
