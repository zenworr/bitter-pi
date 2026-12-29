# Agents

The Agents extension lets Pi delegate work to subagents. Each subagent runs in a separate Pi session with its own conversation, model and tools. Subagents share the project filesystem with the main agent.

## Usage

Ask Pi to delegate a task, or open `/agents`, press Tab for **Profiles** and open a profile with Enter. Press Enter again on **Start agent** and describe the task.

A profile defines the agent’s instructions, model and available tools. If you haven’t created any profile files, the built-in `general-purpose` profile inherits the caller’s instructions and model. It doesn’t receive the caller’s conversation unless the caller shares it.

The main conversation stays available while subagents run. By default, Pi receives a notification when each one finishes. In fullscreen Pi, click a row marked ▸ to see its details. Ctrl+O expands or collapses all results and notices. If the answer was too long to include, open the run in `/agents`.

### Managing subagents

Open `/agents` to browse active and saved runs on the current branch. When the activity panel shows an agent and the prompt is empty, press Down (↓) to open the same menu.

Tab switches between **Runs**, **Profiles** and **Settings**. Press Enter to open a run, select an action with ← or → and press Enter again to execute it. **Message** and **Stop** return to the run list. Esc goes back. You can inspect and stop nested runs and runs on other branches. **Message** and **Resume** are only available for top-level runs on this branch.

| Action | Description |
| --- | --- |
| **Message** | Send instructions to a running agent. Only non-isolated agents can also receive messages while queued. |
| **Stop** | Cancel the selected run and its descendants, leaving its parent and siblings alone. If the run failed, stop its remaining work and discard unread mail. |
| **Resume** | Continue a finished conversation with the same profile and model. |
| **Conversation** or `c` | Read the conversation. Use ← and → to select a message or tool, Enter to open or close a tool, ↑ and ↓ to scroll and `c` to copy the selected preview. |
| `v` | View a JSON snapshot. Pi shortens strings longer than 4,096 characters. |

**Conversation** follows new messages as they finish. Each tool takes one line. A check mark (✓) means success. A failure (✗) includes a short reason when available. An ellipsis (…) means there’s no result yet. A question mark (?) means Pi can’t tell how the call ended.

Press **Enter** on a tool to see its arguments and output. Opening a tool, scrolling or selecting an older message pauses the view, not the agent. Press **End** to catch up and follow new messages again. Previews and copies can be shortened. [History](context.md#history) can show more of a long result.

The activity panel shows running (●) and queued (○) agents. A named agent’s profile appears beside its name, both here and in **Runs**. The launch message records whether it had to queue. On compact rows, `4↻ 7⚙ 48k 4%` means 4 turns, 7 tool calls, about 48,000 tokens and 4% of context used. `12m 14s` is the elapsed time. Time, turns, tool calls and tokens count from the most recent start or resume. The run details include lifetime totals.

Open a running agent to see **Activity** and **Last progress**. A long model request, a tool call and a wait for another agent can all look quiet in the conversation. Pi shows when it last saw an update, including streamed output. A quiet interval alone doesn’t tell you whether the agent is stuck.

### When an agent fails

When a run ends in error, for example because the provider refused a request or the model ran out of context, the agent releases its slot. **Its subagents keep working.** They can still change files and incur charges. A normal finish is different: the agent waits for its subagents before finishing.

In `/agents`, open the failed run to check **Live subagents** and **Pending mail**. You can:

- **Resume** a top-level agent with a follow-up. It gets its unread mail, including any results sent while it was away, and regains control of its subagents. If its team is still running and all slots are full, the resume is refused rather than queued. You can try again when a slot opens.
- **Stop** the whole team from the failed run, or open one worker and stop only its part of the work. Stopping the team discards unread instructions. It doesn’t erase the original error or undo changes already made.

Pi doesn’t restart a failed agent when a message arrives. Pending mail and control of the team stay in memory only. Quitting, switching sessions or running `/reload` stops the work and clears that mail. [How agents supervise a failed team](coordination.md#supervising-a-team)

### Sessions and branches

Compaction leaves subagents running. If you use `/tree` to branch from a message written before a subagent started, it can still change files in the same project but can’t send messages to the new branch. `/agents` lists running and queued agents on other branches separately. The model’s access stays on its own branch.

If an agent is still queued on another branch when a slot opens, it stops instead of starting there.

When a top-level run finishes on another branch, `/agents` marks its result **not saved**. Return to the original branch before quitting or reloading to record it there. If only a running or queued record remains after restart, `/agents` shows **Outcome unknown** and `wait` reports `state: "unknown"`. The worker may have finished. History and Resume still check the recorded conversation; a later answer in the subagent’s file may be inaccessible from that branch.

With `pi --no-session`, subagent conversations stay in memory even if a profile sets `persist_session: true`. You can resume a memory-only subagent until you reload extensions or end the main session.

Top-level results recorded in the saved main session survive a restart even if you don’t save the subagent conversations. You can inspect or resume a saved subagent even after several forks. Keep the subagent’s session file at the recorded position and the session files linking those forks. The original profile must still be available and allow the model you resume with.

A **warm resume** continues a conversation still in memory. It keeps the original instructions even if you edited the profile. It appends to the same file if there is one. If you [disable saving](#profiles) for an agent that already has a session file, start a new agent or run `/reload` in Pi before resuming the old one. Reloading stops running subagents and jobs and clears job logs. If you return to an earlier branch of the main session, you can still see the earlier result, but you can’t resume from that point if the subagent has already advanced in the same file.

A **cold resume** reopens a saved conversation after Pi has dropped it from memory, reloaded extensions or restarted. With saving enabled, each cold resume creates one additional file containing a full copy of the saved conversation. With saving disabled, the copy stays in memory. Either way, Pi keeps the original so another branch can resume from the original position.

## Tool reference

### `agent_run`

Starts or resumes a subagent and returns a receipt immediately, even when queued. Use `id` for follow-ups. Names are display labels and can repeat.

```json
{ "id": "…", "invocation": 1, "state": "running", "freeSlots": 2, "slotLimit": 10, "depth": 1, "maxDepth": null }
```

`state` is `running` or `queued`. `freeSlots` counts shared subagent slots **after** acceptance. It’s a snapshot, not a reservation. `depth` belongs to the launched agent. The main agent is at depth 0 and takes no slot. `maxDepth` is `null` if there’s no depth limit. Otherwise it’s the effective limit (1 for either setting 0 or 1). A profile can forbid delegation at any depth.

An agent with `agent_run` gets its depth and a fresh slot count when it actually starts or resumes. [`processes()`](coordination.md#processes) reports current capacity and the caller’s depth.

| Parameter | Description |
| --- | --- |
| `prompt` | Required. Assignment or follow-up message. |
| `description` | Required. Short description visible in the terminal and to peers on this branch. |
| `subagent_type` | Profile name. Required for a new agent. |
| `resume` | Finished agent’s ID instead of `subagent_type`. Keeps the conversation and profile. Omit `model` or `thinking` to keep that setting. |
| `name` | Optional display name. |
| `model`, `thinking` | Provider/model ID and reasoning effort. Profile restrictions take precedence. |
| `inherit_context` | Share a snapshot of the caller’s conversation. Default: `false`. |
| `isolated` | Use built-in tools only, without extensions, skills, delegation or peer messaging. Default: `false`. |
| `notify` | Send a completion notice. Default: `true`. |

On both warm and cold resumes, you can change `model`, `thinking` or both unless the profile pins them. Switching models may lose the prompt cache or require an extra request to convert an encrypted checkpoint to text.

The first run has `invocation: 1`. Resuming increments `invocation` and keeps the same ID. After a failure, a warm resume also keeps [unread messages](coordination.md#send). After an explicit stop, it starts with an empty inbox.

### Results and transcripts

`result` is the final answer. If a message starts another turn after the agent has answered, `earlierAnswers` contains the preceding complete answers from this invocation, oldest first. They remain available even if the last turn fails. An empty final answer is an error. On interruption, `partial: true` marks any unfinished output.

Notices and results use `state`. Notices over 4 KiB omit the answer text and set `truncated: true`.

This [Code Mode](setup.md#enabling-code-mode) example uses the built-in profile. If you have custom profiles, substitute one of their names.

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

An unknown field disables the profile. Set `enabled: false` to disable one explicitly. Profile edits apply to new launches. If the profile entry differs from the one listed by `agent_run`, the receipt includes the updated entry as `profileUpdate`. It describes the profile, not the final tool selection or the model that responded. Run `/reload` after active agents and jobs finish to refresh the profile list Pi sees or apply settings changes.

### Model selection

- For new agents, omit `model` to inherit the caller’s model unless the launch specifies another one.
- Set `model` to one exact `provider/model-id` to pin it. A list lets the caller choose among those IDs and defaults to the first. Lists require concrete models, not `pi-virtual` routes. To use a route, pin it directly or inherit it.
- Set `thinking` to pin the reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Pi adjusts unsupported levels to the model’s capabilities.

### Instructions and conversation access

The profile body replaces the parent’s instructions, including project instructions such as `AGENTS.md`, by default. Profiles with `prompt_mode: append` keep those instructions and append the body. `agent_run` marks these profiles with `inherits project instructions`.

With `inherit_context: true` and `history` allowed, a subagent can read a snapshot of the parent’s conversation at launch. Agents launched through JavaScript jobs inherit instructions and reasoning effort from the job’s creator at launch, subject to the same profile settings. Jobs have no conversation to share.

- A non-isolated agent calls `history({ id: "parent" })` without needing `processes`. The `parentId` from its own [process listing](coordination.md#processes) row works too. This access lasts while the session remains in memory, not after Pi reopens it from disk.
- An isolated agent receives only the active conversation text and summaries, without tool calls or results. This can include the text of an Anthropic checkpoint. For an encrypted OpenAI checkpoint, the agent sees a placeholder, not the encrypted contents.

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

A replacement list such as `--tools read,edit,agent_run,wait` overrides matching `defaultTools` exclusions for subagents too. Profile restrictions and `--exclude-tools` still apply.

Pi’s `--exclude-tools` option accepts patterns. For example, `--exclude-tools 'job_*'` excludes `job_run` but leaves the shared `processes`, `send`, `wait` and `stop` tools available.

## Settings

Set defaults in `~/.pi/agent/subagents.json`. Trusted projects can override individual settings in `.pi/subagents.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `maxConcurrent` | `10` | Maximum number of subagents running at once, including those waiting for other work (positive integer). Also affects [Code Mode workers](jobs.md#code-mode-workers). |
| `maxSubagentDepth` | No limit | Set a nonnegative integer to limit depth. Both 0 and 1 allow the main agent to delegate but prevent subagents from delegating. Jobs keep their creator’s depth. |
| `rememberAgents` | `true` | Save top-level subagent conversations separately from Pi’s main resume picker. |
| `reportUsage` | `true` | Include subagent charges in the parent’s [session totals](context.md#usage-and-cost). |
| `widgetMode` | `"all"` | Set to `"off"` to show only the active count. |
| `showModel` | `false` | Show the model and reasoning effort. |
| `showCost` | `false` | Show estimated cost. |

Waiting agents retain their slots. When all slots are full, launches by the main session or its JavaScript jobs queue. Launches by subagents or their jobs fail immediately. A [resume with an active team](#when-an-agent-fails) also needs a free slot immediately.

In print and JSON modes, Pi waits for outstanding subagents without a deadline and can answer their questions while waiting. Jobs and their subagents don’t keep Pi open.

### Usage and cost

In `processes()` results, `ownUsage` covers the agent alone and `usage` includes its delegates. Both totals include resumed runs. `toolUses` counts the agent’s own calls. These counters remain available with `reportUsage: false`.

If Pi can’t confirm that it saved a charge to the parent session, the result and state don’t change, but the session totals may be incomplete. Interactive Pi shows a warning. Print and JSON modes don’t include that warning in the result.

## Integration

Subagents share the parent’s configured providers and virtual model routes. Pi gives extensions access to the model registry but not to the runtime that the SDK needs to start a child session. The [Agents extension](../src/agents/runner.ts) reads one private field, `ModelRegistry.runtime`. If that runtime isn’t available, the subagent fails to start rather than switching providers or credentials.

When embedding Pi, bind [`commandContextActions.waitForIdle`](jobs.md#integration) to `() => session.waitForIdle()`. Otherwise, a cancelled `/tree` move can delay messages until the next turn.

Other extensions can follow subagent runs and check whether work is pending. See [Extension events](events.md#agents).

### Root-only extensions

A trusted extension in the main session can prevent a user extension from loading in new subagents and JavaScript jobs, including nested ones. For example, to load a terminal display extension only in the main session:

```ts
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

// Inside the root extension factory:
pi.events.on('bitter-pi:children:root-only', exclude => {
  if (typeof exclude === 'function') exclude(join(getAgentDir(), 'extensions', 'display.ts'));
});
```

Call `exclude` synchronously with a fixed absolute path to a `.js` or `.ts` file directly inside the user extensions directory. The exclusion matches that exact path, not a pattern, and applies before Pi imports the extension. Use the discovered path, not a symlink target. This does not filter packages, built-ins, project extensions or directory entries such as `display/index.ts`. It doesn't change settings on disk or unload an existing session. Do not derive exclusions from model input.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
