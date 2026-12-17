# Measuring Pi’s performance

These tests measure local overhead with scripted replies. See [Evals](../evals/README.md) for tool selection and conversation recovery.

## Active sessions

The [0.11.0 results](results/0.11.0.jsonl) cover all eight extensions on Pi 1.10.0 and Node 24.22.3. We ran the workloads one at a time on December 17, 2026 on Linux with an Intel Core i7-9700T (8 vCPUs) and 12 GiB of RAM. The editing, rendering, parallel and [JavaScript jobs](#javascript-jobs) tests use two passes in opposite order. Timings exclude network and model latency.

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
| 1,000 | 81 / 97 ms | 91 / 98 ms | 107 / 127 ms |
| 10,000 | 193 / 201 ms | 228 / 248 ms | 216 / 264 ms |
| 100,000 | 2.32 / 2.67 s | 2.27 / 2.72 s | 2.35 / 2.31 s |

CPU time includes Pi’s worker threads but excludes the validator subprocess. Peak resident memory covers the whole Pi process lifetime, including file generation, loading and warm-up. To measure stalls, we sampled a 5 ms timer and recorded the worst delay beyond 5 ms during each prompt, including any final gap before the prompt returned.

| Saved exchanges | Median worst delay, stock / all eight | Peak memory, stock / all eight |
| ---: | ---: | ---: |
| 1,000 | 5 / 8 ms | 235 / 323 MiB |
| 10,000 | 39 / 50 ms | 392 / 383 MiB |
| 100,000 | 805 / 785 ms | 1,425 / 1,474 MiB |

Across the 11 timed prompts in each pass, stock Pi and Bitter Pi made the same number of calls to the main session manager: 98 each to `getEntries`, `getBranch` and `buildSessionProjection`. These counts overlap because Pi makes some calls from inside others. The runner checks them prompt by prompt. It also measures how much the session file grows. Each pass added about 293 kB on stock Pi and 304 kB with Bitter Pi. Pi saves the system message and tool declarations again at compaction. That single record accounted for 11,632 extra bytes.

### Drawing and scrolling the conversation

[render.mjs](render.mjs) replays the part Pi displays after compaction: one summary, 320 messages and 80 tool cards. Pi draws into a virtual terminal. The test times component updates and rendering, excluding the frame scheduler, terminal I/O, editor and widgets. It verifies the scroll position, visible text, line widths and matching input for both configurations.

The control uses only Pi’s read and Bash cards and checks that both configurations draw identical output. The mixed conversation replaces half the cards with saved job and subagent results. With Bitter Pi disabled, Pi displays those results using its fallback renderer. Here are the median frame times for the mixed conversation, with both passes shown separately.

| Action | Stock Pi, ms | Bitter Pi, ms |
| --- | ---: | ---: |
| Scroll three lines | 0.14 / 0.15 | 0.14 / 0.09 |
| Add a line to a streaming reply | 1.16 / 1.26 | 1.11 / 1.06 |
| Resize from 112 to 72 columns | 16.68 / 17.16 | 11.87 / 9.78 |
| Expand the transcript | 30.83 / 31.31 | 26.13 / 22.48 |

Each pass measured 40 scrolls, 40 streaming updates, 20 resizes in each direction and 20 expand/collapse cycles after warm-up. The [individual results](results/0.11.0.jsonl) also include p95 times and the first frame.

### Working while subagents and jobs run

[parallel.mjs](parallel.mjs) compares the same parent workload with and without background activity. Both runs load all eight extensions. Each parent prompt reads two files and verifies their contents. In the loaded run, 32 subagents each read another file while eight Bash jobs write timestamped output. The next round starts only when all children are ready. The parent timer excludes that wait.

Both passes verified that all 32 child reads completed and all eight jobs wrote output during each of the 40 timed parent prompts. The test checks the saved child conversations, parent usage charges and output logs. The timer probe covers the whole run of measured prompts, including time between them.

| Parent workload | Median, ms | p95, ms | p95 delay of a 1 ms timer, ms |
| --- | ---: | ---: | ---: |
| No background work | 7.69 / 7.57 | 9.21 / 9.44 | 4.92 / 4.75 |
| 32 agents and 8 jobs | 55.81 / 55.43 | 64.26 / 64.56 | 35.16 / 34.51 |

### Request size and cache reuse

[prefix.mjs](prefix.mjs) captures the Codex requests Pi serializes for two reads and a final answer. The transport returns synthetic responses. All three configurations enable Code Mode. The two Bitter Pi runs differ only in whether [System](../README.md#system) replaces the default prompt. In the raw results, `all7` uses Pi’s original prompt and `all8` uses System. The benchmark checks that the tool declarations and conversation are identical between those runs.

| First request | Declared tools | Prompt text, tokens | Full input JSON, tokens |
| --- | ---: | ---: | ---: |
| Stock Pi | 5 | 602 | 1,823 |
| Bitter Pi without System | 19 | 652 | 4,511 |
| Bitter Pi with System | 19 | 626 | 4,488 |

With the same tools available, System shortened the prompt by 26 tokens. The full input includes the serialized tool definitions, message formatting and user request. All eight extensions together added 12,079 bytes to each of the first three inputs compared with stock Pi. Token counts are estimates using `o200k_base`, not provider usage or billing data. Paths in the prompt can change the counts slightly.

Both Bitter Pi runs continue through two native compactions. A new checkpoint changes the conversation by design. Between checkpoints the benchmark verifies that subsequent calls and the compaction request preserve every earlier input item in order, as well as the cache key and request settings.

All 11 input items matched at the second compaction, including the History reminder. A matching prefix makes cache reuse possible. Only a provider can report an actual hit.

To include the token estimate, run `node benchmarks/prefix.mjs --tiktoken /path/to/python` with a local Python environment that already has `tiktoken` and cached `o200k_base` data under `/tmp/data-gym-cache`. The default command reports bytes without requiring Python. Neither mode downloads anything.

### Cost when no JavaScript jobs run

These runs load the extensions without starting a JavaScript job. The [0.10.0 measurements](results/0.10.0.jsonl) used the same host, SDK and workloads. We didn’t interleave the releases. Small differences, particularly in single cold starts and path-dependent token estimates, need not reflect a repeatable effect.

| Workload | 0.10.0 | 0.11.0 |
| --- | ---: | ---: |
| Fresh startup, empty transform cache | 744 ms | 743 ms |
| Fresh text turn, warm median | 3.76 ms | 3.73 ms |
| Fresh Code Mode turn, warm median | 61.45 ms | 61.98 ms |
| Text turn after 1,024 exchanges, warm median | 6.43 ms | 6.24 ms |
| Tool declaration bytes over stock Pi | 11,956 | 11,479 |
| First prompt / full input, estimated tokens | 626 / 4,556 | 626 / 4,488 |
| Parent under load, median in each pass | 56.60 / 56.71 ms | 55.81 / 55.43 ms |

Both runs declared 19 tools. The declaration size exceeds the runner’s 11 KiB review threshold in both configurations. JavaScript uses `job_run`; `sleep` is local to the job and doesn’t appear in the parent’s declarations.

## Scale tests

### Long conversations

We ran each test first with stock Pi, then with all eight extensions enabled. The largest [synthetic session](scale.mjs) contained 180,000 exchanges, each with a user message, a tool call, its result and an assistant reply. Most tool results were 31,232 bytes. A compaction record every 200 exchanges left a summary and eight exchanges in context when Pi reopened the file. The timings exclude compaction itself.

At 720,900 entries and 5.86 GB, this file was more than ten times the size and row count of our reference session (554 MB and 71,149 lines).

| Local work | Stock Pi | All eight extensions |
| --- | ---: | ---: |
| Start a fresh session with an empty transform cache | 22 ms | 743 ms |
| Process a text reply in a fresh session | 1.56 ms | 3.73 ms |
| Process a text reply after 1,024 exchanges | 3.92 ms | 6.24 ms |
| Reopen the 5.86 GB file and bind extensions | 12.32 s | 12.31 s |
| Process a text reply in that session | 1.64 s | 1.69 s |
| Complete a Code Mode turn in that session | 2.68 s | 2.75 s |
| Peak resident memory during the large run | 6.98 GiB | 6.75 GiB |

Turn times are medians of seven samples after warm-up. Startup and peak memory are single measurements. Both can vary with filesystem caching and memory pressure. Stock Pi ran first, so the startup times don’t isolate the cost of the extensions. The extensions added 11,479 bytes of tool declarations and no extra copies or projections of the session on individual turns. See [Idle turns](#idle-turns) for how we count those operations.

After the turns, we asked for a `session` snapshot, which took 577 ms. The first `history` call wrote 720,948 rows, including 900 compaction markers (5.71 GB in total), in 13.7 seconds. A second call with no intervening messages reused the file in under 1 ms. Both timings exclude searching the file.

### Concurrent subagents

The [delegation test](delegate.mjs) loads Agents alone and raises `maxConcurrent` to 256 in a temporary configuration. Each child has its own Pi session, prompt and saved transcript. The provider holds every reply until all 256 requests have arrived, so the test can’t pass by running smaller batches in sequence.

The first batch took 772 ms. The median of the next five was 705 ms. We timed the calls from launch through completion, excluding extension loading and the later checks of IDs, files, replies and usage. Each child received one short answer.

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
| 10 | 0.15 ms | 0.02 ms | 747 |
| 1,000 | 0.57 ms | 0.33 ms | 922 |
| 32,000 | 19.33 ms | 15.57 ms | 946 |
| 100,000 | 55.69 ms | 45.03 ms | 934 |
| 1,000,000 | 998.15 ms | 916.56 ms | 940 |

`firstMs` times the first call after SDK setup. `medianMs` includes the context query, usage accounting and serialization. `piContextMs` is the separate control. Output must stay under 2 KiB on these fixtures. Heap deltas don’t measure peak allocation.

For a local comparison, pass `--file /path/to/selected.jsonl`. This loads the entire file into memory. Keep results from real sessions private.

## Terminal views

`node --experimental-transform-types --expose-gc benchmarks/visual.mjs` uses Pi’s tool cards and in-memory UI callbacks. With 500 entries, opening and drawing `/agents` took a median of 0.29 ms and `/jobs` took 0.10 ms. Restoring and drawing 2,400 tool cards took 40.29 ms. Redrawing the cached cards took 0.59 ms.

The test also navigates and resizes menus, refreshes the activity panel with 200 live entries and follows changing job output. Over 100 changing frames in one simulated second, the inspector reads output four times. Unchanged frames require no reads.

These times exclude terminal I/O and the first menu import.

## Jobs latency

On a POSIX host, `node benchmarks/jobs/latency.mjs` checks how promptly a 5 ms timer fires while Jobs handles different loads. Each sample lasts 2.5 seconds.

| Workload | Extra delay at the 95th percentile |
| --- | ---: |
| Idle | 0.19 ms |
| Capturing 64 MiB of local output | 0.19 ms |
| 32 sleeping jobs with exit notifications enabled | 0.19 ms |

The report also includes time to start the jobs, status events, changes in resident memory and CPU time. The timer itself contributes to the CPU measurement.

The `bash` workload in [jobs/bench.mjs](jobs/bench.mjs) times `printf` from launch through `job_read` with Jobs alone. It uses a local Git archive of 0.10.0 for the comparison. Each pass measures 51 serial commands after one warm-up. Times are in milliseconds, shown as pass 1 / pass 2.

| Version | Job ID, median | Completion, median | Completion, p95 |
| --- | ---: | ---: | ---: |
| 0.10.0 | 1.68 / 1.60 | 2.56 / 2.48 | 4.20 / 3.76 |
| 0.11.0 | 1.59 / 1.56 | 2.47 / 2.44 | 3.57 / 3.71 |

## JavaScript jobs

Run `node benchmarks/jobs/bench.mjs` on a POSIX host with Bash, `tar` and a local `v0.10.0` Git tag. Use `--smoke` for a short functional check or select workloads by name: `bash`, `js`, `poll`, `workers`, `mixed`. The [runner](jobs/bench.mjs) uses a fresh process, temporary home and transform cache for each row. It checks results, worker limits and shutdown. Timings start after the root sessions load. Slash-separated numbers below are **pass 1 / pass 2**.

### Launch, cancellation and memory

With Jobs alone, the [program](jobs/programs.mjs) calls a local verification tool and optionally reads one thread from a [stdio MCP server](jobs/thread.mjs). No model requests drive the program. Cold times measure one first launch per process, including loading the JavaScript driver. Warm times cover 11 more launches, one at a time. Completion includes reading the output. The runner checks each result. Cancellation is a separate measurement: three groups of four jobs, all sleeping before the stop requests.

| Time, ms | Local tool | Local tool and MCP |
| --- | ---: | ---: |
| First job ID | 70.8 / 75.3 | 71.1 / 70.2 |
| First completion | 234 / 239 | 248 / 247 |
| Warm job ID, median | 1.38 / 1.33 | 1.46 / 1.37 |
| Warm first tool entry, median | 67.4 / 66.0 | 71.1 / 69.9 |
| Warm completion, median | 68.9 / 67.3 | 78.1 / 76.7 |
| Warm completion, p95 | 73.8 / 72.8 | 87.8 / 80.8 |
| Stop to finished, median | 2.6 / 1.8 | 6.8 / 6.5 |
| Stop to finished, p95 | 3.5 / 3.7 | 8.7 / 8.3 |

Four sleeping jobs used about 46–48 MiB more resident memory in Pi than the warm idle process, excluding MCP subprocesses. With MCP, there was one connection for the root and a separate process per job, about 48 MiB each at the sampled median. The server received exactly 24 reads over the 24 jobs in each pass.

With all 24 results retained, there were no live workers or extra MCP connections. The harness also checked that the logs and all fixture processes disappeared on shutdown. Resident memory didn’t return to the initial level: after shutdown and garbage collection, Pi still held about 57–71 MiB more than before the first launch. The main JavaScript heap was only 3–4 MiB above its initial size. RSS includes allocator and runtime caches; it isn’t a count of live objects.

### Sustained polling

Two programs each read a thread 1,025 times, sleeping 10 ms between reads. Each program kept one worker and one connection, ignored changing metadata and returned only the new reply. With a separate cold check, the server received 2,051 reads per pass. The measured pair took 12.43 / 12.33 s and consumed 3.54 / 3.50 CPU seconds in Pi.

Server-to-server intervals include sleep, tool dispatch and IPC. The median for the first 128 intervals per job was 11.63 / 11.83 ms, versus 12.53 / 12.41 ms for the last 128. Pi’s RSS went from 246 / 243 MiB at 256 combined reads to 302 / 302 MiB at 2,050. We didn’t force garbage collection during polling. Pi keeps progress rows beyond the saved transcript’s call limit. These measurements don’t establish a bound for an indefinite loop.

### Worker contention

The [worker test](jobs/workers.mjs) synchronizes 256 subagents at the provider, then has each call the same 100 ms asynchronous tool directly or through Code Mode. Agents runs alone. A second root starts a foreground Code Mode turn when the first child enters the tool. Each pass warms up with four children, then runs three full batches. The batch clock starts at barrier release, excluding agent creation.

| Child call / ceiling | Peak overlap | Calls/s | Est. queue, ms | Foreground, ms | Peak RSS, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct | 256 / 256 | 429.4 / 397.3 | — | 72 / 70 | 463 / 464 |
| Code Mode / 2 | 2 / 2 | 12.0 / 12.0 | 10,686 / 10,656 | 21,131 / 21,114 | 510 / 486 |
| Code Mode / 4 | 4 / 4 | 23.7 / 23.6 | 5,411 / 5,405 | 10,533 / 10,507 | 570 / 569 |
| Code Mode / 8 | 8 / 8 | 44.6 / 45.0 | 2,852 / 2,825 | 5,365 / 5,316 | 630 / 631 |
| Code Mode / 16 | 15 / 16 | 74.3 / 77.1 | 1,734 / 1,694 | 3,049 / 2,953 | 741 / 741 |
| Code Mode / 32 | 23 / 22 | 76.1 / 82.8 | 1,557 / 1,490 | 2,877 / 2,623 | 951 / 944 |
| Code Mode / 64 | 33 / 27 | 69.1 / 87.5 | 1,641 / 1,249 | 2,945 / 2,429 | 1,363 / 1,322 |

No child or foreground call timed out in the measured batches.

Overlap, throughput and foreground time are medians across the three batches in each pass. Queue time is the median across 768 child calls per pass. Pi doesn’t expose an admission timestamp, so the estimate pairs Code Mode dispatch hooks with worker creation events in arrival order. It includes setup before admission but excludes VM startup. The raw rows also report p95, CPU, delay against a 5 ms timer, time to tool entry, timeout rates and lifetime peak RSS including workers but excluding subprocesses.

The 128- and 256-worker configurations exceeded the memory budget in both passes. The runner skips a configuration if its estimate (512 MiB plus 3 MiB per agent and 64 MiB per worker) exceeds 60% of available memory. This guard applies only to the benchmark. A worker ceiling is not a prediction of tool overlap.

### A waiting parent and two sleeping jobs

With Agents and Jobs together, two roots each ran one sleeping JavaScript job. A parent script waited for eight subagents. A fixed ceiling of four left one worker for child scripts: peak tool overlap was one and the other root’s foreground turn took 1,325 / 1,319 ms. With the managed ceiling of 11, all eight overlapped and the foreground turn took 171 / 169 ms. A temporary third root raised the managed ceiling to 1,027 without allocating that many workers. Closing it restored 11. Bash jobs inherited the explicit override but not the managed value.

## History and search

With ripgrep installed, run:

```sh
node benchmarks/history.mjs
node benchmarks/history.mjs 24000 4096 3 mixed
```

Both commands start with 24,000 messages and one compaction. The initial transcript has 24,001 rows. The second mixes Unicode, quotes and line breaks into the tool output. The table shows median Code Mode call times over three runs, including one exact-match search with `rg`.

| Source text | Build transcript and search | Reuse transcript and search |
| --- | ---: | ---: |
| Plain (89 MB) | 282 ms | 76 ms |
| Mixed (100 MB) | 502 ms | 79 ms |

## Delegation

The default `node benchmarks/delegate.mjs` workload runs 12 rounds. Each round starts a child, resumes its session and then starts four other children at once. All four must reach the provider before any can finish. After the first round, the median times were 2.65 ms to start one child, 1.71 ms to resume it and 9.47 ms for the batch of four.

For comparison, a run on 0.10.0 on the same host measured 2.97, 2.10 and 11.24 ms respectively.

Two checks run outside those timings. The first starts 11 calls with the default limit of 10. The eleventh can reach the provider only after the parent records a charge for a finished run. This batch counts toward `calls` and `children`. The `metering` check runs agents for 1, 10 and 100 responses. Each produced one parent charge. Both the default and 256-agent runs matched saved usage totals.

To compare implementations, pass a trusted Agents entry file as the only argument. Times are in milliseconds per operation or per batch:

- `loadMs` covers SDK resource loading. `loadPlusFirstMs` includes the first launch, so you can see if work moved from startup to first use.
- `sync` ends when dispatch returns promises. `firstFaux` and `toFaux` measure when the first and last requests reach the scripted provider.
- `tail` covers the time from the last arrival through receipt of replies and completion.

## Idle turns

`npm run --silent bench` prints JSON Lines comparing stock Pi with the extensions in the package manifest. The [0.11.0 results](results/0.11.0.jsonl) include the fresh and 1,024-exchange runs with all eight extensions. To test a different set, pass trusted entry files in load order:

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
