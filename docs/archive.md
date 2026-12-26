# Archive

Archive exports searchable files of conversations saved by Pi, Claude Code, Codex and OpenCode across projects. For Pi, Archive covers all branches in a saved session. Use [History](context.md#history) for just the current branch.

## Privacy

[Exclude private sessions](#exclusions) before the first search or export. Text the model reads can go to your current model provider, even if the original conversation used another provider.

Archive keeps a [local cache](#data-locations) after temporary exports expire. Omitting `extensions/archive.ts` from your [extension selection](../README.md#loading-selected-extensions) disables Archive but does not delete the cache.

## Searching conversations

| Call | Contents |
| --- | --- |
| `archive()` | User and assistant text across sessions, with `session`, `source`, `timestamp`, `role` and `cwd` when available. |
| `archive({ session })` | One session on its original machine, including tool calls, results and Pi compaction markers. |

Both calls return `{ path, count }`. `path` points to a read-only JSONL file until the run ends, including across automatic retries. Changing the session tree or closing the session also expires it. `count` is the number of rows, not conversations.

Search the file from `archive()` locally. The tool takes no search query. To inspect a match, pass the full `session` field (`host:source:id`), not the row’s `id`, to `archive({ session })`. On a receiving machine, [imported text](#importing-conversations-from-another-machine) is available only through `archive()`.

If multiple visible sessions have the same key, for example when two Pi projects use the same custom ID, `archive()` includes both and `archive({ session })` reports an ambiguous ID.

For Pi sessions, both Archive calls retain pre-compaction text but omit entries explicitly discarded or replaced by a context edit on any branch. Partial replies carry `stopReason`. Only the detailed view includes empty failed or interrupted turns, their recorded errors, branch summaries and the text of visible extension messages.

For Claude Code, both views use each message’s own `cwd`, falling back to the first record’s directory when available. This also applies to tool calls and results in the detailed view.

Both views mark OpenCode reply text with `stopReason: "aborted"` when OpenCode recorded an interruption.

## Data locations

| Application | Default location | Override |
| --- | --- | --- |
| Pi | `~/.pi/agent/sessions/` | `$PI_CODING_AGENT_SESSION_DIR` or `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `~/.codex/sessions/` | `$CODEX_HOME/sessions/` |
| Claude Code | `~/.claude/projects/` | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `~/.local/share/opencode/opencode.db` | `$XDG_DATA_HOME/opencode/opencode.db` |

For local Codex conversations, Archive reads only `sessions/`. Codex’s own Archive command moves conversations to `archived_sessions/`, outside this search. Imported snapshots are unchanged.

When `PI_CODING_AGENT_SESSION_DIR` is set, Archive reads that directory instead of Pi’s default store. It includes only the JSONL files directly inside it, not in subdirectories. Archive does not detect `--session-dir` or the `sessionDir` setting; set the environment variable to the same directory to include those sessions instead of the default store.

Archive stores its cache in `~/.cache/pi-global-memory/`, or `$XDG_CACHE_HOME/pi-global-memory/` if set. `local.jsonl` holds local conversations. With an imported `peer.jsonl`, Archive also caches the combined export in `global.jsonl`. If you remove `peer.jsonl`, the next successful `archive()` call deletes `global.jsonl`.

Use absolute paths for `XDG_CONFIG_HOME` and `XDG_CACHE_HOME`. With relative paths, changing directories can bypass your exclusions or leave cached conversations in a project. Interactive Pi warns but still runs Archive.

## Exclusions

**Before your first export**, use an existing Pi session name or OpenCode title, or look up the session ID locally. For the current Pi session, run `/session`. For a [saved JSONL file](#data-locations), check its first record:

| Application | Session ID |
| --- | --- |
| Pi | `id` in the session header |
| Claude Code | `sessionId`, otherwise the filename without `.jsonl` |
| Codex | `payload.id` or `payload.session_id` in `session_meta`, otherwise the filename without `.jsonl` |

For Pi session ID `abc`, enter `pi:abc`, not `abc`. Create `~/.config/pi-global-memory/exclude.json` (or `$XDG_CONFIG_HOME/pi-global-memory/exclude.json` if you set `XDG_CONFIG_HOME`):

```json
{
  "sessions": ["laptop:pi:abc", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

- For `sessions`, copy the full `session` field from a local export (`host:source:id`) or enter `source:id`. A host name must match this machine; use `source:id` if you rename the machine or move your sessions. Valid sources are `pi`, `codex`, `claude` and `opencode`.
- `labels` matches a whole Pi session name or OpenCode title, ignoring case and surrounding whitespace. Use IDs for untitled sessions or sessions you might rename.

Each rule list must be an array of strings. Changes apply when the next export reads the rules, not to existing copies. Run `archive()` to refresh the cache. Forks have their own IDs and may contain copies of excluded text.

Exclusions don’t affect [History](context.md#history).

Archive skips recognized subagents. For example, it skips Pi child sessions named `subagent-…` or `name#` followed by eight hexadecimal digits, and OpenCode child sessions with titles ending in `(@name subagent)`. Renamed or unrecognized sessions may appear in exports. Review them before sharing.

## Importing conversations from another machine

`peer.jsonl` holds one snapshot that you replace by hand. It does not sync. Only the source machine’s exclusions apply. The receiving machine does not filter imported conversations.

Use a fresh private cache for the transfer. Ordinary searches can replace the default cache between review and transfer.

1. On the source machine, run this from a Bitter Pi checkout with Node.js installed:

   ```sh
   transfer=$(mktemp -d) && XDG_CACHE_HOME="$transfer" node src/archive/export.mjs
   ```

   To omit an application, point its data directory at an empty directory for that command, for example by adding `CODEX_HOME=/path/to/empty` before `node`.
2. Review `"$transfer/pi-global-memory/local.jsonl"`. It contains message text and metadata such as host, timestamps and working directories, but no detailed tool records.
3. Transfer that exact file over a trusted channel to a private temporary file in the receiving cache directory. Create the directory if needed. Rename the file to `peer.jsonl` when complete, then delete the temporary transfer cache on the source machine.

The next `archive()` call includes the snapshot. After deleting or excluding a session, regenerate the source file and replace or remove any copies.
