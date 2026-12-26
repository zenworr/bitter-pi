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

With Agents installed, the reply also includes `freeSlots`, `slotLimit`, `depth` and `maxDepth`. These are the same [subagent limits](agents.md#agent_run) as in a launch receipt, but sampled now and with the **caller’s** depth. JavaScript jobs keep their creator’s depth. The slot count covers the session, not just the agents in the file.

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

`send({ to: id, input: text })` returns `{ id }` when the recipient accepts the input. This doesn’t mean the recipient has acted on it.

| Recipient | Delivery |
| --- | --- |
| Main session or non-isolated subagent | `wait` can receive the message. Pi delivers unclaimed messages in batches after the agent’s current tools finish. |
| JavaScript job | The program reads messages explicitly with `wait`. |
| Bash job with `stdin: true` | Writes [literal text](jobs.md#bash-input) without adding a newline. Send `null` to close the pipe. |

A message can wake an idle session, even while you watch progress in `/agents` or `/jobs`. A draft or a question awaiting your answer can delay delivery. If you interrupt Pi’s response with Esc, pending messages wait for another turn or a new message.

`No live process with this ID on this branch` can mean a peer has finished, even if the ID was valid earlier. A finished subagent can receive messages again after it [resumes](agents.md#agent_run).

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
| `closed` | The sender selected by `messageFrom` is unknown, unavailable on this branch or finished with no pending messages. |

A `message` contains `from`, an agent’s `invocation` when applicable, and either `input` or `completion`. Pi automatically delivers uncollected messages and notices to agents as JSON in the conversation. JavaScript jobs receive them only through `wait`.

A `completionOf` wait returns `results` in request order for every selected ID, including unfinished tasks on timeout or in `"any"` mode. For large batches, Pi may shorten the displayed results to states or a count. Code Mode receives the complete structured results. Filter the original batch in Code Mode before resuming agents: later waits by ID select the current invocation.

For a subagent, `result` is the final answer. If the same run produced other complete answers, `earlierAnswers` lists them oldest first, even if the final turn failed. An empty final turn is an error, not a repeat of an earlier answer.

**`ready` doesn’t mean success.** Failed and cancelled tasks count as finished once a result is available. For example, `wait` can return `event: "ready"` for a Bash job with `exitCode: 1`.

After a restart, `state: "unknown"` means the saved session has no final record for that agent. It may have finished, so check the work before repeating it. [Earlier sessions](setup.md#upgrading-from-1x) can still contain `state: "aborted"` or `limit: "time"` from an old timer.

`settling: true` means an agent hasn’t finished cleaning up, usually after being stopped. Without `completedAt`, it is still stopping. With `completedAt`, its result is ready but cleanup and usage totals may still be pending.

In print and JSON modes, a `wait` timeout doesn’t limit [how long Pi stays open for subagents](agents.md#settings).

Press Enter or use RPC `steer` to redirect the main agent during a direct `wait`, even one with a target or timeout. The work continues and the agent can still collect the result. Esc interrupts the wait without sending an instruction. A follow-up stays queued.

Inside a Code Mode script, steering can interrupt `tools.wait()` with no arguments. A script waiting for a particular task, sender or timeout keeps running.

Pi tells extensions when you submit input, but not when it accepts a correction into the queue. If another extension delays processing, a correction can still wait behind a tool. If it intercepts Enter while a follow-up is already queued, the wait can end even though the correction didn’t go through.

### Completion notices

`notify` defaults to `true` for agents and `false` for jobs. Collecting a finished result withdraws its pending notice for that caller, even when polling with `timeout_ms: 0`. Listing results with `processes()` doesn’t affect delivery.

Notices and results both report `state`. A notice that omits any answer text has `truncated: true`.

If you stop a task in `/agents` or `/jobs`, its result and any requested notice include `stopReason: "user"`. The notice can satisfy a pending `wait()` or wake an idle caller. Only the selected task sends a notice, not the descendants stopped with it. Collecting its result first still withdraws the notice.

A job’s notice goes to its caller, which can be a running JavaScript job. If the caller has finished, the nearest running parent agent or the main session receives it instead. Direct messages aren’t forwarded and don’t carry over when an agent resumes.

### Prompt cache warming

With `cacheWarming` set to `"idle"`, Pi may refresh the prompt cache while the main session waits for a completion notice. Tasks with `notify: false` or notices addressed to other recipients don’t count.

## `stop`

`stop({ id })` cancels an active task and its descendants, including queued launches. For Bash, cancellation targets the original process group. Processes that change groups or start a new session can survive. Cancellation with `stop` doesn’t send a completion notice.

For finished work, `stop` only withdraws the pending notice. Stop any surviving jobs by their own IDs.
