# Agent and job coordination

Use the ID from [`agent_run`](agents.md#agent_run) or [`job_run`](jobs.md#job_run) to check progress, send new information, collect a result or stop work. Both launches return immediately. Either extension provides these four tools. Pi can call them directly or from [Code Mode](setup.md#enabling-code-mode).

| To… | Call |
| --- | --- |
| Find the right ID or check progress without waiting | [`processes()`](#processes) |
| Send a message or write to Bash input | [`send({ to: id, input: text })`](#send) |
| Receive one message or completion notice | [`wait()`](#wait) |
| Collect results, even if notices are off | [`wait({ completionOf: [a, b] })`](#wait) |
| Cancel a task and its descendants | [`stop({ id })`](#stop) |

For example, this Code Mode script checks staged and unstaged changes in a Git repository. It starts both Bash jobs before waiting, then returns the status and log paths of checks that failed:

```js
const unstaged = await tools.job_run({ command: "git diff --check", label: "Unstaged" })
const staged = await tools.job_run({ command: "git diff --cached --check", label: "Staged" })
const { results } = await tools.wait({ completionOf: [unstaged.id, staged.id] })
return results.filter(r => r.exitCode !== 0 || r.reason !== "exit")
  .map(({ name, exitCode, reason, outputFile }) => ({ name, exitCode, reason, outputFile }))
```

## `processes`

Call `processes()` for a snapshot of the current branch. It returns your ID (`self`), a read-only file (`path`) and its row count (`count`). The file contains one JSON object per line and expires when your run ends. You need a [tool that can read the path](sdk.md#give-the-model-access-to-result-files).

For example, to find agents you can message, set `path` to the returned path and run:

```sh
jq -c 'select(.kind == "agent" and .accepts == "message") | {id, name, parentId, state}' "$path"
```

**Who can do what?** The listing includes live peers (the main session, subagents and jobs) and work you control. Seeing a peer’s description doesn’t give you its assignment prompt, transcript or result.

- You can send input to peers that accept it. Check `accepts` before sending.
- You can collect results and stop agents you started directly and **all jobs below you**, including jobs those agents started. This applies to the main session, subagents and JavaScript jobs.
- Only the agent or program that started a subagent can use its ID to read its transcript or resume it. On an agent row, `controlled: true` means [temporary supervision](#supervising-a-team), not ownership. Don’t use that flag to find your own agents.

With Agents installed, the `processes()` reply also shows `freeSlots`, `slotLimit`, `depth` and `maxDepth`. Unlike a [launch receipt](agents.md#agent_run), these report the **caller’s** depth and capacity now. JavaScript jobs keep their creator’s depth. The slot count covers the session, not just agents in the file. `maxDepth: null` means no depth limit.

| Field | Meaning |
| --- | --- |
| `accepts` | `"message"`, `"stdin"` or `false`. Isolated agents don’t accept messages. |
| `socket` | Path to the main session’s [Unix socket](#session-socket), when available. |
| `id`, `parentId` | Task ID and creator’s ID. The main session has no parent. |
| `invocation`, `parentInvocation` | Agent run number and, if the creator was a subagent, the run that launched this agent or job. |
| `createdAt`, `invokedAt` | First launch and most recent agent invocation, in Unix milliseconds. |
| `startedAt`, `completedAt` | Start and finish times in Unix milliseconds, when available. |

To find the caller’s parent, match `id` to `self` and read `parentId`.

### Live activity

For agents you control, compare `ownUsage` (the agent alone) with `usage` (including its delegates). Both include resumed runs. See [Usage and cost](agents.md#usage-and-cost).

`pendingMessages` counts messages and notices still in an inbox you control on this branch. Once Pi adds a message to the conversation, it no longer counts, even if the agent hasn’t acted on it.

For a running agent you control, Pi reports `activity` after the first event. A [status poll](#wait) returns the same information. Times are Unix milliseconds.

| Field | Meaning |
| --- | --- |
| `activity` | `inference`, `tool`, `waiting`, `compacting`, `retrying` or `settling` (finishing a turn or run). |
| `activityStartedAt` | When that activity or tool call began. |
| `lastProgressAt` | Last update Pi observed, including streamed model output or a tool update. Silence doesn’t establish that work has stopped. |
| `toolName` | One active tool, when applicable. If several run at once, Pi shows a non-`wait` tool first. `waiting` with `toolName: "wait"` is a tool call; without it the agent is waiting for its own delegates. |

### Supervising a team

Suppose you ask a lead to review a change and it starts two workers. Normally you collect the lead’s answer, not the workers’ answers. **If the lead fails, its workers keep running.** You temporarily control the workers that still had work to do.

The failure notice can include `runningChildren` and `pendingMessages`. Check `processes()` for current counts and rows marked `controlled: true`. `parentId` still points to the lead.

- **Collect or stop a worker.** `wait({ completionOf: id })` gets its result without removing the lead’s copy of its notice. [`stop({ id })`](#stop) cancels that worker’s part of the task. You don’t gain access to earlier private results or transcripts.
- **Give control back.** [Resume the lead](agents.md#when-an-agent-fails). Only the lead can resume its workers. Any wait you still have open for a worker’s result ends with an error when the lead resumes. The worker keeps running.
- **If another lead fails**, control passes up to the nearest caller that can still act. A JavaScript job loses control and its delegates stop when the program exits.

### Session socket

To report a build result to terminal Pi on Unix, a program running under your account can write to the main session’s private socket. Ask Pi for `socket` in the `kind: "session"` row of the `processes()` listing. Pi replaces the socket on reload and removes it on normal exit. The [SDK factories](sdk.md#agents-and-jobs) don’t open one.

With that path in the shell variable `socket`:

```sh
printf '%s\n' '{"from":"build","input":"Tests passed"}' | \
  node -e 'process.stdin.pipe(require("node:net").connect(process.argv[1]))' "$socket"
```

Each connection takes one newline-terminated UTF-8 JSON object. `from` is a nonempty sender label, not a verified identity or a return address. `input` is a string. The socket ignores malformed messages and sends no reply.

The message goes to the main session’s inbox on the current branch. `wait()` can receive it; otherwise Pi delivers it automatically, just like a [message from a subagent](#send). The socket doesn’t register the sender as a process. `send` can’t address another session.

## `send`

To point a peer to a failing test, use `send({ to: id, input: "See test/parser.ts:42." })`. **The receipt confirms acceptance, not a reply.** It contains `{ id, timestamp }` for a message (Unix milliseconds) or `{ id }` for Bash input.

| Recipient | Delivery |
| --- | --- |
| Main session or non-isolated subagent | `wait` can receive the message. Pi delivers unclaimed messages in batches after the agent’s current tools finish. |
| JavaScript job | The program reads messages explicitly with `wait`. |
| Bash job with `stdin: true` | Writes [literal text](jobs.md#bash-input) without adding a newline. Send `null` to close the pipe. |

A message can wake an idle session, even while you watch progress in `/agents` or `/jobs`. A draft or a question awaiting your answer can delay delivery. If you interrupt Pi’s response with Esc, pending messages wait for another turn or a new message.

**`pendingResume: true` on the receipt means the agent failed and needs a warm resume.** Its supervisor and surviving direct subagents can still send to it. Other peers may get `No live process with this ID on this branch`. Mail won’t restart the agent. Pi keeps unread messages with their original sender, run number and timestamp.

If someone stops the receiving agent, Pi discards unread messages and reports non-delivery to each sender whose inbox is still open. For example:

```json
{ "from": "worker-id", "invocation": 1, "timestamp": 1798475540000, "undelivered": { "timestamp": 1798475538721, "reason": "stopped" } }
```

The outer timestamp is the report time. `undelivered.timestamp` matches the original send receipt. `reason: "unavailable"` means the agent couldn’t keep the message for a resume. A message already added to the conversation or collected by `wait` isn’t returned. There is no delivery log across reloads or restarts.

## `wait`

**Use `wait()` for the next message and `completionOf` for a result.** A message is consumed once. A result stays available after collection. A completion notice is a message that may include a preview. `wait` doesn’t receive user input.

If a worker needs an answer before it can finish, waiting for its result can block both of you. Messages don’t interrupt `completionOf`. Wait for a message instead or set `timeout_ms`.

| Call | Returns when |
| --- | --- |
| `wait()` | Any message or completion notice arrives. |
| `wait({ messageFrom: id })` | A message or notice arrives from `id`, or the sender is unavailable. |
| `wait({ completionOf: id })` | The task finishes. |
| `wait({ completionOf: [a, b] })` | Both tasks finish. |
| `wait({ completionOf: [a, b], mode: "any" })` | Either task finishes. |
| `wait({ completionOf: id, timeout_ms: 0 })` | Immediately, with the current state. |

Use either `messageFrom` or `completionOf`, not both. Only `completionOf` accepts `mode` (`"all"` by default). Already finished tasks count, so remove their IDs before repeating an `"any"` wait.

Use `timeout_ms: 0` to check immediately or omit `timeout_ms` for no deadline. In print and JSON modes a timeout doesn’t limit [how long Pi stays open for subagents](agents.md#settings).

### Return value

**`ready` doesn’t mean success.** A failed or cancelled task counts as finished once its result is available. For example, a Bash job can return `event: "ready"` with `exitCode: 1`.

| `event` | Meaning |
| --- | --- |
| `ready` | A `message` or the requested `results` are available. |
| `timeout` | The wait expired. The work continues. |
| `closed` | No more messages are available from the selected sender. `pendingResume: true` means it failed and hasn’t resumed. |
| `interrupted` | A [user correction](#steering-during-a-wait) interrupted a timed wait for any message in Code Mode. |

**Reading a message.** `message` contains `from`, `timestamp`, the sender’s `invocation` if it’s an agent, and one of `input`, `completion` or [`undelivered`](#send). Pi adds uncollected messages and notices to agents’ conversations as JSON. JavaScript jobs receive them only through `wait`.

**Reading a batch.** `completionOf` returns one row in `results` per requested ID, in request order. This includes unfinished tasks on timeout or in `"any"` mode. Pi may display only states or a count for large batches. Code Mode gets the complete structured results. Filter that batch before resuming agents: a new wait by ID selects the new run.

**Checking an answer.** For [jobs](jobs.md#output-and-exit-status), check `reason` and, for Bash, `exitCode`. For [subagents](agents.md#results-and-transcripts), `result` is the final answer. `earlierAnswers` lists previous complete answers from that run, oldest first, even if the final turn failed. An empty final turn is an error.

Two cases need extra care:

- `settling: true` means cleanup is still underway, usually after a stop. Without `completedAt`, the agent is still stopping. With `completedAt`, the result is ready but usage totals may still change.
- `state: "unknown"` after a restart means the saved session has no final record. The agent may have finished, so check the work before repeating it. [Earlier sessions](setup.md#upgrading-from-1x) can still contain `state: "aborted"` or `limit: "time"` from an old timer.

### Steering during a wait

Press Enter or use RPC `steer` to redirect the main agent during a direct `wait`, even one with a target or timeout. The work continues and the agent can still collect the result. Esc interrupts the wait without sending an instruction. A follow-up stays queued.

In a Code Mode script, a timed wait for **any message** returns `{ event: "interrupted" }` if it would block while a correction is pending. The script keeps control so it can return earlier results without losing them:

```js
const messages = []
while (messages.length < 5) {
  const next = await tools.wait({ timeout_ms: 30000 })
  if (next.event !== "ready") return { messages, event: next.event }
  messages.push(next.message)
}
return { messages }
```

Pi reads the correction after the script returns. Another timed wait for any message can return `interrupted` again. A ready message or zero-timeout poll still returns immediately. In scripts, steering interrupts `tools.wait()` **without arguments** with an error. It doesn’t interrupt `messageFrom` or `completionOf` waits.

Pi tells extensions when you submit input, but not when it accepts a correction into the queue. If another extension delays processing, a correction can still wait behind a tool. If it intercepts Enter while a follow-up is already queued, the wait can end even though the correction didn’t go through.

### Completion notices

`notify` defaults to `true` for agents and `false` for jobs. A notice reports `state` and sets `truncated: true` if it omits answer text.

- **Who receives it?** An agent reports to its caller. A failed agent keeps its messages and subagent notices for a warm resume. A job also reports to its caller, which can be a running JavaScript job. If the caller has finished, the job reports to the nearest running parent agent or the main session instead. Direct messages never go to an ancestor in place of the recipient.
- **What clears it?** Collecting a finished result withdraws your pending notice, even with `timeout_ms: 0`. Listing results with `processes()` doesn’t affect delivery.
- **What if you stop work in the terminal?** Stopping an active task in `/agents` or `/jobs` puts `stopReason: "user"` in its result and any requested notice. Only the selected task sends a notice, not the descendants stopped with it. The notice can satisfy `wait()` or wake an idle caller unless the caller collects the result first.

### Prompt cache warming

With `cacheWarming` set to `"idle"`, Pi may refresh the prompt cache while the main session waits for a completion notice. Tasks with `notify: false` or notices addressed to other recipients don’t count.

## `stop`

Call `stop({ id })` on work you control. What stops depends on the state of that ID:

- **Running or queued:** Pi cancels the task and its descendants, including queued launches. For Bash, cancellation targets the [original process group](jobs.md#what-happens-when-bash-stops). Processes that change groups or start a new session can survive.
- **Failed agent with unread mail or surviving work:** Pi cancels the remaining team and descendant jobs and discards unread mail. The original error remains available. A later resume won’t replay discarded instructions.
- **Other finished work:** Pi only withdraws your pending notice. Stop any surviving jobs by their own IDs.

Stopping your own delegate suppresses its completion notice, including a pending failure notice. If a [temporary supervisor](#supervising-a-team) stops a running worker, the result reports `stopReason: "supervisor"`. The lead still gets any requested notice on resume, even if the worker finished just before the stop.
