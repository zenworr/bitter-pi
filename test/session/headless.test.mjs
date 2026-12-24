import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const repo = resolve(import.meta.dirname, '../..');
const pkg = join(repo, 'node_modules/@earendil-works/pi-coding-agent');
const cli = join(pkg, JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).bin.pi);
const prompt = 'Compact and finish.';
const final = 'COMPACT_FINAL_42';
const revised = 'REVISED_FINAL_43';
const roles = entries => entries.map(e => e.message?.role ?? e.type);

async function runPi(t, { rpc = false, json = false, short = false, repeat = false, scenario = '', providerFirst = false }) {
  const home = mkdtempSync(join(tmpdir(), 'bitter-session-headless-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agentDir = join(home, 'agent');
  mkdirSync(agentDir);
  // One token forces a split before the assistant's tool call. Keeping the entire
  // turn instead makes Pi itself reject compaction before calling the summary hook.
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    quietStartup: true, cacheWarming: 'off', retry: { enabled: false },
    compaction: { keepRecentTokens: short ? 20000 : 1 },
  }));
  const extensions = [join(repo, 'extensions/session.ts'), join(import.meta.dirname, 'fixtures/headless-provider.ts')];
  if (providerFirst) extensions.reverse();
  const mode = rpc ? ['--mode', 'rpc'] : [...(json ? ['--mode', 'json'] : []), '-p', prompt];
  const child = spawn(process.execPath, [
    cli, '-ne', '--no-mcp', '-ns', '-np', '-nc', '--no-session',
    ...extensions.flatMap(path => ['-e', path]),
    '--provider', 'faux', '--model', 'faux-1', ...mode,
  ], {
    cwd: home, timeout: 25000, killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1',
      PI_CODING_AGENT_SESSION_DIR: join(home, 'sessions'), XDG_CONFIG_HOME: join(home, 'config'),
      XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'),
      BITTER_BROWSER_SOCKET: join(home, 'no-browser'), BITTER_COMPUTER_SOCKET: join(home, 'no-computer'),
      HEADLESS_REPEAT: repeat ? '1' : '0', HEADLESS_SCENARIO: scenario,
    },
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const send = command => child.stdin.write(JSON.stringify(command) + '\n');
  if (rpc) send({ type: 'prompt', message: prompt });
  else child.stdin.end();

  const output = [];
  let settled = 0;
  try {
    for await (const line of lines) {
      if (!rpc) { output.push(json ? JSON.parse(line) : line); continue; }
      const event = JSON.parse(line);
      output.push(event);
      if (event.type === 'extension_error') assert.fail(event.error);
      if (scenario === 'queue' && event.type === 'compaction_start') send({ type: 'steer', message: 'Changed my mind.' });
      if (event.type === 'agent_settled' && ++settled === 2) send({ type: 'get_state' });
      if (event.type === 'response') {
        assert.ok(event.success, event.error);
        if (event.command === 'get_state') child.stdin.end();
      }
    }
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  }
  const [code, signal] = await closed;
  assert.equal(code, 0, stderr || `Pi exited with ${signal} after ${settled} settled runs`);
  assert.doesNotMatch(stderr, /Extension error|Unhandled|ERR_/i);
  if (rpc) {
    assert.equal(settled, 2);
    const compactions = output.filter(e => e.type === 'compaction_end');
    assert.equal(compactions.length, 1);
    assert.equal(compactions[0].reason, 'manual');
    assert.equal(compactions[0].aborted, false);
    const state = output.find(e => e.command === 'get_state').data;
    assert.equal(state.isStreaming, false);
    assert.equal(state.isCompacting, false);
    assert.equal(state.pendingMessageCount, 0);
    const replies = output.filter(e => e.type === 'message_end' && e.message.role === 'assistant');
    assert.equal(replies.length, 2);
    assert.equal(replies[1].message.content[0].text, final);
  }
  return { output, ...JSON.parse(readFileSync(join(home, 'report.json'), 'utf8')) };
}

for (const rpc of [false, true]) {
  for (const short of [false, true]) {
    const outcome = short ? 'short-session failure' : 'hook compaction';
    test(`pi ${rpc ? '--mode rpc' : '-p'}: compact continues once after ${outcome}`, async t => {
      const { output, reason, calls, continuation, failures, entries } = await runPi(t, { rpc, short });
      if (!rpc) assert.deepEqual(output, [final]);
      assert.equal(reason, 'quit');
      assert.equal(calls, 2);
      assert.deepEqual(roles(entries), [
        'user', 'assistant', 'toolResult', ...(short ? [] : ['compaction']), 'custom_message', 'assistant',
      ]);
      assert.equal(entries[2].message.toolName, 'compact');
      assert.equal(entries[2].message.isError, false);
      assert.equal(continuation, entries.at(-2).content);
      if (short) {
        assert.equal(failures.length, 1);
        assert.equal(failures[0].aborted, false);
        assert.match(failures[0].errorMessage, /session too small/i);
        assert.match(continuation, /session too small/i);
      } else {
        assert.deepEqual(failures, []);
        assert.equal(entries[3].fromHook, true);
        assert.equal(entries[3].summary, 'Headless fixture summary 1');
        assert.match(continuation, /compacted/i);
      }
    });
  }
}

test('pi -p: waits for a delayed final answer after two consecutive compact calls', async t => {
  const { output, reason, calls, continuation, failures, entries } = await runPi(t, { repeat: true });
  assert.equal(reason, 'quit');
  assert.deepEqual(failures, []);
  assert.deepEqual(entries.filter(e => e.type === 'compaction').map(e => e.summary), [
    'Headless fixture summary 1', 'Headless fixture summary 2',
  ]);
  assert.deepEqual({ calls, output }, { calls: 3, output: [final] });
  assert.match(continuation, /compacted/i);
  const cycle = ['assistant', 'toolResult', 'compaction', 'custom_message'];
  assert.deepEqual(roles(entries), ['user', ...cycle, ...cycle, 'assistant']);
  assert.equal(entries.at(-1).message.content[0].text, final);
});

const texts = output => output.filter(e => e.type === 'message_end' && e.message.role === 'assistant')
  .map(e => e.message.content.find(block => block.type === 'text')?.text).filter(Boolean);

// Exercise both extension orders across the two CLI formats.
for (const json of [false, true]) {
  const mode = json ? '--mode json' : '-p';
  test(`pi ${mode}: waits for input superseding a second cut`, async t => {
    const { output, calls, continuation, outcomes, entries } = await runPi(t, {
      json, providerFirst: json, repeat: true, scenario: 'supersede',
    });
    assert.deepEqual(json ? texts(output) : output, [final]);
    assert.equal(calls, 3);
    assert.equal(continuation, 'Changed my mind.');
    assert.deepEqual(outcomes, ['success', 'cancelled']);
    const cycle = ['assistant', 'toolResult', 'compaction'];
    assert.deepEqual(roles(entries), ['user', ...cycle, 'custom_message', ...cycle, 'user', 'assistant']);
  });

  test(`pi ${mode}: waits for a revision requested as the resumed run settles`, async t => {
    const { output, calls, continuation, outcomes, entries } = await runPi(t, {
      json, providerFirst: json, scenario: 'revise',
    });
    assert.deepEqual(json ? texts(output) : output, json ? [final, revised] : [revised]);
    assert.equal(calls, 3);
    assert.equal(continuation, 'Please revise.');
    assert.deepEqual(outcomes, ['success']);
    assert.deepEqual(roles(entries), [
      'user', 'assistant', 'toolResult', 'compaction', 'custom_message', 'assistant', 'user', 'assistant',
    ]);
  });
}

test('pi --mode rpc: delivers steering accepted during a requested compaction', async t => {
  const { output, calls, continuation, outcomes, entries } = await runPi(t, { rpc: true, scenario: 'queue' });
  assert.equal(output.find(e => e.command === 'steer').data.disposition, 'queued');
  assert.equal(calls, 2);
  assert.equal(continuation, 'Changed my mind.');
  assert.deepEqual(outcomes, ['success']);
  assert.deepEqual(roles(entries), ['user', 'assistant', 'toolResult', 'compaction', 'custom_message', 'user', 'assistant']);
});

test('pi -p: a command collision after settlement dispatch never becomes user input', async t => {
  const { entries, calls, outcomes } = await runPi(t, { scenario: 'collide' });
  assert.deepEqual(roles(entries), ['user', 'assistant', 'toolResult', 'compaction']);
  assert.equal(calls, 1);
  assert.deepEqual(outcomes, ['cancelled']);
});

test('pi -p: an extension refusing the cut stops the conversation', async t => {
  const { output, calls, entries, outcomes, failures } = await runPi(t, { scenario: 'refuse' });
  // Pi currently exits 0 without a final answer. Session must not override the refusal.
  assert.deepEqual(output, []);
  assert.equal(calls, 1);
  assert.deepEqual(roles(entries), ['user', 'assistant', 'toolResult']);
  assert.deepEqual(outcomes, ['cancelled']);
  assert.deepEqual(failures.map(f => f.aborted), [true]);
});
