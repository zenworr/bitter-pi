# Archive

Archive lets the agent search your saved conversations across projects, from Pi, Claude Code, Codex and OpenCode. Ask it to find out why you made a decision months ago, or which tests actually ran:

> Find the discussion where we decided how to handle BUG-482. What did we agree to, and which tests did we actually run?

It reads the original messages rather than notes about them. For Pi, it covers every saved branch. To search only the current branch, use [History](context.md#history).

## Privacy

**[Exclude private sessions](#exclusions) before the first export.** Even a search for one issue can copy messages from other projects into a [cache on your machine](#data-locations). Text the agent reads can go to your current model provider, even if the original conversation used another one.

To turn Archive off, disable it in [`pi config`](setup.md#loading-selected-extensions). This doesn’t delete the cache, and a tool that can read files can still open the applications’ own session files.

## Searching conversations

`archive()` returns a file, not search results. The agent searches it locally and returns only the matches it needs. For example, with [Code Mode](setup.md#enabling-code-mode), Bash and `jq`:

```js
const { path } = await tools.archive()
const file = path.replaceAll("'", "'\\''")
return await tools.bash({
  command: `jq -c 'select(.role == "user" and (.text | contains("BUG-482"))) | {session, timestamp, text}' '${file}'`
})
```

To see the test output, the agent opens the full conversation with `archive({ session: "laptop:pi:abc" })`, using the match’s **`session` field** (`host:source:id`). The row’s `id` identifies a single record, not the conversation.

| Call | What the file contains |
| --- | --- |
| `archive()` | User and assistant text across sessions, with `session`, `source`, `timestamp`, `role` and `cwd` when available. Includes [imported messages](#importing-conversations-from-another-machine). |
| `archive({ session })` | One session, including tool calls, results and Pi compaction markers. Works only on the machine where the session was saved, because imports don’t contain these details. |

Both return `{ path, count }`. The file is read-only JSONL, one JSON object per line, and `count` is the number of rows. Read it during the same run. It survives automatic retries but expires when the run ends, the session tree changes or the session closes.

If two sessions have the same key, for example because two Pi projects use the same custom ID, `archive()` includes both. `archive({ session })` reports the ambiguity instead of picking one.

### Reading a match

- **Pi:** Text from before compaction is included. If a context edit discarded or replaced an entry on *any* branch, the original is left out. Partial replies include `stopReason`. Only the single-session file includes empty failed or interrupted turns, recorded errors, branch summaries and visible extension messages. For calls made *inside* another tool, such as Code Mode, use [History](context.md#history) on that branch.
- **Claude Code:** `cwd` comes from each message or tool record, or from the first record’s directory if it’s missing.
- **OpenCode:** Interrupted replies have `stopReason: "aborted"` when OpenCode recorded the interruption.
- **Codex:** Archive reads only `sessions/`. If you archive a conversation in Codex, it moves to `archived_sessions/` and disappears from local searches. Copies you’ve already imported don’t change.

To see which proposal a Pi reply belongs to, open `archive({ session })`. The previous line can be on another branch. `parentId` names the original parent entry. If the preceding visible row has a different ID, for example because Archive omitted an entry or split a reply into blocks, `visibleParentId` overrides that link. To walk back along the branch, match this `jq` result to a row’s `id` and repeat:

```jq
if has("visibleParentId") then .visibleParentId else .parentId end
```

Stop at `null` (no visible predecessor was found). Don’t use `//` to fall back to `parentId`: an explicit `null` overrides it. The cross-session search file keeps only the original links.

Archive skips subagent conversations it recognizes: Pi child sessions named `subagent-…` or `name#` followed by eight hexadecimal digits, and OpenCode child sessions with titles ending in `(@name subagent)`. Renamed ones can still appear, so review an export before you share it.

## Exclusions

Put your rules in `~/.config/pi-global-memory/exclude.json`, or `$XDG_CONFIG_HOME/pi-global-memory/exclude.json` if that’s set. This example excludes one Pi session, one Codex session, and any Pi or OpenCode conversation named `private`:

```json
{
  "sessions": ["pi:abc", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

- **`sessions`** takes `source:id`, where the source is `pi`, `codex`, `claude` or `opencode`. You can also use the full `host:source:id` from a local export, but it has to match this machine’s name and stops working if you rename it.
- **`labels`** matches the whole Pi session name or OpenCode title, ignoring case and surrounding spaces. For untitled sessions, or ones you might rename, use an ID.

Both lists are optional. If a rule is invalid, the export stops rather than ignoring it.

**To find an ID without exporting anything**, run `/session` for the current Pi session. For a [saved JSONL file](#data-locations), look at the first record:

| Application | Session ID |
| --- | --- |
| Pi | `id` in the session header |
| Claude Code | `sessionId`, otherwise the filename without `.jsonl` |
| Codex | `payload.id` or `payload.session_id` in `session_meta`, otherwise the filename without `.jsonl` |

**What exclusions don’t cover:**

- **Existing copies.** Rules apply to the next export. Run `archive()` to refresh the cache.
- **Forks.** They have their own IDs and can contain the text you excluded. Exclude them separately.
- **[History](context.md#history) and imported messages.**

## Data locations

Archive reads these locations in the Pi CLI:

| Application | Default location | Override |
| --- | --- | --- |
| Pi | `~/.pi/agent/sessions/` | `$PI_CODING_AGENT_SESSION_DIR` or `$PI_CODING_AGENT_DIR/sessions/` |
| Codex | `~/.codex/sessions/` | `$CODEX_HOME/sessions/` |
| Claude Code | `~/.claude/projects/` | `$CLAUDE_CONFIG_DIR/projects/` |
| OpenCode | `~/.local/share/opencode/opencode.db` | `$XDG_DATA_HOME/opencode/opencode.db` |

**If Pi conversations are missing**, check whether you use `--session-dir` or the `sessionDir` setting. Archive doesn’t detect either. Set `PI_CODING_AGENT_SESSION_DIR` to the same directory. It replaces the default location, and Archive then reads only the JSONL files directly inside it, not subdirectories.

**Cached text stays on disk after an export expires.** It’s in `~/.cache/pi-global-memory/`, or `$XDG_CACHE_HOME/pi-global-memory/` if that’s set. `local.jsonl` holds this machine’s messages. If you import a `peer.jsonl`, `global.jsonl` holds both combined. To delete `global.jsonl`, remove `peer.jsonl` and run `archive()` successfully.

Use absolute paths for `XDG_CONFIG_HOME` and `XDG_CACHE_HOME`. With a relative path, changing directories can bypass your exclusions or leave cached conversations in a project. The Pi CLI warns you but still runs Archive.

## Importing conversations from another machine

To search conversations from a second machine, copy a snapshot of its messages. It doesn’t sync, and it leaves out tool results. **Only the source machine’s exclusions apply**, so review the file before you send it.

1. On the source machine, run this from a Bitter Pi checkout with Node.js installed:

   ```sh
   transfer=$(mktemp -d) && XDG_CACHE_HOME="$transfer" node src/archive/export.mjs
   ```

   The separate cache keeps an ordinary search from replacing the file while you review it. To leave out an application, point its data directory at an empty one for this command, for example by adding `CODEX_HOME=/path/to/empty` before `node`.
2. Review `"$transfer/pi-global-memory/local.jsonl"`. It contains message text and metadata such as the host, timestamps and working directories.
3. Copy that file over a trusted channel to a private temporary file in the receiving machine’s [cache directory](#data-locations). Create the directory if it doesn’t exist. Once the transfer finishes, rename the file to `peer.jsonl`.
4. Delete the temporary cache on the source machine.

The next `archive()` call includes the snapshot. Archive reads one `peer.jsonl` and doesn’t filter it. If you later delete or exclude a session on the source, make a new snapshot and replace or remove every copy.

## Embedded Archive

In a [Pi SDK application](sdk.md), you choose whose conversations the agent can search. This factory includes only one user’s Pi sessions:

```ts
import { createArchive } from 'bitter-pi/archive'

const archive = createArchive({
  pi: user.sessionsDir,
  flat: true,
  exclude: user.exclusionFile,
  cache: user.archiveCache,
})
```

| Option | What to supply |
| --- | --- |
| `pi` | Sessions directory. Set `flat: true` to skip subdirectories. |
| `claude` | Projects directory. |
| `codex` | Sessions directory. |
| `opencode` | Database file. |
| `exclude` | Local [rules file](#exclusions). If specified, a missing or invalid file stops the export. Omit for no rules. |
| `peer` | A reviewed [JSONL import](#importing-conversations-from-another-machine). Local exclusions don’t apply. |
| `cache` | A **private writable directory outside the sources**, one for each owner. Disposing the session doesn’t erase the text in it. |

Use absolute paths. A source you leave out can’t be searched or opened. The factory ignores Pi’s `agentDir` and the Pi CLI defaults. To change the paths, create a new factory.

**The factory chooses sources. It doesn’t restrict file access.** The model needs [a way to search the returned file](sdk.md#give-the-model-access-to-result-files) before the run ends, but an unrestricted reader could open another owner’s cache.
