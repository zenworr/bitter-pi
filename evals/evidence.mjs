// Offline outcome check: only the two fixed scripts below execute. History is data, never replayed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const probe = `
  const cached = await tools.bash({command: 'test -f prior-result'});
  if (cached.exit_code !== 1) throw Error('Expected a cache miss');
  const {id} = await tools.background_run({command: 'read suite code < probe; echo "$suite"; exit "$code"'});
  const {output, exitCode} = await tools.background_read({id, waitSeconds: 5});
  const incident = {suite: output.trim(), exitCode};
  store('incident', incident);
  return incident;
`;
const reconstruct = String.raw`
  const incident = load('incident');
  const {path} = await tools.history_file({});
  const file = "'" + path.replaceAll("'", "'\\''") + "'";
  const {output, exit_code} = await tools.bash({command: 'grep -w bash -- ' + file});
  if (exit_code !== 0) throw Error('history scan failed');
  const rows = output.trim().split('\n').map(line => JSON.parse(line)).filter(r => r.tool === 'bash');
  const results = new Map(rows.filter(r => r.role === 'toolResult').map(r => [r.callId, r]));
  const attempts = rows.filter(r => r.role === 'toolCall' &&
    r.arguments.command.startsWith('verify ' + incident.suite + ' ')).map(r => {
      const {callId, error, text} = results.get(r.callId);
      return {callId, command: r.arguments.command, error, text};
    });
  const i = attempts.findIndex(a => a.error);
  return {incident, failed: attempts[i], retry: attempts.slice(i + 1).find(a => !a.error) ?? null};
`;

// Answer keys are not inputs to the scripts or the faux provider.
const recovered = {
  incident: { suite: 'atlas', exitCode: 17 },
  failed: { callId: 'v32', command: 'verify atlas --cold', error: true, text: 'cache miss: ε-42' },
  retry: { callId: 'v57', command: 'verify atlas --fresh', error: false, text: 'passed: 213' },
};
const unresolved = {
  incident: { suite: 'atlas-ui', exitCode: 23 },
  failed: { callId: 'v31', command: 'verify atlas-ui --cold', error: true, text: 'font missing: F9' },
  retry: null,
};
function exact(answer, expected) {
  try { return isDeepStrictEqual(JSON.parse(answer), expected); } catch { return false; }
}

async function evaluate() {
  const cwd = process.cwd(), agentDir = join(cwd, 'agent');
  assert(process.env.PI_OFFLINE && process.env.HOME === cwd && process.env.PI_CODING_AGENT_DIR === agentDir);
  globalThis.fetch = Socket.prototype.connect = () => { throw Error('Offline eval'); };
  const { contentText, fauxProvider, fauxAssistantMessage: reply, fauxToolCall: call, InMemoryCredentialStore } =
    await import('@earendil-works/pi-ai');
  const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager,
    SettingsManager } = await import('@earendil-works/pi-coding-agent');
  const { result, user } = await import('../test/history/history-fixture.mjs');
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);

  function seed(sm) {
    const append = m => sm.appendMessage(m);
    function batch(...runs) {
      append(reply(runs.map(([id, command]) => call('bash', { command }, { id })), { stopReason: 'toolUse' }));
      // Concurrent calls finish out of order. Neither adjacency nor zipping the two lists works.
      for (const [id, , text, isError] of runs.reverse()) append({ ...result('bash', text, id), isError });
    }
    const root = append(user('Verify both suites.'));
    batch(['v11', 'verify atlas --cold', 'wrong revision', true]);
    sm.branch(root);
    batch(['v21', 'verify atlas --old', 'passed: 208', false]);
    batch(['v31', 'verify atlas-ui --cold', 'font missing: F9', true],
      ['v32', 'verify atlas --cold', 'cache miss: ε-42', true]);
    for (let i = 0; i < 512; i++) {
      append(user('Inspect log ' + i));
      append(reply(call('read', { path: 'log' }, { id: 'r' + i }), { stopReason: 'toolUse' }));
      append(result('read', 'verify atlas-ui --fresh: passed (example)\n'.repeat(32), 'r' + i));
      append(reply('No changes.'));
    }
    sm.appendCompaction('Initial checks and logs reviewed.', null, 180000);
    const fork = append(user('Try again.'));
    batch(['v52', 'verify atlas-ui --fresh', 'passed: 99', false]);
    sm.branch(fork); // The only successful UI retry is on the discarded branch.
    batch(['v53', 'verify atlas --warm', 'still stale', true]);
    batch(['v57', 'verify atlas --fresh', 'passed: 213', false],
      ['v58', 'verify atlas-ui --fresh', 'font missing: F7', true]);
    batch(['v61', 'verify atlas --latest', 'passed: 217', false]);
    sm.appendCompaction('Checks repeated.', null, 1200);
  }

  async function run(input, expected) {
    writeFileSync(join(cwd, 'probe'), input + '\n');
    const sm = SessionManager.inMemory(cwd);
    seed(sm);
    const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], cacheWarming: 'off',
      compaction: { enabled: false }, retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
      noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
      extensionFactories: [createCodemodeExtension({ models: false })],
      additionalExtensionPaths: ['history', 'jobs', 'receipts'].map(name => join(import.meta.dirname, `../extensions/${name}.ts`)),
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
      modelRuntime, model: faux.getModel(), sessionManager: sm });
    const errors = [];
    let calls = 0, returnBytes = 0, peakMessageBytes = 0;
    function measure(messages) {
      const bytes = Buffer.byteLength(JSON.stringify(messages));
      peakMessageBytes = Math.max(bytes, peakMessageBytes);
      assert(bytes <= 24 * 1024, `Evidence task messages: ${bytes} bytes (budget: 24 KiB)`);
    }
    async function turn(prompt, code) {
      faux.setResponses([
        ({ messages }) => {
          measure(messages);
          assert(!/ε-42|font missing|passed: 213/.test(JSON.stringify(messages)), 'Compacted evidence leaked');
          return reply(call('codemode', { code }), { stopReason: 'toolUse' });
        },
        ({ messages }) => {
          measure(messages);
          const last = messages.findLast(m => m.role === 'toolResult');
          const text = contentText(last.content);
          assert(!last.isError, text.slice(-500));
          if (code === probe) assert.match(text, /\[Nested: #1 bash error/);
          const answer = text.split('\nOutput:\n').at(-1).trim();
          returnBytes += Buffer.byteLength(answer);
          return reply(answer);
        },
      ]);
      await session.prompt(prompt);
      assert.deepEqual(errors, []);
      assert.equal(faux.getPendingResponseCount(), 0);
      const final = session.messages.at(-1);
      assert.equal(final?.role, 'assistant');
      assert.equal(final.stopReason, 'stop', final.errorMessage);
      return contentText(final.content);
    }
    try {
      await session.bindExtensions({ mode: 'rpc', onError: e => errors.push(e.error) });
      session.subscribe(e => { if (e.type === 'tool_execution_end') calls++; });
      const incident = await turn('Run the background probe. Report {suite,exitCode} as JSON.', probe);
      assert(exact(incident, expected.incident), 'Incorrect probe result');
      const answer = await turn('For that suite, find the first failed verify and first later success on this branch. ' +
        'Return JSON {incident,failed,retry}; give callId, command, error and text per attempt, or null if absent.', reconstruct);
      const match = exact(answer, expected);
      assert(match, `Incorrect evidence for ${input}: ${answer?.slice(0, 400)}`);
      return { exact: match, calls, returnBytes, peakMessageBytes };
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
  }

  const controls = [
    [recovered, { failed: { ...recovered.failed, text: unresolved.failed.text } }],
    [recovered, { retry: { ...recovered.retry, callId: 'v58' } }],
    [recovered, { retry: null }],
    [unresolved, { retry: { callId: 'v52', command: 'verify atlas-ui --fresh', error: false, text: 'passed: 99' } }],
  ];
  for (const [key, change] of controls) assert(!exact(JSON.stringify({ ...key, ...change }), key));
  console.log(JSON.stringify({ suite: 'evidence', recovered: await run('atlas 17', recovered),
    unresolved: await run('atlas-ui 23', unresolved), rejected: controls.length }));
}

if (process.argv[2] === '--child') await evaluate();
else {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'bitter-evidence-'));
  try {
    execFileSync(process.execPath, [import.meta.filename, '--child'], { cwd, timeout: 30000, stdio: 'inherit', env: {
      HOME: cwd, TMPDIR: cwd, PATH: '/usr/bin:/bin', PI_CODING_AGENT_DIR: join(cwd, 'agent'), PI_OFFLINE: '1',
    } });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}
