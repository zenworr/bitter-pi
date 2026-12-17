# Agents

Delegate a task, not a workflow. `agent` starts a Pi session. The caller decides what to delegate, which context to share, how many agents to use, and what to do with the evidence. There is no planner, judge or summarizer in the dispatch path.

In Code Mode, with no custom profiles installed:

```js
const { id } = await tools.agent({
  subagent_type: "general-purpose", description: "Find callers",
  prompt: "Where is parseConfig called? Report the file and line for each call."
})
return await tools.agent_result({ agent_id: id, wait: true, timeout_ms: 5000 })
```

Top-level agents run in the background by default. This example waits up to five seconds for a result. The task keeps running if the wait expires.

## Profiles

Profiles are Markdown files in `~/.pi/agent/agents/`, then a trusted project's `.agents/agents/` and `.pi/agents/`. A later file with the same profile name takes precedence. With no files, the built-in `general-purpose` profile inherits the parent instructions and can delegate. Otherwise only enabled custom profiles are available. Invalid or disabled files do not trigger a fallback. Edit files directly and reload to refresh the advertised inventory.

For example, put this in `~/.pi/agent/agents/reviewer.md`, replacing the model IDs with ones configured in Pi:

```md
---
description: Check a change against its original requirements.
model: [provider/primary, provider/alternate]
tools: read, grep, find, ls
extensions: false
skills: false
---
Report concrete discrepancies with file references. Do not edit files.
```

The filename supplies the name unless `name` is set. To define a specialist, for example, save this profile as `Explore.md` for evidence gathering or `Plan.md` for planning, with your own description and role. A **scalar** `model: provider/id` locks the model. A **list** permits exact provider/model IDs only, defaulting to the first, without trying another on failure. Omit `model` to inherit or accept a caller's full provider/model ID. `thinking`, `isolated`, `inherit_context` and `run_in_background` in the profile override launch arguments. A live resume keeps its session; if capabilities change, start a new agent. A cold resume requires the saved model to remain available and permitted.

A profile body replaces the parent instructions by default. `prompt_mode: append` keeps parent policy, excluding Pi’s generated tool inventory. `inherit_context: true` is separate: it grants `parent_history` at dispatch, not at the time of a later read. Live resumes keep the original grant. Disk reopens do not recreate it. An isolated child instead receives active conversation text when explicitly granted. It has built-in tools only: no extension tools, skill loading or delegation.

- `tools` selects built-ins by exact name (list or comma-separated string). `[]` selects none. Unless `extensions: false`, extensions can register additional tools. `disallowed_tools` blocks exact tool names, including extension tools. `skills: false` turns off skill discovery.
- `allowed_subagents: [reviewer]` permits named children; `all` permits all profiles within the depth limit. Custom profiles cannot delegate by default. Each caller controls only its own children. Nested calls default to foreground and fail immediately if all slots are occupied.
- `enabled: false` disables a profile. `persist_session` overrides the persistence default. Unknown fields disable the profile.
- **Not a sandbox.** Bash can still access local files. Tool restrictions aren't OS permissions. Trust profiles, extensions, project instructions and the models receiving context accordingly.

The terminal roster sits above the editor. Running (●) and queued (○) agents share a [height budget](jobs.md#inspecting-jobs) with jobs. Overflow counts show how many items of each kind are hidden. By default background agents show details and foreground agents show their names until detached. Use `widgetMode: "all"` for details on both, or `"off"` to hide the roster. The title shortens before the statistics disappear. On narrow screens ↻ is turns and ⚙ is tool calls. Tool names stay in `/agents`.

Turns, tool calls, own tokens and elapsed time refer to this invocation, not the agent’s lifetime or its children. The context percentage uses the latest valid model response, not accumulated tokens. It may lag pending tool results. A dash means unknown, including immediately after compaction. These display counters do not change usage reports.

In `/agents`, Tab or ←→ switches between Runs, Profiles and Settings. Open a row with Enter. In details, ←→ selects actions and Esc goes back. Own usage excludes descendants; inclusive usage includes them. Both span resumes. Use `v` for a bounded snapshot and `c` for a read-only conversation. In that viewer, ←→ changes messages, ↑↓ scrolls, and `c` copies the selected preview. Previews and copies are limited to 16,384 characters, with separate Pi tool-result limits. The menu lists in-memory runs on this branch, not an archive. Completed runs can leave the menu after ten minutes or on reload. For saved runs use `agent_result` and `agent_history`. Profiles and Settings are read-only. Message starts a run from a profile.

Single-agent completions include the task title, tool and token totals, and elapsed time where space allows. Completion markers distinguish success (✓), error (✗), limit (◷) and stopped work (○). Expand a completion for the result preview. Use `/agents` to stop, steer, detach, open a conversation or resume a run. Ctrl+B detaches foreground work in the terminal.

## Results and evidence

```js
// Code Mode. Use the IDs returned by tools.agent, not the task descriptions.
const batch = await Promise.all(['parser', 'writer'].map(part => tools.agent({
  subagent_type: 'reviewer', description: `Review ${part}`,
  prompt: `Check the ${part} in the current diff.`, run_in_background: true
})))
const ids = batch.flatMap(r => r.id ? [r.id] : [])
return { errors: batch.filter(r => r.error), results: ids.length
  ? await tools.agent_result({agent_id: ids, wait: 'any', timeout_ms: 10000}) : [] }
```

Completions use one JSON line per agent with ID and status. Small answers arrive in full; `truncated: true` marks an omitted payload, not a failed agent. An exceptional batch too large even for individual statuses returns an `agents` array of IDs or a count with the listing tool. Notifications do not count as reads. Resuming replaces the previous invocation under that ID. A wait timeout leaves the work running. `agent_result({})` lists live and recent runs without consuming results. Pass one ID or handle for a record, an array for a batch. Reading a finished result suppresses an unsent notification; `wait: "any"` doesn't repeat already-read answers. For a follow-up use `agent` with `resume`, a new description and prompt. The saved conversation determines the profile. `max_minutes` applies to this invocation only, with one minute to wrap up. Call `agent_stop` to cancel the tree or `agent_steer` to send guidance.

For exact messages and tool results, `agent_history` exports read-only JSONL until run end. Saved exports require a matching branch leaf. Historical cache-warming entries after that leaf do not prevent export or cold resume. Keep the parent and child session files together. No second raw transcript is written.

In Code Mode, `agent_result` returns `ownUsage` (the agent alone) and `usage` (including descendants). These are lifetime totals across resumes, including saved totals when available. Don't add a child's usage to its parent's inclusive total.

## Settings and integrations

Idle subagents do not warm the cache. Active requests keep Pi's cache retention and warming settings. By default, `reportUsage` records each invocation's own usage at completion, including recorded tool, compaction and active cache-warming charges, even on stop, timeout or error. Pi adds these charges to session statistics, not context. Nested agents report separately; resuming charges only new work. One entry per provider/model is attributed to completion time, even if a new input arrived during the run. If you leave the dispatch branch, completed charges are held in memory until you return to that branch. Closing or reloading first discards parked charges; Pi cannot append them to an inactive branch. Unfinished usage can be lost on abrupt exit. Set `reportUsage: false` to opt out without losing live agent statistics.

Use `~/.pi/agent/subagents.json` or a trusted project's `.pi/subagents.json`. These are all settings and their defaults:

```json
{
  "maxConcurrent": 10,
  "maxSubagentDepth": 2,
  "backgroundByDefault": true,
  "rememberAgents": true,
  "reportUsage": true,
  "headlessWaitMinutes": 0,
  "widgetMode": "background",
  "showModel": false,
  "showCost": false
}
```

Foreground, background and nested agents share the same slots. Top-level calls queue at capacity; nested calls never queue. `rememberAgents` persists top-level sessions by default. Saved children of a persisted parent live in their own directory outside the parent's resume picker. `headlessWaitMinutes` limits the final print/JSON drain, not interactive runs. Zero waits indefinitely.

For maintenance checks, `pi.events.emit('bitter-pi:agents:status', callback)` invokes the callback synchronously with `{ busy: boolean }`. Active, queued, settling and undelivered work count as busy, including parked completions on another branch.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). [Upstream MIT notice](../licenses/pi-subagents.txt). No reply is not confirmation of idleness.
