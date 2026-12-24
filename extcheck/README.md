# Checking Bitter Pi in a terminal

Run [pi-extcheck](https://github.com/zenworr/pi-extcheck) from the root of this checkout on Linux with Pi 1.11, Node 24 and user namespaces enabled. The scenarios use the checker’s `t.session` API (tested with pi-extcheck 0.1.0). They run the package with synthetic data, not your sessions, browser or model subscriptions.

```sh
pi-extcheck . --list
pi-extcheck . --scenario conversation --prove
pi-extcheck .                         # standard check and all but stress
```

The standard check doesn’t drive Bitter’s commands. Its “Not tested” list describes that part of the run only. The scenarios below exercise real extensions together; they don’t isolate the cost of loading each one.

| Scenario | What to look for |
| --- | --- |
| `conversation` | First preview and message navigation in `/agents` with 16 vs 128 read results. New results follow at the end but not when paused. After a resize and a resume, the first viewer still ends at its own answer. |
| `coordination` | An idle wake delivers a report and a later acknowledgment. The parent can collect both, restart Pi, resume the same child and collect its new result without a duplicate wake. |
| `lifecycle` | Observe nested quiet agents through a companion extension. Match starts and ends to real receipts, check idle, reload and resume the same ID into a provider failure. Check pending delivery and exactly one wake. |
| `activity` | Compare job change events with live status queries while a real Bash job runs, finishes with a pending notice and wakes its idle parent. |
| `discovery` | Load a root-only display hook alongside a normal extension. Launch a JavaScript job, an agent and its worker before and after reload. Only the neighbor may run in children. |
| `jobs` | Scroll and resume a paused `/jobs` log with 128 vs 16,384 rows. Check live progress, resize, stop confirmation, writer exit, exact preview and full log, then cleanup. |
| `history` | A real cut drops earlier evidence from the model request but not from the export. Verify call/result links, edits, branch selection, incremental reuse and separate script/run lifetimes. |
| `archive` | Search synthetic Pi, Claude Code, Codex and OpenCode sessions plus a peer snapshot. Check exclusions, local detail, edit invalidation, snapshot stability and cleanup. |
| `session` | Account for a sibling branch, direct and delegated usage, one `compact` continuation and a cold restart. |
| `checkpoints` | Use Pi’s Responses serializer and a scripted HTTP stream to check native compaction, replay, a model switch and reuse of the text handoff. No live request. |
| `store` | Check Code Mode visibility, branch isolation, exact key sizes, updates, deletion and restart. |
| `system` | Inspect actual provider requests as tools change. Check prompt overrides, project instructions, Browser exposure and reloads. |
| `browser` | Use a scripted Unix peer to check offline references, concurrent out-of-order replies, UTF-8 files, event order, disconnect, reconnect and cleanup. No Chromium session. |
| `agents` | Compare 6 vs 60 concurrent agents plus jobs. Verify replies, files, cancellation, input and an unrelated edit while measuring the main chat before, during and after the work. |

Only `conversation`, `jobs`, `agents` and `stress` measure latency. Run them on a quiet host. The checker judges limits across rounds; a single visible stall can exceed a limit even if the run passes. Inspect the longest blocks as well as typical delays. For the larger terminal benchmarks and real platform requirements see [Performance](../benchmarks/README.md).

`--prove` removes the whole package and, where applicable, drops measured keys and delays redraws. For a regression check, use the same scenarios against both revisions. For example, with a throwaway directory containing the package from before `f195df6`:

```sh
pi-extcheck /path/to/old-package --scenarios "$PWD/extcheck" --scenario coordination
```

Expect the old version to miss `earlierAnswers`. A broken flow can be inconclusive (exit 2), not necessarily a timing failure (exit 1). The old viewer before `c503a5a` can show the next invocation’s answer; that race depends on frame timing.

`stress` is opt-in. It uses 1,000 agents and 240 jobs with a 4.1 GB session and an 8 GiB heap. Check memory, descriptor limits and disk space first; use a suitable host and disk-backed scratch, e.g. `TMPDIR=/var/tmp pi-extcheck . --scenario stress`.
