# Bitter Pi benchmarks

These benchmarks measure what Bitter Pi adds to Pi: startup time, typing delays, memory and context. Model replies are scripted, so they don’t measure inference time or the quality of the answers.

**How long until you can type?** In a small conversation, the terminal was ready in 354 ms with stock Pi and 496 ms with all ten extensions. Reopening took 286 and 319 ms. Once open, both typically showed six typed characters in under a millisecond.

**Can you keep typing while agents work?** With 1,000 agents and 240 jobs, the terminal fell a full 100 ms behind on **at least half the scheduled edit cycles**. A separate pi-extcheck run recorded a **1.81-second block**. We raised the agent limit from 10 to 1,000 for these tests. They don’t tell you how many agents your machine or provider can handle.

**How much context does it use?** With Code Mode on, all ten extensions add an estimated **2,321 tokens** to the first request.

[Stock Pi vs. Bitter Pi](#stock-pi-vs-bitter-pi) · [Request size](#request-size) · [Stress tests](#stress-tests) · [Earlier build](#compared-with-an-earlier-build) · [Run them yourself](#run-the-benchmarks)

## What we tested

We ran these on 30 December 2026 on a CachyOS machine with a Core i7-13700K, 32 GiB RAM, Node 24.22.3 and Pi 1.12.0. “Compiled package” means an unreleased build of the npm package, SHA-256 `463a55856ccceff5b8c9436e8ae10fdfa0b461cb7789ce53eecc909c7427e5f7`. A Git checkout runs TypeScript instead and starts more slowly with an empty cache.

The build says `3.1.0` but isn’t the [published 3.1.0 release](https://github.com/zenworr/bitter-pi/blob/v3.1.0/benchmarks/README.md), which we tested on a different Pi version. It predates a fix that stops Bash jobs in Pi SDK applications from reading personal shell startup files. That fix didn’t change shell behavior in the Pi CLI. We used pi-extcheck `4ea49dd` for terminal runs and `179ee29` for the Pi SDK. Both use the same terminal rules.

## Stock Pi vs. Bitter Pi

Each cell shows **stock Pi → Bitter Pi**. The [terminal test](processes/terminal.py) opens the same [saved conversation](../extcheck/lib/fixture.mjs) with each, with Code Mode on. The three sizes have 52, 67,297 and 475,465 entries, including 0, 256 and 1,800 compactions.

| Action | Normal · 357 KB | Big · 583 MB | Huge · 4.12 GB |
| --- | ---: | ---: | ---: |
| First ready screen | 354 → 496 ms | 1,356 → 1,486 ms | 8,595 → 9,090 ms |
| Reopen | 286 → 319 ms | 1,281 → 1,314 ms | 8,553 → 8,676 ms |
| Type six characters | 0.70 → 0.68 ms | 0.65 → 0.72 ms | 0.85 → 0.74 ms |
| Correct an edit | 0.56 → 0.54 ms | 0.55 → 0.58 ms | 0.64 → 0.58 ms |
| Page up | 0.64 → 0.61 ms | 0.61 → 0.68 ms | 0.70 → 0.62 ms |
| Resize | 20.7 → 20.3 ms | 16.6 → 16.5 ms | 17.1 → 16.8 ms |
| Short reply | 16.5 → 16.5 ms | 40.2 → 42.8 ms | 500.8 → 501.2 ms |
| File change | 16.2 → 32.3 ms | 159 → 165 ms | 2,625 → 2,762 ms |
| Peak RSS | 167 → 231 MiB | 894 → 930 MiB | 4,300 → 4,307 MiB |

First launch starts with an empty TypeScript transform cache. Reopen is the median of the next five launches. The other rows are medians across [six pairs per size](results/compare.jsonl), with launch order alternating. Peak RSS is the most memory we saw resident in the Pi process.

Changing a file took an extra 16 ms in the small session. In the 4.12 GB session, Node’s memory setting mattered more than the extensions: with `--max-old-space-size=8192`, the same edit took [1.43 → 1.48 seconds](results/compare-8g.jsonl) instead of 2.63 → 2.76 seconds.

### Editing project files

This [test](work.mjs) measures an edit in a Pi SDK session that’s already open. Pi reads a configuration and its validator, changes a concurrency limit, checks 192 queues with Bash and confirms the value in Code Mode. It compacts halfway through each pass. The table shows the [median of 22 edits](results/work.jsonl), without startup and compaction.

| Saved exchanges | Stock Pi | Bitter Pi |
| ---: | ---: | ---: |
| 1,000 | 37 ms | 41 ms |
| 10,000 | 81 ms | 88 ms |
| 100,000 | 817 ms | 851 ms |

In a [fresh session after warm-up](results/turns.jsonl), a text turn took 0.71 ms in stock Pi and 1.75 ms with all extensions. A Code Mode calculation took 25.68 and 28.69 ms. These are single runs, so small differences may not repeat.

### Request size

This is what the extensions add to the first request, including the system prompt, tool definitions, user input and message formatting. We counted tokens with `o200k_base` on the serialized input, so a provider’s bill may differ.

| Code Mode | Tools, stock → Bitter Pi | System prompt | Full first input | Added tokens |
| --- | ---: | ---: | ---: | ---: |
| [On](results/prompt.jsonl) | 5 → 15 | 626 → 651 | 1,890 → 4,211 | +2,321 |
| [Off](results/prompt-off.jsonl) | 4 → 16 | 585 → 602 | 1,333 → 3,925 | +2,592 |

With Code Mode on, the model calls Browser and Computer through JavaScript instead of separate tool declarations. The [reading after each turn](../docs/context.md#what-the-model-sees-after-each-turn) isn’t included, because it first appears after the first response.

## Stress tests

### 1,000 subagents and 240 jobs

This [terminal test](processes/terminal.py) runs in a 4.12 GB session with `maxConcurrent` at 1,000 and an 8 GiB old-space limit for Node. All [three runs](results/stress.jsonl) finished. The median time from pressing Enter to the first edit after the work finished was **16.25 seconds**. Peak resident memory was **5.41 GiB**.

The test schedules an edit cycle every 100 ms. Each cycle types six characters, corrects the last one and sometimes scrolls or resizes the terminal. For every scheduled time, the test measures how long until the next cycle finishes. If one cycle spans several deadlines, they all count. The test doesn’t replay missed edits.

Across three runs, the test recorded 484 deadlines but completed only 241 cycles. For **at least 243 of those deadlines**, the next cycle finished 100 ms or more late. Median lateness ranged from **101 to 103 ms** per run and the 95th percentile from **724 to 755 ms**. These figures measure whole cycles, not keystroke latency or dropped input.

Individual screen updates were often much faster. Typing slowed most when results arrived together:

| Phase | Six characters on screen (range of run medians) | Longest screen wait |
| --- | ---: | ---: |
| Before launch | 0.70–0.76 ms | 20 ms |
| Launch | 1.09–1.21 ms | 525 ms |
| Search | 1.00–1.55 ms | 576 ms |
| Finishing | 162–211 ms | 578 ms |
| After completion | 0.70–0.82 ms | 18 ms |

The test also checks messages, file edits and cleanup. Of the 240 jobs, 239 run Bash. One is cancelled, and a JavaScript job verifies the remaining logs. The median History export contained 478,963 rows and took 1.36 seconds.

### Typing during a run

These are separate pi-extcheck runs, one timed round per workload at the largest size. “Typical” is the median time for edits and corrections to appear, or the median scroll time if that’s higher. The Browser and Computer rows use simulated helpers.

With 1,000 agents, the **5.21 ms** figure was the scroll median. The edit median was **1.08 ms**. Neither tells you how often the terminal fell behind. The longest block across the whole test window was **1.81 seconds**, not the time for a single keystroke to appear.

| Workload | Typical delay | Longest block | Typical after work |
| --- | ---: | ---: | ---: |
| 1,000 agents and 240 jobs | 5.21 ms | 1,811 ms | 0.89 ms |
| 100 generations of agents | 7.04 ms | 645 ms | 0.64 ms |
| Compacting again after 1,800 compactions | 104.30 ms | 1,034 ms | 0.60 ms |
| Browser with 100 agents | 0.71 ms | 362 ms | 0.63 ms |
| Computer with 100 agents | 20.23 ms | 176 ms | 0.63 ms |
| Bursts of 200 jobs and 20 agents | 1.98 ms | 51 ms | 0.51 ms |
| Repeated writes and listings with 640 keys | 0.90 ms | 165 ms | 0.77 ms |
| Changing which of 400 tools are active | 0.91 ms | 42 ms | 0.53 ms |

These are eight of the [ten slow scenarios](../extcheck/README.md#slow-scenarios) ([all ten reports](results/slow.jsonl)). The other two measure exports:

- **Archive**, with 12,000 sessions: 493 ms for the first export and 99 ms for the next one after changes.
- **History**, with 50,000 exchanges (200,000 entries) before the branch point: 313 ms after a branch switch and 96 ms after another prompt.

### Delegation

The [delegation test](delegate.mjs) loads only Agents and stops the clock once the caller has the scripted reply. After warm-up, the median was [1.59 ms to start one agent](results/delegate.jsonl), 1.20 ms to resume one and [267 ms to start 256](results/delegate-scale.jsonl), with the concurrency limit raised to 256.

A 100-turn worker wrote one usage record to the parent, the same as a one-turn worker. The test compares the reported totals with the transcripts.

### Checkpoints

The [checkpoint test](prefix.mjs) made 2,048 requests across 128 compactions. Each cycle read 12 files, saved a native Codex checkpoint, resumed and verified another file. [Cycle time](results/checkpoints.jsonl) was 56 ms at the median and 68 ms at the 95th percentile. The longest event-loop stall was 17 ms.

### Browser

The [Browser test](browser.mjs) streams 1,048,576 debugger events over a Unix socket while Code Mode fetches a 48 MiB response and queries a tab. From prompt to tool result, the [median was 194 ms](results/browser.jsonl), and the longest event-loop stall was 12 ms. A scripted server supplies the traffic, so this measures how Pi handles the data, not how long a web page takes to load.

## Compared with an earlier build

These results compare the compiled package with [development snapshot `852c3b03`](results/previous.jsonl), rerun on the same machine. They’re useful for spotting regressions, not for comparing with stock Pi. Arrows mean **earlier snapshot → compiled package**.

| Measurement | Result |
| --- | ---: |
| [First launch, empty transform cache](results/paired.jsonl) | 800 → 494 ms |
| First launch, warm cache | 324 → 318 ms |
| Text turn in a fresh session | 1.64 → 1.75 ms |
| Code Mode calculation | 28.24 → 28.69 ms |
| Start one agent | 1.44 → 1.59 ms |
| Resume one agent | 1.09 → 1.20 ms |
| Start 256 agents | 277 → 267 ms |
| [Replace a Pi SDK session](results/against.jsonl) while a cancelled read is pending | 3.76 → 3.63 ms |
| Send the replacement’s first prompt | 0.45 → 0.44 ms |
| 1,000 agents and 240 jobs, typical delay | 4.02 → 5.21 ms |
| 1,000 agents and 240 jobs, longest block | 1,836 → 1,811 ms |
| 100 generations of agents, typical delay | 9.98 → 7.04 ms |

**How to read these.** The two launch rows are from normal conversations with an 8 GiB old-space limit, in fresh processes with alternating order. All six cold-start pairs improved by 303–307 ms, but both the code and the packaging changed, so this doesn’t show how much the compiler saved. The session replacement figures come from nine paired runs that also tested [2 MiB document reads](../extcheck/sdk/README.md#concurrent-workloads) in separate sessions. The last three rows are single rounds, not paired estimates. The size of the first request didn’t change.

**Editing while 35 agents work.** The first 18 pairs were inconclusive. Across 36 pairs, the median change in editing delay was −0.93 ms (nominal 95% interval −2.24 to −0.05 ms), within the 2 ms allowance. Five pairs were more than 2 ms slower. Scrolling changed by +0.15 ms, also within tolerance, though some rounds had fewer than three scrolls. Typical delay was about 15 ms in either version, with individual waits up to 100 ms.

**Launching that team.** In a separate [27 rounds per version](results/launch.jsonl), typical delay during launch was 15.25 → 14.85 ms, and the longest block was 100 ms in each. The whole workload, including 37 jobs, took about 685 ms in each. All three [session-size comparisons](results/against.jsonl) also passed the checker’s limits.

**Repeated compaction.** The combined median delay went from 49 to 104 ms, but that doesn’t establish a twofold slowdown. The first edit took 218 → 197 ms and immediate corrections 0.55 → 0.59 ms. With equally many of each, the combined median falls somewhere between the two groups. The longest wait rose from 796 to 1,034 ms. A single run can’t tell us whether that’s repeatable.

## Run the benchmarks

### Inspect a saved conversation

To see which tools took longest in your own session, run this from the repository root with Node 24:

```sh
node benchmarks/session.mjs SESSION.jsonl
node benchmarks/session.mjs SESSION.jsonl --since 2026-12-30T09:00:00Z
```

The [report](session.mjs) covers all branches in the file. It separates top-level tools from calls inside Code Mode. Only recorded durations count. Nested calls can overlap, so adding them won’t give you elapsed time. This is a diagnostic, not a controlled comparison.

### Compare terminal builds

Use Linux, Node 24, Python 3, Bash, ripgrep and at least 16 GiB RAM. Keep more than 10 GiB free on a disk that supports hard links. Run one benchmark at a time.

From the repository root, build once and point the terminal test at that archive. Without `BITTER_PI_TARBALL` each command builds a fresh copy. Start with `smoke` to check the setup before running the larger tests:

```sh
npm ci --ignore-scripts
ulimit -Sn 16384
export TMPDIR=/var/tmp
work=$(mktemp -d)
npm run pack:release -- --silent --pack-destination "$work"
export BITTER_PI_TARBALL=$(echo "$work"/*.tgz)
python3 -B benchmarks/processes/test_terminal.py
npm run --silent bench:terminal -- smoke
```

`compare` runs stock Pi and the compiled package. Add `--size normal`, `--size big` or `--size huge` to run a single size with the same samples and limits. `stress` needs Bitter Pi. Add `--check` to enforce the [CI limits](#what-ci-checks).

```sh
npm run --silent bench:terminal -- compare > compare.jsonl
npm run --silent bench:terminal -- compare --heap-mib 8192 --check > compare-8g.jsonl
npm run --silent bench:terminal -- stress --check > stress.jsonl
```

### Measure individual operations

The JavaScript benchmarks load the extensions beside them. Run them in the checkout to measure development source. To reproduce the compiled results, put the harness and the locked Pi dependencies beside the extracted package instead:

```sh
tar xzf "$BITTER_PI_TARBALL" -C "$work"
cp -R benchmarks extcheck "$work/package/"
cp -a node_modules "$work/package/"
(
  cd "$work/package" || exit 1
  node benchmarks/turns.mjs > turns.jsonl
  node benchmarks/work.mjs > work.jsonl
  node benchmarks/delegate.mjs > delegate.jsonl
  node benchmarks/delegate.mjs --scale > delegate-scale.jsonl
  node benchmarks/prefix.mjs --stress > checkpoints.jsonl
  node benchmarks/browser.mjs > browser.jsonl
)
```

To compare request sizes in bytes, use `node benchmarks/prefix.mjs` with and without `--no-codemode`. For token estimates, install `tiktoken` in the Python environment you specify and cache the `o200k_base` ranks in `/tmp/data-gym-cache` before measuring. The script won’t download them. Put `--no-codemode` first:

```sh
(
  cd "$work/package" || exit 1
  node benchmarks/prefix.mjs --tiktoken /path/to/python > prompt.jsonl
  node benchmarks/prefix.mjs --no-codemode --tiktoken /path/to/python > prompt-off.jsonl
)
```

The [CI report](prefix-summary.mjs) compares the checkout with the published results on the PR base, without a tokenizer or a token quota.

### With pi-extcheck

Follow the [Linux setup](../extcheck/README.md#run-a-terminal-check) to install Pi outside the package under test. [Build the release](../extcheck/README.md#check-a-release-build) and copy the test files into `../compiled`. From the temporary source checkout, run the two release checks, the source controls and each slow scenario:

```sh
pi-extcheck ../compiled --pi "$PI_CLI" --driver sdk --prove
pi-extcheck ../compiled --pi "$PI_CLI" --prove
node extcheck/controls.mjs
for scenario in $(node extcheck/slow.mjs | node -p 'JSON.parse(require("fs").readFileSync(0)).join(" ")'); do
  pi-extcheck ../compiled --pi "$PI_CLI" --scenario "$scenario" || exit 1
done
```

To compare two versions, set `previous` to the previous package directory. Both must support the workload. Run both with the same external Pi. If their scenarios differ, supply a common set with `--scenarios DIR`. The first command below measures only the new package. The others compare it with the older one.

```sh
pi-extcheck ../compiled --pi "$PI_CLI" --scenario agents --pairs 27 --prove
pi-extcheck ../compiled --pi "$PI_CLI" --scenario agents --pairs 18 --against "$previous"
pi-extcheck ../compiled --pi "$PI_CLI" --driver sdk --scenario peers --scenario session --pairs 9 --against "$previous"
for size in normal big huge; do
  pi-extcheck ../compiled --pi "$PI_CLI" --bench "$size" --against "$previous" || exit 1
done
```

### What CI checks

The [workflow](../.github/workflows/ci.yml) tests the source and the compiled terminal and SDK entries. The terminal comparison checks CPU, memory, startup, foreground turns and redraws with an 8 GiB old-space limit.

For normal and big sessions, CI alternates launch order across three pairs of cold starts. It warns if Bitter Pi adds more than one second at the median and fails above 1.1 seconds. Any cold start in these pairs above 35 seconds fails. The [stress test](processes/terminal.py) separately checks completion, responsiveness, memory and cleanup.

Implementation changes run normal and big comparisons in parallel. Each comparison keeps stock Pi and Bitter Pi on the same runner. The [selection rules](../.github/ci.mjs) also run platform checks for affected components, using Intel for routine Mac checks. Prose and screenshot changes need only local link checks; SDK examples compile against the installed package.

Daily and full manual checks run all [regular scenarios, proofs and controls](../extcheck/README.md#in-ci) and the Linux and macOS matrix. Changes to CI, packaging or dependencies also trigger these checks. None of these runs start the extreme workloads.

### Release qualification

Choose checks based on what changed **since the last release**, not the version number or the size of the diff.

- **Isolated fixes:** Reproduce the problem, verify the fix and run the relevant pi-extcheck scenarios against the packed release. Require a green `integration` result from normal GitHub CI.
- **Changes that could affect performance or stability at scale:** Also run full hosted CI (leave the latest-change option off) and the [dedicated suite](qualify.sh). This includes changes to scheduling, concurrency, resource lifetimes, shared runtime architecture or work repeated on every turn, tool call or redraw.

Run the required checks on the release commit. Do not publish while a required check is failing or inconclusive. A push to `main` within 24 hours reuses successful full hosted checks for that commit.

Run the dedicated suite from a clean checkout on a quiet Linux benchmark machine. Use the [pinned pi-extcheck](../extcheck/README.md#run-a-terminal-check) on `PATH`, Node.js 24 and a disk-backed `TMPDIR` with at least 10 GiB free. Only run reviewed code here. GitHub has no access to the machine.

```sh
git rev-parse HEAD
npm ci --ignore-scripts
bash benchmarks/qualify.sh
```

The script builds one package, prints its digest and runs the 4 GB comparison, 1,000-agent stress test, checkpoint and browser stress tests, then all ten [slow scenarios](../extcheck/README.md#slow-scenarios) including the 5,600-agent soak. They run one at a time. Save the output with the commit ID.
