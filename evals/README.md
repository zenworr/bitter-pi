# Testing how models use Bitter Pi

The cases in this directory cover choosing a tool, finding an earlier result after compaction and picking up a task after a model switch. The prompts and answer keys are public.

## Run the offline checks

From the checkout, with Node.js 24 and the development dependencies installed, run:

```sh
npm run eval
```

This checks the answer keys, scoring rules and native compaction with scripted responses. It doesn’t measure a live model’s accuracy.

One [test](evidence.mjs) starts a [job](../docs/jobs.md) that fails. After two compactions, another script has to find the failing suite, its exit code and the first successful retry, if any. It can search more than 2,000 entries with [History](../docs/context.md#history).

The order of the results can be misleading. A later command can finish first, and a passing test on an abandoned branch doesn’t count. The check rejects four wrong answers and caps the serialized messages sent to the scripted provider at 24 KiB.

## Run with a model

**Live runs can incur charges.** Start with a single case. Replace `PROVIDER/MODEL` with a built-in model ID available in Pi. The commands below print one JSON record per line and don’t save the replies.

Put case IDs at the end of a command to select examples, or omit them to run the whole group. For tool selection and model switches, use `design` while developing and save `holdout` for comparisons.

### Choosing a tool

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch
```

In `branch`, the user asks for a transcript of the current branch, including tool calls from before compaction. The expected response is one `history()` call. Other cases distinguish waiting for a question from waiting for a final answer, or closing a command’s input from stopping it.

There are 16 design cases and 15 holdout cases. A temporary Pi session supplies the actual tool definitions, including Code Mode and profiles for `worker`, `explorer` and `reader`. Only `handoff` grants access to the parent conversation.

The model gets one response. The scorer checks the proposed call without executing it. It accepts documented defaults, groups of IDs in any order and optional labels unless the prompt asks for a particular label. A correct Code Mode program can still miss a case that requires a direct tool call.

### Finding earlier results after compaction

```sh
node evals/recovery.mjs --live PROVIDER/MODEL --reverse audit replacement visible negative
```

This selects four of ten cases. Each case asks about earlier work after two simulated compactions. The model can search a transcript and sometimes a separate ticket. The runner serves virtual files. It doesn’t execute shell commands or open paths supplied by the model on the host.

Each case runs twice with the same tools and conversation. One run reminds the model that earlier messages and results are available. The other omits that reminder. The order alternates between cases. `--reverse` flips the starting order.

The answer must match exactly after trimming whitespace. Case matters, and the correct answer is sometimes `unknown`. A `fromFile` result means the text a tool returned contained the answer string. It doesn’t prove the model used it. Compare accuracy alongside requests, returned bytes and input volume including cache reads.

Each run allows five requests and six tool calls per step. A request times out after 45 seconds. The full set of ten pairs can take up to 100 requests. Running out of requests counts as a miss. A transport error invalidates the run.

### Continuing a task with another model

```sh
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
node evals/run.mjs continuation long --live openai-codex/MODEL --reader PROVIDER/MODEL
```

When a model can’t use another model’s native checkpoint, it may need a text summary. The source model creates one checkpoint and writes two summaries: one with a fixed comparison prompt and one with the [Checkpoints prompt](../src/checkpoints/native.ts). The reader gets each summary separately and answers the same question. The test alternates which prompt goes first.

The source must be an `openai` or `openai-codex` Responses model with native compaction. Omit `--reader` to use the source for both roles. Each case takes five requests. There are six design cases, four holdout cases and six long cases. Each long case adds about 21 KB of simulated logs and uses a shorter comparison prompt.

The summary that yields more correct fields wins. Numbers must match. The scorer trims strings and, for exact objects, rejects extra keys. It distinguishes `unknown` from `contradicted` (the opposite yes/no answer) but scores both as misses. Summary sizes are in bytes.

### Request limits

Tool selection and model switches run one request at a time with a 60-second timeout. Where supported, the limits are 20,000 tokens for native compaction and 4,096 for ordinary responses. An inference error stops the run. None of the live tests retry failed requests.
