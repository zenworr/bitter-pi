import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { copyToClipboard, createEventBus, type ExtensionAPI, SessionManager, Theme } from '@earendil-works/pi-coding-agent';
import { type Component, getKeybindings, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import { run } from '../../src/agents/runner.ts';
import { project } from './helpers/print-mode-runner.ts';
import { conversation } from '../../src/agents/conversation.ts';
import type { Context, Job } from '../../src/agents/types.ts';

vi.mock('../../src/agents/runner.ts', () => ({ run: vi.fn() }));
vi.mock(import('@earendil-works/pi-coding-agent'), async original => ({
  ...await original(), copyToClipboard: vi.fn(async () => {}),
}));
afterEach(() => { vi.clearAllMocks(); });

const theme = new Theme({ accent: 12, text: 15, muted: 7, dim: 8, thinkingXhigh: 13, success: 10, warning: 11, error: 9 } as ConstructorParameters<typeof Theme>[0],
  { selectedBg: 0 } as ConstructorParameters<typeof Theme>[1], '256color');
const user = (sm: SessionManager, content: string) => sm.appendMessage({ role: 'user', content, timestamp: 1 });
const live = (sm: SessionManager) => ({ sessionManager: sm, subscribe: () => () => {} }) as Job['session'];

async function open(fields: Partial<Job>, mode: Context['mode'] = 'tui', sessionManager = SessionManager.inMemory()) {
  const job = ('done' in fields ? fields : { type: 'worker', status: fields.session ? 'running' : 'completed', ...fields }) as Job;
  const tui = { terminal: { rows: 40 }, requestRender: vi.fn() };
  let component: Component & { dispose?(): void };
  const done = vi.fn(), editor = vi.fn();
  const custom = vi.fn(factory => { component = factory(tui, theme, getKeybindings(), done); });
  const ctx = { mode, hasUI: true, sessionManager, ui: { custom, editor, notify: vi.fn() } } as unknown as Context;
  await conversation(ctx, job);
  const frame = (width = 90) => component.render(width);
  const text = (width?: number) => frame(width).map(stripTerminalSequences).join('\n');
  const key = (data: string) => component.handleInput!(data);
  return { job, tui, component: component!, done, editor, custom, frame, text, key };
}

it('pins the saved leaf, resolves the last branch-local edit and keeps pre-compaction turns without hidden fields', async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: 'system', content: 'SECRET system', timestamp: 1 });
  user(sm, 'early question');
  const id = user(sm, 'SECRET original');
  sm.appendContextEdit(id, { content: 'SECRET superseded' });
  sm.appendContextEdit(id, { content: 'updated question' });
  sm.appendContextEdit(user(sm, 'SECRET removed'), null);
  sm.appendCompaction('public summary', id, 100, { internal: 'SECRET' });
  sm.appendCustomMessageEntry('note', 'SECRET invisible', false);
  sm.appendCustomMessageEntry('note', 'visible note', true, { private: 'SECRET' });
  for (const excludeFromContext of [true, false]) {
    sm.appendMessage({ role: 'bashExecution', command: 'pwd', output: excludeFromContext ? 'SECRET excluded' : 'visible shell',
      excludeFromContext, timestamp: 1, exitCode: 0, cancelled: false, truncated: false });
  }
  sm.appendMessage(fauxAssistantMessage([
    { type: 'thinking', thinking: 'SECRET private' }, { type: 'text', text: 'answer', textSignature: 'SECRET' },
    { type: 'toolCall', id: 'SECRET', name: 'read', arguments: { path: 'example' } },
  ], { responseId: 'SECRET' }));
  const sessionLeaf = sm.appendMessage({ role: 'toolResult', timestamp: 1, toolName: 'read', toolCallId: 'SECRET', isError: false,
    content: [{ type: 'image', data: 'SECRET', mimeType: 'image/png' }, { type: 'text', text: 'public output' }], details: 'SECRET' });
  sm.appendContextEdit(id, { content: 'SECRET later edit' });
  sm.branch(id);
  user(sm, 'SECRET other branch');
  const dir = await mkdtemp(join(tmpdir(), 'conversation-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, 'child.jsonl');
  await writeFile(sessionFile, [sm.getHeader(), ...sm.getEntries()].map(e => JSON.stringify(e)).join('\n'));
  const view = await open({ sessionFile, sessionLeaf, result: 'SECRET stale result' });
  const body = view.text();
  expect(body).toMatch(/early question[\s\S]*updated question[\s\S]*public summary[\s\S]*visible note[\s\S]*visible shell/);
  expect(body).toMatch(/Assistant\s+answer\s+› ✓ read +example ▸/);
  expect(body).not.toContain('public output');
  view.key('\r');
  expect(view.text()).toMatch(/read\(path="example"\)\s+public output/);
  expect(view.text()).not.toContain('SECRET');
  expect(body).not.toContain('SECRET');
  expect(view.editor).not.toHaveBeenCalled();
  for (const leaf of [undefined, 'missing']) {
    const stale = await open({ sessionFile, sessionLeaf: leaf, result: 'cached answer' });
    expect(stale.text()).toContain('cached answer');
    expect(stale.text()).not.toContain('SECRET');
  }
});

it('shows interrupted progress only to the original parent at a checkpoint on the saved branch', async () => {
  const { cwd, sessionDir } = project();
  const parent = SessionManager.create(cwd, sessionDir);
  parent.appendMessage(fauxAssistantMessage('parent'));
  const fork = SessionManager.forkFrom(parent.getSessionFile()!, cwd, sessionDir);
  const child = SessionManager.create(cwd, sessionDir, { parentSession: parent.getSessionFile() });
  const sessionLeaf = user(child, 'checkpoint');
  child.appendMessage(fauxAssistantMessage('saved progress'));
  const record = { status: 'unknown', interrupted: true, sessionFile: child.getSessionFile(), sessionLeaf } as const;
  const view = await open(record, 'tui', parent);
  expect(view.text()).toMatch(/checkpoint[\s\S]*saved progress/);
  for (const pinned of [await open(record, 'tui', fork), await open({ ...record, interrupted: false }, 'tui', parent)]) {
    expect(pinned.text()).toContain('checkpoint');
    expect(pinned.text()).not.toContain('saved progress');
  }
  child.resetLeaf();
  child.appendMessage(fauxAssistantMessage('other branch'));
  const sibling = await open(record, 'tui', parent);
  expect(sibling.text()).toContain('checkpoint');
  expect(sibling.text()).not.toContain('other branch');
});

function output(sm: SessionManager, toolCallId: string, text: string, isError = false, toolName = 'bash') {
  return sm.appendMessage({ role: 'toolResult', timestamp: 1, toolName, toolCallId, isError,
    content: [{ type: 'text', text }], details: 'SECRET' });
}

it('keeps prose in place and folds parallel calls by ID, including missing and orphaned results', async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(fauxAssistantMessage([
    { type: 'text', text: 'First check' }, fauxToolCall('bash', { command: 'npm test' }, { id: 'one' }),
    { type: 'text', text: 'Second check' }, fauxToolCall('bash', { command: 'npm run lint' }, { id: 'two' }),
    fauxToolCall('read', { path: 'src/app.ts' }, { id: 'pending' }), { type: 'text', text: 'More soon' },
  ]));
  output(sm, 'two', 'bad import\nline 42', true);
  output(sm, 'one', 'error count: zero');
  output(sm, 'unmatched', 'standalone output', false, 'grep');
  const view = await open({ session: live(sm), handle: 'Backend' });
  const text = view.text();
  expect(text).toContain('Backend · worker · Conversation  Following');
  expect(text).toMatch(/First check\s+✓ bash +npm test ▸\s+Assistant\s+Second check\s+✗ bash +npm run lint · bad import ▸\s+\? read +src\/app.ts ▸\s+Assistant\s+More soon\s+› ✓ grep ▸/);
  expect(text).not.toMatch(/line 42|error count|standalone output/);
  view.key('\r');
  expect(view.text()).toContain('standalone output');
  view.key('\x1b[D');
  view.key('\x1b[D');
  view.key('\r');
  expect(view.text()).toContain('read(path="src/app.ts")');
  expect(view.text()).not.toMatch(/line 42|error count|standalone output/);
  view.key('\x1b[D');
  view.key('\r');
  expect(view.text()).toMatch(/bash\(command="npm run lint"\)\s+bad import\s+line 42/);
  view.key('\x1b[D');
  view.key('\x1b[D');
  expect(view.text()).toContain('› ✓ bash  npm test ▸');
  view.key('c');
  expect(copyToClipboard).toHaveBeenLastCalledWith('bash(command="npm test")\nerror count: zero');
  const fallback = await open({ session: live(sm) }, 'rpc');
  expect(fallback.editor.mock.calls[0][1]).toMatch(/First check[\s\S]*Second check[\s\S]*npm run lint[\s\S]*line 42[\s\S]*standalone output/);
});

it('matches repeated empty IDs in Pi commit order without guessing after a result is removed', async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(fauxAssistantMessage(['a', 'b'].map(path => fauxToolCall('read', { path }, { id: '' }))));
  const view = await open({ session: live(sm) });
  expect(view.text()).toMatch(/… read +a ▸\s+› … read +b ▸/);
  const first = output(sm, '', 'not found', true, 'read');
  expect(view.text()).toMatch(/✗ read +a · not found ▸\s+› … read +b ▸/);
  view.key('\r');
  expect(view.text()).toContain('No result yet');
  view.key('c');
  expect(copyToClipboard).toHaveBeenLastCalledWith('read(path="b")');
  output(sm, '', 'second file', false, 'read');
  expect(view.text(80)).toContain('No result yet');
  view.key('\x1b[F');
  expect(view.text()).toMatch(/✗ read +a · not found ▸\s+› ✓ read +b ▸/);
  view.key('\r');
  expect(view.text()).toMatch(/read\(path="b"\)\s+second file/);
  sm.appendContextEdit(first, null);
  view.key('\x1b[F');
  expect(view.text()).toMatch(/\? read +a ▸\s+\? read +b ▸\s+› ✓ read ▸/);
  expect(view.text()).not.toContain('not found');
});

it('separates name mismatches and surplus results instead of attaching failures to unrelated calls', async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(fauxAssistantMessage([
    fauxToolCall('read', { path: 'input' }, { id: 'one' }), fauxToolCall('bash', { command: 'test' }, { id: 'two' }),
  ]));
  output(sm, 'one', 'mismatched', true);
  output(sm, 'two', 'one output');
  output(sm, 'two', 'different output', true);
  const view = await open({ session: live(sm) });
  expect(view.text()).toMatch(/\? read +input ▸\s+\? bash +test ▸\s+✗ bash · mismatched ▸\s+✓ bash ▸\s+› ✗ bash · different output ▸/);
});

it('expires an unfinished batch even without a new leaf and does not revive it during warm reuse', async () => {
  const sm = SessionManager.inMemory();
  const sessionLeaf = sm.appendMessage(fauxAssistantMessage(fauxToolCall('bash', { command: 'npm test' })));
  const view = await open({ session: live(sm) });
  expect(view.text()).toContain('› … bash  npm test');
  view.job.status = 'stopped';
  expect(view.text()).toContain('› ? bash  npm test');
  const warm = await open({ session: live(sm), sessionLeaf });
  expect(warm.text()).toContain('› ? bash  npm test');
  sm.appendMessage(fauxAssistantMessage(fauxToolCall('read', { path: 'aborted' }), { stopReason: 'aborted' }));
  expect(warm.text()).toContain('› ? read  aborted');
});

it('shows search patterns, not private inputs, validation echoes or cut escape tails on folded rows', async () => {
  const sm = SessionManager.inMemory();
  const target = '\x1b]8;;https://PRIVATE/' + 'a'.repeat(500) + '\x1b\\';
  sm.appendMessage(fauxAssistantMessage([
    fauxToolCall('job_run', { label: 'Build', command: 'echo PRIVATE' }, { id: 'a' }),
    fauxToolCall('job_run', { command: 'echo PRIVATE' }, { id: 'b' }),
    fauxToolCall('job_run', { code: 'return "PRIVATE"' }, { id: 'c' }),
    fauxToolCall('send', { id: 'peer', input: 'PRIVATE' }, { id: 'd' }),
    fauxToolCall('grep', { path: 'src', pattern: 'TODO' }, { id: 'e' }),
    fauxToolCall('find', { path: 'src', pattern: '*.ts' }, { id: 'f' }),
    fauxToolCall('read', { path: 'index.ts' + target }, { id: 'g' }),
  ]));
  output(sm, 'a', 'command: PRIVATE', true, 'job_run');
  output(sm, 'b', 'PRIVATE', false, 'job_run');
  output(sm, 'c', 'PRIVATE', true, 'job_run');
  output(sm, 'd', 'PRIVATE', true, 'send');
  output(sm, 'e', 'Validation failed for tool grep: PRIVATE', true, 'grep');
  output(sm, 'f', 'Rejected: PRIVATE', true, 'find');
  output(sm, 'g', 'failed ' + target + 'docs\x1b]8;;\x1b\\', true, 'read');
  const view = await open({ session: live(sm) });
  expect(view.text()).not.toMatch(/PRIVATE|https|Validation failed|Rejected/);
  expect(view.text()).toMatch(/✗ job_run +Build ▸\s+✓ job_run ▸\s+✗ job_run ▸/);
  expect(view.text()).toMatch(/✗ grep +TODO ▸\s+✗ find +\*\.ts ▸\s+› ✗ read +index.ts · failed ▸/);
  view.key('\r');
  expect(view.text()).toContain('failed docs');
});

it('pins expanded calls, then reprojects edits on End without borrowing a reused ID across a deleted turn', async () => {
  const sm = SessionManager.inMemory();
  const call = (command: string) => sm.appendMessage(fauxAssistantMessage(fauxToolCall('bash', { command }, { id: 'shared' })));
  call('first');
  const second = call('second');
  const view = await open({ session: live(sm) });
  expect(view.text()).toMatch(/\? bash +first ▸\s+› … bash +second ▸/);
  const result = output(sm, 'shared', 'second output');
  expect(view.text()).toContain('› ✓ bash  second ▸');
  view.key('\r');
  const pinned = view.frame();
  expect(view.text()).toContain('second output');
  sm.appendContextEdit(result, { content: 'revised' });
  sm.appendContextEdit(second, null);
  expect(view.frame()).toBe(pinned);
  expect(view.text(32)).toContain('second output');
  view.key('\x1b[F');
  expect(view.text()).toMatch(/\? bash +first ▸\s+› ✓ bash ▸/);
  view.key('\r');
  expect(view.text()).toContain('revised');
  expect(view.text()).not.toContain('second');
  view.key('\r');
  expect(view.text()).toContain('View paused · End for latest');
  expect(view.text()).not.toContain('revised');
  sm.appendContextEdit(result, null);
  view.key('\x1b[F');
  expect(view.text()).toContain('› ? bash  first ▸');
  expect(view.text()).not.toContain('✓ bash');
});

it('opens and follows thousands of completed calls without reading earlier batches or serializing outputs', async () => {
  const sm = SessionManager.inMemory();
  const serialize = vi.fn(() => 'costly');
  function append(i: number) {
    const id = String(i);
    sm.appendMessage(fauxAssistantMessage(fauxToolCall('read', { path: id, get extra() { return serialize(); } }, { id })));
    sm.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: id, timestamp: 1, isError: false,
      content: [{ type: 'text', get text() { return serialize(); } }] });
  }
  for (let i = 0; i < 2500; i++) append(i);
  const lookup = vi.spyOn(sm, 'getEntry');
  const view = await open({ session: live(sm) });
  expect(view.text()).toContain('› ✓ read  2499 ▸');
  expect(lookup.mock.calls.length).toBeLessThan(80);
  lookup.mockClear();
  append(2500);
  expect(view.text()).toContain('› ✓ read  2500 ▸');
  expect(lookup.mock.calls.length).toBeLessThan(80);
  const shown = view.text().match(/✓ read/g)!.length;
  view.key('\x1b[5~');
  expect(view.text()).toContain(`› ✓ read  ${2500 - shown} ▸`);
  expect(view.text()).not.toContain('2500');
  expect(serialize).not.toHaveBeenCalled();
  view.key('\r');
  expect(view.text()).toMatch(/extra="costly"\)\s+costly/);
});

it('folds a large reversed batch without serializing payloads and bounds both halves of a copied preview', async () => {
  const sm = SessionManager.inMemory();
  const payload = vi.fn(() => 'x'.repeat(50000) + 'SECRET tail');
  const batch = Array.from({ length: 2000 }, (_, i) => fauxToolCall('write', {
    path: `out-${i}`, get content() { return payload(); },
  }, { id: String(i) }));
  sm.appendMessage(fauxAssistantMessage(batch));
  for (let i = batch.length - 1; i >= 0; i--) output(sm, String(i), `saved ${i}\n` + 'y'.repeat(3000) + 'SECRET tail', false, 'write');
  const view = await open({ session: live(sm) });
  expect(view.text()).toContain('› ✓ write  out-1999 ▸');
  expect(view.text(24)).toContain('Enter open');
  expect(payload).not.toHaveBeenCalled();
  view.key('\r');
  expect(view.text()).toContain('write(path="out-1999"');
  view.key('c');
  const copied = vi.mocked(copyToClipboard).mock.calls[0][0];
  expect(copied).toMatch(/preview truncated\]\nsaved 1999\ny+[\s\S]*characters truncated\]/);
  expect(copied).not.toContain('SECRET');
  expect(copied.length).toBeLessThan(18500);
  expect(payload).toHaveBeenCalledOnce();
});

it('opens at the live tip lazily, reuses unchanged frames and jumps without serializing skipped calls', async () => {
  const sm = SessionManager.inMemory();
  user(sm, 'first');
  const serialize = vi.fn(() => 'expensive');
  sm.appendMessage(fauxAssistantMessage(fauxToolCall('read', { path: 'input', get extra() { return serialize(); } })));
  for (let i = 0; i < 5000; i++) user(sm, `turn ${i}`);
  const whole = vi.spyOn(sm, 'getBranch'), lookup = vi.spyOn(sm, 'getEntry');
  const view = await open({ session: live(sm) });
  const original = view.frame();
  expect(lookup.mock.calls.length).toBeLessThan(25);
  lookup.mockClear();
  user(sm, 'late append');
  const frame = view.frame();
  expect(frame).not.toBe(original);
  expect(view.text()).toContain('turn 4999');
  expect(view.text()).toContain('late append');
  expect(view.frame()).toBe(frame);
  expect(lookup.mock.calls.length).toBeLessThan(25);
  expect(view.tui.requestRender).not.toHaveBeenCalled();
  view.key('\x1b[5~');
  expect(view.text()).not.toContain('turn 4998');
  view.key('\x1b[6~');
  expect(view.text()).toContain('turn 4999');
  view.key('\x1b[H');
  expect(view.text()).toContain('first');
  expect(serialize).not.toHaveBeenCalled();
  view.key('\x1b[C');
  expect(view.text()).toContain('? read  input ▸');
  expect(serialize).not.toHaveBeenCalled();
  view.key('\r');
  expect(view.text()).toContain('read(path="input", extra="expensive")');
  view.component.invalidate();
  expect(view.text()).toContain('? read  input ▾');
  expect(serialize).toHaveBeenCalledOnce();
  view.key('\x1b[F');
  expect(view.text()).toContain('turn 4999');
  expect(whole).not.toHaveBeenCalled();
  view.key('\x1b');
  expect(view.done).toHaveBeenCalledOnce();
});

it('follows new leaves and edits, pins the selected preview while reading and catches up on End', async () => {
  const sm = SessionManager.inMemory();
  user(sm, 'first');
  const id = user(sm, 'second');
  const view = await open({ session: live(sm) });
  expect(view.text()).toContain('Conversation  Following');
  sm.appendContextEdit(id, { content: 'revised' });
  expect(view.text()).toContain('revised');
  expect(view.text()).not.toContain('second');
  view.key('\x1b[D');
  expect(view.text()).toContain('View paused · End for latest');
  expect(view.text(20)).toContain('View paused · End');
  expect(view.text(3)).toContain('End');
  const pinned = view.frame();
  user(sm, 'third');
  expect(view.frame()).toBe(pinned);
  expect(view.text(80)).not.toContain('third');
  view.key('c');
  expect(copyToClipboard).toHaveBeenLastCalledWith('first');
  view.key('\x1b[C');
  expect(view.text()).toContain('third');
  user(sm, 'long message\n' + 'line\n'.repeat(60));
  expect(view.text()).toContain('long message');
  view.key('\x1b[B');
  const scrolled = view.frame();
  user(sm, 'fourth');
  expect(view.frame()).toBe(scrolled);
  expect(view.text()).not.toMatch(/fourth|Following/);
  view.key('\x1b[A'); // Scrolling to the top of a long preview is not a request to follow.
  expect(view.text()).toContain('long message');
  expect(view.text()).not.toContain('fourth');
  view.key('\x1b[F');
  expect(view.text()).toContain('fourth');
  user(sm, 'fifth');
  expect(view.text()).toContain('fifth');
  user(sm, 'long message\n' + 'line\n'.repeat(60));
  view.frame();
  view.key('\x1b[B');
  user(sm, 'line\n'.repeat(60) + 'last line');
  view.job.status = 'completed';
  expect(view.text(80)).toContain('paused');
  view.key('\x1b[F');
  expect(view.text(80)).toContain('last line');
});

it('shows when an empty conversation is paused and how to resume it', async () => {
  const sm = SessionManager.inMemory();
  const view = await open({ status: 'running', session: live(sm) });
  expect(view.text()).toMatch(/No messages yet\s+Esc back/);
  view.key('\x1b[H');
  expect(view.text()).toMatch(/Conversation  View paused · End for latest\s+No messages yet\s+Esc back/);
  user(sm, 'new task');
  expect(view.text()).not.toContain('new task');
  expect(view.text()).toContain('End for latest');
  view.key('\x1b[F');
  expect(view.text()).toContain('new task');
  expect(view.text()).not.toContain('paused');
});

it('sees a queued session start, requests redraws without a panel clock, and stops on close', async () => {
  const sm = SessionManager.inMemory(), off = vi.fn();
  const subscribe = vi.fn((_listener: (event: { type: string }) => void) => off);
  const view = await open({ status: 'queued' });
  expect(view.text()).toMatch(/No messages yet\s+Esc back/);
  Object.assign(view.job, { status: 'running', session: { sessionManager: sm, subscribe } });
  user(sm, 'new task');
  expect(view.text()).toContain('new task');
  expect(subscribe).toHaveBeenCalledOnce();
  const event = subscribe.mock.calls[0][0];
  event({ type: 'message_update' });
  expect(view.tui.requestRender).not.toHaveBeenCalled();
  event({ type: 'message_end' });
  sm.appendMessage(fauxAssistantMessage('new answer'));
  expect(view.tui.requestRender).toHaveBeenCalledOnce();
  expect(view.text()).toContain('new answer');
  view.key('\x1b[D');
  view.tui.requestRender.mockClear();
  event({ type: 'message_end' });
  expect(view.tui.requestRender).not.toHaveBeenCalled();
  view.component.dispose!();
  expect(off).toHaveBeenCalledOnce();
});

it('follows a stopping run until it settles, without attaching a late copy notice to the next message', async () => {
  const sm = SessionManager.inMemory();
  user(sm, 'working');
  const view = await open({ session: live(sm), settled: false });
  view.frame();
  view.key('c');
  view.job.status = 'stopped';
  view.frame();
  sm.appendMessage(fauxAssistantMessage('last output'));
  view.job.settled = true;
  expect(view.text()).toContain('last output');
  await Promise.resolve();
  expect(view.text()).not.toContain('Message copied');
});

// Drive real settlement and warm reuse, replacing only the runner's model/tool work.
async function running() {
  const { cwd, profile } = project();
  profile('reader');
  const parent = SessionManager.inMemory(cwd);
  const app = new Agents({ events: createEventBus(), appendEntry: parent.appendCustomEntry.bind(parent),
    getSettings: () => ({}), getActiveTools: () => [], getAllTools: () => [] } as unknown as ExtensionAPI);
  app.cwd = cwd;
  const ctx = { cwd, mode: 'tui', thinkingLevel: 'off', sessionManager: parent,
    isProjectTrusted: () => true } as unknown as Context;
  app.ctx = ctx;
  const root = { id: 'main', depth: 0, anchor: null };
  app.hub = { root, check: () => root, tools: () => [] } as unknown as Agents['hub'];
  const sm = SessionManager.inMemory(cwd), off = vi.fn();
  const subscribe = vi.fn((_listener: (event: { type: string }) => void) => off);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  vi.mocked(run).mockImplementationOnce(async ({ job }, task) => {
    job.session = { sessionManager: sm, subscribe } as unknown as Job['session'];
    user(sm, task);
    sm.appendMessage(fauxAssistantMessage('working'));
    entered.resolve();
    await finish.promise;
  });
  const task = { subagent_type: 'reader', description: 'read', prompt: 'question', notify: false };
  const job = app.spawn(ctx, task);
  await entered.promise;
  async function resume() {
    vi.mocked(run).mockImplementationOnce(async (_, prompt) => { user(sm, prompt); });
    const next = app.spawn(ctx, { ...task, resume: job.id, prompt: 'next invocation' });
    await next.done;
    expect(next.session).toBe(job.session);
    expect(sm.getLeafEntry()).toMatchObject({ message: { content: 'next invocation' } });
  }
  return { app, job, sm, finish: finish.resolve, resume, off, subscribe };
}

it('pins the final leaf and error at settlement with no frame before warm resume', async () => {
  const { job, sm, finish, resume } = await running();
  const view = await open(job);
  view.text();
  view.key('\x1b[D');
  const pinned = view.frame();
  sm.appendMessage(fauxAssistantMessage('last message'));
  job.error = 'provider error';
  finish();
  await job.done;
  expect(job.status).toBe('error');
  await resume();
  expect(view.frame()).toBe(pinned);
  view.key('\x1b[F');
  expect(view.text()).toMatch(/last message[\s\S]*provider error/);
  expect(view.text()).not.toContain('next invocation');
});

it('keeps watching a stopped run through late tool results, then pins it before warm reuse', async () => {
  const { app, job, sm, finish, resume, off, subscribe } = await running();
  const view = await open(job);
  view.frame();
  const release = Promise.withResolvers<void>();
  app.stop(job);
  job.abandoned = release.promise;
  finish();
  await job.done;
  expect(job).toMatchObject({ status: 'stopped', settled: true });
  expect(job.abandoned).toBeDefined();
  view.frame();
  expect(off).not.toHaveBeenCalled();
  const during = await open(job);
  during.frame();
  expect(subscribe).toHaveBeenCalledTimes(2);
  subscribe.mock.calls[0][0]({ type: 'message_end' });
  sm.appendMessage({ role: 'toolResult', timestamp: 2, toolName: 'read', toolCallId: 'tool', isError: false,
    content: [{ type: 'text', text: 'late tool result' }] });
  expect(view.tui.requestRender).toHaveBeenCalledOnce();
  expect(view.text()).toContain('✓ read ▸');
  release.resolve();
  await job.abandoned;
  await resume();
  for (const v of [view, during]) {
    v.key('\x1b[F');
    expect(v.text()).toContain('✓ read ▸');
    v.key('\r');
    expect(v.text()).toContain('late tool result');
    expect(v.text()).not.toContain('next invocation');
    v.component.dispose!();
  }
  expect(off).toHaveBeenCalledTimes(2);
});

it('shows late failures without a new leaf and keeps managerless previews readable', async () => {
  const sm = SessionManager.inMemory();
  user(sm, 'first');
  const view = await open({ session: live(sm) });
  view.frame();
  Object.assign(view.job, { status: 'error', error: 'stopped before reply' });
  expect(view.text()).toContain('stopped before reply');
  const fallback = await open({ session: { messages: [fauxAssistantMessage('available')] } as Job['session'] });
  expect(fallback.text()).toContain('available');
});

it('scrolls a bounded cell-safe viewport and copies only sanitized, unwrapped, truncated content', async () => {
  const sm = SessionManager.inMemory();
  user(sm, 'older');
  const text = '開始👨‍👩‍👧‍👦 e\u0301\x1b]52;c;SECRET\x07\x1b[31mred\x1b[0m\r\n\x00\x9b\u202e' + 'x'.repeat(2100) + 'SECRET tail';
  sm.appendMessage({ role: 'toolResult', timestamp: 1, toolName: 'read', toolCallId: '1', isError: true,
    content: [{ type: 'text', text }], details: 'SECRET' });
  const view = await open({ session: live(sm), handle: '名前\n\x1b]0;SECRET\x07' });
  view.tui.terminal.rows = 10;
  expect(view.text(32)).toContain('✗ read');
  view.key('\r');
  const initial = view.text(32);
  expect(initial).toContain('開始👨‍👩‍👧‍👦 e\u0301red');
  expect(initial).toContain('View paused · End for latest');
  expect(initial).not.toMatch(/SECRET|[\x00\x1b\x9b\u202e]/);
  view.key('\x1b[6~');
  expect(view.text(32)).not.toContain('開始');
  view.key('\x1b[5~');
  expect(view.text(32)).toBe(initial);
  view.key('\x1b[B');
  expect(view.text(32)).not.toContain('開始');
  view.key('\x1b[A');
  expect(view.text(32)).toBe(initial);
  view.key('c');
  await Promise.resolve();
  expect(view.text(32)).toContain('Copied shortened message');
  const copied = vi.mocked(copyToClipboard).mock.calls[0][0];
  expect(copied).toContain('開始👨‍👩‍👧‍👦 e\u0301red\n');
  expect(copied).toContain('x'.repeat(1800));
  expect(copied).toContain('characters truncated]');
  expect(copied).not.toMatch(/SECRET|older|[\x00\x1b\x9b\u202e]/);
  for (const width of [1, 3, 10, 21, 43, 74]) {
    expect(view.frame(width).length).toBeLessThanOrEqual(10);
    expect(view.frame(width).every(row => visibleWidth(row) <= width)).toBe(true);
  }
  for (const height of [1, 2, 4, 8, 24]) {
    view.tui.terminal.rows = height;
    expect(view.frame(74).length).toBeLessThanOrEqual(height);
  }
  view.key('\x1b[D');
  expect(view.text()).toContain('older');
  view.key('c');
  expect(copyToClipboard).toHaveBeenLastCalledWith('older');
});

it('bounds giant previews and suppresses late clipboard callbacks after disposal', async () => {
  const view = await open({ result: 'a'.repeat(1_000_000) + 'SECRET tail' });
  expect(view.text()).not.toContain('SECRET');
  view.key('\x1b[F');
  expect(view.text()).toContain('preview truncated');
  vi.mocked(copyToClipboard).mockRejectedValueOnce(Error('SECRET'));
  view.key('c');
  view.component.dispose!();
  await Promise.resolve();
  expect(copyToClipboard).toHaveBeenCalledOnce();
  expect(vi.mocked(copyToClipboard).mock.calls[0][0].length).toBeLessThan(17000);
  expect(view.tui.requestRender).toHaveBeenCalledOnce(); // End only
});

it('does not reintroduce deleted content through a stale job result', async () => {
  const sm = SessionManager.inMemory();
  sm.appendContextEdit(user(sm, 'deleted'), null);
  const view = await open({ session: live(sm), result: 'deleted' });
  expect(view.text()).toContain('No visible messages');
  expect(view.text()).not.toContain('deleted');
  view.key('c');
  expect(copyToClipboard).not.toHaveBeenCalled();
});

it('keeps errors and standalone results readable and bounds the non-TUI fallback', async () => {
  const view = await open({ error: 'failed\x1b[0m', result: 'partial' });
  expect(view.text()).toMatch(/partial[\s\S]*failed/);
  const sm = SessionManager.inMemory();
  for (let i = 0; i < 500; i++) user(sm, `question ${i}`);
  const fallback = await open({ session: live(sm), error: 'failed\x00' }, 'rpc');
  expect(fallback.custom).not.toHaveBeenCalled();
  const [title, body] = fallback.editor.mock.calls[0];
  expect(title).toContain('long tool results truncated');
  expect(body).toMatch(/Earlier messages omitted[\s\S]*question 498[\s\S]*question 499[\s\S]*failed/);
  expect(body).not.toMatch(/question 0|\x00/);
});
