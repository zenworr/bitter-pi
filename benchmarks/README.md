# Bitter Pi benchmarks

**What changes when you load all ten extensions?** In a small session, Pi took 777 ms to open for the first time instead of 355 ms. Reopening cost an extra 37 ms. In the 4.12 GB session, the size of the saved conversation mattered far more than the extensions. Typing normally took under a millisecond to appear in both setups.

**Under heavy load, you can still feel pauses.** With 1,000 subagents and 240 jobs running, the longest wait for a screen update in the [terminal stress test](#1000-subagents-and-240-jobs) was 561 ms. It happened during launch. Typing slowed most consistently when the subagents answered together.

These are measurements of **Bitter Pi 2.0.0** on 26 December 2026. We used Pi 1.11.0 from the lockfile, Node.js 24.22.3 and CachyOS on a Core i7-13700K (24 threads, 32 GiB of RAM). Model replies are scripted. The numbers include Pi’s work, not time spent waiting for a provider. [Run the benchmarks](#run-the-benchmarks) · [Earlier results for 1.5.0](https://github.com/zenworr/bitter-pi/blob/v1.6.1/benchmarks/README.md)

## Stock Pi vs. Bitter Pi

The [terminal test](processes/terminal.py) opens the same [saved conversation](../extcheck/lib/fixture.mjs) in stock Pi and with Bitter Pi installed from a packed copy. Code Mode is on in both. The test types six characters, corrects the last one, pages up through a report and resizes the window. It then asks for a short reply and a file change. Pi reads the file, edits it and verifies the result with Bash.

Each cell shows **stock Pi → Pi with Bitter Pi** using Node’s default heap.

| Action | Normal · 357 KB | Big · 583 MB | Huge · 4.12 GB |
| --- | ---: | ---: | ---: |
| First launch | 355 → 777 ms | 1.35 → 1.74 s | 8.66 → 9.62 s |
| Reopen | 286 → 323 ms | 1.29 → 1.33 s | 8.55 → 8.70 s |
| Type six characters | 0.72 → 0.72 ms | 0.73 → 0.73 ms | 0.85 → 0.81 ms |
| Correct the last character | 0.61 → 0.60 ms | 0.57 → 0.58 ms | 0.68 → 0.64 ms |
| Page up | 0.71 → 0.69 ms | 0.67 → 0.66 ms | 0.74 → 0.74 ms |
| Resize | 20.4 → 20.3 ms | 16.6 → 16.6 ms | 17.0 → 16.8 ms |
| Short reply | 16.5 → 16.5 ms | 40.5 → 43.5 ms | 499 → 512 ms |
| Read, edit and verify | 17 → 32 ms | 158 → 164 ms | 2.63 → 2.75 s |
| Peak Pi memory | 164 → 315 MiB | 895 → 971 MiB | 4,301 → 4,317 MiB |

**For multi-gigabyte sessions**, starting Pi with `NODE_OPTIONS=--max-old-space-size=8192 pi` made the biggest difference on this machine. The 4.12 GB file change took **1.44 s** in stock Pi and **1.47 s** with Bitter Pi. Peak memory rose to 4,621 and 4,688 MiB respectively. [Results with 8 GiB of old space](results/compare-8g.jsonl)

<details>
<summary>How we timed the terminal</summary>

The normal session has 52 entries and no compactions. The big session has 67,297 entries and 256 compactions. The huge session has 475,465 entries and 1,800 compactions. Both larger sessions keep the same number of recent tool calls in context.

We ran [six pairs per size](results/compare.jsonl), alternating which setup went first. Every launch starts a new process. **First launch** starts with an empty TypeScript cache. **Reopen** is the median of the next five launches. We timed both to the first ready screen. Memory is the highest peak RSS across the six processes per setup.

We timed each keyboard action until its result appeared in the terminal. Before the first prompt we measured 30 typing samples, 30 corrections, 10 page-ups and four resizes per launch. The table shows the median of the six run medians. Reply and file-change times run from Enter to the final answer on screen, also across six launches. Differences of a few milliseconds in a long operation can be measurement noise.

</details>

### Editing project files

In the [SDK test](work.mjs), Pi reads a configuration and a validator, changes a concurrency limit, checks 192 queues with Bash and confirms the value in Code Mode. Each pass includes a compaction halfway through. The table shows the [median of 22 edits](results/work.jsonl) per setup with the session already open.

| Saved exchanges | Stock Pi | With Bitter Pi |
| ---: | ---: | ---: |
| 1,000 | 37 ms | 41 ms |
| 10,000 | 86 ms | 88 ms |
| 100,000 | 849 ms | 851 ms |

The [short-turn test](turns.mjs) also checks for unnecessary copies and scans of the conversation. In a fresh SDK session, a warm text turn took 0.71 ms in stock Pi and 1.61 ms with Bitter Pi. A Code Mode calculation took 25.7 and 28.3 ms respectively. [Turn measurements](results/turns.jsonl)

### Request size

The system prompt alone is slightly shorter with Bitter Pi. The **whole request is larger** because the model also receives tool descriptions and parameter schemas.

| Code Mode | Tools declared | System prompt alone | Total first input | Extra input |
| --- | ---: | ---: | ---: | ---: |
| [On](results/prompt.jsonl) | 5 → 15 | 612 → 596 tokens | 1,875 → 4,075 tokens | +2,200 tokens |
| [Off](results/prompt-off.jsonl) | 4 → 16 | 571 → 547 tokens | 1,319 → 3,890 tokens | +2,571 tokens |

The [request test](prefix.mjs) uses Pi’s Codex serializer and the same user message, “Check both samples, pass 1.” The total counts the JSON `input` array, including tool definitions, instructions and that message. No project instructions, custom profiles or skills are loaded. The test disables automatic compaction and uses a 40-token retention target so it can also check what survives a manual compaction. The estimates use `o200k_base`, not provider billing or cache data. Paths and compaction settings can change the count slightly.

With Code Mode on, Browser and Computer are available through JavaScript instead of separate tool declarations. With it off, they appear as direct tools. The [turn reading](../docs/context.md#what-the-model-sees-after-each-turn) appears only after the first response.

## Stress tests

### 1,000 subagents and 240 jobs

We ran the [full workload](processes/terminal.mjs) three times in the 4.12 GB session with the 8 GiB setting. [All three runs](results/stress.jsonl) finished with the expected results. From pressing Enter to the first edit after completion, the median was **15.94 s**. Pi peaked at **5.46 GiB**.

| What Pi was doing | Typing delay (range of run medians) | Longest wait for a screen update |
| --- | ---: | ---: |
| Before launch | 0.78–0.88 ms | 21 ms |
| Starting tasks, exporting transcripts and editing a file | 1.14–1.37 ms | 561 ms |
| Handling simultaneous replies and transcript reads | 1.06–1.10 ms | 247 ms |
| Answering agents and collecting results | 73–313 ms | 540 ms |
| After completion | 0.66–0.73 ms | 18 ms |

The longest waits include corrections, scrolling and resizing. A different measure asks whether you could have kept editing every 100 ms. A one-second pause means ten missed edits, not one. Counting those missed opportunities, the 95th percentile delay ranged from **703 to 754 ms**.

<details>
<summary>What the workload checks</summary>

- **Agents:** 980 subagents shared a read-only 1.51 GB transcript, with two scanning the entire file. The other 20 inspected their peers. Each of the 1,000 asked the main agent a question and checked the reply.
- **Jobs:** 239 Bash jobs opened input pipes. Pi cancelled one. A JavaScript job verified all 243,712 progress lines in the remaining 238 logs.
- **Messages, Store and Session:** Pi received 239 messages through the session socket, checked 1,000 saved values and their sizes, and counted the 1,800 compactions on the branch.
- **History, Archive and Browser:** Pi found the same marker in the current branch, the archive and a scripted web page. History exported 478,965 rows in 1.39 s and Archive finished in 2.81 s (medians). Pi checked that the transcript excluded a discarded branch, then edited and verified a local file.

</details>

### Delegation and accounting

The [delegation test](delegate.mjs) loads Agents alone. After warm-up, a new agent took 1.40 ms and resuming one took 1.07 ms. A [batch of 256 agents](results/delegate-scale.jsonl) took 266 ms (median of five warm batches). These times include the scripted reply and collection, not real inference.

The [accounting check](results/delegate.jsonl) compares every reported token total with the corresponding transcript. A 100-turn worker wrote one usage record to the parent session, just like a one-turn worker.

### Checkpoints

The [scripted model](prefix.mjs) requested **128 compactions** in one session. Each time, Pi read 12 files, saved a native Codex checkpoint, resumed and verified a thirteenth file. The test checked all **2,048 requests** for the expected tools, instructions, messages, turn readings and checkpoint data.

A [full cycle](results/checkpoints.jsonl) took **53 ms** at the median and **64 ms** at the 95th percentile. The longest event-loop stall was **18 ms**.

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

#### Typing during a run

**Starting 35 agents.** Pi takes turns between starting groups of agents and handling input. In [nine rounds before and after the change](results/launch.jsonl), smaller groups cut the longest block from **159 to 89 ms**. The typical delay for editing or scrolling fell from 31 to 14 ms. Finishing the whole workload, including 37 jobs, took 671 ms instead of 657 ms. On long branches, Pi still starts larger groups: drawing the footer repeatedly can cost more than starting the agents.

To repeat the short test, run `pi-extcheck . --pi "$PI_CLI" --scenario agents --pairs 9`. The work takes less than a second here, so just one or two scrolls can determine the typical delay. The number describes the launch burst, not steady typing speed.

**Sustained work.** Eight of the [ten slow scenarios](../extcheck/README.md#slow-scenarios) measure responsiveness in the main chat. Here’s the largest workload in each, on the same CachyOS machine. Each ran for one timed round. [All ten reports](results/slow.jsonl)

| Workload | Typical delay | Longest block | Typical delay after work |
| --- | ---: | ---: | ---: |
| 1,000 agents and 240 jobs | 2.24 ms | 1,762 ms | 0.85 ms |
| 100 generations of agents, then more work | 5.30 ms | 674 ms | 0.75 ms |
| Repeated compaction after 1,800 earlier compactions | 109.79 ms | 969 ms | 0.58 ms |
| Browser with 100 agents | 6.33 ms | 308 ms | 0.69 ms |
| Computer with 100 agents | 16.90 ms | 150 ms | 0.70 ms |
| Bursts of 200 jobs and 20 agents | 1.98 ms | 66 ms | 0.60 ms |
| Repeated writes and listings with 640 keys | 0.85 ms | 173 ms | 0.94 ms |
| Changing which of 400 tools are active | 0.87 ms | 36 ms | 0.63 ms |

**Why 1,762 ms here and 561 ms in the [terminal test](#1000-subagents-and-240-jobs)?** These are separate runs with different measurements. `pi-extcheck` schedules an edit every 100 ms. Its typical delay is the slower of the median edit and median scroll times when both are measured. Its longest block also counts resizes, missed edit deadlines and event-loop stalls. The terminal test reports the longest wait for an actual screen update, with missed deadlines reported separately.

The other two scenarios measure exports. Refreshing [Archive](../docs/archive.md) after changes to a collection of 12,000 sessions took 99 ms, compared with 469 ms for the first export. Extending a [History](../docs/context.md#history) export after another prompt took 95 ms, compared with 337 ms to rebuild it after a branch switch.

### What CI checks

For each of the normal and big sessions, CI starts three pairs with empty TypeScript caches, alternating which setup goes first. It reports each difference and flags overhead above the one-second target. The check fails if the median paired overhead exceeds 1.1 seconds. The extra 100 ms allows for variation on hosted runners. Any single cold start above 35 seconds still fails.

[CI](../.github/workflows/ci.yml) runs both terminal tests with the 8 GiB setting. It checks startup, foreground turns, CPU time, memory and screen updates against stock Pi on the same runner. The stress test has separate [limits](processes/terminal.py) for completion time, responsiveness and memory. It verifies results and checks for leftover files, workers and open descriptors. CI also runs the checkpoint and Browser tests.

Pull requests test Intel macOS. Pushes to `main` and manual runs also require Apple silicon. Daily and manual runs add all ten slow scenarios on separate runners. Before release, run the full workflow manually on the candidate commit and require a successful `integration` result, including both Macs and the slow scenarios.
