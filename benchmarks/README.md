# Performance benchmarks

These benchmarks compare stock Pi with Bitter Pi. They measure startup, request size, tool execution, memory use and terminal responsiveness. A local provider supplies scripted responses to exclude model and network latency. For tool selection and task accuracy, see [Model evaluations](../evals/README.md).

## Summary

In the editing test, one exchange consists of a user message, an assistant tool call, the tool result and a final answer.

| What we measured | Bitter Pi version | Pi alone | With Bitter Pi |
| --- | --- | ---: | ---: |
| [Opening Pi in a terminal](#typing-in-pi), two runs | 1.0.0 | 672 / 657 ms | 1,425 / 1,427 ms |
| [Editing and verifying a change](#editing-and-verifying-a-change) after 1,000 exchanges, median | 1.0.0 | 85 ms | 98 ms |
| The same edit after 100,000 exchanges, median | 1.0.0 | 2.42 s | 2.60 s |
| [First input JSON](#request-size-and-shared-prefixes), estimated tokens | 1.1.2 | 1,823 | 3,736 |

Median time to echo a six-character marker was under 2 ms with and without Bitter Pi 1.0.0. In the [5.86 GB stress test](#a-586-gb-session-with-470-live-tasks), one edit took 2.30 seconds as 220 agents and 250 jobs finished.

The [timings and scale tests](results/1.0.0.jsonl) cover Bitter Pi 1.0.0 with the original eight extensions unless noted. We ran those benchmarks separately on December 20, 2026, on Linux with Node.js 24.22.3, Pi 1.10.0, an Intel Core i7-9700T, 8 virtual CPUs and 12 GiB of RAM.

The [request size test](#request-size-and-shared-prefixes) covers all nine extensions in 1.1.2. The [Browser test](#browser) measures Browser with Pi’s Code Mode on Linux. The separate SDK startup comparison uses 1.1.0.

Paired times show the first and second passes unless the table specifies a different comparison. At least 95% of samples took no longer than the 95th percentile (p95).

- [Everyday use](#active-sessions): editing, background activity and model requests
- [Terminal responsiveness](#terminal-responsiveness): typing, rendering and large bursts of work
- [Long conversations](#long-conversations): opening a session, searching it and checking usage
- [Subagents](#delegation) and [background jobs](#background-jobs): launch times, cancellation and memory
- [Concurrency](#agents-and-jobs-at-scale): simultaneous waits, message delivery and worker limits
- [Reproducing the measurements](#run-the-benchmarks) and [reading the raw data](#reading-the-raw-measurements)

## Active sessions

### Editing and verifying a change

Pi reads a configuration file and its validator, changes a concurrency limit and runs the validator in Bash. It checks the edited value from Code Mode. The [test](work.mjs) verifies the tool results, all 192 queue checks and the final files.

Each row covers 22 prompts per configuration. The first number is the median. The second is the 95th percentile, the second slowest prompt here. Times include tools and writes to disk. Startup, manual compaction and terminal rendering are measured separately.

| Saved exchanges | Pi alone, median / p95 | Bitter Pi, median / p95 | Median CPU, Pi / Bitter Pi |
| --- | ---: | ---: | ---: |
| 1,000 | 85 / 100 ms | 98 / 112 ms | 109 / 126 ms |
| 10,000 | 195 / 202 ms | 218 / 233 ms | 217 / 246 ms |
| 100,000 | 2.42 / 2.79 s | 2.60 / 2.89 s | 2.45 / 2.65 s |

Even after compaction, the size of the saved conversation mattered. Of the 100,000 exchanges on disk, Pi had just 40 in context at startup. With Bitter Pi, the median of each prompt’s longest timer delay was 874 ms. This measures event-loop delay, not a screen freeze.

| Saved exchanges | Median maximum timer delay, Pi / Bitter Pi | Peak memory, Pi / Bitter Pi |
| --- | ---: | ---: |
| 1,000 | 5 / 7 ms | 233 / 319 MiB |
| 10,000 | 40 / 48 ms | 391 / 391 MiB |
| 100,000 | 812 / 874 ms | 1,419 / 1,481 MiB |

<details>
<summary>How the editing test measures timer delays and session reads</summary>

A summary every 100 exchanges brings the largest file to 401,000 entries including 1,000 compactions.

Each pass warms up once, then times 11 prompts. Between prompts five and six, Pi compacts with a scripted summary and continues on the same branch. The second pass reverses the order of the configurations.

We sampled a timer every 5 ms, took the longest delay beyond 5 ms in each prompt and reported the median of those delays. We included the final interval before the prompt returned. Peak memory includes generation, loading and warm-up. CPU includes worker threads but excludes the validator subprocess.

In each pass, both configurations made 98 calls each to `getEntries`, `getBranch` and `buildSessionProjection` on the main session. These counts overlap because Pi makes some calls from inside others. The test compares them prompt by prompt. Each pass added about 293 kB to the session file with Pi alone and 300 kB with Bitter Pi. When Pi compacted it saved the system prompt and tool definitions again, accounting for 7,907 extra bytes.

</details>

<a id="one-idle-subagent"></a>

### One subagent waiting for a reply

We timed short replies in a session with 100,000 messages and one compaction. In phase one the main agent ran alone. In phase two a subagent waited for the provider to reply while the main agent continued working. Stock Pi ran both phases without a subagent as a control.

Each median covers eight turns after the first. We measured idle CPU in the 500 ms before phase two. Each configuration used a fresh process and transform cache. The second pass reversed the order. Times are in milliseconds.

| Setup | Phase 1, median | Phase 2, first turn | Phase 2, median | Idle CPU | Branch reads / entry copies / projections / previews per turn |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pi alone | 56.7 / 71.4 | 52.8 / 47.5 | 51.9 / 48.3 | 6.1 / 6.3 | 1 / 1 / 1 / 0 |
| 0.11.0 | 54.4 / 54.9 | 294.0 / 292.7 | 262.5 / 255.8 | 6.4 / 4.9 | 3 / 2 / 2 / 2 |
| 1.0.0 | 52.6 / 51.6 | 64.2 / 71.2 | 61.0 / 64.6 | 5.3 / 5.4 | 1 / 1 / 1 / 0 |

A projection rebuilds the conversation from saved entries. A preview does the same work on a temporary session. In phase two, 1.0.0 matched Pi alone on all four counts. Some calls trigger others, so the counts overlap.

### Concurrent subagents and jobs

We timed the main agent checking two files, first on its own and then while 32 subagents read other files and eight Bash jobs wrote timestamped output. All eight extensions were enabled in both cases.

The [test](parallel.mjs) raised the agent limit from 10 to 32. In both passes, all 32 agents read a file and all eight jobs wrote output during each of the 40 timed prompts under load. The second pass reversed the order.

| Background work | Median, ms | p95, ms | Delay of a 1 ms timer, p95 in ms |
| --- | ---: | ---: | ---: |
| No background work | 7.63 / 7.26 | 9.25 / 9.48 | 4.55 / 4.94 |
| 32 agents and 8 jobs | 51.77 / 51.33 | 58.99 / 57.31 | 32.55 / 31.81 |

The main agent’s time excludes the wait for each round to be ready. The timer includes the gaps between prompts.

<a id="request-size-and-cache-reuse"></a>

### Request size and shared prefixes

[This test](prefix.mjs) captures the Codex requests Pi prepares for two file reads and a final answer. All configurations use Code Mode. The two Bitter Pi configurations include Browser and differ only in the [system prompt](../docs/system.md#comparing-the-prompts). `browser` and `store_keys` are callable inside Code Mode, not separate tool declarations.

| First request | Declared tools | System prompt, bytes | System prompt, tokens | Full input JSON, tokens |
| --- | ---: | ---: | ---: | ---: |
| Pi alone | 5 | 2,606 | 602 | 1,823 |
| Bitter Pi without System | 15 | 2,838 | 655 | 3,784 |
| All nine extensions | 15 | 2,724 | 600 | 3,736 |

With the same 15 declarations, System saved 55 tokens in the prompt and 48 in the first input. We used `o200k_base` to count the prompt as plain text and the request’s `input` array as JSON, including tool definitions and the user message. Paths and JSON escaping affect these estimates. They aren’t billing data.

The [Browser sentence](../docs/system.md#comparing-the-prompts) added 14 tokens to the prompt and 16 to the JSON input. We measured its cost by removing just that sentence and its paragraph break from the same request, keeping the paths and tool definitions identical.

Compared with Pi alone, all nine extensions used 2 fewer prompt tokens but 1,913 more first-input tokens. Each of the [three matched requests](results/prompt.jsonl) added 8,847 bytes before compression. The first request body grew from 3,303 to 6,092 bytes after zstd compression.

Both Bitter Pi configurations ran two rounds, each ending in native compaction. Within each round, every request preserved all preceding input items. Replaying the first checkpoint preserved only the tool definitions, developer instructions and original user message as a common prefix. The second compaction request matched all 11 preceding items, including the History reminder. The cache key and request settings stayed fixed within each session. Only the provider can confirm a cache hit.

### Browser

The [Browser test](browser.mjs) runs Pi and Code Mode against a scripted Unix socket, not a live browser. Looking up `api('browser')` doesn’t open a connection. The tabs script calls `tabs.query`, then requests the tab status and page title concurrently. The test server replies in reverse order. The last three scripts fetch the same 8,193-node accessibility tree and return different results.

| Code Mode script | Browser calls | Result bytes | Tool text bytes | Median to result, ms |
| --- | ---: | ---: | ---: | ---: |
| Look up the Browser API | 0 | 0 | 966 | 56.07 |
| Return the tab status and page title | 3 | 103 | 68 | 57.60 |
| Return the raw tree | 1 | 1,548,056 | 40,587 | 233.91 |
| Return node and button counts and the last button’s name | 1 | 1,548,056 | 83 | 146.89 |
| Save the tree with `file: true` and return its path | 1 | 1,548,056 | 117–118 | 73.83 |

**Result bytes** count the JSON values from the test server, excluding protocol metadata. **Tool text bytes** count only what Code Mode returned to the model, including its header. They exclude the script itself. Path lengths vary. For the raw tree, Code Mode returned a preview and saved the full output in a file still readable after the prompt ended. With `file: true`, Browser returned a path and deleted its temporary file at the end of the run. The test verified both files against the original tree.

[Timings](results/browser.jsonl) run from `session.prompt()` until the scripted provider receives the tool result, before file verification and the final reply. Each script ran once to warm up and ten more times in alternating order. These timings measure local delivery, not live browser speed or the time to answer the same question.

In Bitter Pi 1.1.0, [five rounds](results/browser-startup.jsonl) of [SDK startup](turns.mjs) used a fresh Node process and empty transform cache per configuration. Median startup was 849.10 ms for the suite without Browser and 863.72 ms with all nine extensions. The difference between medians was 14.62 ms. The median absolute difference within rounds was 34.10 ms. That measures the size of the gap, not added latency: the suite with Browser started faster in one round. Both suites declared 15 tools (13,322 bytes).

Browser also loaded without any other Bitter Pi extension. Median startup was 246.22 ms, including settings initialization, resource loader setup and reload (236.33 ms median combined). Pi alone took 21.68 ms (the control from the nine-extension runs). Both enabled Code Mode and declared five tools (4,880 bytes).

### Comparing versions

The first request with 1.0.0 used an estimated 846 fewer tokens (18.9%) than [0.11.0](results/0.11.0.jsonl). The system prompt grew, but the model received four fewer tool definitions. `store_keys` is available inside Code Mode and doesn’t count as a separate declaration.

| All eight extensions | 0.11.0 | 1.0.0 |
| --- | ---: | ---: |
| Tools on the first request | 19 | 15 |
| System prompt, bytes | 2,742 | 2,908 |
| System prompt, estimated tokens | 626 | 658 |
| Full first input, estimated tokens | 4,488 | 3,642 |
| Extra tool declaration bytes over Pi alone | 11,479 | 7,586 |
| SDK startup, empty transform cache | 743 ms | 830 ms |
| Short reply in a fresh session | 3.73 ms | 2.84 ms |
| Code Mode turn in a fresh session | 61.98 ms | 60.11 ms |
| Short reply after 1,024 exchanges | 6.24 ms | 5.68 ms |
| Two-file check under load, median in each pass | 55.81 / 55.43 ms | 51.77 / 51.33 ms |

We ran the releases separately on the same host and SDK. Small timing differences may not repeat. Startup includes the first load and transformation of extension code.

## Terminal responsiveness

### Typing in Pi

We ran Pi in a 128 × 38 pseudo-terminal. The test sends a six-character marker, then sends Backspace and a replacement character together. Each operation ends when the expected text appears in terminal output, before display. It clears the line after each edit and pages up and back every third edit. The test makes 16 edits before and 16 after a scripted exchange. Startup includes launching Pi, loading the session and drawing the ready marker.

| Setup | Startup, ms | Initial typing, median ms | Warm typing, median ms | Warm edits, p95 ms | Memory at first request, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pi alone | 672 / 657 | 1.6 / 1.5 | 1.3 / 1.3 | 1.3 / 1.4 | 157 / 156 |
| 0.11.0 | 1,314 / 1,331 | 1.7 / 1.6 | 1.5 / 1.6 | 1.3 / 1.3 | 238 / 238 |
| 1.0.0 | 1,425 / 1,427 | 1.6 / 1.6 | 1.6 / 1.6 | 1.4 / 1.6 | 259 / 259 |

### Opening menus and following job output

With 500 entries, opening and drawing `/agents` took a median of 0.28 ms and `/jobs` took 0.10 ms. Restoring and drawing 2,400 tool cards took 28.23 ms. Redrawing the cached cards took 0.83 ms. These timings exclude terminal I/O and the first menu import.

The [menu test](visual.mjs) also navigates and resizes menus, refreshes the panel with 200 active entries and follows changing job output. Over 100 changing frames in one simulated second, the inspector reads output four times. Unchanged frames require no reads.

### Drawing and scrolling the conversation

The [rendering test](render.mjs) draws one summary, 320 messages and 80 tool cards after compaction. Half the cards show job and subagent results. Pi alone uses its fallback renderer for these cards. The table shows median times per frame in a virtual terminal. The timings exclude scheduling, terminal I/O, the editor and widgets.

| Action | Pi alone, ms | Bitter Pi, ms |
| --- | ---: | ---: |
| Scroll three lines | 0.14 / 0.14 | 0.15 / 0.14 |
| Add one line to a reply | 1.22 / 1.32 | 1.14 / 1.21 |
| Resize from 112 to 72 columns | 18.19 / 17.88 | 11.47 / 11.63 |
| Expand the conversation | 30.24 / 31.03 | 26.36 / 26.45 |

Each pass measured 40 scrolls, 40 streaming updates, 20 resizes in each direction and 20 expand/collapse cycles after warm-up. The test checks scroll position, visible text, line widths and matching inputs. A control conversation with only Pi’s read and Bash cards must render identically in both configurations.

### A 5.86 GB session with 470 live tasks

We opened a [720,900-entry session](#long-conversations) with an extra branch, a context edit and 10,000 saved answers. We raised the agent limit to 220 and started 220 agents and 250 Bash jobs. While they ran, the test typed and edited a line about ten times a second and paged up every third edit.

Two hundred agents requested the same parent transcript. Pi gave each one a separate path to **one 5.71 GB file** using hard links. Two of those 200 searched the whole file with `rg`; the other 198 checked the first row. The other 20 agents checked which peers they could see. The main agent opened two listings at once, counted the open pipes and read a file.

Each agent asked a question and waited for its own reply. The main agent cancelled one job, closed the other pipes and collected every result. In the staggered test it sent up to ten replies and closed up to ten pipes at a time, pausing 50 ms between groups. In the burst test it sent all 220 replies and closed the remaining 249 pipes in one batch.

The slowest edit took 2.30 seconds during burst completion. The largest event-loop delay in that run was 1.61 seconds, measured separately. These measurements cover the whole terminal, including Pi’s default footer, which recomputes context and usage when the conversation advances.

| Phase | Edits | Typing, p95 / max ms | Editing, p95 / max ms | Scrolling, p95 / max ms |
| --- | ---: | ---: | ---: | ---: |
| Staggered: launch | 105 | 70.0 / 1,893.7 | 55.5 / 69.2 | 52.6 / 1,462.0 |
| Staggered: search | 510 | 36.3 / 1,994.2 | 37.3 / 40.2 | 36.7 / 40.7 |
| Staggered: completion | 45 | 1,412.9 / 1,461.9 | 1,449.1 / 1,765.3 | 754.0 / 754.0 |
| Burst: launch | 108 | 71.2 / 1,872.6 | 67.7 / 70.2 | 57.7 / 67.4 |
| Burst: search | 502 | 35.5 / 2,003.8 | 36.5 / 42.7 | 36.5 / 42.0 |
| Burst: completion | 4 | 1,427.5 / 1,427.5 | 2,303.9 / 2,303.9 | 19.3 / 19.3 |

Each row counts operations by the phase in which typing began. A delay can extend into the next phase. Burst completion had just four typing and editing samples each and one scroll. With fewer than 20 samples, p95 is the maximum.

| Pattern | Startup, s | Launch, s | First export, s | Work, s | Pi CPU, s | Peak RSS, GiB | Min. available, GiB | Max loop delay, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Staggered | 14.1 | 16.4 | 48.7 | 101.8 | 100.4 | 6.44 | 4.02 | 1,942 |
| Burst | 14.3 | 16.5 | 48.1 | 77.1 | 76.0 | 6.43 | 4.49 | 1,610 |

**Launch** runs from the first provider request until all agents have contacted the provider and all job IDs are back. After checking the listings and reading the file, the main agent lets the readers request history. **First export** measures the wait from then until the first transcript is ready. **Work** runs from the first provider request until the main agent finishes, excluding startup.

RSS is resident memory in Pi, sampled during the run. It excludes Bash subprocesses. Pi finished each run with the same number of open file descriptors it started with. All temporary listings, transcripts and logs were gone after exit.

## Long conversations

The [large session](scale.mjs) held 180,000 exchanges in a 5.86 GB file. Each exchange contained a user message, a tool call, its result and an assistant reply. Most tool results were 31,232 bytes. A compaction every 200 exchanges left just a summary and eight exchanges in context when Pi reopened the file.

| Local work | Pi alone | Bitter Pi |
| --- | ---: | ---: |
| Start a fresh SDK session | 22 ms | 830 ms |
| Short reply in a fresh session | 1.52 ms | 2.84 ms |
| Short reply after 1,024 exchanges | 4.04 ms | 5.68 ms |
| Reopen a 5.86 GB session in the SDK | 11.38 s | 11.98 s |
| Short reply in the large session | 1.74 s | 1.70 s |
| Code Mode turn in the large session | 2.66 s | 2.70 s |
| Peak memory during the large run | 6.98 GiB | 6.74 GiB |

Turn times are medians of seven samples after warm-up. SDK startup excludes launching Node and drawing the terminal. Startup and peak memory are single measurements. Pi alone ran first, so filesystem caching and memory pressure may affect the comparison. In this 1.0.0 scale test the extensions added 7,586 bytes of tool definitions but made no more session entry copies or projections per turn than Pi alone.

After the timed turns, `session()` took 572 ms to report context and usage. The first `history()` call took 14.1 seconds to write a 5.71 GB transcript with 720,948 rows, including 900 compaction markers. A second call with no intervening messages reused the file in under 1 ms. Neither time includes a search.

### History and search

The script requests the [History](../docs/context.md#history) file and searches it for one exact match with `rg`. A cold call rebuilds the file. A warm call reuses it and adds new entries. Both sessions started with 24,000 messages and one compaction.

| Source text | File access | Export only, ms | Export + search, ms | Whole turn with search, ms |
| --- | --- | ---: | ---: | ---: |
| Plain, 89 MB | Cold | 275.8 | 286.4 | 337.5 |
| Plain, 89 MB | Warm | 55.3 | 74.0 | 116.2 |
| Unicode, line breaks and quotes, 100 MB | Cold | 486.9 | 500.0 | 553.4 |
| Unicode, line breaks and quotes, 100 MB | Warm | 57.0 | 76.5 | 117.0 |

Each value is a median of three runs. The first two timings cover separate Code Mode calls. The last includes the surrounding scripted exchange. The test doesn’t time `rg` alone.

### Session snapshots

A [Session](../docs/context.md#session) result stayed under 1 KiB even for a million entries. Most of the time went to Pi’s own estimate of remaining context. The test alternates which call runs first. Each median covers 21 samples through 32,000 entries, nine at 100,000 and five at one million.

| Entries | Median session call | Pi context query alone | Output bytes |
| --- | ---: | ---: | ---: |
| 10 | 0.16 ms | 0.02 ms | 747 |
| 1,000 | 0.57 ms | 0.32 ms | 922 |
| 32,000 | 21.41 ms | 17.23 ms | 946 |
| 100,000 | 55.87 ms | 49.00 ms | 934 |
| 1,000,000 | 997.70 ms | 932.46 ms | 940 |

`firstMs` times the first call after SDK setup. `medianMs` includes the context query, usage accounting and serialization. `piContextMs` is the control. The test requires results smaller than 2 KiB. `heapDeltaMiB` measures a change in heap use, not peak allocation.

## Delegation

In the [delegation test](delegate.mjs), Pi starts one subagent, resumes it and starts four others together. The provider holds replies until all four have arrived. Times include collecting the answers. Each median covers the last 11 of 12 rounds. The two versions ran separately on the same host.

| Version | One answer | One answer after resuming | All four answers in parallel |
| --- | ---: | ---: | ---: |
| 0.11.0 | 2.65 ms | 1.71 ms | 9.47 ms |
| 1.0.0 | 3.03 ms | 2.12 ms | 10.75 ms |

Two checks run outside those timings. At the default limit of ten agents, the eleventh request must wait until the parent writes a [usage record](../docs/context.md#usage-and-cost) for a finished run. The metering check found one usage record per run whether the agent gave 1, 10 or 100 responses. The four parent records together took 2,632, 2,650 and 2,660 bytes for those runs, respectively.

### Concurrent subagents

With 256 subagents starting together, the first batch took 824 ms and the median of the next five was 618 ms. Times cover launch through completion. They exclude loading the extension and checking IDs, transcripts, replies and usage afterwards.

The test loads Agents alone and sets `maxConcurrent` to 256 in a temporary configuration. Each agent has its own Pi session, prompt and saved transcript. The provider waits for all 256 requests before replying.

### Result lookup and agent resumption

We loaded saved answers before initializing the extensions, looked up 100 individual answers with `wait`, exported the entire list four times and started and cancelled 12 Bash jobs. None of those operations called `getBranch`, `getEntries` or `buildSessionProjection` on the main session after initialization.

| Saved answers | Initialization, ms | Lookup, median / p95 / max ms | Export, MB | Export, median / max ms | Cancel, median / max ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 14.4 | 0.022 / 0.071 / 1.159 | 2.11 | 38.6 / 46.1 | 0.8 / 3.8 |
| 100,000 | 46.3 | 0.022 / 0.071 / 1.092 | 21.64 | 390.3 / 400.7 | 0.7 / 3.9 |

We resumed one agent 1,999 times. All 2,000 runs shared one ID and one row in `processes()`. We checked all 2,000 usage records against its lifetime totals. The median time to resume and collect an answer was 3.02 ms over the first 100 resumes and 19.89 ms over the last 100. The longest delay against a 5 ms timer was 116 ms.

A separate program received 5,000 messages from one sender in order while leaving an earlier message from someone else for last. The parent checked whether a running Bash job had finished, using 2,500 immediate polls and 2,500 waits with a 1 ms timeout. The median, p95 and maximum for the combined checks were 0.079 / 1.212 / 3.223 ms. [Delivery tests](../test/suite/processes.test.mjs) check that 100 small notices fit in one additional model request and that longer batches leave overflow pending.

## Background jobs

### Timer delays and Bash startup

A [timer test](jobs/latency.mjs) measures how late a 5 ms timer fires under different loads. Each sample lasts 2.5 seconds.

| Workload | Extra delay, p95 |
| --- | ---: |
| Idle | 0.16 ms |
| Capturing 64 MiB of local output | 0.15 ms |
| 32 sleeping jobs with notices enabled | 0.15 ms |

For Bash startup, the [job benchmark](jobs/bench.mjs) runs `printf` 51 times in sequence after one warm-up, with Jobs alone. The comparison uses the local Git tag `v0.11.0`. Each pair shows both passes in milliseconds. Completion includes collecting the output.

| Version | Job ID, median | Completion, median | Completion, p95 |
| --- | ---: | ---: | ---: |
| 0.11.0 | 1.68 / 1.56 | 2.58 / 2.43 | 3.78 / 3.84 |
| 1.0.0 | 2.11 / 2.00 | 3.07 / 2.95 | 4.38 / 3.46 |

### JavaScript jobs with and without MCP

We timed three milestones from launch: receiving the job ID, entering the first local tool and collecting the completed job’s output. Pi returns the ID before creating the job session. [Both programs](jobs/programs.mjs) call a local verification tool first. The second then reads a thread from a [local MCP server](jobs/thread.mjs) over standard input and output.

Both configurations load Jobs alone. The first launch includes loading the JavaScript runner. Warm timings cover 11 more launches, one at a time. We timed cancellation separately using three groups of four jobs, all sleeping before the stop requests.

| Time, ms | Local tool | Local tool and MCP |
| --- | ---: | ---: |
| First job ID | 77.5 / 67.4 | 72.9 / 68.5 |
| First completion | 243 / 229 | 254 / 243 |
| Warm job ID, median | 0.65 / 0.69 | 0.77 / 0.64 |
| Warm first local tool, median | 69.8 / 73.8 | 88.4 / 71.6 |
| Warm completion, median | 71.1 / 75.3 | 96.5 / 78.4 |
| Warm completion, p95 | 76.2 / 79.2 | 116.9 / 82.0 |
| Time to stop, median | 2.5 / 1.6 | 7.6 / 6.6 |
| Time to stop, p95 | 3.8 / 3.0 | 9.9 / 7.9 |

Four sleeping jobs used about 46–47 MiB more resident memory in Pi than the warm idle process. That excludes the MCP subprocesses. With MCP, the main session kept its own connection and each job started a separate server process. Across the 24 job servers, median sampled peak memory was about 47 MiB per process. The server received exactly 24 reads across 24 jobs in each pass.

With all results retained, there were no live workers or extra MCP connections. The logs and server processes were gone after shutdown. After garbage collection, Pi still held about 49–52 MiB more resident memory than before the first launch. The main JavaScript heap was 3 MiB above its initial size. Resident memory includes allocator and runtime caches.

### Sustained polling

Two programs each read a thread 1,025 times, sleeping 10 ms between reads. Each program kept one worker and one connection, ignored changes to metadata and returned only the new reply. With a separate cold check, the server received 2,051 reads per pass. The measured pair took 11.81 / 11.71 seconds and used 2.59 / 2.51 CPU seconds in Pi.

The time between reads includes sleep, tool calls and communication with the server. Pooling both jobs’ first 128 intervals gave medians of 11.81 ms in pass one and 11.68 ms in pass two. For the last 128 intervals per job, the medians were 11.13 / 11.42 ms. Pi’s resident memory went from 260 / 259 MiB at 256 combined reads to 289 / 294 MiB at 2,050. We didn’t force garbage collection. These results don’t establish a memory bound for a loop that runs indefinitely.

## Agents and jobs at scale

### Waiting directly or inside Code Mode

An agent calling `wait` directly holds an agent slot. Waiting in a Code Mode script also holds a worker and its thread. The memory difference grows with the number of simultaneous waits.

| Waiting agents | All waiting, ms | Threads | RSS, MiB | Delivery, median / p95 / max ms |
| --- | ---: | ---: | ---: | ---: |
| Direct × 64 | 474 | 10 | 284 | 63.7 / 64.0 / 64.3 |
| Direct × 100 | 642 | 10 | 285 | 96.2 / 96.6 / 97.0 |
| Direct × 256 | 1,333 | 10 | 312 | 229.3 / 230.0 / 230.6 |
| Direct × 512 | 2,454 | 10 | 390 | 459.3 / 460.6 / 461.8 |
| Code Mode × 64 | 1,033 | 74 | 1,188 | 69.3 / 113.6 / 118.2 |
| Code Mode × 128 | 1,768 | 138 | 2,058 | 127.7 / 217.1 / 226.2 |
| Code Mode × 256 | 3,288 | 266 | 3,850 | 231.4 / 403.4 / 424.5 |
| Code Mode × 384 | 5,192 | 394 | 5,598 | 347.0 / 598.2 / 624.8 |
| Code Mode × 512 | 6,709 | 522 | 7,410 | 460.0 / 792.2 / 827.4 |

The test set `maxConcurrent` to the group size instead of the default 10. **All waiting** runs from the start of the batch launch until every agent has entered `wait`. Only then did the test send replies. Delivery runs from starting `send` until the scripted recipient sees the result, including the cost of waking the group. Thread counts and RSS cover the Pi process while all waits were active.

### Open pipes, sleeping scripts and cancellation

Each Bash job wrote a distinct value and waited in `cat` for its input to close. Launch times include Pi starting each shell in turn. After the original 500 jobs finished, a JavaScript job launched 500 more commands. The test polled process state until all 1,001 results were available, then looked up the original results by ID. It checked the original logs and verified their removal at shutdown.

| Bash jobs | Launch, median / max ms | Open descriptors | RSS, MiB | Results before lookup by ID | Lookup, median / max ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100 | 156 / 300 | 422 | 280 | 100 | 0.056 / 1.087 |
| 500 | 611 / 1,266 | 2,022 | 279 | 1,001 | 0.050 / 1.097 |
| 1,000 | 1,223 / 2,730 | 4,022 | 280 | 1,000 | 0.045 / 1.121 |

For JavaScript, **All waiting** runs from the start of the batch launch until every program is waiting for a message. Each then read a local file eight times and went to sleep. The active interval began with the first message and ended when all jobs reached `sleep`. We then cancelled the sleepers, checked every result and verified that the worker limit returned to its original value. No provider drove the scripts.

| JavaScript jobs | All waiting, ms | Reads | Active, ms | Sleeping RSS, MiB | Cancel, median / p95 / max ms | Max loop delay, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 334 | 64 | 43 | 404 | 7.3 / 8.6 / 8.6 | 71 |
| 64 | 1,004 | 512 | 177 | 1,202 | 23.7 / 24.8 / 25.9 | 89 |
| 128 | 1,728 | 1,024 | 294 | 2,084 | 40.6 / 43.4 / 44.8 | 109 |
| 256 | 3,409 | 2,048 | 522 | 3,877 | 89.8 / 95.1 / 96.6 | 143 |
| 384 | 4,838 | 3,072 | 786 | 5,697 | 130.4 / 140.1 / 141.9 | 189 |
| 512 | 6,667 | 4,096 | 1,025 | 7,549 | 168.1 / 176.2 / 176.7 | 270 |

The table uses the separate JavaScript repeat. The [raw results](results/1.0.0.jsonl) include both passes. Before starting a group of JavaScript jobs or agents waiting in Code Mode, the test checks available memory. It skips the group if 512 MiB plus 17 MiB per worker would leave less than 1 GiB. This check doesn’t reserve memory or limit Bitter Pi.

| Test | Largest simultaneous group measured | Skipped for memory |
| --- | ---: | ---: |
| Agents in Code Mode | 512 | 640 |
| JavaScript jobs, full run | 512 | 640 |
| JavaScript jobs, repeat | 512 | 640 |

### Worker contention

A [Code Mode worker](../docs/jobs.md#code-mode-workers) runs one script at a time. When many scripts compete for a few workers, a request in another Pi session in the same process can wait seconds for a worker.

The [test](jobs/workers.mjs) releases 256 subagents together. Each calls the same 100 ms asynchronous tool, either directly or through Code Mode. As soon as one enters the tool, a second Pi session in the same process starts a foreground Code Mode turn. The foreground column shows how long that turn took.

| Call / worker limit | Peak overlap | Calls/s | Est. queue, ms | Foreground, ms | Peak RSS, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct | 256 / 256 | 528.0 / 525.4 | — | 72 / 72 | 465 / 464 |
| Code Mode / 2 | 2 / 2 | 12.1 / 12.1 | 10,547 / 10,535 | 21,047 / 21,057 | 468 / 473 |
| Code Mode / 4 | 4 / 4 | 23.7 / 23.8 | 5,341 / 5,331 | 10,535 / 10,592 | 523 / 521 |
| Code Mode / 8 | 8 / 8 | 44.5 / 45.2 | 2,842 / 2,819 | 5,443 / 5,357 | 627 / 625 |
| Code Mode / 16 | 16 / 16 | 65.5 / 75.3 | 1,960 / 1,678 | 3,497 / 3,071 | 730 / 732 |
| Code Mode / 32 | 20 / 20 | 60.3 / 79.9 | 1,787 / 1,445 | 3,780 / 2,775 | 946 / 933 |
| Code Mode / 64 | 30 / 40 | 60.7 / 76.8 | 1,660 / 1,327 | 3,682 / 2,544 | 1,349 / 1,409 |

Each pass warms up with four agents and runs three full batches. Timings start when the provider releases the replies, excluding agent creation. Overlap, throughput and foreground time are medians across the batches. No child or foreground call timed out in the measured batches.

Queue times are medians across 768 child calls per pass. Pi doesn’t expose an admission timestamp. The estimate pairs dispatch hooks with worker creation events in arrival order. It includes setup before Pi assigns a worker but excludes sandbox startup. Peak RSS includes worker threads and excludes subprocesses.

Both passes skipped the 128- and 256-worker cases **before launch**. For these repeated batches the test estimates 512 MiB plus 3 MiB per agent and 64 MiB per worker. It skips a case if that estimate exceeds 60% of available memory. These skips don’t show how much memory the batches would have used.

### Worker allocation across sessions

The first session held two workers: one for a sleeping JavaScript job and one for the parent script waiting on eight subagents. The second session held a third worker for its own sleeping job, then requested a foreground turn. With a limit of four, all eight children had to take turns using the one worker left. With eight agent slots, Bitter Pi allowed 11 workers: eight for agents, one for the parent and two for the jobs.

| Worker limit | Peak overlap | Other session’s foreground turn, ms |
| --- | ---: | ---: |
| Fixed limit of four | 1 / 1 | 1,345 / 1,309 |
| Calculated limit of 11 | 8 / 8 | 172 / 174 |

Opening a third session configured for 1,024 agents raised the limit to 1,027 without allocating that many workers. Closing the session restored 11. Bash jobs inherited the explicit override but not the calculated limit.

## Run the benchmarks

From the checkout, use Node.js 24 and install dependencies with `npm ci --ignore-scripts`. Installation may need network access. The benchmarks run offline. Run one command at a time on an otherwise idle machine.

The full suite needs Linux, Bash, Python 3, `rg`, Git and `tar`. You need the local Git tag `v0.11.0` for the `bash` case in `jobs/bench.mjs`, the `quiet` case in `processes/bench.mjs` and every `terminal.py` run. A source archive alone won’t suffice for those tests.

CI checks idle turns, request size, delegation and a Browser smoke test without setting per-turn timing thresholds.

### Editing, rendering and tool use

```sh
node benchmarks/work.mjs
node benchmarks/render.mjs
node benchmarks/parallel.mjs
node benchmarks/browser.mjs
node benchmarks/prefix.mjs
node benchmarks/turns.mjs
node benchmarks/delegate.mjs
node --expose-gc benchmarks/session-info.mjs
node --experimental-transform-types --expose-gc benchmarks/visual.mjs
node benchmarks/history.mjs
node benchmarks/history.mjs 24000 4096 3 mixed
```

`work.mjs`, `render.mjs`, `parallel.mjs` and `browser.mjs` accept `--smoke`. For the full editing test allow at least 1 GB of temporary space and 2 GiB of available RAM. The arguments `24000 4096 3 mixed` select 24,000 messages, 4,096 UTF-16 code units of filler per tool result, three runs and mixed text including Unicode.

`prefix.mjs` reports sizes in bytes. To add token estimates, run `node benchmarks/prefix.mjs --tiktoken /path/to/python` with `tiktoken` installed and `o200k_base` cached under `/tmp/data-gym-cache`. A missing or corrupt cache fails that command; it won’t download a replacement.

### Background work and large sessions

Use a disk-backed temporary directory with more than 16 GiB free and at least 10 GiB of available RAM for the large tests. A memory-backed `/tmp` can fill RAM with transcripts and logs.

```sh
export TMPDIR=/path/to/disk-backed-directory
node benchmarks/jobs/latency.mjs
node benchmarks/jobs/bench.mjs
node benchmarks/delegate.mjs --scale
node benchmarks/turns.mjs --scale
node benchmarks/processes/bench.mjs
python3 benchmarks/processes/terminal.py
```

Both `bench.mjs` programs and the terminal test accept `--smoke`. The jobs program accepts `bash`, `js`, `poll`, `workers` and `mixed`. It starts a fresh process, temporary home and empty transform cache for each configuration. The terminal test accepts `ordinary`, `staggered` or `burst`. It packs the checkout and runs the bundled Pi CLI in a temporary home.

The process tests accept `quiet`, `retained`, `resume`, `bash`, `agents`, `javascript` and `mail`. The full run includes JavaScript jobs. To reproduce the separate repeat in the [cancellation table](#open-pipes-sleeping-scripts-and-cancellation), run `node benchmarks/processes/bench.mjs javascript`.

## Reading the raw measurements

The [1.0.0 file](results/1.0.0.jsonl) has one JSON object per line. Filter by `benchmark`, then by `name` for jobs and processes or `profile` for tests such as editing and rendering. To list skipped configurations:

```sh
jq -c 'select(.skipped) | {benchmark, name, n, limit, skipped}' benchmarks/results/1.0.0.jsonl
```

The [Browser](results/browser.jsonl) and [SDK startup](results/browser-startup.jsonl) files use `profile`. The [request comparison](results/prompt.jsonl) groups results by `round` and `step`, with measurements under `stock`, `withoutSystem` and `all` where applicable.

### Idle turns

`npm run --silent bench` runs `turns.mjs`. It compares Pi alone with the extensions in the package manifest. Each configuration and session size gets a fresh process with an empty home, project and transform cache. The test binds terminal hooks without drawing the UI. Both configurations use Code Mode. The shorter saved session contains 1,024 four-message exchanges and one compaction, with 33 messages visible.

- `startup` includes loader setup and reload, opening the saved conversation, creating the SDK session and binding extensions. It excludes process startup, SDK imports, model setup and test data generation.
- `text` measures a single reply. `code` runs `return 6 * 7` and receives a final reply. The order alternates. `firstMs` records the first sample. The rest are medians of the next seven. `ms` measures the time until `session.prompt()` resolves, including `toolMs` but excluding the next event-loop tick.
- `declared` lists tools sent on the first request. `indirect` lists the other callable tools. `bytes` measures the UTF-8 JSON for the declarations. Compare `extraDeclarationBytes` with the paired run because paths can vary. Above 11 KiB, the test warns about possible duplication.

Each turn checks provider requests, replies and tool results. To catch regressions, the default suite compares startup and each prompt with Pi alone. It allows no extra main-session projections or entry copies, no previews and at most eight `getEntry` calls per measurement. It allows one extra branch read at startup and another on the first text prompt.

To compare Pi alone with Browser, run `node benchmarks/turns.mjs extensions/browser.ts`. For other combinations, pass trusted entry files in load order. Custom runs report the same counters without enforcing those limits.

### Delegation timings

To compare implementations, pass a trusted Agents entry file as the only argument to `delegate.mjs`. `loadMs` times the SDK resource reload. `loadPlusFirstMs` is the sum of `loadMs` and the first batch’s time through answer collection. `sync` ends when dispatch returns promises. `firstFaux` and `toFaux` measure when the first and last requests reach the scripted provider. `tail` covers the time from the last arrival through receipt of replies and completion.

### Inspecting a saved session

To find slow scripts in a real conversation, run `node benchmarks/session.mjs /path/to/session.jsonl`. It streams the session file, including other branches. Add `--since 2026-01-01T00:00:00Z` to narrow the time range. To compare a full Session snapshot with Pi’s context query, run `node --expose-gc benchmarks/session-info.mjs --file /path/to/session.jsonl`. This second command loads the session into memory.

The timing report lists durations, error counts, returned text sizes and the five slowest timed scripts with their longest nested call. Times can overlap and exclude time before dispatch. Character counts measure returned text, not file size. The report omits arguments, outputs and error strings. Keep the results private because they still contain timestamps and entry IDs.
