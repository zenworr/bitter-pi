# How JavaScript jobs run in Pi

A Bash job can wait for a command to finish, but it can’t call the tools Pi has connected to an MCP server. A JavaScript job can. That lets Pi follow a Slack thread, for example, using the same service it already uses to read messages. The program can wait, check again and return the next reply without asking a model to interpret each response.

The distinction between [Jobs](jobs.md) and [Agents](agents.md) is who decides what to do next. A job follows a procedure supplied by its caller. A subagent gets a task and uses a model to decide how to carry it out. A program can delegate part of its work to a subagent when it needs that judgment.

## Public interface

| Call | What runs | Where to follow it |
| --- | --- | --- |
| `job_run({ command })` | A Bash process | `/jobs` and `job_read` |
| `job_run({ code })` | A Code Mode program | `/jobs` and `job_read` |
| `agent({ prompt, description, subagent_type })` | A model-driven subagent | `/agents` and `agent_result` |

`job_run` accepts exactly one nonblank command or program. It returns `{ id }` without waiting for completion. Both kinds of job support `label`, `timeoutSeconds` and `wakeOnExit`. The caller can [find jobs](jobs.md#finding-jobs), read output, request one exit notification or cancel work using the same ID.

Pi only offers `code` when Code Mode is active. Jobs checks availability again at launch because a caller may still have an earlier tool definition. With Code Mode off, Bash jobs remain available.

### Example: wait for a reply

The [Slack example](jobs.md#javascript-and-mcp) records the message IDs on its first read. Each time it wakes up, it compares the thread with that list. A change to unrelated metadata doesn’t count as a reply. To include messages since an earlier visit, the caller can supply the IDs from that visit instead.

The job receives JavaScript source, so variables from the calling script aren’t in scope. Encode any values passed into the source as data. Treat text from other users as data too. The program decides how to handle pagination, rate limits and errors, and whether to collect one reply or several before returning.

A loop can keep its local variables across calls to `tools.sleep({ seconds })`. This job-only tool waits on a cancellable timer. The program resumes at the next statement in the same worker. Restarting it on a schedule would require saving and reconstructing its state between checks.

## Extension boundaries

The [Jobs controller](../src/jobs/controller.cjs) keeps the job records for the current branch and manages logs, cancellation and notifications. It starts one of two runners:

- The [Bash runner](../src/jobs/run.cjs) starts a POSIX process group and handles process signals. Starting a Bash job doesn’t load the JavaScript runner or connect to MCP servers.
- The [JavaScript runner](../src/jobs/javascript.cjs) starts a temporary Pi session. It uses Pi’s Code Mode sandbox, workers, tool validation and MCP support.

Jobs and Agents can be installed independently. They [share the worker limit](#code-mode-concurrency). When both are active, a program can use the main session’s Agents instance to delegate. Agents manages profiles, model selection, conversation history, concurrency and usage for those runs. A JavaScript job itself takes no agent slot and has no profile or conversation to resume.

## Running JavaScript on stock Pi

### Why a child session?

`job_run` finishes as soon as it returns an ID. The program may still be making tool calls many turns later. Pi collects the record of nested calls when the enclosing tool returns, then clears any remaining records at the end of the run. Keeping the original tool context alive would leave later calls out of that record. In a test, they even reused IDs across turns.

Pi 1.10.0 also reserves `codemode` for calls from the model. An extension can’t invoke it through `ctx.executeTool("codemode", ...)`. The [job session](../src/jobs/program.ts) solves both problems. The program runs as one ordinary foreground Code Mode call in that session. The call stays open for the life of the program while the main conversation continues independently.

### Execution sequence

1. Jobs checks the request, records who launched it and captures the working directory, tool selection and project trust settings. The deadline includes startup and time spent waiting for a worker.
2. The runner creates an in-memory Pi session with its own Code Mode store. It connects the session to the branch’s existing job records and, when permitted, the creator’s delegation controls.
3. The SDK normally asks a model for the next action. Here `session.agent.streamFunction` supplies the exact Code Mode call locally. Pi runs the tool, and `finishTurn` ends the run when the result arrives. An extra step, a mismatched call or a missing result fails the job. The runner never retries the program or falls back to asking a provider what to do.
4. The runner saves Code Mode’s output, accounts for reported usage, closes the temporary session and releases the worker allowance. The controller makes the final status available to readers and handles any requested notification.

The local call needs no provider credentials. A program can still incur charges by explicitly using model capabilities such as classification or image generation, or by delegating to an agent. An exit notification can also start a billable turn. See [how Pi counts usage](session-plan.md#javascript-jobs).

## Trust and approvals

The job starts with the tools its creator could call, including tools available only through Code Mode. Pi applies project trust, command-line exclusions and agent profile restrictions. The job session loads its own extensions and can open its own MCP connections. Pi can resolve tools from a connecting server when the script requests them.

Pi validates arguments and runs the hooks installed in the job session. A hook can deny a call. A call that needs a fresh interactive approval fails instead of opening a dialog in the main session. The script can handle that error just like any other failed tool call.

A hook or dynamic tool installed only in the parent session may be missing in the child. SDK filters for tools still connecting and later changes in the parent’s tool selection may not carry over either. For example, a channel filter installed only in the parent doesn’t restrict what a separate Slack connection can read.

For filesystem or process isolation, run Pi in a restricted VM or container. Limit remote access at the service or MCP server. A container won’t narrow the Slack permissions of the account connected inside it.

## Ownership, nesting and lifetime

The main session owns every job on its current branch. Its `/jobs` menu includes jobs started by subagents and other programs. A subagent or program can inspect and control only the jobs below it in the chain of callers.

The controller tracks which run started the work. If an agent starts a job, finishes and later resumes under the same ID, the resumed run doesn’t inherit the earlier run’s pending notifications. The controller keeps enough of the chain to route notices and cancellations after a creator finishes, without keeping the finished Pi session alive.

### Delegation and recursion

A job inherits the creator’s delegation rights and depth, even after the creator exits. Starting another job doesn’t increase depth. Starting a subagent does:

```text
Main agent                         depth 0
└── JavaScript job                 depth 0
    └── Subagent                   depth 1
        └── JavaScript job         depth 1
            ├── Bash job           depth 1
            └── Subagent           depth 2
                └── JavaScript job depth 2
```

With `maxSubagentDepth: 2`, the last job can launch more jobs but can’t delegate further. Jobs have no separate nesting limit. All agents share the [configured agent slots](agents.md#settings-and-integrations). Nested delegation fails when those slots are full.

A program can wait for a foreground result or start several background agents and collect their answers with `agent_result({ agent_id })`. To search all its delegates’ answers, it can use the temporary file from `agent_result({})`. An agent’s completion doesn’t interrupt or restart the script. The program must collect any answers it needs before it returns.

### Completion and cancellation

| Event | Effect |
| --- | --- |
| A job or agent finishes normally | Jobs it launched keep running. Its outstanding subagents stop. |
| A program fails | Its running and queued agents stop. Jobs they started can keep running. |
| Someone explicitly stops an active job or agent | That run can’t start more work. Cancellation reaches every job and agent below it, including queued work and unsent notifications. Siblings keep running. |
| A job reaches `timeoutSeconds` | The deadline interrupts startup, worker waits, sleep and in-flight calls. The job can still send its requested exit notice. |
| Someone cancels a finished job | Only that job’s pending notification is affected. Its running descendants can be stopped individually. |
| The main session changes branches, reloads or closes | The controller stops work on the old branch, discards pending notices and removes temporary logs. Late callbacks can’t write to the new branch. Ordinary compaction leaves jobs running. |

A stop request can’t undo external effects. The runner limits how long it waits for cleanup and reports `cleanup_error` if it can’t confirm shutdown. A headless session doesn’t wait for jobs before exiting.

### Notification routing

`wakeOnExit: true` or `job_watch({ id, enabled: true })` requests one notification when a job finishes. Printing a line doesn’t wake a model. Reading job output leaves the notification pending, whereas reading a finished agent’s answer by ID can suppress its pending notification.

The controller follows the chain of callers to the nearest running agent, falling back to the main conversation. If the recipient finishes before accepting the message, the controller tries the next surviving agent. Once accepted, the message won’t be delivered again.

A notification contains the status and the end of the output, up to 4 KiB per job. The controller groups notices for the same recipient, up to 128 jobs or 50 KiB per batch. See [when notifications arrive](jobs.md#what-happens-when-a-job-finishes) for how active turns, drafts, dialogs and aborts affect delivery.

## Output and result delivery

A Bash log grows while the command runs. Code Mode supplies the formatted JavaScript output at completion, including `text()` calls and the return value. `job_read` reads that log using byte cursors. The result is formatted text, even when the program returns an object.

`truncated` describes a read that omitted some captured output. `outputIncomplete` means the log itself may be incomplete. For large results and images, the output may refer to other temporary files. See [reading output by ID](jobs.md#reading-output-by-id).

A script that handles a tool failure can still finish with `completed`. Uncaught exceptions, including unhandled denials or worker startup failures, produce `script_error`. Timeouts, explicit cancellations and incomplete cleanup have separate reasons. `exitCode` and `signal` are `null` for JavaScript.

The controller retains up to 128 finished jobs in addition to active jobs and jobs awaiting notification. A [listing](jobs.md#finding-jobs) contains status and log paths rather than copies of the logs.

## Code Mode concurrency

Pi 1.10.0 normally shares two Code Mode workers across all sessions in a process. A script holds one worker for its lifetime, even while sleeping or waiting for a subagent. With two workers, a parent script waiting for six child scripts leaves just one worker for all six. Direct tool calls and model requests don’t need these workers. Parallel calls inside one script share its worker unless they start other scripts.

Agents and Jobs use the same process-wide limit, whether installed together or separately. An explicit `PI_CODEMODE_MAX_WORKERS` takes precedence. Otherwise:

```text
worker ceiling = maxConcurrent + 1 + runningJavaScriptJobs
```

`maxConcurrent` is the [agent slot limit](agents.md#settings-and-integrations), normally ten. The extra worker is for the main agent. Three running JavaScript jobs bring the default ceiling from 11 to 14. With 256 agent slots and three jobs it’s 260. These are limits, not reservations. Each additional job can consume memory and open MCP connections.

The [worker coordinator](../src/shared/workers.ts) uses the highest setting among active main sessions and counts each JavaScript job in the process once. It raises the limit before a job asks Pi for a worker so the job can start even when all previous workers are busy. The allowance lasts through sleep and tool calls and ends even if startup fails. Bash jobs don’t count.

Pi queues scripts in arrival order for up to 60 seconds, or less if their deadline expires sooner. A fixed override can leave a parent waiting for a child that can’t get a worker. Lowering the limit doesn’t interrupt existing workers. When the last session closes, the coordinator releases its setting without overwriting an external change. Bash jobs inherit explicit overrides but not the calculated limit.

## Evidence and limits

The [performance report](../benchmarks/README.md#javascript-jobs) measures launch time, cancellation, memory, MCP connections and contention with scripted replies and a local MCP server. The [256-agent test](../benchmarks/README.md#concurrent-subagents) measures concurrent model requests. The [worker test](../benchmarks/README.md#worker-contention) measures how many tools actually run at the same time. Those numbers can differ substantially.

For example, in a separate experiment, 100 subagents all reached the same point before calling a tool that waited 100 ms. The timer started when the agents were released together:

| Invocation | Peak overlapping tool calls | Elapsed |
| --- | ---: | ---: |
| Direct | 100 | 0.32 s |
| Code Mode, two workers | 2 | 7.99 s |
| Code Mode, eight workers | 8 | 2.39 s |

This experiment used the 0.9.0 agent runner on Node 24 and Pi 1.10.0. It illustrates the effect of worker capacity, not JavaScript job startup time. A [test with two sleeping jobs](../benchmarks/README.md#a-waiting-parent-and-two-sleeping-jobs) measures the same effect with both extensions active.

[Sustained polling](../benchmarks/README.md#sustained-polling) has a separate cost. Pi keeps progress information for nested calls even after it reaches the 256-call limit on the saved transcript. A finite polling test can show memory growth over that interval, but can’t establish an upper bound for an indefinite loop.

## Design tradeoffs

| Alternative | Tradeoff |
| --- | --- |
| Delegate every wait to a model | An agent can decide how to react to unexpected results, but needs an agent slot and model requests even for a fixed procedure. |
| Provide a watch tool with filters, intervals and retries | A short loop can already express these choices using the server’s own response format. A separate watch tool would need rules for each one. |
| Restart the script between checks | Frees a worker, but the caller has to reconstruct local state and repeat setup. Sleeping preserves the stack and connection. |
| Wake the model on each line of output | Useful for streams, but noisy for logs. A single exit notice lets the program decide which events matter. |
| Let Bash call Pi tools over a pipe | Gives subprocesses access to Pi tools and requires a separate protocol for ownership, cancellation and usage. |
| Accept programs through `agent` or a separate extension | Splits job controls across interfaces. Bash and JavaScript share the same lifetime, log and notification rules. |

## Verification

The [Jobs tests](../test/jobs) exercise the SDK session, input validation, approvals, cancellation, output and usage. The [Agents tests](../test/agents) cover delegation depth, queued work, resumption and ownership. The [packed CLI tests](../test/suite/packed.test.mjs) check independent installation and a program that reads a local MCP thread. The important cases span more than one session:

- **Tool access.** Check which calls reach the server with CLI exclusions, profile restrictions, a late connection and a child-side denial. Test hooks loaded only in the parent separately. An approval request must fail without interrupting the main conversation.
- **Execution and cost.** Run without provider credentials. Check that the local driver makes no requests, including on failure. For explicit model calls, compare usage before and after cancellation, including requests still in flight. Count agent charges separately.
- **Ownership.** Let a creator finish, resume under the same ID and change branches while a job is active. Check that privileges and notifications follow the original run. Stop a tree with queued and running work and confirm that unrelated jobs survive.
- **Cleanup.** Cancel during sleep, worker admission and an MCP call. Check the final status, retained logs, worker count and child processes. Verify shutdown with both cooperative and unresponsive tools.
- **Concurrency.** Compare direct and scripted calls under the same load, including a waiting parent, multiple main sessions and an explicit worker override. Check the limit after changing settings, closing a session and reloading extensions.
