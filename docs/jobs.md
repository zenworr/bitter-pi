# Jobs

Run tests, watch a build or wait for a reply while you keep working in Pi. Each job has an ID, a log and a result. For example:

> Run `npm test` in the background. Tell me when it finishes and show me the first failing test, if any.

## Usage

Open [`/jobs`](../README.md#screenshots) in the terminal and press Enter on a job to see recent output. Press `i` for the log path if you need earlier lines.

**Keep the main session open.** Quitting, reloading or [branching back before launch](#sessions-and-branches) stops a job and removes its log. Print and JSON sessions don’t wait for jobs before exiting.

| Key | Action |
| --- | --- |
| ↑ / ↓ | Scroll vertically. This pauses automatic scrolling, not the job. |
| ← / → | Pan horizontally. |
| `f` | Pause or resume following new output. |
| `i` | Check the job label, who started it, the log path and why it stopped. |
| `x` | Confirm with `y` to stop the Bash process group or the JavaScript job and its descendants. Press `n` to keep it running. |
| Esc | Go back from details to output, or from output to the job list. |

Outside the terminal UI, `/jobs` sends the summary and cleanup warnings to RPC notifications or to stderr in print and JSON modes.

## Tool reference

### `job_run`

Pi can call `job_run` directly or from [Code Mode](setup.md#enabling-code-mode). It returns `{ id }` immediately. This script starts a test run in the caller’s working directory and waits up to five seconds:

```js
const job = await tools.job_run({ command: "npm test", notify: true })
const { event, results } = await tools.wait({ completionOf: job.id, timeout_ms: 5000 })
return { event, result: results[0] }
```

If the tests take longer, `event` is `"timeout"` and the result shows the current state. **The tests keep running.** Pi gets a notice when they finish unless it collects the result first. To limit the job itself, set `timeoutSeconds` at launch or call `stop({ id })` while it runs.

Supply exactly one of `command` and `code`:

- **`command`** runs a nonblank Bash command without a terminal on Unix-like systems, including Linux, macOS and WSL. Standard output and errors stream to one log. [Embedded applications](sdk.md#jobs-alone-and-local-bash) must explicitly grant `localBash`, independently of Pi’s `bash` tool.
- **`code`** takes the body of an async JavaScript function. It runs in a temporary Pi session and requires Code Mode. The program can call Pi tools and connected Model Context Protocol (MCP) servers without a model request for each step. Output appears at completion, not as the program runs.

| Optional parameter | Description |
| --- | --- |
| `label` | Plain-text label visible in the terminal and to peers on this branch. |
| `notify` | Send a completion notice with a short output preview. Default: `false`. |
| `timeoutSeconds` | Positive integer. Stop the job after this many seconds, including startup. No deadline by default. |
| `stdin` | Bash only. Open an input pipe for `send` (default: `false`). |

### Output and exit status

Use `wait({ completionOf: id })` and read `results[0]`. Add `timeout_ms: 0` to check now. **`state: "finished"` means the job ended, not that it succeeded.** This applies to notices too.

- For Bash, look for `exitCode: 0`. `reason: "exit"` also covers nonzero exits.
- For JavaScript, `reason: "completed"` means the script completed. Check the returned output for what the script found. If stopped early, the log includes any output Code Mode returned before cancellation.
- For either kind, `truncated: true` means there’s more than the preview shows. Read `outputFile` if available. `outputIncomplete: true` means the log itself may be missing data.

Stopping a job in `/jobs` still sends its [requested notice](coordination.md#completion-notices). The `stop` tool suppresses it.

| Result field | Description |
| --- | --- |
| `output` | End of the combined Bash output and error streams, or the formatted JavaScript output and return value. |
| `outputFile` | Path to the captured log, if available. Code Mode may shorten large values before logging. |
| `exitCode`, `signal` | Bash exit status or termination signal. If a stop or timeout occurs while Pi is collecting the last output, `exitCode` is `null` even if Bash exited successfully. Both are `null` for JavaScript. |
| `reason` | Bash: `exit` or `signal`. JavaScript: `completed` or `script_error` (including extension hooks that fail after dispatch). Either: `start_error`, `timeout`, `cancelled` or `cleanup_error`. |
| `stopReason` | `"user"` if you stopped this job in `/jobs`. Check `reason` for the outcome, including any `cleanup_error`. |
| `error` | Failure details. A usage recording error can accompany a completed job without changing its execution result. |
| `outputFileError` | Error accessing the log file. |

### Finding jobs

Call [`processes()`](coordination.md#processes) for a file listing active jobs and retained results on this branch. For example, to find the logs of jobs that timed out, set `path` to the returned file path and run:

```sh
jq -c 'select(.reason == "timeout") | {id, name, outputFile}' "$path"
```

The listing uses `name` for the launch `label`. For jobs you control, it includes the working directory, timing, log path, byte count, notice status and exit details.

The listing expires at the end of the caller’s run. Job logs stay in `$XDG_CACHE_HOME/bitter-pi` or `~/.cache/bitter-pi` for the [lifetime of the job record](#sessions-and-branches). Finishing more jobs doesn’t evict earlier logs. A path alone doesn’t grant [file access](sdk.md#give-the-model-access-to-result-files).

## Bash input

Set `stdin: true` to let **any peer that can see the job on this branch** write to it. `send` writes UTF-8 text without adding a newline. Send `null` to close the pipe after pending writes finish. An empty string leaves it open.

This example asks Git which paths it would ignore. Closing the pipe tells Git there are no more paths to check.

```js
const job = await tools.job_run({ command: "git check-ignore --stdin", stdin: true })
await tools.send({ to: job.id, input: ".env\n.env.local\n" })
await tools.send({ to: job.id, input: null })
return (await tools.wait({ completionOf: job.id })).results[0]
```

Pi queues accepted writes in order. If the pipe is full, Pi rejects new writes without sending any of their input. Interrupting a pending send stops waiting for it, but the input may still arrive. If the pipe breaks during a write, the job may already have processed part of the input.

### Which Bash runs

Jobs run `bash` from `PATH`, ignoring Pi’s `shellPath` and `shellCommandPrefix`. In terminal Pi, jobs inherit Pi’s environment except for the [calculated worker limit](#code-mode-workers). As with Pi’s Bash tool, `PATH` includes Pi’s `bin` directory. `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL` describe the caller’s session. Unavailable values are unset.

In an [embedded application](sdk.md#jobs-alone-and-local-bash), Bash starts with `--noprofile --norc` and the environment the host supplied in `localBash`, not the host process’s full environment.

### What happens when Bash stops

Each job runs in its own process group. Stopping a Bash job or reaching its timeout kills that group immediately. Shell traps don’t run. A background command normally stays in the group. Processes that change groups (for example, GNU `timeout` or Bash with job control enabled) or start new sessions can survive. A cancellation result doesn’t confirm that those processes exited.

After a normal Bash exit, Pi lets the group finish writing until the output pipes close, 100 ms pass without output or 500 ms pass in total. Pi then kills the remaining group members. If the pipes are still open at either cutoff, the result reports `outputIncomplete: true`.

## JavaScript and MCP

Give the job a self-contained program. It has its own Code Mode store and transcript, not the caller’s conversation or local variables. To receive a message the program must call [`tools.wait()`](coordination.md#wait). To read the program’s formatted return value, the caller collects `results[0].output` with `wait`.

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

`tools.sleep({ seconds })` pauses the program without losing its local state. It accepts positive whole or fractional seconds up to 2,147,483.647. Stopping the job interrupts sleep.

### Tool access

Pi starts the job with the caller’s callable tools and project trust settings at launch. Later changes to the caller’s tool selection may not apply. Pi runs the script as a Code Mode call, validates its arguments and runs hooks installed **in the job session**. It doesn’t ask a model to generate the call. Hooks installed only in the parent don’t run there.

The job loads extensions and can open separate MCP connections. A call can wait for its server to connect. If it needs fresh approval, it fails rather than prompting in the main conversation. In an embedded app, the root’s tool list alone may not restrict [servers still connecting](sdk.md#mcp-servers-that-are-still-connecting).

### Delegation

If the job can call [`agent_run`](agents.md#tools-and-delegation), it inherits its creator’s delegation permissions and depth without taking an agent slot. Profiles with `prompt_mode: append` inherit the creator’s instructions as of launch.

**Collect any answers the program needs before returning.** When it ends, Pi stops its running and queued subagents, including the workers of a [failed lead](agents.md#when-an-agent-fails). Unread agent mail expires with the program. Other jobs the program launched can keep running.

## Sessions and branches

A job can outlive its creator. Its [completion notice](coordination.md#completion-notices) can still reach the main conversation.

| What changes | What happens to the job |
| --- | --- |
| The agent that started it resumes | The agent can list, collect and stop jobs from earlier runs. Stopping the new run leaves those earlier jobs alone. |
| You [stop](coordination.md#stop) a running task or a failed agent with work left | Pi cancels the jobs under that task too. |
| Pi compacts the conversation | Jobs keep running. |
| You move with `/tree` | Pi keeps a job and its log only if the launch remains on the branch. Moving before the launch of an agent or program also removes its jobs and logs. Going back won’t restart them. |
| You reload, replace the session or close Pi | Pi stops live jobs and clears temporary logs. |

A forced exit can leave processes or files behind. If cancellation interrupts [extension startup](sdk.md#interruption-and-shutdown), cleanup can finish after the job reports its result. `cleanup_error` means Pi couldn’t confirm cleanup of a Bash process group or shut down a JavaScript session cleanly.

## Code Mode workers

Each Code Mode script needs one worker, even while sleeping or waiting. A direct `wait` call doesn’t need one. For example, two scripts waiting for two child scripts need four workers for all four to run at once.

Agents and Jobs share a limit within a Node process. By default it starts at 11 (10 agent slots plus the main agent), even with Jobs alone:

```text
worker limit = maxConcurrent + 1 + running JavaScript jobs
```

Pi uses the highest active [`maxConcurrent`](agents.md#settings) setting in the process and counts each running JavaScript job once. This doesn’t reserve memory or cap the number of jobs.

If scripts waiting for other scripts occupy all workers, especially across simultaneous SDK sessions, Pi queues new scripts for up to 60 seconds or until an earlier deadline.

To set a fixed limit, set `PI_CODEMODE_MAX_WORKERS` **before starting sessions**. Count all simultaneous scripts, including waiting parents and JavaScript jobs. Jobs don’t add capacity to a fixed limit. Terminal Bash jobs inherit an explicit limit but not the calculated one.

## Integration

When embedding Pi, bind `commandContextActions.waitForIdle` to `() => session.waitForIdle()` as Pi’s CLI does. If another extension cancels a tree move, Pi doesn’t emit `session_tree`. Without the idle callback, messages received during the move may wait for another turn.

JavaScript jobs honor the same [root-only extension exclusions](agents.md#root-only-extensions) as subagents.

Other extensions can follow jobs and check whether work is pending. See [Extension events](events.md#jobs).
