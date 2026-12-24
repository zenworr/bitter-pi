# Checking Bitter Pi in a terminal

Run [pi-extcheck](https://github.com/zenworr/pi-extcheck) from the root of this checkout on Linux with Pi 1.11, Node 24 and user namespaces enabled. The scenarios use the checker’s `t.session` API (tested with pi-extcheck 0.1.0). They run the package with synthetic data, not your sessions, browser or model subscriptions.

```sh
ulimit -Sn 16384
pi-extcheck . --list
pi-extcheck . --scenario conversation --prove
pi-extcheck .                         # standard check and all scenarios not marked slow
```

Use a Pi installed **outside** this checkout. If it isn’t on `PATH`, pass its `cli.js` with `--pi`. The checker counts everything inside the package as the extensions’ own work, so a Pi in `node_modules` here causes false findings about the session history. The scenarios still import Pi’s packages from `node_modules` in this directory or any directory above it.

The standard check doesn’t drive Bitter’s commands. Its “Not tested” list describes that part of the run only. The scenarios below exercise real extensions together; they don’t isolate the cost of loading each one.

| Scenario | What to look for |
| --- | --- |
| `conversation` | First preview and message navigation in `/agents` with 16 vs 128 read results. New results follow at the end but not when paused. After a resize and a resume, the first viewer still ends at its own answer. |
| `selection` | Check which tools the model can see and call, directly and through Code Mode, when extensions load alone or in combination. |
| `coordination` | An idle wake delivers a report and a later acknowledgment. The parent can collect both, restart Pi, resume the same child and collect its new result without a duplicate wake. |
| `lifecycle` | Observe nested quiet agents through a companion extension. Match starts and ends to real receipts, check idle, reload and resume the same ID into a provider failure. Check pending delivery and exactly one wake. |
| `activity` | Compare job change events with live status queries while a real Bash job runs, finishes with a pending notice and wakes its idle parent. |
| `events` | Follow public events through ordinary turns, compaction, reload with work in progress and restart. |
| `events-load` | Match starts and ends to receipts, count Store listings and check idle snapshots through bursts of up to 60 jobs and six agents. |
| `discovery` | Load a root-only display hook alongside a normal extension. Launch a JavaScript job, an agent and its worker before and after reload. Only the neighbor may run in children. |
| `jobs` | Scroll and resume a paused `/jobs` log with 128 vs 16,384 rows. Check live progress, resize, stop confirmation, writer exit, exact preview and full log, then cleanup. |
| `history` | A real cut drops earlier evidence from the model request but not from the export. Verify call/result links, edits, branch selection, incremental reuse and separate script/run lifetimes. |
| `history-branches` | Switch branches, check the exact exported rows and compare the cost of extending the export with rebuilding it. |
| `archive` | Search synthetic Pi, Claude Code, Codex and OpenCode sessions plus a peer snapshot. Check exclusions, local detail, edit invalidation, snapshot stability and cleanup. |
| `archive-churn` | Alternate between profiles that share saved sessions. Check edits, deletions and cache reuse as a few sessions change. |
| `session` | Account for a sibling branch, direct and delegated usage, one `compact` continuation and a cold restart. |
| `checkpoints` | Use Pi’s Responses serializer and a scripted HTTP stream to check native compaction, replay, a model switch and reuse of the text handoff. No live request. |
| `compactions` | Compact repeatedly, check the prompts retained on every replay and reopen the saved session. |
| `branches` | Switch between two branches with different checkpoints. Check that neither checkpoint nor its text handoff crosses branches. |
| `fallbacks` | Switch providers, reject checkpoints and check the content and number of requests needed to recover. |
| `signed` | Replay a signed Anthropic block exactly and fall back to its text after rejection. |
| `pressure` | Read 48 files in a single turn on each of two providers. Check automatic compactions, overflow recovery and the switch to text summaries. |
| `store` | Check Code Mode visibility, branch isolation, exact key sizes, updates, deletion and restart. |
| `store-churn` | Change keys on two branches, including a failed script and a restart. Verify sizes and deletions. |
| `store-history` | Time repeated listings on a 72,000-entry branch and measure retained memory. |
| `system` | Inspect actual provider requests as tools change. Check prompt overrides, project instructions, Browser exposure and reloads. |
| `system-growth` | Change the active half of a tool catalog up to 400 tools wide. Check instructions, overrides and reloads. |
| `browser` | Use a scripted Unix peer to check offline references, concurrent out-of-order replies, UTF-8 files, event order, disconnect, reconnect and cleanup. No Chromium session. |
| `browser-load` | Use separate tabs for agents and a job. Check event and result files, cancellation and recovery without replaying clicks. |
| `computer` | Use a scripted desktop peer. Check concurrent reads and input, disconnections and recovery without replaying input. |
| `agents` | Compare 6 vs 35 concurrent agents plus jobs. Verify replies, files, cancellation, input and an unrelated edit while measuring the main chat before, during and after the work. |
| `swarm` | Overlap generations of agents editing files. Check cancellation of descendant jobs, wakes, memory use and resumption after reload. |

In `swarm` and `soak`, nested agents keep their conversations in memory so their parents can resume them. Both scenarios check that `/reload` frees more than half the added heap after garbage collection and that a saved top-level agent still resumes with its full conversation.

Run timing checks on a quiet host, one at a time. The checker judges limits across rounds; a single visible stall can exceed a limit even if the run passes. Inspect the longest blocks as well as typical delays. See [sample delays during and after the work](../benchmarks/README.md#typing-during-a-run) and [host requirements](../benchmarks/README.md#run-the-benchmarks).

## Known regressions

`--prove` removes the whole package and, where applicable, drops measured keys and delays redraws. That doesn’t show that a scenario notices the bug it was written for. [`controls.mjs`](controls.mjs) does. It breaks one line at a time in a copy of the package and expects the scenario to fail with a particular message:

```sh
node extcheck/controls.mjs            # all of them
node extcheck/controls.mjs history    # one scenario
```

Set `PI_CLI` to choose Pi’s `cli.js`. The controls for a scenario are in `controls/NAME.mjs`. If a line has changed, its control fails until you update it.

To compare two revisions, use the same scenarios against both revisions. For example, with a throwaway directory containing the package from before `f195df6`:

```sh
pi-extcheck /path/to/old-package --scenarios "$PWD/extcheck" --scenario coordination
```

Expect the old version to miss `earlierAnswers`. A broken flow can be inconclusive (exit 2), not necessarily a timing failure (exit 1). The old viewer before `c503a5a` can show the next invocation’s answer; that race depends on frame timing.

## Slow scenarios

These run only when named. `node extcheck/slow.mjs` lists them. Use disk-backed scratch with hard links. For `stress` and `soak`, allow at least 9 GiB each of free memory and disk space. Both set an 8 GiB heap limit.

```sh
TMPDIR=/var/tmp pi-extcheck . --scenario stress
```

| Scenario | Load |
| --- | --- |
| `stress` | 1,000 agents and 240 jobs in a 4.1 GB session. |
| `soak` | Up to 112 generations of 50 agents, with earlier agents still available to resume. |
| `archive-churn-stress` | 12,000 saved sessions shared between profiles. |
| `history-branches-stress` | 50,000 exchanges (200,000 entries) before the branch point. |
| `compactions-stress` | 1,800 prior compactions, repeated native cuts in one process and a cold reopen. |
| `browser-stress` | 100 agents, a million debugger events and a 48 MiB response. |
| `computer-stress` | 100 agents, 200 connections and a 32,768-node accessibility tree. |
| `events-sustained` | Three bursts of up to 200 jobs and 20 agents each. |
| `store-sustained` | 400 rounds of Store changes. |
| `system-sustained` | 1,000 changes to the active tools. |

## In CI

Pull requests and pushes to `main` run the standard check, all scenarios not marked `slow` with `--prove`, and all controls. Daily and manual runs also check each slow scenario on its own runner, without `--prove`. A failure in one doesn’t cancel the others. An inconclusive check fails CI. Mark a scenario `slow: true` to put it in the daily and manual group. CI pins the checker’s revision in [`action.yml`](../.github/actions/pi-extcheck/action.yml).
