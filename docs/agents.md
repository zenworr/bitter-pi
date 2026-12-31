# Agents

Agents lets Pi hand part of a task to a subagent and keep working. For example:

> Have a subagent review the unstaged changes for regressions. Give me the file and line for each finding. Don’t edit anything.

Each subagent has its own conversation, model and tools. The parent gets the answer without filling its own context with the work behind it, and can open the full transcript if it wants to check. Subagents can start their own subagents and message each other directly.

**In the Pi CLI, subagents share your project files.** Two agents editing the same file can overwrite each other. In a [Pi SDK application](sdk.md#agents-and-jobs), the host decides which tools and files each one gets.

[Follow and control](#managing-subagents) · [Write a profile](#profiles) · [Change limits](#settings) · [Tool reference](#tool-reference)

## Usage

Usually you just ask Pi to delegate. By default, Pi gets a notice when the subagent finishes.

To start one yourself, open `/agents` and press Tab until you reach **Profiles**. Press Enter on a profile, choose **Start agent** and describe the task.

Without any [profiles](#profiles) of your own, Pi offers `general-purpose`. It uses the caller’s instructions, model and built-in tools, and it can delegate further. It doesn’t see your conversation unless the caller [shares it](#instructions-and-conversation-access).

### Managing subagents

Open `/agents`, or press ↓ with an empty prompt while the activity panel shows an agent. Tab switches between **Runs**, **Profiles** and **Settings**.

Press Enter on a run to open it, choose an action with ← or → and press Enter again. Esc goes back.

| Action | What it does |
| --- | --- |
| **Message** | Sends instructions to a running or queued agent. An isolated agent can only receive them while Pi streams a turn. |
| **Stop** | Cancels the run and everything it started. Its parent and siblings keep working. For a failed run, this stops any remaining work and discards unread messages. |
| **Resume** | Continues a finished conversation with the same profile and model. |
| **Conversation** or `c` | Shows messages, tool arguments and results. |
| `v` | Shows a JSON snapshot. Strings longer than 4,096 characters are shortened. |

**Message** adds your instructions to the agent’s conversation as user input, not as mail another tool can read. It [interrupts a direct `wait`](coordination.md#steering-during-a-wait) without stopping the work. If the agent is running a Code Mode script, it gets your instructions after the script returns.

You can inspect and stop any run, including nested runs and runs on other branches. You can message or resume only top-level runs on the current branch.

![Details for the walking agent, showing the active tool, last progress, pending mail and usage](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agent-details.png)

#### Reading a conversation

Each tool call takes one line, marked ✓ (success), ✗ (failure, with a reason if known), … (no result yet) or ? (unknown outcome). Use ← and → to select a message or tool, Enter to open or close a tool, ↑ and ↓ to scroll, and `c` to copy the selected preview. [History](context.md#history) can give the agent more than the preview shows.

The view follows new messages as they finish. If you scroll, open a tool or select an older message, the view stays where it is while the agent carries on. Press End to catch up.

#### Checking a quiet agent

Look at **Activity** and **Last progress** in the run’s details. A long model request, a slow tool or a wait for another agent can all look quiet. **Last progress** also counts streamed output that hasn’t reached the conversation yet, so silence alone doesn’t mean the agent is stuck.

#### Reading the activity panel

● means running and ○ means queued. A compact row such as `4↻ 7⚙ 48k 4%` means 4 turns, 7 tool calls, about 48,000 tokens and 4% of the context window. `12m 14s` is elapsed time. These count from the latest start or resume. Open the run for lifetime totals.

In fullscreen Pi, click a row marked ▸ for details. Ctrl+O expands or collapses all results and notices.

### When an agent fails

An agent normally waits for its subagents before it finishes. If it fails, for example because the provider refuses a request or the context runs out, it releases its slot without waiting. **Its subagents can keep changing files and incurring charges.**

Open the failed run in `/agents` and check **Live subagents** and **Pending mail**. You can:

- **Resume** it, if it’s a top-level agent with a conversation to continue. It gets its unread messages and takes back control of its team. If the team is still running, this needs a free slot immediately. Pi won’t queue it, so try again when one opens.
- **Stop** it to cancel the remaining team and discard unread messages. To stop only one worker and its descendants, open that worker instead.

Neither one erases the original error or undoes changes already made. Sending a message doesn’t restart a failed agent.

In the meantime, its caller [temporarily controls the surviving team](coordination.md#supervising-a-team). That control and any unread messages exist only in memory: quitting, switching sessions or running `/reload` stops the work and clears them.

### Sessions and branches

Subagents keep running through compaction. Going back with `/tree` to a point before a launch is different:

- **A running agent** can still change shared files, but it can’t message the new branch. `/agents` lists it separately, and the model’s tools no longer see it.
- **A queued agent** is stopped rather than started if a slot opens while you’re on another branch.
- **A top-level agent that finished on another branch** is marked **not saved**. Return to that branch before you quit or reload to record its result.

After a restart, **Outcome unknown** in `/agents` (or `state: "unknown"` from `wait`) means Pi recorded the launch but not how it ended. The agent may have finished. Open **Conversation** or check [History](context.md#which-conversations-it-can-read) before repeating the work. If the run had started, the original parent session can recover progress saved after its last record of the run. A fork can’t recover that extra progress.

#### What you can resume

You can resume a finished top-level agent if it has a conversation to continue. How Pi does it depends on whether that conversation is still in memory.

**A warm resume continues in memory.** The agent keeps its original instructions and built-in tools, and Pi appends to its file if it has one. A saved conversation stays in memory for about ten minutes after the top-level task finishes, or longer if a failed agent still has work or messages waiting. If you’ve changed the profile’s permissions, you may have to start a new agent instead.

**A cold resume reopens the saved file.** This happens once Pi has dropped the conversation from memory, including after a reload or restart. It needs:

- the subagent’s file at the recorded position (or with recoverable progress after an interruption), and the session files linking any forks
- the original profile, still allowing the chosen model

Pi chooses the built-in tools again from the current profile and caller. It copies the full conversation into a new file each time, or into memory if saving is off, so other branches keep the original.

**An unsaved conversation can only be resumed from memory.** Pi keeps it until you reload extensions or end the main session. With `pi --no-session`, this applies to every agent, even with `persist_session: true`.

Some cases don’t work:

- **Nested agents** can’t be resumed after a reload.
- **Older branches** can still show a completed run’s result and transcript, but you can’t resume from that point once the file has moved on.
- **If you [turn off saving](#tools-and-delegation)** for an agent that already has a file, start a new agent, or run `/reload` before resuming the old top-level one. Reloading stops running work and clears job logs.

The main session keeps recorded top-level **results** even if you don’t save the subagent’s **conversation**.

## Tool reference

### `agent_run`

Starts a new agent with `subagent_type`, or continues one you started with `resume`. In [Code Mode](setup.md#enabling-code-mode), with the built-in profile:

```js
const agent = await tools.agent_run({
  subagent_type: "general-purpose",
  description: "Review unstaged changes",
  prompt: "Review git diff for regressions. Report file names and line numbers. Don’t edit files."
})
return await tools.wait({ completionOf: agent.id })
```

If you have your own profiles, use one of their names. To keep working instead of waiting, return `agent.id` and collect the result later.

| Parameter | Description |
| --- | --- |
| `prompt` | Required. Assignment or follow-up message. |
| `description` | Required. Short description visible in the Pi CLI and to peers on this branch. |
| `subagent_type` | Profile name. Required for a new agent. |
| `resume` | Finished agent’s ID instead of `subagent_type`. Keeps the conversation and profile. Omit `model` or `thinking` to keep that setting. |
| `name` | Optional display name. Names can repeat, so use the ID to refer to an agent. |
| `model`, `thinking` | Provider/model ID and reasoning effort. Profile restrictions take precedence. |
| `inherit_context` | New agents only. Share a [conversation snapshot](#instructions-and-conversation-access). Default: `false`. |
| `isolated` | New agents only. Built-in tools only, without extensions, skills, delegation or peer messaging. Files stay shared. Default: `false`. |
| `notify` | Send a completion notice. Default: `true`. |

You can change `model` and `thinking` on a [resume](#what-you-can-resume) within the profile’s limits. Switching models may lose the prompt cache or require an extra request to convert an encrypted checkpoint to text.

#### Reading the launch receipt

`agent_run` returns a receipt immediately, even for queued work. It means Pi accepted the launch, not that the agent has started successfully.

```json
{ "id": "…", "invocation": 1, "state": "running", "builtins": ["read"], "freeSlots": 2, "slotLimit": 10, "depth": 1, "maxDepth": null }
```

| Field | Meaning |
| --- | --- |
| `id`, `invocation` | The agent’s ID and run number. Resuming keeps the ID and increments `invocation`. |
| `state` | `running` or `queued`. |
| `builtins` | Built-in tools selected at launch, not extension tools. If reopening a saved agent changes the selection, `previousBuiltins` shows the earlier one when known. |
| `freeSlots`, `slotLimit` | Slots left **after** this launch, and the total. Free slots aren’t reserved. The main agent doesn’t use one. |
| `depth`, `maxDepth` | The new run’s depth (the main agent is at 0) and the effective limit. A setting of 0 or 1 both give 1. `null` means no limit. Profiles can restrict delegation further. |

An agent that can delegate gets its depth and a fresh slot count when it starts or resumes. [`processes()`](coordination.md#processes) reports the caller’s current capacity.

A warm resume after a failure keeps [unread messages](coordination.md#send). After an explicit stop, the agent starts with an empty inbox.

### Results and transcripts

Use `wait({ completionOf: id })` to collect the result. Check `state` first, on notices as well as results.

- **`result`** is the final answer. An empty final answer is an error.
- **`earlierAnswers`** appears if a message started another turn after the agent had answered. It lists this run’s previous complete answers, oldest first, even if the last turn failed.
- **`partial: true`** marks incomplete work.
- **`truncated: true`** on a notice means the answer was left out because the notice would exceed 4 KiB. Collect the result to read it.

To see how an agent reached its answer, use `history({ id })` for its [transcript](context.md#history), including tool calls and results. This works even without the History extension.

[Coordination](coordination.md) covers messages, collecting several results and cancelling work.

## Profiles

A profile gives an agent its own instructions, tools and model. Without one, every subagent is `general-purpose`. **Once you add a profile, `general-purpose` is no longer available**, even if your profile is disabled.

To add a reviewer, save this as `~/.pi/agent/agents/reviewer.md`:

```md
---
description: Read-only code review
tools: [read, grep, find, ls]
extensions: false
skills: false
---
Review the specified files for correctness. Include a file and line number for each finding.
```

Options go in the YAML header and instructions in the body. The filename is the profile’s name unless you set `name`.

Pi reads these directories in order. If a name appears more than once, the last definition wins, even if it’s invalid or disabled:

1. `~/.pi/agent/agents/`
2. `.agents/agents/` in trusted projects
3. `.pi/agents/` in trusted projects

Set `enabled: false` to disable a profile. An unknown field also disables it, so a typo can’t silently loosen a restriction.

Pi reads the profile at each launch. If it has changed since Pi described it to the model, the receipt includes the new entry in `profileUpdate`. It describes the profile, not the final tool selection or the model that answered. To refresh the list the model sees, run `/reload` once active agents and jobs finish.

### Model selection

| Setting | Effect |
| --- | --- |
| No `model` | The caller can choose. The default is the caller’s own model. |
| `model: provider/model-id` | Always uses this model. |
| `model: [a, b]` | The caller can choose from the list. The default is the first. Use concrete models here, not `pi-virtual` routes. To use a route, set it as the only model or inherit it. |
| `thinking` | Fixes the reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Pi adjusts levels the model doesn’t support. |

### Instructions and conversation access

A new subagent gets its profile’s instructions and the task it was given. Two settings let it see more.

**Project instructions.** By default (`prompt_mode: replace`), a custom profile’s body replaces the parent’s instructions, including files such as `AGENTS.md`. Set `prompt_mode: append` to keep them and add the body. `agent_run` marks these profiles with `inherits project instructions`.

**The parent’s conversation.** This is off by default. With `inherit_context: true`, set at launch or in the profile, Pi shares a snapshot as of launch. Resuming doesn’t update it.

- A normal agent can open the snapshot with `history({ id: "parent" })`, provided its profile allows `history`. The `parentId` from its [process listing](coordination.md#processes) works too, but it doesn’t need `processes`. The snapshot isn’t added to its prompt. Access ends when Pi drops the session from memory.
- An isolated agent gets the active conversation’s text and summaries in its prompt, without tool calls or results. This can include the text of an Anthropic checkpoint. An encrypted OpenAI checkpoint appears as a placeholder.
- An agent launched by a JavaScript job has no parent conversation to see. It can still inherit the instructions and reasoning effort that the job’s creator had at launch, subject to its profile.

A profile can fix `isolated` in the same way as `inherit_context`.

### Tools and delegation

| Field | Effect |
| --- | --- |
| `tools` | Built-in tools as a list or comma-separated string. Omit to inherit the caller’s active built-ins. Use `[]` for none. |
| `extensions`, `skills` | Set either to `false` to disable it. Extensions can add tools beyond the `tools` list. |
| `disallowed_tools` | Exclude tools by exact name, including extension tools. Wildcards and retired tool names disable the profile. Excluding `wait` disables it for both agents and jobs. |
| `allowed_subagents` | Allow delegation to named profiles, such as `[reviewer]`, or `all`. Custom profiles can’t delegate by default. |
| `persist_session` | Save the conversation to disk. Defaults to `rememberAgents` for agents launched directly by the main session and `false` for all others. |

**`tools` isn’t a sandbox.** An agent with `tools: [read]` can still run Bash through Jobs if it has `job_run`. To exclude an extension tool, name it in `disallowed_tools`. Even with `extensions: false`, an agent can message its peers unless it’s isolated.

**A profile can give an agent tools its caller doesn’t have.** For example, a lead without `bash` can delegate to a builder whose profile lists it, if the host offers it. Explicit exclusions still apply.

**Agents share your browser and desktop.** If you’ve enabled access and an agent has [Browser](browser.md#access-and-privacy) or [Computer](computer.md#access-and-privacy), it uses the same browser profile, pointer and keyboard as every other agent.

Command-line options apply to subagents too. `--tools read,edit,agent_run,wait` replaces the selection and overrides matching `defaultTools` exclusions. `--exclude-tools` accepts patterns: `--exclude-tools 'job_*'` removes `job_run` but keeps `processes`, `send`, `wait` and `stop`. Profile restrictions apply in both cases.

A queued agent keeps the profile and built-in tools it was accepted with. Its other configuration is applied when the session opens.

## Settings

Set defaults in `~/.pi/agent/subagents.json`. A trusted project can override individual settings in `.pi/subagents.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `maxConcurrent` | `10` | Maximum number of subagents running at once, including those waiting for other work (positive integer). Also affects [Code Mode workers](jobs.md#code-mode-workers). |
| `maxSubagentDepth` | No limit | Set a nonnegative integer to limit depth. Both 0 and 1 allow the main agent to delegate but prevent subagents from delegating. Jobs keep their creator’s depth. |
| `rememberAgents` | `true` | Save top-level subagent conversations separately from Pi’s main resume picker. |
| `reportUsage` | `true` | Include subagent charges in the parent’s [session totals](context.md#usage-and-cost). |
| `widgetMode` | `"all"` | Set to `"off"` to show only the active count. |
| `showModel` | `false` | Show the model and reasoning effort. |
| `showCost` | `false` | Show estimated cost. |

**When every slot is taken**, launches from the main session and its JavaScript jobs wait in a queue. Launches from subagents and their jobs fail immediately instead. A waiting agent keeps its slot, so if its worker were queued, each could wait for the other forever.

In print and JSON modes, Pi stays open until its subagents finish, with no deadline, and can answer their questions while it waits. Jobs and the subagents they launch don’t keep it open.

### Usage and cost

In `processes()`, `ownUsage` covers the agent alone and `usage` includes everything it delegated. Both include resumed runs. `toolUses` counts the agent’s own calls. You still get these with `reportUsage: false`.

If Pi can’t confirm that it saved a charge to the parent session, the agent’s result doesn’t change but session totals may be too low. The Pi CLI shows a warning. In print and JSON modes, it goes to stderr.

## Integration

Subagents in the Pi CLI use the parent’s configured providers and virtual model routes. Pi’s extension API gives access to the model registry but not to the runtime needed to start a child session, so [Agents](https://github.com/zenworr/bitter-pi/blob/main/src/agents/runner.ts) reads one private field, `ModelRegistry.runtime`. If it’s missing, the subagent fails to start rather than switching providers or credentials. [Pi SDK applications](sdk.md#agents-and-jobs) supply the runtime directly.

In a Pi SDK application, bind [`commandContextActions.waitForIdle`](jobs.md#integration) to `() => session.waitForIdle()`. Otherwise a cancelled `/tree` move can delay messages until the next turn.

Other extensions can follow subagent runs through [events](events.md#agents).

### Root-only extensions

A trusted extension in the main session can keep a user extension from loading in new subagents and JavaScript jobs, including nested ones. For example, to load a display extension only in the main session:

```ts
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

// Inside the root extension factory:
pi.events.on('bitter-pi:children:root-only', exclude => {
  if (typeof exclude === 'function') exclude(join(getAgentDir(), 'extensions', 'display.ts'));
});
```

Call `exclude` synchronously, before Pi imports the extension. Pass the exact absolute path Pi discovered, not a pattern or symlink target. Use a fixed path, never one from model input.

This works only for `.js` and `.ts` files directly inside the user extensions directory. It doesn’t affect packages, built-ins, project extensions or entries such as `display/index.ts`, and it doesn’t change your settings or existing sessions.

## Attribution

Agents is based on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
