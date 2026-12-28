# Extension events

Bitter Pi reports what its extensions are doing on Pi’s shared event bus, `pi.events`. Your own extension can use these events to show activity, send a desktop notification or hold off maintenance while work is running. You don’t need to import anything from Bitter Pi.

There are two kinds of channel:

- **Notifications** report something that happened. Subscribe with `pi.events.on`.
- **Requests** ask for current state or supply a setting. Bitter Pi replies before `pi.events.emit` returns.

## Quick start

Save this as `~/.pi/agent/extensions/agent-failures.ts`. In Pi, wait for any subagents and jobs to finish before running `/reload`. Reloading stops them and clears job logs. Pi will now show a warning whenever a subagent fails.

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  let warn: ((message: string) => void) | undefined;
  let sessionId = '';

  pi.events.on('bitter-pi:agents:end', data => {
    const agent = data as { sessionId: string; id: string; state: string };
    if (agent.sessionId === sessionId && agent.state === 'error') warn?.(`Subagent ${agent.id} failed`);
  });
  pi.on('session_start', (_, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    warn = message => ctx.ui.notify(message, 'warning');
  });
  pi.on('session_shutdown', () => { warn = undefined; });
}
```

## Notifications

Every notification includes `sessionId`. An extension that isn’t loaded emits nothing.

| Channel | Sent when | Other fields |
| --- | --- | --- |
| [`bitter-pi:agents:start`](#agents) | A subagent run is accepted | `id`, `invocation`, `parentId`, `parentInvocation?`, `state` |
| [`bitter-pi:agents:end`](#agents) | A subagent run finishes | Same as start |
| [`bitter-pi:agents:idle`](#agents) | All subagents have stopped, or the last pending notice has cleared | None |
| [`bitter-pi:jobs:start`](#jobs) | A job is accepted | `id`, `kind`, `parentId`, `parentInvocation?` |
| [`bitter-pi:jobs:end`](#jobs) | A job finishes | Same as start, plus `reason`, `exitCode`, `signal` |
| [`bitter-pi:jobs:changed`](#jobs) | Job activity may have changed | `running`, `busy`, `visibleCount` |
| [`bitter-pi:archive:exported`](#exports-and-listings) | `archive` exported conversations | `source`, `count` |
| [`bitter-pi:history:exported`](#exports-and-listings) | `history` exported a transcript | `source`, `count` |
| [`bitter-pi:store:listed`](#exports-and-listings) | `store_keys` listed saved keys | `count` |
| [`bitter-pi:session:continuation`](#compaction-and-checkpoints) | A `compact` request finishes or is dropped | `outcome` |
| [`bitter-pi:checkpoints:changed`](#compaction-and-checkpoints) | A checkpoint or its readable summary is saved | `id`, `state` |
| [`bitter-pi:browser:connection`](#browser) | The browser connection opens or closes | `connected`, `reason?` |
| [`bitter-pi:computer:used`](#computer) | A `computer` call finishes | `action`, `outcome` |
| [`bitter-pi:system:prepared`](#system) | System’s decision about the prompt changes | `policy` |

### Agents

`agents:start` fires once per accepted run, with `state` of `queued` or `running`. A queued agent doesn’t send a second event when it begins. Rejected launches send nothing. `id` matches the one `agent_run` returned. Resuming an agent keeps its `id` and increments `invocation`.

Use `id` and `invocation` to match an end to its start while the run is live, not as a permanent key. If you resume the same agent from two conversation branches, both runs can have the same `invocation`. To count runs, count every start.

`agents:end` fires once when the run finishes, after Pi posts any completion notice or the caller collects the result. `state` is `completed`, `error` or `stopped`. Cancelling a queued agent also ends it. An `error` ends that invocation, not the [work it delegated](agents.md#when-an-agent-fails). Child runs can end later, even after the parent resumes.

`agents:idle` fires when no subagents are queued, running or cleaning up after cancellation. If completion notices are still pending, it fires again when none are left. **It doesn’t mean the session is idle.** [Check the status](#checking-for-activity) first.

Nested agents and agents started by JavaScript jobs are included. `parentId` is the immediate parent: the main session, a job or another agent. `parentInvocation` is the parent’s run number when it launched this invocation. The start and end events use the same parent details even if that parent resumes in between.

### Jobs

`jobs:start` fires once when a job is accepted. `kind` is `bash` or `javascript`. Rejected launches send nothing.

`jobs:end` fires once when a job finishes, even if its completion notice is still pending. `reason` is one of:

| `reason` | Meaning |
| --- | --- |
| `exit` | Bash exited. Check `exitCode`; it can be nonzero. |
| `signal` | A signal ended Bash. |
| `completed`, `script_error` | The JavaScript program completed or execution failed, including in an extension hook. |
| `cancelled`, `timeout` | The job was stopped or reached its deadline. |
| `start_error` | The job couldn’t start. |
| `cleanup_error` | Pi couldn’t confirm cleanup of the Bash process group or JavaScript session. |

`exitCode` and `signal` are always present and can be `null`. Both are `null` for JavaScript.

Jobs started by subagents and other jobs are included. A job can outlive its parent, so a parent’s end event can arrive first.

`jobs:changed` carries the same snapshot as [`jobs:status`](#requests). Pi combines changes made together, and consecutive snapshots can be identical. Use start and end events to count jobs.

### Exports and listings

These events fire once per successful call, just before the tool returns. Failed and cancelled calls send nothing.

| Channel | `source` | `count` |
| --- | --- | --- |
| `archive:exported` | `index` for all conversations, `session` for a single one | Rows in the export |
| `history:exported` | `current` for the current branch, `agent` when the call specified an `id` | Rows in the export |
| `store:listed` | None | Keys saved on the current branch |

`store:listed` reports a listing, not a change. Saving or loading a value sends nothing.

### Compaction and checkpoints

`session:continuation` reports how a model’s [`compact`](context.md#session) request ended. `outcome` is `success` or `error` when Pi resumes with that result. It’s `cancelled` when Pi won’t resume, for example if the user or another extension cancelled compaction, or the user switched sessions or branches. Switching sessions while Pi is compacting can end the request without an event, so also stop tracking it on `session_shutdown`.

Manual `/compact` and automatic compaction send nothing. Use Pi’s `session_compact` for those.

Input already queued when the model calls `compact` can take the place of the separate continuation. In that case `cancelled` refers to the continuation, not the summary. Pi can still compact when the run finishes.

When `compact` starts a separate continuation, Pi fires `agent_settled` before the resumed run starts and again after it finishes. To report completion once for this pair of runs:

1. Remember when `agent_settled` fires, and forget it on `agent_start`.
2. On both `agent_settled` and `session:continuation`, request [`session:status`](#requests).
3. The work is finished when the run has settled and `continuing` is false.

A replacement prompt can start a separate run after cancellation. A cancelled compaction may not cause a second `agent_settled`. Don’t use `ctx.isIdle()` for this check: it can still be false when `cancelled` arrives.

`checkpoints:changed` identifies the compaction entry in `id`. `state` is `saved` when a native [checkpoint](context.md#checkpoints) is committed, or `summarized` when a readable summary of an encrypted OpenAI checkpoint is saved. Creating that summary takes a separate model request. Ordinary Pi summaries and failed or cancelled attempts send nothing.

Use this `id` rather than `compactionEntry.id` from Pi’s `session_compact`. In Pi 1.11, that can name an earlier encrypted checkpoint.

### Browser

`browser:connection` reports Pi’s connection to the Bitter Browser helper, not individual commands. `connected: true` doesn’t mean that a command succeeded.

When the connection closes, `reason` tells you why. `ended` means Pi closed the connection at the end of a run, before an automatic retry, on cancellation or when the session closed. It doesn’t mean the task is finished. `lost` means the connection dropped unexpectedly. After a loss, the next command can reconnect in the same run. A failed connection attempt sends nothing.

### Computer

`computer:used` fires once per tool call, after the action settles and before the tool returns. Calls that Pi rejects for invalid arguments send nothing. Desktop activity, connections and cleanup don’t send events either.

`action` is `schema`, `ping`, `capabilities`, `capture`, `input`, `accessibility`, `subscribe` or `unknown`. `outcome` is `ok`, `error`, `timeout` or `cancelled`. The event never contains typed text, coordinates, window titles or screenshots.

### System

`system:prepared` fires on the first run after System loads, then only when its decision changes. `policy` is `apply` when System supplies its prompt, or `skip` when a custom prompt was already set. Another extension can still replace the prompt afterwards. Use Pi’s `ctx.getSystemPrompt()` to read the actual prompt.

## Requests

| Channel | Send | Receive |
| --- | --- | --- |
| `bitter-pi:agents:status` | `{ sessionId, respond }` | `respond({ sessionId, running, busy })` |
| `bitter-pi:jobs:status` | `{ sessionId, respond }` | `respond({ sessionId, running, busy, visibleCount })` |
| `bitter-pi:session:status` | `{ sessionId, respond }` | `respond({ sessionId, continuing })` |
| `bitter-pi:system:policy` | A callback | `callback(policy)` |

**No reply means that the extension isn’t loaded, hasn’t started or belongs to another session.** Don’t wait for one.

- **`running`** means work is executing, queued (agents) or still cleaning up. This includes jobs that are stopping after you moved to another branch.
- **`busy`** also covers pending notices, messages waiting for the main session and shutdown. Agent notices for the main session waiting on another branch count too. Mail waiting for an explicit agent resume doesn’t keep the session busy. A `cleanup_error` alone doesn’t keep a session busy.
- **`visibleCount`** is the number of jobs to display, including finished jobs with pending notices. It’s zero when Pi’s activity panel already shows them.
- **`continuing`** is true from an accepted `compact` request until its `session:continuation` event or shutdown.

`agents:status` also accepts a bare callback and replies with `{ running, busy }`.

**Requests without a `sessionId` reach every session on the same event bus.** Each session with the relevant extension answers an `agents:status` or `system:policy` request sent as a callback alone. `children:root-only` exclusions apply to all sessions on that bus.

`system:policy` returns System’s general instructions and the paths to Pi’s documentation. It doesn’t include tool descriptions, your instructions or project instructions, and it replies even when a custom prompt is in use.

### Checking for activity

Events aren’t replayed. An extension that loads late, or after `/reload`, should request the current status and then follow changes:

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Status = { running: boolean; busy: boolean };

export default function (pi: ExtensionAPI) {
  let sessionId = '';
  let show: ((text?: string) => void) | undefined;

  function busy(channel: string) {
    let result = false; // Stays false if the extension isn't loaded.
    pi.events.emit(channel, { sessionId, respond: (status: Status) => { result = status.busy; } });
    return result;
  }
  function refresh() {
    const active = busy('bitter-pi:agents:status') || busy('bitter-pi:jobs:status');
    show?.(active ? 'Background work' : undefined);
  }

  for (const channel of ['agents:start', 'agents:end', 'agents:idle', 'jobs:changed'])
    pi.events.on(`bitter-pi:${channel}`, refresh);
  pi.on('session_start', (_, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    show = text => ctx.ui.setStatus('background-work', text);
    refresh();
  });
  pi.on('agent_settled', refresh);
  pi.on('session_shutdown', () => { show = undefined; });
}
```

`busy` doesn’t cover the main conversation or a pending `compact` request. Before maintenance such as a reload, also check that `ctx.isIdle()` is true and that `session:status` doesn’t report `continuing: true`.

### Keeping an extension out of subagents

`bitter-pi:children:root-only` works the other way round: Bitter Pi asks, and your extension answers. See [Root-only extensions](agents.md#root-only-extensions).

## Subagents and shared buses

Each main session, subagent and JavaScript job normally has its own event bus. Events go to the session that owns the work:

- **Agent and job events** go to the main session’s bus, however deeply the work is nested. `sessionId` is the main session’s ID.
- **All other events** stay on the bus of the session where they happened. For example, a subagent’s `history` call isn’t visible to an extension in the main session.

If you embed Pi and give several sessions the same bus, give each session a distinct ID and compare `sessionId` before acting on an event.

## Reloads and shutdown

- Subscribe in the extension factory, as the examples do. **Don’t unsubscribe in `session_shutdown`.** Agents and jobs stopped by a reload or exit can still end after your handler runs. Pi removes the subscriptions once every handler has finished.
- Clear tracked work when the session shuts down. A forced exit, SDK disposal or work that takes too long to stop can leave a start without an end.
- `agents:idle` and `jobs:changed` aren’t sent while a session shuts down.

## Handling failures

Pi calls listeners synchronously and doesn’t wait for promises. Keep them short, because the work that sent the event continues only after they return. If a listener throws or rejects, Pi reports an extension error. The tool and other listeners carry on.

In a JavaScript job, an error in a listener for one of these notifications is ignored; it doesn’t fail the job. An error from a listener on any other channel, or from a Pi hook, does.

A notification can’t prevent or change the action it reports. To intercept a tool call, use Pi’s own `tool_call` event. For the start, end and errors of every tool call, use `tool_execution_start` and `tool_execution_end`.

Ignore fields and values you don’t recognize, because later versions can add more.

## Privacy

Notifications contain IDs, counts, states and exit details. They never contain prompts, messages, agent names, job labels, commands, output, file paths, URLs, stored keys or error text. IDs can still link events to a saved session, so take care when sending them elsewhere.

Pi delivers these events only to extensions in the same process. Bitter Pi doesn’t log them or send them over the network. Extensions run with your full permissions, so the bus isn’t a security boundary. `system:policy` is a request, not a notification, and its reply contains local paths to Pi’s documentation.

## Internal channels

Other `bitter-pi:` names, including `processes`, `history`, `activity:v1`, `agents:program` and `checkpoints:retained`, connect Bitter Pi’s own extensions. So do the custom message types `bitter-pi:mail` and `bitter-pi:compact`. They can change or disappear in any release.
