# Extension events

Bitter Pi’s extensions announce what they’re doing on Pi’s event bus, `pi.events`. Your own extension can use this to show background activity, react when a subagent fails or follow a reply across compaction. You don’t need to import Bitter Pi.

- [Show a warning when a subagent fails](#quick-start)
- [Check whether anything is still running](#checking-for-activity)
- [Notifications](#notifications) and [requests](#requests): the full reference
- [Calling tools from another extension](#calling-tools-from-another-extension)

## Quick start

This extension shows a warning whenever a subagent fails. Save it as `~/.pi/agent/extensions/agent-failures.ts`:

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

Run `/reload` to load it. Reloading stops agents and jobs and clears job logs, so let them finish first.

## Checking for activity

Pi doesn’t replay earlier events, so an extension that only counts starts and finishes can miss work that was already underway. Instead, ask for the current status and ask again whenever something changes. This one shows “Background work” in the status bar:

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

It uses both parts of the API. You subscribe to [notifications](#notifications) with `pi.events.on`. To [ask a question](#requests), you emit a request with a `respond` callback, and Bitter Pi calls it before `emit` returns. If nothing answers, the extension isn’t loaded, and the example treats that as inactive.

`busy` doesn’t cover the main conversation or a pending `compact` request. Before maintenance such as a reload, also check that `ctx.isIdle()` is true and that `session:status` doesn’t report `continuing: true`.

## Notifications

Use the full name from this table with `pi.events.on`. The sections below leave out the `bitter-pi:` prefix. Only loaded extensions send events. Every notification includes `sessionId`. Compare it with the session you’re tracking, especially if several sessions [share a bus](#subagents-and-shared-buses).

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
| [`bitter-pi:workflow:start`](#following-work-across-runs) | Work may continue after the current run settles | `id` |
| [`bitter-pi:workflow:end`](#following-work-across-runs) | The next run has taken over or the wait is over | `id` |
| [`bitter-pi:session:continuation`](#compaction-and-checkpoints) | A `compact` request finishes or is dropped | `outcome` |
| [`bitter-pi:checkpoints:changed`](#compaction-and-checkpoints) | A checkpoint or its readable summary is saved | `id`, `state` |
| [`bitter-pi:browser:connection`](#browser) | The browser connection opens or closes | `connected`, `reason?` |
| [`bitter-pi:computer:used`](#computer) | A `computer` call finishes | `action`, `outcome` |
| [`bitter-pi:system:prepared`](#system) | System’s decision about the prompt changes | `policy` |

### Agents

Each accepted launch or resume sends one `agents:start`, with `state: "queued"` or `"running"`. A queued agent doesn’t send another when it begins, and rejected launches send nothing.

Each run also sends one `agents:end`, with `state: "completed"`, `"error"` or `"stopped"`. It comes after Pi posts any completion notice or the caller collects the result. Cancelling a queued run sends one too. **An error ends that run, not the [work it delegated](agents.md#when-an-agent-fails).** Its workers can finish after the parent resumes.

**To match an end to a start**, use `id` and `invocation` while the run is live. A resume keeps the `id` and increments `invocation`. Don’t use the pair as a permanent key: resuming the same agent on two branches can produce the same number twice.

**To follow a team**, use `parentId`. It identifies the main session, job or agent that launched the run. If that was an agent, `parentInvocation` identifies its run at launch. Both events carry the same values even if the parent resumes in between. The main session gets events for nested agents and agents launched by JavaScript jobs too.

**`agents:idle`** means no agents are queued, running or cleaning up after cancellation. If completion notices are still pending, it fires again when the last one clears. It doesn’t cover jobs, so [check for other activity](#checking-for-activity) before you reload.

### Jobs

Each accepted job sends one `jobs:start`, with `kind: "bash"` or `"javascript"`. Jobs started by agents and other jobs count too. Rejected launches send nothing. A job can finish after its parent.

`jobs:end` reports the result once, even if the completion notice is pending. Check `reason` before you interpret `exitCode` or `signal`. Both fields are always present but can be `null`, and always are for JavaScript.

| `reason` | Meaning |
| --- | --- |
| `exit` | Bash exited. Check `exitCode`; it can be nonzero. |
| `signal` | A signal ended Bash. |
| `completed`, `script_error` | The JavaScript program completed or execution failed, including in an extension hook. |
| `cancelled`, `timeout` | The job was stopped or reached its deadline. |
| `start_error` | The job couldn’t start. |
| `cleanup_error` | Pi couldn’t confirm cleanup of the Bash process group or JavaScript session. |

`jobs:changed` is for refreshing a display. It carries the same fields as [`jobs:status`](#requests). Pi can combine several changes into one update or send identical updates in a row.

### Exports and listings

These fire once for each successful call, just before the tool returns. Failed and cancelled calls send nothing.

| Channel | `source` | `count` |
| --- | --- | --- |
| `archive:exported` | `index` for all conversations, `session` for a single one | Rows in the export |
| `history:exported` | `current` for the current branch, `agent` when the call specified an `id` | Rows in the export |
| `store:listed` | None | Keys saved on the current branch |

`store:listed` reports a listing, not a change. Saving or loading a value sends nothing.

### Following work across runs

If you show a “Done” notification, don’t send it between an agent’s `compact` call and its next reply. Pi can report `agent_settled` while Session is still preparing the next run.

Listen for `workflow:start` and `workflow:end` from session startup. Both carry `{ sessionId, id }`. For each session, add the opaque string `id` to a set on start and remove it on end. **An end releases the wait. It doesn’t mean the agent has finished or succeeded.** Check for completion on both `agent_settled` and `workflow:end`: the agent must have settled since its last `agent_start` and the set must be empty. Clear the set on `session_shutdown` or SDK disposal. Session drops outstanding workflows without sending an end when it shuts down.

Session sends a start as soon as it accepts `compact`, before `agent_end`. It sends the matching end once the resumed turn takes over or the request is cancelled or replaced. Each accepted request gets a new ID. Rejected calls, `/compact` and automatic compaction alone don’t start workflows. Events aren’t replayed. If you subscribe late, use [`session:status`](#requests) to check for a pending `compact` request.

### Compaction and checkpoints

**When the agent calls [`compact`](context.md#compaction)**, listen for `session:continuation`. For `/compact` and automatic compaction, use Pi’s own `session_compact` instead.

| `outcome` | What happened |
| --- | --- |
| `success`, `error` | Pi resumes the conversation with the result of the compaction attempt. |
| `cancelled` | Pi won’t start a separate continuation. The user or another extension may have cancelled compaction, the user may have switched branches or sessions, or queued input may have replaced the continuation. |

**`cancelled` doesn’t mean the summary failed.** If input is already queued, Pi can deliver it first and still compact at the end of the run. Switching sessions during compaction can leave you without a final event, so stop tracking the request on `session_shutdown` too.

For a completion notification, [follow the workflow](#following-work-across-runs). After a cancellation there may be no second `agent_settled`. Don’t rely on `ctx.isIdle()` alone: it can still be false when `cancelled` arrives.

**`checkpoints:changed`** has two states. `saved` means Pi committed a native [checkpoint](context.md#checkpoints). `summarized` means it saved a readable summary of an encrypted OpenAI checkpoint, which takes a separate model request. Ordinary Pi summaries and failed or cancelled attempts send nothing.

To identify a saved checkpoint, use the `id` from this event. Pi’s `session_compact` finds the first entry with matching summary text, and encrypted checkpoints share a placeholder, so `compactionEntry.id` can point to an earlier one.

### Browser

`browser:connection` tells you whether Pi is connected to the Bitter Browser helper, not whether a command succeeded. Failed connection attempts send nothing. When `connected` is false, check `reason`:

- `ended`: Pi closed the connection at run end, before end-of-run compaction, on cancellation or when the session closed. A provider retry alone doesn’t close it.
- `lost`: The connection dropped unexpectedly. The next command can reconnect in the same run.

### Computer

`computer:used` fires once for each `computer` call, after it settles and before the tool returns. Arguments that Pi rejects as invalid, unrelated desktop activity, connections and cleanup send nothing.

- `action`: `schema`, `ping`, `capabilities`, `capture`, `input`, `accessibility`, `subscribe` or `unknown`.
- `outcome`: `ok`, `error`, `timeout` or `cancelled`. A timeout doesn’t prove the action had no effect.

The event contains no typed text, coordinates, window titles or screenshots.

### System

`system:prepared` fires on the first run after System loads, then only when its decision changes. `policy` is `apply` when System supplies its prompt, or `skip` when a custom prompt was already set. Another extension can still replace the prompt afterward. To read the actual prompt, use Pi’s `ctx.getSystemPrompt()`.

## Requests

Pass the `sessionId` you’re interested in and a `respond` function, as in the [activity example](#checking-for-activity). **Don’t wait for a missing reply.** The extension may be absent, not yet started or listening for a different session ID.

| Channel | Send | Receive |
| --- | --- | --- |
| `bitter-pi:agents:status` | `{ sessionId, respond }` | `respond({ sessionId, running, busy })` |
| `bitter-pi:jobs:status` | `{ sessionId, respond }` | `respond({ sessionId, running, busy, visibleCount })` |
| `bitter-pi:session:status` | `{ sessionId, respond }` | `respond({ sessionId, continuing })` |
| `bitter-pi:system:policy` | A callback | `callback(policy)` |

- **`running`** means work is executing, queued (agents) or still cleaning up. This includes jobs that are stopping after you moved to another branch.
- **`busy`** also covers pending notices, messages waiting for the main session and shutdown. Agent notices for the main session waiting on another branch count too. Mail waiting for an explicit agent resume doesn’t keep the session busy. Neither does a `cleanup_error` alone.
- **`visibleCount`** is the number of jobs to display, including finished jobs with pending notices. It’s zero when Pi’s activity panel already shows them.
- **`continuing`** is true from an accepted `compact` request until its `session:continuation` event or shutdown.

`system:policy` returns System’s general instructions and the paths to Pi’s documentation, even when a custom prompt is in use. It doesn’t include tool descriptions, the user’s instructions or project instructions.

**A callback on its own can receive several replies.** Every session on the bus with the relevant extension answers `system:policy`. You can also send `agents:status` just a callback, and each session returns `{ running, busy }` without a session ID.

### Keeping an extension out of subagents

To keep Pi from loading a user extension in child sessions, answer Bitter Pi’s `bitter-pi:children:root-only` request. The exclusion applies to all sessions on that bus. See [Root-only extensions](agents.md#root-only-extensions) for an example and the file rules. In a Pi SDK application, choose the [child factories](sdk.md#choose-what-workers-can-use) instead.

## Subagents and shared buses

Each main session, subagent and JavaScript job normally has its own bus:

- **Agent and job events** go to the main session’s bus, however deeply the work is nested. `sessionId` is the main session’s ID. To see every launch in a team, subscribe there.
- **All other events** stay on the bus of the session where they happened. For example, an extension in the main session doesn’t see a subagent’s `history` call.

If your Pi SDK application gives several sessions the same bus, give each session a distinct ID and compare `sessionId` before you act on an event.

## Calling tools from another extension

If your extension calls a Bitter Pi tool with `ctx.executeTool()`, **await the call before your own tool returns, and pass through the caller’s cancellation signal.** Otherwise a call you start in one run can take effect in the next.

For example, a hook can hold up a Browser or Computer call until another run has started. By the time the call reaches its `tool_call` handler, Pi exposes the new run’s signal there, and the original run ending normally doesn’t abort its own. Passing an unrelated signal can also stop an explicit abort from reaching the call.

This isn’t specific to Bitter Pi: nested calls to Pi’s built-in `read` behave the same way. Direct calls aren’t affected. In our tests, Pi’s Code Mode cancelled pending calls when a script ended or was aborted.

## Reloads and shutdown

- Subscribe in the extension factory, as the examples do. **Don’t unsubscribe in `session_shutdown`.** Agents and jobs stopped by a reload or exit can still end after your handler runs. Pi removes the subscriptions once every handler has finished.
- Clear tracked work when the session shuts down. A forced exit, SDK disposal or work that takes too long to stop can leave a start without an end.
- `agents:idle` and `jobs:changed` aren’t sent while a session shuts down.

## Handling failures

**Keep listeners short.** Pi calls them synchronously, so a slow listener delays the work it’s observing. Pi doesn’t wait for returned promises.

If a listener throws or rejects, Pi reports an extension error. The tool and other listeners carry on, and a failed listener for a documented notification won’t fail a JavaScript job. A listener error on another channel, or a Pi hook error in the job, can.

**Notifications can’t prevent or change what they report.** To intercept a tool call, use Pi’s own `tool_call` event. For the start, end and errors of every tool call, use `tool_execution_start` and `tool_execution_end`.

**Ignore fields and values you don’t recognize**, because later versions can add more.

## Privacy

Notifications contain IDs, counts, states and exit details. They never contain prompts, messages, agent names, job labels, commands, output, file paths, URLs, stored keys or error text. IDs can still link events to a saved session, so take care if you send them elsewhere. `system:policy` is a request, not a notification, and its reply contains local paths to Pi’s documentation.

Pi delivers these events only to extensions in the same process. Bitter Pi doesn’t log them or send them over the network. Extensions run with your full permissions, so the bus isn’t a security boundary.

## Internal channels

Other `bitter-pi:` names, including `processes`, `history`, `activity:v1` and `checkpoints:retained`, connect Bitter Pi’s own extensions. So do the custom message types `bitter-pi:mail` and `bitter-pi:compact`. They can change or disappear in any release.
