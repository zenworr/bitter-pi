# Bitter Pi benchmarks

**How long until you can type?** In a 357 KB conversation, the terminal was ready in 354 ms with [stock Pi](#stock-pi-vs-bitter-pi) and 496 ms with all ten compiled extensions. Reopening took 286 and 319 ms. Once open, both typically showed six typed characters in under a millisecond.

**Can you keep typing while agents work?** With [1,000 agents and 240 jobs](#typing-during-a-run), the typical delay was 5 ms, but the longest pause was **1.81 seconds**. Afterward, the typical delay dropped below 1 ms. The test raises the agent limit from 10 to 1,000. It doesn’t establish how many agents your machine or provider can handle.

These tests use scripted model replies. They measure Pi’s work, not inference time or answer quality. See [SDK file edits](#editing-project-files), [request size](#request-size), [stress tests](#stress-tests) or [run the benchmarks](#run-the-benchmarks).

## What changed since the earlier build?

The compiled package started about **305 ms sooner** than an earlier development snapshot of Bitter Pi, not stock Pi. This comparison sets Node’s old-space limit to 8 GiB. The stock comparison below uses Node’s default.

| Normal conversation, 8 GiB old space | Earlier source | Compiled package | Median paired change |
| --- | ---: | ---: | ---: |
| Empty transform cache | 800 ms | 494 ms | −305 ms |
| Warm cache | 324 ms | 318 ms | −6 ms |

We alternated which build launched first and used fresh processes. All six [paired cold starts](results/paired.jsonl) improved by 303–307 ms. The median change comes from the six differences, not from subtracting the two column medians. Both the code and packaging changed, so these numbers can’t tell you how much the compiler saved. **A Git checkout still runs TypeScript.**

### Which builds did we test?

We ran both on 30 December 2026 on the same CachyOS machine (Core i7-13700K, 32 GiB RAM, Node 24.22.3, Pi 1.12.0):

- **Earlier source:** [development snapshot `852c3b03`](results/previous.jsonl), rerun on this host.
- **Compiled package:** unreleased archive, SHA-256 `463a55856ccceff5b8c9436e8ae10fdfa0b461cb7789ce53eecc909c7427e5f7`.

Both packages say `3.1.0`. Neither is the [published release](https://github.com/zenworr/bitter-pi/blob/v3.1.0/benchmarks/README.md), which we tested on a different Pi version. These measurements predate a fix that prevents SDK Bash jobs from reading personal shell startup files. The fix didn’t change terminal shell behavior. We used pi-extcheck `4ea49dd` for terminal runs and `179ee29` for the SDK. Both use the same terminal rules.

## Stock Pi vs. Bitter Pi

Read each cell as **stock Pi → compiled Bitter Pi**. The [terminal test](processes/terminal.py) opens the same [saved conversation](../extcheck/lib/fixture.mjs) with Code Mode on, first with one setup and then the other. The three sizes have 52, 67,297 and 475,465 entries, including 0, 256 and 1,800 compactions respectively.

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

Changing a file took an extra 16 ms in the small session. In the 4.12 GB session, changing Node’s memory setting made a bigger difference than loading the extensions. With `--max-old-space-size=8192`, that edit took [1.43 → 1.48 seconds](results/compare-8g.jsonl) instead of 2.63 → 2.76 seconds.

We alternated launch order across [six pairs per size](results/compare.jsonl). First launch starts with an empty TypeScript transform cache. Reopen is the median of the next five launches. Other actions show the median across six runs, using each run’s median for repeated actions. Peak RSS is the most memory we saw resident in the Pi process.

### Editing project files

How long does an edit take in an already open SDK session? Pi reads the configuration and validator, changes a concurrency limit, checks 192 queues with Bash and confirms the value in Code Mode. The [test](work.mjs) compacts halfway through each pass. The table shows the [median of 22 edits](results/work.jsonl), excluding startup and compaction time.

| Saved exchanges | Stock Pi | Compiled package |
| ---: | ---: | ---: |
| 1,000 | 37 ms | 41 ms |
| 10,000 | 81 ms | 88 ms |
| 100,000 | 817 ms | 851 ms |

For comparison, in a [fresh session after warm-up](results/turns.jsonl), a text turn took 0.71 ms in stock Pi and 1.75 ms with all extensions. A Code Mode calculation took 25.68 and 28.69 ms. The earlier source took 1.64 and 28.24 ms respectively. These are single runs. Small differences may not repeat.

### Request size

With Code Mode on, all ten extensions added an estimated **2,321 tokens** to the first request. The estimate includes the system prompt, tool definitions, user input and message formatting. We used `o200k_base` on serialized input, not a provider’s billing records. The added input was unchanged from the earlier source on the same Pi installation.

| Code Mode | Tools, stock → compiled | System prompt | Full first input | Added tokens |
| --- | ---: | ---: | ---: | ---: |
| [On](results/prompt.jsonl) | 5 → 15 | 626 → 651 | 1,890 → 4,211 | +2,321 |
| [Off](results/prompt-off.jsonl) | 4 → 16 | 585 → 602 | 1,333 → 3,925 | +2,592 |

With Code Mode on, the model calls Browser and Computer through JavaScript instead of separate tool declarations. Having a tool available doesn’t grant access to a browser or desktop. The [turn reading](../docs/context.md#what-the-model-sees-after-each-turn) appears only after the first response.

## Stress tests

### 1,000 subagents and 240 jobs

The [terminal test](processes/terminal.mjs) raises `maxConcurrent` to 1,000 and sets Node’s old-space limit to 8 GiB. All [three runs](results/stress.jsonl) finished in a 4.12 GB session. The median time from pressing Enter to the first edit after the work finished was **16.25 seconds**. Peak resident memory was **5.41 GiB**.

Typing slowed most when results arrived together. The longest wait for a screen update in these runs was **578 ms**. The [1.81-second pause](#typing-during-a-run) came from a separate test that samples edits and scrolling throughout the work.

| Phase | Typing delay (range of run medians) | Longest screen wait |
| --- | ---: | ---: |
| Before launch | 0.70–0.76 ms | 20 ms |
| Launch | 1.09–1.21 ms | 525 ms |
| Search | 1.00–1.55 ms | 576 ms |
| Finishing | 162–211 ms | 578 ms |
| After completion | 0.70–0.82 ms | 18 ms |

Of the 240 jobs, 239 run Bash. The test cancels one and uses a JavaScript job to verify the remaining logs. It also checks messages, file edits and cleanup. The median History export contained 478,963 rows and took 1.36 seconds.

### Delegation and accounting

The [delegation test](delegate.mjs) loads only Agents. The timer stops after the caller collects the scripted reply. The 256-agent test raises the concurrency limit to 256.

| Median after warm-up | [Earlier source](results/previous.jsonl) | Compiled package |
| --- | ---: | ---: |
| [Start one agent](results/delegate.jsonl) | 1.44 ms | 1.59 ms |
| [Resume one agent](results/delegate.jsonl) | 1.09 ms | 1.20 ms |
| [Start 256 agents](results/delegate-scale.jsonl) | 277 ms | 267 ms |

A 100-turn worker wrote one usage record to the parent, as did a one-turn worker. The test compares reported totals with the transcripts.

### Checkpoints

The [checkpoint test](prefix.mjs) made 2,048 requests across 128 compactions. Each cycle read 12 files, saved a native Codex checkpoint, resumed and verified another file. [Cycle time](results/checkpoints.jsonl) was 56 ms at the median and 68 ms at the 95th percentile. The largest event-loop stall was 17 ms.

### Browser

From prompt to tool result, the [median was 194 ms](results/browser.jsonl). The longest event-loop stall was 12 ms. The [test](browser.mjs) streams 1,048,576 debugger events over a Unix socket while Code Mode fetches a 48 MiB response and queries a tab. A scripted server supplies the traffic. This measures how Pi handles the data, not how long a web page takes to load.

### Comparing the implementation with the earlier source

Here the arrows mean **earlier source → compiled package**.

**Replace an SDK session.** In [nine paired runs](results/against.jsonl), the checker opened a new conversation while a cancelled read in another was still pending. Opening the replacement took 3.76 → 3.63 ms. Sending its first prompt to the scripted provider took 0.45 → 0.44 ms. These figures come from rounds that also tested [2 MiB document reads](../extcheck/sdk/README.md#concurrent-workloads) in separate sessions.

**Edit while 35 agents work.** The first 18 pairs were inconclusive. Across 36 pairs, the median change in editing delay was −0.93 ms (nominal 95% interval −2.24 to −0.05 ms), within the 2 ms allowance. Five pairs were more than 2 ms slower. Scrolling changed by +0.15 ms, also within tolerance, though some rounds had fewer than three scrolls. Combined, typical delay was about 15 ms in either version, with individual waits up to 100 ms.

**Launch the team.** In a separate [27 rounds per version](results/launch.jsonl), typical delay during launch was 15.25 → 14.85 ms. The longest block was 100 ms in each. The whole workload, including 37 jobs, took about 685 ms in each. All three [session-size comparisons](results/against.jsonl) also passed the checker’s limits.

#### Typing during a run

Eight of the [ten slow scenarios](../extcheck/README.md#slow-scenarios) sample editing and scrolling in the chat. Each row shows one timed round at the largest size. Read the longest block alongside the typical delay: even a passing run can leave you waiting more than a second. The Browser and Computer scenarios use simulated helpers. [All ten reports](results/slow.jsonl)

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

**Repeated compaction.** Compared with the earlier source, the combined median went from 49 to 104 ms. First edits and immediate corrections behaved differently: the first edit took 218 → 197 ms and corrections 0.55 → 0.59 ms. With equally many of each, the combined median falls between those groups. It doesn't establish a twofold slowdown. The longest wait rose from 796 to 1,034 ms; the single run cannot tell us whether that increase is repeatable.

Compared with the [earlier source](results/previous.jsonl), the typical delay at 1,000 agents rose from 4.02 to 5.21 ms, while the longest block fell from 1,836 to 1,811 ms. Over 100 generations, the typical delay fell from 9.98 to 7.04 ms. These are single rounds, not paired estimates.

The other two scenarios measure exports. With 12,000 archived sessions, the first export took 493 ms and the next after changes took 99 ms. With 50,000 exchanges (200,000 entries) before the branch point, History took 313 ms after a branch switch and 96 ms after another prompt.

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

Require both results on the **same commit** before publishing:

1. Run GitHub CI with the latest-change option off. Require a green `integration` result. A push of that commit to `main` within 24 hours reuses the successful hosted checks.
2. On a quiet Linux benchmark machine, run the [dedicated checks](qualify.sh) from a clean checkout. Use the [pinned pi-extcheck](../extcheck/README.md#run-a-terminal-check) on `PATH`, Node.js 24 and a disk-backed `TMPDIR` with at least 10 GiB free. Only run reviewed code here. GitHub has no access to the machine.

```sh
git rev-parse HEAD
npm ci --ignore-scripts
bash benchmarks/qualify.sh
```

The script builds one package, prints its digest and runs the 4 GB comparison, 1,000-agent stress test, checkpoint and browser stress tests, then all ten [slow scenarios](../extcheck/README.md#slow-scenarios) including the 5,600-agent soak. They run one at a time. Save the output with the commit ID. A failure or inconclusive result blocks publication.
