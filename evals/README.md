# Synthetic evals

From the checkout with dev dependencies installed (Node 24+, Pi 1.10.0). The offline check and filtered watch cases require Linux `/usr/bin/jq` and `/usr/bin/prlimit` (base `util-linux` on Debian/Ubuntu). The main `ubuntu-latest` CI job runs `npm run check` without installing jq; the separate Jobs platform job already expects jq on the runner.

```sh
npm run eval
```

This **offline check** exercises all splits, reference answers, negative cases and native checkpoint hooks with synthetic replies. It checks wiring and scoring, not model quality. Use `design` for iteration; reserve `holdout` for comparison. Inputs and answer keys are public; only inputs go to models.

## Autonomous recovery

`node evals/recovery.mjs` checks ten synthetic fixtures and the scorer offline. With `--live`, the model chooses whether to consult History, what to read and what to answer. Each pair uses the same Pi branch, two simulated compactions, one real History export and identical tools. Only the current post-compaction reminder changes. Order alternates; `--reverse` flips the starting arm. There is no prescribed tool sequence. The score is a case-sensitive, trimmed final value, including `unknown` when appropriate. `fromFile` means a returned History slice contained that string, not that the model used it. Compare quality alongside requests, returned bytes and input volume including cache reads.

```sh
# Billable; omit IDs for all ten pairs (up to 100 requests).
node evals/recovery.mjs --live PROVIDER/MODEL --reverse audit replacement visible negative
```

The only model actions are validated lookups in a virtual file table: the synthetic export and, on selected tasks, a competing ticket. No model-selected host paths or shell execution. Up to five requests per arm, six calls per step, 45 seconds per request, zero retries. An exhausted budget is a miss. A transport error invalidates the run. JSONL reports metrics, not replies. These public cases are a regression set, not blind evidence of general ability.

## Multi-turn execution regression

`node evals/evidence.mjs` (included in `npm run eval`) runs two offline tasks with real Pi, Jobs, QuickJS and History. A probe identifies a failing suite. A second turn reconstructs its first failure and first later success, if any, from over 2,000 entries across two compactions. Calls complete out of order; an abandoned branch contains a misleading success. Four wrong answers must fail. The first script explicitly reads a nonzero exit code. Reports exact outcomes, tool calls, answer bytes and peak serialized provider messages (24 KiB cap, not token counts or the full request). The provider emits fixed scripts, not model-generated code: this tests the execution path, **not** an LLM's ability to solve the task.

## Watch scoring

`gate`, `code` and `backlog` check the filter only after the direct call, schemas, target, nested arguments and timing match. Nested tool arguments pass through Pi’s runtime validator, including its handling of optional nulls. Each synthetic input is an independent first poll. Null or no output means wait. Otherwise the evidence must match in both type and value:

- `gate`: JSON text, including whitespace. Wait on null; return either boolean, including **false**.
- `code`: structured job reads. Wait on a running or signaled job with no code; return **0**, 1, 17 or 255 unchanged.
- `backlog`: integer text with and without whitespace. Wait below 8; return the number at 8 and above, including multi-digit counts. A comparison alone wakes even when false. `fromjson` handles trailing whitespace; `tonumber` on the same input can pass on jq 1.7 and fail on 1.8.1. Results reflect the installed jq version.

`watch.mjs` admits only fixed lexemes, short unsigned integers and balanced parentheses (≤512 ASCII characters, ≤64 tokens). No variables, arbitrary strings, interpolation, modules, function definitions, recursion or generators. For admitted filters, real jq runs Jobs’ `first((filter) | select(. != null))` on fixed synthetic samples supplied separately by `--argjson`, framing each result as `[]` or `[evidence]` to preserve false and zero.

One process per filter, no shell, inherited environment or user module path. Limits: 64 MiB address space, 1 CPU second, 2 seconds wall time and 16 KiB captured output. Missing system tools or limit failures stop the run rather than retrying without limits or grading the model.

The per-case `filter` metric is `match`, `mismatch` (wrong wake, evidence or conversion error), `missing` or `unsupported` (outside the allowlist or rejected by the jq compiler, possibly valid jq). Only `match` earns exact credit. No metric is emitted for other cases or earlier call/argument failures. Change and exit watches still require no filter. These finite probes are not proof of jq equivalence.

## Optional inference (billable)

`--live` requires a built-in Pi `provider/model` and uses normal Pi provider auth. Replace the placeholders; omit IDs to run the selected split once.

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch gate
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
node evals/run.mjs continuation long --live openai-codex/MODEL --reader PROVIDER/MODEL
```

- **Tools** (16 design, 15 holdout): a disposable SDK session with a faux provider captures current package declarations, Code Mode and synthetic worker/explorer profiles. Only `handoff` adds the parent history grant. One completion per case. Exact means one direct call with matching arguments, allowing documented defaults, unordered agent groups, UI labels and the watch behavior above. Code Mode wrappers can miss even if valid. No generated calls or scripts are run.
- **Continuation** (6 design, 4 holdout, 6 long): requires an `openai` or `openai-codex` Responses model supporting native compaction. Five requests: one shared checkpoint, two handoffs (fixed baseline vs current `src/checkpoints/native.ts`, alternating order), two independent answers. For the long split, `baseline` is the minimal prompt and `current` is the installed-source prompt. Design and holdout keep their original, longer baseline. The reader defaults to the source model and receives only the handoff and question. Field credit accepts matching numbers or trimmed strings; exact objects require the requested strings and no extra keys. Wins compare correct field counts; bytes measure handoff size, not tokens. Inspect individual misses, especially authorization and completion. `unknown` separates explicit uncertainty from `contradicted` (the opposite yes/no); both still count as missed fields. The long split expands deterministic drill logs to roughly 21 KB per case and tests corrections, conflicting records and interrupted work.

Serial requests, 60-second abort signal each, zero retries, a 20,000-token ceiling for native compaction triggers and 4,096 for ordinary responses where supported. JSON lines on stdout contain metrics, not replies. No telemetry or result files. Inference errors stop the run; compare only complete runs with identical IDs and models.
