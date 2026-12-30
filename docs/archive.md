# Archive

Ask Pi to find a decision from another project or check which tests ran in an earlier session. Archive lets the agent search user and assistant messages saved by Pi, Claude Code, Codex and OpenCode. On the original machine it can also inspect the tool calls and results. For Pi, Archive covers all saved branches. Use [History](context.md#history) for just the current branch.

## Privacy

**[Exclude private sessions](#exclusions) before the first export.** Even a search for one issue can create a [local cache](#data-locations) of conversations across projects. Text the agent reads can go to your current model provider, even if you used another provider for the original conversation.

To disable Archive, omit `extensions/archive.ts` from your [extension selection](../README.md#loading-selected-extensions). This doesn’t delete the cache or prevent other tools with file access from reading saved conversations.

## Searching conversations

> Find the discussion where we decided how to handle BUG-482. What did we agree to, and which tests did we actually run?

`archive()` exports a file, not search results. The agent can search that file locally and return only the matches it needs. For example, this [Code Mode](setup.md#enabling-code-mode) script uses Bash and `jq` to find the issue in user messages:

```js
const { path } = await tools.archive()
const file = path.replaceAll("'", "'\\''")
return await tools.bash({
  command: `jq -c 'select(.role == "user" and (.text | contains("BUG-482"))) | {session, timestamp, text}' '${file}'`
})
```

To check the test output, use `archive({ session: "laptop:pi:abc" })`, replacing `laptop:pi:abc` with the match’s **full `session` field** (`host:source:id`). The row’s `id` identifies a record, not the conversation.

| Call | What the file contains |
| --- | --- |
| `archive()` | User and assistant text across sessions, with `session`, `source`, `timestamp`, `role` and `cwd` when available. Includes [imported messages](#importing-conversations-from-another-machine). |
| `archive({ session })` | One session on its original machine, including tool calls, results and Pi compaction markers. Imported messages alone can’t supply these details. |

Both calls return `{ path, count }`. `path` points to a read-only JSONL file, one JSON object per line. `count` is the number of rows, not conversations. Read the file during the same run. The path survives automatic retries but expires when the run ends, the session tree changes or the session closes.

If two visible sessions share a key, `archive()` includes both. `archive({ session })` reports the ambiguity instead of picking one. This can happen when two Pi projects use the same custom ID.

### Reading a match

- **Pi:** Both exports keep text from before compaction. If a context edit discarded or replaced an entry on *any* branch, both omit the original entry. Partial replies include `stopReason`. Only the single-session file includes empty failed or interrupted turns, recorded errors, branch summaries and visible extension messages. For recorded calls *inside* a tool such as Code Mode, use [History](context.md#history) on the relevant branch.
- **Claude Code:** Archive uses each message’s own `cwd`, falling back to the first record’s directory when available. The same rule applies to tool calls and results.
- **OpenCode:** Both exports mark interrupted reply text with `stopReason: "aborted"` when OpenCode recorded the interruption.
- **Codex:** Moving a conversation to `archived_sessions/` with Codex’s own Archive command removes it from local searches. Archive reads only `sessions/`. Previously imported copies don’t change.

## Exclusions

To exclude Pi session `abc` and any Pi session or OpenCode conversation named `private`, create `~/.config/pi-global-memory/exclude.json` (or `$XDG_CONFIG_HOME/pi-global-memory/exclude.json` if set):

```json
{
  "sessions": ["pi:abc", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

Replace `codex:SESSION_ID` with the Codex session to exclude, or remove that entry. Both lists are optional. If present, each must be an array of strings. Invalid rules stop the export.

- **`sessions`** takes `source:id` or the full `host:source:id` from a local export. Use `pi`, `codex`, `claude` or `opencode` as the source. A host name must match this machine. For example, `laptop:pi:abc` stops matching if you rename the machine. `pi:abc` still matches if you move the session and copy the rule.
- **`labels`** matches the entire Pi session name or OpenCode title, ignoring case and surrounding whitespace. Use IDs for untitled sessions or ones you might rename.

**Find an ID without exporting anything:** run `/session` for the current Pi session. For a [saved JSONL file](#data-locations), check the first record:

| Application | Session ID |
| --- | --- |
| Pi | `id` in the session header |
| Claude Code | `sessionId`, otherwise the filename without `.jsonl` |
| Codex | `payload.id` or `payload.session_id` in `session_meta`, otherwise the filename without `.jsonl` |

Changes apply to the next export, not existing copies. Run `archive()` to refresh the cache. Rules don’t affect [History](context.md#history) or imported messages. Forks have their own IDs and can contain copies of excluded text. Exclude them separately.

Archive skips recognized subagents, including Pi child sessions named `subagent-…` or `name#` followed by eight hexadecimal digits, and OpenCode child sessions with titles ending in `(@name subagent)`. Review exports before sharing them. Renamed or unrecognized sessions can still appear.

## Data locations

In the terminal, Archive reads these locations:

| Application | Default location | Override |
| --- | --- | --- |
| Pi | `~/.pi/agent/sessions/` | `$PI_CODING_AGENT_SESSION_DIR` or `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `~/.codex/sessions/` | `$CODEX_HOME/sessions/` |
| Claude Code | `~/.claude/projects/` | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `~/.local/share/opencode/opencode.db` | `$XDG_DATA_HOME/opencode/opencode.db` |

**Missing Pi conversations?** Archive doesn’t detect `--session-dir` or the `sessionDir` setting. Set `PI_CODING_AGENT_SESSION_DIR` to the same directory. It replaces the default store, and Archive reads only JSONL files directly inside it, not subdirectories.

**Cached text persists after export paths expire.** Look in `~/.cache/pi-global-memory/` or `$XDG_CACHE_HOME/pi-global-memory/` if set. `local.jsonl` holds local messages. If you import `peer.jsonl`, `global.jsonl` holds the combined messages. Remove `peer.jsonl` and run `archive()` successfully to delete `global.jsonl`.

Use absolute paths for `XDG_CONFIG_HOME` and `XDG_CACHE_HOME`. With relative paths, changing directories can bypass your exclusions or leave cached conversations in a project. Interactive Pi warns but still runs Archive.

## Importing conversations from another machine

Copy a reviewed snapshot to search another machine’s messages. **Only the source machine’s exclusions apply.** The receiving machine reads one `peer.jsonl` file without filtering it. It doesn’t sync changes or fetch tool results.

1. On the source machine, run this from a Bitter Pi checkout with Node.js installed. A fresh private cache keeps ordinary searches from replacing the file between review and transfer.

   ```sh
   transfer=$(mktemp -d) && XDG_CACHE_HOME="$transfer" node src/archive/export.mjs
   ```

   To omit an application, point its data directory at an empty directory for that command, for example by adding `CODEX_HOME=/path/to/empty` before `node`.
2. Review `"$transfer/pi-global-memory/local.jsonl"`. It includes message text and metadata such as host, timestamps and working directories, but no detailed tool records.
3. Transfer that exact file over a trusted channel to a private temporary file in the receiving [cache directory](#data-locations). Create the directory if needed. Rename the file to `peer.jsonl` once the transfer finishes, then delete the temporary transfer cache on the source machine.

The next `archive()` call includes the snapshot. If you later delete or exclude a session, regenerate the source file and replace or remove any copies.

## Embedded Archive

In an [SDK session](sdk.md), choose whose conversations the agent can search. For example, to include only one user’s Pi sessions, register this extension factory:

```ts
import { createArchive } from 'bitter-pi/archive'

const archive = createArchive({
  pi: user.sessionsDir,
  flat: true,
  exclude: user.exclusionFile,
  cache: user.archiveCache,
})
```

Use absolute paths. Give each owner a **private writable `cache` directory outside the sources**. The host must also provide a way to search the returned file before the run ends. Disposing the session doesn’t erase cached text. The factory selects sources, not filesystem permissions. An unrestricted reader can still open another owner’s cache.

| Option | What to supply |
| --- | --- |
| `pi` | Sessions directory. Set `flat: true` to skip subdirectories. |
| `claude` | Projects directory. |
| `codex` | Sessions directory. |
| `opencode` | Database file. |
| `exclude` | Local [rules file](#exclusions). If specified, a missing or invalid file stops the export. Omit for no rules. |
| `peer` | A reviewed [JSONL import](#importing-conversations-from-another-machine). Local exclusions don’t apply. |

Omitted stores are absent from both search and detail. The factory doesn’t use Pi’s `agentDir` or the terminal defaults. Create a new factory to change the paths.
