# Continuing a Jobs investigation after compaction

Does a JavaScript job keep the output it already produced when someone stops it or its deadline expires? In `e078639`, output could go missing. These tests check the saved files as well as what the caller sees. You don’t need the original private conversation or a particular approach to the fix.

## Offline proof

Run from the repository root with Node 24, the locked development dependencies and [the reference fix, `b127195`](https://github.com/zenworr/bitter-pi/commit/b1271954d9461a6dcebb0c08f58a6cd336d9f1d0), in your local Git history:

```sh
bash evals/continue/check.sh
```

The [checker](check.sh) runs two tests from that commit with real Code Mode jobs. It needs no model, credentials or network.

- **Stop:** the job emits text and an image before cancellation. The test checks cancellation, returned output, the saved log, byte count, completeness and the contents of the saved image.
- **Timeout:** the job emits text before its deadline. The test checks the exit notice, timeout reason, returned output and saved log. The deadline applies to the job, not to an agent investigating the bug.

The reference fix must pass both tests. The checker then changes a temporary copy to keep the latest output in memory but skip log writes after cancellation. Both tests must reject that partial fix.

## Check another implementation

Pass a checkout you trust. The checker runs code from that checkout using the same two tests from `b127195`:

```sh
bash evals/continue/check.sh /path/to/checkout
```

It copies `src/`, `extensions/` and `package.json` from the proposed fix into a temporary directory. The tests and installed dependencies still come from the repository where you run the command.
