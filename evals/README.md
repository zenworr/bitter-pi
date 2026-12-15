# Synthetic evals

From the checkout with dev dependencies installed (Node 24+, Pi 1.10.0):

```sh
node evals/run.mjs
```

This **offline check** exercises both splits, reference answers, negative cases and native checkpoint hooks with synthetic replies. It checks wiring and scoring, not model quality. Use `design` for iteration; reserve `holdout` for comparison. Inputs and answer keys are public; only inputs go to models.

## Optional inference (billable)

`--live` requires a built-in Pi `provider/model` and uses normal Pi provider auth. Replace the placeholders; omit IDs to run the selected split once.

```sh
node evals/run.mjs tools design --live PROVIDER/MODEL branch gate
node evals/run.mjs continuation holdout --live openai-codex/MODEL --reader PROVIDER/MODEL h01
```

- **Tools** (16 design, 15 holdout): a disposable SDK session with a faux provider captures current package declarations, Code Mode and synthetic worker/explorer profiles. Only `handoff` adds the parent history grant. One completion per case. Exact means one direct call with matching arguments, allowing documented defaults, unordered agent groups, UI labels and selected equivalent jq spellings. Code Mode wrappers and unrecognized filters can miss even if valid. No generated calls, scripts or filters are executed.
- **Continuation** (6 design, 4 holdout): requires an `openai` or `openai-codex` Responses model supporting native compaction. Five requests: one shared checkpoint, two handoffs (fixed baseline vs current `src/checkpoints/native.ts`, alternating order), two independent answers. The reader defaults to the source model and receives only the handoff and question. Field credit accepts matching numbers or trimmed strings; exact objects require the requested strings and no extra keys. Wins compare correct field counts; bytes measure handoff size.

Serial requests, 60-second abort signal each, zero retries, a 20,000-token ceiling for native compaction triggers and 4,096 for ordinary responses where supported. JSON lines on stdout contain metrics, not replies. No telemetry or result files. Inference errors stop the run; compare only complete runs with identical IDs and models.
