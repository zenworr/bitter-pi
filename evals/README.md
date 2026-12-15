# Synthetic evals

From the checkout with dev dependencies installed (Node 24+, Pi 1.10.0). The offline check and filtered watch cases require Linux `/usr/bin/jq` and `/usr/bin/prlimit` (base `util-linux` on Debian/Ubuntu). The main `ubuntu-latest` CI job runs `npm run check` without installing jq; the separate Jobs platform job already expects jq on the runner.

```sh
node evals/run.mjs
```

This **offline check** exercises both splits, reference answers, negative cases and native checkpoint hooks with synthetic replies. It checks wiring and scoring, not model quality. Use `design` for iteration; reserve `holdout` for comparison. Inputs and answer keys are public; only inputs go to models.

## Multi-turn evidence

`node evals/evidence.mjs` (included in `npm run eval`) runs two offline tasks with real Pi, Jobs, QuickJS and History. A probe identifies a failing suite. A second turn reconstructs its first failure and first later success, if any, from over 2,000 entries across two compactions. Calls complete out of order; an abandoned branch contains a misleading success. Four wrong answers must fail. Checks that an expected nonzero command is marked without corrupting JSON. Reports exact outcomes, tool calls, answer bytes and peak serialized provider messages (24 KiB cap, not token counts or the full request). The provider emits fixed scripts, not model-generated code: this tests the execution path, **not** an LLM's ability to solve the task.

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
```

- **Tools** (16 design, 15 holdout): a disposable SDK session with a faux provider captures current package declarations, Code Mode and synthetic worker/explorer profiles. Only `handoff` adds the parent history grant. One completion per case. Exact means one direct call with matching arguments, allowing documented defaults, unordered agent groups, UI labels and the watch behavior above. Code Mode wrappers can miss even if valid. No generated calls or scripts are run.
- **Continuation** (6 design, 4 holdout): requires an `openai` or `openai-codex` Responses model supporting native compaction. Five requests: one shared checkpoint, two handoffs (fixed baseline vs current `src/checkpoints/native.ts`, alternating order), two independent answers. The reader defaults to the source model and receives only the handoff and question. Field credit accepts matching numbers or trimmed strings; exact objects require the requested strings and no extra keys. Wins compare correct field counts; bytes measure handoff size.

Serial requests, 60-second abort signal each, zero retries, a 20,000-token ceiling for native compaction triggers and 4,096 for ordinary responses where supported. JSON lines on stdout contain metrics, not replies. No telemetry or result files. Inference errors stop the run; compare only complete runs with identical IDs and models.
