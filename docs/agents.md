# Agents

Pi can delegate a task to a subagent while you keep working in the main conversation. Each subagent has its own Pi session. By default, the main agent gets a notification when the subagent finishes.

You can start with the built-in `general-purpose` subagent. It uses the parent’s instructions but doesn’t see the conversation unless the parent shares it. To give an agent a particular role, model or set of tools, create a [profile](#profiles).

## Following a run

Open `/agents` to see live and saved runs on this branch. Press Enter on a run, then use ← and → to choose an action. You can send a message, stop the agent, move it to the background or resume a finished conversation. Esc goes back. Outside the menu, Ctrl+B moves foreground work to the background.

Press `v` for run details and usage or `c` to read the conversation. In the conversation viewer, ← and → select a message, ↑ and ↓ scroll, and `c` copies the selected preview. Previews and copies stop at 16,384 characters. Pi may shorten tool results further.

Tab or ← and → switch between Runs, Profiles and Settings. To start a run yourself, select a profile and choose **Message**. To edit profiles or settings, use the files described below.

A saved answer remains available on the branch that launched the agent, even after you restart Pi. To read or resume the conversation, you’ll also need the subagent’s session file.

### Reading the activity panel

The panel above the editor shows running (●) and queued (○) agents alongside [background jobs](jobs.md). By default, it shows details for background agents and just the names of foreground agents. Set `widgetMode` to `"all"` for details on both or `"off"` to hide the panel.

The counts for turns (↻), tool calls (⚙), tokens and elapsed time start at the last launch or resume. The context percentage comes from the latest usable model response, so it can lag behind tool results. A dash means Pi doesn’t have a reading yet. Open `/agents` for individual tool names and lifetime usage.

Expand a completion notice to preview the answer. The symbols indicate success (✓), error (✗), time limit (◷) or cancellation (○).

## Profiles

A profile is a Markdown file. The settings at the top tell Pi how to run the agent. The body gives the agent its instructions.

For example, to create a reviewer that can read code but can’t edit files, save this as `~/.pi/agent/agents/reviewer.md`. Replace the model IDs with ones you use in Pi:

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

The filename gives this profile the name `reviewer`. You can override it with `name` or disable it with `enabled: false`. Reload Pi after editing the files.

Pi reads profiles from these directories in order. If two profiles have the same name, the later one wins.

1. `~/.pi/agent/agents/`
2. `.agents/agents/` in a trusted project
3. `.pi/agents/` in a trusted project

Adding any profile file hides `general-purpose`, even if the file is disabled or invalid. Unknown fields disable a profile.

### Choosing a model

The reviewer uses the first model unless the caller chooses the second. Pi won’t retry with the second model if the first fails. To require a particular model, use `model: provider/id`. Omit `model` to use the parent’s model unless the caller supplies a full provider/model ID.

A profile can also set `thinking`, `isolated`, `inherit_context` and `run_in_background`. Values in the profile take precedence over launch arguments. Use `persist_session` to override the default for saving runs.

### Instructions and conversation access

The Markdown body normally replaces the parent’s instructions. Set `prompt_mode: append` to add it to those instructions instead. Pi generates a tool list for the subagent. With [System](context.md#system), the subagent also keeps the Pi documentation index, but not descriptions of tools available only to the parent.

To share the conversation, set `inherit_context: true`. The subagent can then call `parent_history` to read the conversation as it stood at launch. Resuming the same live session keeps that snapshot. Reopening from disk can’t restore it.

An isolated subagent has only built-in tools, with no extensions, skills or delegation. If you grant it context, it receives the active conversation as text instead of a `parent_history` tool. **Isolation doesn’t restrict filesystem access.** An agent with Bash can still access local files.

### Tools and delegation

- `tools` selects built-ins by exact name. Use a list, a comma-separated string or `[]` for none. Extensions can still add tools unless you set `extensions: false`.
- `disallowed_tools` blocks exact names, including extension tools. Set `skills: false` to disable skill discovery.
- Custom profiles can’t delegate by default. Use `allowed_subagents: [reviewer]` to allow a particular profile or `allowed_subagents: all` to allow any profile within the depth limit. Each caller controls only its own subagents.

`maxSubagentDepth` limits how many levels of subagents can delegate to one another. A [JavaScript job](jobs.md#ownership-and-cancellation) can launch subagents with its creator’s delegation rights and depth. With a limit of two, a job started by a first-level subagent can launch an allowed second-level agent. A job started by that second-level agent can’t delegate further.

A program has no conversation to share with its subagents. It must collect their answers before it exits. See [which jobs and agents keep running](jobs.md#ownership-and-cancellation).

## Results and evidence

A background launch returns an ID. The main agent can keep working until a notification arrives or ask for the result by ID. Here’s how to start the [reviewer](#profiles) in Code Mode and wait up to five seconds:

```js
const run = await tools.agent({
  subagent_type: "reviewer",
  description: "Review the parser",
  prompt: "Check the parser changes against the requirements in SPEC.md."
})
if (!run.id) return run
return await tools.agent_result({ agent_id: run.id, wait: true, timeout_ms: 5000 })
```

If the wait expires, the reviewer keeps working. To limit the run itself, set `max_minutes` at launch. Pi asks the agent to finish at that point and stops it one minute later if it’s still running. Use `agent_steer` to send a message or `agent_stop` to cancel the run and its descendants.

A notification includes the answer if it fits. Look for `truncated: true` on longer answers. Large batches may list only IDs or a count.

| What you need | Call |
| --- | --- |
| The current status and any answer | `agent_result({ agent_id })`. Pass one ID or an array. |
| Answers once all selected agents finish | `agent_result({ agent_id, wait: "all" })`. `true` also waits for all. |
| Unread answers as soon as one is ready | `agent_result({ agent_id, wait: "any" })`. You still get the status of agents whose answers you’ve read. |
| The conversation behind an answer, including tool calls and results | `agent_history({ agent_id })`. This returns a path and row count for a temporary [transcript](context.md#history). |

At launch, the main agent can set `name` to give the subagent a handle to use in place of its ID. Subagents and programs refer to their own agents by ID.

Receiving a notification doesn’t mark an answer as read. Reading a finished result by ID or handle suppresses its pending notification.

### Searching a batch of answers

`agent_result({})` returns `{ path, count }` for a read-only file with one JSON object per line. You can search it without putting every answer into the model’s context. The call doesn’t wait for agents or mark answers as read. Both this file and the transcript from `agent_history` expire when the caller’s run ends.

The main agent sees its live and saved runs on this branch. A subagent or JavaScript job sees only the agents it launched. Rows are ordered by start time. Each agent ID appears once, with its latest status, description, handle if assigned, reported usage and any answer or error.

For example, this Code Mode script uses `jq` to find answers that mention a timeout:

```js
const { path } = await tools.agent_result({})
const filter = 'select(.result? | strings | contains("timeout")) | {id, description}'
return (await tools.bash({ command: `jq -c '${filter}' ${JSON.stringify(path)}` })).output
```

### Resuming a conversation

Call `agent` with `resume` set to the ID or handle of a finished agent, a new description and a follow-up prompt. The agent keeps its profile, model and thinking level. The next answer replaces the previous one under the same ID. Start a new agent if you need different capabilities.

Keep the parent and child session files together. Pi checks that the saved conversation ends where the parent recorded it, ignoring any later cache-warming entries. You’ll need access to the original model and the profile must still allow it.

## Settings and integrations

Use `~/.pi/agent/subagents.json` for global settings or `.pi/subagents.json` in a trusted project. These are the defaults:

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

**Concurrency.** Foreground, background and nested agents share `maxConcurrent`. When all slots are full, requests from the main agent queue. Nested requests normally run in the foreground and fail immediately at capacity. The setting also determines the base number of [Code Mode workers](jobs.md#code-mode-workers), even with Jobs alone.

**Saved runs.** `rememberAgents` saves top-level sessions by default. Pi keeps saved subagent sessions in a separate directory so they don’t appear in the main resume picker.

**Print and JSON modes.** `headlessWaitMinutes` limits how long Pi waits for outstanding agents before exiting. Zero means wait indefinitely. Jobs and their subagents don’t keep the session open.

### Usage and cost

In a snapshot or Code Mode result, `ownUsage` covers the agent alone and `usage` includes its descendants. Both totals span resumes. `toolUses` counts the agent’s own tool calls across runs that recorded the count.

By default, each agent reports its own usage to Pi when a run ends, including on cancellation, timeout or failure. Pi records the new charges in session statistics, outside the model’s context. They include tool use, compaction and active cache warming. Idle agents don’t warm the cache. Set `reportUsage: false` to keep live statistics without reporting usage to the parent.

Pi dates the whole charge at completion. If you switch branches, Agents holds the charge in memory until you return to the original branch. Closing or reloading Pi first loses that charge. An abrupt exit can also lose usage for runs still in progress. See [how Pi counts usage](session-plan.md) for examples.

### Checking for active work

Another extension can call `pi.events.emit('bitter-pi:agents:status', callback)` for a synchronous reply of `{ busy: boolean }`. Queued, running and finishing agents count as busy, as do undelivered results on any branch. Only `busy: false` confirms that Agents is idle.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
