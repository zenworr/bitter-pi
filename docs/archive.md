# Archive

Archive lets the model search past conversations across projects on this machine. It reads local sessions from Pi, Codex, Claude Code and OpenCode. If you only want the current Pi branch, install [History](context.md#history) and leave `extensions/archive.ts` out of your [package selection](../README.md#install).

## What the model can see

Archive builds a local cache without calling a model or uploading your data. When the model reads an excerpt, that text can go to the provider you’re using now, even if the original conversation used a different provider. Conversations can contain pasted files, credentials, instructions and working directory names.

To disable the tool for one invocation, use `--exclude-tools archive`. Don’t rely on `defaultTools` to restrict access in a restored session.

The model can look through the archive in two ways:

- `archive({})` returns a read-only JSONL file of user and assistant messages across projects. Each row identifies the session, source, timestamp and role.
- `archive({ session })` returns one conversation with its tool calls and results. Pass the entire `session` field from a row (`host:source:id`). Tool details are available only on the machine that recorded the session.

Both calls return a path and row count. The path expires when the run ends. The cache remains on disk in `~/.cache/pi-global-memory/`, or under `XDG_CACHE_HOME` if set.

## Exclusions

Before the first read or export, put any exclusions in `~/.config/pi-global-memory/exclude.json`. If you set `XDG_CONFIG_HOME`, use that directory in place of `~/.config`.

```json
{
  "sessions": ["pi:SESSION_ID", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

Unlike a lookup, an exclusion uses just `source:id`. The source is `pi`, `claude`, `codex` or `opencode`. Labels match a whole Pi session name or OpenCode title, ignoring case and surrounding whitespace. Use IDs for untitled sessions and anything that must stay private after a rename.

Archive skips sessions it recognizes as subagents. A parent link alone can also indicate a normal fork, so Archive considers titles and paths for Pi and OpenCode. Check the export before sharing it.

### Leaving an application out of one export

The exclusion file filters individual sessions and labels. To skip a whole application for a single export, point its data directory at an empty directory for that command. For example, `CODEX_HOME=/path/to/empty node src/archive/export.mjs` skips the usual Codex sessions.

| Application | Where Archive looks |
| --- | --- |
| Pi | `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `$CODEX_HOME/sessions/` |
| Claude Code | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `$XDG_DATA_HOME/opencode/opencode.db` |

Later reads with your usual settings can bring those sessions back into the cache. Changing a data directory doesn’t filter copies you’ve received from another machine.

## Optional snapshot exchange

You can copy conversation text between machines. Archive doesn’t sync them automatically.

1. From the Bitter Pi checkout on the source machine, run `node src/archive/export.mjs`.
2. Review `local.jsonl` in the cache directory. It contains conversation text, without the detailed tool records.
3. Transfer only `local.jsonl` over a trusted channel. Save it under a private temporary name in the receiving cache directory, then rename it to `peer.jsonl` there. This keeps readers from seeing a partial file.

The next `archive({})` call includes the copied text. Don’t copy the whole cache or send the combined `global.jsonl` back to the source.

**Exclusions on the receiving machine do not filter `peer.jsonl`.** If you delete or exclude a session later, regenerate the file at the source and replace or remove every copy you shared.
