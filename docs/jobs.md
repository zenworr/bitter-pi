# Jobs

The Jobs extension runs Bash commands and JavaScript programs in the background. Each job has an ID, a log and a result. Pi can continue working while the job runs and receive a notification when it finishes.

- **Bash** requires a Unix-like environment with Bash, including Linux, macOS and WSL. Output streams to the log as the command runs.
- **JavaScript** requires Pi’s Code Mode. Programs can call Pi tools and connected MCP servers. Output is available when the program finishes.

## Usage

Ask Pi to run a command or program in the background. Request a notification if you want Pi to follow up when it finishes. Jobs run in the current Pi session and stop when it closes.

Open `/jobs` and press Enter on a job to inspect its output. Outside the terminal UI, `/jobs` prints an activity summary.

| Key | Action |
| --- | --- |
| ↑ / ↓ | Scroll vertically. |
| ← / → | Pan horizontally. |
| `f` | Follow new output or pause scrolling. |
| `i` | Show job details and the log path. |
| `x` | Stop the job and its descendants after confirmation. |
| Esc | Return to the job list. |

## Tool reference

### `job_run`

Starts a job in the caller’s working directory and returns `{ id }` immediately. Supply exactly one of `command` and `code`.

| Parameter | Description |
| --- | --- |
| `command` | Nonblank Bash command. |
| `code` | Self-contained JavaScript function body. Available when Code Mode is active. |
| `label` | Plain-text label for the terminal. |
| `notify` | Send a completion notice with a short output preview. Default: `false`. |
| `timeoutSeconds` | Stop the job after this many seconds, including startup. No deadline by default. |
| `stdin` | Open a Bash input pipe for `send`. Default: `false`. |

The model can call `job_run` directly or from JavaScript in Code Mode. This script starts a command and waits up to five seconds for its result:

```js
const job = await tools.job_run({ command: "npm test" })
const { event, results } = await tools.wait({ completionOf: job.id, timeout_ms: 5000 })
return { event, result: results[0] }
```

`timeout_ms` limits the wait, not the job. A timeout returns the current state and the end of the log. To stop the job itself, use `timeoutSeconds` at launch or `stop({ id })` while it’s running.

### Output and exit status

`wait({ completionOf: id })` retrieves the final result. Add `timeout_ms: 0` for an immediate status check. A failed or cancelled job also counts as finished.

| Result field | Description |
| --- | --- |
| `output` | End of the combined Bash output and error streams, or the formatted JavaScript output and return value. |
| `outputFile` | Path to the full log, when available. |
| `exitCode`, `signal` | Bash exit status or termination signal. Both are `null` for JavaScript. |
| `reason` | How the job ended. A JavaScript program normally reports `completed` or `script_error`. |
| `truncated` | The preview omits some captured output. |
| `outputIncomplete` | The log itself may be missing data. |
| `outputFileError` | Error accessing the log file. |

### Finding jobs

[`processes()`](coordination.md#processes) lists active jobs and saved results on the current branch. For jobs the caller controls, it includes the working directory, timing, log path, byte count, notice status and exit details.

To list timed-out jobs, set `path` to the returned file path and run:

```sh
jq -c 'select(.reason == "timeout") | {id, name, outputFile}' "$path"
```

The listing expires at the end of the caller’s run. Job logs stay in `$XDG_CACHE_HOME/bitter-pi` or `~/.cache/bitter-pi` for the [lifetime of the job record](#sessions-and-branches). Finishing more jobs doesn’t evict earlier logs.

## Bash input

Bash jobs run in their own process groups without a terminal. They inherit Pi’s environment except for the [calculated worker limit](#code-mode-workers). Pi’s interactive Bash settings and command prefix don’t apply.

Set `stdin: true` to accept input from other agents and programs. `send` writes UTF-8 text without adding a newline. Send `null` to close the pipe after pending writes finish. An empty string leaves it open.

```js
const job = await tools.job_run({ command: "git check-ignore --stdin", stdin: true })
await tools.send({ to: job.id, input: ".env\n.env.local\n" })
await tools.send({ to: job.id, input: null })
return (await tools.wait({ completionOf: job.id })).results[0]
```

Any peer that knows the job ID can write to an open pipe. Await each write before sending more data to a slow reader.

## JavaScript and MCP

A JavaScript job runs the body of an async function in a temporary Pi session with its own Code Mode store. It has no access to the launching script’s variables. Pass external values as data rather than interpolating them into the code.

`tools.sleep({ seconds })` suspends the program without losing its local state. It accepts positive fractional or whole seconds up to 2,147,483.647. Stopping the job interrupts sleep.

### Polling a tool

This program polls a Slack thread once a minute for up to an hour and returns the first batch of new replies. It assumes a Model Context Protocol (MCP) tool named `mcp__slack__read_thread` that returns the full thread as JSON in its first text block. Tool names, pagination and response formats depend on the server.

```js
return await tools.job_run({
  label: "Wait for a Slack reply",
  timeoutSeconds: 3600,
  notify: true,
  code: `
    async function readThread() {
      const result = await tools.mcp__slack__read_thread({
        channel: "C123", thread_ts: "123.456"
      })
      return JSON.parse(result.content[0].text).messages
    }
    const seen = new Set((await readThread()).map(message => message.ts))
    while (true) {
      await tools.sleep({ seconds: 60 })
      const replies = (await readThread()).filter(message => !seen.has(message.ts))
      if (replies.length) return replies
    }
  `
})
```

Polling doesn’t require a model request per iteration. Explicit model calls, subagents and new turns triggered by notifications can incur [charges](context.md#usage-and-cost).

### Tool access

The job starts with its caller’s tool selection and project trust settings. Pi loads extensions in the job session and can open separate MCP connections. A tool call can wait for its own server to connect. Calls requiring fresh approval fail instead of prompting in the main conversation.

Pi validates arguments and runs the hooks installed in the job session. Parent-only hooks, some SDK filters for tools still connecting and later changes to the parent’s tool selection may not apply. Restrict remote access at the service or MCP server. Run untrusted local work in a container or VM.

### Delegation

With [Agents](agents.md#tools-and-delegation) installed, a program inherits its creator’s delegation permissions and depth. The job itself doesn’t consume an agent slot. Collect subagent results before returning: when the program ends, Pi stops its running and queued subagents. Independent jobs can keep running.

## Sessions and branches

A job can outlive the agent or program that launched it. Its [completion notice](coordination.md#completion-notices) can still reach the main conversation. Explicitly [stopping](coordination.md#stop) a running task cancels its descendants too.

- Compaction leaves jobs running.
- A `/tree` move keeps a job and its log only if the launch remains on the new branch. Otherwise Pi stops the job and removes the log. Returning to the original branch doesn’t restart the job.
- Jobs launched by a subagent or program follow their creator’s position in the main conversation.
- Reloading, replacing the session or closing Pi stops live jobs and clears temporary logs. Print and JSON sessions don’t wait for jobs before exiting.

A forced exit can leave processes or files behind. `cleanup_error` means Pi couldn’t confirm cleanup. Check the host for remaining processes.

## Code Mode workers

Each Code Mode script occupies one worker, including while sleeping or waiting. A direct `wait` call doesn’t need a worker. See [memory use under concurrent waits](../benchmarks/README.md#waiting-directly-or-inside-code-mode).

Agents and Jobs share a worker limit. The calculation also applies when only one extension is installed.

```text
worker limit = maxConcurrent + 1 + running JavaScript jobs
```

The extra worker is for the main agent. Sessions in one Node process use the highest active [`maxConcurrent`](agents.md#settings) setting and count all running JavaScript jobs once. The limit doesn’t reserve memory.

`PI_CODEMODE_MAX_WORKERS` overrides the calculation. Bash jobs inherit an explicit limit but not the calculated one. Pi queues scripts for up to 60 seconds or until an earlier deadline. With a fixed limit, a parent script can occupy the last worker while waiting for a child script. See [worker contention](../benchmarks/README.md#worker-contention).

## Integration

When embedding Pi, bind `commandContextActions.waitForIdle` to `() => session.waitForIdle()` as Pi’s CLI does. If another extension cancels a tree move, Pi doesn’t emit `session_tree`. Without the idle callback, messages received during the move may wait for another turn.

Emit `bitter-pi:jobs:status` with `{ sessionId, respond }` to check job activity. The callback receives `sessionId`, `busy` and `visibleCount`. The count is zero when the panel already displays the jobs. Listen for `bitter-pi:jobs:changed` to refresh the display. Only `busy: false` confirms that Jobs is idle. A finished job’s `cleanup_error` warning alone doesn’t keep the session busy.
