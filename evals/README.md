# Testing tool use and conversation recovery

These tests ask three questions: does a model choose the right tool, can it find an earlier result after compaction, and can another model pick up the work from a summary? The cases and answer keys are public.

## Run the offline checks

From the checkout with Node 24 and the development dependencies installed, run:

```sh
npm run eval
```

This checks answer keys, scoring rules and native compaction using scripted replies. To measure a model’s answers, use the [live tests](#running-with-a-model).

One offline test, `node evals/evidence.mjs`, checks whether a script can reconstruct a test failure using [Jobs](../docs/jobs.md) and [History](../docs/context.md#history). The first Code Mode script runs a job and saves the name of the failing suite and its exit code. The second searches more than 2,000 entries across two compactions for the first failure and the first successful retry, if any.

The order of the results alone can be misleading. Calls finish out of order, and a successful retry on an abandoned branch doesn’t count. The test rejects four incorrect answers and limits the serialized messages sent to the scripted provider to 24 KiB.

## Running with a model

Live runs **can incur charges**. Replace `PROVIDER/MODEL` with a built-in Pi model ID. The commands print one JSON record per line and don’t save replies.

The examples select individual cases by listing their IDs at the end of the command. Omit the IDs to run the whole group. For tool selection and model switches, use the `design` group while making changes and reserve `holdout` for comparisons.

### Does the History reminder help?

After two simulated compactions, the model gets a question about earlier work. It can search the transcript and, in some cases, a separate ticket. Each case runs twice on the same branch with the same tools and transcript. Only one run reminds the model that earlier messages and results are still available.

```sh
node evals/recovery.mjs --live PROVIDER/MODEL --reverse audit replacement visible negative
```

This selects four of the ten cases. The order of the two runs alternates between cases. `--reverse` flips the starting order. The runner serves virtual files, so requests never open a model-supplied path on the host or execute shell commands.

Answers must match exactly after trimming whitespace. Case matters, and sometimes the answer is `unknown`. `fromFile` means the text returned by a tool contained the answer string. It doesn’t establish that the model used it. Compare accuracy with request counts, bytes returned and input volume including cache reads.

Each run allows five requests, six tool calls per step and 45 seconds per request, with no retries. All ten pairs can take up to 100 requests. Running out of requests counts as a miss. A transport error invalidates the run.

### Which tool does the model choose?

The model gets one response to choose a tool and supply its arguments. For example, the Jobs cases distinguish stopping a process from silencing its notification. Other cases ask the model to start a job, request a notification after exit, list jobs, check status, read from a byte offset or wait with a time limit.

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch silence
```

There are 16 design cases and 15 holdout cases. A temporary Pi session supplies the actual tool declarations, including Code Mode and two test profiles, `worker` and `explorer`. Only the `handoff` case grants access to the parent conversation.

The scorer checks for one direct call with matching arguments. It accepts documented defaults, unordered agent groups and optional display labels unless the prompt asks for a particular label. A working Code Mode script can still miss the direct-call criterion. The runner scores proposed calls without executing them.

### What survives a model switch?

When a model can’t use another model’s native checkpoint, it may need a text summary. This test compares two ways of asking for that summary. The **source** model creates a checkpoint and writes both summaries. The **reader** gets one summary at a time and answers the same question independently from each.

```sh
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
node evals/run.mjs continuation long --live openai-codex/MODEL --reader PROVIDER/MODEL
```

The source must be an `openai` or `openai-codex` Responses model that supports native compaction. Omit `--reader` to use the source model for both roles. Each case takes five requests. The source alternates which prompt it uses first: a fixed comparison prompt or the [Checkpoints prompt](../src/checkpoints/native.ts).

There are six design cases, four holdout cases and six long cases. Each long case adds about 21 KB of simulated logs and uses a shorter comparison prompt. These cases include corrections, conflicting accounts and interrupted work.

Each correct field earns credit. Numbers must match and strings are trimmed. When a case requires an exact object, it must contain the requested strings and no extra keys. The summary with more correct fields wins. Both `unknown` (uncertainty) and `contradicted` (the opposite yes/no answer) count as misses. Summary sizes are in bytes.

### Request limits

The tool and model-switch tests run requests sequentially, with a 60-second timeout and no retries. Where supported, the limit is 20,000 tokens for native compaction requests and 4,096 for ordinary responses. An inference error stops the run.
