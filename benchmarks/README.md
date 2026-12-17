# Measuring Pi’s performance

These tests measure local overhead with scripted replies. See [Evals](../evals/README.md) for tool selection and conversation recovery.

## Scale tests

We ran all nine workloads sequentially on [63cef9a](https://github.com/zenworr/bitter-pi/tree/63cef9a36759b0ebe5b490bbbf95f0a4d59b9f7a) on December 17, 2026. The [measurements](results/0.8.0.jsonl) are from a Linux host with an Intel Core i7-9700T (8 vCPUs), 12 GiB RAM, Node 24.22.3 and Pi 1.10.0.

### Long conversations

We ran each test first with stock Pi, then with all seven extensions enabled. The largest [synthetic session](scale.mjs) contained 180,000 exchanges, each with a user message, a tool call, its result and an assistant reply. Most tool results were 31,232 bytes. A compaction record every 200 exchanges left a summary and eight exchanges in context when Pi reopened the file. The timings exclude compaction itself.

At 720,900 entries and 5.86 GB, this file was more than ten times the size and row count of our reference session (554 MB and 71,149 lines).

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

After the turns, we asked for a `session` snapshot, which took 557 ms. The first `history` call wrote 720,048 rows (5.71 GB) in 14.7 seconds. A second call with no intervening messages reused the file in under 1 ms. Both timings exclude searching the file.

### Concurrent subagents

The [delegation test](delegate.mjs) loads Agents alone and raises `maxConcurrent` to 256 in a temporary configuration. Each child has its own Pi session, prompt and saved transcript. The provider holds every reply until all 256 requests have arrived, so the test can’t pass by running smaller batches in sequence.

The first batch took 971 ms. The median of the next five was 713 ms. We timed the calls from launch through completion, excluding extension loading and the later checks of IDs, files, replies and usage. Each child received one short answer.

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

For comparisons, alternate revisions on the same host using identical test scripts. CI checks correctness rather than enforcing timing limits.

## Session snapshots

`node --expose-gc benchmarks/session-info.mjs` measures `session` on synthetic conversations in memory. Each call includes Pi’s context query. The test times `getContextUsage()` separately for comparison and alternates which call runs first.

| Entries | Median `session` call | Pi context query alone | Output bytes |
| ---: | ---: | ---: | ---: |
| 10 | 0.16 ms | 0.02 ms | 747 |
| 1,000 | 0.59 ms | 0.33 ms | 922 |
| 32,000 | 18.70 ms | 14.65 ms | 946 |
| 100,000 | 51.28 ms | 42.63 ms | 934 |
| 1,000,000 | 974.27 ms | 905.85 ms | 940 |

`firstMs` times the first call after SDK setup. `medianMs` includes the context query, usage accounting and serialization. `piContextMs` is the separate control. Output must stay under 2 KiB on these fixtures. Heap deltas don’t measure peak allocation.

For a local comparison, pass `--file /path/to/selected.jsonl`. This loads the entire file into memory. Keep results from real sessions private.

## Terminal views

`node --experimental-transform-types --expose-gc benchmarks/visual.mjs` uses Pi’s tool cards and in-memory UI callbacks. With 500 entries, opening and drawing `/agents` took a median of 0.27 ms and `/jobs` took 0.11 ms. Restoring and drawing 2,400 tool cards took 39.35 ms. Redrawing the cached cards took 0.76 ms.

The test also navigates and resizes menus, refreshes the activity panel with 200 live entries and follows changing job output. Over 100 changing frames in one simulated second, the inspector reads output four times. Unchanged frames require no reads.

These times exclude terminal I/O and the first menu import.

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

Both commands search 24,000 entries. The second mixes Unicode, quotes and line breaks into the tool output. The table shows median Code Mode call times over three runs, including one exact-match search with `rg`.

| Source text | Build transcript and search | Reuse transcript and search |
| --- | ---: | ---: |
| Plain (89 MB) | 285 ms | 84 ms |
| Mixed (100 MB) | 512 ms | 86 ms |

## Delegation

The default `node benchmarks/delegate.mjs` workload runs 12 rounds. Each round starts a child, resumes its session and then starts four other children at once. All four must reach the provider before any can finish. After the first round, the median times were 2.69 ms to start one child, 1.80 ms to resume it and 9.66 ms for the batch of four.

Two checks run outside those timings. The first starts 11 calls with the default limit of 10. The eleventh can reach the provider only after the parent records a charge for a finished run. This batch counts toward `calls` and `children`. The `metering` check runs agents for 1, 10 and 100 responses. Each produced one parent charge. Both the default and 256-agent runs matched saved usage totals.

To compare implementations, pass a trusted Agents entry file as the only argument. Times are in milliseconds per operation or per batch:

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

`declared` lists the tools sent on the first request. `indirect` lists callable tools that don’t appear there. `bytes` measures the UTF-8 JSON for the declarations. Compare `extraDeclarationBytes` with the paired stock run because SDK descriptions can contain installation paths. Above 11 KiB, the runner prints a warning to check for duplication.

### Checks on every turn

The runner verifies extension loading, session shape, provider request counts, replies and tool results. With the default extensions it compares every sample, including warm-ups, with stock Pi:

- `projections` and `copies` count session projections and calls to `getEntries`. Neither may increase.
- `previews` counts projections on other session managers, including Pi’s temporary previews. None are allowed. `projectionMs` includes both kinds of projection.
- `lookups` counts calls to `getEntry`, with a limit of eight. `branches` counts calls to `getBranch`. One extra branch read is allowed at startup and one on the first text prompt.

Custom configurations report the counters without applying those limits. Node permissions restrict file access and block subprocesses. The runner also blocks fetch and socket connections. Only test trusted code. Package entries should be at the root or one directory below it. Standalone files get read access to the file itself.

## Inspecting a saved session

`node benchmarks/session.mjs /path/to/session.jsonl --since 2026-01-01T00:00:00Z` streams one Pi file. Omit `--since` to include the whole file. The report can include other branches.

The local JSON report lists top-level and nested durations, error counts, returned text sizes and the five slowest timed scripts with their longest nested call. It omits arguments, outputs and error strings. Timestamps and entry IDs are still private metadata.

Durations overlap and exclude time before dispatch. Character counts measure returned text, not the size of the files read.
