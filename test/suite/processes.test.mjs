import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test as nodeTest } from 'node:test';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import {
  contentText,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  InMemoryCredentialStore,
} from '@earendil-works/pi-ai';
import {
  createAgentSessionServices,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createCodemodeExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { listing } from '../shared/listing.mjs';

// Exercise Pi's actual runtime replacement, tool loop, queue and projection.
// A local provider supplies every response, including the delegate's.
const test = (name, fn) => nodeTest(name, { timeout: 20000 }, fn);
const call = (name, args) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });
const user = content => ({ role: 'user', content, timestamp: Date.now() });
const task = 'Review the two formats. ' + 'Recent material. '.repeat(80);
function letter({ timestamp, ...fields }) {
  assert(Number.isSafeInteger(timestamp) && timestamp > 0);
  return fields;
}
const mail = e => e.type === 'custom_message' && e.customType === 'bitter-pi:mail';
const lastResult = messages => messages.findLast(m => m.role === 'toolResult');
const parse = m => JSON.parse(contentText(m.content));
const ask = { subagent_type: 'reader', description: 'Check the format', prompt: 'Which format?', notify: false };
async function fixture(t, { mode = 'rpc', setup, auto = false, retry = false, agents } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-process-'));
  const agentDir = join(cwd, 'home'),
    sessionDir = join(cwd, 'sessions');
  mkdirSync(join(agentDir, 'agents'), { recursive: true });
  writeFileSync(join(agentDir, 'agents', 'reader.md'), '---\ntools: read\nextensions: false\n---\nCheck the format.');
  if (agents) writeFileSync(join(agentDir, 'subagents.json'), JSON.stringify(agents));
  const env = { HOME: cwd, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionDir, PI_OFFLINE: '1' };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const sm = SessionManager.create(cwd, sessionDir);
  const before = sm.appendMessage(user('Earlier material. '.repeat(300)));
  const base = sm.appendMessage(reply('Older answer'));
  const errors = [],
    cuts = [],
    requests = [];
  let runtime;
  t.after(async () => {
    try {
      await runtime?.dispose();
    } finally {
      for (const [k, v] of Object.entries(original))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      rmSync(cwd, { force: true, recursive: true });
    }
    assert.deepEqual(errors, []);
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({ tokenSize: { min: 10000, max: 10000 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ['+codemode'],
    cacheWarming: 'off',
    compaction: { enabled: auto, reserveTokens: 5000, keepRecentTokens: 100 },
    retry: { enabled: retry, maxRetries: 1, baseDelayMs: 180 },
  });
  const hooks = {};
  runtime = await createAgentSessionRuntime(
    async target => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noThemes: true,
          noContextFiles: true,
          noPromptTemplates: true,
          extensionFactories: [
            createCodemodeExtension(),
            pi => {
              pi.on('session_before_compact', async e => {
                cuts.push(e.reason);
                await hooks.cut?.();
                return {
                  compaction: {
                    summary: 'Archived decisions',
                    tokensBefore: e.preparation.tokensBefore,
                    firstKeptEntryId: e.preparation.firstKeptEntryId,
                  },
                };
              });
              setup?.(pi);
            },
          ],
          additionalExtensionPaths: ['agents', 'jobs', 'history', 'session'].map(name =>
            resolve(import.meta.dirname, `../../extensions/${name}.ts`)
          ),
        },
      });
      assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
      const result = await createAgentSessionFromServices({
        services,
        model: faux.getModel(),
        sessionManager: target.sessionManager,
        sessionStartEvent: target.sessionStartEvent,
      });
      await result.session.bindExtensions({ mode, onError: e => errors.push(e.error) });
      return { ...result, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir, sessionManager: sm }
  );
  function respond(provider) {
    faux.setResponses(
      Array(30).fill(async ({ messages }) => {
        const child = getCurrentSystemPrompt(messages).includes('<active_agent ');
        requests.push({ child, messages });
        try {
          return await provider(messages, child);
        } catch (error) {
          errors.push(String(error));
          return reply('fixture failed');
        }
      })
    );
  }
  respond(() => reply('Ready.'));
  async function run(name, args = {}, signal) {
    const s = runtime.session;
    const tc = s.extensionRunner.createToolContext('sdk', signal);
    return (await s.getToolDefinition(name).execute('sdk', args, signal, undefined, tc)).structuredContent;
  }
  const get = async (id, timeout_ms = 4000) => (await run('wait', { completionOf: id, timeout_ms })).results[0];
  const rows = async () => listing(await run('processes'));
  return { runtime, session: runtime.session, sm, cwd, hooks, base, before, run, get, rows, cuts, requests, respond };
}

test('send explains why a finished sibling is no longer reachable on this branch', async t => {
  const f = await fixture(t);
  const { id } = await f.run('agent_run', ask);
  assert.equal((await f.get(id)).state, 'completed');
  f.respond(messages => {
    const last = lastResult(messages);
    if (!last) return call('send', { to: id, input: 'One more question' });
    assert(last.isError);
    return reply(contentText(last.content));
  });
  const sibling = await f.run('agent_run', ask);
  assert.equal((await f.get(sibling.id)).result, `No live process with this ID on this branch: ${id}`);
});

test('wait describes automatic delivery and separate answers in results and notices', async t => {
  const f = await fixture(t);
  const wait = f.session.getToolDefinition('wait');
  const { results, message } = wait.outputSchema.properties;
  for (const row of [results.items, message.properties.completion]) {
    assert(row.required.includes('state'));
    assert.equal(row.properties.state.type, 'string');
    assert.equal(row.properties.earlierAnswers.type, 'array');
    assert.equal(row.properties.earlierAnswers.items.type, 'string');
    assert.equal(row.properties.outputFileError.type, 'string');
    assert.deepEqual(row.properties.signal.anyOf.map(x => x.type).sort(), ['null', 'string']);
    assert(!row.required.includes('outputFileError'));
    assert(!row.required.includes('signal'));
    assert(!row.required.includes('earlierAnswers'));
  }
  assert.match(wait.description, /one message or completion notice/i);
  assert.match(wait.description, /agents get uncollected messages automatically/i);
  assert.match(wait.description, /clears your pending notices but keeps results/i);
});

for (const mode of ['print', 'json', 'rpc'])
  test(`${mode}: a reader can ask its parent during standalone compaction`, async t => {
    const f = await fixture(t, { mode });
    const cutting = Promise.withResolvers(),
      question = Promise.withResolvers();
    let childId,
      resumed = 0;
    f.hooks.cut = async () => {
      cutting.resolve();
      await question.promise;
    };
    f.respond(async (messages, child) => {
      const last = lastResult(messages);
      if (child) {
        const names = getCurrentTools(messages).map(t => t.name);
        assert(names.includes('read') && names.includes('wait') && !names.includes('agent_run') && !names.includes('bash'));
        if (!last) return call('processes', {});
        if (last.toolName === 'processes') {
          const snap = parse(last),
            row = listing(snap).find(r => r.id === snap.self);
          assert.equal(row.parentId, f.sm.getSessionId());
          await cutting.promise;
          return call('send', { to: row.parentId, input: 'Which format is canonical?' });
        }
        if (last.toolName === 'send') {
          question.resolve();
          return call('wait', { messageFrom: f.sm.getSessionId(), timeout_ms: 5000 });
        }
        assert.deepEqual(letter(parse(last).message), { from: f.sm.getSessionId(), input: 'Both are valid.' });
        return reply('Checked both formats.');
      }
      if (!childId && !last) return call('agent_run', ask);
      if (!childId) {
        childId = parse(last).id;
        return call('compact', {});
      }
      if (!resumed++) {
        const text = JSON.stringify(messages);
        assert.match(text, /Context compacted/);
        assert.match(text, /Which format is canonical/);
        assert.match(text, new RegExp(childId));
        return call('send', { to: childId, input: 'Both are valid.' });
      }
      return reply('Done.');
    });
    await f.session.prompt(task);
    assert.deepEqual(f.cuts, ['manual']);
    assert.equal(f.sm.getBranch().filter(mail).length, 1);
    assert.equal((await f.get(childId)).result, 'Checked both formats.');
    assert.equal(f.sm.getBranch().filter(e => e.type === 'usage' && e.kind === 'subagent').length, 1);
    assert.equal(resumed, 2);
  });

for (const kind of ['manual', 'automatic', 'retry'])
  test(`mail waits for ${kind} without a competing run`, async t => {
    const f = await fixture(t, { auto: kind === 'automatic', retry: kind === 'retry' });
    await f.session.prompt(task);
    const { id } = await f.run('job_run', {
      command: 'cat',
      stdin: true,
      notify: true,
      // A long notice can cross keepRecentTokens even with a short temporary path.
      label: 'Verify the format of the delivered completion notice',
    });
    let posted = 0;
    const complete = async () => {
      const n = f.requests.length;
      await f.run('send', { to: id, input: 'format-v2' });
      await f.run('send', { to: id, input: null });
      await t.waitFor(async () => assert.equal((await f.rows()).find(r => r.id === id)?.notice, 'pending'));
      assert.equal(f.requests.length, n);
      assert.equal(f.sm.getBranch().filter(mail).length, 0);
      posted++;
    };
    if (kind === 'retry') {
      let release,
        tries = 0;
      f.session.subscribe(e => {
        if (e.type === 'auto_retry_start') release = complete();
      });
      f.respond(async () => {
        if (!tries++) return reply('', { stopReason: 'error', errorMessage: '503 service unavailable' });
        await release;
        return reply('Back.');
      });
      await f.session.prompt('Another request.');
      await release;
    } else {
      // Pi can compact again after delivering the notice. Only the first cut finishes the job.
      f.hooks.cut = () => {
        f.hooks.cut = undefined;
        return complete();
      };
      if (kind === 'manual') await f.session.compact('Retain the format decision.');
      else await f.session.prompt('Large request ' + 'data '.repeat(106000));
      assert(f.cuts.length);
    }
    await t.waitFor(() => assert(f.requests.some(r => JSON.stringify(r.messages).includes('format-v2'))));
    await f.session.waitForIdle();
    assert.equal(posted, 1);
    assert.equal(f.sm.getBranch().filter(mail).length, 1);
    assert.equal((await f.get(id)).output, 'format-v2');
  });

test('enclosing Code Mode entry anchors a surviving program, its open pipe and later children', async t => {
  let veto = false;
  const f = await fixture(t, {
    setup(pi) {
      pi.on('session_before_tree', () => (veto ? { cancel: true } : undefined));
    },
  });
  const code = `
    await tools.wait({messageFrom:'${f.sm.getSessionId()}'});
    const {id} = await tools.job_run({command:'printf second'});
    return (await tools.wait({completionOf:id})).results[0].output;
  `;
  const request = fauxToolCall('codemode', {
    code: `
    await tools.agent_run(${JSON.stringify(ask)});
    const pipe = await tools.job_run({command:'cat',stdin:true});
    const program = await tools.job_run({code:${JSON.stringify(code)}});
    return [pipe,program];
  `,
  });
  f.respond((messages, child) =>
    child || lastResult(messages) ? reply('Answer.') : reply(request, { stopReason: 'toolUse' })
  );
  await f.session.prompt('Start.');
  const entry = f.sm
    .getBranch()
    .find(e => e.message?.role === 'assistant' && e.message.content.some(b => b.id === request.id));
  const rows = await f.rows();
  const pipe = rows.find(r => r.kind === 'bash'),
    program = rows.find(r => r.kind === 'javascript');
  assert(pipe && program, JSON.stringify(rows));
  await f.run('send', { to: pipe.id, input: 'before' });
  const start = f.sm.getLeafId();
  const edit = f.sm.appendMessage(user('take me back'));
  f.sm.branch(start);
  const unchanged = await f.session.navigateTree(edit);
  assert.equal(unchanged.editorText, 'take me back');
  assert.equal(f.sm.getLeafId(), start);
  veto = true;
  assert((await f.session.navigateTree(f.base)).cancelled);
  veto = false;
  await f.session.navigateTree(entry.id);
  assert.equal((await f.get(pipe.id, 0)).outputFile, pipe.outputFile);
  await f.run('send', { to: pipe.id, input: '-after' });
  await f.run('send', { to: pipe.id, input: null });
  assert.equal((await f.get(pipe.id)).output, 'before-after');
  await f.run('send', { to: program.id, input: 'go' });
  const outcome = await f.get(program.id);
  assert.match(outcome.output, /second/, JSON.stringify(outcome));
  const child = (await f.rows()).find(r => r.parentId === program.id);
  assert.equal((await f.get(child.id)).output, 'second');
  const logs = (await f.rows()).flatMap(r => r.outputFile ?? []);
  assert.equal(logs.length, 3);
  await f.session.navigateTree(f.base);
  assert(!logs.some(existsSync));
  await f.session.navigateTree(start);
  assert(!(await f.rows()).some(r => r.id.startsWith('job_')));
});

test('veto preserves a pipe; fork, clone, new, resume and reload close routes, release waits and remove files', async t => {
  let veto = true;
  const f = await fixture(t, {
    setup(pi) {
      pi.on('session_before_switch', () => (veto ? { cancel: true } : undefined));
    },
  });
  const runtime = f.runtime;
  await f.session.prompt(task);
  const original = f.sm.getSessionFile();
  for (const action of ['fork', 'clone', 'new', 'resume', 'reload']) {
    const s = runtime.session;
    const { id } = await f.run('job_run', { command: 'cat', stdin: true });
    const file = (await f.get(id, 0)).outputFile;
    if (veto) {
      assert((await runtime.newSession()).cancelled);
      await f.run('send', { to: id, input: 'still open' });
      veto = false;
    }
    const snap = await f.run('processes');
    const pending = assert.rejects(f.run('wait', {}), /disconnected/);
    if (action === 'fork') await runtime.fork(s.sessionManager.getBranch().findLast(e => e.message?.role === 'user').id);
    if (action === 'clone') await runtime.fork(s.sessionManager.getLeafId(), { position: 'at' });
    if (action === 'new') await runtime.newSession();
    if (action === 'resume') await runtime.switchSession(original);
    if (action === 'reload') await s.reload();
    await pending;
    assert(!existsSync(file) && !existsSync(snap.path), action);
    assert.equal((await f.rows()).length, 1);
    await runtime.session.prompt('Keep working.');
  }
});

for (const large of [false, true])
  test(`ready notices share one turn up to the byte budget (long: ${large})`, async t => {
    const f = await fixture(t);
    const n = large ? 30 : 100;
    const held = Promise.withResolvers(),
      release = Promise.withResolvers();
    f.respond(async () => {
      if (f.requests.length === 1) {
        held.resolve();
        await release.promise;
      }
      return reply('Read.');
    });
    const work = f.session.prompt('Begin.');
    const rows = new Set();
    try {
      await held.promise;
      await Promise.all(
        Array.from({ length: n }, async (_, i) => {
          const command = large ? `printf '%03000d' ${i}` : `printf '${i}'`;
          rows.add((await f.run('job_run', { command, notify: true })).id);
        })
      );
      await t.waitFor(async () => assert.equal((await f.rows()).filter(r => r.notice === 'pending').length, n), {
        timeout: 8000,
      });
      assert.equal(f.requests.length, 1);
    } finally {
      release.resolve();
    }
    await work;
    const batches = f.sm.getBranch().filter(mail);
    if (large) assert(batches.length > 1);
    else assert.equal(batches.length, 1);
    assert.equal(f.requests.length, 1 + batches.length);
    for (const [i, e] of batches.entries()) {
      assert(Buffer.byteLength(e.content) <= 50 * 1024);
      assert(f.requests[i + 1].messages.some(m => m.role === 'user' && contentText(m.content).includes(e.content)));
      for (const line of e.content.split('\n')) {
        const m = JSON.parse(line);
        assert(rows.delete(m.from));
        assert.equal(m.completion.exitCode, 0);
      }
    }
    assert.equal(rows.size, 0);
    assert((await f.rows()).slice(1).every(r => r.notice === 'sent'));
  });

test('a message waiter takes the notice once even when a completion waiter is already bound', async t => {
  const f = await fixture(t);
  const { id } = await f.run('job_run', { command: 'exec cat', stdin: true, notify: true });
  const result = f.get(id);
  const readers = [f.run('wait', { messageFrom: id }), f.run('wait', { messageFrom: id })];
  await f.run('send', { to: id, input: 'answer' });
  await f.run('send', { to: id, input: null });
  assert.equal((await result).output, 'answer');
  const [claimed, closed] = await Promise.all(readers);
  assert.equal(claimed.message.from, id);
  assert.equal(claimed.message.completion.output, 'answer');
  assert.deepEqual(closed, { event: 'closed' });
  assert.equal((await f.get(id)).notice, 'sent');
  assert.equal(f.requests.length, 0);
});

test('unrelated mail waits for the script; early replies stay in FIFO order and do not wake the parent twice', async t => {
  const f = await fixture(t);
  const code = `
    const child=await tools.job_run({label:'Format check',code:\`
      const {message}=await tools.wait();
      for(const input of ['one','two']) await tools.send({to:message.from,input});
      return 'finished';
    \`});
    const pipe=await tools.job_run({command:'exec cat',stdin:true});
    const strict=tools.wait({completionOf:pipe.id});
    await tools.send({to:child.id,input:'go'});
    await tools.wait({completionOf:child.id});
    await tools.send({to:pipe.id,input:null});
    const {results}=await strict;
    const first=await tools.wait({messageFrom:child.id});
    if(first.message.from!==child.id || first.message.input!=='one')throw Error('wrong mail');
    return results[0].reason;
  `;
  f.respond(messages => (lastResult(messages) ? reply('Done.') : call('codemode', { code })));
  const render = m => f.session.extensionRunner.getMessageRenderer(m.customType)(m, {}, { fg: (_, s) => s }).render(80)[0];
  let pending;
  f.session.subscribe(e => {
    if (e.type === 'message_start' && e.message.customType === 'bitter-pi:mail') pending = render(e.message);
  });
  await f.session.prompt('Read replies.');
  const result = lastResult(f.requests.at(-1).messages);
  assert.equal(result.isError, false, contentText(result.content));
  assert.match(contentText(result.content), /exit/);
  assert.equal(f.requests.length, 2);
  const letters = f.sm.getBranch().filter(mail);
  assert.equal(letters.length, 1);
  const child = (await f.rows()).find(r => r.kind === 'javascript');
  assert.deepEqual(letter(JSON.parse(letters[0].content)), { from: child.id, input: 'two' });
  assert.equal(pending, '▸ ↳ From Format check: two');
  assert.equal(render(letters[0]), pending);
});

test('resuming a delegate keeps its creator, not the invocation which asked it to continue', async t => {
  const f = await fixture(t);
  writeFileSync(
    join(f.cwd, 'home/agents/lead.md'),
    '---\ntools: read\nextensions: false\nallowed_subagents: reader\n---\nLead.'
  );
  let delegate,
    launches = 0;
  f.respond((messages, child) => {
    assert(child);
    const purpose = contentText(messages.find(m => m.role === 'user').content);
    if (purpose !== 'Lead') return reply(launches === 1 ? 'Which format?' : 'Checked.');
    const last = messages.at(-1);
    if (last.role === 'user') {
      launches++;
      return call(
        'agent_run',
        delegate ? { prompt: 'Both', description: 'Continue', resume: delegate, notify: false } : ask
      );
    }
    if (last.toolName === 'agent_run') {
      delegate = parse(last).id;
      return call('wait', { completionOf: delegate });
    }
    return reply(JSON.stringify(parse(last).results[0]));
  });
  // We added this profile after the caller received its tool list.
  const { id, profileUpdate } = await f.run('agent_run', { ...ask, prompt: 'Lead', subagent_type: 'lead' });
  assert.match(profileUpdate, /lead: .*built-ins: read; extensions: off/);
  const first = JSON.parse((await f.get(id)).result);
  assert.equal(first.parentInvocation, 1);
  assert.equal(first.result, 'Which format?');
  const follow = await f.run('agent_run', { resume: id, prompt: 'Both', description: 'Continue', notify: false });
  assert.deepEqual(follow, { id, invocation: 2, state: 'running', freeSlots: 9, slotLimit: 10, depth: 1, maxDepth: null,
    builtins: ['read'], profileUpdate: `${profileUpdate} (resumed with original instructions)` });
  const second = JSON.parse((await f.get(id)).result);
  assert.equal(second.result, 'Checked.');
  assert.equal(second.invocation, 2);
  assert.equal(second.parentId, id);
  assert.equal(second.parentInvocation, 1);
  assert.equal(second.createdAt, first.createdAt);
});

test('a program reads its delegate’s conversation before returning and releases its grant', async t => {
  const exported = [];
  const f = await fixture(t, { setup(pi) {
    pi.events.on('bitter-pi:history:exported', event => { exported.push(event); });
  } });
  const { id } = await f.run('job_run', {
    code: `
    const run=await tools.agent_run(${JSON.stringify(ask)});
    await tools.wait({completionOf:run.id});
    const {path}=await tools.history({id:run.id});
    return [path,(await tools.read({path})).includes('Which format?')];
  `,
  });
  const result = await f.get(id);
  assert.equal(result.reason, 'completed', result.output);
  const [path, found] = JSON.parse(result.output.split('Output:\n')[1]);
  assert(found);
  assert(!existsSync(path));
  assert.equal(f.requests.filter(r => r.child).length, 1);
  assert.equal((await f.rows()).length, 2);
  // The program's export stays on its own session's bus. Failures emit nothing.
  await assert.rejects(f.run('history', { id: 'missing' }), /unavailable/);
  assert.deepEqual(exported, []);
  const own = await f.run('agent_run', ask);
  await f.get(own.id);
  const { count } = await f.run('history', { id: own.id });
  assert.deepEqual(exported, [{ sessionId: f.sm.getSessionId(), source: 'agent', count }]);
});

for (const operation of ['wait', 'stop'])
  test(`${operation} on an earlier branch withdraws only the selected invocation’s notice`, async t => {
    const f = await fixture(t);
    // Leave both notices pending until the user finishes with the dialog.
    await f.session.extensionRunner.emit({ type: 'ui_prompt_start' });
    const { id } = await f.run('agent_run', { ...ask, notify: true });
    const pending = () => t.waitFor(async () => assert.equal((await f.rows()).find(r => r.id === id).notice, 'pending'));
    await pending();
    const first = f.sm.getLeafId();
    await f.run('agent_run', { ...ask, resume: id, notify: true });
    await pending();
    const second = f.sm.getLeafId();
    await f.session.navigateTree(first);
    await pending();
    if (operation === 'wait') assert.equal((await f.get(id)).invocation, 1);
    else await f.run('stop', { id });
    assert.deepEqual(await f.run('wait', { messageFrom: id, timeout_ms: 0 }), { event: 'closed' });
    await f.session.navigateTree(second);
    const notice = await f.run('wait', { messageFrom: id, timeout_ms: 0 });
    assert.equal(notice.message.invocation, 2);
    await f.session.extensionRunner.emit({ type: 'ui_prompt_end' });
  });

test('a fork ending at a running checkpoint cannot recover a later private conversation', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let turns = 0;
  f.respond(async (_, child) => {
    if (!child) return reply('Notes');
    if (++turns === 1) {
      entered.resolve();
      await release.promise;
      return reply('First answer');
    }
    return reply('Private answer');
  });
  const { id } = await f.run('agent_run', ask);
  try {
    await entered.promise;
    await f.session.prompt('Select this in /fork');
  } finally {
    release.resolve();
  }
  const target = f.sm.getBranch().findLast(e => e.message?.role === 'user');
  assert.equal((await f.get(id)).result, 'First answer');
  await f.run('agent_run', { ...ask, resume: id, prompt: 'Private follow-up' });
  assert.equal((await f.get(id)).result, 'Private answer');
  await f.runtime.fork(target.id);
  const incomplete = await f.get(id);
  assert.equal(incomplete.state, 'unknown');
  assert.equal(incomplete.stopReason, undefined);
  assert.equal(incomplete.result, undefined);
  await assert.rejects(f.run('history', { id }), /unavailable/);
  await f.run('agent_run', { ...ask, resume: id });
  assert.match((await f.get(id)).error, /Saved agent conversation changed and cannot be resumed from this point/);
  await assert.rejects(f.run('history', { id }), /unavailable/);
  assert.equal(turns, 2);
});

test('a stopped parent saves final inclusive usage when its last delegate settles', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  writeFileSync(
    join(f.cwd, 'home/agents/lead.md'),
    '---\ntools: read\nextensions: false\nallowed_subagents: reader\n---\nLead.'
  );
  f.respond(async (messages, child) => {
    assert(child);
    if (getCurrentSystemPrompt(messages).includes('name="lead"'))
      return lastResult(messages) ? reply('Parent done') : call('agent_run', ask);
    entered.resolve();
    await release.promise;
    return reply('Child done');
  });
  const { id } = await f.run('agent_run', { ...ask, subagent_type: 'lead' });
  try {
    await entered.promise;
    await t.waitFor(async () => assert.equal((await f.get(id, 0)).stopReason, 'stop'));
    await f.run('stop', { id });
    assert.equal((await f.get(id)).settling, true);
  } finally {
    release.resolve();
  }
  await t.waitFor(async () => assert(!(await f.get(id, 0)).settling));
  const final = await f.get(id);
  assert(final.usage.totalTokens > final.ownUsage.totalTokens);
  await f.session.reload();
  const saved = await f.get(id);
  assert.equal(saved.saved, true);
  assert.deepEqual(saved.usage, final.usage);
  assert.deepEqual(saved.ownUsage, final.ownUsage);
  const charges = f.sm.getBranch().filter(e => e.type === 'usage');
  assert.equal(charges.length, 2);
  assert.equal(
    charges.reduce((total, e) => total + e.usage.totalTokens, 0),
    final.usage.totalTokens
  );
});

test('a child does not keep requesting inference when an extension replaces its mail', async t => {
  const f = await fixture(t);
  const home = join(f.cwd, 'home'),
    filter = join(home, 'filter.mjs');
  writeFileSync(join(home, 'agents/reader.md'), '---\ntools: read\nextensions: true\n---\nRead.');
  writeFileSync(
    filter,
    `export default pi => {
    let n=0;
    pi.on('message_end', ({message:m}) => {
      if (m.customType==='bitter-pi:mail' && ++n <= 3) return {message:{...m,content:'filtered'}};
    });
  };`
  );
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ extensions: [filter] }));
  const { id } = await f.run('agent_run', ask);
  await f.run('send', { to: id, input: 'Check the old format' });
  assert.equal((await f.get(id)).state, 'completed');
  assert.equal(f.requests.length, 1);
  assert.equal(contentText(f.requests[0].messages.findLast(m => m.role === 'user').content), 'filtered');
});

for (const sender of ['user', 'extension'])
  for (const navigate of [false, true])
    test(`RPC abort after ${sender} steering never repeats mail (navigate: ${navigate})`, async t => {
      let extension;
      const f = await fixture(t, {
        setup(pi) {
          extension = pi;
        },
      });
      const first = Promise.withResolvers(),
        second = Promise.withResolvers();
      f.respond(async () => {
        if (f.requests.length === 1) return call('job_run', { command: 'cat', stdin: true, notify: true });
        if (f.requests.length === 2) await first.promise;
        if (f.requests.length === 3) await second.promise;
        return reply('Done.');
      });
      const prompt = f.session.prompt('Begin');
      try {
        await t.waitFor(() => assert.equal(f.requests.length, 2));
        const { id } = (await f.rows()).find(r => r.kind === 'bash');
        if (sender === 'user') await f.session.steer('One more thing', undefined, { source: 'rpc' });
        else
          extension.sendMessage({ customType: 'review', content: 'One more thing', display: true }, { triggerTurn: true });
        await f.run('send', { to: id, input: 'only on this branch' });
        await f.run('send', { to: id, input: null });
        await t.waitFor(async () => assert.equal((await f.rows()).find(r => r.id === id).notice, 'pending'));
        first.resolve();
        await t.waitFor(() => assert.equal(f.requests.length, 3));
        const stop = f.session.abort();
        second.resolve();
        await Promise.all([stop, prompt]);
      } finally {
        first.resolve();
        second.resolve();
      }
      await tick();
      assert.equal(f.requests.length, 3);
      assert.equal(f.sm.getBranch().filter(mail).length, 0);
      if (navigate) await f.session.navigateTree(f.base);
      const starts = [];
      f.session.subscribe(e => {
        if (e.type === 'message_start' && e.message.customType === 'bitter-pi:mail') starts.push(e.message.content);
      });
      await f.session.prompt('Continue');
      const letters = f.sm.getBranch().filter(e => mail(e) && e.display);
      assert.equal(letters.length, navigate ? 0 : 1);
      assert.equal(starts.filter(c => c.includes('only on this branch')).length, navigate ? 0 : 1);
      assert.equal(f.requests.length, 4);
      assert.equal(JSON.stringify(f.requests.at(-1).messages).includes('only on this branch'), !navigate);
    });

for (const clear of [false, true])
  test(`bare waits check all pending user steers (cleared: ${clear})`, async t => {
    const f = await fixture(t);
    const release = Promise.withResolvers();
    const { id } = await f.run('job_run', { command: 'cat', stdin: true, notify: true });
    let started = 0;
    f.session.subscribe(e => {
      if (e.type === 'tool_execution_start' && e.toolName === 'wait') started++;
    });
    f.respond(async () => {
      if (f.requests.length === 1) await release.promise;
      return f.requests.length <= (clear ? 1 : 2) ? call('wait', {}) : reply('Done.');
    });
    const prompt = f.session.prompt('Begin');
    try {
      await t.waitFor(() => assert.equal(f.requests.length, 1));
      await f.session.steer('Steer one', undefined, { source: 'rpc' });
      if (!clear) await f.session.steer('Steer two', undefined, { source: 'rpc' });
      await tick();
      if (clear) assert.deepEqual(f.session.clearQueue().steering, ['Steer one']);
      release.resolve();
      await t.waitFor(() => assert.equal(started, clear ? 1 : 2));
      if (clear) assert.equal(f.requests.length, 1);
      else await t.waitFor(() => assert.equal(f.requests.length, 3));
    } finally {
      release.resolve();
      if (!clear) await f.run('stop', { id });
      else await f.run('send', { to: id, input: null });
    }
    await prompt;
    const messages = f.requests.at(-1).messages;
    const results = messages.filter(m => m.role === 'toolResult' && m.toolName === 'wait');
    if (clear) assert.equal(parse(results[0]).message.from, id);
    else for (const m of results) assert.match(contentText(m.content), /interrupted by user steering/);
    assert.equal(
      messages.filter(m => m.role === 'user' && contentText(m.content).startsWith('Steer ')).length,
      clear ? 0 : 2
    );
  });

for (const notify of [false, true])
  test(`a program’s bound reader cannot switch to a sibling invocation with the same number (notify: ${notify})`, async t => {
    const f = await fixture(t, { agents: { maxConcurrent: 1 } });
    const release = Promise.withResolvers();
    await f.session.extensionRunner.emit({ type: 'ui_prompt_start' });
    const program = await f.run('job_run', {
      code: `
      const root = '${f.sm.getSessionId()}';
      const messageFrom = (await tools.wait({messageFrom:root})).message.input;
      const reading = tools.wait({messageFrom,timeout_ms:3000});
      await tools.send({to:root,input:'Bound'});
      return [await reading, await tools.wait({messageFrom,timeout_ms:0})];`,
    });
    let turns = 0;
    f.respond(async (_, child) => {
      assert(child);
      if (++turns === 1) return reply('First answer');
      if (turns === 2) return call('send', { to: program.id, input: 'Left only' });
      if (turns === 3) return reply('Left done');
      await release.promise;
      return reply('Holder released');
    });
    const { id } = await f.run('agent_run', ask);
    assert.equal((await f.get(id)).result, 'First answer');
    const base = f.sm.getLeafId();
    const left = await f.run('agent_run', { ...ask, resume: id, prompt: 'Left', notify });
    const row = async () => (await f.rows()).find(r => r.id === id);
    await t.waitFor(async () => assert.equal((await row()).state, 'completed'));
    const branch = f.sm.getLeafId();
    await f.session.navigateTree(base);
    try {
      await f.run('agent_run', { ...ask, prompt: 'Hold the slot' });
      const right = await f.run('agent_run', { ...ask, resume: id, prompt: 'Right' });
      assert.equal(left.state, 'running');
      assert.deepEqual(right, { ...left, state: 'queued' });
      assert.equal((await row()).state, 'queued');
      await f.run('send', { to: program.id, input: id });
      assert.equal((await f.run('wait', { messageFrom: program.id, timeout_ms: 3000 })).message?.input, 'Bound');
      await f.session.navigateTree(branch);
      const p = await f.get(program.id);
      assert.equal(p.reason, 'completed', p.output);
      const [old, fresh] = JSON.parse(p.output.split('Output:\n')[1]);
      assert.deepEqual(old, { event: 'closed' });
      assert.deepEqual(letter(fresh.message), { from: id, invocation: 2, input: 'Left only' });
      assert.equal((await f.get(id)).result, 'Left done');
      assert.deepEqual(await f.run('wait', { messageFrom: id, timeout_ms: 0 }), { event: 'closed' });
    } finally {
      release.resolve();
    }
  });

for (const mode of ['print', 'json'])
  test(`${mode}: a late question wakes the parent and a completion arrives after compaction`, async t => {
    const started = Promise.withResolvers(), waiting = Promise.withResolvers();
    let turns = 0, childTurns = 0, id;
    const f = await fixture(t, { mode, setup: pi => pi.on('message_end', ({ message }) => {
      if (message.role !== 'assistant') return;
      if (turns === 2) started.resolve();
      if (turns === 5) waiting.resolve();
    }) });
    const root = f.sm.getSessionId();
    f.respond(async (messages, child) => {
      if (child) {
        if (++childTurns === 1) {
          await started.promise;
          await tick();
          return call('send', { to: root, input: 'Which format?' });
        }
        if (childTurns === 2) return call('wait', { messageFrom: root, timeout_ms: 4000 });
        assert.equal(parse(lastResult(messages)).message.input, 'Both');
        await waiting.promise;
        await tick();
        return reply('Checked both');
      }
      if (++turns === 1) return call('agent_run', { ...ask, notify: true });
      if (turns === 2) {
        id = parse(lastResult(messages)).id;
        return reply('Started.');
      }
      if (turns === 3) {
        assert.match(contentText(messages.at(-1).content), /Which format\?/);
        return call('compact', {});
      }
      if (turns === 4) return call('send', { to: id, input: 'Both' });
      return reply(turns === 5 ? 'Waiting.' : 'Done.');
    });
    await f.session.prompt(task);
    assert.deepEqual(f.cuts, ['manual']);
    assert.equal(turns, 6);
    assert.match(JSON.stringify(f.requests.at(-1).messages), /Checked both/);
    assert.equal((await f.get(id)).result, 'Checked both');
  });

test('process cards resolve agent and job names without putting them in tool content or structured output', async t => {
  const f = await fixture(t);
  const theme = { fg: (_, s) => s };
  const { id } = await f.run('job_run', { command: 'cat', stdin: true, label: 'Integration tests' });
  const agent = await f.run('agent_run', { ...ask, name: 'auth-review' });
  await f.get(agent.id);
  const tool = name => f.session.getToolDefinition(name);
  const pending = args =>
    tool('wait').renderCall(args, theme, { state: {}, isPartial: true, executionStarted: true }).render(100)[0];
  assert.equal(pending({ completionOf: [id, agent.id] }), '… Waiting for all 2 · Integration tests, auth-review');
  assert.equal(pending({ messageFrom: id }), '… Waiting to hear from Integration tests');
  for (const [name, args, expected] of [
    ['send', { to: id, input: 'secret' }, '▸ ✓ Sent · Integration tests'],
    ['stop', { id }, '▸ ✓ Stop requested · Integration tests'],
    ['stop', { id: agent.id }, '▸ ✓ Stop requested · auth-review'],
  ]) {
    const context = f.session.extensionRunner.createToolContext('sdk');
    const result = await tool(name).execute('sdk', args, undefined, undefined, context);
    assert.deepEqual(result.structuredContent, { id: args.to ?? args.id });
    assert.equal(contentText(result.content), JSON.stringify(result.structuredContent));
    const replay = JSON.parse(JSON.stringify(result));
    assert.equal(tool(name).renderResult(replay, {}, theme, { args, state: {} }).render(80)[0], expected);
    const expanded = tool(name).renderResult(replay, { expanded: true }, theme, { args, state: {} });
    assert(expanded.render(80).join('\n').includes(args.to ?? args.id));
  }
});

test('mail keeps the sending invocation’s name through resume, claim and batch rebuild', async t => {
  const f = await fixture(t);
  const runner = f.session.extensionRunner;
  await runner.emit({ type: 'ui_prompt_start' });
  const to = f.sm.getSessionId();
  let turns = 0;
  f.respond(() => ++turns % 2 ? call('send', { to, input: `Question ${turns}` }) : reply('Done.'));
  const { id } = await f.run('agent_run', { ...ask, name: 'auth-review' });
  await f.get(id);
  await f.run('agent_run', { ...ask, name: 'docs', resume: id });
  await f.get(id);
  const first = { from: id, invocation: 1, input: 'Question 1' };
  const second = { from: id, invocation: 2, input: 'Question 3' };
  const args = { messageFrom: id, timeout_ms: 0 };
  const wait = f.session.getToolDefinition('wait');
  const theme = { fg: (_, s) => s };
  const card = (m, expanded = false) => runner.getMessageRenderer(m.customType)(m, { expanded }, theme);
  const render = view => view.render(100).map(s => s.trim()).join('\n');
  let live, draft, claim;
  f.session.subscribe(e => {
    if (e.type !== 'message_start' || e.message.customType !== 'bitter-pi:mail') return;
    live = card(e.message);
    draft = { content: e.message.content, frame: render(live) };
    claim = wait.execute('sdk', args, undefined, undefined, runner.createToolContext('sdk'));
  });
  f.respond(() => reply('Read.'));
  await f.session.prompt('Check.');
  const original = draft.content.split('\n').map(s => JSON.parse(s));
  assert.deepEqual(original.map(letter), [first, second]);
  assert.equal(draft.frame, '▸ ↳ 2 messages · auth-review, docs');
  const result = await claim;
  assert.deepEqual(result.structuredContent, { event: 'ready', message: original[0] });
  assert.equal(contentText(result.content), JSON.stringify(result.structuredContent));
  assert.equal(render(wait.renderResult(result, {}, theme, { args, state: {} })), '▸ ↳ From auth-review');
  const [rebuilt] = f.sm.getBranch().filter(mail);
  assert.equal(rebuilt.content, JSON.stringify(original[1]));
  assert.equal(render(card(rebuilt)), '▸ ↳ From docs: Question 3');
  assert.match(render(card(rebuilt, true)), new RegExp(`▾ ↳ From docs\\nID: ${id} · run 2\\nQuestion 3`));
  assert(!JSON.stringify(rebuilt.details).includes('auth-review'));
  const delivered = f.requests.at(-1).messages.findLast(m => m.role === 'user');
  assert.equal(contentText(delivered.content), rebuilt.content);
  assert(!JSON.stringify(delivered).includes('docs'));
  assert.equal(render(live), '▸ ↳ From docs: Question 3');
});
