# Performance benchmarks

The main benchmark opens a saved conversation in Pi’s terminal and keeps typing while subagents and jobs run. It uses the packed extensions, the Pi CLI, real files and real processes. A scripted model and a simulated browser keep network and inference time out of the results. For task accuracy, see [Model evaluations](../evals/README.md).

## Terminal responsiveness

**Stress workload: 1,000 tasks in a 4.12 GB session.** The named [fixture](processes/fixture.mjs) contains 475,465 entries, including 1,800 compactions and 8,000 saved subagent results. It mixes large and small tool results, provider metadata, store writes, errors, a branch and a context edit. Pi has to load the entire file even though only a small part is in the model’s current context.

1. Start Pi in a pseudoterminal. Type, correct text, scroll up through a report and resize the terminal.
2. Start 760 subagents with extensions enabled, 239 Bash jobs with open input pipes and one JavaScript job. Check the process list, pipes, compaction count and saved Code Mode values while all 1,000 tasks are active.
3. While they wait, compare a saved report with a page. Archive reads the saved conversations and Browser writes the full page text to a file. Edit a project file and check it with Bash.
4. Give 740 subagents separate paths to the same read-only transcript. Two scan the entire file. The rest read its first row. Another 20 inspect their peers. Check branch visibility, row counts and permissions.
5. Collect and answer all 760 questions, cancel one job, finish the others and verify every result. Repeat the terminal checks and look for leftover files, workers and open descriptors.

The scripted provider releases all 760 initial replies at once after the foreground edit. The worst stall in this test reflects a synchronized burst, not the delay to expect from replies arriving separately. The Bash jobs wait for input rather than saturating every CPU. The compactions are saved records, not 1,800 new summarization requests.

### Stress results

[Recorded runs](results/terminal.jsonl) compare 1.1.2 (`ebd0322`) with the 1.2.0 release candidate (`d9969fb`) on Linux with Node.js 24.22.3, Pi 1.10.0, an Intel Core i7-13700K and 32 GiB of RAM. Both versions use the same named 4.12 GB fixture and benchmark code.

**Opening the session.** Stock Pi and both idle configurations run Code Mode and read the same file. Idle means all nine extensions are loaded but no agents or jobs run. Each configuration starts with an empty TypeScript transform cache. Repeat times are the median of two more launches, each in a fresh process.

| Configuration | First launch | Repeat launch | Peak RSS |
| --- | ---: | ---: | ---: |
| Stock Pi | 7.35 s | 7.28 s | 4,579 MiB |
| Idle Bitter Pi 1.1.2 | 7.78 s | 7.37 s | 4,662 MiB |
| Idle release candidate | 7.69 s | 7.32 s | 4,619 MiB |

**Running 1,000 tasks.** Before the agents replied, the longest wait for a screen update fell from 2,147 to 487 ms. That interval includes starting agents and jobs, reading Archive and Browser results, and editing a file. During the synchronized replies the longest wait stayed at 1,153 ms. The whole workload took about 3% longer. These are medians of three runs, except for peak memory, which is the highest reading.

| Measurement | 1.1.2 | Release candidate |
| --- | ---: | ---: |
| Work and recovery | 13.37 s | 13.71 s |
| CPU time | 24.73 s | 25.19 s |
| Pi peak RSS | 5,165 MiB | 5,159 MiB |
| Longest wait for a screen update during work | 2,147 ms | 1,153 ms |
| Longest event-loop stall | 2,310 ms | 887 ms |

### What CI checks

[CI](../.github/workflows/ci.yml) runs the full workload on Linux against a fixed [1.1.2 checkout](https://github.com/zenworr/bitter-pi/tree/v1.1.2). That reference doesn’t move with each pull request. Both versions use the same Pi installation. Three pairs alternate order. Each run has a new CLI process, home, project and session. The last two launches reuse the package path and TypeScript transform cache, not the Pi process. The fixture has just been written, so this isn’t a cold disk test.

- **Startup** runs from process launch to the first ready widget. **Work** runs from pressing Enter through the first completed edit after Pi finishes the turn. **CPU** includes startup, shutdown and child processes that Pi waited for. Fixture generation and packaging are outside the clock.
- **Paint delay** measures time from sending input to matching terminal output, not pixels on a physical screen. Each typed probe has a unique ID. Resizes must show the new width. The driver schedules probes every 100 ms and counts missed opportunities through recovery. **Deadline delay** includes every missed slot, so a one-second freeze doesn’t count as one slow keystroke. A separate 5 ms timer measures event-loop stalls during the turn.
- **Peak RSS** is Pi’s own high-water mark, including worker threads. A second reading sums Pi and its direct children while the pipes are open. That snapshot can count shared pages more than once. It isn’t peak physical memory.

The [limits](processes/terminal.py) apply to the median of three runs unless noted otherwise. They compare the first launch separately from repeat launches and take the largest peak RSS. The test allows 25% more time for startup or work, 18% more CPU and 12% more memory. It also checks idle edits, resizing, busy paints, event-loop stalls, missed deadlines and the two foreground exports. Small timings have noise floors. Hard ceilings still apply on slow hosts. The relative limits for the longest busy paint delay and event-loop stall are 1.45 and 1.4 times the reference, respectively. The test prints the measured value, reference and limit for each check.

### Run the benchmarks

Use Node.js 24 and `npm ci --ignore-scripts`. The terminal test also needs Linux, Python 3, Bash, ripgrep and a filesystem that supports hard links. Run one workload at a time. For `stress`, use a machine with at least 16 GiB of RAM and a disk-backed temporary directory with at least 10 GiB free.

```sh
npm run bench:terminal -- smoke  # 14 tasks
npm run bench:terminal -- ci     # 256 tasks

# Compare against the release used by CI. Use an unused worktree path.
git worktree add --detach ../bitter-pi-reference v1.1.2
npm run --silent bench:terminal -- smoke --stock --reference ../bitter-pi-reference
ulimit -Sn 16384
npm run --silent bench:terminal -- stress --reference ../bitter-pi-reference --check
git worktree remove ../bitter-pi-reference
```

By default each configuration runs once. `--stock` adds stock Pi and an idle control for each package, then repeats all configurations in reverse order. `--check` runs each configuration three times and applies budgets only to the active workload. It requires a reference and either `ci` or `stress`. The driver writes one JSON object per run to standard output and budget comparisons to standard error. Run only trusted checkouts: the extensions and tools execute locally.

### Pi compatibility

The [API check](../test/suite/pi-api.test.mjs) compares imports and SDK member access with Pi’s published declarations. It rejects deep imports, private members and internal methods. The [parent model runtime](../docs/agents.md#integration) is the one known exception. Tests cover virtual routing, the session file format and every append operation used when resuming an agent. Static checks can’t detect every runtime change, so CI also runs the test suite against the latest Pi packages. A daily failure opens a tracking issue if one isn’t already open.

## Focused checks

These runs catch work that can be hard to distinguish from timing noise in the terminal:

| Command | What it checks |
| --- | --- |
| `npm run bench` | Compare Pi alone and all nine extensions on fresh and compacted sessions. Fail on extra projections, entry copies, excessive branch reads or more than 11 KiB of extra tool declarations. |
| `node benchmarks/work.mjs --smoke` | Edit a configuration, run a validator, compact and continue. Compare full-session scans with Pi alone. |
| `node benchmarks/delegate.mjs` | Start, resume and run subagents concurrently. Verify saved messages, usage and results. |
| `node benchmarks/prefix.mjs` | Check request sizes and shared prefixes across tool calls and native compactions. |
| `node benchmarks/browser.mjs` | Measure result delivery through Code Mode. Verify file contents and cleanup. |

To measure one extension, pass its entry file to `node benchmarks/turns.mjs`, for example `node benchmarks/turns.mjs extensions/browser.ts`. This reports counters without applying the full-suite limits. For token estimates, run `node benchmarks/prefix.mjs --tiktoken /path/to/python` with `tiktoken` installed and `o200k_base` cached under `/tmp/data-gym-cache`. It won’t download a missing cache.

For the earlier benchmarks and their scripts, see the [1.1.2 report](https://github.com/zenworr/bitter-pi/tree/v1.1.2/benchmarks).

## Request size and shared prefixes

[This test](prefix.mjs) captures the Codex requests Pi prepares for two file reads and a final answer. These measurements are from Bitter Pi 1.1.2. All configurations use Code Mode. The two Bitter Pi configurations include Browser and differ only in the [system prompt](../docs/system.md#comparing-the-prompts). `browser` and `store_keys` are callable inside Code Mode, not separate tool declarations.

| First request | Declared tools | System prompt, bytes | System prompt, tokens | Full input JSON, tokens |
| --- | ---: | ---: | ---: | ---: |
| Pi alone | 5 | 2,606 | 602 | 1,823 |
| Bitter Pi without System | 15 | 2,838 | 655 | 3,784 |
| All nine extensions | 15 | 2,724 | 600 | 3,736 |

With the same 15 declarations, System saved 55 tokens in the prompt and 48 in the first input. We used `o200k_base` to count the prompt as plain text and the request’s `input` array as JSON, including tool definitions and the user message. Paths and JSON escaping affect these estimates. They aren’t billing data.

The [Browser sentence](../docs/system.md#comparing-the-prompts) added 14 tokens to the prompt and 16 to the JSON input. We measured its cost by removing just that sentence and its paragraph break from the same request, keeping the paths and tool definitions identical.

Compared with Pi alone, all nine extensions used 2 fewer prompt tokens but 1,913 more first-input tokens. Each of the [three matched requests](results/prompt.jsonl) added 8,847 bytes before compression. The first request body grew from 3,303 to 6,092 bytes after zstd compression.

Both Bitter Pi configurations ran two rounds, each ending in native compaction. Within each round, every request preserved all preceding input items. Replaying the first checkpoint preserved only the tool definitions, developer instructions and original user message as a common prefix. The second compaction request matched all 11 preceding items, including the History reminder. The cache key and request settings stayed fixed within each session. Only the provider can confirm a cache hit.

## Browser

The [Browser test](browser.mjs) runs Pi and Code Mode against a scripted Unix socket, not a live browser. Looking up `api('browser')` doesn’t open a connection. The tabs script calls `tabs.query`, then requests the tab status and page title concurrently. The test server replies in reverse order. The last three scripts fetch the same 8,193-node accessibility tree and return different results.

| Code Mode script | Browser calls | Result bytes | Tool text bytes | Median to result, ms |
| --- | ---: | ---: | ---: | ---: |
| Look up the Browser API | 0 | 0 | 966 | 56.07 |
| Return the tab status and page title | 3 | 103 | 68 | 57.60 |
| Return the raw tree | 1 | 1,548,056 | 40,587 | 233.91 |
| Return node and button counts and the last button’s name | 1 | 1,548,056 | 83 | 146.89 |
| Save the tree with `file: true` and return its path | 1 | 1,548,056 | 117–118 | 73.83 |

**Result bytes** count the JSON values from the test server, excluding protocol metadata. **Tool text bytes** count only what Code Mode returned to the model, including its header. They exclude the script itself. Path lengths vary. For the raw tree, Code Mode returned a preview and saved the full output in a file still readable after the prompt ended. With `file: true`, Browser returned a path and deleted its temporary file at the end of the run. The test verified both files against the original tree.

[Timings in the 1.1.2 report](results/browser.jsonl) run from `session.prompt()` until the scripted provider receives the tool result, before file verification and the final reply. Each script ran once to warm up and ten more times in alternating order. These timings measure local delivery, not live browser speed or the time to answer the same question.

## Inspecting a saved session

`node benchmarks/session.mjs /path/to/session.jsonl` streams a saved conversation, including other branches. Add `--since 2026-01-01T00:00:00Z` to narrow the time range. It reports durations, errors, text sizes and the five slowest timed scripts with their longest nested call. Times can overlap and exclude time before dispatch. The report omits arguments, outputs and error strings but includes timestamps and entry IDs. Keep it private.
