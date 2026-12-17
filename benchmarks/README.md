# Measuring Pi’s performance

These tests measure local overhead with scripted replies. See [Evals](../evals/README.md) for tool selection and conversation recovery.

## Active sessions

We ran the [0.9.0 benchmarks](results/0.9.0.jsonl) on December 17, 2026 with all eight extensions. We used Pi 1.10.0 and Node 24.22.3 on a Linux host with an Intel Core i7-9700T (8 vCPUs) and 12 GiB of RAM. For the timing comparisons below we ran two passes, reversing the order on the second pass. The [earlier measurements](results/active.jsonl) used [seven extensions](https://github.com/zenworr/bitter-pi/tree/452b6904c44d2cb6b895c5590213c37d4923705f), before System was added.

Run these commands one at a time after `npm ci --ignore-scripts`:

```sh
node benchmarks/work.mjs
node benchmarks/render.mjs
node benchmarks/parallel.mjs
node benchmarks/prefix.mjs
```

The first three accept `--smoke` for a short functional check. Use a POSIX host with Bash. The largest workload needs several minutes, a temporary directory with at least 1 GB free and at least 2 GiB of available RAM.

### Editing and verifying a change

[work.mjs](work.mjs) opens a saved conversation, changes a concurrency limit and checks the result. Each prompt takes four scripted model responses. Pi reads a configuration file and its validator together, edits the configuration, then runs the validator in Bash and checks the edited value from Code Mode. The runner verifies the actual tool results, all 192 queue checks and the final file contents.

The older exchanges are generated rather than executed. Each has a user message, an assistant response with thinking and a tool call, a tool result and a final answer. The history cycles through reads, edits, commands and Code Mode. A summary every 100 exchanges leaves 40 exchanges in context at startup. The largest file holds 401,000 entries, including 1,000 compactions.

Each process warms up once, then handles 11 timed prompts. Between prompts five and six we ask Pi to compact with a scripted summary and continue on the same branch. The results below cover 22 prompts per configuration. They include tool execution and writing to disk, but exclude startup, the manual compaction itself and rendering. The p95 is the second slowest of the 22 prompts.

| Saved exchanges | Stock median / p95 | All eight median / p95 | Median CPU time, stock / all eight |
| ---: | ---: | ---: | ---: |
| 1,000 | 81 / 97 ms | 92 / 101 ms | 107 / 124 ms |
| 10,000 | 186 / 214 ms | 235 / 264 ms | 215 / 277 ms |
| 100,000 | 2.19 / 2.57 s | 2.37 / 2.67 s | 2.21 / 2.42 s |

CPU time includes Pi’s worker threads but excludes the validator subprocess. Peak resident memory covers the whole Pi process lifetime, including file generation, loading and warm-up. To measure stalls, we sampled a 5 ms timer and recorded the worst delay beyond 5 ms during each prompt, including any final gap before the prompt returned.

| Saved exchanges | Median worst delay, stock / all eight | Peak memory, stock / all eight |
| ---: | ---: | ---: |
| 1,000 | 5 / 8 ms | 234 / 321 MiB |
| 10,000 | 38 / 52 ms | 394 / 387 MiB |
| 100,000 | 785 / 809 ms | 1,433 / 1,457 MiB |

Across the 11 timed prompts in each pass, stock Pi and Bitter Pi made the same number of calls to the main session manager: 98 each to `getEntries`, `getBranch` and `buildSessionProjection`. These counts overlap because Pi makes some calls from inside others. The runner checks them prompt by prompt. It also measures how much the session file grows. Each pass added about 293 kB on stock Pi and 305 kB with Bitter Pi. Pi saves the system message and tool declarations again at compaction. That single record accounted for 12,077 extra bytes.

### Drawing and scrolling the conversation

[render.mjs](render.mjs) replays the part Pi displays after compaction: one summary, 320 messages and 80 tool cards. Pi draws into a virtual terminal. The test times component updates and rendering, excluding the frame scheduler, terminal I/O, editor and widgets. It verifies the scroll position, visible text, line widths and matching input for both configurations.

The control uses only Pi’s read and Bash cards and checks that both configurations draw identical output. The mixed conversation replaces half the cards with saved job and subagent results. With Bitter Pi disabled, Pi displays those results using its fallback renderer. Here are the median frame times for the mixed conversation, with both passes shown separately.

| Action | Stock Pi, ms | Bitter Pi, ms |
| --- | ---: | ---: |
| Scroll three lines | 0.14 / 0.14 | 0.14 / 0.14 |
| Add a line to a streaming reply | 1.14 / 1.26 | 1.11 / 1.12 |
| Resize from 112 to 72 columns | 16.82 / 17.24 | 11.73 / 11.68 |
| Expand the transcript | 30.14 / 30.27 | 26.73 / 26.77 |

Each pass measured 40 scrolls, 40 streaming updates, 20 resizes in each direction and 20 expand/collapse cycles after warm-up. The [individual results](results/0.9.0.jsonl) also include p95 times and the first frame.

### Working while subagents and jobs run

[parallel.mjs](parallel.mjs) compares the same parent workload with and without background activity. Both runs load all eight extensions. Each parent prompt reads two files and verifies their contents. In the loaded run, 32 subagents each read another file while eight Bash jobs write timestamped output. The next round starts only when all children are ready. The parent timer excludes that wait.

Both passes verified that all 32 child reads completed and all eight jobs wrote output during each of the 40 timed parent prompts. The test checks the saved child conversations, parent usage charges and output logs. The timer probe covers the whole run of measured prompts, including time between them.

| Parent workload | Median, ms | p95, ms | p95 delay of a 1 ms timer, ms |
| --- | ---: | ---: | ---: |
| No background work | 7.88 / 8.25 | 9.51 / 9.71 | 4.71 / 5.15 |
| 32 agents and 8 jobs | 50.48 / 49.61 | 57.28 / 55.15 | 29.52 / 29.34 |

### Request size and cache reuse

[prefix.mjs](prefix.mjs) captures the Codex requests Pi serializes for two reads and a final answer. The transport returns synthetic responses. All three configurations enable Code Mode. The two Bitter Pi runs differ only in whether [System](../README.md#system) replaces the default prompt. In the raw results, `all7` uses Pi’s original prompt and `all8` uses System. The benchmark checks that the tool declarations and conversation are identical between those runs.

| First request | Declared tools | Prompt text, tokens | Full input JSON, tokens |
| --- | ---: | ---: | ---: |
| Stock Pi | 5 | 604 | 1,825 |
| Bitter Pi without System | 19 | 654 | 4,578 |
| Bitter Pi with System | 19 | 624 | 4,551 |

With the same tools available, System shortened the prompt by 30 tokens. The full input includes the serialized tool definitions, message formatting and user request. All eight extensions together added 12,524 bytes to each of the first three inputs compared with stock Pi. Token counts are estimates using `o200k_base`, not provider usage or billing data. Paths in the prompt can change the counts slightly.

Both Bitter Pi runs continue through two native compactions. A new checkpoint changes the conversation by design. Between checkpoints the benchmark verifies that subsequent calls and the compaction request preserve every earlier input item in order, as well as the cache key and request settings.

The second compaction exposed a missing History reminder. Before the [fix](https://github.com/zenworr/bitter-pi/commit/3567f27), only the first 4 of 11 input items matched the preceding request. Now all 11 match. A matching prefix makes cache reuse possible. Only a provider can report an actual hit.

To include the token estimate, run `node benchmarks/prefix.mjs --tiktoken /path/to/python` with a local Python environment that already has `tiktoken` and cached `o200k_base` data under `/tmp/data-gym-cache`. The default command reports bytes without requiring Python. Neither mode downloads anything.

## Scale tests

These measurements predate System. To reproduce them with the same set of extensions, use the linked revision.

We ran the following nine workloads sequentially on [63cef9a](https://github.com/zenworr/bitter-pi/tree/63cef9a36759b0ebe5b490bbbf95f0a4d59b9f7a) on December 17, 2026. The [measurements](results/0.8.0.jsonl) are from a Linux host with an Intel Core i7-9700T (8 vCPUs), 12 GiB RAM, Node 24.22.3 and Pi 1.10.0.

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

`npm run --silent bench` prints JSON Lines comparing stock Pi with the extensions in the package manifest. The [0.9.0 results](results/0.9.0.jsonl) include the fresh and 1,024-exchange runs with all eight extensions. To test a different set, pass trusted entry files in load order:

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
