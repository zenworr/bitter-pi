# Jobs

A job runs a Bash command or a [JavaScript program](#javascript-and-mcp) in the background. You can follow the output in `/jobs` while the agent keeps working. Pi can notify the agent when the job finishes.

## Starting a job

`job_run` starts a job in the caller’s working directory and immediately returns `{ id }`. Pass a Bash command as `command` or a JavaScript program as `code`. You can give either a `label`, set a deadline with `timeoutSeconds` or request a [notification](#what-happens-when-a-job-finishes) with `wakeOnExit: true`.

For example, this Code Mode script starts the test suite and waits up to five seconds for its status:

```js
const job = await tools.job_run({ command: "npm test", label: "Run tests" })
return await tools.job_read({ ...job, view: "status", waitSeconds: 5 })
```

`waitSeconds` limits the read. If the tests take longer, they keep running. Use `timeoutSeconds` to limit the job itself, including startup. By default a job has no deadline.

Bash jobs require a Unix-like system with POSIX process groups. They run without stdin or a terminal, so use commands that don’t need interactive input. They inherit Pi’s environment except for the [worker limit](#code-mode-workers) calculated by Bitter Pi. The interactive Bash tool’s shell settings and command prefix don’t apply.

## JavaScript and MCP

With Code Mode active, `job_run` accepts the body of an async JavaScript function as `code`. The program can call Pi tools, including tools from connected MCP servers. It has its own variables and Code Mode store. Pass any values it needs in the source text.

For example, this program checks a Slack thread once a minute for up to an hour. It remembers the initial message IDs and returns only new replies. This server returns the whole thread as JSON in its first text block. Adapt the tool name, arguments, pagination and response format to your server.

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

`tools.sleep` is available only in JavaScript jobs. It accepts a positive number of seconds, including fractions, up to 2,147,483.647. Cancelling the job interrupts the wait.

Checking the thread takes no model requests. An exit notification can start a billable turn. Programs can also incur charges by calling `models` explicitly or delegating to an agent.

If `job_run` accepts only `command`, check that Code Mode is active. Pi can activate it when an MCP server connects.

### Access and trust

A JavaScript job runs in a temporary Pi session. It starts with the caller’s tool selection. Pi can resolve tools from MCP servers that are still connecting at launch. The session loads its own extensions and can open separate MCP connections. Pi checks the arguments and runs the tool hooks in that session. Calls that need fresh interactive approval fail instead of opening a dialog.

A tool or permission check installed only in the parent session may be missing in the job. The same applies to SDK filters for tools still connecting and later changes to the parent’s tool selection. For untrusted work, run Pi in a restricted container or VM and limit access at each connected service.

## Inspecting jobs

Open `/jobs` and press Enter on a job to see its output. Use ↑ and ↓ to scroll, ← and → to pan, and Esc to go back.

| Key | Action |
| --- | --- |
| `f` | Follow new output or pause scrolling. |
| `i` | Show details, including the path to the log. |
| `w` | Turn the exit notification on or off. |
| `x` | Stop the job and its descendants after confirmation. |

A countdown shows the time left before the deadline. Outside the terminal UI, `/jobs` prints an activity summary.

### Reading output by ID

`job_read({ id })` returns the status and the end of the output. To read more as it arrives, pass the previous byte `cursor` with the next read. Each reader has its own position. Use `view: "status"` instead of a cursor when you only need the status.

Bash writes stdout and stderr to the log as the command runs. JavaScript writes Code Mode’s formatted output when the program finishes, including `text()` calls and the return value. A successful script reports `reason: "completed"`. For `script_error`, check `error` and the log. JavaScript has no OS exit code or signal. Timeouts, cancellations and incomplete cleanup have their own reasons.

`truncated` means the read omitted some captured output. `outputFile` points to the log when available. `outputIncomplete` means the log itself may be incomplete. Code Mode can also return temporary file paths for images or large results.

### Finding jobs

To search across jobs, call `job_list({})`. It returns `{ path, count }` for a read-only file with one JSON object per line, oldest job first. Each row gives the ID, state, timing, notification status and any exit details. `outputFile` points to the log when available, so you can select the jobs you want before reading their output.

The main agent sees every active job on this branch, jobs with pending notifications and up to 128 other finished jobs. Subagents and JavaScript programs see only their own descendants. Each listing creates a separate file that expires when the caller’s run ends. [Job logs](#ownership-and-cancellation) can last longer.

For example, this Code Mode script uses `jq` to find jobs that timed out:

```js
const { path } = await tools.job_list({})
const filter = 'select(.reason == "timeout")'
return (await tools.bash({ command: `jq -c '${filter}' ${JSON.stringify(path)}` })).output
```

## What happens when a job finishes?

Request one notification with `wakeOnExit: true` at launch or `job_watch({ id, enabled: true })` later, even after the job finishes. Set `enabled: false` to withdraw a pending request without stopping the job. Reading the output doesn’t cancel a notification, and a sent notification can’t be repeated.

If Pi is busy, the notification arrives after the current tools finish and before the next model request. If Pi is idle, the notification can start another turn. A draft in the editor or an open dialog can delay delivery. Aborting pauses automatic delivery; use `/jobs retry` to retry pending notifications.

A notification includes the status and the end of the output in one JSON line of up to 4 KiB per job. Pi batches up to 128 jobs or 50 KiB for the same recipient, whichever comes first.

## Ownership and cancellation

Jobs belong to the current branch of the main conversation. A job can keep running after the subagent or program that started it finishes. Its notification goes to the nearest agent still running in that chain, or to the main conversation if none are left.

With [Agents](agents.md#tools-and-delegation) enabled, a program inherits its creator’s right to delegate. It can wait for a foreground agent or collect background answers with `agent_result`. When the program ends, its queued and running agents stop. Any jobs those agents started can keep running.

Calling `job_cancel({ id })` on a running job stops the whole chain of work below it, including Bash process groups, and cancels unsent notifications. Explicitly stopping a running agent works the same way. Cancelling a job that has already finished affects only its own pending notification. Stopping work can’t undo external effects.

Changing branches, reloading Pi or closing the session clears jobs and their temporary logs. Ordinary compaction leaves jobs running. Jobs don’t keep a headless session open. A forced exit can leave processes or files behind.

## Code Mode workers

Each Code Mode script occupies one worker, even while sleeping or waiting for a tool. To leave room for the main agent and its subagents, Bitter Pi allows one worker for the main agent, one per configured agent slot and one per running JavaScript job. With the default ten slots and three JavaScript jobs, up to 14 scripts can run at once.

Agents and Jobs both use the [maxConcurrent setting](agents.md#settings-and-integrations), even when only one extension is installed. Sessions in the same process share the highest active setting and count jobs across all sessions. The limit doesn’t reserve memory or agent slots. More concurrent jobs can mean more memory and MCP connections.

An explicit `PI_CODEMODE_MAX_WORKERS` takes precedence. If all workers are busy, Pi queues scripts for up to 60 seconds or until an earlier deadline. A script waiting for another script in a full pool can time out. See the [design](javascript-jobs.md) and [measurements](../benchmarks/README.md#javascript-jobs).

## Integrations

To check for active jobs from another extension, emit `bitter-pi:jobs:status` with `{ sessionId, respond }`. The callback receives `{ sessionId, busy, visibleCount }` synchronously. The count is zero when the panel already displays the jobs. Only an explicit `busy: false` confirms that Jobs is idle. Listen to `bitter-pi:jobs:changed` for updates.
