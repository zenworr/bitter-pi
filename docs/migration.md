# Migrating to Bitter Pi

The seven entries ship in one Git repository. The package filter controls what Pi loads. Agent profiles separately control what a child can use.

## Upgrading from 0.7.x

- If you explicitly list extensions, add `extensions/session.ts` to enable `session` and `compact`. Unfiltered installs load Session automatically. It does not require Checkpoints or Code Mode.
- Agents now reports usage to Pi by default, once per invocation and provider/model at completion. Set `reportUsage: false` in `subagents.json` to opt out. See [agent usage accounting](agents.md) for what the totals include.

## Replace the old registrations

1. Run `pi list` from each affected project. Save the original sources, refs and filters from personal and project settings. Back up any local edits to managed checkouts before removing them.
2. Finish or cancel running agents and jobs. Save any temporary output you need, then exit Pi. Pause any external Archive sync while changing its export command.
3. Remove **only the sources you have**, in the scope where each was installed. Use the exact source shown by `pi list`. For a project install add `--local` to both remove and install.

```bash
# Examples for the standalone Git packages
pi remove git:github.com/zenworr/pi-subagents@pi-package
pi remove git:github.com/zenworr/pi-background@main
pi remove git:github.com/zenworr/pi-native-compaction@main
pi remove git:github.com/zenworr/pi-global-memory@main
```

If you installed upstream Subagents, remove `npm:@tintinweb/pi-subagents` instead of the fork. Also check explicit `extensions` paths, startup `-e` flags and auto-discovered files under `~/.pi/agent/extensions/` and `.pi/extensions/`. Move old copies and symlinks, including a standalone `codemode-store` extension, outside discovery. Don't load two compaction handlers.

4. Choose **one** installation. For all seven entries, including Archive:

```bash
pi install git:github.com/zenworr/bitter-pi
pi list
```

For a subset, merge the [filtered package entry](../README.md#install) into the existing `packages` array **instead**. Replace any unfiltered entry rather than appending another. For example, the old native compaction package corresponds to `["extensions/checkpoints.ts", "extensions/history.ts"]`. Use only `["extensions/history.ts"]` for branch access without native compaction. A lone `+extensions/history.ts` adds to the default set and leaves all seven enabled.

5. Check `pi config` in the relevant scope, then start Pi. Look for duplicate registrations at startup. If enabled, try `/agents` and `/jobs status`.

### From 0.3

Remove `extensions/receipts.ts` from filters. Code Mode returns Pi’s original output, with no added annotations. The local [session profiler](../benchmarks/README.md) still measures nested calls.

Background agent messages keep the `subagent-notification` type. New content is JSONL, not XML. A row marked `truncated` omits the answer; use `agent_result` with its ID for the complete record. Previously saved messages are not rewritten.

## Agent profiles

- Put [Markdown profiles](agents.md) in `~/.pi/agent/agents/` or a trusted project's `.agents/agents/` or `.pi/agents/`. Later locations override earlier ones by name. Copy any profiles you used from packages. With **no profile files**, Agents supplies `general-purpose`. Otherwise only your own enabled profiles are available. If you also want `general-purpose`, create that file explicitly.
- Use full `provider/model` IDs. Move any intended model restrictions into the profile's model pin or allowlist. Pi's model picker is not a permission rule. Remove bare IDs, aliases, `ext:`/MCP selectors, exclusion patterns, preload lists, and legacy frontmatter. Use built-in names for `tools`, exact names for `disallowed_tools`, and booleans for `skills` and `extensions`. If you can't express a previous restriction, turn off extensions or keep the profile disabled. Invalid profiles are disabled, not silently granted defaults.
- Remove `isolation`, `max_turns`, cache overrides and custom session directories. Agents no longer creates, commits or removes Git worktrees. Existing checkouts are untouched. `isolated` restricts the child tool environment, **not** its filesystem. `max_minutes` is an optional time budget. Top-level sessions use per-parent storage when the parent is persisted.
- Replace obsolete settings with the [nine supported keys](agents.md#settings-and-integrations). One `maxConcurrent` covers all calls. Nested launches fail at capacity rather than queue behind their parent. Results are delivered when ready; `agent_result` has explicit waits. `name` sets the handle; the result no longer has a separate alias. Use IDs for historical records. Runs with old working-directory overrides, worktrees or per-call RPC tool restrictions are read-only; they cannot be resumed in a different environment.
- Edit files directly, then reload. Use `/agents` for human interaction instead of `@` mentions. The global manager and control RPC are gone. Migrate reload guards to the synchronous `bitter-pi:agents:status` event before restarting. No work is dispatched through it.

## Saved state and tool names

- **History and Archive:** replace `recall` with `history` and `memory_search` with `archive` in tool lists and exclusions. These return file paths and row counts, not search hits. Old exact opt-outs are recognized for compatibility, not as callable tools.
- **Checkpoints:** resume existing Pi sessions without conversion. Native replay requires the original provider, API, base URL and model. Keep the original route available: switching away from an encrypted OpenAI or Codex checkpoint may need it to generate a text handoff. Claude Code needs a [provider supporting signed compaction](https://github.com/zenworr/pi-claude-code). Other unsupported routes use Pi summaries. Prefetch can spend quota even if the checkpoint isn't used.

  **Checkpoint recovery.** An incompatible signed Claude checkpoint uses its existing text. If a provider rejects a restored checkpoint, Pi can retry that turn once with text. It reuses a saved handoff first. If an encrypted checkpoint is rejected or its source model is no longer configured, the **selected model** may receive earlier messages, tool arguments and tool results from this branch to reconstruct the missing summary. This can spend quota on up to four additional summary calls. No other branches or projects are read. Incomplete, oversized or unsupported input stops recovery rather than silently dropping the missing context. Ordinary authentication, billing and transient errors do not invalidate checkpoints.
- **Agents:** keep saved Pi sessions in place. `agent_result({})` lists runs. Pass `agent_id` to read one or an array of IDs with `wait: "any"` or `wait: "all"` to wait for results. For tool activity use `agent_history({agent_id})` instead of `verbose`. With `inherit_context: true` a child can read the parent branch as it stood at dispatch via `parent_history({})`. Isolated children receive active text instead.
- **Jobs:** `job_watch({jobId})` watches an existing job. With `tool` and `args`, every poll executes the tool. A `jq` filter wakes on its first non-null output, even `false` or `0`. `/jobs retry` retries unconfirmed wakes. Jobs, watches and files do not survive restart.
- **Store:** keys remain in Pi's `codemode-store` session entries. No separate database or import is needed.

## Archive privacy and sync

Archive reads local conversation history across projects, not just the current directory or branch. It makes no model calls or uploads itself. Text can include pasted files, instructions and secrets. Rows can also identify sessions and working directories. Treat the cache and any copies as sensitive. If you only need the current branch, **omit `extensions/archive.ts` from the package allowlist**.

Keep the existing `pi-global-memory` directories. The defaults below respect `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_CACHE_HOME` respectively:

- `~/.config/pi-global-memory/exclude.json` — exclusion rules.
- `~/.local/share/pi-global-memory/fallback.jsonl` — optional existing excerpts, included in local exports.
- `~/.cache/pi-global-memory/` — local text, optional peer snapshot and derived files. No directory rename or cache migration is necessary.

### Exclusions

Archive excludes known child sessions. A parent link alone can also mean an ordinary fork. For Pi and OpenCode, legacy title and path conventions still affect inclusion. A rename can change the result; these conventions are not an access boundary. For anything that must stay out, use explicit session IDs and review the export before sharing.

Set exclusions before the first read or export. For example, in `exclude.json`:

```json
{
  "sessions": ["pi:SESSION_ID", "codex:SESSION_ID"],
  "labels": ["private"]
}
```

Use `source:id` here, not the full `session` value required by `archive({session})`. Source names are `pi`, `claude`, `codex` and `opencode`. Labels match whole Pi session names or OpenCode titles, ignoring case and surrounding whitespace. Use IDs for untitled sessions and fallback excerpts.

`exclude.json` filters sessions and labels, not entire applications. To omit a source from a **one-off export**, point its data root at an empty directory for that command only. For example, `CODEX_HOME=/path/to/empty node src/archive/export.mjs` skips the normal Codex directory. Archive reads `sessions/` under `PI_CODING_AGENT_DIR` and `CODEX_HOME`, `projects/` under `CLAUDE_CONFIG_DIR` and `opencode/opencode.db` under `XDG_DATA_HOME`. Changing `XDG_DATA_HOME` also changes the fallback location. These overrides don't filter existing peer or fallback rows by source, and normal reads can repopulate the cache.

### Optional snapshot exchange

There is no automatic sync. If you already export history, update the script path to `src/archive/export.mjs`. From the Bitter Pi checkout:

```bash
node src/archive/export.mjs
```

1. Review the refreshed `local.jsonl` in the cache directory. It contains conversation text, not the local tool-detail view.
2. Transfer **only that file** over a trusted channel. Stage it privately in the receiving cache directory, then rename it to `peer.jsonl` atomically. Never sync the cache directory, metadata, temporary reads or combined `global.jsonl` back to the sender.
3. The next unscoped Archive read includes the peer text. Tool details remain available only at the origin. Receiver exclusions do **not** filter `peer.jsonl`. After an exclusion or deletion, regenerate at the origin and replace or remove every distributed snapshot. Refreshing a view does not erase older copies.

## Rollback

For a reproducible installation, append `@<commit>` to the Git source. Save the working commit before updating an unpinned checkout with `pi update git:github.com/zenworr/bitter-pi`.

To return to the standalone extensions, finish active work and exit Pi. Remove Bitter Pi in the original scope **before** restoring anything else:

```bash
pi remove git:github.com/zenworr/bitter-pi
```

Restore the saved source refs, filters, profile selectors, local extensions and export path. Keep the original session and Archive directories. Check `pi list`, then restart Pi.
