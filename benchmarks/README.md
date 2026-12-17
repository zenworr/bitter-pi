# Measuring Pi’s performance

These tests measure local overhead with scripted replies. See [Evals](../evals/README.md) for tool selection and conversation recovery.

## Active sessions

The [0.10.0 results](results/0.10.0.jsonl) cover all eight extensions on Pi 1.10.0 and Node 24.22.3. We ran the workloads one at a time on December 17, 2026 on Linux with an Intel Core i7-9700T (8 vCPUs) and 12 GiB of RAM. The editing, rendering, parallel and [JavaScript jobs](#javascript-jobs) tests use two passes in opposite order. Timings exclude network and model latency.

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
| 1,000 | 82 / 88 ms | 94 / 98 ms | 103 / 131 ms |
| 10,000 | 192 / 206 ms | 232 / 257 ms | 217 / 273 ms |
| 100,000 | 2.22 / 2.57 s | 2.25 / 2.63 s | 2.26 / 2.30 s |

CPU time includes Pi’s worker threads but excludes the validator subprocess. Peak resident memory covers the whole Pi process lifetime, including file generation, loading and warm-up. To measure stalls, we sampled a 5 ms timer and recorded the worst delay beyond 5 ms during each prompt, including any final gap before the prompt returned.

| Saved exchanges | Median worst delay, stock / all eight | Peak memory, stock / all eight |
| ---: | ---: | ---: |
| 1,000 | 5 / 9 ms | 219 / 323 MiB |
| 10,000 | 39 / 51 ms | 384 / 382 MiB |
| 100,000 | 772 / 782 ms | 1,433 / 1,473 MiB |

Across the 11 timed prompts in each pass, stock Pi and Bitter Pi made the same number of calls to the main session manager: 98 each to `getEntries`, `getBranch` and `buildSessionProjection`. These counts overlap because Pi makes some calls from inside others. The runner checks them prompt by prompt. It also measures how much the session file grows. Each pass added about 293 kB on stock Pi and 305 kB with Bitter Pi. Pi saves the system message and tool declarations again at compaction. That single record accounted for 12,109 extra bytes.

### Drawing and scrolling the conversation

[render.mjs](render.mjs) replays the part Pi displays after compaction: one summary, 320 messages and 80 tool cards. Pi draws into a virtual terminal. The test times component updates and rendering, excluding the frame scheduler, terminal I/O, editor and widgets. It verifies the scroll position, visible text, line widths and matching input for both configurations.

The control uses only Pi’s read and Bash cards and checks that both configurations draw identical output. The mixed conversation replaces half the cards with saved job and subagent results. With Bitter Pi disabled, Pi displays those results using its fallback renderer. Here are the median frame times for the mixed conversation, with both passes shown separately.

| Action | Stock Pi, ms | Bitter Pi, ms |
| --- | ---: | ---: |
| Scroll three lines | 0.14 / 0.14 | 0.14 / 0.14 |
| Add a line to a streaming reply | 1.11 / 1.13 | 1.14 / 1.12 |
| Resize from 112 to 72 columns | 16.55 / 16.56 | 11.93 / 12.18 |
| Expand the transcript | 30.30 / 30.30 | 26.56 / 27.03 |

Each pass measured 40 scrolls, 40 streaming updates, 20 resizes in each direction and 20 expand/collapse cycles after warm-up. The [individual results](results/0.10.0.jsonl) also include p95 times and the first frame.

### Working while subagents and jobs run

[parallel.mjs](parallel.mjs) compares the same parent workload with and without background activity. Both runs load all eight extensions. Each parent prompt reads two files and verifies their contents. In the loaded run, 32 subagents each read another file while eight Bash jobs write timestamped output. The next round starts only when all children are ready. The parent timer excludes that wait.

Both passes verified that all 32 child reads completed and all eight jobs wrote output during each of the 40 timed parent prompts. The test checks the saved child conversations, parent usage charges and output logs. The timer probe covers the whole run of measured prompts, including time between them.

| Parent workload | Median, ms | p95, ms | p95 delay of a 1 ms timer, ms |
| --- | ---: | ---: | ---: |
| No background work | 8.25 / 7.97 | 9.86 / 10.14 | 5.18 / 4.65 |
| 32 agents and 8 jobs | 56.60 / 56.71 | 64.79 / 65.86 | 35.97 / 36.15 |

### Request size and cache reuse

[prefix.mjs](prefix.mjs) captures the Codex requests Pi serializes for two reads and a final answer. The transport returns synthetic responses. All three configurations enable Code Mode. The two Bitter Pi runs differ only in whether [System](../README.md#system) replaces the default prompt. In the raw results, `all7` uses Pi’s original prompt and `all8` uses System. The benchmark checks that the tool declarations and conversation are identical between those runs.

| First request | Declared tools | Prompt text, tokens | Full input JSON, tokens |
| --- | ---: | ---: | ---: |
| Stock Pi | 5 | 602 | 1,823 |
| Bitter Pi without System | 19 | 652 | 4,579 |
| Bitter Pi with System | 19 | 626 | 4,556 |

With the same tools available, System shortened the prompt by 26 tokens. The full input includes the serialized tool definitions, message formatting and user request. All eight extensions together added 12,556 bytes to each of the first three inputs compared with stock Pi. Token counts are estimates using `o200k_base`, not provider usage or billing data. Paths in the prompt can change the counts slightly.

Both Bitter Pi runs continue through two native compactions. A new checkpoint changes the conversation by design. Between checkpoints the benchmark verifies that subsequent calls and the compaction request preserve every earlier input item in order, as well as the cache key and request settings.

All 11 input items matched at the second compaction, including the History reminder. A matching prefix makes cache reuse possible. Only a provider can report an actual hit.

To include the token estimate, run `node benchmarks/prefix.mjs --tiktoken /path/to/python` with a local Python environment that already has `tiktoken` and cached `o200k_base` data under `/tmp/data-gym-cache`. The default command reports bytes without requiring Python. Neither mode downloads anything.

### Cost when no JavaScript jobs run

These runs load the extensions without starting a JavaScript job. The [0.9.0 measurements](results/0.9.0.jsonl) used the same host, SDK and workloads. We didn’t interleave the releases. Small differences, particularly in single cold starts and path-dependent token estimates, need not reflect a repeatable effect.

| Workload | 0.9.0 | 0.10.0 |
| --- | ---: | ---: |
| Fresh startup, empty transform cache | 686 ms | 744 ms |
| Fresh text turn, warm median | 3.79 ms | 3.76 ms |
| Fresh Code Mode turn, warm median | 62.27 ms | 61.45 ms |
| Text turn after 1,024 exchanges, warm median | 6.96 ms | 6.43 ms |
| Tool declaration bytes over stock Pi | 11,941 | 11,956 |
| First prompt / full input, estimated tokens | 624 / 4,551 | 626 / 4,556 |
| Parent under load, median in each pass | 50.48 / 49.61 ms | 56.60 / 56.71 ms |

Both runs declared 19 tools. The declaration size exceeds the runner’s 11 KiB review threshold in both configurations. JavaScript uses `job_run`; `sleep` is local to the job and doesn’t appear in the parent’s declarations.

## Scale tests

### Long conversations

We ran each test first with stock Pi, then with all eight extensions enabled. The largest [synthetic session](scale.mjs) contained 180,000 exchanges, each with a user message, a tool call, its result and an assistant reply. Most tool results were 31,232 bytes. A compaction record every 200 exchanges left a summary and eight exchanges in context when Pi reopened the file. The timings exclude compaction itself.

At 720,900 entries and 5.86 GB, this file was more than ten times the size and row count of our reference session (554 MB and 71,149 lines).

| Local work | Stock Pi | All eight extensions |
| --- | ---: | ---: |
| Start a fresh session with an empty transform cache | 22 ms | 744 ms |
| Process a text reply in a fresh session | 1.47 ms | 3.76 ms |
| Process a text reply after 1,024 exchanges | 3.85 ms | 6.43 ms |
| Reopen the 5.86 GB file and bind extensions | 11.02 s | 11.77 s |
| Process a text reply in that session | 1.65 s | 1.67 s |
| Complete a Code Mode turn in that session | 2.66 s | 2.63 s |
| Peak resident memory during the large run | 6.98 GiB | 6.74 GiB |

Turn times are medians of seven samples after warm-up. Startup and peak memory are single measurements. Both can vary with filesystem caching and memory pressure. Stock Pi ran first, so the startup times don’t isolate the cost of the extensions. The extensions added 11,956 bytes of tool declarations and no extra copies or projections of the session on individual turns. See [Idle turns](#idle-turns) for how we count those operations.

After the turns, we asked for a `session` snapshot, which took 558 ms. The first `history` call wrote 720,048 rows (5.71 GB) in 13.7 seconds. A second call with no intervening messages reused the file in under 1 ms. Both timings exclude searching the file.

### Concurrent subagents

The [delegation test](delegate.mjs) loads Agents alone and raises `maxConcurrent` to 256 in a temporary configuration. Each child has its own Pi session, prompt and saved transcript. The provider holds every reply until all 256 requests have arrived, so the test can’t pass by running smaller batches in sequence.

The first batch took 780 ms. The median of the next five was 690 ms. We timed the calls from launch through completion, excluding extension loading and the later checks of IDs, files, replies and usage. Each child received one short answer.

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
| 1,000 | 0.55 ms | 0.32 ms | 922 |
| 32,000 | 18.77 ms | 14.25 ms | 946 |
| 100,000 | 49.96 ms | 42.67 ms | 934 |
| 1,000,000 | 985.89 ms | 909.49 ms | 940 |

`firstMs` times the first call after SDK setup. `medianMs` includes the context query, usage accounting and serialization. `piContextMs` is the separate control. Output must stay under 2 KiB on these fixtures. Heap deltas don’t measure peak allocation.

For a local comparison, pass `--file /path/to/selected.jsonl`. This loads the entire file into memory. Keep results from real sessions private.

## Terminal views

`node --experimental-transform-types --expose-gc benchmarks/visual.mjs` uses Pi’s tool cards and in-memory UI callbacks. With 500 entries, opening and drawing `/agents` took a median of 0.27 ms and `/jobs` took 0.10 ms. Restoring and drawing 2,400 tool cards took 39.98 ms. Redrawing the cached cards took 0.54 ms.

The test also navigates and resizes menus, refreshes the activity panel with 200 live entries and follows changing job output. Over 100 changing frames in one simulated second, the inspector reads output four times. Unchanged frames require no reads.

These times exclude terminal I/O and the first menu import.

## Jobs latency

On a POSIX host, `node benchmarks/jobs/latency.mjs` checks how promptly a 5 ms timer fires while Jobs handles different loads. Each sample lasts 2.5 seconds.

| Workload | Extra delay at the 95th percentile |
| --- | ---: |
| Idle | 0.19 ms |
| Capturing 64 MiB of local output | 0.18 ms |
| 32 sleeping jobs with exit notifications enabled | 0.18 ms |

The report also includes time to start the jobs, status events, changes in resident memory and CPU time. The timer itself contributes to the CPU measurement.

The `bash` workload in [jobs/bench.mjs](jobs/bench.mjs) times `printf` from launch through `job_read` with Jobs alone. It uses a local Git archive of 0.9.0 for the comparison. Each pass measures 51 serial commands after one warm-up. Times are in milliseconds, shown as pass 1 / pass 2.

| Version | Job ID, median | Completion, median | Completion, p95 |
| --- | ---: | ---: | ---: |
| 0.9.0 | 1.60 / 1.63 | 2.47 / 2.51 | 3.43 / 3.88 |
| 0.10.0 | 1.77 / 1.62 | 2.68 / 2.49 | 3.87 / 3.87 |

## JavaScript jobs

Run `node benchmarks/jobs/bench.mjs` on a POSIX host with Bash, `tar` and a local `v0.9.0` Git tag. Use `--smoke` for a short functional check or select workloads by name: `bash`, `js`, `poll`, `workers`, `mixed`. The [runner](jobs/bench.mjs) uses a fresh process, temporary home and transform cache for each row. It checks results, worker limits and shutdown. Timings start after the root sessions load. Slash-separated numbers below are **pass 1 / pass 2**.

### Launch, cancellation and memory

With Jobs alone, the [program](jobs/programs.mjs) calls a local verification tool and optionally reads one thread from a [stdio MCP server](jobs/thread.mjs). No model requests drive the program. Cold times measure one first launch per process, including loading the JavaScript driver. Warm times cover 11 more launches, one at a time. Completion includes reading the output. The runner checks each result. Cancellation is a separate measurement: three groups of four jobs, all sleeping before the stop requests.

| Time, ms | Local tool | Local tool and MCP |
| --- | ---: | ---: |
| First job ID | 71.8 / 71.2 | 69.9 / 74.4 |
| First completion | 237 / 235 | 246 / 253 |
| Warm job ID, median | 1.31 / 1.34 | 1.46 / 1.37 |
| Warm first tool entry, median | 67.7 / 66.7 | 70.9 / 69.4 |
| Warm completion, median | 69.0 / 68.1 | 77.7 / 75.9 |
| Warm completion, p95 | 75.6 / 73.1 | 82.4 / 82.3 |
| Stop to finished, median | 1.8 / 2.0 | 6.7 / 6.5 |
| Stop to finished, p95 | 3.9 / 3.8 | 8.6 / 7.9 |

Four sleeping jobs used about 45–48 MiB more resident memory in Pi than the warm idle process, excluding MCP subprocesses. With MCP, there was one connection for the root and a separate process per job, about 48 MiB each at the sampled median. The server received exactly 24 reads over the 24 jobs in each pass.

With all 24 results retained, there were no live workers or extra MCP connections. The harness also checked that the logs and all fixture processes disappeared on shutdown. Resident memory didn’t return to the initial level: after shutdown and garbage collection, Pi still held about 58–73 MiB more than before the first launch. The main JavaScript heap was only 3–4 MiB above its initial size. RSS includes allocator and runtime caches; it isn’t a count of live objects.

### Sustained polling

Two programs each read a thread 1,025 times, sleeping 10 ms between reads. Each program kept one worker and one connection, ignored changing metadata and returned only the new reply. With a separate cold check, the server received 2,051 reads per pass. The measured pair took 12.34 / 12.49 s and consumed 3.41 / 3.52 CPU seconds in Pi.

Server-to-server intervals include sleep, tool dispatch and IPC. The median for the first 128 intervals per job was 11.86 / 11.65 ms, versus 12.92 / 13.22 ms for the last 128. Pi’s RSS went from 247 / 263 MiB at 256 combined reads to 307 / 303 MiB at 2,050. We didn’t force garbage collection during polling. Pi keeps progress rows beyond the saved transcript’s call limit. These measurements don’t establish a bound for an indefinite loop.

### Worker contention

The [worker test](jobs/workers.mjs) synchronizes 256 subagents at the provider, then has each call the same 100 ms asynchronous tool directly or through Code Mode. Agents runs alone. A second root starts a foreground Code Mode turn when the first child enters the tool. Each pass warms up with four children, then runs three full batches. The batch clock starts at barrier release, excluding agent creation.

| Child call / ceiling | Peak overlap | Calls/s | Est. queue, ms | Foreground, ms | Peak RSS, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct | 256 / 256 | 417.3 / 415.7 | — | 71 / 72 | 475 / 467 |
| Code Mode / 2 | 2 / 2 | 12.0 / 11.9 | 10,684 / 10,718 | 21,152 / 21,214 | 484 / 491 |
| Code Mode / 4 | 4 / 4 | 23.6 / 23.5 | 5,412 / 5,414 | 10,583 / 10,671 | 572 / 578 |
| Code Mode / 8 | 8 / 8 | 44.3 / 44.9 | 2,854 / 2,872 | 5,392 / 5,335 | 627 / 631 |
| Code Mode / 16 | 16 / 16 | 76.0 / 75.4 | 1,691 / 1,727 | 3,004 / 2,993 | 738 / 735 |
| Code Mode / 32 | 20 / 22 | 84.1 / 82.0 | 1,441 / 1,463 | 2,616 / 2,564 | 953 / 966 |
| Code Mode / 64 | 33 / 28 | 84.4 / 84.8 | 1,281 / 1,313 | 2,493 / 2,430 | 1,384 / 1,353 |

No child or foreground call timed out in the measured batches.

Overlap, throughput and foreground time are medians across the three batches in each pass. Queue time is the median across 768 child calls per pass. Pi doesn’t expose an admission timestamp, so the estimate pairs Code Mode dispatch hooks with worker creation events in arrival order. It includes setup before admission but excludes VM startup. The raw rows also report p95, CPU, delay against a 5 ms timer, time to tool entry, timeout rates and lifetime peak RSS including workers but excluding subprocesses.

The 128- and 256-worker configurations exceeded the memory budget in both passes. The runner skips a configuration if its estimate (512 MiB plus 3 MiB per agent and 64 MiB per worker) exceeds 60% of available memory. This guard applies only to the benchmark. A worker ceiling is not a prediction of tool overlap.

### A waiting parent and two sleeping jobs

With Agents and Jobs together, two roots each ran one sleeping JavaScript job. A parent script waited for eight subagents. A fixed ceiling of four left one worker for child scripts: peak tool overlap was one and the other root’s foreground turn took 1,316 / 1,319 ms. With the managed ceiling of 11, all eight overlapped and the foreground turn took 169 / 170 ms. A temporary third root raised the managed ceiling to 1,027 without allocating that many workers. Closing it restored 11. Bash jobs inherited the explicit override but not the managed value.

## History and search

With ripgrep installed, run:

```sh
node benchmarks/history.mjs
node benchmarks/history.mjs 24000 4096 3 mixed
```

Both commands search 24,000 entries. The second mixes Unicode, quotes and line breaks into the tool output. The table shows median Code Mode call times over three runs, including one exact-match search with `rg`.

| Source text | Build transcript and search | Reuse transcript and search |
| --- | ---: | ---: |
| Plain (89 MB) | 284 ms | 75 ms |
| Mixed (100 MB) | 497 ms | 78 ms |

## Delegation

The default `node benchmarks/delegate.mjs` workload runs 12 rounds. Each round starts a child, resumes its session and then starts four other children at once. All four must reach the provider before any can finish. After the first round, the median times were 2.97 ms to start one child, 2.10 ms to resume it and 11.24 ms for the batch of four.

For comparison, a run on 0.9.0 on the same host measured 2.82, 1.79 and 9.73 ms respectively.

Two checks run outside those timings. The first starts 11 calls with the default limit of 10. The eleventh can reach the provider only after the parent records a charge for a finished run. This batch counts toward `calls` and `children`. The `metering` check runs agents for 1, 10 and 100 responses. Each produced one parent charge. Both the default and 256-agent runs matched saved usage totals.

To compare implementations, pass a trusted Agents entry file as the only argument. Times are in milliseconds per operation or per batch:

- `loadMs` covers SDK resource loading. `loadPlusFirstMs` includes the first launch, so you can see if work moved from startup to first use.
- `sync` ends when dispatch returns promises. `firstFaux` and `toFaux` measure when the first and last requests reach the scripted provider.
- `tail` covers the time from the last arrival through receipt of replies and completion.

## Idle turns

`npm run --silent bench` prints JSON Lines comparing stock Pi with the extensions in the package manifest. The [0.10.0 results](results/0.10.0.jsonl) include the fresh and 1,024-exchange runs with all eight extensions. To test a different set, pass trusted entry files in load order:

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
