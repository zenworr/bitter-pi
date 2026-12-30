import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { type ExtensionAPI, SessionManager, Theme } from '@earendil-works/pi-coding-agent';
import { getKeybindings, stripTerminalSequences, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { menu } from '../../src/agents/menu.ts';
import { Agents } from '../../src/agents/agents.ts';
import { Records } from '../../src/agents/records.ts';
import { ui as panel } from '../../src/agents/ui.ts';
import { settings } from '../../src/agents/profiles.ts';
import type { Context, Job, Profile, RecordData } from '../../src/agents/types.ts';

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
    done: Promise.resolve(), lineage: {}, delegates: new Set(), builtins: ['read'], toolUses: 3, runTools: 2, runTokens: 1200, ...fields } as Job;
}
function setup(jobs: Job[], profiles: Profile[] = [], ticking = true, saved: RecordData[] = []) {
  const cwd = mkdtempSync(join(tmpdir(), '.menu-test-'));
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
  const ctx = { cwd, sessionManager: SessionManager.inMemory(), mode: 'tui', hasUI: true, isProjectTrusted: () => false, ui } as unknown as Context;
  const records = new Records({} as ExtensionAPI);
  for (const r of saved) records.saved.set(r.id, r);
  const app = { externalSettings: false, ticking: () => ticking, settings: settings(cwd, false), profiles: vi.fn(() => profiles), list: vi.fn(() => jobs),
    withSaved: vi.fn((live: Job[]) => records.withSaved(live)),
    steer: vi.fn(() => true), launch: vi.fn(), stop: vi.fn(() => true) };
  let update: ((jobs: RecordData[]) => void) | undefined;
  const done = menu(ctx, app, f => { update = f; });
  const view = () => views.at(-1)!;
  const render = (width = 80) => view().render(width);
  const text = (width = 80) => render(width).map(stripTerminalSequences).join('\n');
  function key(...keys: string[]) {
    for (const data of keys) { view().handleInput!(data); if (views.length) render(); }
  }
  return { ctx, ui, app, key, view, text, render, done, tui, refresh: (next = jobs) => {
    app.list.mockReturnValue(next);
    update?.(app.withSaved(next));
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
    expect(text()).toMatch(/Running  2\n› ● new.*\n  ● old.*59s\nQueued  1\n  ○ waiting.*\nFinished  2\n  ✗ bad.*\n  ✓ done/);
    expect(frame[2]).toContain(theme.bold(theme.fg('accent', '› ')));
    refresh();
    expect(render()).toBe(frame);
    view().invalidate();
    expect(render()).not.toBe(frame);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(text()).toContain('1m 0s');
    expect(tui.requestRender).not.toHaveBeenCalled();
    key(down, enter);
    expect(text()).not.toContain('Stop reason');
    expect(text()).toMatch(/Built-ins +\[read\]/);
    Object.assign(first, { status: 'aborted', completedAt: 60000, limit: 'time', sessionFile: 'unread', settled: false });
    refresh();
    expect(text()).toContain('◷ timed out');
    expect(text()).toMatch(/Stop reason +time limit reached/);
    expect(text()).not.toContain('Resume');
    first.settled = true;
    refresh();
    expect(text()).toContain('Resume');
    expect(text()).not.toContain('Message');
    key(esc);
    expect(text()).toContain('› ◷ old');
    expect(app.list).toHaveBeenCalledTimes(1);
    expect(app.profiles).not.toHaveBeenCalled();
    key(esc);
    await done;
    tui.requestRender.mockClear();
    refresh();
    expect(tui.requestRender).not.toHaveBeenCalled();
  });

  it('shows the sanitized failure before the other counters on the selected row', async () => {
    const run = job('reviewer');
    const { refresh, key, text, done } = setup([run]);
    expect(text()).not.toContain('Provider');
    Object.assign(run, { status: 'error', error: 'Provider\noverloaded: \x1b[31m529\x1b[0m\u202e', settled: true });
    refresh();
    expect(text()).toMatch(/error · Provider overloaded: 529 +· 2 turns/);
    expect(text()).not.toContain('\u202e');
    key(esc);
    await done;
  });

  it('bounds viewport work, supports paging, resizes and sanitizes every view without walking a session', async () => {
    // The frame cache expires on each whole second, even when the visible rows are unchanged.
    vi.useFakeTimers({ toFake: ['Date'], now: 59000 });
    const jobs = Array.from({ length: 300 }, (_, i) => job('worker-' + i));
    const poison = '\x1b]8;;https://invalid\x07\x1b[31m測試🦊\n\u202eBAD\x1b[0m\x01';
    Object.assign(jobs[0], { handle: poison, description: poison.repeat(2000), lastTool: poison,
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
    expect(text()).toContain('› ● worker-14');
    key('\x1b[F');
    expect(text()).toContain('› ● worker-299');
    key('\x1b[H', enter);
    expect(text()).toContain('preview');
    key('\x1b[F');
    expect(text()).toContain('6543');
    check();
    key('v');
    expect(text()).toContain('Raw data');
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

  it('shows saved runs beside live parents and children, preferring live duplicates and resuming by identity', async () => {
    const saved: RecordData = { id: 'old', type: 'worker', handle: 'old', status: 'completed', startedAt: 1, completedAt: 1001,
      description: 'archived', sessionFile: 'unread', toolUses: 7, usage: { totalTokens: 321 } as Job['usage'] };
    const parent = job('parent'), child = job('inner', { type: 'nested', owner: parent });
    const { key, text, ctx, ui, app, done } = setup([parent, child], [], true, [saved, { ...saved, id: parent.id }]);
    expect(text()).toMatch(/Running  2\n› ● parent.*\n.*↳ inner.*\nFinished  1\n.*✓ old/);
    expect(text()).toContain('3 total tool calls');
    key(down, down);
    expect(text()).toContain('7 total tool calls');
    key(enter);
    expect(text()).toMatch(/All tool calls\s+7[\s\S]*Tokens +321/);
    expect(text()).not.toMatch(/This run|undefined|Message|Stop|Detach/);
    ui.editor.mockResolvedValueOnce('continue');
    key(right, enter);
    await done;
    expect(app.launch).toHaveBeenCalledWith(ctx, saved, 'continue');
  });

  it('shows a legacy cached answer without a live session, invented counters or resume', async () => {
    const saved: RecordData = { id: 'legacy', type: 'worker', status: 'completed', startedAt: 1,
      description: 'legacy task', result: 'cached answer' };
    const { key, text, ui, done } = setup([], [], true, [saved]);
    expect(text()).toContain('worker');
    expect(text()).not.toMatch(/undefined|tools|turns/);
    key(enter);
    expect(text()).not.toMatch(/Resume|This run|All tool calls|undefined/);
    key(enter);
    await vi.waitFor(() => expect(ui.custom).toHaveBeenCalledTimes(2));
    expect(text()).toContain('cached answer');
    key(esc);
    await Promise.resolve();
    await Promise.resolve();
    key(esc, esc);
    await done;
  });

  it('keeps controls and the latest answer ahead of long paths in a narrow terminal', async () => {
    const run = job('parser', { status: 'completed', turns: 1, runTools: 1, runTokens: 1, settled: true,
      completedAt: 7000, result: 'Missing value', sessionFile: 'session/'.repeat(40) });
    const { tui, key, text, done } = setup([run]);
    tui.terminal.rows = 22;
    key(enter);
    expect(text(38)).toMatch(/Find things\nResult +Missing value\nID[\s\S]*1 turn · 1 tool call · 1 token[\s\S]*Conversation +Resume[\s\S]*Esc back/);
    key(esc, esc);
    await done;
  });

  it('does not traverse saved records on panel refresh outside the menu', async () => {
    const saved: RecordData = { id: 'old', type: 'worker', status: 'completed', startedAt: 1, description: 'archived' };
    const { app, ctx, ui, key, done } = setup([], [], true, [saved]);
    key(esc);
    await done;
    app.withSaved.mockClear();
    const on = vi.fn(), registerCommand = vi.fn();
    const view = panel({ on, registerCommand } as unknown as ExtensionAPI, app);
    const rpc = { ...ctx, mode: 'rpc' };
    on.mock.calls[0][1]({}, rpc);
    view.refresh();
    expect(app.withSaved).not.toHaveBeenCalled();
    await registerCommand.mock.calls[0][1].handler('', rpc);
    expect(ui.select.mock.calls[0][1][0]).toContain('archived');
    view.refresh();
    expect(app.withSaved).toHaveBeenCalledOnce();
    view.dispose();
  });

  it('does not offer to resume a finished run without a session', async () => {
    const j = job('old', { status: 'completed', settled: true });
    const { key, text, view, done } = setup([j]);
    expect(view().capturesViewportInput).toBe(true);
    key(enter);
    expect(text()).not.toContain('Resume');
    key(esc, esc);
    await done;
  });

  it('samples activity on the existing clock and keeps mail visible after an error', async () => {
    vi.useFakeTimers({ now: 59000 });
    const box = { size: 0 };
    const run = job('review', { progress: { activity: 'tool', toolName: 'bash', activityStartedAt: 51000, lastProgressAt: 57000 },
      lastTool: 'wait', lineage: { box } as Job['lineage'], delegates: new Set([job('helper')]) });
    const { key, text, render, tui, refresh, done } = setup([run]);
    key(enter);
    expect(text()).toMatch(/Activity +Running bash · 8s\nLast progress +2s ago/);
    expect(text()).not.toMatch(/Last tool|Pending mail/);
    const frame = render();
    tui.requestRender.mockClear();
    for (let i = 0; i < 100; i++) run.progress!.lastProgressAt = Date.now();
    refresh();
    expect(render()).toBe(frame);
    vi.advanceTimersByTime(1000);
    expect(text()).toMatch(/Running bash · 9s\nLast progress +1s ago/);
    expect(tui.requestRender).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    run.progress = { activity: 'waiting', activityStartedAt: Date.now(), lastProgressAt: Date.now() };
    vi.advanceTimersByTime(1000);
    expect(text()).toMatch(/Activity +Waiting for delegates · 1s/);
    Object.assign(run, { status: 'error', settled: true, error: 'Overloaded' });
    refresh();
    expect(text()).not.toMatch(/Activity|Last progress/);
    expect(text()).toMatch(/Live subagents +1/);
    box.size = 2;
    run.delegates.clear();
    vi.advanceTimersByTime(1000);
    expect(text()).toMatch(/Pending mail +2/);
    expect(text()).not.toContain('Live subagents');
    key(esc, esc);
    await done;
  });

  it('uses a start time instead of a frozen stopwatch without an activity clock', async () => {
    vi.useFakeTimers({ now: 59000 });
    const { render, text, key, done } = setup([job('only')], [], false);
    const first = render();
    expect(text()).not.toContain('59s');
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
    expect(text()).toMatch(/owner.*\n.*↳ child.*\n.*↳ grandchild.*\n.*other/);
    key(enter);
    expect(text()).toMatch(/All runs +This agent +With subagents\nTokens +173 +418/);
    expect(text()).toMatch(/Cost +\$0.17 +\$0.42/);
    key(esc, esc);
    await done;
  });

  it('can stop work and revoke unread messages after a lead has failed', async () => {
    const failed = job('lead', { status: 'error', settled: true, sessionFile: 'saved',
      lineage: { box: { parked: true, size: 2 } } as Job['lineage'] });
    const { app, ui, key, text, done } = setup([failed]);
    key(enter);
    expect(text()).toContain('Stop');
    expect(text()).toContain('Resume');
    key(right, enter);
    await tick();
    expect(ui.confirm).toHaveBeenCalledWith(expect.stringContaining('discard'), expect.stringContaining('lead'));
    expect(app.stop).toHaveBeenCalledWith(failed);
    key(esc);
    await done;
  });

  it('returns from a conversation overlay to the same child, offering only Stop', async () => {
    const root = job('primary');
    const child = job('inner', { handle: 'private', owner: root, result: 'child result' });
    const { key, text, view, done, ui } = setup([root, child]);
    key(down, enter);
    const detail = view();
    expect(text()).toContain('Started by');
    expect(text()).not.toMatch(/Message|Detach|Resume/);
    expect(text()).toContain('Stop');
    key(enter);
    await vi.waitFor(() => expect(ui.custom).toHaveBeenCalledTimes(2));
    expect(text()).toContain('child result');
    key(esc);
    await Promise.resolve();
    await Promise.resolve();
    expect(view()).toBe(detail);
    expect(text()).toContain('Details & usage');
    key(esc);
    expect(text()).toContain('› ● ↳ private');
    key(esc);
    await done;
  });

  it('separates a queued continuation from its earlier saved result and refuses a stale confirmation', async () => {
    const earlier: RecordData = { id: 'same', invocation: 1, type: 'worker', description: 'First pass', status: 'completed' };
    const queued = job('same', { invocation: 2, status: 'queued', lineage: { away: true } as Job['lineage'] });
    const { key, text, ui, app, done, refresh } = setup([queued], [], true, [earlier]);
    expect(text()).toMatch(/Queued on other branches  1\n› ○ same.*\nFinished  1\n.*First pass/);
    key(enter);
    expect(text()).toMatch(/Conversation +Stop/);
    expect(text()).toContain('before a slot opens, or this run will stop');
    expect(text()).not.toContain('Message');
    ui.confirm.mockImplementation(async () => { refresh([job('same', { invocation: 3 })]); return true; });
    key(right, enter);
    await tick();
    expect(app.stop).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith('Nothing was stopped. This run already ended or changed.');
    key(esc);
    await done;
  });

  it('keeps selection when two branches resume the same ID at the same run number', async () => {
    const here: RecordData = { id: 'same', invocation: 2, type: 'worker', description: 'Our answer', status: 'completed' };
    const other = job('same', { invocation: 2, lineage: { away: true } as Job['lineage'] });
    const { key, text, done, refresh } = setup([other], [], true, [here]);
    key(down);
    other.turns++;
    refresh();
    expect(text()).toMatch(/› ✓ worker.*Our answer/);
    key(esc);
    await done;
  });

  it('keeps pending results visible after eviction, until their own branch accepts them', () => {
    const appendEntry = vi.fn();
    const records = new Records({ appendEntry } as unknown as ExtensionAPI);
    const pending = job('pending', { anchor: 'original', status: 'completed', settled: true, result: 'report',
      lineage: { away: true } as Job['lineage'] });
    records.save(pending);
    expect(records.withSaved([])).toEqual([pending]);
    expect(records.saved.size).toBe(0);
    expect(appendEntry).not.toHaveBeenCalled();
    records.restore({} as Context, new Map(), [], new Set(['original']));
    expect(records.withSaved([])).toEqual([expect.objectContaining({ id: 'pending', result: 'report' })]);
    expect(records.saved.get('pending')).not.toBe(pending);
    expect(appendEntry).toHaveBeenCalledTimes(1);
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
    await tick();
    expect(two.view()).toBeDefined();
    two.key(esc);
    await two.done;
    expect(two.ui.confirm).toHaveBeenCalledOnce();
    expect(two.app.stop).not.toHaveBeenCalled();
    expect(two.ui.notify).toHaveBeenCalledWith('Nothing was stopped. This run already ended or changed.');
  });

  it('returns to the selected run after Message and Stop, including cancel and a change of order', async () => {
    const live = job('live');
    const { app, ui, key, text, view, done } = setup([job('other'), live, job('last')]);
    ui.editor.mockResolvedValue('  next  ');
    key(down, enter, right, enter);
    await tick();
    expect(app.steer).toHaveBeenCalledWith('live', 'next');
    expect(view()).toBeDefined();
    expect(text()).toContain('› ● live');
    ui.confirm.mockResolvedValueOnce(false);
    key(enter, right, right, enter);
    await tick();
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(app.stop).not.toHaveBeenCalled();
    expect(text()).toContain('› ● live');
    app.stop.mockImplementationOnce(() => { live.status = 'stopped'; return true; });
    key(enter, right, right, enter);
    await tick();
    expect(app.stop).toHaveBeenCalledWith(live);
    expect(text()).toMatch(/● last.*\nFinished  1\n› ○ live/);
    key(esc);
    await done;
  });

  it('reselects the saved invocation after eviction during Message and opens its recorded leaf', async () => {
    const live = job('evicted', { invocation: 1, lineage: {} as Job['lineage'] });
    const others = [job('other'), job('last')];
    const { app, ui, ctx, key, text, view, done, refresh } = setup([others[0], live, others[1]]);
    const fleet = new Agents({ appendEntry: vi.fn() } as unknown as ExtensionAPI);
    for (const j of app.list()) fleet.jobs.set(j.id, j);
    app.withSaved.mockImplementation(jobs => fleet.records.withSaved(jobs));
    const sm = SessionManager.create(ctx.cwd, ctx.cwd);
    const dispose = vi.fn();
    live.session = { sessionManager: sm, dispose, extensionRunner: { emit: vi.fn() } } as unknown as Job['session'];
    ui.editor.mockImplementationOnce(async () => {
      sm.appendMessage({ role: 'user', content: 'recorded question', timestamp: 1 });
      sm.appendMessage(fauxAssistantMessage('recorded answer'));
      Object.assign(live, { status: 'completed', settled: true, sessionFile: sm.getSessionFile(), completedAt: Date.now() - 600001 });
      fleet.records.save(live);
      fleet.evict();
      expect(fleet.jobs.has(live.id)).toBe(false);
      refresh([...fleet.jobs.values()]);
      sm.appendMessage({ role: 'user', content: 'later branch', timestamp: 2 });
      expect(readFileSync(live.sessionFile!, 'utf8')).toContain('later branch');
      return 'too late';
    });
    key(down, enter, right, enter);
    await tick();
    expect(app.steer).not.toHaveBeenCalled();
    expect(view()).toBeDefined();
    expect(text()).toContain('› ✓ evicted');
    key(enter);
    expect(text()).toMatch(/Conversation +Resume/);
    key(enter);
    await vi.waitFor(() => expect(text()).toContain('recorded question'));
    expect(text()).toContain('recorded answer');
    expect(text()).not.toContain('later branch');
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    key(esc);
    await tick();
    expect(text()).toContain('Details & usage');
    key(esc, esc);
    await done;
  });

  it('redraws an open conversation when a session attaches with the panel disabled', async () => {
    const run = job('starting');
    const { tui, key, text, refresh, done } = setup([run], [], false);
    key(enter, enter);
    await tick();
    expect(text()).toContain('No messages yet');
    tui.requestRender.mockClear();
    const sm = SessionManager.inMemory();
    sm.appendMessage({ role: 'user', content: 'started', timestamp: 1 });
    run.session = { sessionManager: sm, subscribe: () => () => {} } as Job['session'];
    refresh();
    expect(tui.requestRender).toHaveBeenCalledOnce();
    expect(text()).toContain('started');
    key(esc);
    await tick();
    key(esc, esc);
    await done;
  });

  it('keeps descriptions aligned and separate from the time in narrow lists', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 90000 });
    const { text, key, done } = setup([job('one', { description: 'Review the login flow' }),
      job('two', { description: 'Review the login flow', status: 'queued', startedAt: undefined })]);
    expect(text(36)).toMatch(/● one .*Review.*… +1m 30s\n/);
    for (const width of [36, 60, 100]) {
      const rows = text(width).split('\n').filter(s => s.includes('Review'));
      expect(rows).toHaveLength(2);
      expect(rows[0].indexOf('Review')).toBe(rows[1].indexOf('Review'));
    }
    key(esc);
    await done;
  });

  it('keeps names distinct next to the role on a phone and in split panes, including saved runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 90_000 });
    const here = job('Backend-A', { type: 'orchestrator' });
    const saved: RecordData = { id: 'b', handle: 'Backend-B', type: 'orchestrator', description: 'Build', status: 'completed' };
    const { text, key, done } = setup([here], [], true, [saved]);
    for (const width of [40, 52, 66]) {
      expect(text(width)).toMatch(/● Backend-A +orchestrator/);
      expect(text(width)).toMatch(/✓ Backend-B +orchestrator/);
    }
    key(esc);
    await done;
  });

  it('shows isolation overrides without changing what the profile contains', async () => {
    const profile = { name: 'reviewer', description: 'Check work', extensions: true, skills: true,
      isolated: true, tools: [], allowedSubagents: ['worker'], prompt: 'private' };
    const { text, key, done } = setup([], [profile]);
    key(tab, enter);
    expect(text()).toContain('Files are still shared.');
    expect(text()).toMatch(/extensions +off \(isolated\)\nskills +off \(isolated\)/);
    expect(text()).not.toMatch(/private|\[worker\]|Extensions can add tools/);
    expect(profile.extensions && profile.skills).toBe(true);
    key(esc, esc);
    await done;
  });

  it('shows inheritance when a profile omits tools', async () => {
    const { text, key, done } = setup([], [{ name: 'worker', description: 'Work', prompt: '' }]);
    key(tab, enter);
    expect(text()).toContain('tools (built-in)\ninherited');
    key(esc, esc);
    await done;
  });

  it('shows profile fields with their YAML names and values', async () => {
    const { text, key, done } = setup([], [{ name: 'worker', description: 'Work', prompt: '', promptMode: 'append',
      inheritContext: false, persistSession: true, tools: ['read', 'bash'], disallowedTools: ['wait'], allowedSubagents: [] }]);
    key(tab, enter, down);
    expect(text()).toMatch(/prompt_mode +append\ninherit_context\nfalse\npersist_session\ntrue\ntools \(built-in\) · pinned\n\[read, bash\]\nExtensions can add tools beyond this list\.\ndisallowed_tools\n\[wait\]\nallowed_subagents\n\[\]/);
    key(esc, esc);
    await done;
  });

  it('closes after resuming an existing run', async () => {
    const saved = job('saved', { sessionFile: 'unread', status: 'completed', settled: true });
    const resume = setup([saved]);
    resume.ui.editor.mockResolvedValue('continue');
    resume.key(enter, right, enter);
    await resume.done;
    expect(resume.app.launch).toHaveBeenCalledWith(resume.ctx, saved, 'continue');
  });

  it('identifies host profiles and settings without consulting terminal paths', async () => {
    const { ctx, text, key, app, done } = setup([], [{ name: 'worker', description: 'Work', prompt: '' }]);
    app.externalSettings = true;
    ctx.isProjectTrusted = () => { throw Error('unexpected project lookup'); };
    key(tab, enter);
    expect(text()).toMatch(/Source +host/);
    key(esc, tab);
    expect(text()).toMatch(/maxConcurrent +10/);
    expect(text()).toContain('Supplied by host');
    expect(text()).not.toMatch(/subagents\.json|\/reload/);
    key(esc);
    await done;
  });

  it('shows effective settings and only trusted paths, ignoring Enter without editing', async () => {
    const { ctx, text, ui, key, app, done } = setup([]);
    const file = join(ctx.cwd, 'subagents.json');
    writeFileSync(file, '{"existing":42}');
    key(left, enter);
    expect(text()).toContain('Current settings');
    expect(text()).toMatch(/maxConcurrent +10/);
    expect(text()).toMatch(/maxSubagentDepth +No limit/);
    expect(text()).not.toMatch(/\{|edit/i);
    key('\x1b[F');
    expect(text()).toMatch(/showCost +false/);
    expect(text(160)).toContain(file);
    expect(text(160)).not.toContain('.pi/subagents.json');
    key(esc);
    await done;
    expect(ui.select).not.toHaveBeenCalled();
    expect(ui.editor).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe('{"existing":42}');
    expect(app.settings.showCost).toBe(false);
    expect(app.profiles).not.toHaveBeenCalled();
  });

  it('keeps disabled profiles inspectable without any action', async () => {
    const prof = { name: 'custom', enabled: false, description: 'Look around', prompt: 'secret', path: '/profiles/custom.md' };
    const { text, ui, key, app, done } = setup([], [prof]);
    expect(text()).toContain('No agent runs yet');
    key(enter, tab);
    expect(text()).toContain('disabled');
    expect(text()).not.toContain('Create');
    key(enter, right, enter);
    expect(text()).toContain(prof.path);
    expect(text()).not.toMatch(/Start agent|Delete|Enable|Edit|secret/);
    key(esc, esc);
    await done;
    expect(ui.editor).not.toHaveBeenCalled();
    expect(app.launch).not.toHaveBeenCalled();
  });

  it('launches the selected profile from the keyboard, without exposing its prompt', async () => {
    const prof = { name: 'custom', description: 'Look around', prompt: 'secret', path: '/profiles/custom.md' };
    const { text, ctx, ui, key, app, done } = setup([job('custom')], [prof]);
    key(tab, down, enter);
    expect(text()).toContain(prof.path);
    expect(text()).toContain('› Start agent');
    expect(text()).not.toMatch(/Edit|Delete|Disable|secret/);
    ui.editor.mockResolvedValueOnce('  first\nsecond  ');
    key(enter);
    await done;
    expect(ui.editor).toHaveBeenCalledWith('Task for custom');
    expect(app.launch).toHaveBeenCalledExactlyOnceWith(ctx, prof, 'first\nsecond');
    expect(app.steer).not.toHaveBeenCalled();
  });

  it('fits empty, changed and key hint text in narrow terminals', async () => {
    const flat = (s: string) => s.replace(/\s+/g, ' ');
    const empty = setup([]);
    const run = job('done', { status: 'completed', completedAt: 1000, settled: true, sessionFile: 'unread' });
    const { key, text, refresh, done } = setup([run]);
    const hint = (width: number) => text(width).split('\n').at(-1);
    for (const width of [24, 30, 38, 50, 80]) {
      expect(flat(empty.text(width))).toContain('No agent runs yet. Press Tab to view Profiles.');
      expect(hint(width)).toMatch(/Esc/);
      expect(hint(width)).not.toContain('…');
    }
    key(enter);
    for (const width of [24, 30, 38, 50, 80]) expect(hint(width)).not.toContain('…');
    refresh([]);
    for (const width of [24, 38]) expect(flat(text(width))).toContain('This run changed or is no longer available. Esc back');
    key(esc, esc);
    empty.key(esc);
    await Promise.all([done, empty.done]);
  });

  it('keeps empty profiles navigable and handles cancellation and launch errors', async () => {
    const empty = setup([]);
    empty.key(tab, down, enter);
    expect(empty.text()).toContain('No profiles');
    empty.key(esc);
    await empty.done;
    expect(empty.ui.editor).not.toHaveBeenCalled();
    const prof = { name: 'worker', description: 'Inspect', prompt: 'secret' };
    const cancel = setup([], [prof]);
    cancel.ui.editor.mockResolvedValueOnce('  ');
    cancel.key(tab, enter, enter);
    await cancel.done;
    expect(cancel.app.launch).not.toHaveBeenCalled();
    const failed = setup([], [prof]);
    failed.ui.editor.mockResolvedValueOnce('go');
    failed.app.launch.mockImplementationOnce(() => { throw Error('\x1b[31mUnavailable\nnow'); });
    failed.key(tab, enter, enter);
    await failed.done;
    expect(failed.ui.notify).toHaveBeenCalledWith('Error: Unavailable now', 'error');
  });

  it('names the selected run in its summary without crowding out the error', async () => {
    const parent = job('parent');
    const { key, text, done } = setup([parent, job('child', { owner: parent }),
      job('a-very-long-agent-name-indeed', { status: 'error', error: 'Overloaded', completedAt: 2 }),
      job('another-long-agent-name', { status: 'error', error: 'Provider overloaded: 529', completedAt: 1 })]);
    const summary = (width: number) => text(width).split('\n').at(-2);
    expect(summary(80)).toMatch(/^  parent · running · 2 turns/);
    key(down);
    expect(summary(80)).toMatch(/^  child · running · .*started by parent/);
    key(down);
    expect(summary(80)).toMatch(/^  a-very-long-agent-name-…? ?· error · Overloaded/);
    expect(summary(38)).toMatch(/^  a-very-lon… · error · Overloaded/);
    expect(summary(24)).toMatch(/^  error · Overloaded/);
    key(down);
    for (const width of [35, 36, 40]) expect(summary(width)).toMatch(/^  error · Provider overloaded: 529/);
    key(esc);
    await done;
  });
});
