# Extension events

Use Pi’s `pi.events` to [warn when a worker fails](#quick-start), [display background activity](#checking-for-activity) or [track a reply across compaction](#compaction-and-checkpoints). Your extension doesn’t need to import Bitter Pi.

## Quick start

To show a warning whenever a subagent fails, save this as `~/.pi/agent/extensions/agent-failures.ts`. Let agents and jobs finish and save any logs you need before running `/reload`. Reloading stops the work and clears job logs.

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

## Checking for activity

To show “Background work” in the status bar, ask Agents and Jobs whether they’re busy, then check again when activity changes. Pi doesn’t replay earlier events, so counting starts and finishes alone can miss work already underway.

Subscribe to [notifications](#notifications) with `pi.events.on`. To ask for [current status](#requests), pass a `respond` callback to `pi.events.emit`. Bitter Pi calls it before `emit` returns. This example treats a missing reply as inactive:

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

## Notifications

Every notification includes `sessionId`. Compare it with the session you’re tracking, especially if several sessions [share a bus](#subagents-and-shared-buses). Only loaded extensions send events. The table shows the full names to pass to `pi.events.on`. The sections below omit the `bitter-pi:` prefix.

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

To count agent runs, count `agents:start` events. Each accepted launch or resume sends one, with `state: "queued"` or `"running"`. A queued agent doesn’t send another start when it begins. Rejected launches send nothing.

To match a finish to a start, use `id` and `invocation` while the run is live. `id` is the ID from `agent_run`. A resume keeps that ID and increments `invocation`. Don’t use the pair as a permanent key: resuming the same agent on two branches can produce the same number twice.

`agents:end` reports `state: "completed"`, `"error"` or `"stopped"` once per run, after Pi posts any completion notice or the caller collects the result. Cancelling a queued run also produces an end event. **An error ends that run, not the [work it delegated](agents.md#when-an-agent-fails).** Workers can finish after the parent resumes.

To follow a team, use `parentId`. It identifies the main session, job or agent that launched this run. For an agent parent, `parentInvocation` identifies its run at launch. Both events keep those details even if the parent resumes in between. The main session receives events for nested agents and agents launched by JavaScript jobs too.

`agents:idle` means no agents are queued, running or cleaning up after cancellation. If completion notices are pending, it fires again when the last one clears. Before reloading, [check for other activity](#checking-for-activity).

### Jobs

To count jobs, use `jobs:start` and `jobs:end`. Each accepted job sends one start with `kind: "bash"` or `"javascript"`. Rejected launches send nothing. Jobs started by agents and other jobs count too. A job can finish after its parent.

`jobs:end` reports the result once, even if the completion notice is pending. Check `reason` before interpreting `exitCode` or `signal`. Both fields are always present, can be `null` and are both `null` for JavaScript.

| `reason` | Meaning |
| --- | --- |
| `exit` | Bash exited. Check `exitCode`; it can be nonzero. |
| `signal` | A signal ended Bash. |
| `completed`, `script_error` | The JavaScript program completed or execution failed, including in an extension hook. |
| `cancelled`, `timeout` | The job was stopped or reached its deadline. |
| `start_error` | The job couldn’t start. |
| `cleanup_error` | Pi couldn’t confirm cleanup of the Bash process group or JavaScript session. |

To refresh a display, use `jobs:changed`. It carries the same fields as [`jobs:status`](#requests). Pi can combine several changes into one update or send identical updates in succession.

### Exports and listings

These events fire once per successful call, just before the tool returns. Failed and cancelled calls send nothing.

| Channel | `source` | `count` |
| --- | --- | --- |
| `archive:exported` | `index` for all conversations, `session` for a single one | Rows in the export |
| `history:exported` | `current` for the current branch, `agent` when the call specified an `id` | Rows in the export |
| `store:listed` | None | Keys saved on the current branch |

`store:listed` reports a listing, not a change. Saving or loading a value sends nothing.

### Compaction and checkpoints

To track a model’s [`compact`](context.md#session) request, listen for `session:continuation`. For manual `/compact` or automatic compaction, use Pi’s `session_compact` instead.

| `outcome` | What happened |
| --- | --- |
| `success`, `error` | Pi resumes the conversation with the result of the compaction attempt. |
| `cancelled` | Pi won’t start a separate continuation. The user or another extension may have cancelled compaction, the user may have switched branches or sessions, or queued input may have replaced the continuation. |

**A cancelled continuation doesn’t mean the summary failed.** When input is already queued, Pi can deliver it first and still compact at the end of the run. Switching sessions during compaction can leave you without a final event. Stop tracking the request on `session_shutdown` too.

When `compact` starts a separate continuation, Pi fires `agent_settled` before the resumed run starts and again after it finishes. To report completion once for this pair of runs:

1. Remember when `agent_settled` fires, and forget it on `agent_start`.
2. On both `agent_settled` and `session:continuation`, request [`session:status`](#requests).
3. The work is finished when the run has settled and `continuing` is false.

A replacement prompt can start a separate run after cancellation. A cancelled compaction may not cause a second `agent_settled`. Don’t use `ctx.isIdle()` for this check: it can still be false when `cancelled` arrives.

**To identify a saved checkpoint**, use `id` from `checkpoints:changed`. Pi’s `session_compact` finds the first entry with matching summary text. Encrypted checkpoints share a placeholder, so `compactionEntry.id` can point to an earlier one.

`state: "saved"` means Pi committed a native [checkpoint](context.md#checkpoints). `state: "summarized"` means Pi saved a readable summary of an encrypted OpenAI checkpoint, which takes a separate model request. Ordinary Pi summaries and failed or cancelled attempts send nothing.

### Browser

Use `browser:connection` to show whether Pi is connected to the Bitter Browser helper. `connected: true` doesn’t tell you whether a command succeeded. Failed connection attempts send nothing.

When `connected` is false, check `reason`:

- `ended`: Pi closed the connection at run end, before an automatic retry, on cancellation or when the session closed. The task may still be in progress.
- `lost`: The connection dropped unexpectedly. The next command can reconnect in the same run.

### Computer

Use `computer:used` to count tool calls by `action` and `outcome`. Pi sends one event after the call settles and before the tool returns. Invalid arguments rejected by Pi, unrelated desktop activity, connections and cleanup send nothing.

- `action`: `schema`, `ping`, `capabilities`, `capture`, `input`, `accessibility`, `subscribe` or `unknown`.
- `outcome`: `ok`, `error`, `timeout` or `cancelled`. A timeout doesn’t prove the action had no effect.

The event contains no typed text, coordinates, window titles or screenshots.

### System

`system:prepared` fires on the first run after System loads, then only when its decision changes. `policy` is `apply` when System supplies its prompt, or `skip` when a custom prompt was already set. Another extension can still replace the prompt afterwards. Use Pi’s `ctx.getSystemPrompt()` to read the actual prompt.

## Requests

To query one session, pass its `sessionId` and a `respond` function as in the [activity example](#checking-for-activity). **Don’t wait for a missing reply.** The extension may be absent, not yet started or listening for a different session ID.

| Channel | Send | Receive |
| --- | --- | --- |
| `bitter-pi:agents:status` | `{ sessionId, respond }` | `respond({ sessionId, running, busy })` |
| `bitter-pi:jobs:status` | `{ sessionId, respond }` | `respond({ sessionId, running, busy, visibleCount })` |
| `bitter-pi:session:status` | `{ sessionId, respond }` | `respond({ sessionId, continuing })` |
| `bitter-pi:system:policy` | A callback | `callback(policy)` |

- **`running`** means work is executing, queued (agents) or still cleaning up. This includes jobs that are stopping after you moved to another branch.
- **`busy`** also covers pending notices, messages waiting for the main session and shutdown. Agent notices for the main session waiting on another branch count too. Mail waiting for an explicit agent resume doesn’t keep the session busy. A `cleanup_error` alone doesn’t keep a session busy.
- **`visibleCount`** is the number of jobs to display, including finished jobs with pending notices. It’s zero when Pi’s activity panel already shows them.
- **`continuing`** is true from an accepted `compact` request until its `session:continuation` event or shutdown.

**A callback alone can receive several replies.** Every session on the bus with the relevant extension answers `system:policy` or the callback form of `agents:status`. The latter returns `{ running, busy }` without a session ID.

`system:policy` returns System’s general instructions and the paths to Pi’s documentation. It doesn’t include tool descriptions, your instructions or project instructions, and it replies even when a custom prompt is in use.

### Keeping an extension out of subagents

To keep Pi from loading a user extension in child sessions, answer Bitter Pi’s `bitter-pi:children:root-only` request. The exclusion applies to all sessions on that bus. See [Root-only extensions](agents.md#root-only-extensions) for the file rules. In an embedded app, choose the [child factories](sdk.md#agents-and-jobs) instead.

## Subagents and shared buses

To see every launch in a team, subscribe in the main session. Each main session, subagent and JavaScript job normally has its own bus:

- **Agent and job events** go to the main session’s bus, however deeply the work is nested. `sessionId` is the main session’s ID.
- **All other events** stay on the bus of the session where they happened. For example, a subagent’s `history` call isn’t visible to an extension in the main session.

If you embed Pi and give several sessions the same bus, give each session a distinct ID and compare `sessionId` before acting on an event.

## Reloads and shutdown

- Subscribe in the extension factory, as the examples do. **Don’t unsubscribe in `session_shutdown`.** Agents and jobs stopped by a reload or exit can still end after your handler runs. Pi removes the subscriptions once every handler has finished.
- Clear tracked work when the session shuts down. A forced exit, SDK disposal or work that takes too long to stop can leave a start without an end.
- `agents:idle` and `jobs:changed` aren’t sent while a session shuts down.

## Handling failures

Keep listeners short. Pi calls them synchronously, so a slow listener delays the work it’s observing. Pi doesn’t wait for returned promises. If a listener throws or rejects, Pi reports an extension error. The tool and other listeners carry on.

A failed listener for a documented notification won’t fail a JavaScript job. A listener error on another channel or a Pi hook error in the job can fail it.

A notification can’t prevent or change the action it reports. To intercept a tool call, use Pi’s own `tool_call` event. For the start, end and errors of every tool call, use `tool_execution_start` and `tool_execution_end`.

Ignore fields and values you don’t recognize, because later versions can add more.

## Privacy

Notifications contain IDs, counts, states and exit details. They never contain prompts, messages, agent names, job labels, commands, output, file paths, URLs, stored keys or error text. IDs can still link events to a saved session, so take care when sending them elsewhere.

Pi delivers these events only to extensions in the same process. Bitter Pi doesn’t log them or send them over the network. Extensions run with your full permissions, so the bus isn’t a security boundary. `system:policy` is a request, not a notification, and its reply contains local paths to Pi’s documentation.

## Internal channels

Other `bitter-pi:` names, including `processes`, `history`, `activity:v1` and `checkpoints:retained`, connect Bitter Pi’s own extensions. So do the custom message types `bitter-pi:mail` and `bitter-pi:compact`. They can change or disappear in any release.
