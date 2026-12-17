# Jobs

Pi can run Bash commands in the background and optionally start another turn when they finish.

## Inspecting jobs

Open `/jobs` and press Enter on a job to see its output. Use ↑ and ↓ to scroll, ← and → to pan, and Esc to go back.

| Key | Action |
| --- | --- |
| `f` | Follow new output or pause scrolling. |
| `i` | Show details, including the full path to the log. |
| `w` | Turn the exit notification on or off. |
| `x` | Stop the job after confirmation. |

A countdown shows how long the command is allowed to run, not how long it’s likely to take. Outside the terminal UI, `/jobs` prints an activity summary.

## Running a command from Code Mode

```js
const { id } = await tools.job_run({ command: "npm test", label: "Run tests" })
return await tools.job_read({ id, view: "status", waitSeconds: 5 })
```

`waitSeconds` limits the wait for a result. If the tests take longer than five seconds, they keep running. To limit the command’s runtime, set `timeoutSeconds` on `job_run`.

Use the same ID for subsequent calls:

- `job_read({ id })` returns the status and the end of the output. Pass the previous byte `cursor` to read from that point. Each reader keeps its own position. If `truncated` is true, check `outputFile` for the full log.
- `job_watch({ id, enabled: true })` requests an exit notification, even if the command has already finished. Set `enabled: false` to withdraw the request and leave the process alone.
- `job_cancel({ id })` stops the process group and cancels any unsent notification.

`job_list({})` lists running jobs and pending notifications. Set `includeFinished: true` to include up to 128 retained results per page. Pass `next` as `after` to get the next page.

## What happens when a command finishes?

Set `wakeOnExit: true` on `job_run` to request a one-time notification. Reading the output doesn’t cancel it.

If Pi is busy, the notification arrives after the current tools finish and before the next model request. If Pi is idle, the notification can start another turn. A draft in the editor or an open dialog can delay delivery. Aborting pauses automatic delivery; use `/jobs retry` to retry pending notifications.

A notification includes the exit status and the end of the output in one JSON line of up to 4 KiB per job. Pi batches up to 128 jobs or 50 KiB, whichever comes first.

## Process lifetime

Jobs starts Bash with Pi’s process environment. The interactive Bash tool’s shell settings and command prefix don’t apply. Jobs requires POSIX process groups.

Changing branches, reloading Pi or closing the session clears jobs and their temporary logs. A normal exit stops running process groups. A forced exit can leave processes or files behind.

## Integrations

Emit `bitter-pi:jobs:status` with `{ sessionId, respond }` to get a synchronous reply containing `{ sessionId, busy, visibleCount }`. Listen to `bitter-pi:jobs:changed` for updates. The count is zero when the panel already displays the jobs. Only an explicit `busy: false` confirms that Jobs is idle.
