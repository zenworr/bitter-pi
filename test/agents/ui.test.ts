import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventBus, type ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import {
  type Component, getKeybindings, stripTerminalSequences, visibleWidth,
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
  const cwd = mkdtempSync(join(tmpdir(), '.ui-test-'));
  roots.push(cwd);
  vi.stubEnv('PI_CODING_AGENT_DIR', join(cwd, 'global'));
  const hooks: Record<string, (event: unknown, ctx: Context) => unknown> = {};
  const commands: Record<string, { handler(args: string, ctx: Context): Promise<void> }> = {};
  const pi = {
    events: createEventBus(),
    on: (name: string, hook: typeof hooks[string]) => { hooks[name] = hook; },
    registerCommand: (name: string, command: typeof commands[string]) => { commands[name] = command; },
  } as unknown as ExtensionAPI;
  const choices: string[] = [];
  const widgets = new Map<string, Component | string[] | undefined>();
  const tui = { terminal: { rows: 24 }, requestRender: vi.fn(), getFocusedComponent: vi.fn<() => object>(() => ({ getText: () => '' })) };
  const unsubscribe = vi.fn();
  let key: (data: string) => { consume?: boolean } | undefined;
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
    addAutocompleteProvider: vi.fn(),
  };
  const hasUI = mode === 'tui' || mode === 'rpc';
  const ctx = { cwd, mode, hasUI, ui: screen, isProjectTrusted: () => true } as unknown as Context;
  const config = settings(cwd, ctx.isProjectTrusted());
  const app = {
    settings: config, profiles: vi.fn<() => Profile[]>(() => [...profiles(cwd, true).values()]),
    list: vi.fn(() => jobs), withSaved: (live: Job[]) => live, launch: vi.fn(), stop: vi.fn(() => true),
    steer: vi.fn(() => true), monitor: vi.fn(),
  };
  const view = ui(pi, app);
  views.push(view);
  const start = () => hooks.session_start({}, ctx);
  start();
  return { ...view, app, ctx, screen, widgets, hooks, tui, unsubscribe, start,
    roster: () => widgets.get('bitter:activity') as Component,
    key: (data: string) => key(data),
    menu: () => commands.agents.handler('', ctx),
    dialogs: (...steps: string[]) => {
      choices.push(...steps);
      return commands.agents.handler('', { ...ctx, mode: 'rpc' });
    },
  };
}

describe('Pi input and UI modes', () => {
  it('leaves prompts and file completion to Pi, even after repeated session starts', () => {
    const { app, screen, hooks, start } = setup([job()]);
    start();
    expect(hooks.input).toBeUndefined();
    expect(screen.addAutocompleteProvider).not.toHaveBeenCalled();
    expect(screen.onTerminalInput).toHaveBeenCalledOnce();
    expect(app.profiles).not.toHaveBeenCalled();
    expect(app.launch).not.toHaveBeenCalled();
  });

  it('uses only dialogs and text widgets in RPC, never intercepting @ input', async () => {
    const { hooks, screen, app, refresh, dialogs: menu, widgets } = setup([job()], 'rpc');
    refresh();
    expect(hooks.input).toBeUndefined();
    expect(screen.onTerminalInput).not.toHaveBeenCalled();
    expect(screen.addAutocompleteProvider).not.toHaveBeenCalled();
    expect(app.launch).not.toHaveBeenCalled();
    expect(widgets.get('subagents')).toEqual(['explore']);
    expect(screen.setWidget).toHaveBeenCalledOnce();
    expect(screen.setWidget.mock.calls.every(([, value]) => Array.isArray(value))).toBe(true);
    expect(screen.setStatus).toHaveBeenCalledWith('subagents', '1 agent active · /agents');
    await menu('1.', 'Details');
    expect(screen.editor.mock.calls[0][1]).toContain('job-1');
    screen.editor.mockResolvedValueOnce('new goal');
    await menu('1.', 'Message');
    expect(app.steer).toHaveBeenCalledWith('job-1', 'new goal');
  });

  it('repaints unchanged work when a host rebinds after a failed RPC widget', () => {
    const { screen, refresh, start, widgets } = setup([job()], 'rpc');
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
    screen.setWidget.mockImplementationOnce(() => { throw Error('offline'); });
    refresh();
    expect(diagnostics).toHaveBeenCalledWith('Agent display failed:', expect.any(Error));
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', undefined);
    start();
    refresh();
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', '1 agent active · /agents');
    expect(widgets.get('subagents')).toEqual(['explore']);
  });

  it('includes the failure in the RPC run list without terminal escapes', async () => {
    const { screen, dialogs } = setup([job({ status: 'error', error: 'Provider\noverloaded: \x1b[31m529\x1b[0m' })], 'rpc');
    await dialogs();
    expect(screen.select.mock.calls[0][1][0]).toContain('error Provider overloaded: 529');
  });

  it.each(['print', 'json'] as const)('leaves %s input and UI alone', async mode => {
    const { hooks, screen, app, refresh, menu } = setup([job()], mode);
    expect(hooks.input).toBeUndefined();
    await menu();
    refresh();
    expect(screen.onTerminalInput).not.toHaveBeenCalled();
    expect(screen.addAutocompleteProvider).not.toHaveBeenCalled();
    expect(screen.setWidget).not.toHaveBeenCalled();
    expect(screen.select).not.toHaveBeenCalled();
    expect(app.launch).not.toHaveBeenCalled();
  });
});

describe('fleet', () => {
  it('does no startup scans, mounts one roster above the prompt, and releases controls', async () => {
    const background = job({ id: 'two', handle: 'helper', lastTool: 'grep' });
    const { app, refresh, widgets, screen, key, tui, roster, dispose, unsubscribe } = setup([job(), background]);
    expect(app.list).not.toHaveBeenCalled();
    expect(app.profiles).not.toHaveBeenCalled();
    refresh();
    expect(screen.setWidget).toHaveBeenCalledExactlyOnceWith('bitter:activity', expect.any(Function), { placement: 'aboveEditor' });
    expect(roster().render(80).map(stripTerminalSequences)).toEqual([
      expect.stringMatching(/^● explore .*0s$/), expect.stringMatching(/^● helper .*0s$/),
    ]);
    expect(screen.setStatus).not.toHaveBeenCalled();
    expect(key('\x02')).toBeUndefined();
    tui.getFocusedComponent.mockReturnValueOnce({});
    expect(key('\x1b[B')).toBeUndefined();
    screen.getEditorText.mockReturnValueOnce('editing');
    expect(key('\x1b[B')).toBeUndefined();
    expect(key('\x1b[D')).toBeUndefined();
    expect(key('\x1b[B')).toEqual({ consume: true });
    expect(key('\x1b[B')).toBeUndefined(); // Don't steal input while the menu opens.
    await vi.waitFor(() => expect(screen.custom).toHaveBeenCalledOnce());
    expect(screen.frames[0][0]).toContain('Runs');
    expect(key('\x1b[D')).toBeUndefined();
    expect(key('\x1b[B')).toEqual({ consume: true });
    await vi.waitFor(() => expect(screen.custom).toHaveBeenCalledTimes(2));
    expect(screen.select).not.toHaveBeenCalled();
    app.list.mockReturnValue([]);
    refresh();
    expect(widgets.get('bitter:activity')).toBeUndefined();
    expect(screen.setStatus).not.toHaveBeenCalled();
    expect(key('\x02')).toBeUndefined();
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('feeds the mounted menu through refresh even with the activity panel disabled, then disconnects', async () => {
    const live = job();
    const { app, screen, refresh, menu, tui } = setup([live]);
    app.settings.widgetMode = 'off';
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
    expect(frames[0]).toContain('› ● explore');
    expect(frames[1]).toContain('› ✓ explore');
    expect(screen.setWidget).not.toHaveBeenCalled();
    expect(tui.requestRender).toHaveBeenCalledOnce();
    app.list.mockReturnValue([]);
    refresh();
    expect(tui.requestRender).toHaveBeenCalledOnce();
    expect(app.profiles).not.toHaveBeenCalled();
  });

  it('merges a synchronous TUI completion burst before painting and cancels pending work on disposal', async () => {
    const jobs = Array.from({ length: 1000 }, (_, i) => job({ id: String(i) }));
    const { app, screen, menu, tui, schedule, dispose } = setup(jobs);
    app.settings.widgetMode = 'off';
    schedule();
    screen.custom.mockImplementationOnce(async factory => {
      const component = factory(tui, theme, getKeybindings(), vi.fn());
      const render = () => component.render(80).map(stripTerminalSequences).join('\n');
      expect(render()).toContain('Running  1000');
      app.list.mockClear();
      for (const j of jobs) { j.status = 'completed'; j.settled = true; schedule(); }
      await Promise.resolve();
      expect(render()).toContain('Finished  1000');
      expect(app.list).toHaveBeenCalledTimes(2); // roster + open menu
      component.dispose();
    });
    await menu();
    expect(screen.notify).not.toHaveBeenCalled();
    expect(tui.requestRender).toHaveBeenCalledOnce();
    jobs[0].status = 'running';
    schedule();
    schedule();
    dispose();
    app.list.mockClear();
    await Promise.resolve();
    expect(app.list).not.toHaveBeenCalled();
  });

  it('does not open a Down-key menu if the SDK disposes the screen during import', async () => {
    const { refresh, key, dispose, screen } = setup([job()]);
    screen.custom.mockRejectedValueOnce(Error('stale UI'));
    refresh();
    expect(key('\x1b[B')).toEqual({ consume: true });
    dispose(true);
    await vi.dynamicImportSettled();
    expect(screen.custom).not.toHaveBeenCalled();
    expect(screen.notify).not.toHaveBeenCalled();
  });

  it('does not report a menu failure to a disposed screen', async () => {
    const { menu, dispose, screen } = setup([job()]);
    screen.custom.mockImplementationOnce(async () => {
      dispose(true);
      throw Error('stale UI');
    });
    await menu();
    expect(screen.custom).toHaveBeenCalledOnce();
    expect(screen.notify).not.toHaveBeenCalled();
  });

  it('cancels a pending paint without touching an already invalidated SDK screen', async () => {
    const jobs = [job()];
    vi.useFakeTimers();
    const { schedule, dispose, screen, app, unsubscribe } = setup(jobs);
    schedule();
    expect(vi.getTimerCount()).toBe(1);
    jobs.length = 0;
    schedule();
    screen.setWidget.mockClear();
    app.list.mockClear();
    dispose(true);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(app.list).not.toHaveBeenCalled();
    expect(screen.setWidget).not.toHaveBeenCalled();
  });

  it('keeps aligned rows and an exact overflow count across phone, laptop and desktop widths', () => {
    vi.spyOn(Date, 'now').mockReturnValue(241_000);
    const names = ['scout', 'oracle', 'worker', 'archive-proof', 'trace', 'verify', 'release'];
    const work = names.map((handle, i) => job({ handle, startedAt: 0, lastTool: i ? 'bash' : 'read',
      description: 'Very long task '.repeat(400), turns: i + 2, runTools: 24 + i, runTokens: 68000, contextPercent: 32 }));
    const { refresh, roster, tui, screen, key } = setup([...work, job({ status: 'completed' })]);
    refresh();
    const draw = (width: number) => roster().render(width).map(stripTerminalSequences);
    expect(screen.setStatus).not.toHaveBeenCalled();
    expect(key('\x1b[B')).toEqual({ consume: true });
    expect(draw(20)[0]).toMatch(/● scout +4m 1s$/);
    expect(draw(40)[0]).toMatch(/^● scout +Explore +68k +32% +4m 1s$/);
    expect(draw(60)[0]).toMatch(/scout +Explore +Very long.*2↻ +24⚙ +68k +32% +4m 1s$/);
    expect(draw(80)[0]).toMatch(/scout +Explore +Very long task Very long.*2↻ +24⚙ +68k +32% ctx +4m 1s$/);
    expect(draw(130)[0]).toMatch(/scout +Explore +Very long.*2 turns +24 tools +68k tok +▰+·+ +32% ctx +4m 1s$/);
    expect(draw(80).slice(0, 3).map(l => l.indexOf('↻'))).toEqual(Array(3).fill(draw(80)[0].indexOf('↻')));
    expect(draw(160).at(-1)).toBe('  +4 running');
    for (let width = 0; width <= 180; width++) {
      const lines = roster().render(width);
      expect(lines).toHaveLength(4);
      for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
      expect(draw(width).join(' ')).not.toMatch(/bash|read|trace/);
    }
    tui.terminal.rows = 13;
    expect(draw(80)).toHaveLength(2);
    expect(draw(80).at(-1)).toBe('  +6 running');
    tui.terminal.rows = 42;
    expect(draw(80)).toHaveLength(7);
  });

  it('reserves the name and role before counters and keeps similar assignments distinguishable', () => {
    const names = ['integration-linux', 'integration-macos'];
    const tasks = names.map((handle, i) => job({ handle, type: 'general-purpose', description: i ? 'API changes' : 'UI changes' }));
    const { refresh, roster } = setup(tasks);
    refresh();
    const draw = (width: number) => roster().render(width).map(stripTerminalSequences);
    for (const width of [52, 60, 66, 92]) {
      draw(width).forEach((row, i) => {
        expect(row).toContain(names[i]);
        expect(row).toContain('general-purpose');
      });
    }
    for (const task of tasks) task.handle = 'Review';
    refresh();
    for (const width of [52, 60, 66]) {
      expect(draw(width)[0]).toMatch(/Review +general-purpose +UI/);
      expect(draw(width)[1]).toMatch(/Review +general-purpose +API/);
    }
    tasks[0].handle = 'General-purpose';
    tasks[1].type = 'advisor';
    refresh();
    expect(draw(40)[0].match(/general-purpose/gi)).toHaveLength(1);
    expect(draw(40)[1]).toMatch(/Review +advisor/);
  });

  it('shows elapsed time and counts only hidden running and queued agents as slots change', () => {
    vi.spyOn(Date, 'now').mockReturnValue(734_000);
    const jobs = Array.from({ length: 300 }, (_, i) => job({ startedAt: 0, handle: 'auth-review',
      description: 'Review authentication changes and session cookies', turns: 14, runTools: 37,
      runTokens: 612000, contextPercent: 78, status: i < 10 ? 'running' : 'queued' }));
    const { refresh, roster, tui } = setup(jobs);
    tui.terminal.rows = 42;
    refresh();
    const draw = (width: number) => roster().render(width).map(stripTerminalSequences);
    for (const width of [80, 100]) {
      expect(draw(width)[0]).toMatch(/Review authentica.*14↻ +37⚙ +612k +78% ctx +12m 14s$/);
      expect(draw(width).at(-1)).toBe('  +3 running · 290 queued');
    }
    expect(draw(16)[0]).toMatch(/12m 14s$/);
    expect(draw(130)[0]).toMatch(/14 turns +37 tools .*12m 14s$/);
    jobs[10].status = 'running'; // hidden, with no change to the overall count
    refresh();
    expect(draw(80).at(-1)).toBe('  +4 running · 289 queued');
    jobs[1].status = 'queued';
    refresh();
    expect(draw(80)[1]).toMatch(/queued$/);
    expect(draw(80).at(-1)).toBe('  +4 running · 289 queued');
    for (const j of jobs) j.status = 'queued';
    refresh();
    expect(draw(80).at(-1)).toBe('  +293 queued');
    expect(draw(10).at(-1)).toBe('+293 more');
  });

  it('uses theme colors, handles wide and untrusted text, including child labels', () => {
    const { refresh, roster } = setup([
      job({ handle: '探索🧭', description: '\x1b[31mred\x1b[0m\nline', contextPercent: 81 }),
      job({ owner: job(), type: 'role', handle: '子\n任务', status: 'queued' }),
      job({ handle: 'critical', contextPercent: 94 }),
      job({ owner: job(), type: 'role', handle: 'nested' }),
    ]);
    refresh();
    const [line, queued, critical, compact] = roster().render(80);
    expect(line).toContain(theme.bold(theme.fg('accent', '探索🧭   ')));
    expect(line).toContain(theme.fg('success', '● '));
    expect(line).toContain(theme.fg('warning', ' 81%'));
    expect(critical).toContain(theme.fg('error', ' 94%'));
    expect(line).not.toContain('\x1b[31m');
    expect(stripTerminalSequences(line)).toMatch(/探索🧭 +Explore +red line/);
    expect(stripTerminalSequences(queued)).toMatch(/^○ ↳ 子 任务 .*queued$/);
    expect(queued).not.toMatch(/private|turns|tools|0s/);
    expect(stripTerminalSequences(compact)).toMatch(/^● ↳ nested .*0s$/);
    for (let width = 0; width < 100; width++) {
      for (const l of roster().render(width)) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
    }
  });

  it('reuses unchanged frames and the widget across job, clock, theme and width changes', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(59_000);
    const work = job({ startedAt: 0 });
    const { screen, tui, refresh, dispose, roster } = setup([work]);
    refresh();
    const component = roster();
    const first = component.render(80);
    expect(stripTerminalSequences(first[0])).toContain('59s');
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
    expect(stripTerminalSequences(component.render(80)[0])).toMatch(/^● explore .*59s$/);
    Object.assign(work, { turns: 8, runTools: 17, runTokens: 12000, contextPercent: 48.3 });
    clock.mockReturnValue(60_000);
    const minute = component.render(80);
    expect(stripTerminalSequences(minute[0])).toMatch(/8↻ +17⚙ +12k +48% ctx +1m 0s$/);
    for (const tool of ['grep', 'read', undefined, 'wait', undefined]) {
      work.lastTool = tool;
      refresh();
      expect(component.render(80)).toBe(minute);
    }
    expect(tui.requestRender).not.toHaveBeenCalled();
    clock.mockReturnValue(61_000);
    refresh();
    expect(tui.requestRender).not.toHaveBeenCalled();
    expect(stripTerminalSequences(component.render(80)[0])).toMatch(/explore .*1m 1s$/);
    expect(screen.setWidget).toHaveBeenCalledOnce();
    expect(screen.setStatus).not.toHaveBeenCalled();
    dispose();
    dispose();
    refresh();
    expect(screen.setWidget).toHaveBeenCalledTimes(2);
    expect(screen.setStatus).not.toHaveBeenCalled();
  });

  it('shares one idle clock, skips fresh frames and releases it on hide, completion and shutdown', () => {
    vi.useFakeTimers({ now: 500 });
    const jobs = [job(), job({ handle: 'other' })];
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
      expect.stringMatching(/explore .*1s$/), expect.stringMatching(/other .*1s$/),
    ]);
    vi.advanceTimersByTime(500);
    roster().render(80); // A frame at a wall-clock boundary must not hide the next tick.
    vi.advanceTimersByTime(500);
    expect(tui.requestRender).toHaveBeenCalledOnce();
    expect(roster().render(80).map(stripTerminalSequences)).toEqual([
      expect.stringMatching(/explore .*2s$/), expect.stringMatching(/other .*2s$/),
    ]);
    app.settings.widgetMode = 'off';
    refresh();
    expect(vi.getTimerCount()).toBe(initial);
    app.settings.widgetMode = 'all';
    refresh();
    app.list.mockReturnValueOnce([]);
    refresh();
    expect(vi.getTimerCount()).toBe(initial);
    refresh();
    expect(vi.getTimerCount()).toBe(initial + 1);
    dispose();
    expect(vi.getTimerCount()).toBe(initial);
  });

  it('bounds long metadata and refreshes the clock on demand', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const work = job({ lastTool: 'very_long_tool_name', model: { id: 'm'.repeat(100) } as Job['model'] });
    const { app, refresh, roster, tui } = setup([work]);
    app.settings.showModel = true;
    refresh();
    const component = roster();
    expect(stripTerminalSequences(component.render(80)[0])).toMatch(/explore +m+… .*0s$/);
    const rows = component.render(80);
    expect(component.render(80)).toBe(rows);
    clock.mockReturnValue(10_000);
    expect(stripTerminalSequences(component.render(80)[0])).toMatch(/10s$/);
  });

  it('keeps rows compact in RPC and removes them entirely in off mode', () => {
    const { app, refresh, widgets } = setup([job(), job({ handle: 'helper', status: 'queued' })], 'rpc');
    refresh();
    expect(widgets.get('subagents')).toEqual(['explore', 'helper · Explore · queued']);
    app.settings.widgetMode = 'all';
    refresh();
    expect(widgets.get('subagents')).toEqual(['explore', 'helper · Explore · queued']);
    app.settings.widgetMode = 'off';
    refresh();
    expect(widgets.get('subagents')).toBeUndefined();
  });

  it('sends changes and clears once in RPC without ANSI or a TUI component', () => {
    const work = job({ lastTool: 'read' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(work.startedAt);
    const { screen, refresh, dispose } = setup([work], 'rpc');
    refresh();
    refresh();
    expect(screen.setWidget).toHaveBeenCalledOnce();
    work.lastTool = 'grep';
    refresh();
    expect(screen.setWidget).toHaveBeenCalledOnce();
    expect(screen.setWidget).toHaveBeenLastCalledWith('subagents', ['explore']);
    clock.mockReturnValue(work.startedAt + 1000);
    refresh();
    expect(screen.setWidget).toHaveBeenCalledOnce();
    work.handle = 'renamed';
    refresh();
    expect(screen.setWidget).toHaveBeenLastCalledWith('subagents', ['renamed · Explore']);
    dispose();
    dispose();
    expect(screen.setWidget).toHaveBeenCalledTimes(3);
    expect(screen.setWidget).toHaveBeenLastCalledWith('subagents', undefined);
  });

  it('respects optional detail and panel visibility without losing the status or /agents details', async () => {
    const live = job({
      model: { id: 'my-model' } as Job['model'], thinking: 'high', lastTool: 'grep',
      usage: { totalTokens: 50, cost: { total: 0.003 } } as Job['usage'],
    });
    const { app, refresh, widgets, screen, key, roster, menu } = setup([live]);
    Object.assign(app.settings, { widgetMode: 'all', showCost: true, showModel: true });
    refresh();
    expect(screen.setWidget).toHaveBeenCalledWith('bitter:activity', expect.any(Function), { placement: 'aboveEditor' });
    expect(stripTerminalSequences(roster().render(100)[0])).toMatch(/explore +<\$0.01 my-model Find things .*0s$/);
    expect(stripTerminalSequences(roster().render(16)[0])).toMatch(/^● explore +0s$/);
    await menu();
    expect(screen.frames[0].join('\n')).toMatch(/Find things[\s\S]*grep · my-model:high.*<\$0.01/);
    app.settings.widgetMode = 'all';
    refresh();
    expect(stripTerminalSequences(roster().render(80)[0])).toMatch(/my-model/);
    app.settings.showCost = false;
    refresh();
    expect(stripTerminalSequences(roster().render(80)[0])).toMatch(/explore +my-model .*0s$/);
    app.settings.widgetMode = 'off';
    refresh();
    expect(widgets.get('bitter:activity')).toBeUndefined();
    expect(screen.setStatus).toHaveBeenLastCalledWith('subagents', expect.stringContaining('1 agent active'));
    expect(key('\x1b[B')).toBeUndefined();
  });

  it('offers only Stop on nested runs and targets the selected invocation', async () => {
    const child = job({ id: 'child-id', handle: 'inner', owner: job() });
    const { app, dialogs: menu, hooks, screen } = setup([child]);
    app.profiles.mockReturnValue([{ name: 'child-id', description: 'collides', prompt: '' }]);
    await menu('1.', 'Stop');
    expect(screen.select.mock.calls.at(-1)?.[1]).toEqual(['Conversation', 'Details & usage', 'Stop']);
    expect(hooks.input).toBeUndefined();
    expect(app.stop).toHaveBeenCalledWith(child);
    for (const fn of [app.launch, app.steer]) expect(fn).not.toHaveBeenCalled();
  });

  it('offers isolated Message only during streaming and rechecks after both dialogs', async () => {
    const live = job({ status: 'queued', isolated: true });
    const { app, screen, dialogs } = setup([live], 'rpc');
    const session = { isStreaming: false };
    for (const status of ['queued', 'running'] as const) {
      live.status = status;
      if (status === 'running') live.session = session as Job['session'];
      await dialogs('1.', 'Message');
      expect(screen.select.mock.calls.at(-1)?.[1]).toEqual(['Conversation', 'Details & usage', 'Stop']);
    }
    session.isStreaming = true;
    screen.select.mockImplementationOnce(async (_, rows) => rows[0]).mockImplementationOnce(async () => {
      session.isStreaming = false;
      return 'Message';
    });
    await dialogs();
    expect(screen.select.mock.calls.at(-1)?.[1]).toContain('Message');
    expect(screen.editor).not.toHaveBeenCalled();
    session.isStreaming = true;
    screen.editor.mockImplementationOnce(async () => { session.isStreaming = false; return 'late'; });
    await dialogs('1.', 'Message');
    expect(screen.editor).toHaveBeenCalledOnce();
    expect(screen.notify).toHaveBeenCalledWith('This agent changed or is no longer available. Nothing was sent. Check its status in /agents.');
    expect(app.steer).not.toHaveBeenCalled();
  });

  it('does not send a stale menu action to a replacement with the same ID', async () => {
    const live = job();
    const { app, screen, dialogs: menu } = setup([live]);
    screen.editor.mockImplementationOnce(async () => {
      app.list.mockReturnValue([job({ owner: job({ id: 'other' }) })]);
      return 'new goal';
    });
    await menu('1.', 'Message');
    expect(app.steer).not.toHaveBeenCalled();
    expect(app.launch).not.toHaveBeenCalled();
  });

  it('controls an active job by ID, supports cancel, and resumes an existing conversation directly', async () => {
    const live = job({ status: 'queued' });
    const { app, dialogs: menu, screen, ctx } = setup([live], 'rpc');
    screen.editor.mockResolvedValueOnce('  adjust this ');
    await menu('1.', 'Message');
    expect(app.steer).toHaveBeenCalledWith(live.id, 'adjust this');
    screen.confirm.mockResolvedValueOnce(false);
    await menu('1.', 'Stop');
    expect(app.stop).not.toHaveBeenCalled();
    await menu('1.', 'Stop');
    expect(app.stop).toHaveBeenCalledWith(live);
    live.status = 'completed';
    live.settled = true;
    live.sessionFile = join(ctx.cwd, 'not-read.jsonl');
    screen.editor.mockResolvedValueOnce('next');
    await menu('1.', 'Resume');
    expect(app.launch).toHaveBeenCalledWith(ctx, live, 'next');
  });

  it('shows the saved branch, tool activity and usage without provider internals', async () => {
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
  });
});

describe('read-only configuration dialogs', () => {
  it('shows effective settings and trusted paths without editing either file', async () => {
    const { app, ctx, dialogs: menu, screen } = setup();
    const project = join(ctx.cwd, '.pi', 'subagents.json');
    const global = join(ctx.cwd, 'global', 'subagents.json');
    await menu('Settings');
    expect(screen.select.mock.calls[1][1]).toEqual(expect.arrayContaining(['maxConcurrent: 10', global, project]));
    expect(screen.editor).not.toHaveBeenCalled();
    expect(screen.input).not.toHaveBeenCalled();
    expect(existsSync(project)).toBe(false);
    expect(existsSync(global)).toBe(false);
    expect(app.launch).not.toHaveBeenCalled();
  });

  it('offers only Start agent for a profile and launches the selection, not a run with the same handle', async () => {
    const { app, ctx, dialogs: menu, screen } = setup([job({ handle: 'custom' })]);
    const dir = join(ctx.cwd, '.pi', 'agents');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'custom.md');
    const content = '---\nname: custom\ndescription: Check things\n---\nInstructions';
    writeFileSync(path, content);
    expect(app.profiles().map(p => p.name)).toEqual(['custom']);
    screen.editor.mockResolvedValueOnce('  prepare a plan  ');
    await menu('custom', 'Start agent');
    expect(screen.select.mock.calls[1]).toEqual([path, ['Start agent']]);
    expect(app.launch).toHaveBeenCalledWith({ ...ctx, mode: 'rpc' }, expect.objectContaining({ name: 'custom', path }), 'prepare a plan');
    expect(app.steer).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('starts a subagent from the built-in profile without creating a local copy', async () => {
    const { app, ctx, dialogs: menu, screen } = setup();
    screen.editor.mockResolvedValueOnce('go');
    await menu('general-purpose', 'Start agent');
    expect(app.launch).toHaveBeenCalledWith({ ...ctx, mode: 'rpc' }, expect.objectContaining({ name: 'general-purpose' }), 'go');
    expect(existsSync(join(ctx.cwd, '.pi'))).toBe(false);
    expect(existsSync(join(ctx.cwd, 'global'))).toBe(false);
  });
});

it('releases the shared clock even if mounting, clearing and removing a key listener all throw', () => {
  vi.useFakeTimers();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { screen, refresh, dispose, unsubscribe, app } = setup([job()]);
  screen.setWidget.mockImplementation(() => { throw Error('display offline'); });
  unsubscribe.mockImplementation(() => { throw Error('input offline'); });
  refresh();
  expect(vi.getTimerCount()).toBe(0);
  expect(errors.mock.calls.flat().map(String).join('\n')).toMatch(/display offline.*\n.*\n.*input offline/);
  app.list.mockClear();
  refresh();
  dispose();
  expect(app.list).not.toHaveBeenCalled();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
