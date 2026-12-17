# Jobs

A job runs a Bash command or a JavaScript program in the background. Pi can notify the agent when the job finishes. You can inspect the job in `/jobs` without waiting for the agent to ask for its output.

## Starting a job

`job_run` takes exactly one of `command` and `code`. It returns `{ id }` without waiting for the job to finish. Both run in the caller’s working directory. `label`, `timeoutSeconds` and `wakeOnExit` are optional.

```js
const job = await tools.job_run({ command: "npm test", label: "Run tests" })
return await tools.job_read({ ...job, view: "status", waitSeconds: 5 })
```

`waitSeconds` limits how long the read waits. If the tests take longer than five seconds, they keep running. `timeoutSeconds` limits the job itself, including startup. Without it, Jobs sets no deadline.

Bash runs without stdin or a TTY. It inherits Pi’s process environment, except for the worker limit calculated by Bitter Pi. The interactive Bash tool’s shell settings and command prefix don’t apply. Bash jobs require POSIX process groups.

## JavaScript and MCP

With Code Mode active, `code` accepts the body of an async JavaScript function. The program can call tools, including MCP tools, while you keep working. It has its own variables and Code Mode store. It receives source text, not a closure over the caller’s variables.

For example, this job waits for a new reply in a thread. The example server returns the whole thread as JSON in its first text block. Use the tool name, arguments, pagination and result format of your own server.

```js
return await tools.job_run({
  label: "Wait for a thread reply",
  timeoutSeconds: 3600,
  wakeOnExit: true,
  code: `
    async function read() {
      const result = await tools.mcp__slack__read_thread({
        channel: "C123", thread_ts: "123.456"
      })
      return JSON.parse(result.content[0].text).messages
    }
    const seen = new Set((await read()).map(m => m.ts))
    while (true) {
      await tools.sleep({ seconds: 60 })
      const replies = (await read()).filter(m => !seen.has(m.ts))
      if (replies.length) return replies
    }
  `
})
```

The first read establishes the baseline. A change to unrelated metadata doesn’t wake Pi. `tools.sleep` is available only in JavaScript jobs. It accepts a positive number of seconds, including fractions, up to 2,147,483.647. Cancelling the job interrupts the wait.

The program needs no model to drive it. Explicit `models` calls, delegated agents and turns triggered by notifications can incur charges. If Code Mode is off, `job_run` accepts only Bash commands. Pi can activate Code Mode when an MCP server connects. Jobs doesn’t activate it.

### Access and trust

The program starts with the creator’s callable tool names and any connecting MCP namespaces. Its temporary Pi session loads its own extensions and can open separate MCP connections. Pi resolves late tools in that session when the program calls them. Tools installed only in the parent session may be absent. The job uses Pi’s argument validation and the tool hooks loaded in its own session. Calls that ask for interactive approval fail instead of opening a dialog.

Parent-only hooks, SDK filters on tools still connecting and later changes in the parent’s tool selection may not carry over. Jobs is not an isolation boundary. For untrusted work, run Pi in a restricted container or VM and limit access at each connected service.

## Inspecting jobs

Open `/jobs` and press Enter on a job to see its output. Use ↑ and ↓ to scroll, ← and → to pan, and Esc to go back.

| Key | Action |
| --- | --- |
| `f` | Follow new output or pause scrolling. |
| `i` | Show details, including the path to the log. |
| `w` | Turn the exit notification on or off. |
| `x` | Stop the job and its descendants after confirmation. |

A countdown shows the time left before the deadline. Outside the terminal UI, `/jobs` prints an activity summary.

### Finding jobs

`job_list({})` returns `{ path, count }` for a read-only JSONL snapshot. It lists all visible jobs on this branch, oldest first, including jobs with pending notifications and up to 128 other finished jobs. Each row contains an ID, state, timing, notification status and any exit details. `outputFile` points to the log when available. The snapshot contains no log contents and expires when the caller’s run ends. Job logs have their own [lifetime](#ownership-and-cancellation).

For example, to find jobs that timed out in Code Mode with `jq` installed:

```js
const { path } = await tools.job_list({})
const filter = 'select(.reason == "timeout")'
return (await tools.bash({ command: `jq -c '${filter}' ${JSON.stringify(path)}` })).output
```

Each listing creates a separate file. To follow a known job, use its ID:

- `job_read({ id })` returns status and the end of the output. Pass the previous byte `cursor` to read from that point. Each reader has its own position. `view: "status"` omits output.
- `job_watch({ id, enabled: true })` requests one exit notification, even for a finished job. Set `enabled: false` to withdraw a pending request without stopping the job.
- `job_cancel({ id })` stops active work and cancels unsent notifications. For a finished job, it affects only that job’s pending notification.

Bash logs stdout and stderr as the command runs. JavaScript logs Code Mode’s formatted output at completion, including `text()` calls and the return value. The `reason` is `completed` for a successful script or `script_error` for a failed one. Check `error` and the log for details. JavaScript has no OS exit code or signal. A timeout, cancellation or incomplete cleanup has its own reason.

`truncated` means the read omits some captured output. `outputFile`, when available, points to the captured log. `outputIncomplete` means the log itself may be incomplete. For large results or images, Code Mode can include separate temporary file paths in the output.

## What happens when a job finishes?

Set `wakeOnExit: true` to request a one-time notification. Reading the output doesn’t cancel it. A sent notification can’t be repeated.

If Pi is busy, the notification arrives after the current tools finish and before the next model request. If Pi is idle, the notification can start another turn. A draft in the editor or an open dialog can delay delivery. Aborting pauses automatic delivery; use `/jobs retry` to retry pending notifications.

A notification includes the status and the end of the output in one JSON line of up to 4 KiB per job. Pi batches up to 128 jobs or 50 KiB for the same recipient, whichever comes first.

## Ownership and cancellation

The main session can inspect every job on its branch. Subagents and JavaScript programs can inspect and control their own descendants. A program can start more jobs. They keep running after their creator finishes. Notifications go to the nearest agent still running in the chain of callers, or to the main conversation. They never restart a finished subagent or the JavaScript program.

With [Agents](agents.md#tools-and-delegation) enabled, a program that can delegate can start foreground or background agents. It can collect answers with `agent_result`. Any agents still running or queued when the program exits are stopped. Jobs started by those agents remain independent.

Explicitly stopping a running job or agent stops its whole descendant tree, including Bash process groups. This can’t undo external side effects. Changing branches, reloading Pi or closing the session clears jobs and their temporary logs. Ordinary compaction leaves jobs running. A headless session doesn’t stay open for jobs. A forced exit can leave processes or files behind.

## Code Mode workers

Each script holds one worker, even during sleep or while waiting for a tool. With Agents, Jobs or both enabled, the worker ceiling is the highest active [maxConcurrent](agents.md#settings-and-integrations) in the process, plus one for the parent, plus one per live JavaScript job. With the default settings and three JavaScript jobs the ceiling is 14. It doesn’t reserve memory or agent slots.

An explicit `PI_CODEMODE_MAX_WORKERS` takes precedence. If all workers are busy, Pi queues scripts for up to 60 seconds or until an earlier deadline. Waiting for another script in a full pool can time out. Memory use and MCP connections grow with concurrent jobs. See the [design](javascript-jobs.md) and [measurements](../benchmarks/README.md#javascript-jobs).

## Integrations

Emit `bitter-pi:jobs:status` with `{ sessionId, respond }` to get a synchronous reply containing `{ sessionId, busy, visibleCount }`. Listen to `bitter-pi:jobs:changed` for updates. The count is zero when the panel already displays the jobs. Only an explicit `busy: false` confirms that Jobs is idle.
