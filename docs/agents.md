# Agents

Ask Pi to give part of a task to another agent while you keep working in the main conversation. For example:

> Have a subagent review the unstaged changes for regressions. Give me the file and line for each finding. Don’t edit anything.

Each subagent has its own Pi session, conversation, model and tools. **Terminal agents share project files.** In an [embedded application](sdk.md#agents-and-jobs), the host supplies the profiles and tools, including any file access.

## Usage

To start an agent yourself, open [`/agents`](../README.md#screenshots) and press Tab for **Profiles**. Press Enter on a profile, then on **Start agent**, and describe the task.

With no [profile files](#profiles), Pi offers `general-purpose`. It inherits the caller’s instructions, model and built-in tools and can delegate further. Sharing the conversation is a [separate choice](#instructions-and-conversation-access), off by default.

By default, Pi gets a notice when the agent finishes. In fullscreen Pi, click a row marked ▸ for details. Ctrl+O expands or collapses all results and notices. If the answer didn’t fit, open the run in `/agents`.

### Managing subagents

In `/agents`, Tab switches between **Runs** (live and saved), **Profiles** and **Settings**. When the activity panel shows an agent and the prompt is empty, ↓ opens the same menu.

Press Enter on a run, select an action with ← or → and press Enter again. **Message** and **Stop** return to the list. Esc goes back. You can inspect and stop nested runs and runs on other branches. You can only message or resume top-level runs on the current branch.

| Action | Description |
| --- | --- |
| **Message** | Send instructions to a running or queued agent. For an isolated agent, you can do this only while Pi streams a turn. |
| **Stop** | Cancel the run and everything it started, leaving its parent and siblings alone. For a failed run, stop remaining work and discard unread mail. |
| **Resume** | Continue a finished conversation with the same profile and model. |
| **Conversation** or `c` | Read messages, tool arguments and results. |
| `v` | View a JSON snapshot. Pi shortens strings longer than 4,096 characters. |

**Check what the agent did.** In **Conversation**, use ← and → to select a message or tool. Each tool takes one line. Look for ✓ (success), ✗ (failure, with a reason if known), … (no result yet) or ? (unknown outcome). Press Enter to open or close a tool, ↑ or ↓ to scroll and `c` to copy the selected preview. [History](context.md#history) can show more than the preview or copy.

The view follows messages as they finish. Opening a tool, scrolling or selecting an older message pauses the view, not the agent. Press End to catch up and follow again.

**Check a quiet agent.** Open the run and look at **Activity** and **Last progress**. Pi counts updates such as streamed model output that don’t appear in the conversation yet. A model request, a tool call or a wait for another agent can all look quiet. Silence alone doesn’t mean the agent is stuck.

**Read the activity panel.** ● means running and ○ means queued. The launch message records whether a run had to queue. Named agents also show their profile here and in **Runs**. On a compact row, `4↻ 7⚙ 48k 4%` means 4 turns, 7 tool calls, about 48,000 tokens and 4% of context used. `12m 14s` is elapsed time. Time, turns, calls and tokens count from the latest start or resume. Open the run for lifetime totals.

### When an agent fails

**A failed agent’s workers can keep changing files and incurring charges.** Normally an agent waits for its subagents before finishing. On error, for example if a provider refuses a request or the model runs out of context, the agent releases its slot without waiting.

In `/agents`, open the failed run and check **Live subagents** and **Pending mail**.

- **Resume** a top-level agent with a follow-up if it has a conversation to continue. It gets its unread messages and notices and takes back control of its workers. If they’re still running, the agent needs a free slot immediately. Pi won’t queue the resume. Try again when a slot opens.
- **Stop** the failed run to cancel the remaining team and discard unread mail. To stop just one worker and its descendants, open that worker instead. Neither action erases the original error or undoes changes already made.

Messages don’t restart the agent. Pending mail and [temporary control of its team](coordination.md#supervising-a-team) last only in memory. Quitting, switching sessions or running `/reload` stops the work and clears that mail.

### Sessions and branches

Compaction leaves subagents running. A `/tree` move back before a launch has different effects:

- **Running:** The agent can still change shared files but can’t message the new branch. `/agents` lists live runs on other branches separately. The model’s coordination tools see only its own branch.
- **Queued:** If the agent is still on another branch when a slot opens, Pi stops it instead of starting it.
- **Finished on another branch:** `/agents` marks a top-level result **not saved**. Return to the original branch before quitting or reloading to record it there.

After a restart, **Outcome unknown** in `/agents` or `state: "unknown"` in `wait` means only a running or queued record remains. The agent may have finished. History and Resume still check the recorded conversation, but a later answer in the agent’s file may not be accessible from this branch.

#### What you can resume

A saved main session keeps recorded top-level **results** even when you don’t save the subagent’s **conversation**. To inspect or resume it after restarting, keep the subagent’s file at the recorded position and the session files linking any forks. To resume, the original profile must still exist and allow the chosen model.

With `pi --no-session`, conversations stay in memory even if a profile sets `persist_session: true`. You can resume them until you reload extensions or end the main session.

- **Warm resume** continues in memory with the original instructions and built-ins. Changing profile permissions can require a new launch. Pi appends to the same file if there is one. An earlier branch can still show an earlier result, but you can’t resume from that point if the file has advanced.
- **Cold resume** reopens a saved conversation after Pi drops it from memory, reloads or restarts. Pi selects built-ins again from the current profile and caller. It copies the full conversation into a new file each time, or into memory if saving is off. The original remains available to other branches.

If you [turn off saving](#profiles) for an agent that already has a file, start a new agent or run `/reload` before resuming the old top-level agent. Reloading stops running subagents and jobs and clears job logs. Nested agents can’t resume after reload.

## Tool reference

### `agent_run`

Start a new agent with `subagent_type` or continue one you started with `resume`. This [Code Mode](setup.md#enabling-code-mode) example uses the built-in profile. If you have custom profiles, substitute an enabled profile name.

```js
const agent = await tools.agent_run({
  subagent_type: "general-purpose",
  description: "Review unstaged changes",
  prompt: "Review git diff for regressions. Report file names and line numbers. Don’t edit files."
})
return await tools.wait({ completionOf: agent.id })
```

To keep working instead of waiting, replace the last line with `return agent.id`. Use the ID for follow-ups. Names are display labels and can repeat.

| Parameter | Description |
| --- | --- |
| `prompt` | Required. Assignment or follow-up message. |
| `description` | Required. Short description visible in the terminal and to peers on this branch. |
| `subagent_type` | Profile name. Required for a new agent. |
| `resume` | Finished agent’s ID instead of `subagent_type`. Keeps the conversation and profile. Omit `model` or `thinking` to keep that setting. |
| `name` | Optional display name. |
| `model`, `thinking` | Provider/model ID and reasoning effort. Profile restrictions take precedence. |
| `inherit_context` | New agents only. Share a [conversation snapshot](#instructions-and-conversation-access). Default: `false`. |
| `isolated` | New agents only. Built-ins only, without extensions, skills, delegation or peer messaging. Files stay shared. Default: `false`. |
| `notify` | Send a completion notice. Default: `true`. |

On a [warm or cold resume](#what-you-can-resume), you can change `model`, `thinking` or both within the profile’s limits. Switching models may lose the prompt cache or require an extra request to convert an encrypted checkpoint to text.

#### Reading the launch receipt

Pi returns a receipt immediately, even for queued work. Acceptance doesn’t guarantee startup succeeded.

```json
{ "id": "…", "invocation": 1, "state": "running", "builtins": ["read"], "freeSlots": 2, "slotLimit": 10, "depth": 1, "maxDepth": null }
```

- **Which run?** `state` is `running` or `queued`. Resuming keeps the ID and increments `invocation` from 1. A warm resume after failure keeps [unread messages](coordination.md#send). After an explicit stop the inbox starts empty.
- **Which tools?** `builtins` lists built-in tools selected at acceptance, not extensions. If reopening a saved agent changes the selection, `previousBuiltins` shows the earlier selection when known.
- **How much room?** `freeSlots` counts shared slots left **after** acceptance. It doesn’t reserve them. The main agent is at depth 0 and takes no slot. `depth` belongs to the new run. `maxDepth` is the effective limit (1 for either setting 0 or 1), or `null` for no limit. Profiles can restrict delegation further.

An agent with `agent_run` gets its depth and a fresh slot count when it starts or resumes. [`processes()`](coordination.md#processes) reports current capacity and the caller’s depth. See [Settings](#settings) for which launches queue when slots run out.

### Results and transcripts

If a notice would exceed 4 KiB, Pi omits the answer text and sets `truncated: true`. Use `wait({ completionOf: id })` for the result. Check `state` on both notices and results.

`result` is the final answer. A message can start another turn after the agent has answered. In that case `earlierAnswers` lists this run’s previous complete answers, oldest first, even if the last turn failed. An empty final answer is an error. `partial: true` flags incomplete work.

To check the evidence behind an answer, use `history({ id })` for the [transcript](context.md#history), including tool calls and results. Agents provides this form of `history` even without the History extension. See [Coordination](coordination.md) for messaging, collecting several results and cancelling work.

## Profiles

To add a reviewer to `/agents`, save this Markdown file. Put options in the YAML header and instructions in the body. **Creating your first profile replaces `general-purpose`**, even if the profile is disabled.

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

The filename sets the name unless `name` overrides it. Pi reads these directories in order. The last definition of a name wins, even if invalid or disabled.

1. `~/.pi/agent/agents/`
2. `.agents/agents/` in trusted projects
3. `.pi/agents/` in trusted projects

Set `enabled: false` to disable a profile. An unknown field also disables it.

Pi reads profiles at launch. If the entry differs from the one `agent_run` advertised, `profileUpdate` in the receipt shows the updated entry. It describes the profile, not the final tool selection or the model that answered. To refresh the advertised list or apply settings changes, run `/reload` after active agents and jobs finish.

### Model selection

- Leave `model` out of the profile to let the caller choose. New agents then default to the caller’s model.
- Set `model` to one exact `provider/model-id` to pin it. A list lets the caller choose among those IDs and defaults to the first. Lists require concrete models, not `pi-virtual` routes. To use a route, pin it directly or inherit it.
- Set `thinking` to pin the reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Pi adjusts unsupported levels to the model’s capabilities.

### Instructions and conversation access

**Project instructions.** A custom profile’s body replaces the parent’s instructions by default (`prompt_mode: replace`), including project instructions such as `AGENTS.md`. Set `prompt_mode: append` to keep those instructions and add the body. `agent_run` marks these profiles with `inherits project instructions`.

**Conversation.** Set `inherit_context: true` at launch to share a snapshot, provided `history` is allowed. The profile can pin `inherit_context` and `isolated`. Resuming doesn’t refresh the snapshot.

- A non-isolated agent can request the snapshot with `history({ id: "parent" })`. It doesn’t need `processes`, but the `parentId` in its [process listing](coordination.md#processes) works too. The snapshot isn’t in the prompt. Access ends when Pi drops the session from memory.
- An isolated agent gets active conversation text and summaries in its prompt, without tool calls or results. This can include the text of an Anthropic checkpoint. An encrypted OpenAI checkpoint appears as a placeholder.
- A JavaScript job has no conversation to share, even if a profile pins `inherit_context`. Agents it launches can inherit instructions and reasoning effort from the job’s creator as of launch, subject to the same profile settings.

### Tools and delegation

| Field | Effect |
| --- | --- |
| `tools` | Built-in tools as a list or comma-separated string. Omit to inherit the caller’s active built-ins. Use `[]` for none. |
| `extensions`, `skills` | Set either to `false` to disable it. Extensions can add tools beyond the `tools` list. |
| `disallowed_tools` | Exclude tools by exact name, including extension tools. Wildcards and retired tool names disable the profile. Excluding `wait` disables it for both agents and jobs. |
| `allowed_subagents` | Allow delegation to named profiles, such as `[reviewer]`, or `all`. Custom profiles can’t delegate by default. |
| `persist_session` | Save the conversation to disk. Defaults to `rememberAgents` for agents launched directly by the main session and `false` for all others. |

**`tools` isn’t a sandbox.** A terminal worker with `tools: [read]` can still run Bash through Jobs if it has `job_run`. Use `disallowed_tools` to exclude an extension tool by name. Non-isolated agents keep peer communication by default even with `extensions: false`.

If an agent has [Browser](browser.md#access-and-privacy) or [Computer](computer.md#access-and-privacy) and you’ve enabled access, it can check a change in your actual browser or desktop. Agents using the same helper share that environment. Starting another agent doesn’t create a separate browser profile or desktop.

A profile can request tools the caller didn’t select. For example, a lead without `bash` can delegate to a builder that pins `bash` if the host offers it. Explicit exclusions still apply. See [what changed for unpinned profiles](setup.md#upgrading-agent-profiles).

In the terminal, `--tools read,edit,agent_run,wait` replaces the selection and overrides matching `defaultTools` exclusions for subagents too. Profile restrictions and `--exclude-tools` still apply. `--exclude-tools` accepts patterns: `--exclude-tools 'job_*'` excludes `job_run` but leaves `processes`, `send`, `wait` and `stop` available.

Pi keeps the accepted profile and built-in selection while an agent queues. It still applies the child’s configuration when the session opens. `/reload` stops queued agents rather than reissuing their requests.

## Settings

In the terminal, set defaults in `~/.pi/agent/subagents.json`. Trusted projects can override individual settings in `.pi/subagents.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `maxConcurrent` | `10` | Maximum number of subagents running at once, including those waiting for other work (positive integer). Also affects [Code Mode workers](jobs.md#code-mode-workers). |
| `maxSubagentDepth` | No limit | Set a nonnegative integer to limit depth. Both 0 and 1 allow the main agent to delegate but prevent subagents from delegating. Jobs keep their creator’s depth. |
| `rememberAgents` | `true` | Save top-level subagent conversations separately from Pi’s main resume picker. |
| `reportUsage` | `true` | Include subagent charges in the parent’s [session totals](context.md#usage-and-cost). |
| `widgetMode` | `"all"` | Set to `"off"` to show only the active count. |
| `showModel` | `false` | Show the model and reasoning effort. |
| `showCost` | `false` | Show estimated cost. |

**When all slots are full**, launches from the main session or its JavaScript jobs queue. Launches from subagents or their jobs fail immediately. Waiting agents keep their slots, so a queued worker could otherwise wait forever for its parent to free a slot. A [resume with an active team](#when-an-agent-fails) also needs a free slot immediately.

In print and JSON modes, Pi waits for outstanding subagents without a deadline and can answer their questions while waiting. Jobs and their subagents don’t keep Pi open.

### Usage and cost

In `processes()` results, `ownUsage` covers the agent alone and `usage` includes its delegates. Both totals include resumed runs. `toolUses` counts the agent’s own calls. These counters remain available with `reportUsage: false`.

If Pi can’t confirm that it saved a charge to the parent session, the result and state don’t change, but the session totals may be incomplete. Interactive Pi shows a warning. In print and JSON modes, check stderr for warnings.

## Integration

Terminal subagents share the parent’s configured providers and virtual model routes. Pi gives extensions access to the model registry but not to the runtime that the SDK needs to start a child session. The [Agents extension](https://github.com/zenworr/bitter-pi/blob/main/src/agents/runner.ts) reads one private field, `ModelRegistry.runtime`. If that runtime isn’t available, the subagent fails to start rather than switching providers or credentials. [SDK hosts](sdk.md#agents-and-jobs) supply the model runtime directly.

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

Call `exclude` synchronously, before Pi imports the extension. Use the exact absolute path Pi discovered, not a pattern or symlink target. Choose a fixed path, never one from model input.

Only `.js` and `.ts` files directly inside the user extensions directory qualify. Packages, built-ins, project extensions and entries such as `display/index.ts` aren’t affected. The exclusion doesn’t change settings on disk or unload existing sessions.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
