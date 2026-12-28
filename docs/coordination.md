# Agent and job coordination

[`agent_run`](agents.md#agent_run) starts a subagent. [`job_run`](jobs.md#job_run) starts a Bash command or JavaScript program. Both return an ID immediately. Either extension provides the same four tools for working with those IDs.

| Tool | Purpose |
| --- | --- |
| [`processes`](#processes) | List peers and look up results. |
| [`send`](#send) | Deliver a message or write to a command’s standard input. |
| [`wait`](#wait) | Receive a message or collect one or more results. |
| [`stop`](#stop) | Cancel a task and its descendants. |

The model can call these tools directly or from JavaScript as `tools.processes()`, `tools.send(…)`, `tools.wait(…)` and `tools.stop(…)` in Code Mode.

## `processes`

`processes()` returns `{ self, path, count }`. `self` is the caller’s ID. `path` points to a read-only file containing one JSON object per line. `count` is the number of rows. The file lasts until the caller’s run ends.

With Agents installed, the reply also includes `freeSlots`, `slotLimit`, `depth` and `maxDepth`. These are the same [subagent limits](agents.md#agent_run) as in a launch receipt, but sampled now and with the **caller’s** depth. `maxDepth: null` means there is no depth limit. JavaScript jobs keep their creator’s depth. The slot count covers the session, not just the agents in the file.

The listing shows live **peers** on this branch (the main session, agents and jobs) and work you control. Check `accepts` before sending input. You may see a peer’s description, but visibility alone doesn’t grant access to its assignment prompt, transcript or result.

**Control** lets you collect results and stop work. The main session, subagents and JavaScript jobs each control their own **delegates** (agents they launch directly) and all jobs below them, including jobs started by their delegates.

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

For work you control, `pendingMessages` counts messages and notices waiting in the inbox on this branch. It doesn’t count messages already in the conversation, even if the agent hasn’t acted on them.

A running agent also reports its current `activity` once Pi sees the first event. A [status poll](#wait) returns the same information. Times are Unix milliseconds.

| Field | Meaning |
| --- | --- |
| `activity` | `inference`, `tool`, `waiting`, `compacting`, `retrying` or `settling` (finishing a turn or run). |
| `activityStartedAt` | When that activity or tool call began. |
| `lastProgressAt` | Last update Pi observed, including streamed model output or a tool update. Silence doesn’t establish that work has stopped. |
| `toolName` | One active tool, when applicable. If several run at once, Pi shows a non-`wait` tool first. `waiting` with `toolName: "wait"` is a tool call; without it the agent is waiting for its own delegates. |

### Supervising a team

If a delegated agent fails, its caller can inspect and stop the agents that were still working for it. The failure notice reports `runningChildren` and `pendingMessages` when present. Check `processes()` for current counts and rows marked `controlled: true`. `parentId` still identifies the original lead.

- Use `wait({ completionOf: id })` to collect a surviving worker’s result. This **doesn’t** remove the lead’s copy of its notice. Earlier private results and transcripts don’t become visible to the supervisor.
- To return control, [resume the lead](agents.md#when-an-agent-fails). Only the lead can resume its own workers. An outstanding wait by the supervisor for a worker’s result ends with an error when the lead resumes. The worker keeps running.
- If another agent in that chain fails, supervision passes up to the nearest caller that can still act. A JavaScript job loses control and its delegates stop when the program exits.

### Session socket

On Unix, programs running under your account can send messages to the main session. Ask Pi for the `socket` value in the `kind: "session"` row of `processes()`. Each main session has its own private socket. Pi replaces the socket on reload and removes it on normal exit.

With that path in the shell variable `socket`:

```sh
printf '%s\n' '{"from":"build","input":"Tests passed"}' | \
  node -e 'process.stdin.pipe(require("node:net").connect(process.argv[1]))' "$socket"
```

Each connection takes one newline-terminated UTF-8 JSON object. `from` is a nonempty sender label, not a verified identity or a return address. `input` is a string. The socket ignores malformed messages and sends no reply.

The message goes to the main session’s inbox on the current branch. `wait()` can receive it; otherwise Pi delivers it automatically, just like a [message from a subagent](#send). The socket doesn’t register the sender as a process. `send` can’t address another session.

## `send`

`send({ to: id, input: text })` returns `{ id, timestamp }` for a message or `{ id }` for Bash input. The timestamp is the send time in Unix milliseconds. Acceptance doesn’t mean the recipient has acted on the input.

| Recipient | Delivery |
| --- | --- |
| Main session or non-isolated subagent | `wait` can receive the message. Pi delivers unclaimed messages in batches after the agent’s current tools finish. |
| JavaScript job | The program reads messages explicitly with `wait`. |
| Bash job with `stdin: true` | Writes [literal text](jobs.md#bash-input) without adding a newline. Send `null` to close the pipe. |

A message can wake an idle session, even while you watch progress in `/agents` or `/jobs`. A draft or a question awaiting your answer can delay delivery. If you interrupt Pi’s response with Esc, pending messages wait for another turn or a new message.

If an agent fails, **unread mail waits for a warm resume** with its original sender, invocation and timestamp. While the agent is inactive, its supervisor and surviving direct subagents can still send to it. The receipt includes `pendingResume: true`. Mail alone won’t restart it. Other peers may get `No live process with this ID on this branch`.

If the recipient is explicitly stopped, Pi discards its unread messages and reports non-delivery to each sender whose inbox is still open. For example:

```json
{ "from": "worker-id", "invocation": 1, "timestamp": 1798475540000, "undelivered": { "timestamp": 1798475538721, "reason": "stopped" } }
```

The outer timestamp is the report time. `undelivered.timestamp` matches the original send receipt. `reason: "unavailable"` means the agent couldn’t keep the message for a resume. A message already added to the conversation or collected by `wait` isn’t returned. There is no delivery log across reloads or restarts.

## `wait`

Messages are consumed once. Results remain available after collection. A completion notice is a message about a finished task. It may include a result preview.

| Call | Returns when |
| --- | --- |
| `wait()` | Any message or completion notice arrives. |
| `wait({ messageFrom: id })` | A message or notice arrives from `id`, or the sender is unavailable. |
| `wait({ completionOf: id })` | The task finishes. |
| `wait({ completionOf: [a, b] })` | Both tasks finish. |
| `wait({ completionOf: [a, b], mode: "any" })` | Either task finishes. |
| `wait({ completionOf: id, timeout_ms: 0 })` | Immediately, with the current state. |

Use either `messageFrom` or `completionOf`, not both. Only `completionOf` accepts `mode` (`"all"` by default). Already finished tasks count, so remove their IDs before repeating an `"any"` wait.

**Messages from other processes don’t interrupt `completionOf`.** If the other agent needs a reply to finish, waiting for its result can block both agents indefinitely. Wait for a message or set `timeout_ms`. `wait` doesn’t receive user input.

### Return value

| `event` | Meaning |
| --- | --- |
| `ready` | A `message` or the requested `results` are available. |
| `timeout` | The wait expired. The work continues. Omit `timeout_ms` to wait indefinitely. |
| `closed` | No more messages are available from the selected sender. `pendingResume: true` means it failed and hasn’t resumed. |
| `interrupted` | A timed, untargeted wait in Code Mode yielded to [user steering](#steering-during-a-wait). |

A `message` contains `from`, `timestamp`, an agent’s `invocation` when applicable, and one of `input`, `completion` or [`undelivered`](#send). Pi automatically delivers uncollected messages and notices to agents as JSON in the conversation. JavaScript jobs receive them only through `wait`.

A `completionOf` wait returns `results` in request order for every selected ID, including unfinished tasks on timeout or in `"any"` mode. For large batches, Pi may shorten the displayed results to states or a count. Code Mode receives the complete structured results. Filter the original batch in Code Mode before resuming agents: later waits by ID select the current invocation.

For a subagent, `result` is the final answer. If the same run produced other complete answers, `earlierAnswers` lists them oldest first, even if the final turn failed. An empty final turn is an error, not a repeat of an earlier answer.

**`ready` doesn’t mean success.** Failed and cancelled tasks count as finished once a result is available. For example, `wait` can return `event: "ready"` for a Bash job with `exitCode: 1`.

After a restart, `state: "unknown"` means the saved session has no final record for that agent. It may have finished, so check the work before repeating it. [Earlier sessions](setup.md#upgrading-from-1x) can still contain `state: "aborted"` or `limit: "time"` from an old timer.

`settling: true` means an agent hasn’t finished cleaning up, usually after being stopped. Without `completedAt`, it is still stopping. With `completedAt`, its result is ready but cleanup and usage totals may still be pending.

In print and JSON modes, a `wait` timeout doesn’t limit [how long Pi stays open for subagents](agents.md#settings).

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

Pi reads the correction after the script returns. Another blocking inbox wait can return `interrupted` again. A ready message or a zero-timeout poll still returns immediately. Steering interrupts `tools.wait()` **without arguments** with an error as before. Inside scripts it doesn’t interrupt `messageFrom` or `completionOf` waits.

Pi tells extensions when you submit input, but not when it accepts a correction into the queue. If another extension delays processing, a correction can still wait behind a tool. If it intercepts Enter while a follow-up is already queued, the wait can end even though the correction didn’t go through.

### Completion notices

`notify` defaults to `true` for agents and `false` for jobs. Collecting a finished result withdraws its pending notice for that caller, even when polling with `timeout_ms: 0`. Listing results with `processes()` doesn’t affect delivery.

Notices and results both report `state`. A notice that omits any answer text has `truncated: true`.

If you stop an active task in `/agents` or `/jobs`, its result and any requested notice include `stopReason: "user"`. The notice can satisfy a pending `wait()` or wake an idle caller. Only the selected task sends a notice, not the descendants stopped with it. Collecting its result first still withdraws the notice.

A job’s notice goes to its caller, which can be a running JavaScript job. If the caller has finished, the nearest running parent agent or the main session receives it instead. Direct messages are never forwarded to an ancestor. A failed agent keeps its own messages and subagent notices for a warm resume.

### Prompt cache warming

With `cacheWarming` set to `"idle"`, Pi may refresh the prompt cache while the main session waits for a completion notice. Tasks with `notify: false` or notices addressed to other recipients don’t count.

## `stop`

`stop({ id })` cancels an active task and its descendants, including queued launches. For Bash, cancellation targets the original process group. Processes that change groups or start a new session can survive. Stopping your own delegate suppresses its completion notice. If a [temporary supervisor](#supervising-a-team) stops a running worker, the result reports `stopReason: "supervisor"`. The lead still gets any requested notice on resume, even if the worker finished just before the stop.

**After an agent fails**, `stop` on its ID cancels the remaining team and descendant jobs, discards unread mail and withdraws the caller’s own pending failure notice. The original error stays available. A later resume doesn’t replay the discarded instructions.

For other finished work, `stop` only withdraws the caller’s own pending notice. Stop any surviving jobs by their own IDs.
