# Changelog

## Unreleased

- Redesign `/agents` and `/jobs`, add a read-only conversation viewer and show bounded, expandable summaries for direct tool calls. Show wait limits and process deadlines without extra timers.

- Shorten tool names without aliases. Update tool lists, exclusions and Code Mode scripts to use `agent`, `agent_*`, `parent_history`, `job_*`, `history` and `archive`. Use `/jobs` and `/jobs retry`.
- Add the independent Session extension. Read a bounded snapshot with `session` or request Pi compaction and a single continuation with `compact`. Existing explicit extension filters must opt in.
- Agents now defaults to `reportUsage: true`. Record own usage once per invocation and provider/model at completion rather than after every response. Parent session totals may increase; model context does not. Set `reportUsage: false` to opt out. Saved agents retain both direct and descendant-inclusive totals.
- Preserve explicit summary instructions when a compaction request coincides with Pi's automatic threshold. Handle streamed Anthropic compaction blocks and separately reported compaction usage.
- Stop idle cache warming for finished subagents, accept historical cache-warming entries on resume and include recorded compaction and tool usage in delegation totals.
- Simplify Agents to local Markdown profiles and one shared concurrency limit. Provide `general-purpose` only without custom files. Use one handle per top-level run and exact provider/model IDs. Respect Pi project trust.
- Remove automatic worktrees, grouped joins, turn caps, profile fallback, package discovery, custom selectors, cache overrides, direct mentions, configuration editors and the control RPC.
- Jobs now uses one ID for the process and its notification. Toggle it with `job_watch({ id, enabled })`. Remove tool polling, jq, separate watch records and shared read positions. Keep independent cursors and limit exit notifications to 4 KiB per job.
- Compact only on demand. Remove speculative compaction and automatic history reconstruction. A rejected encrypted checkpoint without usable text stops the request.
- Remove old tool-name translations, obsolete checkpoint formats and fallback excerpt ingestion. Check tool exclusions before enabling cross-project Archive. Preserve [Archive exclusion and snapshot settings](docs/archive.md).
- Stop detached job groups on normal host exit, report no exit code for failed starts, and count the last peer archive row even without a trailing newline.

## [0.7.3]

- Fix avoidable prompt-cache misses in native Claude compaction ([#1](https://github.com/zenworr/bitter-pi/issues/1)). Preserve the session's tool order, strict schemas, Code Mode visibility and loadout descriptions. Repeat cuts now include the same History reminder as chat when active.
- Check the serialized Anthropic request against the matching chat prefix for automatic and manual compaction. No settings changes or session conversion required.

## [0.7.2]

- Clarify delegation, resuming, inherited context and waiting for results. Omit ambiguous extension labels from agent profiles.
- Describe background notifications, polling, pagination and output cursors alongside their parameters.
- Explain where to get an optional archive session ID, what history includes and how Code Mode storage persists. No tool behavior changes.

## [0.7.1]

- Reuse the last rendered width of compact Jobs cards and agent notifications. Resizing or invalidating the component refreshes the line.
- Remove duplicate tool-list snippets and shorten tool descriptions. No changes to tool availability, arguments, results or Code Mode access.

## [0.7.0]

- Checkpoints tolerate tool removal, schema changes and renames without changing saved sessions or signed blocks.
- Recover a rejected checkpoint using saved text or a bounded summary of the original branch. Reuse recovered text on resume. The selected model can receive earlier branch history during recovery; see [migration notes](docs/migration.md).

## [0.6.0]

- Agents, jobs and watches share a bounded activity area above the editor. An exit watch annotates its job instead of taking another row. The terminal uses a single clock and existing state notifications.
- Jobs cards collapse to labeled outcomes, sizes and durations. Expand for original arguments and evidence. Agent completions show per-invocation counts when available.
- Add optional status-only and incremental views to background_read. Existing reads, explicit byte cursors, waits and wake delivery keep their previous semantics.

## [0.5.0]

- Show up to four agents above the editor, with aligned titles, turn and tool counts, own tokens, last context percentage and elapsed time. Narrow terminals use compact columns. Remove the duplicate active count while the roster is visible.
- Reset display counters on resume, without changing result or saved usage accounting. Context is unknown after compaction until a fresh response arrives.
- Lead agent and background notifications with themed outcome symbols. Keep the underlying evidence and exit details unchanged.

## [0.4.2]

- Keep tool names in /agents instead of flashing them in the live roster. Prefer the elapsed time over a long alias on narrow terminals.
- Keep clocks ticking when the parent goes idle, with one shared clock only while timers are shown. Tool changes no longer request redraws.
- Document which code runs under Pi and which helpers run directly under Node.

## [0.4.1]

- Add an opt-in autonomous History comparison. Models can choose whether to read synthetic evidence. Scoring checks the answer rather than a specific sequence of calls.
- Add six longer paired handoff cases and distinguish uncertainty from contradictory yes/no answers. Keep the existing runtime prompt, checkpoint replay, History reminder and prefetch behavior.
- Clarify Archive's handling of child sessions and ordinary forks. No changes to data visibility or installed tools.

## [0.4.0]

- Remove Receipts and its automatic Code Mode annotations. Keep offline profiling.
- Agents uses exact model IDs and the authored profile description. Unknown profiles fail by default. The only built-in is `general-purpose`. Remove automatic profile memory injection, cache-warming overrides and merge advice.
- Explicit turn caps no longer force another inference after a final answer. Extra grace turns are opt-in.
- Archive excludes Claude agent-marked messages after session preambles. Existing caches rebuild on first use.
- Root and nested completions use the same JSONL records. Small results are intact; larger ones remain available by ID. An empty successful final answer no longer substitutes earlier progress.

## [0.3.0]

- Receipts annotates Code Mode's header with nested errors, cancellations and the longest call in slow batches. Filtered installs can add `extensions/receipts.ts`. Unfiltered installs load it by default.
- Jobs keeps a bounded byte ring instead of copying the whole tail on every output chunk. The file, UTF-8 cursors and read API are unchanged.
- Archive skips unnecessary JSON parsing when checking fork titles, including escaped `session_info` names. No cache invalidation or new workers.
- Add a local session timing report and an offline two-turn evidence evaluation. CI budgets declaration growth and evidence-task message size.

## [0.2.0]

- Jobs steer busy agents and their children after the current tools, rather than waiting for the whole run to end. Preserve user steering, avoid duplicate notices and don't restart aborted work.
- Jobs refresh their private Node helpers on Pi reload. A regression test changes a Git package and reloads the same CLI and SDK processes.
- Agents show one width-aware roster and compact, expandable completion notices. Load the menu and child runtime only on demand.
- Archive verifies the actual files opened for exclusion rules and peer snapshots. Interrupted cache publication and simultaneous readers are covered by process-level tests.

## [0.1.0]

First Git release. One Pi package with six independently selectable entries:

- **History** exposes the current branch as temporary JSONL, including messages and tool results from before compaction.
- **Checkpoints** adds provider-native compaction and on-demand text handoffs. Background requests consume provider quota.
- **Agents** adds Markdown profiles, structured run controls and parent/child history access.
- **Jobs** runs background Bash commands and wakes Pi once on exit or a tool result.
- **Archive** reads conversation text across Pi, Codex, Claude Code and OpenCode, with local session details on request.
- **Store** lists committed Code Mode keys and sizes on the active branch.

The unfiltered package enables all six.
