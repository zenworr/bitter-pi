# JavaScript jobs and Code Mode concurrency

See [Jobs](jobs.md) and [Agents](agents.md) for usage. This document describes the execution model, [review decisions](#review-decisions), prototype evidence and release checks.

## What problem are we solving?

A user asks Pi to follow a Slack thread and report the next reply while they keep working. Pi can read the thread through an MCP tool. A background Bash command can wait and notify Pi when it exits. But that command can’t call the connected MCP tool. Asking the user to install a Slack CLI and authenticate a second time defeats the point.

The missing capability is **running a program that can call Pi tools in the background**. Slack is one application. The same capability can wait for a build, collect failed test logs from several services or compare an API response with a baseline.

**Agents delegate reasoning. Jobs delegate execution.** If the caller knows the procedure, it can supply a program. If someone needs to decide what to do next, the caller can delegate to an agent. Bitter Pi doesn’t choose between them.

## Public interface

| Call | What runs | Where to follow it |
| --- | --- | --- |
| `agent({ prompt, description, subagent_type })` | A model-driven subagent | `/agents` and `agent_result` |
| `job_run({ command, ... })` | A Bash process | `/jobs` and `job_read` |
| `job_run({ code, ... })` | A Code Mode program | `/jobs` and `job_read` |

Only Jobs accepts `code`. A JavaScript job is not a subagent, even if it uses an SDK session internally. It has no profile, model selection, thinking level, conversation, steering or resume operation. It doesn’t consume an agent slot. It has one job ID, one log and the same controls as a Bash job.

- Require exactly one nonblank `command` or `code`. Reject ambiguous input before allocating a job. Never interpret one language as the other.
- Keep `label`, `timeoutSeconds`, `wakeOnExit` and the immediate `{ id }` return. A job runs in the background. `job_read` can wait without changing its lifetime. There is no foreground mode.
- Keep `job_list`, `job_read`, `job_watch`, `job_cancel`, `/jobs` and `/jobs retry`. `job_list({})` returns a temporary JSONL snapshot of visible jobs and log paths. `job_watch` toggles **one exit notification**, not a recurring watch.
- Advertise `code` only when the caller can use Pi’s Code Mode. Check again at execution, including calls made through stale tool declarations. With Code Mode disabled, retain the Bash-only schema and behavior. Never enable Code Mode to satisfy a job request.
- Keep the existing eight independently selectable extensions. Require no extra package, service, credential, global executable or Pi patch.

### Example: wait for a reply

The [Slack example](jobs.md#javascript-and-mcp) polls a thread by message ID. Real programs need to handle their server’s response format, pagination, rate limits and errors.

The baseline is the first successful read. To include replies since an earlier observation, pass that observation into the source as data. The job receives source, not a closure over the caller’s variables or its Code Mode store. Treat external text as data, never as executable JavaScript or instructions.

The program decides when to check, what changed, what to return and when to stop. No model request is needed for an unchanged thread. An exit notification can start a normal, potentially billable turn. To react several times, the program can collect multiple events or the caller can start another job. Printing a line does not wake the model.

## Extension boundaries

| Installed | Behavior |
| --- | --- |
| Agents only | Model delegation, existing agent controls and the shared worker setting. No job tools. |
| Jobs only | Bash and, when available, JavaScript. No subagent tools or dependency on an Agents instance. |
| Both | Both interfaces. An authorized agent can start a job and an authorized JavaScript job can delegate to an agent. |
| Neither | No change to Pi’s tool inventory or worker setting. |

Share implementation, not registrations. Put common code under `src/shared/` and load it only on paths that use it. No third extension, second agent registry or new general-purpose scheduler.

| Owner | Responsibility |
| --- | --- |
| Shared | Read the effective concurrency setting, coordinate the process-wide worker limit, and reuse the parts of SDK session setup, tool filtering, shutdown and lineage tracking that both extensions actually need. |
| Agents | Profiles, models, conversation history, delegation rights, agent slots, steering, resumption, accounting for agent runs and the Agents UI. |
| Jobs | Validate job input, run Bash or JavaScript, own the branch’s job records, logs, cancellation, exit delivery and Jobs UI. |
| Pi | Code Mode sandbox and workers, tool validation and hooks, MCP integration and provider APIs. |

Keep the Bash path cheap. It must not initialize a child session, connect MCP servers or load the JavaScript driver. Jobs still runs Bash as a POSIX process group with its existing environment and platform limitations. Adding JavaScript does not expand Bash’s access to Pi tools or make an unsupported platform supported by implication.

Reuse [Agents’ child setup](../src/agents/scope.ts) where appropriate, but don’t apply an agent profile to a job. Separate the [Jobs controller](../src/jobs/controller.cjs) from its [Bash runner](../src/jobs/run.cjs) just enough to accept a second runner. Both runners report completion to the same controller. Keep process signals and OS cleanup in Bash; keep the SDK session and its abort signal in JavaScript.

## Running JavaScript on stock Pi

### Why a child session?

Pi 1.10.0 marks `codemode` as `model-only`. Calling it with `ctx.executeTool("codemode", ...)` from `job_run` fails. Holding on to `job_run`’s context after it returns is also incorrect. Pi collects the nested-call record when the tool result is created and clears remaining scopes at the end of the run. In a probe, later MCP calls still passed through permission hooks, but disappeared from the original record and reused call IDs across turns.

Instead, let the **job** run in the background while Code Mode runs as an ordinary **foreground tool call inside its own short-lived Pi session**. Its call record stays open for the entire program. It can span many turns of the parent without relying on a completed parent tool call.

### Execution sequence

1. Validate capabilities, capture the creator’s identity and restrictions, allocate the job record and start its deadline. Return the ID without waiting for the program.
2. Create an in-memory SDK session for this job. Bind it to the originating branch and working directory. Supply the permitted tools, not an unrestricted copy of Pi’s defaults. Do not initialize a new top-level Agents or Jobs controller inside it.
3. Use the SDK’s replaceable `session.agent.streamFunction` to supply one predetermined Code Mode call instead of contacting a model. Pi executes the call normally. Consume the matching tool result and end the run locally. Reject unexpected extra steps, mismatched calls or missing results; never fall back to a real provider, retry the script or let a prompt in the source launch another turn.
4. Capture output and actual tool usage, close the session and finish the job exactly once. Synthetic driver messages are not evidence of inference, user-visible conversation or billable usage. No saved child transcript, prompt history, cache warming, background summarization or resume file is needed.

The prototype used a scripted response stream and a local terminal response. That proves the execution path, not that every provider or extension configuration is safe. Verify that setup, compaction, error handling and shutdown cannot inadvertently issue model requests. Do not rely on provider credentials just to run JavaScript.

### Program environment

- Use Pi’s existing Code Mode semantics, including tool discovery, `text`, `return`, local variables, promises and a job-local `store`/`load`. No new evaluator or custom sandbox. Don’t expose the parent’s transcript, private store or unrelated job state by default.
- Add a small, cancellable `tools.sleep({ seconds })` **only inside JavaScript jobs**. Wait on a timer tied to the job’s signal. Reject invalid durations; don’t let timer overflow cause a tight loop. No shell process, scheduling language or repeated program start. A sleep keeps the worker occupied and preserves the JavaScript stack.
- Keep explicit model capabilities such as classification and image generation when the caller has them. Likewise, a program can explicitly delegate work when permitted. **No inference to drive the program** is not a promise that every program is free.
- Count real model and tool usage once, including work before failure or cancellation. Keep delegated agent charges on the existing [Agents accounting path](session-plan.md). Do not count those charges again as job usage. Keep job-only charges on the originating branch; never invent a provider or attribute them to the synthetic driver. Verify how Pi exposes mixed-model tool usage before promising per-model totals.

## Trust and approvals

Use Pi’s security model. A JavaScript job is part of the creator’s work, not a separate security principal. Bitter Pi doesn’t provide an isolation boundary. If the work needs one, run Pi in an appropriately restricted VM or container. Limit remote access at the service or MCP server too: a VM doesn’t narrow the Slack permissions of an account connected inside it.

- Inherit the creator’s tool selection and known restrictions at launch. Respect project trust, CLI exclusions, profile restrictions, Code Mode availability and delegation rights. Include tools callable from Code Mode, not just those declared to the model. Don’t expose extra tools merely because a fresh SDK session has different defaults.
- Let Pi validate arguments and run its usual tool hooks in the job session. Respect denials and cancellation. Don’t call tool implementations directly, add a second authorization engine or copy credentials between sessions.
- **No interactive approvals in a background job.** If a call requires fresh confirmation, deny that call with a useful error. Don’t interrupt the main conversation, wait indefinitely or interpret silence as consent. The program can handle the error normally.
- Keep the normal ownership and branch rules for results. A requested exit notice can carry the usual output tail to the nearest surviving agent. Don’t build a separate permissions database for messages or replay the original resource checks on every read. Changing the recipient does not change the job’s tool access.

**What inheritance does not mean:** an SDK child loads its own extensions and can open its own MCP connections. A parent-only hook, dynamic registration or later policy change may not carry over. For example, a channel filter installed only in the parent is not a Slack access boundary. Document this difference rather than promise identical live policy or disable the feature whenever equivalence can’t be proved. The prototype verified denials by the child’s own hooks.

## Ownership, nesting and lifetime

A job belongs to the **root session’s current branch**. Its creator determines its authority and lineage, not how long it may run. `/jobs` in the root shows the whole branch’s jobs, including those started by subagents and other jobs. Keep child control and inspection scoped to authorized work; membership in a shared registry is not permission to read siblings’ logs or cancel unrelated work.

Track the creator **invocation**, not just an agent ID or reusable handle. A resumed agent is a new invocation. Retain the minimum ancestry needed for live descendants and pending deliveries even after ordinary result eviction. Don’t keep an entire finished SDK session alive just to identify a parent.

### Delegation and recursion

A job can start other jobs, including Bash and JavaScript jobs, when its creator can. No new nesting limit. A job may call Agents only if the extension is enabled and its creator can delegate. Route these calls through the existing Agents instance with the creator’s delegation rights, profile restrictions, ownership and depth. Never start a fresh registry or reset the depth counter.

```text
Main agent                         depth 0
└── JavaScript job                 depth 0
    └── Subagent                   depth 1
        └── JavaScript job         depth 1
            ├── Bash job           depth 1
            └── Subagent           depth 2
                └── JavaScript job depth 2
```

With `maxSubagentDepth: 2`, the last job may still launch jobs but may not delegate further. Only creating an agent consumes an agent slot or increments agent depth. Preserve the existing rejection of nested delegation at capacity. Separate the right to delegate from the lifetime of the agent that originally granted it. In particular, a surviving job must not be reclassified as a top-level caller when that agent settles.

A JavaScript job can launch agents in the foreground or background. It can start several background agents in parallel and collect their results with `agent_result({ agent_id })` while the program runs. `agent_result({})` exports its delegates and their answers to a temporary JSONL file. Agent completion does not wake the program. If the program needs an answer, it must collect it before returning.

The job owns the agents it starts, even if its own creator has finished. When the program returns or fails, stop any agents it still has queued or running. Jobs started by those agents remain independent unless the tree is explicitly cancelled.

### What ends what?

| Event | Required behavior |
| --- | --- |
| A job or agent finishes normally | Descendant jobs keep running. Stop any outstanding agents the finishing job or agent owns. |
| An active job or agent is explicitly stopped | Close its admission path first. Propagate cancellation through its full descendant tree, including jobs and agents, and cancel unsent notifications for the stopped work. Don’t touch siblings. |
| A job reaches `timeoutSeconds` | Stop the work, including pending worker admission, sleep and in-flight calls. Preserve a timeout result and the job’s own requested exit notice. |
| The user reads a result | Preserve current semantics: a job read does not consume an exit notice. An agent result read can suppress a pending agent notification. |
| The root changes branch, reloads or closes | Invalidate the old job generation, stop its work, discard notices and clean up temporary logs. Late callbacks may not write into a new branch. Ordinary compaction is not a branch change. |

Don’t turn a completed record’s notification toggle into a retroactive tree kill. Running descendants remain individually addressable. Cancellation cannot undo external side effects. Wait for bounded cleanup, surface incomplete cleanup, and don’t report a successful stop merely because an abort was requested.

The [agent runner](../src/agents/runner.ts) must not keep an invocation alive to wait for a job. The root controller owns the work from launch. Child shutdown detaches a recipient; it must not clear the root’s registry. Explicit cancellation is different from normal shutdown of a completed child.

### Notification routing

Only `wakeOnExit: true` or `job_watch({ id, enabled: true })` requests delivery. When the result is ready, walk the creation chain past jobs and finished invocations to the nearest surviving agent, falling back to the main conversation. Never wake the synthetic driver or resurrect a parked subagent. A job started by a job has no intermediate model to notify.

Retain one pending record at the root until delivery is acknowledged. If a recipient finishes before accepting a notification, route the still-pending record again. Don’t duplicate an already accepted message or batch jobs for different recipients together. Preserve the existing [delivery rules](jobs.md#what-happens-when-a-job-finishes) for active turns, idle sessions, drafts, dialogs, compaction, abort and retry. A sent notification cannot be repeated. Don’t deliver across branches. Headless exit still closes the session; a job is not a daemon.

## Output and result delivery

Use the existing log, not a parallel result channel. Bash keeps its current stdout and stderr behavior. For JavaScript, use Pi’s public Code Mode output. Append text and the formatted return value once, in order. If Pi only exposes the final output, make it available at completion. Don’t parse human-readable headers to reconstruct a typed return value. Don’t add a custom serialization format, a new result tool, `wakeOnOutput` or a persistent artifact store.

Keep `job_read` status, byte cursors, bounded tails, `outputFile`, truncation and incomplete-output reporting. Don’t call the log complete if Pi truncated the only available copy. Test large output, images and spill files against child disposal. Keep accessible references only for as long as their backing files exist. The exit notice remains a short summary, up to 4 KiB per job and up to 128 jobs or 50 KiB per batch.

A successful script, an uncaught exception, a denied call, worker admission failure, timeout and explicit cancellation must be distinguishable using the existing status, reason and error fields. A program may handle a tool error itself. Never invent an OS signal for JavaScript. Keep the existing retention policy: up to 128 inactive results, with pending notifications protected from eviction.

## Code Mode concurrency

Pi 1.10.0 defaults to **two Code Mode workers per process**, shared by all sessions. Model requests and direct tool calls don’t occupy these workers. One script holds one worker for its lifetime, even while sleeping, awaiting a tool or waiting on a subagent. Parallel calls inside that script don’t each take a worker unless they start other scripts.

Use the same worker policy with Agents alone, Jobs alone or both. An explicit `PI_CODEMODE_MAX_WORKERS` always wins. Otherwise:

```text
worker ceiling = maxConcurrent + 1 + runningJavaScriptJobs
```

- Read `maxConcurrent` using the existing [global and trusted-project rules](agents.md#settings-and-integrations), even with Jobs alone. Default to 10. For several root sessions in one process, take the highest active setting and count live JavaScript jobs across the process once each. Loading both extensions doesn’t double the base or the job count.
- Count each JavaScript job **before it asks Pi for a worker**. Waiting until after admission would leave the next job stuck behind a full pool. Count it while sleeping or waiting on other tools. Release its allowance exactly once on completion, failure, cancellation, timeout or disposal, including failed starts. Bash jobs contribute nothing. A job’s SDK session isn’t another root.
- At the default setting, the ceiling goes from 11 to 14 when three JavaScript jobs start, then back to 11 when they finish. With 256 agent slots and three JavaScript jobs it is 260. Jobs don’t consume agent slots. This is a ceiling, not a reservation or an allocation.
- Coordinate changes once per process across extension instances. Distinguish Bitter Pi’s own value from an external override, including across reloads. Release root claims on shutdown and disposal. Restore the original environment when the last claim goes away, without clobbering a later external change. Test inheritance in subprocesses.

This keeps sleeping jobs from consuming the capacity intended for agents and the parent. There’s no additional job limit or hardware heuristic. Memory use, child sessions and MCP connections can grow with the number of jobs. Pi still owns admission: a busy pool or a fixed override can make scripts wait in arrival order for up to 60 seconds, or less if their deadline expires sooner. Report admission failures without silently retrying. Lowering the ceiling doesn’t terminate existing workers.

## Evidence and limits

For release measurements see [JavaScript jobs](../benchmarks/README.md#javascript-jobs). The following are exploratory measurements. The probes used Node 24, Pi 1.10.0, Bitter Pi 0.9.0 or a scratch copy of its runner, scripted model responses and a local stdio MCP fixture. No live Slack connection, provider billing or production workload was measured.

- The existing [256-agent benchmark](../benchmarks/README.md#concurrent-subagents) measures simultaneous model requests, not simultaneous Code Mode execution. In a separate probe, 100 subagents reached a barrier and then ran the same 100 ms asynchronous tool. From barrier release to completion:

  | Invocation | Peak overlapping tool calls | Elapsed |
  | --- | ---: | ---: |
  | Direct | 100 | 0.32 s |
  | Code Mode, default | 2 | 7.99 s |
  | Code Mode, eight workers | 8 | 2.39 s |

- When the parent held a worker while waiting on six children, only one child script ran at a time with the default pool. A temporary extension changed the observed peak from 2 to 8 and back to 2 in one running process.
- On **unmodified Pi**, a program-driven child made four MCP reads, ignored changing metadata and returned only a new reply. Two children made eight reads with zero provider requests to drive them. Stopping a waiting child prevented further reads. This used a scratch Agents runner and Bash sleep, not a released `job_run({ code })` implementation.
- A separate, discarded prototype restarted scripts between checks. With one worker it left room for foreground work and proved child permission denials, but it required explicit state reconstruction. Twenty passes produced 66 session entries, about 38 KB serialized. Do not attribute its worker behavior to a sleeping script.
- An experimental Bash bridge exchanged requests over inherited pipes without an installed helper. A scratch Pi patch also proved independent call records possible. Neither is part of this design.

## Alternatives we ruled out

| Alternative | Why not |
| --- | --- |
| Restore managed watches, jq filters or task-specific polling | Programs already express the conditions. Don’t add a watch registry, scheduler, retries or an inference path for deciding when to wake. |
| Use a model-driven agent for every wait | Works today, but consumes an agent slot and requires the model to start and finish a known procedure. |
| Notify on every output line | Useful for streams, but doesn’t make MCP tools accessible to Bash. It adds noise and new batching semantics. |
| Add a `pi-tool` Bash bridge | Packaging is feasible. Call lifetime, authority and accounting are the hard parts. Avoid IPC and granting tool access to subprocesses. |
| Add `again`, a polling interval or `wait_for` | Forces a particular program structure or change detector. Keep ordinary loops and cancellable sleep. |
| Offer `agent({ code })`, merge the extensions or add a ninth one | A job is still a job. Don’t expose two ways to submit the same program or make installation interdependent. |
| Patch Pi, bypass its tool pipeline or ship another sandbox | No private lifecycle workaround, upstream dependency, new runtime package or separate permission system. |

## Review decisions

These decisions define the scope of JavaScript jobs:

- Use Pi’s trust model and the existing job ownership rules, not a separate permission or notification policy engine. Deny requests for fresh interactive approval.
- Keep arbitrary nesting, normal cancellation of active work and explicit cancellation of its descendants. No new stop-all operation or recursion limit.
- Add one worker allowance per live JavaScript job instead of making sleeping jobs compete for a fixed base pool.
- Allow foreground and background delegation from JavaScript jobs. The program can collect results in parallel, but its agents cannot outlive it.

## Verification before release

1. **Verify tool access and lifetime.** Test disabled tools, child-side denials, approval requests while idle, late MCP registration, missing credentials, project trust, isolated agents, explicit model access and creator exit. Check denied calls at the server. Demonstrate the difference between parent-only and child-loaded hooks. Verify that surviving jobs keep their delegation depth and restrictions without reviving the creator.
2. **Exercise the public API.** Test Agents only, Jobs only, both in either load order and neither, using the packed CLI as well as the SDK. Check Code Mode off, on and only, including changes while running. Verify input validation, aliases, tool discovery, no model fallback, failure handling, cancellation, sleep, output limits, costs, IDs and cleanup. Confirm that installing Jobs never enables Agents or vice versa.
3. **Test races and ownership.** Run mixed job/agent trees, nested jobs after creator exit, concurrent stop and spawn, queued and running cancellation, shutdown during MCP calls, uncooperative tools, timeouts, branch changes, reload, resume with the same ID, eviction, drafts and delivery retries. Have a program collect one background agent’s result and exit while another is still running. Verify the second agent stops, its independent job survives and neither agent wakes the program. Check notification routing before and after acceptance, including fallback to root. Verify no orphaned resources, double delivery or double charges.
4. **Measure realistic contention.** Compare direct and Code Mode calls with the same tools and synchronized arrivals. Test 2, 4, 8, 16, 32, 64, 128 and 256 workers where safe. Record peak overlap, queue time, timeout rates, throughput, foreground latency, event-loop delay, CPU and peak memory. Include sleeping workers, waiting parents, mixed agents and jobs, multiple root sessions, dynamic settings, process inheritance and shutdown. Report skipped sizes rather than exhaust the host.
5. **Measure what the feature costs when unused.** Compare startup, idle turns, tool declaration size, prompt tokens, Bash job latency and ordinary delegation with the current release. Measure JavaScript startup, child-session footprint, number of MCP connections, cancellation latency and retained resources separately. Reuse the [offline benchmark methodology](../benchmarks/README.md); verify outputs and report distributions, not just launch counts. No paid inference or external telemetry is required.
6. **Keep the interface small.** Review every added tool, setting, prompt sentence and code path against the problem it solves. Update the user guides, System’s capability descriptions, changelog, package tests and benchmark records only when the implementation exists. Describe what is available without prescribing a workflow. Don’t advertise features whose safety or behavior hasn’t been verified.

### Specific SDK checks from review

- **No credentials:** the proof used a configured offline provider. Pi 1.10.0’s `session.prompt()` checks the selected model and auth before calling `streamFunction`. Test a fresh SDK host without model credentials, a virtual model and a provider stub that fails on any unscripted request. Don’t confuse zero requests with credential-free startup.
- **Usage:** Code Mode combines explicit model usage and Pi adds nested tool usage to the result. Prove what can be attributed through the public SDK before promising per-model totals or adding a second charge.
- **Long waits:** Pi keeps a progress row per nested call and copies the rows on updates. The 256-call nested transcript limit does not bound that work. Measure sustained polling, not just short batches. Measure the separate connections and processes opened by each child.
- **Resource ownership:** verify that child initialization cannot register new root controllers or trigger unrelated extension inference. Test inherited worker settings in Bash subprocesses, concurrent job starts and exits, and the settings boundary of 1,024 agents (1,025 workers before jobs) without necessarily allocating that many workers.
