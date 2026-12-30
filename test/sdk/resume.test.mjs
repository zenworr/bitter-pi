import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createLsToolDefinition, createReadToolDefinition, SessionManager } from '@earendil-works/pi-coding-agent';
import { call, launch, open, wait, workspace } from './fixture.mjs';

// Each binding has its own identity, even when two sessions select the same name.
function host(label, reads) {
  let serial = 0;
  return cwd => {
    const marker = `${label}:${++serial}`;
    return [createReadToolDefinition(cwd, { operations: {
      async access() {},
      async readFile() { reads.push(marker); return Buffer.from(marker); },
    } }), createLsToolDefinition(cwd)];
  };
}

function deselect(session, name) {
  session.setActiveToolsByName(session.getActiveToolNames().filter(n => n !== name));
  assert.ok(!session.getActiveToolNames().includes(name));
}

async function answer(root) {
  const text = await root.prompt();
  const [child] = JSON.parse(text).results;
  assert.equal(child.state, 'completed', text);
  return child.result;
}

test('a queued agent inherits the active built-ins at acceptance, not at registration or admission', { timeout: 30000 }, async t => {
  const slot = Promise.withResolvers();
  t.signal.addEventListener('abort', () => slot.resolve('aborted'));
  const reads = [];
  let blocker, queued;
  const root = await open(t, {
    cwd: workspace(), profiles: { blocker: {}, leaf: {} }, settings: { maxConcurrent: 1 },
    builtins: host('queue', reads), selected: ['read', 'ls'],
    respond({ stage, tools, results }) {
      if (stage === 'blocker') return slot.promise;
      if (stage === 'leaf') {
        assert.ok(!root.session.getActiveToolNames().includes('read'));
        assert.ok(tools.includes('read') && !tools.includes('ls'));
        return results.read ?? call('read', { path: 'marker' });
      }
      if (!results.agent_run) return call('agent_run', launch('blocker'));
      if (!blocker) {
        blocker = JSON.parse(results.agent_run);
        deselect(root.session, 'ls');
        return call('agent_run', launch('leaf'));
      }
      if (results.wait) return results.wait;
      queued = JSON.parse(results.agent_run);
      deselect(root.session, 'read');
      slot.resolve('released');
      return wait(results.agent_run);
    },
  });
  const result = await answer(root);
  assert.equal(blocker.state, 'running');
  assert.equal(queued.state, 'queued');
  assert.deepEqual(queued.builtins, ['read']);
  assert.match(result, /^queue:/);
  assert.deepEqual(reads, [result]);
});

test('warm resume keeps the original reader; cold resume rebinds and reports changed built-ins', async t => {
  const cwd = workspace(), dir = join(cwd, 'sessions');
  const reads = [], receipts = [];
  let resume;
  const start = (sessionManager, label, selected) => open(t, {
    cwd, sessionManager, settings: { rememberAgents: true }, builtins: host(label, reads), selected,
    respond({ stage, messages, tools, results }) {
      // Both transcripts retain previous tool results. Only act on this turn's result.
      const last = messages.findLast(m => m.role === 'user' || m.role === 'toolResult');
      if (stage === 'leaf') {
        assert.ok(tools.includes('read'));
        assert.equal(tools.includes('ls'), selected.includes('ls'));
        const history = messages.filter(m => m.role === 'toolResult' && m.toolName === 'read');
        assert.equal(history.length, reads.length, 'the resumed child must retain its prior turns');
        return last.toolName === 'read' ? results.read : call('read', { path: 'marker' });
      }
      if (last.toolName === 'wait') return results.wait;
      if (last.toolName === 'agent_run') {
        receipts.push(JSON.parse(results.agent_run));
        return wait(results.agent_run);
      }
      return call('agent_run', launch('leaf', { resume }));
    },
  });
  const root = await start(SessionManager.create(cwd, dir), 'original', ['read', 'ls']);
  const first = await answer(root);
  assert.match(first, /^original:/);
  resume = receipts[0].id;
  deselect(root.session, 'ls');
  deselect(root.session, 'read');
  assert.equal(await answer(root), first);
  assert.deepEqual(receipts[1].builtins.toSorted(), ['ls', 'read']);
  assert.equal(receipts[1].previousBuiltins, undefined);
  const file = root.session.sessionFile;
  await root.close();

  const reopened = await start(SessionManager.open(file, dir), 'reopened', ['read']);
  const cold = await answer(reopened);
  assert.match(cold, /^reopened:/);
  assert.deepEqual(reads, [first, first, cold]);
  assert.deepEqual(receipts.map(r => [r.id, r.invocation]), [[resume, 1], [resume, 2], [resume, 3]]);
  assert.deepEqual(receipts[2].previousBuiltins.toSorted(), ['ls', 'read']);
  assert.deepEqual(receipts[2].builtins, ['read']);
});
