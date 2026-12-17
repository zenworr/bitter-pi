# Session and subagent accounting: design and review notes

This was the review plan for the original Session extension and the accompanying change to Agents. It records the decisions and measurements from that work. For current behavior, see [Session](context.md#session) and [Agents](agents.md#usage-and-cost). The [performance tests](../benchmarks/README.md#session-snapshots) have since been rerun on the full package.

## Why the changes went together

To estimate the cost of a Pi session, we needed to include work the model had delegated. Recording a charge after every subagent response made the parent session grow with every turn. Adding up each agent’s lifetime total instead would count earlier work again on resume and double-count nested agents.

We kept lifetime totals for inspection and recorded only the new work in the parent session. Session reads the usage records Pi already has, so it works without Agents installed.

Both changes had to work on Pi 1.10 and Node 24 using public Pi interfaces and Pi’s schema tools. The design ruled out new dependencies, external services, private imports and assumptions about the terminal or process manager. Installing Session alone shouldn’t trigger inference, polling, timers, prompts or a scan of session history.

## What Agents records

With `reportUsage` enabled by default, each invocation writes its own usage when it ends. The parent gets one `kind: 'subagent'` entry per provider and model with recorded usage. Use the actual response model when available. Count input, output, cache reads and writes, and costs. Nested agents report their own charges separately.

The same rules apply to successful runs, cancellations, stops, timeouts and errors. A late save, a second save or a resume must never charge for a response twice. Don’t write empty charges or backfill old sessions. Disabling reporting globally or for a project affects only the parent’s statistics. It leaves live counters and results available.

`agent_result` exposes two totals in structured output. `ownUsage` covers that agent, and `usage` includes its descendants. Both should survive normal saves, reloads and resumes. Older records can lack these fields. The parent’s context and message count must stay unchanged, and the Session response shouldn’t grow with the number of agents.

### Timing and branch changes

The charge belongs to the branch that launched the agent. Pi can append only to the active branch, so Agents holds charges in memory until the user returns. Reloading or exiting first loses those charges. An abrupt exit may also lose usage for work still in progress.

Pi dates a charge at completion. If a new user message arrives while the agent is working, the whole charge can appear after that message even though some of the work happened earlier.

## What `session({})` returns

Session registers independently as the seventh extension. The read-only tool works directly and in Code Mode. Its text and structured output contain the same JSON, with `null` for unavailable values. The response omits historical messages and per-agent or per-compaction lists.

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id` and `thinking`. |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds`, `lastUserInputAt` and `sinceUserInputSeconds`. |
| `context` | `used`, `window`, `remaining`, `autoCompaction`, `threshold` and `reserve` for the active model. |
| `compactions` | Branch count and `last`, which contains `timestamp` and `tokensBefore` when available. |
| `usage` | `lastInference`, `sinceInput` and `session`. Each usage record contains `input`, `output`, `cacheRead`, `cacheWrite` and `costUsd`. |

Use Pi’s effective model settings. The automatic compaction threshold is the window minus the reserve. Pi triggers compaction strictly above this threshold. When disabled, the threshold is `null`. Immediately after compaction, don’t substitute an older context estimate if the current one is missing.

`lastInference` refers to the latest assistant response on this branch. `sinceInput` starts after the latest user-role message on the branch and is `null` if there isn’t one. An extension can supply such a message. Tool results and custom continuation messages don’t count. `session` covers the whole file, including abandoned branches.

The latter two totals separate `direct` usage from `subagents` when recorded. Count each assistant response, tool result, compaction, branch summary and standalone usage entry once. These numbers come from Pi’s records. They can’t establish a provider’s actual bill or quota, even if the recorded cost is zero.

## Why `compact` runs on its own

Pi’s manual compaction aborts the active run and waits for it to become idle. Waiting for compaction inside an executing tool would leave each side waiting for the other. The tool therefore ends its turn and defers the request until Pi settles. It rejects mixed tool batches, Code Mode calls and conflicting requests.

`compact({ instructions })` uses Pi’s normal compaction process. Instructions are optional and select a text summary when Checkpoints is installed. On success or failure, a guarded Pi command delivers one custom message after queued work. The original prompt waits for that continuation to finish. Cancellation, intervening input, navigation, session replacement or shutdown must not launch stale work.

The extension adds no retry loop, durable pending state, synthetic user message or compaction policy. Restart, reload, reasoning controls, checkpoint diagnostics and monitoring were outside the scope of this change.

## Review and validation record

We checked real Pi session statistics and parent context across nested runs, opt-outs, delayed writes, cancellations, errors, repeat saves, reloads and older records. Snapshot tests covered branching, model switches, missing usage and multiple compactions.

Lifecycle tests used the SDK, print mode and RPC, with and without Checkpoints. They covered automatic compaction during a request, short histories, delayed child replies, repeated compactions, new prompts at compaction end, unrelated commands and session replacement. The independent review closed all six initial findings.

At the time of review, `npm run check` passed on Pi 1.10.0 and Node 24.22.3 with 314 Node tests, 267 Vitest tests, type checking and offline evals. Shorter tool names reduced the added declarations from 13,860 to 13,644 bytes, still above the 11 KiB review threshold. The change added no extra history scans on idle turns. Invocations of 1, 10 and 100 responses produced one charge each and 1,709, 1,727 and 1,736 bytes of parent records respectively.

### Original snapshot measurements

The table compares the first implementation with a single reverse scan using fixed counters. Times are medians in milliseconds. Both versions include Pi’s context query. The fourth column times that query on its own.

| Entries | Before | After | Pi context alone (after) | Output bytes |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 0.19 | 0.16 | 0.02 | 747 |
| 1,000 | 1.18 | 0.59 | 0.33 | 922 |
| 32,000 | 39.00 | 21.14 | 16.83 | 946 |
| 100,000 | 108.39 | 52.15 | 45.12 | 934 |
| 1,000,000 | 1,714.42 | 1,054.40 | 939.85 | 940 |

At one million entries, Pi’s context query alone took about 940 ms of the 1,054 ms total. Caching the remaining accounting work would have added invalidation rules while leaving most of the cost in place. We kept the scan. The response stays small even as the time to inspect the session grows.
