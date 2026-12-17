# Measuring Pi’s performance

These tests measure how much time Pi spends on local work. Where a test needs a model, a scripted provider gives the same reply every time. That lets us compare Pi with and without the extensions without measuring network latency or waiting for inference. For tests of tool selection and answer quality, see [Evals](../evals/README.md).

## Scale tests

We ran all nine workloads one at a time on [63cef9a](https://github.com/zenworr/bitter-pi/tree/63cef9a36759b0ebe5b490bbbf95f0a4d59b9f7a) on December 17, 2026. The machine ran Linux on an Intel Core i7-9700T with 8 vCPUs and 12 GiB of RAM, using Node 24.22.3 and Pi 1.10.0. The [results file](results/0.8.0.jsonl) contains each runner’s output with a benchmark name, relative checkout paths and the History fixture sizes on each relevant row.

### Long conversations

We opened the same kind of conversation twice, first in stock Pi and then with all seven extensions. The largest [test file](scale.mjs) held 180,000 exchanges and 900 compaction records. A user message, a tool call, its result and an assistant reply made up each exchange. Most of the space went to 31,232-byte synthetic tool results.

That works out to 720,900 entries and 5.86 GB on disk, more than ten times the size and row count of the 554 MB, 71,149-line session we used for comparison. No text from that session went into the test. The file already contained a compaction record every 200 exchanges, so Pi opened it with a summary and eight exchanges in context. The test didn’t run 900 compactions.

| Local work | Stock Pi | All seven extensions |
| --- | ---: | ---: |
| Start a fresh session with an empty transform cache | 21 ms | 664 ms |
| Process a text reply in a fresh session | 1.46 ms | 3.99 ms |
| Process a text reply after 1,024 exchanges | 3.95 ms | 7.41 ms |
| Reopen the 5.86 GB file and bind extensions | 11.38 s | 12.38 s |
| Process a text reply in that session | 1.65 s | 1.71 s |
| Complete a Code Mode turn in that session | 2.65 s | 2.66 s |
| Peak resident memory during the large run | 6.98 GiB | 6.74 GiB |

Turn times are medians of seven samples after warm-up. Startup and peak memory are single measurements. Both can vary with filesystem caching and memory pressure. The extensions added 11,941 bytes of tool declarations and no extra copies or projections of the session on individual turns. See [Idle turns](#idle-turns) for how we count those operations.

After the turns, we asked for a `session` snapshot, which took 557 ms. The first `history` call wrote 720,048 rows (5.71 GB) in 14.7 seconds. We checked that the first message from before compaction was still there. A second call at the same point in the conversation reused the file in under 1 ms. Neither time includes a search.

### Concurrent subagents

The [delegation test](delegate.mjs) loads Agents alone and raises `maxConcurrent` to 256 in a temporary configuration. Each child has its own Pi session, prompt and saved transcript. The provider holds every reply until all 256 requests have arrived, so the test can’t pass by running smaller batches in sequence.

The first batch took 971 ms. The median of the next five was 713 ms. We timed the calls from launch through completion, excluding extension loading and the later checks of IDs, files, replies and usage. Each child received one short answer. There was no terminal rendering or live inference.

### Reproducing the measurements

Use Node 24 and run `npm ci --ignore-scripts` in the checkout. The first command below is also available as `npm run bench`. CI runs the two default workloads. The larger tests are optional.

```sh
node benchmarks/turns.mjs
node benchmarks/delegate.mjs
node benchmarks/delegate.mjs --scale

# Use a disk-backed directory with at least 14 GB free and 10 GiB of available RAM.
mkdir -p ./bench-tmp
TMPDIR="$PWD/bench-tmp" node benchmarks/turns.mjs --scale
rmdir ./bench-tmp
```

Each large run removes its temporary home, session and transcript. The remaining five commands are in the sections below. When comparing revisions, alternate runs on the same host and use the same test scripts. Timings help with comparisons; the tests fail on incorrect behavior rather than a slow machine.

## Session snapshots

`node --expose-gc benchmarks/session-info.mjs` measures the `session` tool on synthetic conversations held in memory. Pi already has to work out how much context the current branch uses. To see how much of the total time that accounts for, the test also times `getContextUsage()` alone and alternates which call goes first.

| Entries | Median `session` call | Pi context query alone | Output bytes |
| ---: | ---: | ---: | ---: |
| 10 | 0.16 ms | 0.02 ms | 747 |
| 1,000 | 0.59 ms | 0.33 ms | 922 |
| 32,000 | 18.70 ms | 14.65 ms | 946 |
| 100,000 | 51.28 ms | 42.63 ms | 934 |
| 1,000,000 | 974.27 ms | 905.85 ms | 940 |

`firstMs` times the first call after SDK setup. `medianMs` includes the context query, usage accounting and serialization. `piContextMs` is the separate control. Output must stay under 2 KiB on these fixtures. Heap changes after the first call and after garbage collection are rough estimates. Neither measures peak allocation or establishes a leak.

For a local comparison, pass `--file /path/to/selected.jsonl`. This reads the whole file into memory with isolated settings and no model requests. It reports counts, sizes and times. Keep real-session results private.

## Terminal views

`node --experimental-transform-types --expose-gc benchmarks/visual.mjs` uses Pi’s tool cards and in-memory UI callbacks. With 500 entries, opening and drawing `/agents` took a median of 0.27 ms and `/jobs` took 0.11 ms. Restoring and drawing 2,400 tool cards took 39.35 ms. Redrawing the cached cards took 0.76 ms.

The test also navigates and resizes menus, refreshes the activity panel with 200 live entries and follows changing job output. It uses the real output buffer and decoder. Over 100 changing frames in one simulated second, the inspector reads output four times. Unchanged frames require no reads.

These times exclude terminal I/O and the first menu import. The inspector follows existing redraws, typically once a second during idle activity. Heap measurements after closing menus can vary even with forced garbage collection.

## Jobs latency

On a POSIX host, `node benchmarks/jobs/latency.mjs` checks how promptly a 5 ms timer fires while Jobs handles different loads. Each sample lasts 2.5 seconds.

| Workload | Extra delay at the 95th percentile |
| --- | ---: |
| Idle | 1.28 ms |
| Capturing 64 MiB of local output | 1.25 ms |
| 32 sleeping jobs with exit notifications enabled | 1.28 ms |

The report also includes time to start the jobs, status events, changes in resident memory and CPU time. The timer itself contributes to the CPU measurement.

## History and search

With ripgrep installed, run:

```sh
node benchmarks/history.mjs
node benchmarks/history.mjs 24000 4096 3 mixed
```

Both commands search 24,000 entries. The second mixes Unicode, quotes and line breaks into the tool output. The table shows median Code Mode call times over three runs, including one exact-match search with `rg`. The results file also gives the time for the whole turn.

| Source text | Build transcript and search | Reuse transcript and search |
| --- | ---: | ---: |
| Plain (89 MB) | 285 ms | 84 ms |
| Mixed (100 MB) | 512 ms | 86 ms |

## Delegation

The default `node benchmarks/delegate.mjs` workload runs 12 rounds. Each round starts a child, resumes its session and then starts four other children at once. All four must reach the provider before any can finish. After the first round, the median times were 2.69 ms to start one child, 1.80 ms to resume it and 9.66 ms for the batch of four.

Two checks run outside those timings. The first starts 11 calls with the default limit of 10. The eleventh can reach the provider only after the parent records a charge for a finished run. This batch counts toward `calls` and `children`. The `metering` check runs agents for 1, 10 and 100 responses. Each produced one parent charge. Both the default and 256-agent runs matched saved usage totals.

To compare implementations, pass a trusted Agents entry file as the only argument. The runner uses a separate process with restricted filesystem access and no provider credentials. Times are in milliseconds per operation or per entire batch:

- `loadMs` covers SDK resource loading. `loadPlusFirstMs` includes the first launch, so you can see if work moved from startup to first use.
- `sync` ends when dispatch returns promises. `firstFaux` and `toFaux` measure when the first and last requests reach the scripted provider.
- `tail` covers the time from the last arrival through receipt of replies and completion.

## Idle turns

`npm run --silent bench` prints JSON Lines comparing stock Pi with all seven extensions. To test a different set, pass trusted entry files in load order:

```sh
node benchmarks/turns.mjs ../other/src/index.ts ./extensions/store.ts
```

The test starts a new process for each configuration and session size, with an empty home, project and transform cache. It binds the terminal UI hooks without drawing a terminal. Both configurations enable Code Mode. The fresh session starts empty. The longer one reopens 1,024 four-message exchanges and one compaction, leaving 33 visible messages.

### Reading the report

`startup` includes loader setup and reload, opening the session, creating the SDK session and binding extensions. It excludes process startup, SDK imports, model setup and test data generation.

A `text` turn consists of a single reply. A `code` turn runs `return 6 * 7` in Code Mode and receives a final reply. The order alternates. `firstMs` gives the first time for each kind of turn. The other values are medians of the next seven. `ms` runs from `session.prompt()` until Pi settles, including any tool time reported in `toolMs`.

`declared` lists the tools sent on the first request. `indirect` lists callable tools that don’t appear there. `bytes` measures the UTF-8 JSON for the declarations. It isn’t a token count or the size of the whole prompt. Compare `extraDeclarationBytes` with the paired stock run because SDK descriptions can contain installation paths. Above 11 KiB, the runner prints a warning to check for duplication. Clear descriptions of defaults, side effects and limits take precedence over saving a few bytes.

### Checks on every turn

The runner verifies extension loading, session shape, provider request counts, replies and tool results. With the default extensions it compares every sample, including warm-ups, with stock Pi:

- `projections` and `copies` count session projections and calls to `getEntries`. Neither may increase.
- `previews` counts projections on other session managers, including Pi’s temporary previews. None are allowed. `projectionMs` includes both kinds of projection.
- `lookups` counts calls to `getEntry`, with a limit of eight. `branches` counts calls to `getBranch`. One extra branch read is allowed at startup and one on the first text prompt.

Custom configurations report the counters without applying those limits. Node permissions restrict file access and block subprocesses. The runner also blocks fetch and socket connections. Only test trusted code. Package entries should be at the root or one directory below it. Standalone files get read access to the file itself.

## Diagnose an actual run

`node benchmarks/session.mjs /path/to/session.jsonl --since 2026-01-01T00:00:00Z` streams one Pi file. Omit `--since` to include the whole file. The report can include other branches.

The local JSON report lists top-level and nested durations, error counts, returned text sizes and the five slowest timed scripts with their longest nested call. It omits arguments, outputs and error strings. Timestamps and entry IDs are still private metadata.

A script can succeed after deliberately running a command that exits with an error. Durations overlap, so don’t add them. The file doesn’t tell you how long the provider took or how much time passed before dispatch. Character counts measure returned text, not tokens or the full contents of files read.

## Source layout

Pi loads TypeScript entry points directly. Archive’s standalone export, its worker and the shared transcript reader use Node ESM (`.mjs`). Jobs and presentation helpers use synchronous CommonJS (`.cjs`) to avoid a startup transform. TypeScript checks both with `checkJs`. After loader changes, test a [helper-only update and reload](../test/reload/update.test.mjs) and compare cold startup plus first use.
