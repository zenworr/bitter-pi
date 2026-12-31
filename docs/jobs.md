# Jobs

Jobs lets the agent run something in the background and get on with other work. That can be a Bash command, such as a test suite or a dev server, or a JavaScript program that calls tools and launches subagents. For example:

> Run `npm test` in the background. Tell me when it finishes and show me the first failing test, if any.

Each job has an ID, a log and a result. The agent can ask for a notice when it finishes, which can wake an idle conversation.

**Jobs last as long as the session.** Quitting Pi, reloading or [going back to before the launch](#sessions-and-branches) stops them and removes their logs. Print and JSON modes don’t wait for jobs before exiting.

## Usage

Open `/jobs` and press Enter on a job to see its recent output. Press `i` for the path to the full log.

| Key | Action |
| --- | --- |
| ↑ / ↓ | Scroll. The view stops following new output; the job keeps running. |
| ← / → | Pan horizontally. |
| `f` | Pause or resume following new output. |
| `i` | Show the label, who started the job, the log path and why it stopped. |
| `x` | Stop the job. Confirm with `y`, or press `n` to keep it running. For Bash, this stops the process group. For JavaScript, it also stops the job’s descendants. |
| Esc | Go back. |

![The log of a running browser test suite with keyboard controls](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/job-output.png)

Outside the terminal interface, `/jobs` sends its summary and any cleanup warnings to RPC notifications, or to stderr in print and JSON modes.

## Tool reference

### `job_run`

Starts a job and returns `{ id }` immediately. The agent can call it directly or from [Code Mode](setup.md#enabling-code-mode). This script starts a test run and waits up to five seconds for it:

```js
const job = await tools.job_run({ command: "npm test", notify: true })
const { event, results } = await tools.wait({ completionOf: job.id, timeout_ms: 5000 })
return { event, result: results[0] }
```

If the tests take longer, `event` is `"timeout"` and the result shows the current state. **The tests keep running**, and Pi gets a notice when they finish. To limit the job itself, set `timeoutSeconds` or call `stop({ id })`.

Supply either `command` or `code`:

- **`command`** runs in Bash without a terminal, in the caller’s working directory, on Linux, macOS, WSL and other Unix-like systems. Standard output and errors go to one log as they arrive. [Pi SDK applications](sdk.md#jobs-alone-and-local-bash) have to grant `localBash` explicitly, whether or not they provide Pi’s `bash` tool.
- **`code`** is the body of an async JavaScript function. It needs Code Mode. The program can call Pi tools and connected Model Context Protocol (MCP) servers without going back to the model at each step. Its output appears when it finishes.

| Optional parameter | Description |
| --- | --- |
| `label` | Plain-text label visible in the Pi CLI and to peers on this branch. |
| `notify` | Send a completion notice with a short output preview. Default: `false`. |
| `timeoutSeconds` | Positive integer. Stop the job after this many seconds, including startup. No deadline by default. |
| `stdin` | Bash only. Open an input pipe for `send`. Default: `false`. |

### Output and exit status

Collect the result with `wait({ completionOf: id })` and read `results[0]`. Add `timeout_ms: 0` to check without waiting.

**`state: "finished"` means the job ended, not that it succeeded.** The same goes for notices.

- **For Bash**, look for `exitCode: 0`. `reason: "exit"` also covers nonzero exits.
- **For JavaScript**, `reason: "completed"` means the script ran to the end. Read its output to see what it found. If the job was stopped early, the log includes any output Code Mode returned before then.

| Result field | Description |
| --- | --- |
| `output` | End of the combined Bash output and error streams, or the formatted JavaScript output and return value. |
| `truncated` | `true` if there’s more than `output` shows. Read `outputFile` if it’s available. |
| `outputFile` | Path to the captured log, if available. Code Mode may shorten large values before logging. |
| `outputIncomplete` | `true` if the log itself may be missing data. |
| `exitCode`, `signal` | Bash exit status or termination signal. If a stop or timeout occurs while Pi is collecting the last output, `exitCode` is `null` even if Bash exited successfully. Both are `null` for JavaScript. |
| `reason` | Bash: `exit` or `signal`. JavaScript: `completed` or `script_error` (including extension hooks that fail after dispatch). Either: `start_error`, `timeout`, `cancelled` or `cleanup_error`. |
| `stopReason` | `"user"` if you stopped this job in `/jobs`. Check `reason` for the outcome, including any `cleanup_error`. |
| `error` | Failure details. A usage recording error can accompany a completed job without changing its execution result. |
| `outputFileError` | Error accessing the log file. |

If you stop a job in `/jobs`, Pi still sends any [notice](coordination.md#completion-notices) the agent asked for. If the agent stops it with `stop`, there’s no notice.

### Finding jobs

[`processes()`](coordination.md#processes) returns a file listing active jobs and retained results on this branch. For example, to find the logs of jobs that timed out, set `path` to that file and run:

```sh
jq -c 'select(.reason == "timeout") | {id, name, outputFile}' "$path"
```

`name` is the job’s `label`. For jobs the caller controls, each row also has the working directory, timing, log path, byte count, notice status and exit details.

The listing expires at the end of the caller’s run. Job logs last [as long as the job’s record](#sessions-and-branches), in `$XDG_CACHE_HOME/bitter-pi` or `~/.cache/bitter-pi`, however many other jobs finish. In a Pi SDK application, the model also needs [a tool that can read them](sdk.md#give-the-model-access-to-result-files).

## Bash input

With `stdin: true`, a job can receive input through `send`. This example asks Git which paths it would ignore, then closes the pipe to say there are no more:

```js
const job = await tools.job_run({ command: "git check-ignore --stdin", stdin: true })
await tools.send({ to: job.id, input: ".env\n.env.local\n" })
await tools.send({ to: job.id, input: null })
return (await tools.wait({ completionOf: job.id })).results[0]
```

`send` writes UTF-8 text exactly as given, so add your own newlines. `null` closes the pipe after pending writes finish. An empty string leaves it open.

**Any peer that can see the job on this branch can write to it.** Accepted writes arrive in order. If the pipe is full, Pi rejects a new write without sending any of it. If you interrupt a pending `send`, the input may still arrive. If the pipe breaks during a write, the job may already have read part of it.

### Which Bash runs

Jobs run `bash` from `PATH` and ignore Pi’s `shellPath` and `shellCommandPrefix` settings.

**In the Pi CLI**, jobs inherit Pi’s environment, except for the [calculated worker limit](#code-mode-workers). `PATH` includes Pi’s `bin` directory, as it does for Pi’s own Bash tool. `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL` describe the caller’s session and are unset if unavailable.

**In a [Pi SDK application](sdk.md#jobs-alone-and-local-bash)**, Bash starts with `--noprofile --norc` and only the environment supplied in `localBash`.

### What happens when Bash stops

**When you stop a job or it times out**, Pi kills its process group immediately. Shell traps don’t run. A background command normally belongs to the group, but a process that changes groups or starts a new session can survive. GNU `timeout` and Bash with job control enabled both do this. A cancellation result doesn’t confirm that such processes exited.

**When Bash exits normally**, Pi lets the rest of the group finish writing until the output pipes close, 100 ms pass without output or 500 ms pass in total. Then it kills whatever is left. If the pipes are still open at that point, the result has `outputIncomplete: true`.

**To keep a dev server running**, run it as the job’s main command rather than putting it in the background with `&`. Otherwise it ends shortly after Bash exits.

## JavaScript and MCP

A JavaScript job runs in its own temporary Pi session. It has its own Code Mode store and transcript, and it can’t see the caller’s conversation or variables, so give it everything it needs. It receives messages only when it calls [`tools.wait()`](coordination.md#wait). The caller reads the program’s formatted return value from `results[0].output`.

`tools.sleep({ seconds })` pauses the program without losing its state. It takes any positive number up to 2,147,483.647, including fractions. Stopping the job interrupts it.

### Polling a tool

This job checks a Slack thread once a minute and returns the first batch of new replies. If there are none within an hour, it ends with `reason: "timeout"`.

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

Replace `C123` and `123.456` with your channel ID and thread timestamp, and adapt `readThread` to your MCP server. This one expects the whole thread as JSON (`{"messages":[{"ts":"…"}]}`) in the first text block.

### Tool access

The job gets the tools its caller could use at launch, along with the project’s trust setting. Later changes to the caller’s selection may not apply.

Pi runs the script as a Code Mode call: it validates arguments and runs hooks installed **in the job’s session**. Hooks installed only in the parent don’t run there.

In the Pi CLI, JavaScript jobs and subagents apply the extension flags you passed at startup, but only for flags their own extensions register. They don’t copy the parent’s live extension state.

The job can open its own MCP connections. A call can wait for its server to connect. If a server needs fresh approval, the call fails rather than prompting in the main conversation. In a Pi SDK application, the main session’s tool list alone may not restrict [servers that are still connecting](sdk.md#mcp-servers-that-are-still-connecting).

### Delegation

A job that can call [`agent_run`](agents.md#tools-and-delegation) has the same delegation permissions and depth as its creator. The job doesn’t use an agent slot, but its agents do. Profiles with `prompt_mode: append` inherit the instructions the creator had at launch.

**Collect any answers you need before the program returns.** When it ends, Pi stops its running and queued subagents, including the workers of a [failed lead](agents.md#when-an-agent-fails), and unread agent messages expire. Other jobs it launched can keep running.

## Sessions and branches

A job can outlive the agent that started it. Its [notice](coordination.md#completion-notices) can still reach the main conversation.

| What changes | What happens to the job |
| --- | --- |
| Pi compacts the conversation | It keeps running. |
| The agent that started it resumes | The agent can still list, collect and stop jobs from earlier runs. Stopping the new run leaves those jobs alone. |
| You [stop](coordination.md#stop) a running task, or a failed agent with work left | Jobs under that task stop too. |
| You move with `/tree` | Pi keeps the job and its log only if its launch is still on the branch. Moving to before the launch of the agent or program that started it also removes it. Going back doesn’t restart it. |
| You reload, replace the session or close Pi | It stops and its log is removed. |

A forced exit can leave processes or files behind. `cleanup_error` means Pi couldn’t confirm that a Bash process group was gone or a JavaScript session shut down cleanly. If you stop a job during [extension startup](sdk.md#interruption-and-shutdown), cleanup can finish after the job reports its result.

## Code Mode workers

Every running Code Mode script uses one worker, even while it sleeps or waits. Two scripts waiting for two others need four. A direct `wait` call doesn’t use one.

Agents and Jobs share a limit across the Node.js process:

```text
worker limit = maxConcurrent + 1 + running JavaScript jobs
```

That starts at 11 by default (10 agent slots plus the main agent), even with Jobs alone. Pi uses the highest active [`maxConcurrent`](agents.md#settings) in the process. The limit doesn’t reserve memory or cap the number of jobs.

If every worker is taken, which is most likely with several Pi SDK sessions at once, new scripts wait up to 60 seconds or until an earlier deadline.

To set a fixed limit, set `PI_CODEMODE_MAX_WORKERS` **before you start a session**. Count every script that might run at once, including waiting parents and JavaScript jobs, because jobs don’t add to a fixed limit. In the Pi CLI, Bash jobs inherit a limit you set but not the calculated one.

## Integration

In a Pi SDK application, bind `commandContextActions.waitForIdle` to `() => session.waitForIdle()`, as the Pi CLI does. If another extension cancels a tree move, Pi doesn’t emit `session_tree`. Without this callback, messages received during the move may wait for another turn.

JavaScript jobs follow the same [root-only exclusions](agents.md#root-only-extensions) as subagents. Other extensions can follow jobs through [events](events.md#jobs).
