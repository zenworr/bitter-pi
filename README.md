# Pi Background

Run Bash jobs and wake Pi on results.

```sh
pi install git:github.com/zenworr/pi-background@main
```

Pi 1.9+, Node 24+, Bash. Linux or macOS.

Upgrading? Restart Pi. `intent` and `/background model` are gone; old settings are ignored.

```js
background_run({ command: "npm test", wakeOnExit: true })
background_watch({ tool: "build_status", args: { id: 42 } })
background_list({})
background_read({ id, waitSeconds: 30 }) // Optional: wait up to 30s for job exit outside tool watches.
background_cancel({ id })
```

A watch wakes once on job exit (`jobId`) or a change from the first tool result. Optional `filter` requires jq and wakes on its first non-null output, including `false`.

`/background status` shows activities. `/background retry` retries unconfirmed wakes.

Large results include a file path. Navigation, reload and shutdown stop work and clear files. The current branch retains 128 finished jobs and 1,024 finished watches.

MIT
