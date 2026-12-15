# Changelog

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

The unfiltered package enables all six. [Migration and rollback](docs/migration.md) covers standalone registrations, legacy profile selectors and existing Archive paths.
