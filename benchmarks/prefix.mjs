// node benchmarks/prefix.mjs [--tiktoken /path/to/offline/venv/bin/python]
// Local Codex SSE request prefixes, not cache hits. No provider usage numbers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { runCell, suite } from './offline.mjs';

const modelId = 'gpt-6-luna';
const files = ['alpha', 'beta'];
const answer = 'Both samples checked. '.repeat(16);
const checkpoint = round => ({ type: 'compaction', id: `cmp_${round}`, encrypted_content: 'offline-checkpoint' });

function exec(program, args, options) {
  const result = spawnSync(program, args, { ...options, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${program} failed`);
  return result.stdout;
}

// Optional proxy: tokenize the prompt text and JSON.stringify(input) separately, without provider framing.
// Bypass tiktoken's downloader entirely, including on a cache miss or corrupt ranks.
function tokenize(inputs, python) {
  return JSON.parse(exec(python, ['-IB', '-c', `
import hashlib, json, pathlib, sys
def offline(event, args):
    if event.startswith('socket.'): raise RuntimeError('offline benchmark')
sys.addaudithook(offline)
import tiktoken, tiktoken.load
def local(url, expected_hash):
    data = (pathlib.Path('/tmp/data-gym-cache') / hashlib.sha1(url.encode()).hexdigest()).read_bytes()
    assert hashlib.sha256(data).hexdigest() == expected_hash
    return data
tiktoken.load.read_file_cached = local
enc = tiktoken.get_encoding('o200k_base')
print(json.dumps([len(enc.encode_ordinary(s)) for s in json.load(sys.stdin)]))
`], { env: {}, input: JSON.stringify(inputs) }));
}

// Only the replies are synthetic. Pi serializes, compresses, parses SSE and runs its real read tool.
function reply(item) {
  const events = [
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { status: 'completed', output: [item] } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

async function measure(paths) {
  const { InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
  const { getBuiltinModel } = await import('@earendil-works/pi-ai/providers/all');
  const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme,
    ModelRuntime, SessionManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
  initTheme('dark');
  const cwd = process.cwd(), agentDir = process.env.PI_CODING_AGENT_DIR;
  const all = paths.length > 0;
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], transport: 'sse',
    cacheWarming: 'off', retry: { enabled: false, provider: { maxRetries: 0 } },
    compaction: { enabled: false, keepRecentTokens: 40 } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    additionalExtensionPaths: paths, extensionFactories: [createCodemodeExtension()] });
  await resourceLoader.reload();
  const { extensions, errors } = resourceLoader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, paths.length + 1);
  const model = { ...getBuiltinModel('openai-codex', modelId), baseUrl: 'https://offline.invalid' };
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const claim = btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }));
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.checkAuth = async () => ({ type: 'api_key' });
  modelRuntime.getAuth = async () => ({ auth: { apiKey: `dummy.${claim}.dummy` } });
  const rows = [], failures = [];
  let script = [];
  const stream = modelRuntime.streamSimple.bind(modelRuntime);
  modelRuntime.streamSimple = (m, context, opts) => stream(m, context, { ...opts,
    fetch(url, { body, headers }) {
      assert.equal(url, 'https://offline.invalid/codex/responses');
      assert.equal(headers.get('content-encoding'), 'zstd');
      const json = zstdDecompressSync(body).toString();
      const [step, item] = script.shift();
      rows.push({ step, json, zstdBytes: body.byteLength });
      return reply(item);
    },
  });
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
    model, modelRuntime, sessionManager: SessionManager.create(cwd, agentDir) });
  try {
    await session.bindExtensions({ mode: 'rpc', onError: e => failures.push(e.error) });
    for (const name of ['store_keys', 'browser']) assert.equal(session.getCallableToolNames().includes(name), all);
    for (const round of all ? [1, 2] : [1]) {
      script = files.map(name => [`read-${name}`, { type: 'function_call', name: 'read',
        arguments: JSON.stringify({ path: name, offset: null, limit: null }),
        id: `fc_${round}_${name}`, call_id: `call_${round}_${name}` }]);
      script.push(['answer', { type: 'message', role: 'assistant', id: `msg_${round}`,
        content: [{ type: 'output_text', text: answer }] }]);
      await session.prompt(`Check both samples, pass ${round}.`);
      assert.equal(session.messages.at(-1).stopReason, 'stop', session.messages.at(-1).errorMessage);
      assert.equal(script.length, 0);
      if (all) {
        script = [['compact', checkpoint(round)]];
        assert((await session.compact()).details.native);
        assert.equal(script.length, 0);
      }
    }
    return rows;
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(failures, []);
  }
}

function check(rows, all) {
  assert.equal(rows.length, all ? 8 : 3);
  const { input: initial, ...envelope } = JSON.parse(rows[0].json);
  assert.deepEqual(initial.map(x => x.type ?? x.role), ['additional_tools', 'developer', 'user']);
  assert.equal(envelope.model, modelId);
  assert(envelope.prompt_cache_key);
  assert.equal(envelope.tools, undefined); // Declarations are in the measured input.
  const names = initial[0].tools.map(t => t.name);
  assert(names.includes('read') && names.includes('codemode'));
  for (const name of ['agent_run', 'job_run', 'processes', 'send', 'wait', 'stop', 'compact', 'history', 'archive', 'session'])
    assert.equal(names.includes(name), all, name);
  let previous = [], lastBody;
  return rows.map(({ step, json, zstdBytes }, i) => {
    const request = JSON.parse(json);
    assert(JSON.stringify(request) === json, 'input measurement requires a lossless JSON round trip');
    const { input, ...options } = request;
    assert.deepEqual(options, envelope); // Includes session cache key and reasoning settings.
    assert.equal(JSON.stringify(input.slice(0, 2)), JSON.stringify(initial.slice(0, 2)));
    const body = Buffer.from(json);
    let sharedBytes = 0, shared = 0, prefixBreak;
    while (sharedBytes < body.length && body[sharedBytes] === lastBody?.[sharedBytes]) sharedBytes++;
    while (shared < previous.length && JSON.stringify(input[shared]) === JSON.stringify(previous[shared])) shared++;
    if (step === 'read-alpha') {
      if (i) {
        assert.deepEqual(input.filter(x => x.type === 'compaction'), [checkpoint(1)]);
        assert(!input.some(x => x.type === 'function_call_output'));
        assert.deepEqual(input.slice(2).map(x => x.type === 'compaction' ? x.type : x.role),
          ['user', 'compaction', 'user', 'assistant', 'user']);
        assert.equal(input[2].content[0].text, 'Check both samples, pass 1.');
        assert.equal(input[4].content[0].text, 'The history tool includes messages and tool results from before compaction.');
        assert.equal(input[5].content[0].text, answer);
        assert.equal(input[6].content[0].text, 'Check both samples, pass 2.');
        prefixBreak = 'checkpoint replay';
      }
    } else if (step === 'compact') {
      assert.deepEqual(input.at(-1), { type: 'compaction_trigger' });
      assert.equal(shared, previous.length, 'compaction changed the chat prefix');
      assert.equal(input.length, shared + 1);
    } else {
      assert.equal(shared, previous.length, step);
      assert.deepEqual(input.slice(shared).map(x => x.type), ['function_call', 'function_call_output']);
      assert.equal(input.at(-1).output, `Sample ${step === 'read-beta' ? 'alpha' : 'beta'}: λ = 42\n`);
    }
    const row = { jsonBytes: body.length, zstdBytes, inputBytes: Buffer.byteLength(JSON.stringify(input)),
      tools: names.length, inputItems: input.length, previousInputItems: previous.length,
      sharedInputItems: shared, sharedJsonBytes: sharedBytes, prefixBreak };
    previous = input;
    lastBody = body;
    return row;
  });
}

if (process.permission) {
  for (const name of files) writeFileSync(name, `Sample ${name}: λ = 42\n`);
  const original = suite.filter(path => basename(path) !== 'system.ts');
  console.log(JSON.stringify([await measure([]), await measure(original), await measure(suite)]));
} else {
  const [, , option, python] = process.argv;
  assert(process.argv.length === 2 || (process.argv.length === 4 && option === '--tiktoken' && python));
  const [stock, original, all] = runCell(import.meta.filename, []);
  const baseline = check(stock, false), without = check(original, true), candidate = check(all, true);
  // In the two Bitter Pi runs, only the developer message may change.
  for (const [i, row] of original.entries()) {
    const [tools, prompt, ...rest] = JSON.parse(row.json).input;
    const [current, replacement, ...tail] = JSON.parse(all[i].json).input;
    assert.deepEqual(current, tools);
    assert.deepEqual(tail, rest);
    assert.match(prompt.content, /Use codemode to batch/);
    assert.match(replacement.content, /Code Mode runs JavaScript/);
    assert.match(replacement.content, /inspect and control the user’s browser/);
    assert.match(replacement.content, /context usage, the automatic compaction threshold/);
  }
  // Pair only identical user/tool traffic; stock Pi has no Bitter Pi native checkpoint.
  for (const [i, row] of stock.entries()) {
    assert.equal(row.step, all[i].step);
    assert.deepEqual(JSON.parse(row.json).input.slice(2), JSON.parse(all[i].json).input.slice(2));
  }
  const inputs = [...stock, ...original, ...all].map(r => JSON.parse(r.json).input);
  const counts = python && tokenize(inputs.flatMap(input => [JSON.stringify(input), input[1].content]), python);
  [...baseline, ...without, ...candidate].forEach((r, i) => {
    r.promptBytes = Buffer.byteLength(inputs[i][1].content);
    if (counts) [r.inputJsonO200k, r.promptO200k] = counts.slice(i * 2, i * 2 + 2);
  });
  for (const [i, row] of candidate.entries()) {
    const base = baseline[i];
    console.log(JSON.stringify({ model: `openai-codex/${modelId}`, round: i < 4 ? 1 : 2, step: all[i].step,
      stock: base, withoutSystem: without[i], all: row, extraJsonBytes: base && row.jsonBytes - base.jsonBytes,
      extraInputBytes: base && row.inputBytes - base.inputBytes,
      extraInputJsonO200k: base && python && row.inputJsonO200k - base.inputJsonO200k }));
  }
}
