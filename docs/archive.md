# Archive privacy and sync

Archive reads local conversation history across projects, not just the current directory or branch. It makes no model calls or uploads itself. Text can include pasted files, instructions and secrets. Rows can also identify sessions and working directories. Treat the cache and any copies as sensitive. If you only need the current branch, **omit `extensions/archive.ts` from the package allowlist**. For a single invocation, `--exclude-tools archive` excludes it. `defaultTools` is not an access boundary for restored sessions.

`archive({})` returns a read-only JSONL path and row count for user and assistant text. For a local conversation, pass the row’s full `session` value to `archive({ session })` to include tool calls and results. The returned path expires when the run ends; the underlying local cache persists.

Paths respect `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` respectively:

- `~/.config/pi-global-memory/exclude.json` — exclusion rules.
- `~/.cache/pi-global-memory/` — local text, optional peer snapshot and derived files.

## Exclusions

Archive excludes known child sessions. A parent link alone can also mean an ordinary fork. For Pi and OpenCode, title and path conventions still affect inclusion. A rename can change the result; these conventions are not an access boundary. For anything that must stay out, use explicit session IDs and review the export before sharing.

Set exclusions before the first read or export. For example, in `exclude.json`:

```json
{
  "sessions": ["pi:SESSION_ID", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

Use `source:id` here, not the full `session` value required by `archive({session})`. Source names are `pi`, `claude`, `codex` and `opencode`. Labels match whole Pi session names or OpenCode titles, ignoring case and surrounding whitespace. Use IDs for untitled sessions.

`exclude.json` filters sessions and labels, not entire applications. To omit a source from a **one-off export**, point its data root at an empty directory for that command only. For example, `CODEX_HOME=/path/to/empty node src/archive/export.mjs` skips the normal Codex directory. Archive reads `sessions/` under `PI_CODING_AGENT_DIR` and `CODEX_HOME`, `projects/` under `CLAUDE_CONFIG_DIR` and `opencode/opencode.db` under `XDG_DATA_HOME`. These overrides don't filter existing peer rows by source, and normal reads can repopulate the cache.

## Optional snapshot exchange

There is no automatic sync. From the Bitter Pi checkout:

```bash
node src/archive/export.mjs
```

1. Review the refreshed `local.jsonl` in the cache directory. It contains conversation text, not the local tool-detail view.
2. Transfer **only that file** over a trusted channel. Stage it privately in the receiving cache directory, then rename it to `peer.jsonl` atomically. Never sync the cache directory, metadata, temporary reads or combined `global.jsonl` back to the sender.
3. The next unscoped Archive read includes the peer text. Tool details remain available only at the origin. Receiver exclusions do **not** filter `peer.jsonl`. After an exclusion or deletion, regenerate at the origin and replace or remove every distributed snapshot. Refreshing a view does not erase older copies.
