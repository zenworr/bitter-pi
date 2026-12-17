import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Theme } from '@earendil-works/pi-coding-agent';
import { getKeybindings, stripTerminalSequences, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { menu } from '../../src/agents/menu.ts';
import { settings } from '../../src/agents/profiles.ts';
import type { Context, Job, Profile } from '../../src/agents/types.ts';

const theme = new Theme(
  { accent: 12, text: 15, muted: 7, dim: 8, thinkingXhigh: 13, success: 10, warning: 11, error: 9 } as ConstructorParameters<typeof Theme>[0],
  { selectedBg: 0 } as ConstructorParameters<typeof Theme>[1], '256color',
);
const down = '\x1b[B', right = '\x1b[C', left = '\x1b[D', enter = '\r', esc = '\x1b', tab = '\t';
const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});
function job(id: string, fields: Partial<Job> = {}) {
  return { id, type: 'worker', handle: id, startedAt: 0, turns: 2, description: 'Find things', status: 'running',
    toolUses: 3, runTools: 2, runTokens: 1200, consumed: false, ...fields } as Job;
}
function setup(jobs: Job[], profiles: Profile[] = [], ticking = true) {
  const cwd = mkdtempSync(join(process.cwd(), '.menu-test-'));
  roots.push(cwd);
  vi.stubEnv('PI_CODING_AGENT_DIR', cwd);
  const tui = { terminal: { rows: 24 }, requestRender: vi.fn() };
  const views: (Component & { dispose?(): void })[] = [];
  const ui = {
    custom: vi.fn(factory => new Promise(resolve => {
      views.push(factory(tui, theme, getKeybindings(), (value: unknown) => {
        views.pop()?.dispose?.();
        resolve(value);
      }));
    })),
    editor: vi.fn<Context['ui']['editor']>(), select: vi.fn<Context['ui']['select']>(),
    input: vi.fn<Context['ui']['input']>(), confirm: vi.fn(async () => true), notify: vi.fn(),
  };
  const ctx = { cwd, mode: 'tui', hasUI: true, isProjectTrusted: () => false, ui } as unknown as Context;
  const app = { ticking: () => ticking, settings: settings(cwd, false), profiles: vi.fn(() => profiles), list: vi.fn(() => jobs),
    steer: vi.fn(() => true), mention: vi.fn(async () => {}), detach: vi.fn(() => false), stop: vi.fn(() => true) };
  let update: ((jobs: Job[]) => void) | undefined;
  const done = menu(ctx, app, f => { update = f; });
  const view = () => views.at(-1)!;
  const render = (width = 80) => view().render(width);
  const text = (width = 80) => render(width).map(stripTerminalSequences).join('\n');
  function key(...keys: string[]) {
    for (const data of keys) { view().handleInput!(data); if (views.length) render(); }
  }
  return { ctx, ui, app, key, view, text, render, done, tui, refresh: (next = jobs) => {
    app.list.mockReturnValue(next);
    update?.(next);
  } };
}

describe('/agents', () => {
  it('orders by state then newest, keeps selection by object, and uses the existing repaint clock only', async () => {
    vi.useFakeTimers({ now: 59000 });
    const first = job('old'), second = job('new', { startedAt: 5000 });
    const jobs = [job('done', { status: 'completed', completedAt: 4000 }), first,
      job('waiting', { status: 'queued' }), second, job('bad', { status: 'error', completedAt: 5000 })];
    const { app, tui, key, text, render, refresh, done, view } = setup(jobs);
    const frame = render();
    expect(text()).toMatch(/Running  2\n› ● @new.*\n  ● @old.*0:59\nQueued  1\n  ○ @waiting.*\nRecent  2\n  ✗ @bad.*\n  ✓ @done/);
    expect(frame[2]).toContain(theme.bold(theme.fg('accent', '› ')));
    refresh();
    expect(render()).toBe(frame);
    view().invalidate();
    expect(render()).not.toBe(frame);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(text()).toContain('1:00');
    expect(tui.requestRender).not.toHaveBeenCalled();
    key(down, enter);
    Object.assign(first, { status: 'aborted', completedAt: 60000, limit: 'time', sessionFile: 'unread' });
    refresh();
    expect(text()).toContain('◷ aborted');
    expect(text()).toContain('Resume');
    expect(text()).not.toContain('Steer');
    key(esc);
    expect(text()).toContain('› ◷ @old');
    expect(app.list).toHaveBeenCalledTimes(1);
    expect(app.profiles).not.toHaveBeenCalled();
    key(esc);
    await done;
    tui.requestRender.mockClear();
    refresh();
    expect(tui.requestRender).not.toHaveBeenCalled();
  });

  it('bounds viewport work, supports paging, resizes and sanitizes every view without walking a session', async () => {
    const jobs = Array.from({ length: 300 }, (_, i) => job('worker-' + i));
    const poison = '\x1b]8;;https://invalid\x07\x1b[31m測試🦊\n\u202eBAD\x1b[0m\x01';
    Object.assign(jobs[0], { alias: poison, description: poison.repeat(2000), lastTool: poison,
      result: 'preview' + 'x'.repeat(100000) + 'HIDDEN', usage: { totalTokens: 6543 },
      session: { get messages() { throw Error('unexpected transcript read'); } } });
    const { app, view, render, text, key, tui, ui, done } = setup(jobs, [{ name: poison, description: poison, prompt: 'PRIVATE' }]);
    function check() {
      const component = view();
      for (const width of [0, 1, 2, 5, 12, 24, 39, 49, 50, 80, 120]) {
        const lines = render(width);
        expect(component.render(width)).toBe(lines);
        expect(lines.length).toBeLessThanOrEqual(tui.terminal.rows);
        for (const row of lines) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(width);
          expect(stripTerminalSequences(row)).not.toMatch(/[\p{Cc}\p{Bidi_Control}]|PRIVATE|HIDDEN/u);
          expect(row).not.toContain('\x1b[31m');
        }
      }
    }
    check();
    expect(text()).toContain('測試🦊');
    key('\x1b[6~');
    expect(text()).toContain('› ● @worker-14');
    key('\x1b[F');
    expect(text()).toContain('› ● @worker-299');
    key('\x1b[H', enter);
    expect(text()).toContain('6543');
    check();
    key('v');
    expect(text()).toContain('Snapshot');
    key('\x1b[F');
    expect(text()).not.toContain('HIDDEN');
    key(esc, esc, tab);
    check();
    key(enter);
    check();
    key(esc, right);
    tui.terminal.rows = 9;
    check();
    key(right, right, left, esc);
    await done;
    expect(app.profiles).toHaveBeenCalledTimes(1);
    expect(app.list).toHaveBeenCalledTimes(1);
    expect(ui.editor).not.toHaveBeenCalled();
  });

  it('retains the worktree recovery suffix after a long result and does not offer a dead resume', async () => {
    const note = 'Changes saved to branch `pi-agent-safe` in `/repo`.';
    const j = job('old', { status: 'completed', settled: true, sessionFile: 'old', worktreeLost: true,
      result: 'long'.repeat(10000) + '\n\n' + note });
    const { key, text, view, done } = setup([j]);
    expect(view().capturesViewportInput).toBe(true);
    key(enter);
    expect(text()).not.toContain('Resume');
    expect(text()).toContain(note);
    key('v', '\x1b[F');
    expect(text()).toContain('pi-agent-safe');
    key(esc, esc, esc);
    await done;
  });

  it('uses a start time instead of a frozen stopwatch without an activity clock', async () => {
    vi.useFakeTimers({ now: 59000 });
    const { render, text, key, done } = setup([job('only')], [], false);
    const first = render();
    expect(text()).not.toContain('0:59');
    vi.advanceTimersByTime(60000);
    expect(render()).toBe(first);
    key(enter);
    expect(text()).toContain('started ');
    expect(vi.getTimerCount()).toBe(0);
    key(esc, esc);
    await done;
  });

  it('nests runs under the right parent and separates lifetime own and inclusive usage', async () => {
    const usage = (totalTokens: number) => ({ totalTokens, input: totalTokens, output: 0, cost: { total: totalTokens / 1000 } } as Job['usage']);
    const root = job('owner', { startedAt: 12, ownUsage: usage(173), usage: usage(418) });
    const child = job('child', { type: 'nested', owner: root, startedAt: 21 });
    const grandchild = job('grandchild', { type: 'leaf', owner: child, startedAt: 13 });
    const other = job('other', { startedAt: 11 });
    const { text, key, done } = setup([other, grandchild, child, root]);
    expect(text()).toMatch(/@owner.*\n.*↳ nested.*\n.*↳ leaf.*\n.*@other/);
    key(enter);
    expect(text()).toMatch(/Lifetime +Own +Inclusive\nTokens +173 +418/);
    expect(text()).toMatch(/Cost +\$0.17 +\$0.42/);
    key(esc, esc);
    await done;
  });

  it('returns from a conversation overlay to the same child, without control actions or aliases', async () => {
    const root = job('primary');
    const child = job('inner', { alias: 'private', owner: root, result: 'child result', detached: vi.fn() });
    const { key, text, view, done, ui } = setup([root, child]);
    key(down, enter);
    const detail = view();
    expect(text()).toContain('Parent');
    expect(text()).not.toMatch(/private|Steer|Stop|Detach|Resume/);
    key(enter);
    await vi.waitFor(() => expect(ui.custom).toHaveBeenCalledTimes(2));
    expect(text()).toContain('child result');
    key(esc);
    await Promise.resolve();
    await Promise.resolve();
    expect(view()).toBe(detail);
    expect(text()).toContain('Details & usage');
    key(esc);
    expect(text()).toContain('› ● ↳ worker');
    key(esc);
    await done;
    expect(child.consumed).toBe(false);
    expect(child.detached).not.toHaveBeenCalled();
  });

  it('never applies an action to a resumed ID, before or during a confirmation', async () => {
    const live = job('same');
    const one = setup([live]);
    one.key(enter, right, right);
    expect(one.text()).toContain('› Stop');
    one.refresh([job('same')]);
    one.key(enter);
    expect(one.text()).toContain('no longer available');
    expect(one.ui.confirm).not.toHaveBeenCalled();
    one.key(esc, esc);
    await one.done;
    const two = setup([live]);
    two.ui.confirm.mockImplementation(async () => { two.refresh([job('same')]); return true; });
    two.key(enter, right, right, enter);
    await two.done;
    expect(two.ui.confirm).toHaveBeenCalledOnce();
    expect(two.app.stop).not.toHaveBeenCalled();
    expect(two.ui.notify).toHaveBeenCalledWith('Agent no longer running');
  });

  it('routes controls to the selected run, requiring confirmation for stop and preserving cancel', async () => {
    const live = job('live', { detached: vi.fn() });
    const steer = setup([live]);
    steer.ui.editor.mockResolvedValue('  next  ');
    steer.key(enter, right, enter);
    await steer.done;
    expect(steer.app.steer).toHaveBeenCalledWith('live', 'next');
    const stop = setup([live]);
    stop.ui.confirm.mockResolvedValue(false);
    stop.key(enter, right, right, enter);
    await stop.done;
    expect(stop.ui.confirm).toHaveBeenCalledOnce();
    expect(stop.app.stop).not.toHaveBeenCalled();
    const detach = setup([live]);
    detach.key(enter, left, enter);
    await detach.done;
    expect(live.detached).toHaveBeenCalledOnce();
    expect(detach.app.detach).not.toHaveBeenCalled();
    const resume = setup([job('saved', { sessionFile: 'unread', status: 'completed' })]);
    resume.ui.editor.mockResolvedValue('continue');
    resume.key(enter, right, enter);
    await resume.done;
    expect(resume.app.mention).toHaveBeenCalledWith(resume.ctx, 'saved', 'continue');
  });

  it('shows effective settings without an editor and writes only the selected override to the chosen scope', async () => {
    const { ctx, text, ui, key, app, done } = setup([]);
    const file = join(ctx.cwd, 'subagents.json');
    writeFileSync(file, '{"existing":42}');
    key(left);
    expect(text()).toContain('Effective settings');
    expect(text()).toMatch(/maxConcurrent +10/);
    expect(text()).not.toContain('{');
    key('\x1b[F');
    expect(text()).toMatch(/showCost +off/);
    expect(ui.select).not.toHaveBeenCalled();
    ui.select.mockResolvedValueOnce(ctx.cwd);
    ui.editor.mockResolvedValueOnce('{"existing":42,"showCost":true}');
    key(enter);
    await done;
    expect(ui.select.mock.calls[0][1]).toEqual([ctx.cwd]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ existing: 42, showCost: true });
    expect(app.settings.showCost).toBe(true);
    expect(ui.editor).toHaveBeenCalledWith(file, '{"existing":42}');
    expect(app.profiles).not.toHaveBeenCalled();
  });

  it('edits the chosen file in the native editor and does not overwrite a concurrent settings edit', async () => {
    const { ctx, ui, key, done } = setup([]);
    const file = join(ctx.cwd, 'subagents.json');
    writeFileSync(file, '{}');
    ui.select.mockResolvedValueOnce(ctx.cwd);
    ui.editor.mockImplementationOnce(async () => {
      writeFileSync(file, '{"showModel":true}');
      return '{"widgetMode":"off"}';
    });
    key(left, enter);
    await expect(done).rejects.toThrow('Changed');
    expect(readFileSync(file, 'utf8')).toBe('{"showModel":true}');
  });

  it('keeps disabled profiles inspectable without offering Message or deletion of installed profiles', async () => {
    const prof = { name: 'custom', enabled: false, description: 'Look around', prompt: 'secret' };
    const { text, ctx, ui, key, app, done } = setup([], [prof]);
    expect(text()).toContain('No runs');
    key(enter, tab);
    expect(text()).toContain('disabled');
    expect(text()).toContain('Create agent');
    key(enter);
    expect(text()).toContain('› Enable');
    expect(text()).not.toMatch(/Message|Delete|secret/);
    ui.select.mockResolvedValueOnce(ctx.cwd);
    key(enter);
    await done;
    expect(readFileSync(join(ctx.cwd, 'agents/custom.md'), 'utf8')).toContain('enabled: true');
    expect(app.mention).not.toHaveBeenCalled();
  });
});
