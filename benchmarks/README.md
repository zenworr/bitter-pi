# Bitter Pi benchmarks

- [Everyday work](#stock-pi-vs-bitter-pi): how much time and memory did the nine extensions in Bitter Pi 1.5.0 add?
- [Stress tests](#stress-tests): can you keep typing while 1,000 subagents and 240 jobs run? What happens when Pi processes a million browser events or compacts the same session 128 times?

We ran Pi 1.11.0 and Bitter Pi 1.5.0, which had nine extensions, on CachyOS with Node.js 24.22.3, a Core i7-13700K (24 threads) and 32 GiB of RAM. Both setups used Code Mode and scripted model replies.

## Stock Pi vs. Bitter Pi

The [terminal test](processes/terminal.py) opens the same [saved conversation](../extcheck/lib/fixture.mjs) with and without Bitter Pi. It types six characters, corrects the last one, pages up through a report and resizes the window. It then asks for a short reply and a file change. Pi reads the file, edits it and checks the result with Bash.

Each cell shows **stock Pi → Pi with all nine extensions**, using Node’s default heap.

| Action | Normal · 357 KB | Big · 583 MB | Huge · 4.12 GB |
| --- | ---: | ---: | ---: |
| First launch | 355 → 720 ms | 1.35 → 1.70 s | 8.61 → 9.41 s |
| Reopen | 285 → 315 ms | 1.27 → 1.32 s | 8.48 → 8.69 s |
| Type six characters | 0.74 → 0.73 ms | 0.74 → 0.75 ms | 0.85 → 0.79 ms |
| Correct the last character | 0.62 → 0.62 ms | 0.59 → 0.63 ms | 0.68 → 0.66 ms |
| Page up | 0.71 → 0.71 ms | 0.70 → 0.72 ms | 0.76 → 0.79 ms |
| Resize | 20.4 → 20.3 ms | 16.7 → 16.6 ms | 17.1 → 16.8 ms |
| Short reply | 16.5 → 16.3 ms | 41.2 → 38.7 ms | 506 → 497 ms |
| Read, edit and verify | 17 → 31 ms | 149 → 155 ms | 2.60 → 2.68 s |
| Peak Pi memory | 166 → 294 MiB | 892 → 957 MiB | 4,306 → 4,316 MiB |

The big and huge sessions keep the same number of recent tool calls in context. The 4.12 GB file took much longer to open and work in, even though median typing delay stayed below a millisecond.

**For multi-gigabyte sessions**, starting Pi with `NODE_OPTIONS=--max-old-space-size=8192 pi` made a bigger difference than switching the extensions on or off. With [8 GiB of old space](results/compare-8g.jsonl), the same file change took **1.41 s** in stock Pi and **1.43 s** with Bitter Pi.

<details>
<summary>How we timed the terminal</summary>

The normal session has 52 entries and no compactions. The big session has 67,297 entries and 256 compactions, and the huge one has 475,465 entries and 1,800 compactions.

We ran [six pairs per size](results/compare.jsonl), alternating which setup went first. Every launch starts a new Pi process. **First launch** starts with an empty TypeScript cache. **Reopen** is the median of the next five launches. We timed both to the first ready screen. Memory is the highest peak RSS across the six processes per setup.

We timed each keyboard action until its result appeared in the terminal. Before the first prompt we measured 30 typing samples, 30 corrections, 10 page-ups and four resizes per launch. The table shows the median of the six run medians. Reply and file-change times run from Enter to the final answer on screen, also across six launches.

</details>

### Editing project files

In a [second test](work.mjs), Pi reads a configuration and a validator, changes a concurrency limit, checks 192 queues with Bash and confirms the value in Code Mode. Each pass includes a compaction halfway through.

| Saved exchanges | Stock Pi | With Bitter Pi |
| ---: | ---: | ---: |
| 1,000 | 36 ms | 39 ms |
| 10,000 | 80 ms | 84 ms |
| 100,000 | 836 ms | 844 ms |

[Median of 22 edits](results/work.jsonl) per setup in the Pi SDK, with the session already open.

### Request size

With all nine extensions, Pi declared 15 tools instead of five. Tool definitions and instructions together added an estimated **1,965 tokens** to the [first Codex request](results/prompt.jsonl). The [test](prefix.mjs) counts the JSON input with `o200k_base`.

## Stress tests

### 1,000 subagents and 240 jobs

We ran the [full workload](processes/terminal.mjs) three times in the 4.12 GB session with the 8 GiB setting. All [three runs](results/stress.jsonl) finished with the expected results. The longest wait for a screen update was **1.48 seconds** when the subagents replied together.

| What Pi was doing | Typing delay (range of run medians) | Longest wait for a screen update |
| --- | ---: | ---: |
| Before launch | 0.84–0.92 ms | 21 ms |
| Starting tasks, exporting transcripts and editing a file | 1.10–1.12 ms | 697 ms |
| Handling simultaneous replies and transcript reads | 1.00–1.05 ms | 1,478 ms |
| Answering agents and collecting results | 269–686 ms | 1,062 ms |
| After completion | 0.70–0.76 ms | 18 ms |

The longest waits include corrections, scrolling and resizing. The driver schedules an edit every 100 ms. It counts every missed opportunity during a pause, so a one-second freeze counts as ten delayed edits. The 95th percentile delay ranged from **1.07 to 1.20 seconds**.

From pressing Enter to the first edit after completion, the median was **14.84 s**. Pi peaked at **5.21 GiB**.

- **Agents:** 980 subagents shared a read-only 1.51 GB transcript, with two scanning the entire file. The other 20 inspected their peers. Each of the 1,000 asked the main agent a question and checked the reply.
- **Jobs:** 239 Bash jobs opened input pipes. Pi cancelled one. A JavaScript job verified all 243,712 progress lines in the remaining 238 logs.
- **Messages, Store and Session:** Pi received 239 messages through the session socket, checked 1,000 saved values and their sizes, and counted the 1,800 compactions on the branch.
- **History, Archive and Browser:** Pi found the same marker in the current branch, the archive and a scripted web page. History exported 478,965 rows in 1.38 s and Archive finished in 2.79 s (medians). Pi checked that the transcript excluded a discarded branch, then edited and verified a local file.

### Checkpoints

The [scripted model](prefix.mjs) requested **128 compactions** in one session. Each time, Pi read 12 files, saved a native Codex checkpoint, resumed and verified a thirteenth file. The test checked all **2,048 requests** for the expected tools, instructions, messages and checkpoint data.

A [full cycle](results/checkpoints.jsonl) took **47 ms** at the median and **59 ms** at the 95th percentile. The longest event-loop stall was **14 ms**.

### Browser

The [Browser test](browser.mjs) streamed **1,048,576 debugger events** through the extension’s Unix socket while Code Mode fetched a **48 MiB response** and queried a tab. A scripted server supplied the browser traffic. The test checked both files byte for byte and verified that Pi removed them at the end of the turn.

Across [ten runs](results/browser.jsonl) after warm-up, the median time from prompt to tool result was **194 ms**. The longest event-loop stall was **11 ms**.

## Run the benchmarks

The results above predate Computer. The commands below test the version in your checkout. Run them from the repository root on Linux with Node.js 24, Python 3, Bash, ripgrep and at least 16 GiB of RAM. Use a disk-backed temporary directory with 10 GiB free and support for hard links. Run one benchmark at a time.

```sh
npm ci --ignore-scripts
ulimit -Sn 16384
export TMPDIR=/var/tmp

npm run --silent bench:terminal -- compare > compare.jsonl
npm run --silent bench:terminal -- compare --heap-mib 8192 --check > compare-8g.jsonl
npm run --silent bench:terminal -- stress --check > stress.jsonl
node benchmarks/work.mjs > work.jsonl
node benchmarks/prefix.mjs --stress > checkpoints.jsonl
node benchmarks/browser.mjs > browser.jsonl
```

For a quick check, run `npm run bench:terminal -- smoke` (six agents and eight jobs). For request sizes, run `node benchmarks/prefix.mjs`. Add `--tiktoken /path/to/python` for token estimates with `tiktoken` installed and `o200k_base` cached in `/tmp/data-gym-cache`.

### With pi-extcheck

Follow the [separate setup instructions](../extcheck/README.md) to run `pi-extcheck` with Pi installed outside the checkout. The checker also looks for repeated scans of session history, errors and continuous screen redraws. `agents` compares 6 with 35 subagents. `stress` is the full load and needs at least 9 GiB of free memory and 9 GiB of free disk space.

```sh
pi-extcheck . --pi "$PI_CLI" --scenario agents
TMPDIR=/var/tmp pi-extcheck . --pi "$PI_CLI" --scenario stress
```

#### Typing during a run

These `pi-extcheck` runs used Pi 1.11.0 and Node 24.24.0 on GitHub-hosted Ubuntu 22.04 runners with four CPUs. Each cell shows the typical delay and the longest block in milliseconds.

| Scenario | Before | During | After |
| --- | ---: | ---: | ---: |
| `agents` · 35 subagents, 37 jobs | 1.8 (48) | 9.0 (732) | 1.9 (42) |
| `stress` · 1,000 subagents, 240 jobs | 1.5 (37) | 2.5 (3,700) | 1.5 (37) |

`agents` ran three rounds. In the single `stress` round, Pi took 18.04 s to start and 39.77 s to finish the work, peaking at 5,280 MiB. The **3.7-second pause** passed because the [limit during the burst](../extcheck/stress.ts) is 4.5 seconds. Afterward the limit drops to 500 ms.

### What CI checks

For each of the normal and big sessions, CI starts three pairs with empty TypeScript caches, alternating which setup goes first. It reports each difference and flags overhead above the one-second target. The check fails if the median paired overhead exceeds 1.1 seconds. The extra 100 ms allows for variation on hosted runners; any single cold start above 35 seconds still fails. The five warm launches, the 4.12 GB session and the stress test keep their own budgets.

Pull requests test macOS on Intel. Pushes to `main` and manual runs also require Apple silicon. Before release, run the full CI workflow manually on the candidate commit and require a successful `integration` result, including both Macs and the slow scenarios.

[CI](../.github/workflows/ci.yml) runs both terminal tests with the 8 GiB setting. It checks startup, foreground turns, CPU time, memory and screen updates against stock Pi on the same runner. The stress test has separate [limits](processes/terminal.py) for completion time, responsiveness and memory. It verifies results and checks for leftover files, workers and open descriptors. CI also runs the checkpoint and Browser tests.

CI also runs the [`pi-extcheck` scenarios](../extcheck/README.md#in-ci) and checks that they notice known regressions. Pull requests run `agents`. Daily and manual runs add `stress` and the other slow scenarios, each on a separate runner.
