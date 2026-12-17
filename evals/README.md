# Testing tool use and conversation recovery

These tests cover a few specific questions. Can a model choose the right tool? Can it recover an earlier decision after compaction? How much of a conversation survives a switch to another model? The cases and answer keys are public, so treat them as regression tests rather than a general measure of an agent’s ability.

## Run the offline checks

From the checkout, with Node 24 and the development dependencies installed, run:

```sh
npm run eval
```

The offline checks use scripted replies. They exercise the test cases, reference answers, scoring rules and native checkpoint hooks without sending anything to a provider. The model makes its own choices only in [live runs](#running-with-a-model).

One offline check, `node evals/evidence.mjs`, also runs two tasks in Pi with Jobs, QuickJS and History. In the first turn, a script identifies a failing test suite by reading a nonzero exit code. In the second, another script looks for the first failure and the first subsequent success, if any. It has to search more than 2,000 entries across two compactions. Calls finish out of order, and an abandoned branch contains a misleading success.

The scorer must reject four wrong answers. The report includes outcomes, tool calls, answer sizes and the largest set of serialized messages sent to the scripted provider. The 24 KiB limit applies to those messages, not the full request or a token count.

## Running with a model

Live runs use your usual Pi credentials and **can incur charges**. Replace `PROVIDER/MODEL` with a built-in Pi model ID. Only the inputs go to the model. The commands write metrics as JSON Lines to stdout, without saving replies or sending telemetry.

For the tool and continuation tests, use `design` while making changes and reserve `holdout` for comparisons. You can list case IDs after the options. Leaving them out runs the entire selected group.

### Does the History reminder help?

```sh
node evals/recovery.mjs --live PROVIDER/MODEL --reverse audit replacement visible negative
```

Each of the ten cases runs twice on the same Pi branch after two simulated compactions. Both runs use the same tools and the same transcript exported by History. Only one includes the reminder that earlier messages and results are still available. The order alternates between cases. `--reverse` flips the starting order.

The model decides whether to look up anything. It can read the synthetic transcript and, in some cases, a separate ticket. The runner validates requests against a table of virtual files. It never opens a model-supplied path on the host or runs shell commands.

The final answer must match the expected value exactly after trimming whitespace. Case matters, and sometimes the answer is `unknown`. The `fromFile` flag tells you the returned text contained the answer string. It doesn’t establish that the model used it. Compare accuracy with request counts, returned bytes and input volume including cache reads.

Each run allows five requests, six tool calls per step and 45 seconds per request, with no retries. Running all ten pairs can take up to 100 requests. Running out of requests counts as a miss. A transport error invalidates the run.

### Which tool does the model choose?

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch silence
```

There are 16 design cases and 15 holdout cases. A temporary Pi session captures the actual tool declarations, including Code Mode and synthetic worker and explorer profiles. Only the `handoff` case grants access to the parent conversation.

The model gets one response per case. The scorer expects one direct call with matching arguments. It accepts documented defaults, unordered agent groups and optional display labels unless the prompt asks for a particular label. A valid Code Mode wrapper can still miss that criterion. The runner never executes the proposed calls or scripts.

The Jobs cases distinguish stopping a process from silencing its notification. They also cover starting a job, requesting a notification after exit, listing pending notifications, checking status, reading from a byte offset and waiting with a time limit.

### What survives a model switch?

```sh
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
node evals/run.mjs continuation long --live openai-codex/MODEL --reader PROVIDER/MODEL
```

The source must be an `openai` or `openai-codex` Responses model that supports native compaction. The reader defaults to the source model. It sees only a text summary and a question.

Each case takes five requests. The source creates one checkpoint and writes two summaries from it, one with a fixed comparison prompt and one with the [current prompt](../src/checkpoints/native.ts). The order alternates. The reader then answers the same question independently from each summary.

There are six design cases, four holdout cases and six long cases. The long cases use a shorter comparison prompt and about 21 KB of simulated logs per case. They include corrections, conflicting accounts and interrupted work. The other cases keep the original comparison prompt.

Each correct field earns credit. Numbers must match and strings are trimmed. An exact object must contain the requested strings and no extra keys. The summary with more correct fields wins. Review individual misses, particularly claims about permission or completed work. `unknown` means the reader expressed uncertainty. `contradicted` means it gave the opposite yes/no answer. Both count as misses. Summary sizes are in bytes.

The tool and continuation tests run requests sequentially, with a 60-second timeout and no retries. Where supported, the limit is 20,000 tokens for native compaction requests and 4,096 for ordinary responses. An inference error stops the run. Compare complete runs using the same models, inputs and scoring rules.
