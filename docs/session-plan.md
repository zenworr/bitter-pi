# Session and subagent accounting: design and review notes

For current behavior and timings, see [Session](context.md#session), [Agents](agents.md#usage-and-cost) and the [performance tests](../benchmarks/README.md#session-snapshots).

## JavaScript jobs

At job completion the main session records reported tool and explicit model usage as `kind: 'job'` on the originating branch, grouped by provider and model. Session includes it in `direct`. Standalone usage entries retain their provider and model. Tool results, including combined Code Mode usage, carry no reliable model identity, so those fields stay empty. The scripted driver has no charge. Agents launched from jobs report their own usage through the same path as other agents.

## Why record usage at completion?

To estimate the cost of a Pi session, we needed to include work the model had delegated. Recording a charge after every subagent response made the parent session grow with every turn. Adding up each agent’s lifetime total instead would count earlier work again on resume and double-count nested agents.

We kept lifetime totals for inspection and recorded only the new work in the parent session. Session reads the usage records Pi already has, so it works without Agents installed.

## What Agents records

With `reportUsage` enabled by default, each invocation writes its own usage when it ends. The parent gets one `kind: 'subagent'` entry per provider and model with recorded usage. Use the actual response model when available. Count input, output, cache reads and writes, and costs. Nested agents report their own charges separately.

The same rules apply to successful runs, cancellations, stops, timeouts and errors. A late save, a second save or a resume must never charge for a response twice. Don’t write empty charges or backfill old sessions. Disabling reporting globally or for a project affects only the parent’s statistics. It leaves live counters and results available.

`agent_result` exposes two totals in structured output. `ownUsage` covers that agent, and `usage` includes its descendants. Both should survive normal saves, reloads and resumes. Older records can lack these fields. The parent’s context and message count must stay unchanged, and the Session response shouldn’t grow with the number of agents.

### Timing and branch changes

The charge belongs to the branch that launched the agent. Pi can append only to the active branch, so Agents holds charges in memory until the user returns. Reloading or exiting first loses those charges. An abrupt exit may also lose usage for work still in progress.

Pi dates a charge at completion. If a new user message arrives while the agent is working, the whole charge can appear after that message even though some of the work happened earlier.

## What `session({})` returns

The snapshot stays small by reporting totals and the most recent compaction. Unavailable values are `null`.

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id` and `thinking`. |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds`, `lastUserInputAt` and `sinceUserInputSeconds`. |
| `context` | `used`, `window`, `remaining`, `autoCompaction`, `threshold` and `reserve` for the active model. |
| `compactions` | Branch count and `last`, which contains `timestamp` and `tokensBefore` when available. |
| `usage` | `lastInference`, `sinceInput` and `session`. Each usage record contains `input`, `output`, `cacheRead`, `cacheWrite` and `costUsd`. |

The automatic compaction threshold is the model’s context window minus the reserve. Pi triggers compaction strictly above this threshold. When disabled, the threshold is `null`. Immediately after compaction, don’t substitute an older context estimate if the current one is missing.

`lastInference` refers to the latest assistant response on this branch. `sinceInput` starts after the latest user-role message on the branch and is `null` if there isn’t one. An extension can supply such a message. Tool results and custom continuation messages don’t count. `session` covers the whole file, including abandoned branches.

The latter two totals separate `direct` usage from `subagents` when recorded. Count each assistant response, tool result, compaction, branch summary and standalone usage entry once.

## Why `compact` runs on its own

Pi’s manual compaction aborts the active run and waits for it to become idle. Waiting for compaction inside an executing tool would leave each side waiting for the other. The tool therefore ends its turn and defers the request until Pi settles. It rejects mixed tool batches, Code Mode calls and conflicting requests.

`compact({})` requests normal compaction without instructions. Checkpoints uses the native format when available. Users can request a text summary with `/compact <instructions>`. On success or failure, a guarded Pi command delivers one custom message after queued work. The original prompt waits for that continuation to finish. Cancellation, intervening input, navigation, session replacement or shutdown must not launch stale work.

## Review and validation record

We checked real Pi session statistics and parent context across nested runs, opt-outs, delayed writes, cancellations, errors, repeat saves, reloads and older records. Snapshot tests covered branching, model switches, missing usage and multiple compactions.

Lifecycle tests used the SDK, print mode and RPC, with and without Checkpoints. They covered automatic compaction during a request, short histories, delayed child replies, repeated compactions, new prompts at compaction end, unrelated commands and session replacement.

On Pi 1.10.0 and Node 24.22.3, invocations of 1, 10 and 100 responses produced one charge each and 1,709, 1,727 and 1,736 bytes of parent records respectively.

### Snapshot costs

Session uses a single reverse scan and fixed counters. In the [one-million-entry test](../benchmarks/README.md#session-snapshots), Pi’s context query alone took about 917 ms, compared with 998 ms for the full snapshot. Caching the counters would leave most of the cost in place.
