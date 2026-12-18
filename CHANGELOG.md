# Changelog

## [0.11.0]

- To search [agent answers](docs/agents.md#searching-a-batch-of-answers) or [job listings](docs/jobs.md#finding-jobs), call `agent_result({})` or `job_list({})`. Both return `{ path, count }` for a read-only file with one JSON object per line. `job_list` takes no arguments. For inline answers, pass an ID, handle or array to `agent_result`. For a job’s output, call `job_read` with its ID.
- `/agents` lists live and saved runs on the current branch. Tool counts and usage totals include work from earlier runs of the same agent.
- The model requests compaction with `compact({})`. Only you can supply summary instructions, with `/compact <instructions>`. [History](docs/context.md#history) marks where Pi compacted the conversation without including summaries or provider data.
- The terminal shows elapsed times in days, hours, minutes and seconds. Expand a [Session](docs/context.md#session) result to inspect direct and delegated usage.

## [0.10.0]

- [Jobs](docs/jobs.md) runs Bash commands and JavaScript programs in the background. With Code Mode active, `job_run({ code })` can call Pi tools and MCP servers, wait with `tools.sleep` and request one exit notification. The script runs without a model request for each step.
- Jobs belong to the current branch and can outlive their creator. Notifications go to the nearest agent still running. Explicitly stopping a job or agent also stops its descendants.
- JavaScript jobs can launch [subagents](docs/agents.md) within the creator’s profile and depth limits. When the program ends, its queued and running subagents stop.
- The [Code Mode worker limit](docs/jobs.md#code-mode-workers) covers the parent, the configured agent capacity and each running JavaScript job. An explicit `PI_CODEMODE_MAX_WORKERS` takes precedence.

## [0.9.0]

- [System](README.md#system) replaces Pi’s default instructions with a description of the agent’s capabilities. It keeps Pi’s documentation index, project instructions, skills and tool constraints. Unlike Pi’s default prompt, it doesn’t prescribe which tool to use for file operations or how concise replies should be. An explicit system prompt still takes precedence.
- The full package enables System on upgrade. To keep Pi’s original prompt, disable `extensions/system.ts` in `pi config` and run `/reload`. If you select extensions individually, add that path to enable System.
- Native OpenAI and Codex compactions keep the same History reminder as the preceding request, even after repeated compactions. A user message with identical text stays intact.
- The [performance report](benchmarks/README.md) covers editing, rendering, concurrent agents and jobs, and the requests Pi sends before and after compaction.

## [0.8.0]

### Upgrading

- The shorter tool names have no aliases. Update tool lists, exclusions and Code Mode scripts to use `agent`, `agent_*`, `parent_history`, `job_*`, `history` and `archive`. Check your Archive exclusions before enabling cross-project search. The [exclusion file and snapshot locations](docs/archive.md) haven’t changed.
- If you select extensions individually, add `extensions/session.ts` to enable the new [Session tools](docs/context.md#session). `session` reports context and usage. `compact` asks Pi to compact and then continue once.
- Agents now reports subagent usage to Pi by default. Your session totals may increase, but the charges don’t take up model context. Set `reportUsage: false` to opt out.
- Jobs uses one ID for a command and its exit notification. Use `job_watch({ id, enabled })` to change the notification and `/jobs retry` to retry delivery. Separate watch records, tool polling, jq filters and shared read positions are gone.
- This release drops automatic worktrees, grouped waits, turn limits, profile fallback, package discovery, custom selectors, cache overrides, direct mentions, configuration editors and the agent control RPC. It also removes support for obsolete checkpoint formats and the old excerpt importer.

### Agents and Jobs

- The redesigned `/agents` and `/jobs` menus include a read-only conversation viewer for subagents and an output viewer for jobs. Direct tool calls have expandable summaries. Wait limits and process deadlines update on existing redraws.
- Agents reads local Markdown profiles and respects Pi’s project trust settings. It supplies `general-purpose` only when there are no profile files. Runs share one concurrency limit. Each top-level run has one handle, and model selection uses exact provider/model IDs.
- Each agent reports its own usage once per invocation and provider/model at completion, including tool and compaction charges. Saved totals distinguish the agent’s work from its descendants’ work. Idle subagents no longer warm the cache, and older cache-warming entries don’t prevent resuming a session.
- Job readers have independent cursors. Exit notifications include up to 4 KiB per job. A failed launch has no exit code. Pi stops detached process groups on normal exit.

### Compaction and Archive

- Checkpoints waits for Pi to request compaction. It no longer prepares checkpoints in advance or reconstructs history automatically. If a provider rejects an encrypted checkpoint and there’s no usable text summary, the request stops.
- Explicit summary instructions survive a simultaneous automatic compaction. Checkpoints handles streamed Anthropic compaction blocks and usage reported separately for compaction.
- Archive counts the last row of a peer snapshot even if the file lacks a final newline.

## [0.7.3]

- Fixed avoidable prompt-cache misses during native Claude compaction ([#1](https://github.com/zenworr/bitter-pi/issues/1)). Requests now preserve tool order, strict schemas, Code Mode visibility and loadout descriptions. Later compactions include the same History reminder as chat when enabled.

## [0.7.2]

- Clarified how agents delegate, resume, share context and wait for results. Removed ambiguous extension labels from profiles.
- Documented notification delivery, polling, pagination and output cursors alongside their parameters. Explained where to find an Archive session ID, what History includes and how Code Mode storage persists.

## [0.7.1]

- Compact Jobs cards and agent notifications reuse their last rendered width until the component changes or the terminal resizes.
- Removed duplicate tool lists and shortened descriptions.

## [0.7.0]

- Checkpoints can handle renamed or removed tools and schema changes without rewriting saved sessions or signed blocks.
- This version could recover a rejected checkpoint from saved text or a new summary of the original branch. It reused the recovered text on resume. The selected model could receive earlier branch history during recovery. See the [0.7.0 migration notes](https://github.com/zenworr/bitter-pi/blob/v0.7.0/docs/migration.md).

## [0.6.0]

- Agents, jobs and watches began sharing the area above the editor and a single clock. An exit watch appeared on the same row as its job.
- Collapsed Jobs cards show the outcome, size and duration. Expanding one reveals the original arguments and results. Agent completions show counts for the current invocation when available.
- `background_read` gained status-only and incremental views.

## [0.5.0]

- The panel above the editor showed up to four agents with titles, turn and tool counts, the agent’s own tokens, context usage and elapsed time. Narrow terminals used shorter columns. The duplicate active count disappeared while the panel was visible.
- Resuming reset the display counters without changing saved usage or results. After compaction the context reading stayed blank until the next response.
- Agent and background notifications gained themed status symbols.

## [0.4.2]

- Tool names moved to `/agents` so they no longer flashed in the activity panel or triggered redraws. On narrow screens, elapsed time took priority over a long alias.
- A single clock kept timers current while the parent was idle and stopped when no timers were visible.

## [0.4.1]

- Added an optional History comparison in which the model decides whether to look up earlier messages. Scoring checks the answer regardless of how the model found it.
- Added six longer tests of conversation handoffs. Scoring distinguishes uncertainty from a contradictory yes/no answer.
- Clarified how Archive distinguishes child sessions from ordinary forks.

## [0.4.0]

- Removed Receipts and its automatic Code Mode annotations. Offline profiling remained available.
- Agents began using exact model IDs and the profile author’s description. Unknown profiles failed by default, and `general-purpose` became the only built-in profile. Removed automatic profile memory injection, cache-warming overrides and merge advice.
- A turn limit no longer forced another model request after a final answer. Extra turns required explicit opt-in.
- Archive began excluding Claude messages marked as agent messages after a session preamble. Existing caches rebuilt on first use.
- Top-level and nested completions adopted the same JSONL format. Short results arrived in full and larger ones remained available by ID. An empty final answer no longer caused earlier progress text to appear as the result.

## [0.3.0]

- Receipts added nested errors, cancellations and the slowest call in a slow batch to the Code Mode header. Full installations enabled it by default. Selective installations could add `extensions/receipts.ts`.
- Jobs switched to a fixed-size buffer instead of copying the entire output tail on every write.
- Archive skipped unnecessary JSON parsing when checking fork titles, including escaped `session_info` names.
- Added a local session timing report and a two-turn offline test. CI began checking tool declaration growth and message sizes in the new test.

## [0.2.0]

- Busy agents and their children could receive job notifications as soon as the current tools finished. Delivery preserved user steering, avoided duplicate notices and left aborted runs stopped.
- Jobs began refreshing its private Node helpers on Pi reload.
- Agents gained a panel that adapts to terminal width and expandable completion notices. The menu and child runtime loaded on demand.
- Archive began checking the files it actually opened for exclusions and peer snapshots.

## [0.1.0]

The first release included six independently selectable extensions:

- History exposed the current branch as temporary JSONL, including messages and tool results from before compaction.
- Checkpoints supported native provider compaction and text summaries for switching models. Background requests used provider quota.
- Agents supported Markdown profiles, run controls and access to parent and child conversations.
- Jobs ran Bash commands in the background and could wake Pi once on exit or a tool result.
- Archive read conversations from Pi, Codex, Claude Code and OpenCode, with local session details on request.
- Store listed saved Code Mode keys and their sizes on the active branch.
