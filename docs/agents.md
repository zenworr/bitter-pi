# Agents

A subagent is a separate Pi session that works on a task for your current session. Each one has its own conversation. By default, the parent can keep working while the subagent runs and gets a notification when it finishes.

You can ask Pi to delegate work without any setup. If you haven’t written any profiles, Pi offers a `general-purpose` subagent that inherits the parent’s instructions. A [profile](#profiles) lets you choose a different model, give it a particular role or limit its tools.

## Following a run

Open `/agents` to see recent runs on the current branch. Press Enter to open a run, then use ← and → to choose an action. You can send another instruction, stop the agent, move it to the background or resume a finished conversation. Esc goes back. Outside the menu, Ctrl+B moves foreground work to the background.

Press `v` for a snapshot or `c` to open the read-only conversation. In the viewer, ← and → select a message, ↑ and ↓ scroll, and `c` copies the selected preview. Previews and copies stop at 16,384 characters. Pi may shorten tool results further.

Tab or ← and → switch between Runs, Profiles and Settings. The last two tabs are read-only. Choose **Message** on a profile to start a run.

Finished runs can disappear from the menu after ten minutes or when you reload Pi. The model can still look up [saved results and conversations](#results-and-evidence).

### Reading the activity panel

Running (●) and queued (○) agents share the [space above the editor](jobs.md#inspecting-jobs) with jobs. If they don’t all fit, the panel shows how many of each are hidden. By default, it shows details for background agents and just the names of foreground agents. Set `widgetMode` to `"all"` for details on both or `"off"` to hide the panel.

The panel shows turns (↻), tool calls (⚙), the agent’s own tokens and elapsed time since the last launch or resume. The context percentage comes from the latest usable model response. It can lag behind tool results, and a dash means Pi doesn’t have a reading yet. Open `/agents` for individual tool names and lifetime usage.

Completion notices show success (✓), error (✗), a time limit (◷) or stopped work (○). For a single agent, the notice includes the task title, tool and token totals and elapsed time when there’s room. Expand it to preview the result.

## Profiles

Pi reads Markdown profiles from these directories in order. If two profiles have the same name, the later one wins.

1. `~/.pi/agent/agents/`
2. `.agents/agents/` in a trusted project
3. `.pi/agents/` in a trusted project

Once you add profile files, only your enabled profiles are available. Disabling a profile or making a mistake in it won’t bring back the built-in profile. Unknown fields disable the profile. Edit the files directly and reload Pi to see your changes.

For example, save this as `~/.pi/agent/agents/reviewer.md`, replacing the model IDs with ones you use in Pi:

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

The filename gives this profile the name `reviewer`. You can override it with `name` or disable it with `enabled: false`.

### Choosing a model

The example lets the caller choose either model and defaults to the first. Pi won’t retry with the second model if the first fails. Use a single `model: provider/id` to require that model. Omit `model` to inherit the parent’s model unless the caller supplies a full provider/model ID.

A profile can also set `thinking`, `isolated`, `inherit_context` and `run_in_background`. Values in the profile take precedence over launch arguments. Use `persist_session` to override the default for saving runs.

### Instructions and conversation access

The Markdown body normally replaces the parent’s instructions. Set `prompt_mode: append` to keep them and add the body, excluding Pi’s generated tool list.

Sharing instructions doesn’t share the conversation. With `inherit_context: true`, a subagent can call `parent_history` to read a snapshot taken at launch. It won’t see later messages. Resuming the same live session keeps the snapshot, but reopening from disk can’t restore it.

An isolated subagent has only built-in tools, with no extensions, skills or delegation. If you grant it context, it receives the active conversation as text instead of a `parent_history` tool.

### Tools and delegation

- `tools` selects built-ins by exact name. Use a list, a comma-separated string or `[]` for none. Extensions can still add tools unless you set `extensions: false`.
- `disallowed_tools` blocks exact names, including extension tools. Set `skills: false` to disable skill discovery.
- Custom profiles can’t delegate by default. Use `allowed_subagents: [reviewer]` to allow a particular profile or `allowed_subagents: all` to allow any profile within the depth limit. Each caller controls only its own children.

**Isolation is not a filesystem sandbox.** A subagent with Bash can still access local files. Consider what your profiles, project instructions, extensions and model providers can see before sharing context.

## Results and evidence

Here’s how a model using Code Mode can start the reviewer above and wait up to five seconds for its answer:

```js
const run = await tools.agent({
  subagent_type: "reviewer",
  description: "Review the parser",
  prompt: "Check the parser changes against the requirements in SPEC.md."
})
if (!run.id) return run
return await tools.agent_result({ agent_id: run.id, wait: true, timeout_ms: 5000 })
```

The wait can expire while the reviewer keeps working. To limit the run itself, set `max_minutes` when launching it. Pi asks the agent to finish at that point and stops it one minute later if it’s still running.

Background notifications usually contain one JSON line per agent. A short answer fits in the notification. If you see `truncated: true`, the answer was too long to include. Very large batches may list only the IDs or a count and the tool to retrieve them.

| Call | What it returns |
| --- | --- |
| `agent_result({})` | Active and recent runs, without waiting or marking results as read. |
| `agent_result({ agent_id })` | A result by ID or handle. Pass an array for several runs. |
| `agent_result({ agent_id, wait: "any" })` | The first available unread result. Previously read answers are omitted, but their status is still available. |
| `agent_history({ agent_id })` | A read-only JSONL transcript, including tool calls and results. The path expires when the run ends. |

Receiving a notification doesn’t mark an answer as read. Reading a finished result suppresses a notification that hasn’t gone out yet. Use `agent_steer` to send a message during a run or `agent_stop` to cancel it and its descendants.

To continue a finished conversation, call `agent` with `resume` set to its ID or handle, a new description and a follow-up prompt. The agent keeps its profile, model and thinking level. The new result replaces the previous one under the same ID. Start a new agent if you need different capabilities.

Keep the parent and child session files together. Before reading or resuming a saved run, Pi checks that the child session still ends at the recorded point on the branch. Later cache-warming entries don’t interfere. Reopening also requires the saved model to be available and allowed.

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

Foreground, background and nested agents share the same limit. When all slots are full, top-level requests queue. Nested requests normally run in the foreground and fail immediately at capacity.

`rememberAgents` saves top-level sessions by default. Saved children of a persistent session live in a separate directory so they don’t show up in the parent’s resume picker. In print and JSON modes, `headlessWaitMinutes` limits how long Pi waits for outstanding work before exiting. Zero means wait indefinitely.

### Usage and cost

In Code Mode, `agent_result` reports `ownUsage` for the agent alone and `usage` for the agent and its descendants. Both totals span resumes. Adding a child’s usage to the parent’s inclusive total would count it twice.

By default, each agent reports its own new charges to Pi when a run ends, including on cancellation, timeout or failure. Pi records one entry per provider and model in session statistics. This adds nothing to the model’s context. Charges include recorded tool use, compaction and active cache warming. Idle agents don’t warm the cache. Set `reportUsage: false` to turn off reporting to the parent while keeping live statistics.

Pi attributes the whole charge to the completion time, even if you sent another message during the run. If you switch branches, Agents holds the charge in memory until you return to the original branch. Closing or reloading Pi first loses that charge. If Pi exits abruptly, it can also lose usage for runs still in progress.

### Checking for active work

`pi.events.emit('bitter-pi:agents:status', callback)` calls back synchronously with `{ busy: boolean }`. Active and queued runs, runs still finishing and undelivered results count as busy, including results waiting on another branch. If there’s no reply, don’t assume it’s safe to reload.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
