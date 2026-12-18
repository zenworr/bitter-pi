# Measuring Pi’s performance

We measured the time Pi spends on your machine, from editing files and drawing the conversation to running [background jobs](#javascript-jobs) and [subagents](#delegation). Scripted replies let us time the work without waiting for a network or a model. For tests of the model’s choices, see [Evals](../evals/README.md).

## Active sessions

A configuration edit in a session with 1,000 previous exchanges took a median of 81 ms in stock Pi and 91 ms with Bitter Pi. With 100,000 exchanges, both took about 2.3 seconds. Most of the conversation had already been compacted in both cases. The size of the saved session still mattered.

For the [0.11.0 measurements](results/0.11.0.jsonl) we ran one workload at a time on December 17, 2026, using Pi 1.10.0 and Node 24.22.3 on Linux (Intel Core i7-9700T, 8 vCPUs, 12 GiB RAM). Unless a test names individual extensions, Bitter Pi means all eight. For editing, rendering, parallel work and JavaScript jobs, we reversed the order of the configurations on the second pass.

### Editing and verifying a change

For each prompt, Pi reads a configuration file and its validator together, edits a concurrency limit, runs the validator in Bash and checks the edited value from Code Mode. The [test](work.mjs) scripts four model responses and verifies the tool results, all 192 queue checks and the final file contents.

We timed 22 prompts per configuration, including tool calls and writes to disk. Startup, manual compaction and rendering are separate. The 95th percentile (p95) here is the time for the second slowest prompt.

| Saved exchanges | Stock median / p95 | All eight median / p95 | Median CPU time, stock / all eight |
| ---: | ---: | ---: | ---: |
| 1,000 | 81 / 97 ms | 91 / 98 ms | 107 / 127 ms |
| 10,000 | 193 / 201 ms | 228 / 248 ms | 216 / 264 ms |
| 100,000 | 2.32 / 2.67 s | 2.27 / 2.72 s | 2.35 / 2.31 s |

The following table shows how long Pi could pause during one of those edits. We sampled a timer every 5 ms, took the longest delay beyond 5 ms in each prompt and reported the median of those delays. We included the final gap before the prompt returned. Peak memory covers the whole Pi process, including file generation, loading and warm-up. CPU time above includes worker threads but excludes the validator subprocess.

| Saved exchanges | Median worst delay, stock / all eight | Peak memory, stock / all eight |
| ---: | ---: | ---: |
| 1,000 | 5 / 8 ms | 235 / 323 MiB |
| 10,000 | 39 / 50 ms | 392 / 383 MiB |
| 100,000 | 805 / 785 ms | 1,425 / 1,474 MiB |

**How we built the sessions.** Each simulated exchange has a user message, an assistant response with thinking and a tool call, a tool result and a final answer. The calls cycle through reads, edits, commands and Code Mode. A summary every 100 exchanges leaves 40 exchanges in context at startup. The largest file holds 401,000 entries, including 1,000 compactions.

**What Pi reads and writes.** Each process warms up once, then handles 11 timed prompts. Between prompts five and six, Pi compacts with a scripted summary and continues on the same branch. In each pass, stock Pi and Bitter Pi made 98 calls each to `getEntries`, `getBranch` and `buildSessionProjection` on the main session. These counts overlap because Pi makes some calls from inside others. The test compares them prompt by prompt.

Each pass added about 293 kB to the session file on stock Pi and 304 kB with Bitter Pi. At compaction Pi saves the system message and tool declarations again. That record accounted for 11,632 extra bytes.

### Drawing and scrolling the conversation

The [rendering test](render.mjs) draws the part of a conversation Pi displays after compaction: one summary, 320 messages and 80 tool cards. Half the cards show saved job and subagent results. Stock Pi uses its fallback renderer for these cards.

The table gives the median time per frame in each pass, shown as **first pass / second pass**. Pi drew into a virtual terminal. The timings include component updates and rendering but exclude the frame scheduler, terminal I/O, editor and widgets.

| Action | Stock Pi, ms | Bitter Pi, ms |
| --- | ---: | ---: |
| Scroll three lines | 0.14 / 0.15 | 0.14 / 0.09 |
| Add a line to a streaming reply | 1.16 / 1.26 | 1.11 / 1.06 |
| Resize from 112 to 72 columns | 16.68 / 17.16 | 11.87 / 9.78 |
| Expand the transcript | 30.83 / 31.31 | 26.13 / 22.48 |

After warm-up, each pass measured 40 scrolls, 40 streaming updates, 20 resizes in each direction and 20 expand/collapse cycles. The test checks scroll position, visible text, line widths and matching inputs. A control conversation uses only Pi’s read and Bash cards and must render identically in both configurations. The [raw results](results/0.11.0.jsonl) include p95 times and the first frame.

### Working while subagents and jobs run

How long does it take the main agent to read and check two files while other work is running? The [parallel test](parallel.mjs) keeps all eight extensions enabled in both cases. With background work active, 32 subagents each read another file while eight Bash jobs write timestamped output.

Both passes verified that all 32 reads finished and all eight jobs wrote output during each of the 40 timed prompts. The main agent’s time excludes the wait for the next round to be ready. A separate 1 ms timer measures delays across the whole run, including gaps between prompts. The test also checks the saved conversations, usage records and job logs.

| Parent workload | Median, ms | p95, ms | p95 delay of a 1 ms timer, ms |
| --- | ---: | ---: | ---: |
| No background work | 7.69 / 7.57 | 9.21 / 9.44 | 4.92 / 4.75 |
| 32 agents and 8 jobs | 55.81 / 55.43 | 64.26 / 64.56 | 35.16 / 34.51 |

### Request size and cache reuse

A request includes the system prompt, the tool definitions and the conversation. To see which parts of the input change, [prefix.mjs](prefix.mjs) captures the Codex requests Pi prepares for two file reads and a final answer. A local test provider supplies the replies.

All three configurations use Code Mode. The two Bitter Pi runs have identical tools and messages. Only [System](../README.md#system) differs: `all7` in the raw results uses Pi’s default prompt and `all8` uses System.

| First request | Declared tools | Prompt text, tokens | Full input JSON, tokens |
| --- | ---: | ---: | ---: |
| Stock Pi | 5 | 602 | 1,823 |
| Bitter Pi without System | 19 | 652 | 4,511 |
| Bitter Pi with System | 19 | 626 | 4,488 |

With the same tools available, System shortened the prompt by 26 tokens. The full input includes the serialized tool definitions, message formatting and user request. All eight extensions together added 12,079 bytes to each of the first three inputs compared with stock Pi. Token counts are estimates using `o200k_base`, not provider usage or billing data. Paths in the prompt can change the counts slightly.

A provider may be able to reuse earlier input if the beginning of each request stays the same. We checked both Bitter Pi configurations through two native compactions. A checkpoint replaces earlier conversation items. Between checkpoints, every request, including the next compaction, kept all previous input items in order, along with the cache key and request settings.

At the second compaction all 11 items matched, including the reminder that History can retrieve earlier messages. Only the provider can report an actual cache hit.

To include the token estimate, run `node benchmarks/prefix.mjs --tiktoken /path/to/python` with a local Python environment that already has `tiktoken` and cached `o200k_base` data under `/tmp/data-gym-cache`. The default command reports bytes without requiring Python. Neither mode downloads anything.

### Comparing versions

These runs load all eight extensions without starting a JavaScript job. The [0.10.0 measurements](results/0.10.0.jsonl) used the same host, SDK and workloads. We tested the two releases separately, so small timing differences may not be repeatable. A cold start includes the first time Pi loads and transforms the extension code.

| Workload | 0.10.0 | 0.11.0 |
| --- | ---: | ---: |
| Fresh startup, empty transform cache | 744 ms | 743 ms |
| Fresh text turn, warm median | 3.76 ms | 3.73 ms |
| Fresh Code Mode turn, warm median | 61.45 ms | 61.98 ms |
| Text turn after 1,024 exchanges, warm median | 6.43 ms | 6.24 ms |
| Tool declaration bytes over stock Pi | 11,956 | 11,479 |
| First prompt / full input, estimated tokens | 626 / 4,556 | 626 / 4,488 |
| Parent under load, median in each pass | 56.60 / 56.71 ms | 55.81 / 55.43 ms |

Both versions declared 19 tools and exceeded the test’s 11 KiB threshold for reviewing declaration size.

### Running the active session tests

From the checkout, run `npm ci --ignore-scripts` with Node 24. Use a POSIX host with Bash. The largest of these four tests needs several minutes, at least 1 GB of temporary space and 2 GiB of available RAM. Run one command at a time. The first three accept `--smoke` for a short functional check.

```sh
node benchmarks/work.mjs
node benchmarks/render.mjs
node benchmarks/parallel.mjs
node benchmarks/prefix.mjs
```

## Scale tests

### Long conversations

Reopening a 5.86 GB conversation took about 12 seconds in both configurations. The [synthetic session](scale.mjs) contained 720,900 entries across 180,000 exchanges. Each exchange contained a user message, a tool call, its result and an assistant reply. Most tool results were 31,232 bytes. Pi had only a summary and eight exchanges in context at startup because the file included a compaction every 200 exchanges.

The table compares that session with a fresh one and a shorter saved conversation. The timings exclude compaction itself.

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

After the timed turns, `session` took 577 ms to report context and usage. The first `history` call spent 13.7 seconds writing a 5.71 GB transcript with 720,948 rows, including 900 compaction markers. With no intervening messages, a second call reused the file in under 1 ms. Neither time includes searching the file.

### Concurrent subagents

With 256 subagents starting together, the first batch took 772 ms and the median of the next five was 705 ms. Each agent received one short scripted answer. The times cover launch through completion, excluding extension loading and the later checks of IDs, files, replies and usage.

The [delegation test](delegate.mjs) loads Agents alone and raises `maxConcurrent` to 256 in a temporary configuration. Each agent has its own Pi session, prompt and saved transcript. The provider holds every reply until all 256 requests have arrived, so the test can’t pass by running smaller batches in sequence.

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

A [Session](../docs/context.md#session) result stayed under 1 KiB even for a million entries, but computing it took about a second. Most of that time went to Pi’s own estimate of how much context the model was using.

Run `node --expose-gc benchmarks/session-info.mjs` to compare a full `session` call with Pi’s context query alone. The test uses synthetic conversations in memory and alternates which call runs first.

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

With 500 entries, opening and drawing `/agents` took a median of 0.29 ms and `/jobs` took 0.10 ms. Restoring and drawing 2,400 tool cards took 40.29 ms. Redrawing the cached cards took 0.59 ms. These timings exclude terminal I/O and the first menu import.

`node --experimental-transform-types --expose-gc benchmarks/visual.mjs` also navigates and resizes menus, refreshes the activity panel with 200 live entries and follows changing job output. Over 100 changing frames in one simulated second, the inspector reads output four times. Unchanged frames require no reads.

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

A JavaScript job returns its ID before it starts calling tools. The first launch in a fresh process took about 70–75 ms to return the ID. Subsequent launches typically took under 2 ms. The caller could keep working while the program set up its own Pi session.

### Launch, cancellation and memory

The [test program](jobs/programs.mjs) calls a local verification tool. In the second configuration it also reads a thread from a [local MCP server](jobs/thread.mjs) that communicates over standard input and output. Both configurations load Jobs alone.

The table shows **first pass / second pass**. The first launch includes loading the JavaScript runner. Warm timings cover 11 more launches, one at a time. Completion includes reading the output. We timed cancellation separately using three groups of four jobs, all sleeping before the stop requests.

| Time, ms | Local tool | Local tool and MCP |
| --- | ---: | ---: |
| First job ID | 70.8 / 75.3 | 71.1 / 70.2 |
| First completion | 234 / 239 | 248 / 247 |
| Warm job ID, median | 1.38 / 1.33 | 1.46 / 1.37 |
| Time to first tool call after warm-up, median | 67.4 / 66.0 | 71.1 / 69.9 |
| Warm completion, median | 68.9 / 67.3 | 78.1 / 76.7 |
| Warm completion, p95 | 73.8 / 72.8 | 87.8 / 80.8 |
| Time to stop, median | 2.6 / 1.8 | 6.8 / 6.5 |
| Time to stop, p95 | 3.5 / 3.7 | 8.7 / 8.3 |

Four sleeping jobs used about 46–48 MiB more resident memory in Pi than the warm idle process, excluding MCP subprocesses. With MCP, the main session kept its own connection and each job started a separate server process. The median server process used about 48 MiB. The server received exactly 24 reads over the 24 jobs in each pass.

With all 24 results retained, there were no live workers or extra MCP connections. The harness also checked that the logs and all fixture processes disappeared on shutdown. Resident memory didn’t return to the initial level: after shutdown and garbage collection, Pi still held about 57–71 MiB more than before the first launch. The main JavaScript heap was only 3–4 MiB above its initial size. RSS includes allocator and runtime caches; it isn’t a count of live objects.

### Sustained polling

Two programs each read a thread 1,025 times, sleeping 10 ms between reads. Each program kept one worker and one connection, ignored changing metadata and returned only the new reply. With a separate cold check, the server received 2,051 reads per pass. The measured pair took 12.43 / 12.33 s and consumed 3.54 / 3.50 CPU seconds in Pi.

We timed the gaps between reads at the server, including sleep, tool calls and communication between processes. The median for the first 128 intervals per job was 11.63 / 11.83 ms, versus 12.53 / 12.41 ms for the last 128. Pi’s resident memory (RSS) went from 246 / 243 MiB at 256 combined reads to 302 / 302 MiB at 2,050. We didn’t force garbage collection during polling. Pi keeps progress rows beyond the saved transcript’s call limit. These measurements don’t establish a bound for an indefinite loop.

### Worker contention

A Code Mode [worker](../docs/jobs.md#code-mode-workers) runs one script at a time. When many scripts compete for a few workers, even an unrelated foreground request can spend seconds in the queue. With two workers shared by 256 subagents, that request took about 21 seconds. With 32 workers it took less than three seconds in both passes.

The [worker test](jobs/workers.mjs) loads Agents alone. A scripted provider releases all 256 subagents together. Each calls the same 100 ms asynchronous tool, either directly or through Code Mode. As soon as the first subagent enters the tool, a second Pi session in the same process starts a foreground Code Mode turn.

Each pass warms up with four agents and runs three full batches. The timer starts when the provider releases the replies, excluding agent creation. Peak overlap counts simultaneous tool calls. The ceiling limits workers, so actual overlap can be lower.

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

Overlap, throughput and foreground time are medians across the three batches in each pass. Queue time is the median across 768 child calls per pass. Pi doesn’t expose an admission timestamp, so the estimate pairs Code Mode dispatch hooks with worker creation events in arrival order. It includes setup before Pi assigns a worker but excludes the time to start the JavaScript sandbox. The raw rows also report p95, CPU, delay against a 5 ms timer, time to tool entry, timeout rates and lifetime peak RSS including workers but excluding subprocesses.

The 128- and 256-worker configurations exceeded the memory budget in both passes. The runner skips a configuration if its estimate (512 MiB plus 3 MiB per agent and 64 MiB per worker) exceeds 60% of available memory. This guard applies only to the benchmark.

### A waiting parent and two sleeping jobs

Two Pi sessions each ran a sleeping JavaScript job. A parent script waited for eight subagents. Together, the two jobs and the parent held three workers. With a fixed limit of four, the children had to take turns using the one worker left. The other session’s foreground turn took 1,325 / 1,319 ms.

With eight agent slots, Bitter Pi allowed 11 workers: eight for agents, one for the parent and two for the jobs. All eight child calls overlapped, and the foreground turn took 171 / 169 ms.

The test also opened a third session configured for 1,024 agents. The shared limit rose to 1,027 without allocating that many workers. Closing the session restored 11. Bash jobs inherited the explicit override but not the calculated limit.

### Running the job tests

Run `node benchmarks/jobs/bench.mjs` on a POSIX host with Bash, `tar` and a local `v0.10.0` Git tag. Use `--smoke` for a short functional check or select workloads by name: `bash`, `js`, `poll`, `workers`, `mixed`. The [runner](jobs/bench.mjs) uses a fresh process, temporary home and empty transform cache for each configuration. It checks results, limits and shutdown. Timings start after the main sessions load.

## History and search

The first call to History writes a transcript that later searches can reuse. We timed a Code Mode script that requests the file and searches for one exact match with `rg`. Both conversations start with 24,000 messages and one compaction. The mixed conversation includes Unicode, quotes and line breaks in the tool output. The table shows medians over three runs.

| Source text | Build transcript and search | Reuse transcript and search |
| --- | ---: | ---: |
| Plain (89 MB) | 282 ms | 76 ms |
| Mixed (100 MB) | 502 ms | 79 ms |

To run both tests, install ripgrep and run:

```sh
node benchmarks/history.mjs
node benchmarks/history.mjs 24000 4096 3 mixed
```

## Delegation

The default `node benchmarks/delegate.mjs` workload runs 12 rounds. Each round starts a child, resumes its session and then starts four other children at once. All four must reach the provider before any can finish. After the first round, the median times were 2.65 ms to start one child, 1.71 ms to resume it and 9.47 ms for the batch of four.

For comparison, a run on 0.10.0 on the same host measured 2.97, 2.10 and 11.24 ms respectively.

Two checks run outside those timings. The first starts 11 calls with the default limit of 10. The eleventh can reach the provider only after the parent records a charge for a finished run. This batch counts toward `calls` and `children`. The `metering` check runs agents for 1, 10 and 100 responses. Each produced one [usage record](../docs/session-plan.md#why-record-usage-at-completion) in the parent session. Both the default and 256-agent runs matched saved usage totals.

To compare implementations, pass a trusted Agents entry file as the only argument. Times are in milliseconds per operation or per batch:

- `loadMs` covers SDK resource loading. `loadPlusFirstMs` includes the first launch, so you can see if work moved from startup to first use.
- `sync` ends when dispatch returns promises. `firstFaux` and `toFaux` measure when the first and last requests reach the scripted provider.
- `tail` covers the time from the last arrival through receipt of replies and completion.

## Idle turns

To measure the cost of loading extensions the model doesn’t use, `npm run --silent bench` times a short reply and a simple Code Mode calculation in stock Pi and with the extensions in the package manifest. It prints one JSON record per line. The [0.11.0 results](results/0.11.0.jsonl) include the fresh and 1,024-exchange runs with all eight extensions. To test a different set, pass trusted entry files in load order:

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

To find slow scripts in a real conversation, run `node benchmarks/session.mjs /path/to/session.jsonl --since 2026-01-01T00:00:00Z`. This reads one Pi session file, including other branches. Omit `--since` to include the whole file.

The local JSON report lists top-level and nested durations, error counts, returned text sizes and the five slowest timed scripts with their longest nested call. It omits arguments, outputs and error strings. Timestamps and entry IDs are still private metadata.

Durations overlap and exclude time before dispatch. Character counts measure returned text, not the size of the files read.
