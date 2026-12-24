import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CURRENT_SESSION_VERSION, SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { collect, project, runAgent, runPrintMode, start } from './helpers/print-mode-runner.ts';
import type { RecordData } from '../../src/agents/types.ts';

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
  expect(header.version).toBe(CURRENT_SESSION_VERSION);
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

  // Pi upgrades the entries in memory, leaving the v2 source untouched.
  const rows = tail.trim().split('\n').map(row => JSON.parse(row));
  const user = rows.findIndex(e => e.message?.role === 'user');
  rows.splice(user, 0, { type: 'message', timestamp: rows[user].timestamp, id: 'legacy', parentId: rows[user].parentId,
    message: { role: 'hookMessage', customType: 'note', content: 'legacy note', display: true, timestamp: 1 } });
  rows[user + 1].parentId = 'legacy';
  const v2 = [{ ...header, version: 2 }, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(file, v2);
  expect(await runAgent(parent, { ...args, resume: id })).toMatchObject({ state: 'completed', result: 'ok' });
  expect(readFileSync(file, 'utf8')).toBe(v2);
  const latest = parent.sessionManager.getBranch().flatMap(e => e.type === 'custom' && e.customType === 'subagents:record'
    ? [(e.data as RecordData).sessionFile] : []).at(-1)!;
  const upgraded = SessionManager.open(latest);
  expect(upgraded.getHeader()?.version).toBe(CURRENT_SESSION_VERSION);
  expect(upgraded.getSessionId()).not.toBe(header.id);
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

it('SDK child binds extensions to a private copy with its own session ID and stable readers', async () => {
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
  const good = join(cwd, 'authorized.ts');
  writeFileSync(good, bind + `});`);
  workspace.extensions(good);
  const retry = await launch(id);
  expect(retry.result, retry.result.error).toMatchObject({ state: 'completed', result: 'ok' });
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(retry.saved.sessionFile).not.toBe(file);
  const child = SessionManager.open(retry.saved.sessionFile!);
  expect(child.getSessionId()).not.toBe(SessionManager.open(file).getSessionId());
  expect(child.getBranch().filter(e => e.type === 'custom' && e.customType === 'setup'))
    .toMatchObject([{ data: [retry.saved.sessionFile, child.getSessionId()] }]);
  const end = child.getBranch().find(e => e.type === 'custom' && e.customType === 'end');
  expect(end).toMatchObject({ data: { leaf: end?.parentId, stable: true } });
  expect(child.getLeafId()).toBe(retry.saved.sessionLeaf);

  const late = join(cwd, 'late.ts');
  const charge = { type: 'usage', kind: 'cache_warm', id: 'later', parentId: child.getLeafId(), timestamp: new Date().toISOString(),
    provider: 'faux', model: 'faux-1', usage };
  writeFileSync(late, `import { appendFileSync } from 'node:fs';
    export default pi => pi.on('session_start', () => appendFileSync(${JSON.stringify(retry.saved.sessionFile)}, ${JSON.stringify(JSON.stringify(charge) + '\n')}));`);
  workspace.extensions(late);
  const fork = await launch(id, true);
  expect(fork.result, fork.result.error).toMatchObject({ state: 'completed' });
  expect(SessionManager.open(retry.saved.sessionFile!).getLeafId()).toBe('later');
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
  expect(result.error).not.toContain('1.10.0');
  expect(requests).toBe(1); // parent only
});

const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
