# Working with subagents

A subagent is another Pi session working on a task you give it. You can keep talking to the main agent while the subagent works. Both can see the same project files, but each has its own conversation.

> Ask another agent to review the checkout fix. Send it the bug report but leave out our discussion. I want to know whether the change makes sense on its own.

Pi can start this review with the built-in `general-purpose` agent. It gets the main agent’s instructions and the assignment. It doesn’t get the conversation unless the caller [shares it](#instructions-and-conversation-access).

## Follow a review in the terminal

Type `/agents` to see live and saved runs on the current branch of the conversation. Select a run and press Enter. Use ← and → to choose an action. You can send a message, stop the run or resume a finished conversation. Esc goes back.

- Press `c` in the details view to read the conversation. Use ← and → to select a message, ↑ and ↓ to scroll and `c` to copy the preview. Previews and copies stop at 16,384 characters. Pi may shorten tool results further.
- Press `v` in the details view to see a JSON snapshot of the run.
- Use Tab or ← and → to switch between Runs, Profiles and Settings. To start a task yourself, select a profile and choose **Message**.

The panel above the editor shows running (●) and queued (○) agents alongside [background jobs](jobs.md). Counts for turns (↻), tools, tokens and elapsed time start at the latest launch or resume. The context percentage comes from the latest usable model response, so it can lag behind tool results. Open `/agents` for tool names and lifetime totals.

By default, the reviewer sends a completion notice. Press Ctrl+O to expand it. If several agents report back together, you’ll see who sent each message.

## Start a review from a script

In Pi’s Code Mode, the model can call tools from JavaScript. For example, this script starts a review and returns the answer. It assumes the project has uncommitted changes and the built-in profile is available.

```js
const review = await tools.agent_run({
  subagent_type: "general-purpose",
  description: "Review the checkout fix",
  prompt: "Check the changes in git diff for duplicate orders. Don’t edit any files."
})
return await tools.wait({ completionOf: review.id })
```

`agent_run` returns `{ id, invocation }` as soon as Pi accepts the task, even if it has to queue. Omit the `wait` call to keep working and get the completion notice later. If you have [profiles](#profiles) of your own, use one of their names for `subagent_type`.

| Launch option | Meaning |
| --- | --- |
| `prompt`, `description` | The assignment and a short description for the terminal. Both are required. |
| `subagent_type` or `resume` | Profile name for a new agent or ID of a finished agent. |
| `name` | Optional display name. Names can repeat, so use the ID for follow-ups. |
| `model`, `thinking` | Model ID and reasoning effort. [Profile settings](#choosing-a-model) take precedence. |
| `inherit_context`, `isolated` | Share a snapshot of the conversation or limit the agent to built-in tools. Both default to false. |
| `notify` | Send a completion notice to the caller. Defaults to true for agents and false for jobs. |
| `max_minutes` | After this many minutes, Pi asks the agent to finish. It stops the agent one minute later if necessary. Omit for no deadline. |

## Messages and questions

Suppose the reviewer needs to know whether the checkout still supports guest orders. It can ask the main agent with `send({ to: parentId, input: "Do we still support guest orders?" })`. The main agent replies with `send` addressed to the reviewer’s ID. Two subagents can also exchange findings directly.

A successful `send` means the message was accepted. An agent that’s busy receives unclaimed messages after its current tools finish. An idle main conversation can wake up and start a billable turn. A finished reviewer won’t restart for a message. Use [resume](#resuming-a-conversation) instead.

Choose what to wait for based on whether the other agent might need an answer:

| Call | When it returns |
| --- | --- |
| `wait()` | The next message or completion notice from anyone. |
| `wait({ messageFrom: id })` | One message or notice from this sender. |
| `wait({ completionOf: id })` | The task finishes. Questions won’t interrupt this wait. |
| `wait({ completionOf: [reviewId, testId] })` | Both the review and the test job finish. |
| `wait({ completionOf: [reviewId, testId], mode: "any" })` | Either finishes. Remove finished IDs before repeating the call. |

**If the reviewer is waiting for your answer, waiting for the review to finish can block both agents indefinitely.** Wait for a message instead, set a timeout, or let the main agent end its turn. To ask you a question, Pi should ask in the chat and end its turn.

### Reading a wait result

- `event: "ready"` includes a `message` or `results`. A message has `from`, an agent’s `invocation` when applicable, and either `input` or `completion`. Each message goes to one reader. A reply that arrives between `send` and `wait` in a script is still available.
- `event: "timeout"` means the wait expired. The work continues. Set `timeout_ms: 0` to check immediately or omit `timeout_ms` to wait indefinitely.
- `event: "closed"` means the selected sender can’t reply and has no more messages for you.

Use either `messageFrom` or `completionOf`, never both. Only `completionOf` accepts `mode` (`"all"` by default). Its `results` include every selected task in request order, even those still running on timeout or when another task finished first. A failed or cancelled task counts as finished.

Esc interrupts a wait and leaves the work running. In the main conversation, steering with Enter or RPC `steer` can interrupt a bare `wait()`. For a wait with a target or timeout, steering stays queued.

## Results and evidence

A completion notice carries a short preview. If it says `truncated: true`, get the full answer with `wait({ completionOf: id })`. Receiving a notice leaves the answer available. Collecting a finished result suppresses its pending notice to that caller. `notify: false` turns off the notice, but the agent can still send messages.

To check the reviewer’s evidence, use `history({ id })`. The [transcript](context.md#history) includes the commands it ran and the results it saw. The Agents extension makes subagent transcripts available even if you haven’t installed History.

### Searching a batch of answers

`processes()` takes no arguments. It returns your ID (`self`), a path to a read-only file and a row count. The file lasts for the run and contains one JSON object per line. Listing work neither waits for it nor changes notification delivery.

For example, to find reviews that mentioned a timeout, put the returned path in `$path` and run `jq`:

```sh
jq -c 'select(.result? | strings | test("timeout"; "i")) | {id, description}' "$path"
```

The file lists the main session, live agents and jobs on this branch, plus results the caller controls. Each row has an `id` and `parentId`. Match `self` to a row to find the caller’s parent. The main session has no parent. Use `createdAt` for first launch, `invokedAt` for the latest agent run, and `startedAt` and `completedAt` for execution times when available. Times are Unix milliseconds.

You can message another live agent without seeing its private assignment, answer or transcript. The main agent controls its own delegates and all jobs on the branch. A subagent controls its delegates and the jobs below it. Only a caller that controls a task can collect its result or stop it.

For large groups, Pi may shorten the text of a `wait` result to states or a count. Code Mode gets the complete structured results and can select which ones to show the model.

### Resuming a conversation

To follow up, call `agent_run` with `resume` set to the finished agent’s ID, a new `prompt` and a `description`. The same agent keeps its profile, model and reasoning effort. The first run is `invocation: 1`. Each accepted resume increments that number and gets its own messages, even if opening the conversation fails. `parentInvocation` on a job identifies the run that started it.

A saved answer remains on the original branch after a restart. To read or resume the conversation, keep the subagent’s session file too. Pi checks that it ends at the recorded position, ignoring later cache-warming entries. The profile must still permit the original model and you need access to it.

### Stopping work and changing branches

`stop({ id })` cancels an active task and its descendants, including queued work. For a finished task it only withdraws that task’s pending notice. If a build outlives the reviewer that started it, stop the build by its own ID.

[Compaction](context.md) leaves work running. If you use `/tree` to go back before you requested a review, the reviewer can finish on the original branch but can’t contact the new one. Return to the original branch to see its answer. [Jobs](jobs.md#ownership-and-cancellation) stop when you leave their launch behind.

## Profiles

A profile is a Markdown file with settings at the top and instructions in the body. For example, save this as `~/.pi/agent/agents/reviewer.md` to give the reviewer file inspection tools without Bash or file editing:

```md
---
description: Check a change against its requirements.
tools: [read, grep, find, ls]
extensions: false
skills: false
---
Compare the files named in the assignment with the requirements.
For each discrepancy, give the file, line and a way to reproduce the problem.
```

Use `/reload` after editing profiles. The filename gives this profile the name `reviewer`. Set `name` to override it or `enabled: false` to disable it.

Pi reads `~/.pi/agent/agents/` first. In a trusted project it then reads `.agents/agents/` and `.pi/agents/`. The last file with a given name wins. An unknown field disables the profile. **Adding any profile file hides `general-purpose`**, even if the file is invalid or disabled.

### Choosing a model

Omit `model` to use the caller’s model unless the caller requests a different one. To pin a model, set `model: provider/model-id` with the full ID from Pi. A list restricts the choice to those IDs and defaults to the first. Pi won’t retry with the next model on failure.

A profile can pin `thinking` to `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. It can also pin `isolated` and `inherit_context`. Set `persist_session` to override the default for saving runs.

### Instructions and conversation access

By default the body replaces the parent’s instructions. Set `prompt_mode: append` to keep them and add the body. Pi lists the subagent’s own tools. With [System](context.md#system), it also keeps the Pi documentation index.

With `inherit_context: true`, a subagent can call `history({ id: parentId })` using the parent ID from `processes()`. It sees the conversation as it stood at launch. A live resume keeps the snapshot. Reopening from disk can’t restore it. A JavaScript job has no conversation to share.

An isolated agent gets built-in tools only, without extensions, skills or delegation. If granted context, it receives the active conversation as text. **Isolation doesn’t restrict filesystem access.** An agent with Bash can still read local files.

### Tools and delegation

- `tools` selects built-ins by exact name. Use a list, a comma-separated string or `[]`. Extensions can add tools unless you set `extensions: false`. A non-isolated reviewer can still find peers, send messages and wait for replies with extensions off.
- `disallowed_tools` excludes named tools, including extension tools. A shared tool such as `wait` applies to both agents and jobs. Check [older tool exclusions](../CHANGELOG.md#updating-scripts-and-profiles) when upgrading.
- Custom profiles can’t delegate by default. Use `allowed_subagents: [reviewer]` for a specific profile or `allowed_subagents: all` for any profile within the depth limit. The built-in profile allows delegation.

## Settings and integrations

Use `~/.pi/agent/subagents.json` for defaults. In a trusted project, `.pi/subagents.json` can override individual settings. These are the defaults:

```json
{
  "maxConcurrent": 10,
  "maxSubagentDepth": 2,
  "rememberAgents": true,
  "reportUsage": true,
  "headlessWaitMinutes": 0,
  "widgetMode": "all",
  "showModel": false,
  "showCost": false
}
```

All agents share `maxConcurrent` slots (1–1,024). Waiting holds a slot. If none are free, the main agent’s requests queue. A subagent’s request fails immediately so it can’t queue behind itself. The same setting affects [Code Mode workers](jobs.md#code-mode-workers).

`maxSubagentDepth` (0–16) counts each delegation, starting at zero for the main agent. A job keeps its creator’s depth. `rememberAgents` saves top-level conversations separately from the main resume picker. Set `widgetMode` to `"off"` to show just the active count.

In print and JSON modes, Pi can answer subagent questions while it waits for the agents to finish. `headlessWaitMinutes` limits the whole wait, including follow-ups (0–1,440 minutes, zero for no deadline). Jobs and their subagents don’t keep Pi open.

### Usage and cost

`ownUsage` covers the agent alone. `usage` also includes its delegates. Both totals span resumes. `toolUses` counts the agent’s own calls across runs that recorded the count. Set `reportUsage: false` to keep these counters without adding charges to the parent’s [session totals](context.md#reading-the-usage-totals).

### Checking for active work

If you embed Pi, bind the [idle callback](jobs.md#integrations). An extension can call `pi.events.emit('bitter-pi:agents:status', callback)` for a synchronous reply of `{ busy: boolean }`. Queued, running and finishing agents and pending notices count as busy. Only `busy: false` confirms that Agents is idle.

## Attribution

Agents originated in [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). See the [upstream MIT notice](../licenses/pi-subagents.txt).
