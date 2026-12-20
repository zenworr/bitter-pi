# Agents

The Agents extension lets Pi delegate work to subagents. Each subagent runs in a separate Pi session with its own conversation, model and tools. Subagents share the project filesystem with the main agent.

## Usage

Ask Pi to delegate a task, or open `/agents`, select a profile under **Profiles** and choose **Message**. A profile defines the agent’s instructions, model and available tools. The built-in `general-purpose` profile inherits the caller’s instructions and model. It doesn’t receive the caller’s conversation unless the caller shares it.

The main conversation stays available while subagents run. By default, Pi receives a notification when each one finishes. Expand it with Ctrl+O to see the result preview.

### Managing subagents

Open `/agents` to browse active and saved runs on the current branch. Tab switches between **Runs**, **Profiles** and **Settings**. Press Enter to open a run, ← or → to select an action and Esc to go back.

| Action | Description |
| --- | --- |
| **Message** | Send instructions to a running agent. |
| **Stop** | Cancel the run and its descendants. |
| **Resume** | Continue a finished conversation with the same profile, model and reasoning effort. |
| `c` | Browse the conversation. Use ← and → to select a message, ↑ and ↓ to scroll and `c` to copy the preview. |
| `v` | View the run details as JSON. |

The activity panel shows running (●) and queued (○) agents. Time, turns, tool calls and tokens count from the most recent start or resume. The run details include lifetime totals. Message previews and copies are limited to 16,384 characters and may omit parts of tool results.

### Sessions and branches

Compaction leaves subagents running. Using `/tree` to move to a branch without the launch leaves the agent on the original branch. It can finish there but can’t send messages to the new branch.

Saved results remain available after a restart. Reading or resuming a saved conversation also requires the subagent’s session file. Pi checks that the file still ends at the recorded position and that the profile permits the original model.

## Tool reference

### `agent_run`

Starts or resumes a subagent and returns `{ id, invocation }` immediately, even when queued. Use `id` for follow-ups. Names are display labels and can repeat.

| Parameter | Description |
| --- | --- |
| `prompt` | Required. Assignment or follow-up message. |
| `description` | Required. Short description for the terminal. |
| `subagent_type` | Profile name for a new agent. |
| `resume` | ID of a finished agent, instead of `subagent_type`. |
| `name` | Optional display name. |
| `model`, `thinking` | Provider/model ID and reasoning effort. Profile restrictions take precedence. |
| `inherit_context` | Share a snapshot of the caller’s conversation. Default: `false`. |
| `isolated` | Use built-in tools only, without extensions, skills, delegation or peer messaging. Default: `false`. |
| `notify` | Send a completion notice. Default: `true`. |
| `max_minutes` | Warn the agent after this many minutes. Stop it one minute later if still running. No deadline by default. |

The first run has `invocation: 1`. Each accepted resume increments `invocation` and starts with a new inbox. The ID stays the same.

### Results and transcripts

To start a subagent and collect its result in one Code Mode call:

```js
const agent = await tools.agent_run({
  subagent_type: "general-purpose",
  description: "Review unstaged changes",
  prompt: "Review git diff for regressions. Report file names and line numbers."
})
return await tools.wait({ completionOf: agent.id })
```

Omit `wait` to continue asynchronously. A completion notice may be truncated. `wait({ completionOf: id })` retrieves the full answer. Use `history({ id })` to inspect the [transcript](context.md#history), including tool calls and results. Agents provides this form of `history` even without the History extension.

See [Coordination](coordination.md) for messaging, waiting on multiple tasks, cancellation and result lookup.

## Profiles

Profiles are Markdown files with YAML front matter. The file name sets the profile name unless `name` overrides it. The body supplies the agent’s instructions.

`~/.pi/agent/agents/reviewer.md`:

```md
---
description: Read-only code review
tools: [read, grep, find, ls]
extensions: false
skills: false
---
Review the specified files for correctness. Include a file and line number for each finding.
```

Pi loads profiles in this order. Later definitions override earlier ones with the same name.

1. `~/.pi/agent/agents/`
2. `.agents/agents/` in trusted projects
3. `.pi/agents/` in trusted projects

The built-in `general-purpose` profile is available **only when there are no profile files**. An unknown field disables the profile. Set `enabled: false` to disable one explicitly. Run `/reload` after editing profiles.

### Model selection

- Omit `model` to inherit the caller’s model unless the launch specifies another one.
- Set `model` to an exact `provider/model-id` to pin it, or supply a list of allowed IDs. The first is the default. The list does not enable automatic retries with other models.
- Set `thinking` to pin the reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.

### Instructions and conversation access

The profile body replaces the parent’s instructions by default. Set `prompt_mode: append` to keep them and append the body. Pi lists the subagent’s own tools. The [System extension](system.md) also includes the Pi documentation index.

With `inherit_context: true`, a subagent can read the parent’s conversation as it stood at launch. It finds `parentId` in its own [process listing](coordination.md#processes) row and calls `history({ id: parentId })`. The snapshot survives a live resume but isn’t restored from disk. JavaScript jobs have no parent conversation to share.

An isolated agent uses built-in tools only. If granted context, it receives the active conversation as text. **Isolation does not restrict filesystem access.** Profiles can pin both `isolated` and `inherit_context`.

### Tools and delegation

| Field | Effect |
| --- | --- |
| `tools` | Select built-in tools by exact name. Accepts a list, a comma-separated string or `[]`. |
| `extensions`, `skills` | Set either to `false` to disable it. Extensions can add tools beyond the `tools` list. |
| `disallowed_tools` | Exclude tools by name, including extension tools. Excluding a shared tool affects both agents and jobs. |
| `allowed_subagents` | Allow delegation to named profiles, such as `[reviewer]`, or `all`. Custom profiles can’t delegate by default. |
| `persist_session` | Override the default for saving the subagent’s conversation. |

Non-isolated agents can discover peers, send messages and wait for replies even with extensions disabled.

## Settings

Set defaults in `~/.pi/agent/subagents.json`. Trusted projects can override individual settings in `.pi/subagents.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `maxConcurrent` | `10` | Concurrent subagent slots (1–1,024). Also affects [Code Mode workers](jobs.md#code-mode-workers). |
| `maxSubagentDepth` | `2` | Maximum delegation depth (0–16). The main agent starts at zero. Jobs keep their creator’s depth. |
| `rememberAgents` | `true` | Save top-level subagent conversations separately from Pi’s main resume picker. |
| `reportUsage` | `true` | Include subagent charges in the parent’s [session totals](context.md#usage-and-cost). |
| `headlessWaitMinutes` | `0` | Wait limit in print and JSON modes, including follow-ups (0–1,440 minutes). Zero means no deadline. |
| `widgetMode` | `"all"` | Set to `"off"` to show only the active count. |
| `showModel` | `false` | Show the model and reasoning effort. |
| `showCost` | `false` | Show estimated cost. |

Waiting agents retain their slots. When all slots are occupied, requests from the main agent queue. Requests from subagents fail immediately. In print and JSON modes, Pi can answer subagent questions while waiting. Jobs and their subagents don’t keep Pi open.

### Usage and cost

In `processes()` results, `ownUsage` covers the agent alone and `usage` includes its delegates. Both totals span resumes. `toolUses` counts the agent’s own calls. Setting `reportUsage: false` preserves these counters.

## Integration

When embedding Pi, bind the [idle callback](jobs.md#integration). Extensions can call `pi.events.emit('bitter-pi:agents:status', callback)` for a synchronous `{ busy: boolean }` response. Queued, running and finishing agents and pending notices count as busy.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
