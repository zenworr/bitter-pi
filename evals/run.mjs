import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expand, pair } from './continuation.mjs';

const load = split => {
  const rows = JSON.parse(readFileSync(new URL(split + '/continuation.json', import.meta.url)));
  return split === 'long' ? rows.map(expand) : rows;
};
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  live: { type: 'string' }, reader: { type: 'string' },
} });
const [split, ...ids] = positionals;
if (!positionals.length && !Object.keys(values).length) {
  const { check } = await import('./check.mjs');
  await check(load);
} else {
  assert(['design', 'holdout', 'long'].includes(split) && values.live,
    'Usage: node evals/run.mjs [design|holdout|long --live provider/model [--reader provider/model] [ids...]]');
  const rows = load(split).filter(c => !ids.length || ids.includes(c.id));
  assert(rows.length && (!ids.length || rows.length === ids.length), 'Unknown or duplicate case');
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  function resolve(spec) {
    const [provider, ...path] = spec.split('/');
    const model = runtime.getModel(provider, path.join('/'));
    assert(model, 'Expected a built-in Pi chat model: provider/model');
    return model;
  }
  const source = resolve(values.live), reader = resolve(values.reader ?? values.live);
  assert(['openai', 'openai-codex'].includes(source.provider) && source.api.endsWith('-responses'),
    'Continuation needs a native OpenAI Responses checkpoint source');

  // One completion only. No agent loop, tool dispatch, or logging of generated content.
  async function request(model, context, options) {
    const answer = await runtime.streamSimple(model, context, {
      transport: 'sse', reasoning: 'low', maxTokens: 4096, maxRetries: 0, disableContinuation: true, ...options,
    }).result();
    if (['error', 'aborted'].includes(answer.stopReason)) throw Error('Inference ' + answer.stopReason);
    return answer;
  }
  const totals = { currentWins: 0, baselineWins: 0, ties: 0 };
  for (const row of rows) {
    const { id } = row;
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
  console.log(JSON.stringify({ suite: 'continuation', split, cases: rows.length, ...totals }));
}
