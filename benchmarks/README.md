# Bitter Pi benchmarks

**What changes when you load all ten extensions?** In a small session, Pi took 787 ms to open for the first time instead of 356 ms. Reopening cost an extra 38 ms. In the 4.12 GB session, the size of the saved conversation mattered far more than the extensions. Typing normally took under a millisecond to appear in both setups.

**Under heavy load, you can still feel pauses.** With 1,000 subagents and 240 jobs running, the longest wait for a screen update in the [terminal stress test](#1000-subagents-and-240-jobs) was 593 ms. It happened while Pi was starting the tasks, exporting transcripts and editing a file.

We measured **Bitter Pi 3.1.0** and reran [3.0.0](results/previous.jsonl) on 29 December 2026 (UTC). We used Pi 1.11.0 from the lockfile, Node.js 24.22.3 and CachyOS on a Core i7-13700K (24 threads, 32 GiB of RAM). The [measured revision](https://github.com/zenworr/bitter-pi/tree/947eced6444c9fa407220ffaac5a716440904f70) predates a wording correction to the tool help inside JavaScript jobs. The model’s initial request is unchanged. Model replies are scripted. The numbers include Pi’s work, not time spent waiting for a provider. [Run the benchmarks](#run-the-benchmarks) · [Original 3.0.0 results](https://github.com/zenworr/bitter-pi/blob/v3.0.0/benchmarks/README.md)

## Stock Pi vs. Bitter Pi

The [terminal test](processes/terminal.py) opens the same [saved conversation](../extcheck/lib/fixture.mjs) in stock Pi and with Bitter Pi installed from a packed copy. Code Mode is on in both. The test types six characters, corrects the last one, pages up through a report and resizes the window. It then asks for a short reply and a file change. Pi reads the file, edits it and verifies the result with Bash.

Each cell shows **stock Pi → Pi with Bitter Pi** using Node’s default heap.

| Action | Normal · 357 KB | Big · 583 MB | Huge · 4.12 GB |
| --- | ---: | ---: | ---: |
| First launch | 356 → 787 ms | 1.34 → 1.75 s | 8.58 → 9.64 s |
| Reopen | 286 → 324 ms | 1.26 → 1.32 s | 8.56 → 8.72 s |
| Type six characters | 0.70 → 0.69 ms | 0.66 → 0.69 ms | 0.83 → 0.72 ms |
| Correct the last character | 0.55 → 0.56 ms | 0.52 → 0.56 ms | 0.66 → 0.59 ms |
| Page up | 0.59 → 0.63 ms | 0.59 → 0.64 ms | 0.70 → 0.69 ms |
| Resize | 20.7 → 20.4 ms | 16.6 → 16.6 ms | 16.8 → 16.9 ms |
| Short reply | 16.5 → 16.4 ms | 42.8 → 43.9 ms | 504 → 501 ms |
| Read, edit and verify | 16 → 31 ms | 152 → 167 ms | 2.56 → 2.71 s |
| Peak Pi memory | 166 → 324 MiB | 892 → 964 MiB | 4,300 → 4,318 MiB |

**For multi-gigabyte sessions**, starting Pi with `NODE_OPTIONS=--max-old-space-size=8192 pi` made the biggest difference on this machine. The 4.12 GB file change took **1.41 s** in stock Pi and **1.45 s** with Bitter Pi. Peak memory rose to 4,623 and 4,686 MiB respectively. [Results with 8 GiB of old space](results/compare-8g.jsonl)

<details>
<summary>How we timed the terminal</summary>

The normal session has 52 entries and no compactions. The big session has 67,297 entries and 256 compactions. The huge session has 475,465 entries and 1,800 compactions. Both larger sessions keep the same number of recent tool calls in context.

We ran [six pairs per size](results/compare.jsonl), alternating which setup went first. Every launch starts a new process. **First launch** starts with an empty TypeScript cache. **Reopen** is the median of the next five launches. We timed both to the first ready screen. Memory is the highest peak RSS across the six processes per setup.

We timed each keyboard action until its result appeared in the terminal. Before the first prompt we measured 30 typing samples, 30 corrections, 10 page-ups and four resizes per launch. The table shows the median of the six run medians. Reply and file-change times run from Enter to the final answer on screen, also across six launches. Differences of a few milliseconds in a long operation can be measurement noise.

</details>

### What changed since 3.0.0?

In a [direct comparison](results/against.jsonl), `pi-extcheck` found no slowdown beyond its limits for startup, typing, replies, tool calls, CPU time or peak memory at any of the three sizes. It ran three rounds each for normal and big sessions and six for huge, testing 3.0.0 twice per round to measure noise. These are the checker’s own sessions, not the terminal fixtures above.

With Code Mode on, the [extra input](#request-size) fell by 9 tokens. In the [delegation test](#delegation-and-accounting), starting 256 agents together took 10 ms longer in this run.

### Editing project files

In the [SDK test](work.mjs), Pi reads a configuration and a validator, changes a concurrency limit, checks 192 queues with Bash and confirms the value in Code Mode. Each pass includes a compaction halfway through. The table shows the [median of 22 edits](results/work.jsonl) per setup with the session already open.

| Saved exchanges | Stock Pi | With Bitter Pi |
| ---: | ---: | ---: |
| 1,000 | 37 ms | 41 ms |
| 10,000 | 83 ms | 90 ms |
| 100,000 | 824 ms | 857 ms |

The [short-turn test](turns.mjs) also checks for unnecessary copies and scans of the conversation. In a fresh SDK session, a warm text turn took 0.70 ms in stock Pi and 1.66 ms with Bitter Pi. A Code Mode calculation took 25.9 and 28.3 ms respectively. [Turn measurements](results/turns.jsonl)

### Request size

Most of the extra context comes from **tool definitions**, not the system prompt. The system prompt now explains how agents, jobs, messages and results fit together. Tool arguments explain choices such as sharing a conversation with a worker.

| Code Mode | Tools declared | System prompt alone | Total first input | Extra input |
| --- | ---: | ---: | ---: | ---: |
| [On](results/prompt.jsonl) | 5 → 15 | 615 → 640 tokens | 1,879 → 4,175 tokens | +2,296 tokens |
| [Off](results/prompt-off.jsonl) | 4 → 16 | 576 → 593 tokens | 1,324 → 3,898 tokens | +2,574 tokens |

Compared with [3.0.0](results/previous.jsonl), the extra input fell by 9 tokens with Code Mode on and 87 with it off. This compares each version with stock Pi in its own run so differences in path lengths mostly cancel out.

The [request test](prefix.mjs) uses Pi’s Codex serializer and the same user message, “Check both samples, pass 1.” The total counts the JSON `input` array, including tool definitions, instructions and that message. No project instructions, custom profiles or skills are loaded. The test disables automatic compaction and uses a 40-token retention target so it can also check what survives a manual compaction. The estimates use `o200k_base`, not provider billing or cache data. Paths and compaction settings can change the count slightly.

With Code Mode on, Browser and Computer are available through JavaScript instead of separate tool declarations. With it off, they appear as direct tools. The [turn reading](../docs/context.md#what-the-model-sees-after-each-turn) appears only after the first response.

## Stress tests

### 1,000 subagents and 240 jobs

We ran the [full workload](processes/terminal.mjs) three times in the 4.12 GB session with the 8 GiB setting. [All three runs](results/stress.jsonl) finished with the expected results. From pressing Enter to the first edit after completion, the median was **16.23 s**. Pi peaked at **5.36 GiB**. In [three runs with 3.0.0](results/previous.jsonl), the median was 16.03 s, peak memory was 5.38 GiB and the longest wait for a screen update was 619 ms.

| What Pi was doing | Typing delay (range of run medians) | Longest wait for a screen update |
| --- | ---: | ---: |
| Before launch | 0.78–0.81 ms | 21 ms |
| Starting tasks, exporting transcripts and editing a file | 1.12–1.24 ms | 593 ms |
| Handling simultaneous replies and transcript reads | 1.05–1.11 ms | 578 ms |
| Answering agents and collecting results | 45–282 ms | 569 ms |
| After completion | 0.73–0.78 ms | 18 ms |

The longest waits include corrections, scrolling and resizing. A different measure asks whether you could have kept editing every 100 ms. A one-second pause means ten missed edits, not one. Counting those missed opportunities, the 95th percentile delay ranged from **700 to 789 ms**.

<details>
<summary>What the workload checks</summary>

- **Agents:** 980 subagents shared a read-only 1.51 GB transcript, with two scanning the entire file. The other 20 inspected their peers. Each of the 1,000 asked the main agent a question and checked the reply.
- **Jobs:** 239 Bash jobs opened input pipes. Pi cancelled one. A JavaScript job verified all 243,712 progress lines in the remaining 238 logs.
- **Messages, Store and Session:** Pi received 239 messages through the session socket, checked 1,000 saved values and their sizes, and counted the 1,800 compactions on the branch.
- **History, Archive and Browser:** Pi found the same marker in the current branch, the archive and a scripted web page. History exported 478,965 rows in 1.39 s and Archive finished in 2.82 s (medians). Pi checked that the transcript excluded a discarded branch, then edited and verified a local file.

</details>

### Delegation and accounting

The [delegation test](delegate.mjs) loads Agents alone. Times include the scripted reply and collection, not real inference.

| Median after warm-up | [3.0.0](results/previous.jsonl) | 3.1.0 |
| --- | ---: | ---: |
| [Start one agent](results/delegate.jsonl) · 11 runs | 1.43 ms | 1.42 ms |
| [Resume one agent](results/delegate.jsonl) · 11 runs | 1.12 ms | 1.12 ms |
| [Start 256 agents](results/delegate-scale.jsonl) · 5 batches | 272 ms | 282 ms |

The [accounting check](results/delegate.jsonl) compares every reported token total with the corresponding transcript. A 100-turn worker wrote one usage record to the parent session, just like a one-turn worker.

### Checkpoints

The [scripted model](prefix.mjs) requested **128 compactions** in one session. Each time, Pi read 12 files, saved a native Codex checkpoint, resumed and verified a thirteenth file. The test checked all **2,048 requests** for the expected tools, instructions, messages, turn readings and checkpoint data.

A [full cycle](results/checkpoints.jsonl) took **54 ms** at the median and **65 ms** at the 95th percentile. The longest event-loop stall was **17 ms**.

### Browser

The [Browser test](browser.mjs) streamed **1,048,576 debugger events** through the extension’s Unix socket while Code Mode fetched a **48 MiB response** and queried a tab. A scripted server supplied the browser traffic. The test checked both files byte for byte and verified that Pi removed them at the end of the run.

Across [ten runs](results/browser.jsonl) after warm-up, the median time from prompt to tool result was **196 ms**. The longest event-loop stall was **12 ms**. This measures the extension, not how long a page takes to load.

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

To compare releases, unpack `git archive v3.0.0` alongside the checkout and set `previous` to that directory. Use the same external Pi installation for both versions.

```sh
pi-extcheck . --pi "$PI_CLI" --scenario agents --pairs 9 --prove
pi-extcheck . --pi "$PI_CLI" --scenario agents --pairs 18 --against "$previous"
for size in normal big huge; do
  pi-extcheck . --pi "$PI_CLI" --bench "$size" --against "$previous" || exit 1
done
```

#### Typing during a run

**Starting 35 agents.** In [nine rounds per version](results/launch.jsonl), the typical delay for editing or scrolling was 14.5 ms in 3.0.0 and 15.1 ms in 3.1.0. The longest blocks were 93 and 97 ms. The whole workload, including 37 jobs, took 674 and 683 ms respectively.

**The paired comparison was inconclusive for editing during launch.** In [36 pairs](results/against.jsonl) at 35 agents, the median change in edit time was +0.95 ms. The nominal 95% interval (−0.92 to +2.71 ms) crossed the checker’s +2 ms allowance. This doesn’t establish a slowdown or rule one out. The workload takes less than a second, so it only samples a few keystrokes and scrolls.

The slower of editing and scrolling was 14.9 ms in both versions. The longest block was 97 → 99 ms, and the workload took 681 → 685 ms. These measurements cover the launch burst, not steady typing speed.

**Sustained work.** Eight of the [ten slow scenarios](../extcheck/README.md#slow-scenarios) measure responsiveness in the main chat. Here’s the largest workload in each, on the same CachyOS machine. Each ran for one timed round. [All ten reports](results/slow.jsonl)

| Workload | Typical delay | Longest block | Typical delay after work |
| --- | ---: | ---: | ---: |
| 1,000 agents and 240 jobs | 6.70 ms | 1,823 ms | 0.93 ms |
| 100 generations of agents, then more work | 10.14 ms | 654 ms | 0.80 ms |
| Repeated compaction after 1,800 earlier compactions | 85.56 ms | 880 ms | 0.53 ms |
| Browser with 100 agents | 0.72 ms | 344 ms | 0.65 ms |
| Computer with 100 agents | 17.44 ms | 169 ms | 0.59 ms |
| Bursts of 200 jobs and 20 agents | 2.12 ms | 55 ms | 0.52 ms |
| Repeated writes and listings with 640 keys | 0.85 ms | 174 ms | 0.95 ms |
| Changing which of 400 tools are active | 0.92 ms | 41 ms | 0.60 ms |

**Why 1,823 ms here and 593 ms in the [terminal test](#1000-subagents-and-240-jobs)?** These are separate runs with different measurements. `pi-extcheck` schedules an edit every 100 ms. Its typical delay is the slower of the median edit and median scroll times when both are measured. Its longest block also counts resizes, missed edit deadlines and event-loop stalls. The terminal test reports the longest wait for an actual screen update, with missed deadlines reported separately.

**Compared with [fresh runs of 3.0.0](results/previous.jsonl),** typical delay rose from 1.42 to 6.70 ms with 1,000 agents, fell from 11.79 to 10.14 ms over 100 generations and barely changed during job bursts (2.13 → 2.12 ms). The 1,000-agent workload took 15.89 → 16.04 s. Its longest block was 1,797 → 1,823 ms. These are single rounds. Even on 3.0.0, the [original measurement](https://github.com/zenworr/bitter-pi/blob/v3.0.0/benchmarks/README.md#typing-during-a-run) was 6.32 ms rather than 1.42 ms. This comparison alone can’t establish a repeatable slowdown.

The other two scenarios measure exports. Refreshing [Archive](../docs/archive.md) after changes to a collection of 12,000 sessions took 98 ms, compared with 478 ms for the first export. Extending a [History](../docs/context.md#history) export after another prompt took 93 ms, compared with 331 ms to rebuild it after a branch switch.

### What CI checks

The [initial context report](prefix-summary.mjs) measures both Code Mode settings on the locked Pi version. It shows the extra **bytes** above stock Pi for the prompt and each tool definition. Pull requests compare with the published results on their base branch. This makes growth visible without a token quota or a tokenizer dependency. Run `node benchmarks/prefix-summary.mjs` in a Git checkout to see the same comparison against `HEAD`.

For each of the normal and big sessions, CI starts three pairs with empty TypeScript caches, alternating which setup goes first. It reports each difference and flags overhead above the one-second target. The check fails if the median paired overhead exceeds 1.1 seconds. The extra 100 ms allows for variation on hosted runners. Any single cold start above 35 seconds still fails.

[CI](../.github/workflows/ci.yml) runs both terminal tests with the 8 GiB setting. It checks startup, foreground turns, CPU time, memory and screen updates against stock Pi on the same runner. The stress test has separate [limits](processes/terminal.py) for completion time, responsiveness and memory. It verifies results and checks for leftover files, workers and open descriptors. CI also runs the checkpoint and Browser tests.

Pull requests test Intel macOS. Pushes to `main` and manual runs also require Apple silicon. Daily and manual runs add all ten slow scenarios on separate runners. Before release, run the full workflow manually on the candidate commit and require a successful `integration` result, including both Macs and the slow scenarios.
