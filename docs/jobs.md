# Jobs

The Jobs extension runs Bash commands and JavaScript programs in the background. Each job has an ID, a log and a result. Pi can continue working while the job runs and receive a notification when it finishes.

- **Bash** requires a Unix-like environment with Bash, including Linux, macOS and WSL. Output streams to the log as the command runs.
- **JavaScript** requires [Code Mode](setup.md#enabling-code-mode). Programs can call Pi tools and connected Model Context Protocol (MCP) servers without a model request for each step. Output is available when the program finishes.

## Usage

Ask Pi to run a command or program in the background and notify you when it finishes. Closing the main Pi session stops all its jobs, even JavaScript programs running in separate temporary sessions.

Open `/jobs` and press Enter on a job to inspect recent output. Outside the terminal UI, the summary and cleanup warnings go to RPC notifications or to stderr in print and JSON modes.

| Key | Action |
| --- | --- |
| ↑ / ↓ | Scroll vertically. This pauses automatic scrolling, not the job. |
| ← / → | Pan horizontally. |
| `f` | Pause or resume following new output. |
| `i` | Check the job label, who started it, the log path and why it stopped. |
| `x` | While viewing output, press `x` and then `y` to stop the Bash process group or the JavaScript job and its descendants. Press `n` to keep it running. |
| Esc | Go back from details to output, or from output to the job list. |

## Tool reference

### `job_run`

Starts a job in the caller’s working directory and returns `{ id }` immediately. Supply exactly one of `command` and `code`.

| Parameter | Description |
| --- | --- |
| `command` | Nonblank Bash command. |
| `code` | Self-contained body of an async JavaScript function. Available when Code Mode is active. |
| `label` | Plain-text label visible in the terminal and to peers on this branch. |
| `notify` | Send a completion notice with a short output preview. Default: `false`. |
| `timeoutSeconds` | Positive integer. Stop the job after this many seconds, including startup. No deadline by default. |
| `stdin` | Bash only. Open an input pipe for `send` (default: `false`). |

Pi can call `job_run` directly or from Code Mode. This script waits up to five seconds for a Bash job:

```js
const job = await tools.job_run({ command: "npm test" })
const { event, results } = await tools.wait({ completionOf: job.id, timeout_ms: 5000 })
return { event, result: results[0] }
```

`timeout_ms` limits the wait, not the job. On timeout, `wait` returns the current state. Only Bash jobs stream output while running. If a JavaScript job stops early, its log includes any output Code Mode returned before cancellation. To stop the job itself, use `timeoutSeconds` at launch or `stop({ id })` while it’s running.

### Output and exit status

`wait({ completionOf: id })` returns the job’s result in `results[0]`. Add `timeout_ms: 0` for an immediate status check. Completion notices and finished results both report `state: "finished"`, even on failure. If you stop the job in `/jobs`, it still sends its [requested notice](coordination.md#completion-notices). The `stop` tool suppresses it. For Bash, check `exitCode: 0` for success. `reason: "exit"` also covers nonzero exits.

| Result field | Description |
| --- | --- |
| `output` | End of the combined Bash output and error streams, or the formatted JavaScript output and return value. |
| `outputFile` | Path to the captured log, if available. Code Mode may shorten large values before logging. |
| `exitCode`, `signal` | Bash exit status or termination signal. If a stop or timeout occurs while Pi is collecting the last output, `exitCode` is `null` even if Bash exited successfully. Both are `null` for JavaScript. |
| `reason` | How the job ended. JavaScript reports `start_error` for setup failures and `script_error` for execution failures, including failed extension hooks after dispatch. |
| `stopReason` | `"user"` if you stopped this job in `/jobs`. Check `reason` for the outcome, including any `cleanup_error`. |
| `error` | Failure details. A usage recording error can accompany a completed job without changing its execution result. |
| `truncated` | The `output` preview omits part of the log. |
| `outputIncomplete` | The log itself may be missing data. |
| `outputFileError` | Error accessing the log file. |

### Finding jobs

[`processes()`](coordination.md#processes) lists active jobs and results retained for this session on the current branch. The listing shows the launch `label` as `name`. For jobs the caller controls, it also includes the working directory, timing, log path, byte count, notice status and exit details.

To list timed-out jobs, set `path` to the returned file path and run:

```sh
jq -c 'select(.reason == "timeout") | {id, name, outputFile}' "$path"
```

The listing expires at the end of the caller’s run. Job logs stay in `$XDG_CACHE_HOME/bitter-pi` or `~/.cache/bitter-pi` for the [lifetime of the job record](#sessions-and-branches). Finishing more jobs doesn’t evict earlier logs.

## Bash input

Each Bash job runs without a terminal in its own process group. Stopping a Bash job or reaching its timeout kills the group immediately. Shell traps don’t run.

A background command normally stays in the group. Processes that change groups (for example, GNU `timeout` or Bash with job control enabled) or start new sessions can survive a stop or timeout. Cancellation reports the job’s status, not that those processes exited.

After Bash exits normally, Pi lets the group finish writing until the output pipes close, 100 ms pass without output or 500 ms pass in total. Pi then kills the remaining group members. If the pipes are still open at either cutoff, the result reports `outputIncomplete: true`.

Bash jobs inherit Pi’s environment except for the [calculated worker limit](#code-mode-workers). As in Pi’s Bash tool, `PATH` includes Pi’s `bin` directory. `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL` describe the caller’s session. Unavailable values are unset. Jobs run `bash` from `PATH`, ignoring Pi’s `shellPath` and `shellCommandPrefix`.

Set `stdin: true` to accept input from any peer that can see the job on the current branch. `send` writes UTF-8 text without adding a newline. Send `null` to close the pipe after pending writes finish. An empty string leaves it open.

```js
const job = await tools.job_run({ command: "git check-ignore --stdin", stdin: true })
await tools.send({ to: job.id, input: ".env\n.env.local\n" })
await tools.send({ to: job.id, input: null })
return (await tools.wait({ completionOf: job.id })).results[0]
```

Accepted writes queue in order. While the pipe is full, Pi rejects new writes without sending any of their input. Interrupting a pending send stops waiting for it, but its input may still arrive. If the pipe breaks during a write, the job may already have processed part of the input.

## JavaScript and MCP

A JavaScript job runs in a temporary Pi session with its own Code Mode store. Its transcript is separate from the caller’s conversation. It can’t read variables from the script that launched it. `job_run` returns `{ id }` immediately. The program’s formatted return value appears in `results[0].output` when you collect it with `wait`.

`tools.sleep({ seconds })` suspends the program without losing its local state. It accepts positive whole or fractional seconds up to 2,147,483.647. Stopping the job interrupts sleep.

### Polling a tool

This job checks a Slack thread once a minute and returns the first batch of new replies. If it finds none within an hour, the job ends with `reason: "timeout"`.

Replace `C123` and `123.456` with the channel ID and thread timestamp. Adapt `readThread` to your MCP server. This example expects the entire thread as JSON (`{"messages":[{"ts":"…"}]}`) in the first text block.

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

### Tool access

The job starts with its caller’s tool selection and project trust settings. Pi loads extensions in the job session and can open separate MCP connections. A tool call can wait for its own server to connect. Calls requiring fresh approval fail instead of prompting in the main conversation.

Pi validates arguments and runs the hooks installed in the job session. Parent-only hooks, some SDK filters for tools still connecting and later changes to the parent’s tool selection may not apply.

### Delegation

With [Agents](agents.md#tools-and-delegation) installed, a program inherits its creator’s delegation permissions and depth. Agents whose profiles use `prompt_mode: append` inherit instructions from the program’s creator at launch, not from a later conversation. The job itself doesn’t consume an agent slot. When the program ends, Pi stops its running and queued subagents, including the workers of a [failed lead](agents.md#when-an-agent-fails). Unread agent mail expires with the program. Jobs it launched separately can keep running.

## Sessions and branches

A job can outlive the agent or program that launched it. Its [completion notice](coordination.md#completion-notices) can still reach the main conversation. Explicitly [stopping](coordination.md#stop) a running task or a failed agent with remaining work cancels its descendants too.

- A resumed agent can list, collect and stop jobs from its earlier runs. Stopping the resumed run leaves those earlier jobs alone.
- Compaction leaves jobs running.
- A `/tree` move keeps a job and its log only if the launch remains on the new branch. Otherwise Pi stops the job and removes the log. Returning to the original branch doesn’t restart the job.
- If you branch from before the launch of a subagent or program, Pi also removes its jobs and their logs.
- Reloading, replacing the session or closing Pi stops live jobs and clears temporary logs. Print and JSON sessions don’t wait for jobs before exiting.

A forced exit can leave processes or files behind. `cleanup_error` means Pi couldn’t confirm cleanup of a Bash process group or shut down a JavaScript session cleanly.

## Code Mode workers

Each Code Mode script occupies one worker, including while sleeping or waiting. A direct `wait` call doesn’t need a worker.

Agents and Jobs share a worker limit. By default, it starts at 11 (10 agent slots plus the main agent), even with Jobs alone. Each running JavaScript job adds one worker.

```text
worker limit = maxConcurrent + 1 + running JavaScript jobs
```

Sessions in one Node process use the highest active [`maxConcurrent`](agents.md#settings) setting and count all running JavaScript jobs once. The limit doesn’t reserve memory.

`PI_CODEMODE_MAX_WORKERS` overrides the calculation. Bash jobs inherit an explicit limit but not the calculated one. Pi queues scripts for up to 60 seconds or until an earlier deadline. With a fixed limit, a parent script can occupy the last worker while waiting for a child script.

## Integration

When embedding Pi, bind `commandContextActions.waitForIdle` to `() => session.waitForIdle()` as Pi’s CLI does. If another extension cancels a tree move, Pi doesn’t emit `session_tree`. Without the idle callback, messages received during the move may wait for another turn.

JavaScript jobs honor the same [root-only extension exclusions](agents.md#root-only-extensions) as subagents.

Other extensions can follow jobs and check whether work is pending. See [Extension events](events.md#jobs).
