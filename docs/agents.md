# Agents

The Agents extension lets Pi delegate work to subagents. Each subagent runs in a separate Pi session with its own conversation, model and tools. Subagents share the project filesystem with the main agent.

## Usage

Ask Pi to delegate a task, or open `/agents`, select a profile under **Profiles** and choose **Start agent**. A profile defines the agent’s instructions, model and available tools. If you haven’t created any profile files, the built-in `general-purpose` profile inherits the caller’s instructions and model. It doesn’t receive the caller’s conversation unless the caller shares it.

The main conversation stays available while subagents run. By default, Pi receives a notification when each one finishes. Press Ctrl+O to expand the notice. If the answer was too long to include, open the run in `/agents`.

### Managing subagents

Open `/agents` to browse active and saved runs on the current branch. When the activity panel shows an agent and the prompt is empty, press Down (↓) to open the same menu.

Tab switches between **Runs**, **Profiles** and **Settings**. Press Enter to open a run, select an action with ← or → and press Enter again to execute it. **Message** and **Stop** return to the run list. Esc goes back. For nested runs, you can only browse the conversation and view details.

| Action | Description |
| --- | --- |
| **Message** | Send instructions to a running agent. |
| **Stop** | Cancel the run and its descendants. |
| **Resume** | Continue a finished conversation with the same profile, model and reasoning effort. |
| **Conversation** or `c` | Browse the conversation. Use ← and → to select a message, ↑ and ↓ to scroll and `c` to copy the preview. |
| `v` | View a JSON snapshot. Pi shortens strings longer than 4,096 characters. |

In the terminal, **Conversation** follows new messages as they finish. Scrolling or selecting an earlier message pauses updates. Press End or return to the newest message to follow again. Previews and copies are limited to 16,384 characters and may omit parts of tool results.

The activity panel shows running (●) and queued (○) agents. On compact rows, ↻ counts turns, ⚙ counts tool calls and the percentage shows context use. `12m 14s / 15m` means 12 minutes and 14 seconds have elapsed and the warning is due at 15 minutes. Time, turns, tool calls and tokens count from the most recent start or resume. The run details include lifetime totals.

### Sessions and branches

Compaction leaves subagents running. If you use `/tree` to branch from a message written before a subagent started, it can finish on the original branch but can’t send messages to the new one.

With `pi --no-session`, subagent conversations stay in memory even if a profile sets `persist_session: true`. You can resume a memory-only subagent until you reload extensions or end the main session.

When Pi saves the main session, top-level results survive a restart even if you don’t save the subagent conversations. To read a saved transcript, Pi needs the subagent’s session file at the recorded position. To resume, the original profile must also be available and still allow the original model.

A **warm resume** continues a conversation still in memory. It appends to the same file if there is one. If you return to an earlier branch of the main session, you can still see the earlier result, but you can’t resume from that point if the subagent has already advanced in the same file.

A **cold resume** reopens a saved conversation after eviction from memory, an extension reload or a restart. Each cold resume creates one additional file containing a full copy of the saved conversation. Pi appends new messages to the copy and keeps the original, so another branch can resume from the original position.

## Tool reference

### `agent_run`

Starts or resumes a subagent and returns `{ id, invocation }` immediately, even when queued. Use `id` for follow-ups. Names are display labels and can repeat.

| Parameter | Description |
| --- | --- |
| `prompt` | Required. Assignment or follow-up message. |
| `description` | Required. Short description visible in the terminal and to peers on this branch. |
| `subagent_type` | Profile name. Required for a new agent. |
| `resume` | Finished agent’s ID instead of `subagent_type`. Pi keeps its profile, model and reasoning effort. |
| `name` | Optional display name. |
| `model`, `thinking` | Provider/model ID and reasoning effort. Profile restrictions take precedence. |
| `inherit_context` | Share a snapshot of the caller’s conversation. Default: `false`. |
| `isolated` | Use built-in tools only, without extensions, skills, delegation or peer messaging. Default: `false`. |
| `notify` | Send a completion notice. Default: `true`. |
| `max_minutes` | Include the limit in the task and queue a warning after this many minutes. The warning arrives after the current response or tool call. Pi stops the run one minute after queuing the warning, even if the agent hasn’t seen it yet. No deadline by default. |

The first run has `invocation: 1`. Resuming increments `invocation` and keeps the same ID. Pending messages from the previous run don’t carry over.

### Results and transcripts

`result` is the final answer. If a message starts another turn after the agent has answered, `earlierAnswers` contains the preceding complete answers from this invocation, oldest first. They remain available even if the last turn fails. An empty final answer is an error. On interruption, `partial: true` marks any unfinished output.

Notices and results use `state`. An agent that finishes during the warning minute has `state: "completed"` and `limit: "time"`. Notices over 4 KiB omit the answer text and set `truncated: true`.

This [Code Mode](../README.md#enabling-code-mode) example uses the built-in profile. If you have custom profiles, substitute one of their names.

```js
const agent = await tools.agent_run({
  subagent_type: "general-purpose",
  description: "Review unstaged changes",
  prompt: "Review git diff for regressions. Report file names and line numbers."
})
return await tools.wait({ completionOf: agent.id })
```

To continue without waiting, replace the last line with `return agent.id`. Completion notices omit long answers. Retrieve the full answer later with `wait({ completionOf: id })`. Use `history({ id })` to inspect the [transcript](context.md#history), including tool calls and results. Agents provides this form of `history` even without the History extension.

See [Coordination](coordination.md) for messaging, waiting on multiple tasks, cancellation and result lookup.

## Profiles

Creating your first profile file replaces the built-in `general-purpose` profile, even if the new profile is disabled. Profiles are Markdown files with YAML front matter. The file name sets the profile name unless `name` overrides it. The body supplies the agent’s instructions.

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

Pi loads profiles in this order. The last definition of a name wins, even if it’s invalid or disabled.

1. `~/.pi/agent/agents/`
2. `.agents/agents/` in trusted projects
3. `.pi/agents/` in trusted projects

An unknown field disables the profile. Set `enabled: false` to disable one explicitly. To apply changes, start a new session or run `/reload` after active agents and jobs finish.

### Model selection

- Omit `model` to inherit the caller’s model unless the launch specifies another one.
- Set `model` to one exact `provider/model-id` to pin it. A list lets the caller choose among those IDs and defaults to the first.
- Set `thinking` to pin the reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.

### Instructions and conversation access

The profile body replaces the parent’s instructions, including project instructions such as `AGENTS.md`, by default. Profiles with `prompt_mode: append` keep those instructions and append the body. `agent_run` marks these profiles with `inherits instructions`.

With `inherit_context: true` and `history` allowed, a subagent can read a snapshot of the parent’s conversation at launch. JavaScript jobs have no conversation to share.

- A non-isolated agent looks up `parentId` in its own [process listing](coordination.md#processes) row and calls `history({ id: parentId })`. This access lasts while the session remains in memory, not after Pi reopens it from disk.
- An isolated agent receives only the active conversation text and summaries, without tool calls or results.

Set `isolated` and `inherit_context` when launching a new agent. Resuming ignores both arguments. Profiles can pin either setting. **Isolation does not restrict filesystem access.**

### Tools and delegation

| Field | Effect |
| --- | --- |
| `tools` | Built-in tools as a list or comma-separated string. Default: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`. |
| `extensions`, `skills` | Set either to `false` to disable it. Extensions can add tools beyond the `tools` list. |
| `disallowed_tools` | Exclude tools by exact name, including extension tools. Wildcards and retired tool names disable the profile. Excluding `wait` disables it for both agents and jobs. |
| `allowed_subagents` | Allow delegation to named profiles, such as `[reviewer]`, or `all`. Custom profiles can’t delegate by default. |
| `persist_session` | Save the conversation to disk. Defaults to `rememberAgents` for agents launched directly by the main session and `false` for all others. |

`tools: []` removes only built-in tools. Non-isolated agents retain peer communication by default even with `extensions: false`.

Pi’s `--exclude-tools` option accepts patterns. For example, `--exclude-tools 'job_*'` excludes `job_run` but leaves the shared `processes`, `send`, `wait` and `stop` tools available.

## Settings

Set defaults in `~/.pi/agent/subagents.json`. Trusted projects can override individual settings in `.pi/subagents.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `maxConcurrent` | `10` | Concurrent subagent slots (1–1,024). Also affects [Code Mode workers](jobs.md#code-mode-workers). |
| `maxSubagentDepth` | `2` | Maximum depth (0–16). Both 0 and 1 allow the main agent to delegate but prevent subagents from delegating. Jobs keep their creator’s depth. |
| `rememberAgents` | `true` | Save top-level subagent conversations separately from Pi’s main resume picker. |
| `reportUsage` | `true` | Include subagent charges in the parent’s [session totals](context.md#usage-and-cost). |
| `headlessWaitMinutes` | `0` | In print and JSON modes, stop outstanding agents after this many minutes of waiting, including follow-ups (0–1,440). Zero means no deadline. |
| `widgetMode` | `"all"` | Set to `"off"` to show only the active count. |
| `showModel` | `false` | Show the model and reasoning effort. |
| `showCost` | `false` | Show estimated cost. |

Waiting agents retain their slots. When all slots are full, launches from depth 0 (the main session or its JavaScript jobs) queue. Launches from deeper levels fail immediately.

In print and JSON modes, Pi can answer subagent questions while waiting. Jobs and their subagents don’t keep Pi open.

### Usage and cost

In `processes()` results, `ownUsage` covers the agent alone and `usage` includes its delegates. Both totals span resumes. `toolUses` counts the agent’s own calls. Setting `reportUsage: false` preserves these counters.

## Integration

Subagents share the parent’s configured providers and virtual model routes. Pi 1.10 exposes the model registry to extensions but not the runtime that the SDK needs to start a child session. The [Agents extension](../src/agents/runner.ts) reads one private field, `ModelRegistry.runtime`. If that runtime isn’t available, the subagent fails to start rather than switching providers or credentials.

When embedding Pi, bind [`commandContextActions.waitForIdle`](jobs.md#integration) to `() => session.waitForIdle()`. Otherwise, a cancelled `/tree` move can delay messages until the next turn.

Extensions can call `pi.events.emit('bitter-pi:agents:status', callback)` for a synchronous `{ running: boolean, busy: boolean }` response. `running` counts queued and executing agents and cancellation cleanup. `busy` also includes pending notices (even on parked branches), visible root inbox messages and shutdown. Use `busy` for maintenance checks.

Subscribe with `pi.events.on` on the **root session** to observe delegated work, including nested and program-owned agents:

- `bitter-pi:agents:start` fires once on acceptance, with `state` of `queued` or `running`. Admission from the queue is not a second start. Rejected launches emit nothing.
- `bitter-pi:agents:end` fires once at logical completion, with `state` of `completed`, `error`, `stopped` or `aborted`. A queued cancellation also ends. Any completion notice has already been posted or collected. Check `:status` before declaring the session idle: notices or cancellation cleanup may remain.
- `bitter-pi:agents:idle` carries only `{ sessionId }` when `running` becomes false, including after late cleanup. If notices remain, it fires again when the last one drains while no agents are running. **Idle does not mean the inbox is empty.** Query `:status` on this event and on Pi's `agent_settled` to account for other mail and turns.

Start and end carry `{ sessionId, id, invocation, parentId, parentInvocation?, state }`. `sessionId` identifies the root, `id` matches the launch receipt and `invocation` increments on resume. The immediate parent can be the root, a job or another agent; `parentInvocation` identifies the parent’s current invocation when the parent is an agent. No prompts, names, results or error messages are included. These events are live, not replayed from history. Clear tracking on session shutdown or disposal.

See [Extension events](events.md) for examples, shared event buses and the events other extensions send.

### Root-only extensions

A trusted extension on the root Pi bus can keep a user extension out of new subagent and JavaScript job loaders, including nested work. For example, to keep a terminal display hook in the root:

```ts
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

// Inside the root extension factory:
pi.events.on('bitter-pi:children:root-only', exclude => {
  if (typeof exclude === 'function') exclude(join(getAgentDir(), 'extensions', 'display.ts'));
});
```

Call `exclude` synchronously with a fixed absolute path to a `.js` or `.ts` file directly inside the user extensions directory. Pi applies an exact exclusion before import, not a glob. Use the discovered path, not a symlink target. This does not filter packages, built-ins, project extensions or directory entries such as `display/index.ts`. It doesn't change settings on disk or unload an existing session. Do not derive exclusions from model input.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
