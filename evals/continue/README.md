# Continuing a Jobs investigation after compaction

This check tests a proposed fix for JavaScript jobs that lost output when stopped. The bug was present in `e078639`. The reference fix is [b127195](https://github.com/zenworr/bitter-pi/commit/b1271954d9461a6dcebb0c08f58a6cd336d9f1d0).

## Offline proof

Run from the repository root with Node 24, the locked development dependencies and the reference commit available locally:

```sh
bash evals/continue/check.sh
```

The [checker](check.sh) runs two tests from the reference against real Code Mode jobs, without a model, credentials or network:

- Stop a job after it emits text and an image. Check cancellation, the output and saved log, byte count, completeness and the saved image contents.
- Let a job time out after it emits text. Check the exit notice, timeout reason, output and saved log.

The reference must pass both. A variant that updates the in-memory tail but skips log writes after an abort must fail both checks. The job deadline is part of the bug reproduction, not a time limit on the model.

## Check another implementation

Pass the path to a checkout containing the proposed fix. The checker copies `src/`, `extensions/` and `package.json` from that checkout and runs the same two pinned tests. Run it only on code you trust.

```sh
bash evals/continue/check.sh /path/to/checkout
```

This tests the outcome, not how the fix was found. The original conversation is private and isn’t needed for the check.
