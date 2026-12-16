# Migrating to Bitter Pi

The seven entries ship in one Git repository. The package filter controls what Pi loads. Agent profiles separately control what a child can use.

## Upgrading from 0.7.x

- If you explicitly list extensions, add `extensions/session.ts` to enable `session_info` and `session_compact`. Unfiltered installs load Session automatically. It does not require Checkpoints or Code Mode.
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

5. Check `pi config` in the relevant scope, then start Pi. Look for duplicate registrations at startup. If enabled, try `/agents` and `/background status`.

### From 0.3

Remove `extensions/receipts.ts` from filters. Code Mode returns Pi’s original output, with no added annotations. The local [session profiler](../benchmarks/README.md) still measures nested calls.

The only built-in agent is `general-purpose`. Define [profiles](agents.md) named `Explore` or `Plan` before dispatching or resuming those types. Unknown or disabled profiles now fail unless you explicitly set `fallbackSubagent`. Use full provider/model IDs or a unique exact model ID where the profile permits. Compact descriptions now display as authored; the legacy `smart` join mode is called `async`. Profile `memory` no longer injects the first 200 lines of a file. No memory files are deleted. The implicit five-turn extension of legacy turn caps is gone; set `graceTurns: 5` explicitly if desired. Put required instructions in the profile itself.

Background agent messages keep the `subagent-notification` type. New content is JSONL, not XML. A row marked `truncated` omits the answer; use `get_subagent_result` with its ID for the complete record. Previously saved messages are not rewritten.

## Agent profiles and selectors

Keep existing [Markdown profiles and `subagents.json` settings](agents.md) in place. For a matching profile name, `.pi/agents/` overrides `.agents/agents/`, then `~/.pi/agent/agents/`, then package profiles. Project `.pi/subagents.json` overrides `~/.pi/agent/subagents.json`.

Use **selectors** in profiles and **entry paths** in Pi's package filter. The legacy names still match in `extensions`, `exclude_extensions` and `ext:` tool selectors. Absolute paths to old files must be replaced.

| Entry | Stable selector | Legacy aliases |
| --- | --- | --- |
| `extensions/agents.ts` | `agents` | `pi-subagents`, `dist` |
| `extensions/jobs.ts` | `jobs` | `pi-background`, `src` |
| `extensions/checkpoints.ts` | `checkpoints` | `pi-native-compaction`, `src` |
| `extensions/history.ts` | `history` | `pi-native-compaction`, `src` |
| `extensions/archive.ts` | `archive` | `pi-global-memory`, `src` |
| `extensions/store.ts` | `store` | `codemode-store` |
| `extensions/session.ts` | `session` | — |

`bitter-pi` matches the whole discovered package. Prefer specific selectors: `src` matches four entries, and `pi-native-compaction` matches two. For example, to give a profile branch history but not Archive or Checkpoints:

```yaml
extensions: [history]
tools: read, grep, ext:history/history_file
```

An `ext:` selector narrows tools; it doesn't load a missing extension. Exclusions win. These settings are not an OS sandbox.

### What changed

There is no workflow engine, scheduler, recipe bridge, schema-retry wrapper, or model-mediated mention routing. Remove workflow and scheduler flags. Use Pi’s Code Mode for sequencing and joins. Direct mentions address profiles and handles without an extra model call; old model-mediated mentions become direct. The native `/agents` menu replaces the old settings wizard and custom conversation viewer. Its tool previews are abbreviated; use history exports for exact text. Duplicate `.output` transcript writing is gone, including for previously opted-in profiles. Existing files are not deleted. A profile’s `max_turns` is still honored, but the model-facing argument was removed. Use `max_minutes` for a per-call time budget.

## Saved state and tool names

- **History and Archive:** replace `recall` with `history_file` and `memory_search` with `global_history_file` in tool lists and exclusions. These return file paths and row counts, not search hits. Old exact opt-outs are recognized for compatibility, not as callable tools.
- **Checkpoints:** resume existing Pi sessions without conversion. Native replay requires the original provider, API, base URL and model. Keep the original route available: switching away from an encrypted OpenAI or Codex checkpoint may need it to generate a text handoff. Claude Code needs a [provider supporting signed compaction](https://github.com/zenworr/pi-claude-code). Other unsupported routes use Pi summaries. Prefetch can spend quota even if the checkpoint isn't used.

  **Checkpoint recovery.** An incompatible signed Claude checkpoint uses its existing text. If a provider rejects a restored checkpoint, Pi can retry that turn once with text. It reuses a saved handoff first. If an encrypted checkpoint is rejected or its source model is no longer configured, the **selected model** may receive earlier messages, tool arguments and tool results from this branch to reconstruct the missing summary. This can spend quota on up to four additional summary calls. No other branches or projects are read. Incomplete, oversized or unsupported input stops recovery rather than silently dropping the missing context. Ordinary authentication, billing and transient errors do not invalidate checkpoints.
- **Agents:** keep saved Pi sessions in place. `get_subagent_result({})` lists runs. Pass `agent_id` to read one or an array of IDs with `wait: "any"` or `wait: "all"` to wait for results. For tool activity use `subagent_history_file({agent_id})` instead of `verbose`. With `inherit_context: true` a child can read the parent branch as it stood at dispatch via `parent_history_file({})`. Isolated children receive active text instead.
- **Jobs:** `background_watch({jobId})` watches an existing job. With `tool` and `args`, every poll executes the tool. A `jq` filter wakes on its first non-null output, even `false` or `0`. `/background retry` retries unconfirmed wakes. Jobs, watches and files do not survive restart.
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

Use `source:id` here, not the full `session` value required by `global_history_file({session})`. Source names are `pi`, `claude`, `codex` and `opencode`. Labels match whole Pi session names or OpenCode titles, ignoring case and surrounding whitespace. Use IDs for untitled sessions and fallback excerpts.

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
