// node benchmarks/prefix.mjs [--no-codemode] [--tiktoken /path/to/offline/venv/bin/python]
// node benchmarks/prefix.mjs --stress [cycles]
// Local Codex SSE request prefixes, not cache hits. No provider usage numbers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { runCell, suite } from './offline.mjs';

const stress = process.argv[2] === '--stress';
const codeMode = process.argv[2] !== '--no-codemode';
const cycles = stress ? Number(process.argv[3] ?? 128) : 0;
const modelId = 'gpt-6-luna';
const files = ['alpha', 'beta'];
const answer = 'Both samples checked. '.repeat(16);
const historyNote = 'The history tool includes messages and tool results from before compaction.';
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
  const settingsManager = SettingsManager.inMemory({ defaultTools: codeMode ? ['+codemode'] : undefined, transport: 'sse',
    cacheWarming: 'off', retry: { enabled: false, provider: { maxRetries: 0 } },
    compaction: { enabled: false, keepRecentTokens: stress ? 4096 : 40 } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    additionalExtensionPaths: paths, extensionFactories: codeMode ? [createCodemodeExtension()] : [] });
  await resourceLoader.reload();
  const { extensions, errors } = resourceLoader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, paths.length + Number(codeMode));
  const model = { ...getBuiltinModel('openai-codex', modelId), baseUrl: 'https://offline.invalid' };
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const claim = btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }));
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.checkAuth = async () => ({ type: 'api_key' });
  modelRuntime.getAuth = async () => ({ auth: { apiKey: `dummy.${claim}.dummy` } });
  const rows = [], failures = [], script = [];
  const stream = modelRuntime.streamSimple.bind(modelRuntime);
  modelRuntime.streamSimple = (m, context, opts) => stream(m, context, { ...opts,
    fetch(url, { body, headers }) {
      assert.equal(url, 'https://offline.invalid/codex/responses');
      assert.equal(headers.get('content-encoding'), 'zstd');
      const [step, item] = script.shift();
      rows.push(stress ? body : { step, json: zstdDecompressSync(body).toString(), zstdBytes: body.byteLength });
      return reply(item);
    },
  });
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
    model, modelRuntime, sessionManager: SessionManager.create(cwd, agentDir) });
  try {
    await session.bindExtensions({ mode: 'rpc', onError: e => failures.push(e.error) });
    for (const name of ['store_keys', 'browser', 'computer']) assert.equal(session.getCallableToolNames().includes(name), all);
    if (stress) return await checkpoints(session, script, rows);
    for (const round of all ? [1, 2] : [1]) {
      script.push(...files.map(name => read(round, name)), message(round));
      await session.prompt(`Check both samples, pass ${round}.`);
      assert.equal(session.messages.at(-1).stopReason, 'stop', session.messages.at(-1).errorMessage);
      assert.equal(script.length, 0);
      if (all) {
        script.push(['compact', checkpoint(round)]);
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

function read(round, path) {
  return [`read-${path}`, { type: 'function_call', name: 'read',
    arguments: JSON.stringify({ path, offset: null, limit: null }),
    id: `fc_${round}_${path}`, call_id: `call_${round}_${path}` }];
}

function message(round, text = answer) {
  return ['answer', { type: 'message', role: 'assistant', id: `msg_${round}`,
    content: [{ type: 'output_text', text }] }];
}

function checkTools(initial, all) {
  const names = initial[0].tools.map(t => t.name);
  for (const name of ['read', 'bash', 'edit', 'write']) assert(names.includes(name), name);
  assert.equal(names.includes('codemode'), codeMode);
  for (const name of ['browser', 'computer']) assert.equal(names.includes(name), all && !codeMode, name);
  for (const name of ['agent_run', 'job_run', 'processes', 'send', 'wait', 'stop', 'compact', 'history', 'archive', 'session'])
    assert.equal(names.includes(name), all, name);
  return names;
}

// The two nonempty tool arrays have the same framing. Charging a comma per tool
// therefore gives the exact difference, including changes to Pi's own tools.
function initialDelta(stock, all) {
  const bytes = item => Buffer.byteLength(JSON.stringify(item));
  const tools = new Map();
  for (const [input, sign] of [[stock, -1], [all, 1]]) {
    for (const tool of input[0].tools) {
      tools.set(tool.name, (tools.get(tool.name) ?? 0) + sign * (bytes(tool) + 1));
    }
  }
  const prompt = bytes(all[1]) - bytes(stock[1]);
  const declarations = [...tools.values()].reduce((sum, n) => sum + n, 0);
  assert.equal(declarations, bytes(all[0]) - bytes(stock[0]));
  assert.equal(declarations + prompt, bytes(all) - bytes(stock));
  return { declarations, prompt, tools: Object.fromEntries([...tools].filter(([, n]) => n)) };
}

function check(rows, all) {
  assert.equal(rows.length, all ? 8 : 3);
  const { input: initial, ...envelope } = JSON.parse(rows[0].json);
  assert.deepEqual(initial.map(x => x.type ?? x.role), ['additional_tools', 'developer', 'user']);
  assert.equal(initial[2].content[0].text, 'Check both samples, pass 1.');
  assert.equal(envelope.model, modelId);
  assert(envelope.prompt_cache_key);
  assert.equal(envelope.tools, undefined); // Declarations are in the measured input.
  const names = checkTools(initial, all);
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
        assert.equal(input[4].content[0].text, historyNote);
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
      const path = step === 'read-beta' ? 'alpha' : 'beta';
      checkCall(previous, input, read(i < 4 ? 1 : 2, path)[1], `Sample ${path}: λ = 42\n`, all);
    }
    const row = { jsonBytes: body.length, zstdBytes, inputBytes: Buffer.byteLength(JSON.stringify(input)),
      tools: names.length, inputItems: input.length, previousInputItems: previous.length,
      sharedInputItems: shared, sharedJsonBytes: sharedBytes, prefixBreak };
    previous = input;
    lastBody = body;
    return row;
  });
}

// No usage in the SSE fixture. Only the duration and UTC clock vary between runs.
function checkMeter(item, output) {
  const text = item.content[0].text;
  assert.deepEqual(item, { role: 'user', content: [{ type: 'input_text', text }] });
  const tokens = output && Math.ceil(output.length / 4);
  const cost = tokens >= 1000 ? `${Math.round(tokens / 100) / 10}k` : tokens;
  const prefix = '[Pi] ctx ?/272k • ' + (output ? `tools +${cost}/` : '');
  assert(text.startsWith(prefix), text);
  const fields = text.slice(prefix.length).split(' • ');
  assert.equal(fields.length, output ? 2 : 1);
  if (output) assert.match(fields[0], /^\d+(?:ms|s|m\d+s)$/);
  assert.match(fields.at(-1), /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d UTC$/);
}

function checkCall(before, after, call, output, metered) {
  assert.equal(after.length, before.length + (metered ? 3 : 2));
  assert(JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before), 'changed request prefix');
  assert.deepEqual(after[before.length], { ...call, status: 'completed' });
  assert.deepEqual(after[before.length + 1], { type: 'function_call_output', call_id: call.call_id, output });
  if (metered) checkMeter(after.at(-1), output);
}

// Exclude validated readings only to pair independent runs and isolate their byte cost.
const isMeter = x => x.role === 'user' && x.content[0].text.startsWith('[Pi] ctx ');
const traffic = input => input.filter(x => !isMeter(x));
const meterBytes = input => input.filter(isMeter).reduce((n, item) => n + 1 + Buffer.byteLength(JSON.stringify(item)), 0);

function tails(samples) {
  samples.sort((a, b) => a - b);
  return { median: (samples[(samples.length - 1) >> 1] + samples[samples.length >> 1]) / 2,
    p95: samples[Math.ceil(samples.length * .95) - 1], max: samples.at(-1) };
}

// Model calls compact after twelve reads. Pi settles, cuts, resumes, reads once more and answers.
async function checkpoints(session, script, rows) {
  const paths = Array.from({ length: 12 }, (_, i) => `report${i}`);
  const durations = [], compactions = [], delays = [];
  let startCut, latest, previous, retained = [];
  let requests = 0, jsonBytes = 0, meterInputBytes = 0, zstdBytes = 0, maxRequestBytes = 0, checkpointBytes = 0;
  session.subscribe(event => {
    if (event.type === 'compaction_start') startCut = performance.now();
    if (event.type === 'compaction_end') {
      compactions.push(performance.now() - startCut);
      latest = event.result;
    }
  });
  for (let round = 1; round <= cycles; round++) {
    const reports = paths.map((path, i) => {
      const text = Array.from({ length: 400 + (round * 17 + i * 31) % 80 }, (_, j) =>
        `Batch ${round}, partition ${i}, item ${j}: verified ${round * i + j} records against the previous snapshot in ${j * i + 1} ms.\n`).join('');
      writeFileSync(path, text);
      return text;
    });
    // Two of these prompts fit the 8192-token replay allowance; three do not.
    const prompt = `Compare these samples with batch ${round}:\n` + reports[0].slice(0, 12288);
    const item = { ...checkpoint(round), encrypted_content: createHash('shake256', { outputLength: 24576 + round % 7 * 4096 })
      .update(prompt).digest('base64') };
    const verification = `Batch ${round} verified.`;
    writeFileSync('verify', verification);
    const cut = { type: 'function_call', name: 'compact', arguments: '{}', id: `fc_cut_${round}`, call_id: `call_cut_${round}` };
    script.push(...paths.map(path => read(round, path)), ['request', cut], ['compact', item],
      read(round, 'verify'), message(round, verification));

    const start = performance.now();
    let last = start, delay = 0;
    const sample = () => { const t = performance.now(); delay = Math.max(delay, t - last - 5); last = t; };
    const timer = setInterval(sample, 5);
    try { await session.prompt(prompt); } finally { clearInterval(timer); sample(); }
    durations.push(performance.now() - start);
    delays.push(delay);
    assert.equal(script.length, 0, session.messages.at(-1).errorMessage);
    assert.equal(session.getLastAssistantText(), verification);
    assert.equal(compactions.length, round);
    assert(latest.details.native);
    assert.deepEqual(latest.details.window.item, item);
    checkpointBytes += item.encrypted_content.length;

    // Decode and check only this cycle, outside the timer.
    const inputs = rows.splice(0).map(body => {
      const json = zstdDecompressSync(body);
      requests++;
      jsonBytes += json.length;
      zstdBytes += body.byteLength;
      maxRequestBytes = Math.max(maxRequestBytes, json.length);
      const { input } = JSON.parse(json);
      meterInputBytes += meterBytes(input); // Every replay includes the item and its comma.
      checkTools(input, true);
      assert.match(input[1].content, /You can compact your working context/);
      return input;
    });
    const [trigger, resume, done] = inputs.splice(-3);
    assert.equal(inputs.length, paths.length + 1);
    const first = inputs[0];
    if (previous) {
      assert(JSON.stringify(first.slice(0, -3)) === JSON.stringify(previous), 'changed cycle prefix');
      assert.equal(first.at(-3).role, 'assistant');
      assert.equal(first.at(-3).content[0].text, `Batch ${round - 1} verified.`);
      checkMeter(first.at(-2));
    } else assert.equal(first.length, 3);
    assert.equal(first.at(-1).content[0].text, prompt);
    paths.forEach((path, i) => checkCall(inputs[i], inputs[i + 1], read(round, path)[1], reports[i], true));
    assert(JSON.stringify(trigger) === JSON.stringify([...inputs.at(-1), { type: 'compaction_trigger' }]),
      'compaction changed the chat prefix or trigger');
    retained = [...retained, first.at(-1)].slice(-2);
    const note = resume.at(-4);
    assert.equal(note.content[0].text, historyNote);
    checkCall([...first.slice(0, 2), ...retained, item, note], resume.slice(0, -1), cut,
      'Compaction requested at the end of this run.', false);
    assert.equal(resume.at(-1).content[0].text, 'Context compacted.');
    checkCall(resume, done, read(round, 'verify')[1], verification, true);
    previous = done;
  }
  return { benchmark: 'checkpoints', model: `openai-codex/${modelId}`, cycles, compactions: compactions.length,
    reads: cycles * (paths.length + 1), requests, jsonBytes, meterInputBytes, zstdBytes, maxRequestBytes, checkpointBytes,
    sessionBytes: statSync(session.sessionManager.getSessionFile()).size, peakMiB: process.resourceUsage().maxRSS / 1024,
    cycleMs: tails(durations), compactionMs: tails(compactions), worstTimerDelayMs: tails(delays) };
}

if (stress) {
  assert(process.argv.length <= 4 && Number.isSafeInteger(cycles) && cycles > 0);
  const result = process.permission ? await measure(suite) : runCell(import.meta.filename, process.argv.slice(2));
  console.log(JSON.stringify(result, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v));
} else if (process.permission) {
  for (const name of files) writeFileSync(name, `Sample ${name}: λ = 42\n`);
  const original = suite.filter(path => basename(path) !== 'system.ts');
  console.log(JSON.stringify([await measure([]), await measure(original), await measure(suite)]));
} else {
  const args = process.argv.slice(codeMode ? 2 : 3);
  const [option, python] = args;
  assert(!args.length || (args.length === 2 && option === '--tiktoken' && python));
  const [stock, original, all] = runCell(import.meta.filename, codeMode ? [] : ['--no-codemode']);
  const baseline = check(stock, false), without = check(original, true), candidate = check(all, true);
  // Apart from the validated clocks, only the developer message may change.
  for (const [i, row] of original.entries()) {
    const [tools, prompt, ...rest] = JSON.parse(row.json).input;
    const [current, replacement, ...tail] = JSON.parse(all[i].json).input;
    assert.deepEqual(current, tools);
    assert.deepEqual(traffic(tail), traffic(rest));
    assert.equal(prompt.content.includes('Use codemode to batch'), codeMode);
    assert.equal(replacement.content.includes('Code Mode runs JavaScript'), codeMode);
    assert.match(replacement.content, /inspect and control the user’s browser/);
    assert.match(replacement.content, /context usage, the automatic compaction threshold/);
  }
  // Pair only identical user/tool traffic; stock Pi has no Bitter Pi native checkpoint.
  for (const [i, row] of stock.entries()) {
    assert.equal(row.step, all[i].step);
    assert.deepEqual(JSON.parse(row.json).input.slice(2), traffic(JSON.parse(all[i].json).input.slice(2)));
  }
  const inputs = [...stock, ...original, ...all].map(r => JSON.parse(r.json).input);
  const counts = python && tokenize(inputs.flatMap(input => [JSON.stringify(input), input[1].content]), python);
  [...baseline, ...without, ...candidate].forEach((r, i) => {
    r.meterInputBytes = meterBytes(inputs[i]);
    r.promptBytes = Buffer.byteLength(inputs[i][1].content);
    if (counts) [r.inputJsonO200k, r.promptO200k] = counts.slice(i * 2, i * 2 + 2);
  });
  for (const [i, row] of candidate.entries()) {
    const base = baseline[i];
    console.log(JSON.stringify({ model: `openai-codex/${modelId}`, codeMode, round: i < 4 ? 1 : 2, step: all[i].step,
      stock: base, withoutSystem: without[i], all: row, extraJsonBytes: base && row.jsonBytes - base.jsonBytes,
      extraInputBytes: base && row.inputBytes - base.inputBytes,
      initialExtraBytes: i === 0 ? initialDelta(inputs[0], JSON.parse(all[0].json).input) : undefined,
      extraInputJsonO200k: base && python && row.inputJsonO200k - base.inputJsonO200k }));
  }
}
