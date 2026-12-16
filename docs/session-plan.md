# Session and Agents — implementation and review contract

Scope approved before implementation. This is the checklist for the independent final review and benchmarks. Target Pi 1.10+, Node 24+, using public Pi interfaces and existing Pi-provided schema tooling only. No private imports, Pi changes, external services, added dependencies, terminal/process-manager assumptions or coupling between extensions. No additional inference, polling, prompts, startup history scans or accounting infrastructure simply for installing Session. No judgment, thresholds of our own, unsolicited diagnostics, timers, or automatic compaction policy. No changes to user's live settings or distribution as part of this work.

## A. Agents (separate commit)

- Default `reportUsage` to true with existing global/project opt-out. Continue tracking live own usage and usage inclusive of descendants in memory, and emitting the existing live events. The setting affects parent Pi accounting only. Never put charges in model-facing transcript, tool result usage, or context.
- Replace per-response `appendUsage` with one `kind: 'subagent'` entry per invocation with recorded usage, per provider/model if necessary. Include input/output/cache read/write and costs. Commit only **own** deltas, including nested agents separately, not child-inclusive or cumulative totals. Use actual response identity where available. Record on every terminal outcome including cooperative aborts, stop, timeout and failure; never double count on resume, late completion, or repeat saves. No invented zero charges. Never post to the wrong session/branch. In-flight usage may be lost on abrupt exit. Timing is completion, not the original inference; crossing an input boundary attributes the entire charge to completion. No retroactive backfill.
- Expose `ownUsage` beside `usage` in structured Agent controls; keep human-readable results compact. Mention both in `get_subagent_result`. Preserve lifetime totals through normal saves, reloads and resumes; accept legacy records with absent usage. No per-agent listing in Session, no per-inference bookkeeping on disk. Keep existing run counters independent.
- Test real Pi stats and unchanged parent context/message count, opt-out, cancellation/error/limits, delayed flush, repeated use, nesting, reload, old records and structured output. Check session growth vs number of invocations, not turns.

## B. Session (separate commit)

Register a seventh independent, filterable extension with two tools, documented in package README. Use clear short descriptions, no extra system-prompt guidelines.

### `session_info({})` — read only, direct and Code Mode

Read current model and effort, time, context and recorded usage. Include cache and estimated costs for the last response, since the last input message and across the session. Unknowns null. Return equivalent compact JSON text and structured data, no inputs or large arrays:

- `model: {provider,id,thinking}`; `time: {utc,local,timezone,sessionStartedAt,sessionDurationSeconds,lastUserInputAt,sinceUserInputSeconds}`. ISO UTC and local including offset; durations elapsed seconds. Latest recorded user-role message on current branch is the boundary, not a claim about human provenance. Custom continuation and tool messages are not input.
- `context: {used,window,remaining,autoCompaction,threshold,reserve}` using Pi's actual usage and effective model-specific settings. Threshold is window minus reserve, triggered strictly above, null if disabled. Don't substitute previous usage after compaction. `compactions: {count,last}` on branch, `last: {timestamp,tokensBefore}` or null. No history array.
- `usage: {lastInference,sinceInput,session}`. Last inference = latest assistant response on branch (or null); `sinceInput` = active branch after last input (null without boundary); `session` = whole physical session including abandoned branches. Both totals contain `direct` and optional `subagents` (only when recorded). Each usage object: `{input,output,cacheRead,cacheWrite,costUsd}`. Count Pi-recorded assistant, tool-result, compaction, branch-summary and standalone usage once, separate standalone subagent charges. Unavailable values null; recorded zero is not proof of free inference. No provider billing, quotas or Agent dependency. Do not retain or serialize historical payloads. Validate old and missing fields, multiple compactions, branching, model switches and missing context.

### `session_compact({instructions?: string})` — direct model-only, standalone

Request Pi compaction and continue once after success **or failure**, except user cancellation. Explain that the call is standalone and ends the current turn, and that optional instructions select text summarization under Bitter Pi Checkpoints. Omit custom instructions by default. Use Pi's normal mechanisms, never summarize independently. No retries beyond Pi's own, synthetic user messages, automatic loops, timers or extra handoff prompts.

- Feasibility gate: verify with actual Pi lifecycle, not only mocks. Never await manual compaction inside tool execution: it aborts and waits for idle. Investigate terminating the standalone tool batch, deferring until settled and using exactly one extension-authored continuation. Reject mixed batches, nested Code Mode use and conflicting requests. Handle intervening auto-compaction, user input, cancellation, failure/short history, navigation/session replacement and shutdown without duplicate, stale or runaway continuation. No durable pending markers. Prove behavior on actual Pi with and without Checkpoints, including headless print and RPC. If public APIs can't support the required lifecycle safely, document the blocker and discuss before shipping that capability; no host workarounds.
- Repeated requests, including after resume/branching, must not leak callbacks or charges. No reload/restart, monitoring, reasoning controls, checkpoint status or degradation notifications.

## C. Validation and performance

Parallel test authors own tests only. Main implementer owns product, package, docs and benchmark code. Review worker tests, typecheck, run repo suites and relevant headless integration tests. Independent Oracle reviews against this file before benchmarking. Resolve findings. Separate Agents/Session commits; no publish/install/restart requested.

Benchmark the simplest correct implementation before optimizing. Synthetic fresh (~10), typical (1k), long (~32k entries/112 compactions/430 agents), extreme (100k) and pathological (1M) workloads; where practical compare locally to a read-only long session without printing contents or committing private data. Measure registration/startup, first and repeated snapshot cost vs `getContextUsage`, memory/retained state and JSON bytes. Check no work proportional to session age on unused paths and bounded output independent of age. Benchmark charge persistence at high turn counts. Optimize only measured bottlenecks, then rerun and report tradeoffs; no fragile invalidation, preemptive caching or duplicate indexes. Record evidence and residual limitations.

## Review and validation record

- Oracle re-review: all six findings closed. The lifecycle tests include superseding prompts at compaction end, replacement, cancellation, delayed delegated replies with no host idle binding, consecutive compactions in print mode and an unrelated command during a continuation. A guarded Pi command dispatches the result after queued work, without inserting a user-role message. The continuation waits for the final settled run, not an intermediate idle state.
- Agents verifies actual ancestry at charge time, honors response-model attribution and token components, and holds off-branch charges by anchor rather than by child session. **Limitation:** Pi only appends to the active branch. Parked charges are lost on reload/exit before returning to that branch; no side database or automatic navigation was added.
- Pi 1.10.0, Node 24.22.3: `npm run check` passed (298 Node tests, 253 Vitest tests, typecheck and offline evals). The final tool and parameter wording adds 12854 declaration bytes over core on both fresh and restored sessions (up from 10,972). This triggers the 11 KiB review warning. Most growth is in Agents and Jobs, including distinctions between receiving and reading results, job and watch deadlines, and shared and independent read positions. Tool exposure is unchanged. No new idle history passes. The delegate benchmark recorded exactly one usage entry at 1, 10 and 100 responses, with 1,709 / 1,727 / 1,736 total serialized parent bytes including lifecycle records.
- Median milliseconds for `session_info` on synthetic fixtures, before and after the single reverse scan and fixed counters. Includes Pi's own context query. Reproduce via [benchmarks](../benchmarks/README.md#session-snapshots); timings are descriptive, not CI gates.

| Entries | Before | After | Pi context alone (after) | Output bytes |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 0.19 | 0.16 | 0.02 | 747 |
| 1,000 | 1.18 | 0.59 | 0.33 | 922 |
| 32,000 | 39.00 | 21.14 | 16.83 | 946 |
| 100,000 | 108.39 | 52.15 | 45.12 | 934 |
| 1,000,000 | 1,714.42 | 1,054.40 | 939.85 | 940 |

Pi's context projection dominates the large workloads. Avoid caching historical state: that would add invalidation and maintenance costs without removing this dominant term. The response is bounded, not the time to inspect an arbitrarily large session.
