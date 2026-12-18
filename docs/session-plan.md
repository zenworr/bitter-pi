# How Session counts usage

Expand a [Session result](context.md#reading-the-usage-totals) to see how much work Pi recorded for the main conversation and its subagents. The totals answer two different questions: how much work went into the latest request on this branch, and how much the entire session has used across all branches.

## Why record usage at completion?

Suppose a reviewer uses 1,000 tokens, then you resume it and it uses another 200. Its lifetime total is 1,200. The main session already counted the first 1,000, so it only needs a record of the additional 200. If the reviewer also delegates work, that agent reports its own usage separately.

[Agents](agents.md#usage-and-cost) keeps lifetime totals for inspection but reports only the work each agent did during the run that just ended. The number of usage records per run depends on the number of models used, not the number of replies. Usage records don’t take up model context.

## What Agents records

With `reportUsage` enabled (the default), each run writes one `kind: 'subagent'` entry per provider and model with recorded usage. Agents uses the model that actually responded when available. It counts input, output, cache reads and writes, and estimated costs, including work done before a cancellation, timeout or error.

`agent_result` exposes both lifetime totals. `ownUsage` covers the agent alone. `usage` also includes its descendants. Older records may lack these fields. Setting `reportUsage: false` globally or for a project leaves the agent’s counters available but excludes new charges from the parent’s statistics.

### Timing and branch changes

Pi dates a charge at completion. If you send another message while a subagent is working, the whole charge can appear under **Since input** even though some of the work happened earlier.

A charge belongs to the branch that launched the agent. Pi can append only to the active branch, so Agents holds charges in memory until you return. Reloading or exiting first loses those charges. An abrupt exit can also lose usage for work still in progress.

## JavaScript jobs

The [job runner](javascript-jobs.md#execution-sequence) supplies the Code Mode call locally. A script can still use a model explicitly, call a tool that reports usage or delegate work to an agent.

When a job finishes, the main session records reported tool and model usage as `kind: 'job'` on the originating branch. Session counts it under `direct`. Standalone usage entries retain the provider and model. Combined tool results don’t reliably identify the model, so those fields stay empty. Agents launched from jobs report their own usage under `subagents`.

## What `session({})` returns

The tool reads Pi’s session records, so it can report earlier usage even when Agents isn’t installed. Unavailable values are `null`. A recorded cost of zero is distinct from an unknown cost. Neither tells you what your provider billed.

| Field | Contents |
| --- | --- |
| `model` | `provider`, `id` and `thinking`. |
| `time` | `utc`, `local` with offset, `timezone`, `sessionStartedAt`, `sessionDurationSeconds`, `lastUserInputAt` and `sinceUserInputSeconds`. |
| `context` | `used`, `window`, `remaining`, `autoCompaction`, `threshold` and `reserve` for the active model. |
| `compactions` | Branch count and `last`, which contains `timestamp` and `tokensBefore` when available. |
| `usage` | `lastInference`, `sinceInput` and `session`. Each usage record contains `input`, `output`, `cacheRead`, `cacheWrite` and `costUsd`. |

Pi triggers automatic compaction when usage exceeds the context window minus the reserve. If automatic compaction is off, `threshold` is `null`. Just after compaction, Pi may have no estimate for `used` or `remaining`.

The three usage fields have different scopes:

- `lastInference` covers the latest assistant response on this branch.
- `sinceInput` starts after the latest user-role message on the branch and is `null` if there isn’t one. An extension can supply such a message. Tool results and compaction continuations don’t count as input.
- `session` covers the whole file, including branches you’ve left.

The last two totals separate `direct` from `subagents` when recorded. They include usage from assistant responses, tool results, compactions, branch summaries and standalone usage entries.

### Snapshot costs

Session scans the file’s entries in reverse, following the active branch while summing usage across all branches. It keeps a fixed set of counters. In the [one-million-entry test](../benchmarks/README.md#session-snapshots), Pi’s context query alone took about 917 ms, compared with 998 ms for the full snapshot. Caching the counters would leave most of the cost in place.

In the [delegation test](../benchmarks/README.md#delegation), runs of 1, 10 and 100 responses produced one charge each. The corresponding parent records took 1,735, 1,753 and 1,763 bytes on Pi 1.10.0 and Node 24.22.3.

## Why `compact` runs on its own

Pi waits for the active run to end before it compacts. If the `compact` tool waited for that operation to finish, each side would be waiting for the other. The tool ends the turn instead. That’s why the model has to call `compact({})` on its own, outside Code Mode.

Once Pi is idle, Session uses the outcome of any automatic compaction that just ran or asks Pi to compact. [Checkpoints](context.md#checkpoints) uses the native format when available. Only the user can give summary instructions, with `/compact <instructions>`.

After success or failure, Session queues a command behind any pending input. If the request is still current, the command delivers the outcome and lets the model continue once. The original prompt waits for that continuation to finish. Cancellation, new input, navigation, a session switch or shutdown can supersede the request.
