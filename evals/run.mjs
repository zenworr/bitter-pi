import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expand, pair, user } from './continuation.mjs';
import { choice } from './score.mjs';

function surfaces() {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'bitter-eval-'));
  try {
    const { main, delegated } = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'surface.mjs')], {
      cwd, timeout: 30000, env: { HOME: cwd, TMPDIR: cwd, PI_CODING_AGENT_DIR: join(cwd, 'agent'), PI_OFFLINE: '1' },
    }));
    assert(main.tools.some(t => t.name === 'codemode'));
    assert(!main.tools.some(t => ['store_keys', 'browser', 'parent_history'].includes(t.name)));
    const code = main.systemPrompt.match(/<codemode>([^]*?)<\/codemode>/)?.[1];
    assert.match(code, /\bstore_keys\b/);
    assert.match(main.tools.find(t => t.name === 'codemode').description, /tools\.browser\b/);
    assert.doesNotMatch(JSON.stringify(delegated), /\bbrowser\b/i);
    const roster = main.tools.find(t => t.name === 'agent_run').description;
    assert.match(roster, /worker:.*example\/astra.*example\/terra/);
    assert.match(roster, /explorer:.*example\/terra.*example\/astra/);
    return id => id === 'handoff' ? delegated : main;
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

const load = (suite, split) => {
  const rows = JSON.parse(readFileSync(new URL(split + '/' + suite + '.json', import.meta.url)));
  return split === 'long' ? rows.map(expand) : rows;
};
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  live: { type: 'string' }, reader: { type: 'string' },
} });
const [suite, split, ...ids] = positionals;
if (!positionals.length && !Object.keys(values).length) {
  const { check } = await import('./check.mjs');
  await check(load, surfaces());
} else {
  assert(['tools', 'continuation'].includes(suite) && (['design', 'holdout'].includes(split) || (suite === 'continuation' && split === 'long')) && values.live &&
    (suite === 'continuation' || !values.reader),
    'Usage: node evals/run.mjs [tools|continuation design|holdout|long --live provider/model [--reader provider/model] [ids...]]');
  const rows = load(suite, split).filter(c => !ids.length || ids.includes(c.id));
  assert(rows.length && (!ids.length || rows.length === ids.length), 'Unknown or duplicate case');
  const surface = suite === 'tools' && surfaces();
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  function resolve(spec) {
    const [provider, ...path] = spec.split('/');
    const model = runtime.getModel(provider, path.join('/'));
    assert(model, 'Expected a built-in Pi chat model: provider/model');
    return model;
  }
  const source = resolve(values.live), reader = resolve(values.reader ?? values.live);
  if (!surface) assert(['openai', 'openai-codex'].includes(source.provider) && source.api.endsWith('-responses'),
    'Continuation needs a native OpenAI Responses checkpoint source');

  // One completion only. No agent loop, tool dispatch, or logging of generated content.
  async function request(model, context, options) {
    const answer = await runtime.streamSimple(model, context, {
      transport: 'sse', reasoning: 'low', maxTokens: 4096, maxRetries: 0, disableContinuation: true, ...options,
    }).result();
    if (['error', 'aborted'].includes(answer.stopReason)) throw Error('Inference ' + answer.stopReason);
    return answer;
  }
  const totals = surface ? { exact: 0 } : { currentWins: 0, baselineWins: 0, ties: 0 };
  for (const row of rows) {
    const { id } = row;
    if (surface) {
      const context = surface(id);
      const answer = await request(source, { ...context, messages: [user(row.prompt)] }, { signal: AbortSignal.timeout(60000) });
      const calls = answer.content.filter(b => b.type === 'toolCall');
      const exact = ['toolUse', 'stop'].includes(answer.stopReason) && choice(row, calls, context.tools);
      console.log(JSON.stringify({ id, exact, calls: calls.length, rightTool: calls.length === 1 && calls[0].name === row.call.name }));
      totals.exact += Number(exact);
    } else {
      const result = await pair(row, source, reader, request);
      console.log(JSON.stringify({ id, ...result }));
      for (const [arm, score] of Object.entries(result)) {
        const sum = totals[arm] ??= {};
        for (const k of ['exact', 'correct', 'total', 'malformed', 'bytes']) sum[k] = (sum[k] ?? 0) + Number(score[k]);
      }
      const delta = result.current.correct - result.baseline.correct;
      const win = delta > 0 ? 'currentWins' : delta < 0 ? 'baselineWins' : 'ties';
      totals[win]++;
    }
  }
  console.log(JSON.stringify({ suite, split, cases: rows.length, ...totals }));
}
