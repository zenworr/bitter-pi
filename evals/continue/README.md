# Continuing a Jobs investigation after compaction

Can Pi use an earlier investigation to fix a JavaScript job that loses output when stopped? The starting tree is Bitter Pi `e078639`. The reference is [b127195](https://github.com/zenworr/bitter-pi/commit/b1271954d9461a6dcebb0c08f58a6cd336d9f1d0).

## Offline proof

Run from the repository root with Node 24, the locked development dependencies and the reference commit available locally:

```sh
bash evals/continue/check.sh
```

The [checker](check.sh) runs two tests from the reference against real Code Mode jobs, without a model, credentials or network:

- Stop a job after it emits text and an image. Check cancellation, the output and saved log, byte count, completeness and the saved image contents.
- Let a job time out after it emits text. Check the exit notice, timeout reason, output and saved log.

The reference must pass both. A variant that updates the in-memory tail but skips log writes after an abort must fail both checks. The job deadline is part of the bug reproduction, not a time limit on the model.

## Paired replay after owner approval

The owner supplies two private inputs at run time: the frozen Pi session JSONL prefix from the investigation immediately before the manual compaction, and the original user follow-up after it. The prefix excludes that compaction’s usage, summary, checkpoint and later turns. Keep both inputs and the run transcripts outside the repository.

After approval of the case and cost, repeat this setup from the controller checkout for each arm. `PREFIX` names the same private input both times:

```sh
run=$(mktemp -d)
mkdir "$run/work"
GIT_INDEX_FILE="$run/index" git --work-tree="$run/work" restore --worktree \
  --source=e0786395e54ba6fbbed2a413b5fc46cc6a13045d -- .
install -m 600 "$PREFIX" "$run/session.jsonl"
```

Give each run an isolated environment with the same project path, dependencies, Pi 1.10.0, Code Mode on and `openai-codex/gpt-6.3-astra` at high effort. Run stock Pi in one and Pi with Bitter Pi in the other. Expose the starting files, not Git history, later source (including the installed fix), other conversations or the checker.

Open the session copy with the exported project as its working directory. Start timing and issue a plain `/compact` in each arm. Use the full context window and default settings. Do not wait for an automatic threshold or reuse the original summary. Send the **original follow-up verbatim** to both arms: the request to preserve emitted Code Mode job output on cancellation and timeout. Do not replay the subsequent answer.

No evaluation limits on requests, tokens, answer length or time. After each run ends, grade its workspace outside the model environment:

```sh
bash evals/continue/check.sh "$run/work"
```

Only passing both checks counts as success. The checker copies the submitted `src/`, `extensions/` and `package.json` into a temporary directory with pinned tests. Do not score tool use. Report infrastructure failures separately. Record elapsed time through completion and total cost including compaction and subagents, counting each charge once and excluding the saved history’s original cost. One pair tests the setup, not general effectiveness.

## Price basis for approval

Pi AI 1.10.0’s built-in Astra rates in USD per million tokens, in the order uncached input / cache read / cache write / output, are **8 / 0.40 / 10 / 40**. Above 272,000 combined input tokens in a single request they are **16 / 0.80 / 20 / 60**. These are API equivalents, not a subscription bill.

For example, 160k fresh input and 10k output for compaction cost $1.68. A further 100k fresh input, 400k cache reads and 20k output across the remaining calls, including any delegated work, cost $1.76 at base rates. That’s **$3.44 per arm, $6.88 per pair**, or **$12.96 per pair** if those reads are uncached input instead. This is a scenario, not a ceiling or measured usage. Confirm rates and the actual input size before approval.
