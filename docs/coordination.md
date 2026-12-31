# Coordination

Agents and Jobs share four tools. Whichever one you load, the agent can use them to check on background work, send it information, collect results and stop it. They work directly or from [Code Mode](setup.md#enabling-code-mode).

| To… | Call |
| --- | --- |
| Find an ID or check progress | [`processes()`](#processes) |
| Send a message or write to Bash input | [`send({ to: id, input: text })`](#send) |
| Receive one message or completion notice | [`wait()`](#wait) |
| Collect results | [`wait({ completionOf: [a, b] })`](#wait) |
| Cancel a task and its descendants | [`stop({ id })`](#stop) |

[`agent_run`](agents.md#agent_run) and [`job_run`](jobs.md#job_run) both return an ID immediately. This script starts two Git checks at once, waits for both and returns only the ones that failed:

```js
const unstaged = await tools.job_run({ command: "git diff --check", label: "Unstaged" })
const staged = await tools.job_run({ command: "git diff --cached --check", label: "Staged" })
const { results } = await tools.wait({ completionOf: [unstaged.id, staged.id] })
return results.filter(r => r.exitCode !== 0 || r.reason !== "exit")
  .map(({ name, exitCode, reason, outputFile }) => ({ name, exitCode, reason, outputFile }))
```

## Messages, notices and results

These are easy to confuse:

- **A message** is text one agent or program sends to another. It’s read once.
- **A completion notice** is a message Pi sends when a task finishes. It can include a preview of the result, but not necessarily all of it.
- **A result** is what the task produced. The caller can collect it by ID as often as it needs, whether or not it asked for a notice.

A notice can wake an idle conversation, so the agent doesn’t have to sit and wait. Collecting a result withdraws a notice that hasn’t been delivered yet.

## `processes`

Returns a snapshot of the current branch: the caller’s ID (`self`), a read-only file (`path`) and its number of rows (`count`). The file has one JSON object per line and expires when the caller’s run ends. In a Pi SDK application, the model needs [a tool that can read it](sdk.md#give-the-model-access-to-result-files).

For example, to find agents that accept messages, set `path` to the returned path and run:

```sh
jq -c 'select(.kind == "agent" and .accepts == "message") | {id, name, parentId, state}' "$path"
```

The file lists live peers (the main session, subagents and jobs) and work the caller controls.

**What can the caller do with each one?**

- **Send input** to any peer that accepts it. Check `accepts` first.
- **Collect results and stop work** for agents it started directly and for **all jobs below it**, including jobs those agents started. This applies equally to the main session, subagents and JavaScript jobs.
- **Read a transcript or resume** only the subagents it started. Seeing a peer’s description doesn’t reveal its prompt, transcript or result.

| Field | Meaning |
| --- | --- |
| `accepts` | `"message"`, `"stdin"` or `false`. Isolated agents don’t accept messages. |
| `socket` | Path to the main session’s [Unix socket](#session-socket), when available. |
| `id`, `parentId` | Task ID and creator’s ID. The main session has no parent. To find the caller’s parent, match `id` to `self`. |
| `invocation`, `parentInvocation` | Agent run number and, if the creator was a subagent, the run that launched this agent or job. |
| `createdAt`, `invokedAt` | First launch and most recent agent invocation, in Unix milliseconds. |
| `startedAt`, `completedAt` | Start and finish times in Unix milliseconds, when available. |
| `controlled` | `true` on an agent the caller is [temporarily supervising](#supervising-a-team). It doesn’t mean the caller started it. |

With Agents loaded, the `processes()` reply also has `freeSlots`, `slotLimit`, `depth` and `maxDepth`. Slots count across the whole session, not just the agents in the file. `depth` is the caller’s own, unlike in a [launch receipt](agents.md#agent_run). JavaScript jobs have their creator’s depth. `maxDepth: null` means there’s no limit.

### Live activity

For a running agent the caller controls, the listing shows what it’s doing now. A [zero-timeout wait](#wait) returns the same information. Times are Unix milliseconds.

| Field | Meaning |
| --- | --- |
| `activity` | `inference`, `tool`, `waiting`, `compacting`, `retrying` or `settling` (finishing a turn or run). Available after the first event. |
| `activityStartedAt` | When that activity or tool call began. |
| `lastProgressAt` | Last update Pi observed, including streamed model output or a tool update. Silence doesn’t establish that work has stopped. |
| `toolName` | One active tool, when applicable. If several run at once, Pi shows a non-`wait` tool first. `waiting` with `toolName: "wait"` is a tool call; without it the agent is waiting for its own delegates. |

`pendingMessages` counts messages and notices still in an inbox the caller controls on this branch. Once a message is in the conversation, it no longer counts, even if the agent hasn’t acted on it. `ownUsage` and `usage` report [tokens and cost](agents.md#usage-and-cost) for the agent alone and with its delegates.

### Supervising a team

Suppose Pi asks a lead to review a change, and the lead starts two workers. Normally Pi collects only the lead’s answer. **If the lead fails, its workers keep running**, and Pi temporarily controls the ones that still had work to do.

The failure notice can include `runningChildren` and `pendingMessages`. In `processes()`, the workers are marked `controlled: true`, and their `parentId` still points to the lead.

- **To collect or stop a worker**, use `wait({ completionOf: id })` or [`stop({ id })`](#stop). Collecting its result doesn’t remove the lead’s copy of the notice. Supervision doesn’t give access to transcripts or to answers that were already finished.
- **To hand the team back**, [resume the lead](agents.md#when-an-agent-fails). Only the lead can resume its workers. Any open wait for a worker’s result ends with an error, but the worker keeps running.
- **If the supervisor is a lead that also fails**, control passes to the nearest caller that can still act. If it’s a JavaScript job, its delegates stop when the program exits.

## `send`

Sends a message to a peer or writes to a Bash job’s input. For example, `send({ to: id, input: "See test/parser.ts:42." })`.

| Recipient | Delivery |
| --- | --- |
| Main session or non-isolated subagent | Pi adds the message to the conversation after the agent’s current tools finish, in batches, unless `wait` receives it first. |
| JavaScript job | The program has to read it with `wait`. |
| Bash job with `stdin: true` | Written [exactly as given](jobs.md#bash-input), without a newline. Send `null` to close the pipe. |

**The receipt confirms that Pi accepted the message, not that anyone has answered.** It contains `{ id, timestamp }` for a message (Unix milliseconds) or `{ id }` for Bash input.

A message can wake an idle session, even while you’re looking at `/agents` or `/jobs`. If you have a draft in the prompt or a question waiting for your answer, delivery can be delayed. If you interrupt Pi’s response with Esc, pending messages wait for another turn or a new message.

### Messages that can’t be delivered

**A failed agent keeps its messages for a warm resume.** The receipt has `pendingResume: true`. Its supervisor and surviving direct subagents can still send to it, but messages don’t restart it. Other peers may get `No live process with this ID on this branch`. Unread messages keep their original sender, run number and timestamp.

**If the receiving agent is stopped**, Pi discards its unread messages and tells each sender whose inbox is still open:

```json
{ "from": "worker-id", "invocation": 1, "timestamp": 1798475540000, "undelivered": { "timestamp": 1798475538721, "reason": "stopped" } }
```

The outer timestamp is when Pi reported it. `undelivered.timestamp` matches the original receipt. `reason: "unavailable"` means the agent couldn’t keep the message for a resume. Messages it had already read aren’t reported. Pi doesn’t keep a delivery log across reloads or restarts.

## `wait`

With no arguments, `wait` returns the next message or completion notice from anyone. With `completionOf`, it waits for results instead. Neither receives user input.

| Call | Returns when |
| --- | --- |
| `wait()` | Any message or completion notice arrives. |
| `wait({ messageFrom: id })` | A message or notice arrives from `id`, or the sender is unavailable. |
| `wait({ completionOf: id })` | The task finishes. |
| `wait({ completionOf: [a, b] })` | Both tasks finish. |
| `wait({ completionOf: [a, b], mode: "any" })` | Either task finishes. |
| `wait({ completionOf: id, timeout_ms: 0 })` | Immediately, with the current state. |

- Omit `timeout_ms` to wait without a deadline. A timeout ends the wait, not the work.
- Use either `messageFrom` or `completionOf`, not both. `mode` works only with `completionOf` and defaults to `"all"`.
- Tasks that have already finished count, so remove their IDs before you repeat an `"any"` wait.

**Watch out for deadlocks.** Messages don’t interrupt `completionOf`. If a worker needs an answer before it can finish and its caller is waiting for its result, both are stuck. Wait for a message instead, or set a timeout.

### Return value

| `event` | Meaning |
| --- | --- |
| `ready` | A `message` or the requested `results` are available. |
| `timeout` | The wait expired. The work continues. |
| `closed` | No more messages are available from the selected sender. `pendingResume: true` means it failed and hasn’t resumed. |
| `interrupted` | A [user correction](#steering-during-a-wait) interrupted a timed wait for any message in Code Mode. |

**`ready` doesn’t mean the task succeeded.** A Bash job can return `ready` with `exitCode: 1`. For [jobs](jobs.md#output-and-exit-status), check `reason` and, for Bash, `exitCode`. For [subagents](agents.md#results-and-transcripts), check `state`, then read `result`.

**`message`** contains `from`, `timestamp`, the sender’s `invocation` if it’s an agent, and one of `input`, `completion` or [`undelivered`](#messages-that-cant-be-delivered). If an agent doesn’t collect a message, Pi adds it to the conversation as JSON. JavaScript jobs receive messages only through `wait`.

**`results`** has one row for each requested ID, in the same order, including tasks that haven’t finished. For large batches, Pi may show only states or a count on a direct call. Code Mode gets the complete results. Use that batch before you resume any of its agents: afterward, the ID refers to the new run.

Two states need extra care:

- **`settling: true`** means cleanup is still underway, usually after a stop. Without `completedAt`, the agent is still stopping. With `completedAt`, the result is ready but usage totals may still change.
- **`state: "unknown"`** after a restart means Pi has no final record. The agent may have finished, so check its work before repeating it. Sessions from [older versions](setup.md#upgrading-from-1x) can also contain `state: "aborted"` or `limit: "time"`.

### Steering during a wait

To redirect the main agent, press Enter to send a correction or use `steer` over RPC. To redirect a [subagent](agents.md#managing-subagents), choose **Message** in `/agents`. Both interrupt a direct `wait` in the selected conversation, but the work continues and the agent can still collect the result. An ordinary `send` doesn’t interrupt a wait for results.

In the main session, Esc interrupts the wait without sending anything. A follow-up stays queued.

A Code Mode script is different, because interrupting it could lose results it has already collected. A subagent gets your correction once its script returns. In the main session, a timed wait for **any message** returns `{ event: "interrupted" }` if it would block while a correction is pending. The script can then return what it has:

```js
const messages = []
while (messages.length < 5) {
  const next = await tools.wait({ timeout_ms: 30000 })
  if (next.event !== "ready") return { messages, event: next.event }
  messages.push(next.message)
}
return { messages }
```

Pi reads the correction once the script returns. In main-session scripts:

- Another timed wait for any message can return `interrupted` again. A ready message or a zero-timeout check still returns immediately.
- `tools.wait()` **without arguments** ends with an error.
- `messageFrom` and `completionOf` waits aren’t interrupted, so set a timeout if you want to be able to step in.

Pi tells extensions when you submit input, but not when it accepts a correction into the queue. If another extension delays processing, a correction can still wait behind a tool. If it intercepts Enter while a follow-up is already queued, the wait can end even though the correction didn’t go through.

### Completion notices

Agents send a notice by default. Jobs don’t, unless you set `notify: true`. A notice reports `state` and has `truncated: true` if it leaves out answer text.

**Who receives it?** The caller. If a job’s caller has finished, the notice goes to the nearest running parent agent or the main session. If an agent failed, Pi keeps notices from its subagents for a warm resume. Unlike a job’s notice, a direct message is never passed on to someone else.

**What clears it?** Collecting the finished result, even with `timeout_ms: 0`. Listing it with `processes()` doesn’t.

**What if you stop work yourself?** Stopping a task in `/agents` or `/jobs` puts `stopReason: "user"` in its result and in any notice the caller asked for. Only the task you selected sends one, not the descendants stopped with it.

### Prompt cache warming

With Pi’s `cacheWarming` set to `"idle"`, Pi may refresh the prompt cache while the main session waits for a notice. Tasks with `notify: false`, or whose notices go elsewhere, don’t count.

## `stop`

What `stop({ id })` does depends on the task:

- **Running or queued:** Pi cancels it and its descendants, including queued launches. For Bash, this kills the [original process group](jobs.md#what-happens-when-bash-stops). Processes that have left the group can survive.
- **A failed agent with unread messages or surviving work:** Pi cancels the rest of its team and their jobs, and discards the messages. The original error stays available. Resuming it later won’t bring the messages back.
- **Anything else that has finished:** Pi only withdraws the pending notice. If it left jobs running, stop them by their own IDs.

Stopping a task you started suppresses its notice, including a pending failure notice. If a [temporary supervisor](#supervising-a-team) stops a worker, the result has `stopReason: "supervisor"`, and the lead still gets any notice it asked for when it resumes, even if the worker finished just before the stop.

## Session socket

Programs outside Pi can send a message to a running Pi CLI session. On Unix, each main session with Agents or Jobs has a private socket, even before it starts any work. Get its path from `socket` in the `kind: "session"` row of `processes()`.

For example, a build script could report its result. With the path in the shell variable `socket`:

```sh
printf '%s\n' '{"from":"build","input":"Tests passed"}' | \
  node -e 'process.stdin.pipe(require("node:net").connect(process.argv[1]))' "$socket"
```

Each connection takes one JSON object on a single line, encoded as UTF-8. `from` is any nonempty label. Pi doesn’t verify it, and the agent can’t reply to it. `input` is a string. The socket ignores malformed messages and never sends a reply.

The message arrives in the main session on the current branch, just like one from a [subagent](#send). Any program running under your account can use the socket. Pi replaces it on reload and removes it on normal exit. The [Pi SDK factories](sdk.md#agents-and-jobs) don’t open one, and `send` can’t reach other sessions.
