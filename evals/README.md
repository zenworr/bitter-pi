# Model evaluations

The evaluation suite measures [tool selection](#tool-selection), [information retrieval after compaction](#retrieval-after-compaction) and [task continuity across models](#model-switching). Prompts and answer keys are public. For runtime performance, see the [benchmarks](../benchmarks/README.md).

## Offline checks

Run from the repository root with Node.js 24 and the development dependencies installed:

```sh
npm run eval
```

The offline checks validate the answer keys, scoring rules and native compaction using scripted responses. They don’t measure model accuracy.

The [evidence test](evidence.mjs) verifies that [History](../docs/context.md#history) preserves command results across two compactions. A script identifies the failing suite, exit code and first successful retry in a transcript of over 2,000 entries. The test covers out-of-order results and abandoned branches. It limits the serialized messages sent to the provider to 24 KiB.

## Live evaluations

**Live runs can incur charges.** Replace `PROVIDER/MODEL` with a built-in model ID available in Pi. Each command prints one JSON record per line without saving replies.

Append case IDs to run a subset. Omit them to run the full group. For tool selection and model switching, use the `design` set during development and reserve `holdout` for comparisons.

### Tool selection

The scorer checks a single proposed tool call without executing it. The `branch` case expects `history()` for a transcript of the current branch, including tool calls from before compaction.

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch
```

There are 16 design cases and 15 holdout cases. A temporary Pi session supplies the actual tool definitions, including Code Mode and profiles for `worker`, `explorer` and `reader`. Only `handoff` grants access to the parent conversation.

Scoring accepts documented defaults, IDs in any order and optional labels unless the prompt specifies a label. A Code Mode program can fail a case that requires a direct tool call.

### Retrieval after compaction

Each of ten cases runs twice after two simulated compactions, once with a reminder that earlier messages and tool results are available and once without it. The order alternates between cases. `--reverse` flips the starting order.

```sh
node evals/recovery.mjs --live PROVIDER/MODEL --reverse audit replacement visible negative
```

The model can search a transcript and sometimes a separate ticket. The runner serves virtual files. It doesn’t execute shell commands or open paths supplied by the model on the host.

The answer must match exactly after trimming whitespace. Case matters, and the correct answer is sometimes `unknown`. A `fromFile` result means the text a tool returned contained the answer string. It doesn’t prove the model used it. Compare accuracy alongside requests, returned bytes and input volume including cache reads.

Each run allows five requests and six tool calls per step. A request times out after 45 seconds. The full set of ten pairs can take up to 100 requests. Running out of requests counts as a miss. A transport error invalidates the run.

### Model switching

This test compares two prompts for handing off a conversation when a model can’t use the original checkpoint. The source model creates one checkpoint and writes two summaries: one with a fixed comparison prompt and one with the [Checkpoints prompt](../src/checkpoints/native.ts). The reader gets each summary separately and answers the same question. The test alternates which prompt goes first.

```sh
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
node evals/run.mjs continuation long --live openai-codex/MODEL --reader PROVIDER/MODEL
```

The source must be an `openai` or `openai-codex` Responses model with native compaction. Omit `--reader` to use the source for both roles. Each case takes five requests. There are six design cases, four holdout cases and six long cases. Each long case adds about 21 KB of simulated logs and uses a shorter comparison prompt.

The summary that yields more correct fields wins. Numbers must match. The scorer trims strings and, for exact objects, rejects extra keys. It distinguishes `unknown` from `contradicted` (the opposite yes/no answer) but scores both as misses. Summary sizes are in bytes.

## Request limits

Tool selection and model switches run one request at a time with a 60-second timeout. Where supported, the limits are 20,000 tokens for native compaction and 4,096 for ordinary responses. An inference error stops the run. None of the live tests retry failed requests.
