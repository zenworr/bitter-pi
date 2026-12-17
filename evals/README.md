# Synthetic evals

From the checkout with dev dependencies installed (Node 24+, Pi 1.10.0).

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

## Job choices

The cases distinguish starting a job, changing its exit notification and stopping the process. This includes enabling a notification after completion, silencing a running job without cancelling it, and listing pending notifications among active jobs. Reads distinguish metadata only, output since an explicit byte cursor and a bounded wait for exit. The scorer checks the selected tool and arguments without running the proposed command. A display label is optional unless the prompt asks for a specific one.

## Optional inference (billable)

`--live` requires a built-in Pi `provider/model` and uses normal Pi provider auth. Replace the placeholders; omit IDs to run the selected split once.

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch silence
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
node evals/run.mjs continuation long --live openai-codex/MODEL --reader PROVIDER/MODEL
```

- **Tools** (16 design, 15 holdout): a disposable SDK session with a faux provider captures current package declarations, Code Mode and synthetic worker/explorer profiles. Only `handoff` adds the parent history grant. One completion per case. Exact means one direct call with matching arguments, allowing documented defaults, unordered agent groups and incidental UI labels. Code Mode wrappers can miss even if valid. No generated calls or scripts are run.
- **Continuation** (6 design, 4 holdout, 6 long): requires an `openai` or `openai-codex` Responses model supporting native compaction. Five requests: one shared checkpoint, two handoffs (fixed baseline vs current `src/checkpoints/native.ts`, alternating order), two independent answers. For the long split, `baseline` is the minimal prompt and `current` is the installed-source prompt. Design and holdout keep their original, longer baseline. The reader defaults to the source model and receives only the handoff and question. Field credit accepts matching numbers or trimmed strings; exact objects require the requested strings and no extra keys. Wins compare correct field counts; bytes measure handoff size, not tokens. Inspect individual misses, especially authorization and completion. `unknown` separates explicit uncertainty from `contradicted` (the opposite yes/no); both still count as missed fields. The long split expands deterministic drill logs to roughly 21 KB per case and tests corrections, conflicting records and interrupted work.

Serial requests, 60-second abort signal each, zero retries, a 20,000-token ceiling for native compaction triggers and 4,096 for ordinary responses where supported. JSON lines on stdout contain metrics, not replies. No telemetry or result files. Inference errors stop the run; compare only complete runs with identical models, case inputs and scoring rules.
