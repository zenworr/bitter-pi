# Archive

Archive lets Pi search conversations from other sessions and projects on your machine. It reads Pi, Codex, Claude Code and OpenCode sessions. If you only need the current branch, you can [install History](../README.md#installing-individual-extensions) on its own.

## What the model can see

Archive builds its search files locally. When the model reads an excerpt, that text can go to your current provider, even if the original conversation used a different one. Conversations can contain pasted files, credentials, instructions and working directory names. [Exclude private sessions](#exclusions) before the first search or export.

To disable Archive for one invocation of Pi, use `--exclude-tools archive`. Don’t rely on `defaultTools` to restrict access in a restored session.

## Finding a conversation

1. Call `archive({})` to get user and assistant messages across projects. Each row includes the session, source, timestamp and role.
2. Search the file for the conversation you want. Copy the full `session` value from a matching row, including the host and source (`host:source:id`).
3. Pass that value to `archive({ session })` to read the conversation with its tool calls and results. Tool details are available only on the machine that recorded the session. Pi transcripts also mark [where compaction occurred](context.md#history).

Both calls return `{ path, count }`. The file at `path` is read-only and contains one JSON object per line. `count` is the number of rows. The path expires when the run ends. The underlying cache stays in `~/.cache/pi-global-memory/`, or in `$XDG_CACHE_HOME/pi-global-memory/` if you set `XDG_CACHE_HOME`.

## Exclusions

Put exclusions in `~/.config/pi-global-memory/exclude.json`. If you set `XDG_CONFIG_HOME`, use that directory in place of `~/.config`.

```json
{
  "sessions": ["pi:SESSION_ID", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

Unlike a lookup, an exclusion uses just `source:id`. The source is `pi`, `claude`, `codex` or `opencode`. A label matches a whole Pi session name or OpenCode title, ignoring case and surrounding whitespace. Use IDs for untitled sessions and anything that must stay private after a rename.

Archive skips sessions it recognizes as subagents. A regular fork can also have a parent, so Archive considers titles and paths for Pi and OpenCode. Review the export before sharing it.

### Leaving an application out of one export

To skip an application for one export, point its data directory at an empty directory for that command. For example, `CODEX_HOME=/path/to/empty node src/archive/export.mjs` skips the usual Codex sessions.

| Application | Where Archive looks |
| --- | --- |
| Pi | `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `$CODEX_HOME/sessions/` |
| Claude Code | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `$XDG_DATA_HOME/opencode/opencode.db` |

Later reads with your usual settings can bring those sessions back into the cache. Changing a data directory doesn’t filter copies you’ve received from another machine.

## Optional snapshot exchange

You can include conversations from another machine in searches by copying its message history. **Only the source machine’s exclusions apply to that copy.**

1. From the Bitter Pi checkout on the source machine, run `node src/archive/export.mjs`.
2. Review `local.jsonl` in the cache directory. It contains conversation text without detailed tool records.
3. Transfer only `local.jsonl` over a trusted channel. Save it under a private temporary name in the receiving cache directory, then rename it to `peer.jsonl` there. This keeps readers from seeing a partial file.

The next `archive({})` call includes the copied text. Don’t copy the whole cache or send the combined `global.jsonl` back to the source. If you delete or exclude a session later, regenerate the file at the source and replace or remove every copy you shared.
