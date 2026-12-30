# Model evaluations

- **Can a model recover a fact that’s missing from a summary?** [Retrieval after compaction](#retrieval-after-compaction) compares answers with and without a reminder about the original transcript.
- **Can another model pick up the task?** [Model switching](#model-switching) compares two ways of asking the first model for a handoff.

Use the [offline checks](#offline-checks) to test the runners without calling a model. For startup time, typing delays and memory use, see the [benchmarks](../benchmarks/README.md).

## Offline checks

Run from the repository root with Node.js 24. The evidence test needs Bash and `grep` on `/usr/bin:/bin`.

```sh
npm ci --include=dev
npm run eval
```

The checks use scripted replies to test scoring, answer-key consistency and Pi’s native compaction requests. They don’t independently verify the answers or measure how well a live model performs.

The [evidence test](evidence.mjs) starts with two compactions already in the conversation. A Bash job reports the failing suite and exit code. A Code Mode script searches the [History export](../docs/context.md#history) for the failure and the first successful retry, if any. It must match out-of-order results to calls and ignore retries on abandoned branches. The test allows 24 KiB of serialized messages per simulated provider request. That limit doesn’t apply to the export.

To [check a fix for lost Jobs output](continue/), run this separate test in a checkout with Git history:

```sh
bash evals/continue/check.sh
```

## Live evaluations

**These runs use your Pi provider credentials and can incur charges.** Replace `PROVIDER/MODEL` with a built-in Pi model ID. Append case IDs to run just those cases, or omit them to run the whole group. Both runners print one JSON record per case and a final summary. They don’t save model replies. See [request limits](#request-limits) before running a full group.

### Retrieval after compaction

In `audit`, the summary mentions the batch that passed. The question asks for the reference returned by the batch that failed. Run it alongside three other cases:

```sh
node evals/recovery.mjs --live PROVIDER/MODEL --reverse audit replacement visible negative
```

Each of the [ten cases](recovery-cases.mjs) starts after two simulated compactions. The model gets `history` and `read` in both attempts. Only `on` adds a reminder that History includes earlier messages and tool results. The runner alternates which attempt goes first. `--reverse` starts with `off` instead of `on`.

The model can read a virtual transcript and, in some cases, a ticket. The runner never opens a model-supplied path on the host. It scores the answer, not the steps: after trimming surrounding whitespace, the answer must match exactly, including case.

Compare `correct` with requests, tool output bytes and input tokens (including cache reads). `fromFile` means a transcript read returned the expected string. A ticket read doesn’t count. This records what the model saw, not what it relied on: even `unknown` can be correct and appears in the instructions.

### Model switching

Use an `openai` or `openai-codex` Responses model that supports native compaction as the source. Pick a reader with `--reader`, or omit it to use the source in both roles:

```sh
node evals/run.mjs holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
```

The source makes one native checkpoint and writes two summaries from it. `current` uses the [Checkpoints prompt](../src/checkpoints/native.ts). `baseline` uses a [comparison prompt](continuation.mjs). The reader gets each summary separately with the same question, without the original conversation. The baseline goes first for odd-numbered cases, the current prompt for even ones.

Choose `design` for the [development cases](design/) or `holdout` for a [separate comparison set](holdout/). Both sets and their answer keys are public. The [long cases](long/continuation.json) add simulated logs **and** shorten the baseline prompt. Differences across sets can’t tell you the effect of conversation length alone.

The summary that leads to more correct fields wins. The [scorer](score.mjs) reports:

- `correct`: number of expected fields that match after converting numbers to strings and trimming surrounding whitespace.
- `exact`: whether the whole parsed JSON object matches, including types, whitespace in strings and the set of keys.
- `bytes`: size of the handoff summary, not the reader’s answer.

## Request limits

| Evaluation | Requests per case | Timeout per request | Output token limit per request |
| --- | --- | ---: | --- |
| Retrieval | Up to 5 with the reminder and 5 without | 45 s | 1,024 |
| Model switching | 5: one checkpoint, two summaries, two answers | 60 s | 20,000 for compaction, 4,096 otherwise |

Token limits apply where supported. In retrieval, an attempt counts as a miss if the model asks for more than six tool calls in one reply or runs out of requests without answering. In either evaluation, an inference error stops the run. Neither runner retries failed requests.
