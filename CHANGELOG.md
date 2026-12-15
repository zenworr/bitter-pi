# Changelog

## [0.1.0]

First Git release. One Pi package with six independently selectable entries:

- **History** exposes the current branch as temporary JSONL, including messages and tool results from before compaction.
- **Checkpoints** adds provider-native compaction and on-demand text handoffs. Background requests consume provider quota.
- **Agents** adds Markdown profiles, structured run controls and parent/child history access.
- **Jobs** runs background Bash commands and wakes Pi once on exit or a tool result.
- **Archive** reads conversation text across Pi, Codex, Claude Code and OpenCode, with local session details on request.
- **Store** lists committed Code Mode keys and sizes on the active branch.

The unfiltered package enables all six. [Migration and rollback](docs/migration.md) covers standalone registrations, legacy profile selectors and existing Archive paths.
