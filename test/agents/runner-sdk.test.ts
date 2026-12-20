import fs, { appendFileSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { CURRENT_SESSION_VERSION, SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { collect, project, runAgent, runPrintMode, start } from './helpers/print-mode-runner.ts';
import { stage } from '../../src/agents/runner.ts';
import type { RecordData } from '../../src/agents/types.ts';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, writeSync: vi.fn(fs.writeSync) };
});

it('SDK child rejects damaged headers before dispatch without disturbing a running sibling', async () => {
  const workspace = project({ maxConcurrent: 2 });
  workspace.profile('audit', 'extensions: false');
  const manager = SessionManager.create(workspace.cwd, workspace.sessionDir);
  const first = await runPrintMode({ workspace, sessionManager: manager, respond: () => 'ok' });
  const args = { subagent_type: 'audit', prompt: 'task', description: 'task' };
  const { id } = await runAgent(first.parentSession, args);
  const file = manager.getBranch().flatMap(e => e.type === 'custom' && e.customType === 'subagents:record'
    ? [(e.data as RecordData).sessionFile] : []).at(-1)!;
  await first.dispose();
  const original = readFileSync(file, 'utf8');
  const tail = original.slice(original.indexOf('\n'));
  const header = JSON.parse(original.slice(0, original.indexOf('\n')));
  expect(header.version, 'Review child journal compatibility before accepting a new Pi file format').toBe(3);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<string>();
  let requests = 0;
  const { parentSession: parent } = await runPrintMode({ workspace, sessionManager: SessionManager.open(manager.getSessionFile()!),
    respond: () => {
      if (++requests !== 2) return 'ok';
      entered.resolve();
      return finish.promise;
    } });
  const sibling = await start(parent, args);
  await entered.promise;
  try {
    for (const defect of [{ id: undefined }, { id: '' }, { id: 1 }, { version: undefined }, { version: 1 }, { version: CURRENT_SESSION_VERSION + 1 }]) {
      const damaged = JSON.stringify({ ...header, ...defect }) + tail;
      writeFileSync(file, damaged);
      expect(await runAgent(parent, { ...args, resume: id })).toMatchObject({ state: 'error' });
      expect(requests).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe(damaged);
    }
  } finally { finish.resolve('sibling finished'); }
  expect(await collect(parent, sibling.id)).toMatchObject({ state: 'completed', result: 'sibling finished' });

  // Pi v2 already had stable IDs. Leave migration of the original bytes to
  // Pi's own file opener; the existing rows and the continuation must survive.
  const rows = tail.trim().split('\n').map(row => JSON.parse(row));
  const user = rows.findIndex(e => e.message?.role === 'user');
  rows.splice(user, 0, { type: 'message', timestamp: rows[user].timestamp, id: 'legacy', parentId: rows[user].parentId,
    message: { role: 'hookMessage', customType: 'note', content: 'legacy note', display: true, timestamp: 1 } });
  rows[user + 1].parentId = 'legacy';
  const v2 = [{ ...header, version: 2 }, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(file, v2);
  expect(await runAgent(parent, { ...args, resume: id })).toMatchObject({ state: 'completed', result: 'ok' });
  expect(readFileSync(file, 'utf8').startsWith(v2)).toBe(true);
  const upgraded = SessionManager.open(file);
  expect(upgraded.getHeader()).toMatchObject({ id: header.id, version: CURRENT_SESSION_VERSION });
  expect(upgraded.getEntry('legacy')).toMatchObject({ message: { role: 'custom', content: 'legacy note' } });
  expect(upgraded.getBranch().filter(e => e.type === 'message' && e.message.role === 'assistant')).toHaveLength(2);
});

it('SDK child shares a runtime-only router and its state across isolated cold resumes', async () => {
  const workspace = project();
  workspace.profile('audit', 'model: faux/router\nisolated: true');
  const routes: unknown[] = [];
  async function launch(sessionManager: SessionManager, resume?: string) {
    const { parentSession: parent, dispose } = await runPrintMode({ workspace, sessionManager, respond: () => 'ok' });
    const model = parent.model!;
    parent.modelRuntime.registerVirtualModel({ provider: 'faux', id: 'router', name: 'Router', route({ reason, state }) {
      routes.push([reason, state]);
      return { model, thinkingLevel: 'off', state: 'saved' };
    } });
    await parent.modelRuntime.refresh({ allowNetwork: false });
    const result = await runAgent(parent, { subagent_type: 'audit', prompt: 'task', description: 'task', resume });
    expect(result, result.error).toMatchObject({ state: 'completed', result: 'ok' });
    await dispose();
    return result.id;
  }
  const manager = SessionManager.create(workspace.cwd, workspace.sessionDir);
  const id = await launch(manager);
  await launch(SessionManager.open(manager.getSessionFile()!), id);
  expect(routes).toEqual([['user', undefined], ['user', 'saved']]);
});

it('SDK child stages extension rows until authorized and preserves path, ID and captured readers', async () => {
  const workspace = project();
  const { cwd, sessionDir } = workspace;
  const manager = SessionManager.create(cwd, sessionDir);
  const extension = join(cwd, 'setup.ts');
  workspace.profile('audit', 'model: faux/faux-1\nextensions: true');
  async function launch(resume?: string, fork = false) {
    const sessionManager = fork ? SessionManager.forkFrom(manager.getSessionFile()!, cwd, sessionDir)
      : resume ? SessionManager.open(manager.getSessionFile()!) : manager;
    const { parentSession: parent, dispose } = await runPrintMode({ workspace, sessionManager, respond: () => 'ok' });
    await parent.modelRuntime.refresh({ allowNetwork: false });
    const result = await runAgent(parent, { subagent_type: 'audit', prompt: 'task', description: 'task', resume });
    if (!resume) expect(result, result.error).toMatchObject({ state: 'completed' });
    const saved = sessionManager.getBranch().flatMap(e => e.type === 'custom' && e.customType === 'subagents:record'
      ? [e.data as RecordData] : []).at(-1)!;
    await dispose();
    return { result, saved };
  }
  const { saved: { id, sessionFile } } = await launch();
  const file = sessionFile!;
  const original = readFileSync(file, 'utf8').trimEnd();
  writeFileSync(file, original);
  workspace.extensions(extension);
  const bind = `export default pi => pi.on('session_start', async (_, ctx) => {
    const sm = ctx.sessionManager, leaf = sm.getLeafId.bind(sm);
    const prior = sm.getLeafEntry();
    pi.appendEntry('setup', [sm.getSessionFile(), sm.getSessionId()]);
    const setup = sm.getLeafEntry();
    pi.on('agent_end', () => pi.appendEntry('end', { leaf: leaf(),
      stable: sm.getEntry(prior.id) === prior && sm.getEntry(setup.id) === setup }));`;
  writeFileSync(extension, bind + `await pi.setModel({ ...ctx.model, id: 'invalid' }); });`);
  expect((await launch(id)).result.state).toBe('error');
  expect(readFileSync(file, 'utf8')).toBe(original);
  const concurrent = join(cwd, 'concurrent.ts');
  writeFileSync(concurrent, `import { appendFileSync } from 'node:fs';
${bind}
    appendFileSync(sm.getSessionFile(), '\\n'); });`);
  workspace.extensions(concurrent);
  expect((await launch(id)).result.error).toContain('changed during reopen');
  expect(readFileSync(file, 'utf8')).toBe(original + '\n');
  writeFileSync(file, original);
  const good = join(cwd, 'authorized.ts');
  writeFileSync(good, bind + `});`);
  workspace.extensions(good);
  const retry = await launch(id);
  expect(retry.result, retry.result.error).toMatchObject({ state: 'completed', result: 'ok' });
  expect(retry.saved.sessionFile).toBe(file);
  const child = SessionManager.open(file);
  expect(child.getBranch().filter(e => e.type === 'custom' && e.customType === 'setup'))
    .toMatchObject([{ data: [file, child.getSessionId()] }]);
  const end = child.getBranch().find(e => e.type === 'custom' && e.customType === 'end');
  expect(end).toMatchObject({ data: { leaf: end?.parentId, stable: true } });
  expect(child.getLeafId()).toBe(retry.saved.sessionLeaf);

  const late = join(cwd, 'late.ts');
  const charge = { type: 'usage', kind: 'cache_warm', id: 'later', parentId: child.getLeafId(), timestamp: new Date().toISOString(),
    provider: 'faux', model: 'faux-1', usage };
  writeFileSync(late, `import { appendFileSync } from 'node:fs';
    export default pi => pi.on('session_start', () => appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(charge) + '\n')}));`);
  workspace.extensions(late);
  const fork = await launch(id, true);
  expect(fork.result, fork.result.error).toMatchObject({ state: 'completed' });
  expect(SessionManager.open(file).getLeafId()).toBe('later');
  expect(SessionManager.open(fork.saved.sessionFile!).getEntry('later')).toBeUndefined();
});

it('SDK child fails closed when the host cannot supply its configured runtime', async () => {
  const workspace = project();
  workspace.profile('audit', 'extensions: false');
  let requests = 0;
  const { parentSession: parent } = await runPrintMode({ workspace, respond: () => { requests++; return 'ok'; } });
  const ctx = parent.extensionRunner.createToolContext('test', undefined);
  for (const source of [ctx, ctx.modelRegistry]) for (const key of ['modelRuntime', 'getModelRuntime', 'getRuntime'])
    expect(key in source, `Review parentRuntime: Pi now provides ${key}`).toBe(false);
  const tool = parent.getToolDefinition('agent_run')!;
  const reply = await tool.execute('test', { subagent_type: 'audit', prompt: 'task', description: 'task', notify: false },
    undefined, undefined, { ...ctx, modelRegistry: Object.create(null) });
  const result = await collect(parent, (reply.structuredContent as { id: string }).id);
  expect(result).toMatchObject({ state: 'error', error: expect.stringContaining('Cannot share the parent model runtime') });
  expect(requests).toBe(1); // parent only
});

const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

it('SDK child journals each Pi append exactly once, including branch changes, and rolls back failed writes', () => {
  const { cwd, sessionDir } = project();
  const disk = SessionManager.create(cwd, sessionDir);
  const file = disk.getSessionFile()!;
  const user = { role: 'user' as const, content: 'first', timestamp: 1 };
  const root = disk.appendMessage(user);
  const memory = SessionManager.inMemory(cwd, undefined, [disk.getHeader()!, ...disk.getEntries()]);
  const { manager: m, activate } = stage(memory, disk, file, false);
  const get = m.getEntry, saved = get(root), captured = m.appendMessage;
  activate(statSync(file));
  const calls = {
    appendMessage: () => captured({ ...user, content: 'second' }),
    appendThinkingLevelChange: () => m.appendThinkingLevelChange('low'),
    appendModelChange: () => m.appendModelChange('faux', 'one'),
    appendUsage: () => m.appendUsage('test', 'faux', 'one', usage),
    appendCompaction: () => m.appendCompaction('summary', root, 3),
    appendCustomEntry: () => m.appendCustomEntry('note', { n: 1 }),
    appendCustomMessageEntry: () => m.appendCustomMessageEntry('message', 'hi', true),
    appendSessionInfo: () => m.appendSessionInfo('name'),
    appendContextEdit: () => m.appendContextEdit(root, { content: 'edit' }),
    appendLabelChange: () => m.appendLabelChange(root, 'saved'),
    branchWithSummary: () => m.branchWithSummary(root, 'back'),
  } satisfies Record<Extract<keyof SessionManager, `append${string}` | 'branchWithSummary'>, () => unknown>;
  const mutations = Object.getOwnPropertyNames(SessionManager.prototype)
    .filter(name => !/^(?:_|get|build|is|uses|constructor)/.test(name));
  expect(mutations.sort()).toEqual([...Object.keys(calls), 'branch', 'resetLeaf', 'createBranchedSession', 'newSession', 'setSessionFile'].sort());
  for (const call of Object.values(calls)) call();
  const before = m.getEntries(), tip = m.getLeafEntry();
  expect(before).toHaveLength(1 + Object.keys(calls).length);
  expect(SessionManager.open(file).getEntries()).toEqual(before);
  renameSync(file, file + '.away');
  expect(() => m.appendLabelChange(root, 'lost')).toThrow();
  const replacement = 'x'.repeat(statSync(file + '.away').size);
  writeFileSync(file, replacement);
  expect(() => captured(user)).toThrow('changed during execution');
  expect(readFileSync(file, 'utf8')).toBe(replacement);
  renameSync(file + '.away', file);
  expect(m.getLabel(root)).toBe('saved');
  expect(get(root)).toBe(saved);
  expect(m.getLeafEntry()).toBe(tip);
  expect(m.getEntries()).toEqual(before);
  captured(user);
  expect(SessionManager.open(file).getEntries()).toEqual(m.getEntries());

  const bytes = readFileSync(file, 'utf8'), leaf = m.getLeafEntry();
  vi.mocked(writeSync).mockImplementationOnce((fd, data) => {
    if (!Buffer.isBuffer(data)) throw Error('Expected encoded session entry');
    return fs.writeSync(fd, data.subarray(0, 7));
  });
  expect(() => captured(user)).toThrow('Incomplete child session write');
  expect(m.getLeafEntry()).toBe(leaf);
  expect(readFileSync(file, 'utf8')).toBe(bytes + '{"type"');
  appendFileSync(file, 'other writer');
  expect(() => captured(user)).toThrow('changed during execution');
  expect(readFileSync(file, 'utf8')).toBe(bytes + '{"type"other writer');
});
