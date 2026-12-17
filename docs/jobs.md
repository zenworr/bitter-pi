# Jobs

Run a command in the background and wait up to five seconds for its status in Code Mode:

```js
const { id } = await tools.job_run({ command: "npm test", label: "Run tests" })
return await tools.job_read({ id, view: "status", waitSeconds: 5 })
```

Each job has one ID. Set `wakeOnExit: true` at launch or use `job_watch({ id, enabled: true })` later, even after exit. Disable it with `enabled: false` without stopping the command. A sent notification cannot be repeated. `job_cancel({ id })` stops the process group and cancels an unsent notification.

An exit notification includes status and a short output tail (up to 4 KiB per JSON line and 50 KiB or 128 jobs per batch). A busy session receives it after current tools finish, before the next request. An idle session starts a turn unless an editor draft or dialog blocks delivery. A wake cannot interrupt an in-flight model request or tool. Aborting pauses automatic delivery; `/jobs retry` retries pending notifications.

- `job_read({ id })` returns status and a bounded tail. Use `view: "status"` for metadata only. Pass the previous byte `cursor` for incremental output. Each reader owns its offset; check `truncated` and `outputFile` if a read falls behind. Reading never suppresses a wake.
- `waitSeconds` limits a read's wait, not the process. `timeoutSeconds` at launch stops the job.
- `job_list({})` includes live jobs and pending notifications. `includeFinished: true` also lists up to 128 retained finished jobs. Pass `next` as `after` for another page.

## Inspecting jobs

Open `/jobs` to inspect output. Enter opens a job; ↑↓ scroll, ←→ pan, `f` follows or pauses, `i` shows paths, `w` toggles the wake and `x` stops with confirmation. Esc goes back. Outside the TUI, `/jobs` shows an activity summary. The shared roster uses at most 2, 4, 6 or 8 rows at terminal heights under 15, 15–24, 25–39 or 40+. Countdown times are limits, not completion estimates.

## Process lifetime

Jobs use Bash with Pi’s process environment, not the interactive Bash tool’s shell configuration or command prefix. Jobs require POSIX process groups. Full logs live in temporary storage. Navigation, reload and shutdown clear jobs and logs. Normal exit stops live process groups, but forced termination can leave processes or files behind.

For integrations, emit `bitter-pi:jobs:status` with `{ sessionId, respond }` for a synchronous `{ sessionId, busy, visibleCount }` reply, or listen to `bitter-pi:jobs:changed`. The count is zero while the roster handles display. Use `busy` for maintenance; no reply is not confirmation of idleness.
