# Pi Background

Run Bash jobs and wake Pi on results.

```sh
pi install git:github.com/zenworr/pi-background@main
```

Pi 1.9+, Node 24+, Bash. Linux or macOS.

```js
background_run({ command: "npm test", wakeOnExit: true })
background_watch({ tool: "build_status", args: { id: 42 } })
background_list({})
background_read({ id })
background_cancel({ id })
```

A watch wakes once on job exit (`jobId`) or a change from the first tool result. Optional `filter` requires jq and wakes on its first non-null output, including `false`.

For judgment, select a model with `/background model` and pass `intent`. The manager has access to tools. No conversation is supplied automatically.

`/background status` shows activities. `/background retry` retries unconfirmed wakes.

Large results include a file path. Navigation, reload and shutdown stop work and clear files. The current branch retains 128 finished jobs and 1,024 finished watches.

MIT
