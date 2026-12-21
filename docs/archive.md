# Archive

Archive exports searchable files of conversations saved by Pi, Claude Code, Codex and OpenCode across projects. For Pi, Archive covers all branches in a saved session. Use [History](context.md#history) for just the current branch.

## Privacy

[Exclude private sessions](#exclusions) before the first search or export. Text the model reads can go to your current model provider, even if the original conversation used another provider.

Archive keeps a [local cache](#data-locations) after temporary exports expire. Omitting `extensions/archive.ts` from your [extension selection](../README.md#loading-selected-extensions) disables Archive but does not delete the cache.

## Searching conversations

| Call | Contents |
| --- | --- |
| `archive()` | User and assistant text across sessions, with `session`, `source`, `timestamp` and `role`. |
| `archive({ session })` | One session on its original machine, including tool calls, results and Pi compaction markers. |

Both calls return `{ path, count }`. `path` points to a read-only JSONL file until the run ends. `count` is the number of rows, not conversations.

Search the file from `archive()` locally. The tool takes no search query. To inspect a match, pass the full `session` field (`host:source:id`), not the row’s `id`, to `archive({ session })`. On a receiving machine, [imported text](#importing-conversations-from-another-machine) is available only through `archive()`.

For Pi sessions, both Archive calls retain pre-compaction text but omit entries explicitly discarded or replaced by a context edit on any branch.

## Data locations

| Application | Default location | Override |
| --- | --- | --- |
| Pi | `~/.pi/agent/sessions/` | `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `~/.codex/sessions/` | `$CODEX_HOME/sessions/` |
| Claude Code | `~/.claude/projects/` | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `~/.local/share/opencode/opencode.db` | `$XDG_DATA_HOME/opencode/opencode.db` |

Archive stores its cache in `~/.cache/pi-global-memory/`, or `$XDG_CACHE_HOME/pi-global-memory/` if set. `local.jsonl` holds local conversations. With an imported `peer.jsonl`, Archive also caches the combined export in `global.jsonl`.

## Exclusions

Find the current Pi session ID with `/session`. For older sessions or other applications, use the `session` field from an existing export. Create `~/.config/pi-global-memory/exclude.json` (or `$XDG_CONFIG_HOME/pi-global-memory/exclude.json` if you set `XDG_CONFIG_HOME`):

```json
{
  "sessions": ["laptop:pi:abc", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

- For `sessions`, copy the full `session` field from a local export (`host:source:id`) or enter `source:id`. A host name must match this machine. Valid sources are `pi`, `codex`, `claude` and `opencode`.
- `labels` matches a whole Pi session name or OpenCode title, ignoring case and surrounding whitespace. Use IDs for untitled sessions or sessions you might rename.

Archive skips recognized subagents. For example, it skips Pi child sessions named `subagent-…` or `name#` followed by eight hexadecimal digits, and OpenCode child sessions with titles ending in `(@name subagent)`. Renamed or unrecognized sessions may appear in exports. Review them before sharing.

## Importing conversations from another machine

`peer.jsonl` holds one manually replaced snapshot, not a live sync. Only the source machine’s exclusions apply. The receiving machine does not filter imported conversations.

To omit an application from this export, point its data directory at an empty directory for the export command only, for example `CODEX_HOME=/path/to/empty node src/archive/export.mjs`.

1. On the source machine, run `node src/archive/export.mjs` from a Bitter Pi checkout with Node.js installed.
2. Review `local.jsonl` in the cache directory. It contains message text and metadata such as host, timestamps and working directories, but no detailed tool records. Never transfer `global.jsonl`: it can include previously imported conversations.
3. Create the receiving cache directory if needed. Transfer `local.jsonl` over a trusted channel to a private temporary file there. Rename it to `peer.jsonl` when complete so Archive never reads a partial copy.

The next `archive()` call includes the snapshot. After deleting or excluding a session, regenerate the source file and replace or remove any copies.
