# Background jobs

> Start the full test suite. While it runs, show me what changed in the login form.

A job runs a Bash command or a JavaScript program while you keep working with Pi. Type `/jobs` to follow the output. If you want Pi to pick up the conversation when the tests finish, ask it to let you know.

Keep Pi open. Jobs run in this session and stop when you close it. For work that needs another model to investigate a problem, use a [subagent](agents.md).

## Follow a job in the terminal

Open `/jobs` and press Enter on a job. Use ↑ and ↓ to scroll, ← and → to pan and Esc to go back.

| Key | Action |
| --- | --- |
| `f` | Follow new output or pause scrolling. |
| `i` | Show details, including the path to the log. |
| `x` | Stop the job and its descendants after confirmation. |

A countdown appears if the job has a deadline. Outside the terminal UI, `/jobs` shows an activity summary.

## Starting a job

The model calls `job_run` with either a Bash `command` or a JavaScript `code` string. It gets an `id` immediately and can use it to check the job, wait for a result or stop the work.

For example, the following script uses Pi’s Code Mode to run the project’s tests and check on them after at most five seconds:

```js
const tests = await tools.job_run({ command: "npm test", label: "Test suite" })
const { event, results } = await tools.wait({ completionOf: tests.id, timeout_ms: 5000 })
return { event, test: results[0] }
```

If the tests are still running, `event` is `"timeout"`. The result includes the current status and the end of the output. **The tests keep running.** To limit the test run itself, set `timeoutSeconds` on `job_run`.

| Option | Meaning |
| --- | --- |
| `command` or `code` | Exactly one nonblank command or program. Both start in the caller’s working directory. |
| `label` | Plain text to identify the job in the terminal. |
| `notify` | Send a completion notice. Defaults to false. |
| `timeoutSeconds` | Stop the job after this many seconds, including startup. Omit for no deadline. |
| `stdin` | Set to true to write to a Bash command’s standard input. Defaults to false. |

### Bash input

A Bash job runs in its own process group on a Unix-like system. It has no interactive terminal. It inherits Pi’s environment except for the [calculated worker limit](#code-mode-workers). Pi’s interactive Bash tool settings and command prefix don’t apply.

Some commands need to know when you’ve finished sending data. For example, `git check-ignore --stdin` reads paths until you close its input. In a Git checkout, this script checks whether either of two local files would be ignored:

```js
const check = await tools.job_run({ command: "git check-ignore --stdin", stdin: true })
await tools.send({ to: check.id, input: ".env\n.env.local\n" })
await tools.send({ to: check.id, input: null })
return (await tools.wait({ completionOf: check.id })).results[0]
```

`send` writes the supplied UTF-8 text without adding a newline. An empty string leaves the pipe open. `null` closes it after earlier writes finish. Closing input doesn’t kill the process. Any peer that knows the job’s ID can write to an open pipe. If the reader is slow, wait for the preceding write before retrying.

### JavaScript and MCP

> Watch this Slack thread for an hour. Let me know when someone replies.

If Pi has a tool for reading the thread, a JavaScript job can call it once a minute without a model request for each check. This works with tools supplied by a connected Model Context Protocol (MCP) server.

The example assumes the Slack tool returns the whole thread in its first text block. Use the tool name, arguments, pagination and response format from your server. The first read records the messages already there, so editing an old message won’t count as a reply.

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

`code` is the body of an async JavaScript function. It runs in a temporary Pi session with its own Code Mode store. It can’t see variables from the script that launched it. Pass values as data, especially when they come from other people.

`tools.sleep` is available only inside JavaScript jobs. It accepts a positive number of seconds, including fractions, up to 2,147,483.647. The program keeps its variables and worker while it sleeps. Stopping the job interrupts the wait.

If Pi offers only `command`, check that Code Mode is active. Connecting an MCP server can activate it. The program runs without a model driving the steps. Explicit model calls, subagents and a new turn after a notification can incur [charges](context.md#reading-the-usage-totals).

### Access and approvals

The job starts with its caller’s tool selection and project trust settings. Pi loads extensions in the job session and can open separate MCP connections. A tool call can wait for its own server to connect.

Pi validates arguments and runs the hooks installed in that session. A call that needs fresh approval fails instead of opening a dialog in the main conversation. The script can handle the error.

Restrictions installed only in the parent session may not apply in the job. This includes parent-only hooks, some SDK filters for tools still connecting and later changes to the parent’s tool selection. For example, a filter in the main conversation doesn’t necessarily restrict a separate Slack connection. Limit remote access at the service or MCP server. For untrusted local work, run Pi in a restricted container or VM.

## Reading output by ID

Use `wait({ completionOf: id })` for the final result or add `timeout_ms: 0` for an immediate check. The first row in `results` contains the state, the end of the log in `output` and a path to the full log in `outputFile` when available. Read that file with ordinary file tools for more detail.

- Bash writes standard output and standard error as it runs. Check `exitCode` and `signal` to see how the command ended.
- JavaScript supplies formatted text at completion, including `text()` calls and the return value. A successful script reports `completed`; an uncaught error reports `script_error`. `exitCode` and `signal` are both `null`.

`truncated` means the preview left out some captured text. `outputIncomplete` means the log itself may be missing data. `outputFileError` describes a problem accessing the file. Large tool results and images may refer to other temporary files.

A failed command, script error or cancellation counts as a finished result. Check the outcome even when `wait` returns `event: "ready"`.

## Finding jobs

`processes()` returns the caller’s ID (`self`), a read-only file path and a row count. The file lists live agents and jobs on the branch, one JSON object per line. For jobs you control, it includes the working directory, timing, log path, byte count, notice status and any exit details. [Parent IDs](agents.md#searching-a-batch-of-answers) identify who started each job.

For example, with the returned path in `$path`, this command finds jobs that timed out:

```sh
jq -c 'select(.reason == "timeout") | {id, name, outputFile}' "$path"
```

The listing expires at the end of the caller’s run. Logs stay available for as long as their launch remains on the current branch in this Pi session. Finishing more jobs doesn’t evict earlier logs. Allow space for them under `$XDG_CACHE_HOME/bitter-pi` or `~/.cache/bitter-pi` if `XDG_CACHE_HOME` is unset.

## What happens when a job finishes?

A job finishes quietly unless its caller set `notify: true`. That requests one notice with the job ID, outcome and a short output preview. For a live caller, [waiting for a message](agents.md#messages-and-questions) with `wait()` or `wait({ messageFrom: id })` can receive the notice.

Collecting the finished result suppresses an unclaimed notice for that recipient. Reading the listing has no effect on delivery. Receiving a notice leaves the result available.

An agent gets unclaimed messages together after its current tools finish. A notice can wake an idle main conversation. A draft or open dialog can delay delivery. After Esc, pending messages wait for another turn or fresh mail. A JavaScript job reads its messages explicitly with `wait`.

## Ownership and cancellation

The main agent controls every job on its branch. Subagents and programs control the jobs they start and the jobs below those. `stop({ id })` on active work cancels its descendants too, including queued launches and Bash process groups. Siblings keep running. Stopping a finished job withdraws only its pending notice.

A job can outlive the agent or script that started it. If the original caller finishes first, the completion notice goes to the nearest agent still running in that chain, ultimately the main conversation. A message addressed with `send` goes only to the named recipient. Resuming an agent doesn’t give it messages from its earlier run.

With [Agents](agents.md#tools-and-delegation) installed, a program inherits its creator’s right to delegate. A job doesn’t use an agent slot or increase the delegation depth. Starting a subagent does. A program must collect the answers it needs before it returns. When it ends, its running and queued subagents stop. Independent jobs they started can keep running.

### Changing branches and closing Pi

Suppose you started a build ten messages ago. If you use `/tree` to revise your last two messages, the build keeps running. Go back to before the launch and Pi stops the build and removes its log. Returning later won’t start it again. A job started by a subagent or another program follows its creator’s position in the main conversation.

[Compaction](context.md) leaves jobs running. Reloading, replacing the session or closing Pi stops live work and clears temporary logs. A forced exit can leave processes or files behind. Check `cleanup_error` if Pi couldn’t confirm shutdown. Print and JSON sessions don’t wait for jobs before exiting.

## Code Mode workers

Each Code Mode script uses one worker, even while sleeping or waiting for a tool. Calling `wait` directly doesn’t need a worker. For a large group of agents, the [memory difference](../benchmarks/README.md#waiting-directly-or-inside-code-mode) can be substantial.

Agents and Jobs share a limit even if you install only one of them:

```text
worker limit = maxConcurrent + 1 + running JavaScript jobs
```

With the default ten [agent slots](agents.md#settings-and-integrations), one main agent and three running JavaScript jobs, Pi can run up to 14 scripts at once. The limit doesn’t reserve memory. Each job can open its own MCP connections. Sessions in one Node process share the highest active `maxConcurrent` setting and count all running JavaScript jobs once.

An explicit `PI_CODEMODE_MAX_WORKERS` overrides the calculation. Bash jobs inherit an explicit limit but not the calculated one. Pi queues scripts for up to 60 seconds or until an earlier deadline. A fixed limit can leave a script waiting for a child that can’t get a worker. See the [worker measurements](../benchmarks/README.md#worker-contention).

## Integrations

If you embed Pi, bind `commandContextActions.waitForIdle` to `() => session.waitForIdle()` as Pi’s CLI does. When another extension cancels a tree move, Pi doesn’t emit `session_tree`. Without the idle callback, a message that arrived during that decision may wait for another turn.

To check for active jobs from another extension, emit `bitter-pi:jobs:status` with `{ sessionId, respond }`. The callback receives `sessionId`, `busy` and `visibleCount`. The count is zero when the panel already displays the jobs. Listen for `bitter-pi:jobs:changed` to refresh the display. Only an explicit `busy: false` confirms that Jobs is idle. A finished job with `cleanup_error` still shows a warning in `/jobs`, but the error alone doesn’t keep the session busy. Check for leftover processes on the host.
