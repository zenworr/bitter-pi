# Model evaluations

The suite measures [tool selection](#tool-selection), [retrieval after compaction](#retrieval-after-compaction) and [task continuity across models](#model-switching). For runtime performance, see the [benchmarks](../benchmarks/README.md).

## Offline checks

From the repository root, install the development dependencies and run the checks with Node.js 24. The evidence test needs Bash and `grep` on `/usr/bin:/bin`.

```sh
npm ci --include=dev
npm run eval
```

`npm run eval` checks answer-key consistency, scoring and native compaction with scripted responses. It doesn’t independently verify the answers or test a live provider.

After two compactions, the [evidence test](evidence.mjs) uses [History](../docs/context.md#history) to identify a failing suite, its exit code and the first successful retry, if any. The script must handle out-of-order results and ignore abandoned branches. The test asserts that serialized messages sent to the simulated provider stay within 24 KiB. That’s not a History output limit.

## Live evaluations

**Live runs can incur charges.** Replace `PROVIDER/MODEL` with a built-in Pi model ID. The runners use Pi’s usual provider credentials. They print one JSON record per case and a final aggregate record, without saving model replies.

Append case IDs to select a subset or omit them to run the full group. For tool selection and model switching, [design](design/) contains development cases and [holdout](holdout/) contains separate cases for comparison. Both sets, including their answer keys, are public. The case files list the IDs.

### Tool selection

Each case asks for one direct tool call. The runner supplies Pi’s tool definitions but never executes the proposal. An equivalent Code Mode program fails the check.

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch
```

`branch` expects `history()` for the current branch. In `handoff`, a delegated agent already has access to a parent snapshot. In `dispatch`, the model must launch a new agent with `inherit_context: true`.

`rightTool` means the model proposed exactly one call with the expected name. `exact` also requires a `toolUse` or `stop` finish, valid arguments and a match after [normalization](score.mjs). For example, `wait` accepts `completionOf` IDs in any order.

### Retrieval after compaction

Each of the [ten cases](recovery-cases.mjs) runs twice after two simulated compactions. Both runs offer History and `read`. Only the reminder that History includes earlier messages and tool results changes. The runner alternates which version goes first. This example selects four cases and reverses the starting order:

```sh
node evals/recovery.mjs --live PROVIDER/MODEL --reverse audit replacement visible negative
```

The runner serves a virtual transcript and, in some cases, a ticket. It never opens model-supplied paths on the host. Answers must match exactly, including case, after trimming surrounding whitespace.

`fromFile` means a `read` of the transcript returned the literal expected string. Ticket reads don’t count. This doesn’t prove the model used the evidence: `unknown` can be the correct answer and appears in the task instructions themselves. Compare accuracy alongside requests, tool output bytes and input tokens (including cache reads).

### Model switching

The source model creates one native checkpoint and writes two handoff summaries from it, one with the [Checkpoints prompt](../src/checkpoints/native.ts) (`current`) and one with a [comparison prompt](continuation.mjs) (`baseline`). The reader answers the same question separately from each summary. The baseline goes first for odd-numbered case IDs, the current prompt for even ones.

```sh
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
```

The source must be an `openai` or `openai-codex` Responses model with native compaction. Omit `--reader` to use the source for both roles. The [long cases](long/continuation.json) add simulated logs **and** use a shorter baseline prompt, so comparisons with the other sets don’t isolate conversation length.

The summary that yields more correct fields wins. For `correct`, the scorer converts numbers to strings and trims surrounding whitespace before comparing each expected field. For `exact`, the entire parsed JSON object must match, including types, whitespace within strings and the set of keys. Summary sizes are in bytes.

## Request limits

| Evaluation | Requests per case | Timeout per request | Output token limit per request |
| --- | ---: | ---: | ---: |
| Tool selection | 1 | 60 s | 4,096 |
| Retrieval | Up to 5 with the reminder and 5 without | 45 s | 1,024 |
| Model switching | 5 | 60 s | 20,000 for compaction, 4,096 otherwise |

Token limits apply where supported. In retrieval, exhausting the request budget without an answer or proposing more than six tool calls in one response ends that attempt as a miss. In all live evaluations, an inference error stops the run. The runners don’t retry failed requests.
