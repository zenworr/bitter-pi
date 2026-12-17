import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ExtensionAPI, type InputEvent, Theme } from '@earendil-works/pi-coding-agent';
import {
  type AutocompleteProvider, CombinedAutocompleteProvider, type Component, getKeybindings, stripTerminalSequences, visibleWidth,
} from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { profiles, settings } from '../../src/agents/profiles.ts';
import type { Context, Job, Profile } from '../../src/agents/types.ts';
import { ui } from '../../src/agents/ui.ts';

const theme = new Theme(
  { accent: 12, muted: 7, dim: 8, text: 15, thinkingXhigh: 13, success: 10, warning: 11, error: 9 } as ConstructorParameters<typeof Theme>[0],
  { selectedBg: 0 } as ConstructorParameters<typeof Theme>[1], '256color',
);
const roots: string[] = [];
const views: ReturnType<typeof ui>[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  const tui = { terminal: { rows: 24 }, requestRender: vi.fn(), getFocusedComponent: vi.fn<() => object>(() => ({ getText: () => '' })) };
  const unsubscribe = vi.fn();
  let key: (data: string) => { consume?: boolean } | undefined;
  let provider: AutocompleteProvider;
  const files = new CombinedAutocompleteProvider([], cwd, null);
  const screen = {
    frames: [] as string[][],
    custom: vi.fn(async factory => {
      const component = factory(tui, theme, getKeybindings(), vi.fn());
      screen.frames.push(component.render(100).map(stripTerminalSequences));
      component.dispose?.();
    }),
    notify: vi.fn(), setStatus: vi.fn(), getEditorText: vi.fn(() => ''),
    select: vi.fn(async (_title: string, rows: string[]) => {
      const choice = choices.shift();
      return rows.find(row => choice && row.startsWith(choice));
    }),
    confirm: vi.fn(async () => true), editor: vi.fn<Context['ui']['editor']>(), input: vi.fn<Context['ui']['input']>(),
    setWidget: vi.fn((name: string, widget) => widgets.set(name, typeof widget === 'function' ? widget(tui, theme) : widget)),
    onTerminalInput: vi.fn(listener => { key = listener; return unsubscribe; }),
    addAutocompleteProvider: vi.fn(factory => { provider = factory(files); }),
  };
  const hasUI = mode === 'tui' || mode === 'rpc';
  const ctx = { cwd, mode, hasUI, ui: screen, isProjectTrusted: () => true } as unknown as Context;
  const config = settings(cwd, ctx.isProjectTrusted());
  const app = {
    settings: config, profiles: vi.fn<() => Profile[]>(() => [...profiles(cwd, config, true).values()]),
    list: vi.fn(() => jobs), mention: vi.fn(async () => {}), stop: vi.fn(() => true),
    steer: vi.fn(() => true), detach: vi.fn(() => false),
  };
  app.settings.packageAgents = false;
  const view = ui(pi, app);
  views.push(view);
  const start = () => hooks.session_start({}, ctx);
  start();
  return { ...view, app, ctx, screen, widgets, files, tui, unsubscribe, start,
    roster: () => widgets.get('bitter:activity') as Component,
    key: (data: string) => key(data),
    input: (text: string, fields: Partial<InputEvent> = {}) => hooks.input({ source: 'interactive', text, ...fields }, ctx),
    menu: () => commands.agents.handler('', ctx),
    dialogs: (...steps: string[]) => {
      choices.push(...steps);
      return commands.agents.handler('', { ...ctx, mode: 'rpc' });
    },
    complete: (text: string) => provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal }),
  };
}

describe('TUI mentions', () => {
  it('sends direct multiline messages to known aliases, handles, IDs and profiles only', async () => {
    const { app, input, ctx } = setup([job({ alias: 'scout' })]);
    for (const handle of ['scout', 'explore', 'job-1', 'general-purpose']) {
      expect(await input(`@${handle.toUpperCase()} first\nsecond  `)).toEqual({ action: 'handled' });
      expect(app.mention).toHaveBeenLastCalledWith(ctx, handle, 'first\nsecond');
    }
    await input('@agent-scout next');
    expect(app.mention).toHaveBeenLastCalledWith(ctx, 'scout', 'next');
    for (const prompt of ['@src/path look', '@README look', '@general-purpose', '@general-purpose   ', 'ask @general-purpose please']) {
      expect(await input(prompt)).toBeUndefined();
    }
    await input('@general-purpose x', { source: 'extension' });
    await input('@general-purpose x', { source: 'rpc' });
    expect(app.mention).toHaveBeenCalledTimes(5);
  });

  it('preserves @main attachments and consumes dispatch failures without a main-model fallback', async () => {
    const { app, input, screen } = setup();
    const images = [{ type: 'image' as const, data: '', mimeType: 'image/png' }];
    expect(await input('@Main @general-purpose here', { images })).toEqual({ action: 'transform', text: '@general-purpose here', images });
    app.mention.mockRejectedValueOnce(new Error('Unavailable'));
    expect(await input('@general-purpose help')).toEqual({ action: 'handled' });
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

  it('reuses bounded labels through a completion, but revalidates direct dispatch', async () => {
    const { app, complete, input } = setup();
    app.profiles.mockReturnValue([{ name: 'review', description: '\x1b[31mred\n\u202e' + 'x'.repeat(5000), prompt: '' }]);
    for (const prefix of ['@', '@r', '@re', '@rev', '@re', '@rev']) {
      const item = (await complete(prefix))?.items[0];
      expect(item?.value).toBe('@review');
      expect(item?.description).toMatch(/^Start · red x{1,256}$/);
    }
    expect(app.profiles).toHaveBeenCalledTimes(1);
    app.profiles.mockReturnValue([]);
    expect(await input('@review hi')).toBeUndefined();
    expect(app.mention).not.toHaveBeenCalled();
  });

  it('uses only dialogs and text widgets in RPC, never intercepting @ input', async () => {
    const { input, screen, app, refresh, dialogs: menu, widgets } = setup([job({ background: true })], 'rpc');
    await input('@explore help', { source: 'rpc' });
    await input('@explore help');
    refresh();
    expect(screen.onTerminalInput).not.toHaveBeenCalled();
    expect(screen.addAutocompleteProvider).not.toHaveBeenCalled();
    expect(app.mention).not.toHaveBeenCalled();
    expect(widgets.get('subagents')).toEqual(['@explore 0:00']);
    expect(screen.setWidget).toHaveBeenCalledOnce();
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
    await menu();
    refresh();
    expect(screen.onTerminalInput).not.toHaveBeenCalled();
    expect(screen.addAutocompleteProvider).not.toHaveBeenCalled();
    expect(screen.setWidget).not.toHaveBeenCalled();
    expect(screen.select).not.toHaveBeenCalled();
    expect(app.mention).not.toHaveBeenCalled();
  });
});

describe('fleet', () => {
  it('does no startup scans, mounts one roster above the prompt, and releases controls', async () => {
    const background = job({ id: 'two', handle: 'helper', background: true, lastTool: 'grep' });
    const { app, refresh, widgets, screen, key, tui, roster, dispose, unsubscribe } = setup([job(), background]);
    expect(app.list).not.toHaveBeenCalled();
    expect(app.profiles).not.toHaveBeenCalled();
    refresh();
    expect(screen.setWidget).toHaveBeenCalledExactlyOnceWith('bitter:activity', expect.any(Function), { placement: 'aboveEditor' });
    expect(roster().render(80).map(stripTerminalSequences)).toEqual([
      '● @explore', expect.stringMatching(/^● @helper .*0:00$/),
    ]);
    expect(screen.setStatus).toHaveBeenCalledWith('subagents', 'ctrl+b detach');
    expect(key('\x02')).toBeUndefined();
    app.detach.mockReturnValue(true);
    expect(key('\x02')).toEqual({ consume: true });
    tui.getFocusedComponent.mockReturnValueOnce({});
    expect(key('\x02')).toBeUndefined();
    screen.getEditorText.mockReturnValueOnce('editing');
    expect(key('\x1b[D')).toBeUndefined();
    expect(key('\x1b[B')).toEqual({ consume: true });
    expect(key('\x1b[D')).toEqual({ consume: true });
    await vi.waitFor(() => expect(screen.custom).toHaveBeenCalledOnce());
    expect(screen.frames[0][0]).toContain('Runs');
    expect(screen.select).not.toHaveBeenCalled();
    app.list.mockReturnValue([]);
    refresh();
    expect(widgets.get('bitter:activity')).toBeUndefined();
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', undefined);
    expect(key('\x02')).toBeUndefined();
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('feeds the mounted menu through refresh even with the activity panel disabled, then disconnects', async () => {
    const live = job({ background: true });
    const { app, screen, refresh, menu, tui } = setup([live]);
    Object.assign(app.settings, { widgetMode: 'off', fleetView: false });
    const frames: string[] = [];
    screen.custom.mockImplementationOnce(async factory => {
      const component = factory(tui, theme, getKeybindings(), vi.fn());
      frames.push(component.render(80).map(stripTerminalSequences).join('\n'));
      Object.assign(live, { status: 'completed', settled: true, completedAt: Date.now() });
      refresh();
      frames.push(component.render(80).map(stripTerminalSequences).join('\n'));
      component.dispose();
    });
    await menu();
    expect(frames[0]).toContain('› ● @explore');
    expect(frames[1]).toContain('› ✓ @explore');
    expect(screen.setWidget).not.toHaveBeenCalled();
    expect(tui.requestRender).toHaveBeenCalledOnce();
    app.list.mockReturnValue([]);
    refresh();
    expect(tui.requestRender).toHaveBeenCalledOnce();
    expect(app.profiles).not.toHaveBeenCalled();
  });

  it('keeps aligned rows and an exact overflow count across phone, laptop and desktop widths', () => {
    vi.spyOn(Date, 'now').mockReturnValue(241_000);
    const names = ['scout', 'oracle', 'worker', 'archive-proof', 'trace', 'verify', 'release'];
    const work = names.map((alias, i) => job({ alias, background: true, startedAt: 0, lastTool: i ? 'bash' : 'read',
      description: 'Very long task '.repeat(400), turns: i + 2, runTools: 24 + i, runTokens: 68000, contextPercent: 32 }));
    const { refresh, roster, tui, screen, key } = setup([...work, job({ status: 'completed' })]);
    refresh();
    const draw = (width: number) => roster().render(width).map(stripTerminalSequences);
    expect(screen.setStatus).not.toHaveBeenCalled();
    expect(key('\x1b[B')).toEqual({ consume: true });
    expect(draw(20)[0]).toMatch(/● @scout +4:01$/);
    expect(draw(40)[0]).toMatch(/^● @scout +2↻ +24⚙ +68k +32% +4:01$/);
    expect(draw(60)[0]).toMatch(/@scout +Very long.*2↻ +24⚙ +68k +32% +4:01$/);
    expect(draw(80)[0]).toMatch(/@scout +Very long.*2 turns +24 tools +68k tok +32% ctx +4:01$/);
    expect(draw(80).slice(0, 3).map(l => l.indexOf('turns'))).toEqual(Array(3).fill(draw(80)[0].indexOf('turns')));
    expect(draw(160).at(-1)).toBe('  +4 agents');
    for (let width = 0; width <= 180; width++) {
      const lines = roster().render(width);
      expect(lines).toHaveLength(4);
      for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
      expect(draw(width).join(' ')).not.toMatch(/bash|read|@trace/);
    }
    tui.terminal.rows = 13;
    expect(draw(80)).toHaveLength(2);
    expect(draw(80).at(-1)).toBe('  +6 agents');
    tui.terminal.rows = 42;
    expect(draw(80)).toHaveLength(7);
  });

  it('uses theme colors, handles wide and untrusted text, and keeps child aliases private', () => {
    const { refresh, roster } = setup([
      job({ alias: '探索🧭', description: '\x1b[31mred\x1b[0m\nline', contextPercent: 81, background: true }),
      job({ owner: job(), type: '子\n任务', alias: 'private', status: 'queued', background: true }),
      job({ alias: 'critical', contextPercent: 94, background: true }),
    ]);
    refresh();
    const [line, queued, critical] = roster().render(80);
    expect(line).toContain(theme.bold(theme.fg('accent', '@探索🧭  ')));
    expect(line).toContain(theme.fg('success', '● '));
    expect(line).toContain(theme.fg('warning', ' 81%'));
    expect(critical).toContain(theme.fg('error', ' 94%'));
    expect(line).not.toContain('\x1b[31m');
    expect(stripTerminalSequences(line)).toMatch(/@探索🧭 +red line/);
    expect(stripTerminalSequences(queued)).toMatch(/^○ ↳ 子 任务 .*queued$/);
    expect(queued).not.toMatch(/private|turns|tools|0:00/);
    for (let width = 0; width < 100; width++) {
      for (const l of roster().render(width)) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
    }
  });

  it('reuses unchanged frames and the widget across job, clock, theme and width changes', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(59_000);
    const work = job({ background: true, startedAt: 0 });
    const { screen, tui, refresh, dispose, roster } = setup([work]);
    refresh();
    const component = roster();
    const first = component.render(80);
    expect(stripTerminalSequences(first[0])).toContain('0:59');
    work.lastTool = 'grep';
    work.usage = { totalTokens: 9000 } as Job['usage'];
    refresh();
    expect(component.render(80)).toBe(first);
    expect(tui.requestRender).not.toHaveBeenCalled();
    const narrow = component.render(10);
    expect(narrow).not.toBe(first);
    expect(component.render(10)).toBe(narrow);
    component.invalidate();
    expect(component.render(10)).not.toBe(narrow);
    expect(stripTerminalSequences(component.render(80)[0])).toMatch(/^● @explore .*0:59$/);
    Object.assign(work, { turns: 8, runTools: 17, runTokens: 12000, contextPercent: 48.3 });
    clock.mockReturnValue(60_000);
    const minute = component.render(80);
    expect(stripTerminalSequences(minute[0])).toMatch(/8 turns +17 tools +12k tok +48% ctx +1:00$/);
    for (const tool of ['grep', 'read', undefined, 'job_watch', undefined]) {
      work.lastTool = tool;
      refresh();
      expect(component.render(80)).toBe(minute);
    }
    expect(tui.requestRender).not.toHaveBeenCalled();
    clock.mockReturnValue(61_000);
    refresh();
    expect(tui.requestRender).not.toHaveBeenCalled();
    expect(stripTerminalSequences(component.render(80)[0])).toMatch(/@explore .*1:01$/);
    expect(screen.setWidget).toHaveBeenCalledOnce();
    expect(screen.setStatus).not.toHaveBeenCalled();
    dispose();
    dispose();
    refresh();
    expect(screen.setWidget).toHaveBeenCalledTimes(2);
    expect(screen.setStatus).not.toHaveBeenCalled();
  });

  it('starts foreground details only on detachment in background mode', () => {
    vi.useFakeTimers({ now: 0 });
    const work = job();
    const { app, refresh, roster, screen, key } = setup([work]);
    const initial = vi.getTimerCount();
    refresh();
    expect(stripTerminalSequences(roster().render(80)[0])).toBe('● @explore');
    expect(vi.getTimerCount()).toBe(initial);
    app.detach.mockImplementation(() => work.background = true);
    expect(key('\x02')).toEqual({ consume: true });
    expect(stripTerminalSequences(roster().render(80)[0])).toMatch(/Find things .*0:00$/);
    expect(vi.getTimerCount()).toBe(initial + 1);
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', undefined);
  });

  it('shares one idle clock, skips fresh frames and releases it on hide, completion and shutdown', () => {
    vi.useFakeTimers({ now: 500 });
    const jobs = [job({ background: true }), job({ background: true, handle: 'other' })];
    const { app, refresh, roster, tui, dispose } = setup(jobs);
    const initial = vi.getTimerCount();
    setTimeout(() => roster().render(80), 1000); // Pi paints the first tick before the idle clock.
    refresh();
    refresh();
    roster().render(80);
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(initial + 1);
    expect(tui.requestRender).not.toHaveBeenCalled();
    expect(roster().render(80).map(stripTerminalSequences)).toEqual([
      expect.stringMatching(/@explore .*0:01$/), expect.stringMatching(/@other .*0:01$/),
    ]);
    vi.advanceTimersByTime(500);
    roster().render(80); // A frame at a wall-clock boundary must not hide the next tick.
    vi.advanceTimersByTime(500);
    expect(tui.requestRender).toHaveBeenCalledOnce();
    expect(roster().render(80).map(stripTerminalSequences)).toEqual([
      expect.stringMatching(/@explore .*0:02$/), expect.stringMatching(/@other .*0:02$/),
    ]);
    app.settings.widgetMode = 'off';
    refresh();
    expect(vi.getTimerCount()).toBe(initial);
    app.settings.widgetMode = 'background';
    refresh();
    app.list.mockReturnValueOnce([]);
    refresh();
    expect(vi.getTimerCount()).toBe(initial);
    refresh();
    expect(vi.getTimerCount()).toBe(initial + 1);
    dispose();
    expect(vi.getTimerCount()).toBe(initial);
  });

  it('bounds long metadata and keeps the alias-only view cached across clock ticks', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const work = job({ background: true, lastTool: 'very_long_tool_name', model: { id: 'm'.repeat(100) } as Job['model'] });
    const { app, refresh, roster, tui } = setup([work]);
    app.settings.showModel = true;
    refresh();
    const component = roster();
    expect(stripTerminalSequences(component.render(80)[0])).toMatch(/@explore +m+… .*0:00$/);
    app.settings.widgetMode = 'off';
    refresh();
    const names = component.render(80);
    clock.mockReturnValue(10_000);
    work.lastTool = 'grep';
    refresh();
    expect(component.render(80)).toBe(names);
    expect(tui.requestRender).toHaveBeenCalledOnce();
  });

  it('sends changes and clears once in RPC without ANSI or a TUI component', () => {
    const work = job({ background: true, lastTool: 'read' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(work.startedAt);
    const { screen, refresh, dispose } = setup([work], 'rpc');
    refresh();
    refresh();
    expect(screen.setWidget).toHaveBeenCalledOnce();
    work.lastTool = 'grep';
    refresh();
    expect(screen.setWidget).toHaveBeenCalledOnce();
    expect(screen.setWidget).toHaveBeenLastCalledWith('subagents', ['@explore 0:00']);
    clock.mockReturnValue(work.startedAt + 1000);
    refresh();
    expect(screen.setWidget).toHaveBeenLastCalledWith('subagents', ['@explore 0:01']);
    dispose();
    dispose();
    expect(screen.setWidget).toHaveBeenCalledTimes(3);
    expect(screen.setWidget).toHaveBeenLastCalledWith('subagents', undefined);
  });

  it('respects optional detail and both opt-outs without losing the status or /agents details', async () => {
    const live = job({
      model: { id: 'my-model' } as Job['model'], thinking: 'high', lastTool: 'grep',
      usage: { totalTokens: 50, cost: { total: 0.003 } } as Job['usage'],
    });
    const { app, refresh, widgets, screen, key, roster, menu } = setup([live]);
    Object.assign(app.settings, { widgetMode: 'all', showCost: true, showModel: true, fleetView: false });
    refresh();
    expect(screen.setWidget).toHaveBeenCalledWith('bitter:activity', expect.any(Function), { placement: 'aboveEditor' });
    expect(stripTerminalSequences(roster().render(100)[0])).toMatch(/@explore +<\$0.01 my-model Find things .*0:00$/);
    expect(stripTerminalSequences(roster().render(16)[0])).toMatch(/^● @explore +0:00$/);
    expect(key('\x1b[B')).toBeUndefined();
    await menu();
    expect(screen.frames[0].join('\n')).toMatch(/Find things[\s\S]*grep · my-model:high.*<\$0.01/);
    app.settings.widgetMode = 'background';
    refresh();
    expect(widgets.get('bitter:activity')).toBeUndefined();
    live.background = true;
    app.settings.showCost = false;
    refresh();
    expect(stripTerminalSequences(roster().render(80)[0])).toMatch(/@explore +my-model .*0:00$/);
    app.settings.widgetMode = 'off';
    refresh();
    expect(widgets.get('bitter:activity')).toBeUndefined();
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', expect.stringContaining('1 active'));
    app.settings.fleetView = true;
    refresh();
    expect(stripTerminalSequences(roster().render(80)[0]).trim()).toBe('● @explore');
  });

  it('never offers control of children or routes their private handles and IDs', async () => {
    const child = job({ id: 'child-id', handle: 'inner', alias: 'nested', owner: job(), detached: vi.fn() });
    const { app, dialogs: menu, input, complete, screen } = setup([child]);
    app.profiles.mockReturnValue([{ name: 'child-id', description: 'collides', prompt: '' }]);
    await menu('1.', 'Stop');
    expect(screen.select.mock.calls.at(-1)?.[1]).toEqual(['Conversation', 'Details & usage']);
    for (const target of ['nested', 'inner', 'child-id']) await input(`@${target} hi`);
    expect((await complete('@'))?.items ?? []).toEqual([]);
    for (const fn of [app.mention, app.stop, app.steer, app.detach, child.detached]) expect(fn).not.toHaveBeenCalled();
  });

  it('does not send a stale menu action to a replacement with the same ID', async () => {
    const live = job();
    const { app, screen, dialogs: menu } = setup([live]);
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
    const { app, dialogs: menu, screen, ctx } = setup([live], 'rpc');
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
    expect(app.mention).toHaveBeenCalledWith(ctx, live.id, 'next');
  });

  it('shows the saved branch, tool activity and usage without provider internals or consuming the answer', async () => {
    const saved = job({ status: 'completed', settled: true, usage: { totalTokens: 321 } as Job['usage'] });
    const { dialogs: menu, screen, ctx } = setup([saved]);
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
    const { app, ctx, dialogs: menu, screen } = setup();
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
    const { app, ctx, dialogs: menu } = setup();
    const dir = join(ctx.cwd, 'global');
    await menu('general-purpose', 'Disable', dir);
    const profile = () => app.profiles().find(p => p.name === 'general-purpose');
    expect(profile()).toMatchObject({ enabled: false, promptMode: 'append' });
    await menu('general-purpose', 'Delete');
    expect(profile()).toMatchObject({ promptMode: 'append' });
    expect(profile()?.path).toBeUndefined();
    expect(existsSync(join(ctx.cwd, '.pi'))).toBe(false);
  });

  it('applies scoped settings and routes explicitly selected profiles without another turn', async () => {
    const { app, ctx, dialogs: menu, screen, input } = setup();
    const dir = join(ctx.cwd, '.pi');
    screen.editor.mockResolvedValueOnce('{"agentMentions":"off","widgetMode":"all"}');
    await menu('Settings', dir);
    expect(app.settings.widgetMode).toBe('all');
    await input('@general-purpose ignored');
    expect(app.mention).not.toHaveBeenCalled();
    screen.editor.mockResolvedValueOnce('prepare a plan');
    await menu('general-purpose', 'Message');
    expect(app.mention).toHaveBeenCalledWith({ ...ctx, mode: 'rpc' }, 'general-purpose', 'prepare a plan');
  });

  it('rejects unsafe names, invalid settings and overwriting a concurrent change', async () => {
    const { ctx, dialogs: menu, screen } = setup();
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
    expect(settings(ctx.cwd, ctx.isProjectTrusted()).maxConcurrent).toBe(5);
    expect(screen.notify).toHaveBeenLastCalledWith(expect.stringContaining('Changed'), 'error');
  });
});
