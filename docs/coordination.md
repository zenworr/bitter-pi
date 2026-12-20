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

The listing includes the main session, live agents and jobs on the current branch, and results the caller controls. Messaging a peer doesn’t grant access to its assignment, result or transcript. The main agent controls its delegates and all jobs on the branch. Subagents control their own delegates and the jobs below them.

| Field | Meaning |
| --- | --- |
| `accepts` | `"message"`, `"stdin"` or `false`. Isolated agents don’t accept messages. |
| `id`, `parentId` | Task ID and creator’s ID. The main session has no parent. |
| `invocation`, `parentInvocation` | Agent run number and, for jobs started by an agent, the run that started the job. |
| `createdAt`, `invokedAt` | First launch and most recent agent invocation, in Unix milliseconds. |
| `startedAt`, `completedAt` | Start and finish times in Unix milliseconds, when available. |

To find the caller’s parent, match `id` to `self` and read `parentId`.

To search saved answers for `timeout`, set `path` to the returned file path and run:

```sh
jq -c 'select(.result? | strings | test("timeout"; "i")) | {id, description}' "$path"
```

## `send`

`send({ to: id, input: text })` returns `{ id }` when the recipient accepts the input.

| Recipient | Delivery |
| --- | --- |
| Main session or non-isolated subagent | `wait` can receive the message. Unclaimed messages arrive together after the agent’s current tools finish. |
| JavaScript job | The program reads messages explicitly with `wait`. |
| Bash job with `stdin: true` | Writes [literal text](jobs.md#bash-input) without adding a newline. Send `null` to close the pipe. |

A message can wake the idle main session and start a billable turn. A draft or open dialog can delay delivery. After Esc, pending messages wait for another turn or a new message. To contact a finished subagent, [resume it](agents.md#agent_run).

## `wait`

Messages are consumed once. Results remain available after collection. A completion notice is a message containing a preview of a result.

| Call | Returns when |
| --- | --- |
| `wait()` | Any message or completion notice arrives. |
| `wait({ messageFrom: id })` | A message or notice arrives from `id`, or the sender closes. |
| `wait({ completionOf: id })` | The task finishes. |
| `wait({ completionOf: [a, b] })` | Both tasks finish. |
| `wait({ completionOf: [a, b], mode: "any" })` | Either task finishes. |
| `wait({ completionOf: id, timeout_ms: 0 })` | Immediately, with the current state. |

`messageFrom` and `completionOf` are mutually exclusive. Only `completionOf` accepts `mode` (`"all"` by default). Already finished tasks count, so remove their IDs before repeating an `"any"` wait.

**Messages don’t interrupt `completionOf`.** If the other agent needs a reply to finish, waiting for its result can block both agents indefinitely. Wait for a message or set `timeout_ms`. To ask the user a question, end the turn instead of calling `wait`.

### Return value

| `event` | Meaning |
| --- | --- |
| `ready` | A `message` or the requested `results` are available. |
| `timeout` | The wait expired. The work continues. Omit `timeout_ms` to wait indefinitely. |
| `closed` | The selected sender can no longer reply and has no pending messages. |

A `message` contains `from`, an agent’s `invocation` when applicable, and either `input` or `completion`. Messages that arrive before `wait` remain available until received or delivered to the agent.

A `completionOf` wait returns `results` in request order for every selected ID, including unfinished tasks on timeout or in `"any"` mode. Check each result’s state. Failure and cancellation count as finished. For large batches, Pi may shorten the displayed results to states or a count. Code Mode receives the complete structured results.

Esc interrupts a wait without stopping the tasks. Steering the main conversation with Enter or RPC `steer` can interrupt a bare `wait()`. For a wait with a target or timeout, steering stays queued.

### Completion notices

`notify` defaults to `true` for agents and `false` for jobs. Collecting a finished result withdraws its pending notice for that caller. Listing results with `processes()` doesn’t affect delivery.

If a job outlives its caller, the notice goes to the nearest running agent in the chain, ultimately the main session. Direct messages go only to the named recipient. Resuming an agent creates a new inbox.

### Prompt cache warming

With Pi’s `cacheWarming` set to `"idle"`, a running agent or job can keep the main session’s prompt cache warm if its completion notice will go to that session. Pi estimates the savings as it would during an active turn. Silent tasks and notices for other recipients don’t count.

Pi 1.10.0 requires a known cache lifetime and at least $0.05 in estimated savings per refresh. Refreshes count toward usage. The idle limit is 30 minutes from the last regular model request.

## `stop`

`stop({ id })` cancels an active task and its descendants, including queued launches and Bash process groups. Only callers that control a task can stop it or collect its result.

For finished work, `stop` only withdraws the pending notice. Stop any surviving jobs by their own IDs.
