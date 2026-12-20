# Archive

Archive searches conversations saved by Pi, Claude Code, Codex and OpenCode across projects on the same machine. For the current Pi branch, use [History](context.md#history).

## Privacy

Archive builds its search files locally. Text the model reads can go to the current model provider, even if the original conversation used another provider. [Exclude private sessions](#exclusions) before the first search or export. To disable cross-project search, omit `extensions/archive.ts` from your [extension selection](../README.md#installing-individual-extensions).

## Searching conversations

| Call | Contents |
| --- | --- |
| `archive()` | User and assistant messages across sessions, with `session`, `source`, `timestamp` and `role`. |
| `archive({ session })` | One session, including tool calls, results and Pi compaction markers on the original machine. |

Both calls return `{ path, count }`. `path` points to a read-only JSONL file and `count` is its row count. The path expires at the end of the run.

Search the first file locally, then pass the full `session` field (`host:source:id`) from a matching row to `archive({ session })`. Detailed tool records are available only on the machine that recorded them.

## Data locations

| Application | Default location | Override |
| --- | --- | --- |
| Pi | `~/.pi/agent/sessions/` | `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `~/.codex/sessions/` | `$CODEX_HOME/sessions/` |
| Claude Code | `~/.claude/projects/` | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `~/.local/share/opencode/opencode.db` | `$XDG_DATA_HOME/opencode/opencode.db` |

Archive stores its cache in `~/.cache/pi-global-memory/`, or `$XDG_CACHE_HOME/pi-global-memory/` if set.

## Exclusions

Create `~/.config/pi-global-memory/exclude.json` or, if set, `$XDG_CONFIG_HOME/pi-global-memory/exclude.json`:

```json
{
  "sessions": ["pi:SESSION_ID", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

- `sessions` uses `source:id` **without the host**. Replace `SESSION_ID` with the actual ID. Valid sources are `pi`, `codex`, `claude` and `opencode`.
- `labels` matches a whole Pi session name or OpenCode title, ignoring case and surrounding whitespace. Use IDs for untitled sessions or sessions you might rename.

Archive skips recognized subagent sessions. Detection relies partly on naming conventions. Review exports before sharing them.

## Importing conversations from another machine

Archive can include a copy of another machine’s message text. Only the source machine’s exclusions apply to the copy.

1. On the source machine, run `node src/archive/export.mjs` from the Bitter Pi checkout.
2. Review `local.jsonl` in the cache directory. It contains message text without detailed tool records.
3. Transfer `local.jsonl` over a trusted channel to a private temporary file in the receiving cache directory. Rename it to `peer.jsonl` when the transfer finishes.

The next `archive()` call includes the copied text. Transfer only `local.jsonl`, not the combined `global.jsonl`. After deleting or excluding a session, regenerate the source file and replace or remove any copies.

To omit an application from a single export, point its data directory at an empty directory for that command, for example `CODEX_HOME=/path/to/empty node src/archive/export.mjs`. Subsequent local searches use the normal data locations.
