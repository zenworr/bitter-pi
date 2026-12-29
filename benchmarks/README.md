# Bitter Pi benchmarks

**What changes when you load all ten extensions?** In a small session, Pi took 788 ms to open for the first time instead of 357 ms. Reopening cost an extra 37 ms. In the 4.12 GB session, the size of the saved conversation mattered far more than the extensions. Typing normally took under a millisecond to appear in both setups.

**Under heavy load, you can still feel pauses.** With 1,000 subagents and 240 jobs running, the longest wait for a screen update in the [terminal stress test](#1000-subagents-and-240-jobs) was 588 ms. It happened while Pi was answering the subagents and collecting their results.

We measured **Bitter Pi 3.0.0** and reran [2.0.0](results/previous.jsonl) on 28 December 2026 (UTC). We used Pi 1.11.0 from the lockfile, Node.js 24.22.3 and CachyOS on a Core i7-13700K (24 threads, 32 GiB of RAM). Model replies are scripted. The numbers include Pi’s work, not time spent waiting for a provider. [Run the benchmarks](#run-the-benchmarks) · [Original 2.0.0 results](https://github.com/zenworr/bitter-pi/blob/v2.0.0/benchmarks/README.md)

## Stock Pi vs. Bitter Pi

The [terminal test](processes/terminal.py) opens the same [saved conversation](../extcheck/lib/fixture.mjs) in stock Pi and with Bitter Pi installed from a packed copy. Code Mode is on in both. The test types six characters, corrects the last one, pages up through a report and resizes the window. It then asks for a short reply and a file change. Pi reads the file, edits it and verifies the result with Bash.

Each cell shows **stock Pi → Pi with Bitter Pi** using Node’s default heap.

| Action | Normal · 357 KB | Big · 583 MB | Huge · 4.12 GB |
| --- | ---: | ---: | ---: |
| First launch | 357 → 788 ms | 1.36 → 1.77 s | 8.63 → 9.63 s |
| Reopen | 285 → 322 ms | 1.28 → 1.34 s | 8.58 → 8.74 s |
| Type six characters | 0.72 → 0.66 ms | 0.68 → 0.73 ms | 0.75 → 0.78 ms |
| Correct the last character | 0.58 → 0.54 ms | 0.55 → 0.61 ms | 0.66 → 0.65 ms |
| Page up | 0.67 → 0.60 ms | 0.61 → 0.68 ms | 0.71 → 0.70 ms |
| Resize | 20.7 → 20.3 ms | 16.4 → 16.6 ms | 17.0 → 17.2 ms |
| Short reply | 16.5 → 16.4 ms | 40.4 → 44.3 ms | 491 → 528 ms |
| Read, edit and verify | 17 → 32 ms | 151 → 163 ms | 2.64 → 2.72 s |
| Peak Pi memory | 164 → 324 MiB | 897 → 975 MiB | 4,301 → 4,308 MiB |

**For multi-gigabyte sessions**, starting Pi with `NODE_OPTIONS=--max-old-space-size=8192 pi` made the biggest difference on this machine. The 4.12 GB file change took **1.40 s** in stock Pi and **1.47 s** with Bitter Pi. Peak memory rose to 4,625 and 4,652 MiB respectively. [Results with 8 GiB of old space](results/compare-8g.jsonl)

<details>
<summary>How we timed the terminal</summary>

The normal session has 52 entries and no compactions. The big session has 67,297 entries and 256 compactions. The huge session has 475,465 entries and 1,800 compactions. Both larger sessions keep the same number of recent tool calls in context.

We ran [six pairs per size](results/compare.jsonl), alternating which setup went first. Every launch starts a new process. **First launch** starts with an empty TypeScript cache. **Reopen** is the median of the next five launches. We timed both to the first ready screen. Memory is the highest peak RSS across the six processes per setup.

We timed each keyboard action until its result appeared in the terminal. Before the first prompt we measured 30 typing samples, 30 corrections, 10 page-ups and four resizes per launch. The table shows the median of the six run medians. Reply and file-change times run from Enter to the final answer on screen, also across six launches. Differences of a few milliseconds in a long operation can be measurement noise.

</details>

### What changed since 2.0.0?

In a [direct comparison](results/against.jsonl), `pi-extcheck` found no slowdown beyond its limits for startup, typing, replies, tool calls, CPU time or peak memory at any of the three sizes. It ran three rounds each for normal and big sessions and six for huge, testing 2.0.0 twice per round to measure noise. These are the checker’s own sessions, not the terminal fixtures above.

With Code Mode on, the [extra input](#request-size) grew by 105 tokens. In the [delegation test](#delegation-and-accounting), starting 256 agents together took 8 ms longer.

### Editing project files

In the [SDK test](work.mjs), Pi reads a configuration and a validator, changes a concurrency limit, checks 192 queues with Bash and confirms the value in Code Mode. Each pass includes a compaction halfway through. The table shows the [median of 22 edits](results/work.jsonl) per setup with the session already open.

| Saved exchanges | Stock Pi | With Bitter Pi |
| ---: | ---: | ---: |
| 1,000 | 37 ms | 41 ms |
| 10,000 | 82 ms | 88 ms |
| 100,000 | 858 ms | 857 ms |

The [short-turn test](turns.mjs) also checks for unnecessary copies and scans of the conversation. In a fresh SDK session, a warm text turn took 0.72 ms in stock Pi and 1.70 ms with Bitter Pi. A Code Mode calculation took 25.6 and 28.4 ms respectively. [Turn measurements](results/turns.jsonl)

### Request size

The system prompt alone is slightly shorter with Bitter Pi. The **whole request is larger** because the model also receives tool descriptions and parameter schemas.

| Code Mode | Tools declared | System prompt alone | Total first input | Extra input |
| --- | ---: | ---: | ---: | ---: |
| [On](results/prompt.jsonl) | 5 → 15 | 612 → 596 tokens | 1,875 → 4,180 tokens | +2,305 tokens |
| [Off](results/prompt-off.jsonl) | 4 → 16 | 573 → 549 tokens | 1,321 → 3,982 tokens | +2,661 tokens |

Compared with [2.0.0](results/previous.jsonl), the extra input grew by 105 tokens with Code Mode on and 90 with it off. The tool definitions now cover live activity, the default of no depth limit and what happens to children and mail after an error.

The [request test](prefix.mjs) uses Pi’s Codex serializer and the same user message, “Check both samples, pass 1.” The total counts the JSON `input` array, including tool definitions, instructions and that message. No project instructions, custom profiles or skills are loaded. The test disables automatic compaction and uses a 40-token retention target so it can also check what survives a manual compaction. The estimates use `o200k_base`, not provider billing or cache data. Paths and compaction settings can change the count slightly.

With Code Mode on, Browser and Computer are available through JavaScript instead of separate tool declarations. With it off, they appear as direct tools. The [turn reading](../docs/context.md#what-the-model-sees-after-each-turn) appears only after the first response.

## Stress tests

### 1,000 subagents and 240 jobs

We ran the [full workload](processes/terminal.mjs) three times in the 4.12 GB session with the 8 GiB setting. [All three runs](results/stress.jsonl) finished with the expected results. From pressing Enter to the first edit after completion, the median was **16.03 s**. Pi peaked at **5.44 GiB**. In [three runs with 2.0.0](results/previous.jsonl), the median was 15.75 s, peak memory was 5.40 GiB and the longest wait for a screen update was 559 ms.

| What Pi was doing | Typing delay (range of run medians) | Longest wait for a screen update |
| --- | ---: | ---: |
| Before launch | 0.79–0.87 ms | 21 ms |
| Starting tasks, exporting transcripts and editing a file | 1.10–1.40 ms | 519 ms |
| Handling simultaneous replies and transcript reads | 1.02–1.09 ms | 249 ms |
| Answering agents and collecting results | 46–203 ms | 588 ms |
| After completion | 0.70–0.74 ms | 18 ms |

The longest waits include corrections, scrolling and resizing. A different measure asks whether you could have kept editing every 100 ms. A one-second pause means ten missed edits, not one. Counting those missed opportunities, the 95th percentile delay ranged from **730 to 757 ms**.

<details>
<summary>What the workload checks</summary>

- **Agents:** 980 subagents shared a read-only 1.51 GB transcript, with two scanning the entire file. The other 20 inspected their peers. Each of the 1,000 asked the main agent a question and checked the reply.
- **Jobs:** 239 Bash jobs opened input pipes. Pi cancelled one. A JavaScript job verified all 243,712 progress lines in the remaining 238 logs.
- **Messages, Store and Session:** Pi received 239 messages through the session socket, checked 1,000 saved values and their sizes, and counted the 1,800 compactions on the branch.
- **History, Archive and Browser:** Pi found the same marker in the current branch, the archive and a scripted web page. History exported 478,965 rows in 1.40 s and Archive finished in 2.81 s (medians). Pi checked that the transcript excluded a discarded branch, then edited and verified a local file.

</details>

### Delegation and accounting

The [delegation test](delegate.mjs) loads Agents alone. Times include the scripted reply and collection, not real inference. We used each version’s test: the workload is the same, but 2.0.0 expects a depth limit of two and 3.0.0 expects no limit.

| Median after warm-up | [2.0.0](results/previous.jsonl) | 3.0.0 |
| --- | ---: | ---: |
| [Start one agent](results/delegate.jsonl) · 11 runs | 1.40 ms | 1.41 ms |
| [Resume one agent](results/delegate.jsonl) · 11 runs | 1.11 ms | 1.20 ms |
| [Start 256 agents](results/delegate-scale.jsonl) · 5 batches | 266 ms | 274 ms |

The [accounting check](results/delegate.jsonl) compares every reported token total with the corresponding transcript. A 100-turn worker wrote one usage record to the parent session, just like a one-turn worker.

### Checkpoints

The [scripted model](prefix.mjs) requested **128 compactions** in one session. Each time, Pi read 12 files, saved a native Codex checkpoint, resumed and verified a thirteenth file. The test checked all **2,048 requests** for the expected tools, instructions, messages, turn readings and checkpoint data.

A [full cycle](results/checkpoints.jsonl) took **54 ms** at the median and **65 ms** at the 95th percentile. The longest event-loop stall was **16 ms**.

### Browser

The [Browser test](browser.mjs) streamed **1,048,576 debugger events** through the extension’s Unix socket while Code Mode fetched a **48 MiB response** and queried a tab. A scripted server supplied the browser traffic. The test checked both files byte for byte and verified that Pi removed them at the end of the run.

Across [ten runs](results/browser.jsonl) after warm-up, the median time from prompt to tool result was **197 ms**. The longest event-loop stall was **12 ms**. This measures the extension, not how long a page takes to load.

## Run the benchmarks

Run from the repository root on Linux with Node.js 24, Python 3, Bash, ripgrep and at least 16 GiB of RAM. Use a disk-backed temporary directory with 10 GiB free and support for hard links. Run one benchmark at a time.

```sh
npm ci --ignore-scripts
ulimit -Sn 16384
export TMPDIR=/var/tmp

python3 -B benchmarks/processes/test_terminal.py
npm run --silent bench:terminal -- smoke
npm run --silent bench:terminal -- compare > compare.jsonl
npm run --silent bench:terminal -- compare --heap-mib 8192 --check > compare-8g.jsonl
npm run --silent bench:terminal -- stress --check > stress.jsonl
npm run --silent bench > turns.jsonl
node benchmarks/work.mjs > work.jsonl
node benchmarks/delegate.mjs > delegate.jsonl
node benchmarks/delegate.mjs --scale > delegate-scale.jsonl
node benchmarks/prefix.mjs --stress > checkpoints.jsonl
node benchmarks/browser.mjs > browser.jsonl
```

The terminal smoke test uses six agents and eight jobs. `work.mjs` and `browser.mjs` also accept `--smoke`. The delegation results above use a relative entry path instead of the temporary checkout path.

For request sizes, run the following with a Python environment containing `tiktoken` and `o200k_base` cached in `/tmp/data-gym-cache`. Omit `--tiktoken` and its argument to check the requests without estimating tokens.

```sh
node benchmarks/prefix.mjs --tiktoken /path/to/python > prompt.jsonl
node benchmarks/prefix.mjs --no-codemode --tiktoken /path/to/python > prompt-off.jsonl
```

To inspect recorded tool timings in an existing session, use `node benchmarks/session.mjs SESSION.jsonl`. It reads the whole file, including other branches. Its output describes that session, not a controlled comparison.

### With pi-extcheck

Follow the [separate setup instructions](../extcheck/README.md) to install Pi outside the checkout. The checker also looks for repeated scans of session history, errors and continuous screen redraws. For `stress` and `soak`, allow at least 9 GiB each of free memory and disk space.

```sh
pi-extcheck . --pi "$PI_CLI" --prove
node extcheck/controls.mjs
for scenario in $(node extcheck/slow.mjs | node -p 'JSON.parse(require("fs").readFileSync(0)).join(" ")'); do
  pi-extcheck . --pi "$PI_CLI" --scenario "$scenario" || exit 1
done
```

To compare releases, unpack `git archive v2.0.0` alongside the checkout and set `previous` to that directory. Use the same external Pi installation for both versions.

```sh
pi-extcheck . --pi "$PI_CLI" --scenario agents --pairs 9 --prove
pi-extcheck . --pi "$PI_CLI" --scenario agents --pairs 18 --against "$previous"
for size in normal big huge; do
  pi-extcheck . --pi "$PI_CLI" --bench "$size" --against "$previous" || exit 1
done
```

#### Typing during a run

**Starting 35 agents.** In [separate runs of each version](results/launch.jsonl), the typical delay for editing or scrolling was 13.4 ms in 2.0.0 and 15.3 ms in 3.0.0. The longest blocks were 89 and 99 ms. The whole workload, including 37 jobs, took 668 and 681 ms. The checker ran nine rounds for 2.0.0. For 3.0.0, it extended the test to 18 rounds because the first nine were inconclusive.

The [direct comparison](results/against.jsonl) paired 2.0.0 with 3.0.0 in each of 18 rounds. Typical delay rose from 14.0 to 14.8 ms, the longest block from 89 to 95 ms and total time from 672 to 679 ms. All three stayed within the checker’s limits.

The work takes less than a second here, so one or two scrolls can determine the typical delay. This measures the launch burst, not steady typing speed. In two earlier builds the typing comparison was inconclusive even after 18 and 36 rounds. The linked report includes both results.

**Sustained work.** Eight of the [ten slow scenarios](../extcheck/README.md#slow-scenarios) measure responsiveness in the main chat. Here’s the largest workload in each, on the same CachyOS machine. Each ran for one timed round. [All ten reports](results/slow.jsonl)

We repeated the Browser test on 29 December (UTC) to include typing while debugger events streamed in. The table and report use that run.

| Workload | Typical delay | Longest block | Typical delay after work |
| --- | ---: | ---: | ---: |
| 1,000 agents and 240 jobs | 6.32 ms | 1,795 ms | 0.93 ms |
| 100 generations of agents, then more work | 11.73 ms | 650 ms | 0.75 ms |
| Repeated compaction after 1,800 earlier compactions | 69.53 ms | 1,049 ms | 0.58 ms |
| Browser with 100 agents | 0.70 ms | 341 ms | 0.64 ms |
| Computer with 100 agents | 15.73 ms | 181 ms | 0.62 ms |
| Bursts of 200 jobs and 20 agents | 1.89 ms | 52 ms | 0.60 ms |
| Repeated writes and listings with 640 keys | 0.77 ms | 172 ms | 0.73 ms |
| Changing which of 400 tools are active | 0.91 ms | 44 ms | 0.57 ms |

**Why 1,795 ms here and 588 ms in the [terminal test](#1000-subagents-and-240-jobs)?** These are separate runs with different measurements. `pi-extcheck` schedules an edit every 100 ms. Its typical delay is the slower of the median edit and median scroll times when both are measured. Its longest block also counts resizes, missed edit deadlines and event-loop stalls. The terminal test reports the longest wait for an actual screen update, with missed deadlines reported separately.

**Compared with [fresh runs of 2.0.0](results/previous.jsonl),** typical delay rose from 1.16 to 6.32 ms with 1,000 agents, from 8.68 to 11.73 ms over 100 generations and from 1.81 to 1.89 ms during job bursts. The 1,000-agent workload took 15.89 → 16.06 s, but its longest block rose from 954 to 1,795 ms. One round per version can’t establish how much of that difference will repeat: the [original 2.0.0 run](https://github.com/zenworr/bitter-pi/blob/v2.0.0/benchmarks/README.md#typing-during-a-run) also had a 1,762 ms block.

The other two scenarios measure exports. Refreshing [Archive](../docs/archive.md) after changes to a collection of 12,000 sessions took 98 ms, compared with 479 ms for the first export. Extending a [History](../docs/context.md#history) export after another prompt took 91 ms, compared with 333 ms to rebuild it after a branch switch.

### What CI checks

For each of the normal and big sessions, CI starts three pairs with empty TypeScript caches, alternating which setup goes first. It reports each difference and flags overhead above the one-second target. The check fails if the median paired overhead exceeds 1.1 seconds. The extra 100 ms allows for variation on hosted runners. Any single cold start above 35 seconds still fails.

[CI](../.github/workflows/ci.yml) runs both terminal tests with the 8 GiB setting. It checks startup, foreground turns, CPU time, memory and screen updates against stock Pi on the same runner. The stress test has separate [limits](processes/terminal.py) for completion time, responsiveness and memory. It verifies results and checks for leftover files, workers and open descriptors. CI also runs the checkpoint and Browser tests.

Pull requests test Intel macOS. Pushes to `main` and manual runs also require Apple silicon. Daily and manual runs add all ten slow scenarios on separate runners. Before release, run the full workflow manually on the candidate commit and require a successful `integration` result, including both Macs and the slow scenarios.
