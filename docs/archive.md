# Search past conversations with Archive

> How did we fix the build on my Mac last week? I think I was using Claude Code.

Archive lets Pi search chats saved on this machine by Pi, Claude Code, Codex and OpenCode. It can find an old conversation even if you’re in a different project today. If you only need the current conversation, [History](context.md#history) works on its own. You can [leave Archive out](../README.md#installing-individual-extensions).

## What the model can see

Archive builds its search files locally. When the model reads an excerpt, that text can go to your current provider, even if you used a different provider for the original chat. Conversations can include pasted files, credentials and private project names. [Exclude private sessions](#exclusions) before the first search or export.

### Finding the command that worked

The model first calls `archive()` to get user and assistant messages across projects. Each row includes the session, source, timestamp and role. A quick search for the build error can narrow the results to a single conversation.

The model can then pass the full `session` value (`host:source:id`) to `archive({ session })` to see which commands ran and what they printed. Detailed tool records are available only on the machine that recorded the session. Pi transcripts also mark [where compaction occurred](context.md#history).

Both calls return `{ path, count }`. The path points to a read-only file with one JSON object per line. `count` is the number of rows. The temporary path expires at the end of the run. The cache remains in `~/.cache/pi-global-memory/`, or `$XDG_CACHE_HOME/pi-global-memory/` if set.

## Exclusions

To keep particular sessions out of searches and exports, create `~/.config/pi-global-memory/exclude.json`. If you set `XDG_CONFIG_HOME`, use that directory instead of `~/.config`.

```json
{
  "sessions": ["pi:SESSION_ID", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

Replace `SESSION_ID` with the actual ID. Here the key is `source:id` **without the host**. The source is `pi`, `codex`, `claude` or `opencode`. A label matches a whole Pi session name or OpenCode title, ignoring case and surrounding whitespace. Use IDs for untitled sessions or ones you might rename.

Archive skips sessions it recognizes as subagents. A regular fork can also have a parent, so Archive checks titles for Pi and OpenCode. Review any export before sharing it.

### Leave out one application for a single export

Point that application’s data directory at an empty directory for the command. For example, `CODEX_HOME=/path/to/empty node src/archive/export.mjs` skips the usual Codex sessions.

| Application | Where Archive looks |
| --- | --- |
| Pi | `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `$CODEX_HOME/sessions/` |
| Claude Code | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `$XDG_DATA_HOME/opencode/opencode.db` |

The next search with your usual settings can bring those sessions back into the cache. Changing a data directory doesn’t filter copies you’ve received from another machine.

## Search chats from another machine

You can copy a snapshot of message text to the machine where you use Pi. **Only the source machine’s exclusions apply to that copy.**

1. On the source machine, run `node src/archive/export.mjs` from the Bitter Pi checkout.
2. Review `local.jsonl` in the cache directory. It contains conversation text without detailed tool records.
3. Transfer just `local.jsonl` over a trusted channel. Save it under a private temporary name in the receiving cache directory. Once the transfer finishes, rename it to `peer.jsonl` there.

The next `archive()` search includes the copied text. Don’t send the combined `global.jsonl` back to the source. If you delete or exclude a session later, regenerate the file at the source and replace or remove every copy you shared.
