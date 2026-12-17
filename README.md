# Bitter Pi

**Give the model capabilities, not strategies.**

Bitter Pi takes its cue from the Bitter Lesson. As models improve, access to computation, time, evidence and state should matter more than our guesses about how to use them. Prefer original records to inferred relevance, ordinary code to fixed workflows, explicit permissions to hidden decisions, and no extra model calls for orchestration. Measure what unused tools cost. Delete what better models make unnecessary.

One Git package, seven independent [Pi](https://pi.dev) extensions. Requires Pi 1.10+, Node.js 24+ and Git. No build step or external npm runtime dependencies.

## Install

```bash
pi install git:github.com/zenworr/bitter-pi
# Or, for this project only:
pi install --local git:github.com/zenworr/bitter-pi
```

Either command enables **all seven**, including cross-project Archive and provider-backed Checkpoints. For just History and Jobs, add this package object **instead** to `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`, then start Pi:

```json
{
  "packages": [
    {
      "source": "git:github.com/zenworr/bitter-pi",
      "extensions": ["extensions/history.ts", "extensions/jobs.ts"]
    }
  ]
}
```

Use plain `extensions/<name>.ts` paths. **A `+path` alone still loads everything.** Omit `extensions` for all or use `[]` for none.

## History, Checkpoints and Archive

- **History** (`history`) reads the current branch. `history({})` returns `{path, count}` for read-only JSONL, oldest first, including messages, tool arguments and results from before compaction. Read it in the same run (same script in Code Mode).
- **Checkpoints** (`checkpoints`) changes what the model carries forward. Pi decides when to compact. `/compact` requests it now; `/compact <instructions>` requests a text summary. Supported OpenAI, Codex and Anthropic models can use native checkpoints. **Native requests run only when Pi compacts.** Switching away from an encrypted checkpoint can require a text handoff from the original provider, API, base URL and model. Keep that route available. A rejected checkpoint can retry once with existing text. Without a usable handoff, Pi stops rather than reconstructing earlier history. Claude Code requires a [provider supporting signed compaction](https://github.com/zenworr/pi-claude-code).
- **Archive** (`archive`) spans projects. `archive({})` returns a JSONL path and row count for user and assistant text from Pi, Codex, Claude Code and OpenCode. Pass a row’s `session` value for local tool details. The path expires at run end; the local text cache persists. Excerpts sent to a model reach its provider. [Review exclusions and snapshot privacy](docs/archive.md).

## Agents (`agents`)

Open `/agents` to manage runs and view [profiles and settings](docs/agents.md). With no profile files, Agents provides `general-purpose`. Otherwise use one of your profile names. In `~/.pi/agent/agents/` or `.pi/agents/`, Markdown frontmatter can pin `model: provider/id` or allow `model: [provider/id, provider/other]` (first is default).

```js
// Code Mode (pi --tools +codemode). Set run_in_background: false for an inline result.
const { id } = await tools.agent({
  subagent_type: "general-purpose", description: "Find callers", prompt: "Where is parseConfig called?"
})
return await tools.agent_result({ agent_id: id, wait: true, timeout_ms: 5000 })
```

Top-level agents default to background. Agents share a live activity area above the editor with Jobs; `/agents` opens full details. A timeout ends the wait, not the agent. Direct waits leave Code Mode workers free. Use `agent_steer` to redirect, `agent_stop` to cancel, or `agent` with `resume` to continue a finished run. `agent_history({agent_id})` reads its conversation.

## Jobs (`jobs`)

```js
const { id } = await tools.job_run({ command: "npm test", label: "Run tests" })
return await tools.job_read({ id, view: "status", waitSeconds: 5 })
```

Each job has one ID. Set `wakeOnExit: true` at launch or use `job_watch({ id, enabled: true })` later, even after exit. Disable it with `enabled: false` without stopping the command. A sent notification cannot be repeated. `job_cancel({ id })` stops the process group and cancels an unsent notification.

An exit notification includes status and a short output tail (up to 4 KiB per JSON line and 50 KiB or 128 jobs per batch). A busy session receives it after current tools finish, before the next request. An idle session starts a turn unless an editor draft or dialog blocks delivery. A wake cannot interrupt an in-flight model request or tool. Aborting pauses automatic delivery; `/jobs retry` retries pending notifications.

- `job_read({ id })` returns status and a bounded tail. Use `view: "status"` for metadata only. Pass the previous byte `cursor` for incremental output. Each reader owns its offset; check `truncated` and `outputFile` if a read falls behind. Reading never suppresses a wake.
- `waitSeconds` limits a read's wait, not the process. `timeoutSeconds` at launch stops the job.
- `job_list({})` includes live jobs and pending notifications. `includeFinished: true` also lists up to 128 retained finished jobs. Pass `next` as `after` for another page.

Open `/jobs` to inspect output. Enter opens a job; ↑↓ scroll, ←→ pan, `f` follows or pauses, `i` shows paths, `w` toggles the wake and `x` stops with confirmation. Esc goes back. Outside the TUI, `/jobs` shows an activity summary. The shared roster uses at most 2, 4, 6 or 8 rows at terminal heights under 15, 15–24, 25–39 or 40+. Countdown times are limits, not completion estimates.

Jobs use Bash with Pi’s process environment, not the interactive Bash tool’s shell configuration or command prefix. Jobs require POSIX process groups. Full logs live in temporary storage. Navigation, reload and shutdown clear jobs and logs. Normal exit stops live process groups, but forced termination can leave processes or files behind.

For integrations, emit `bitter-pi:jobs:status` with `{ sessionId, respond }` for a synchronous `{ sessionId, busy, visibleCount }` reply, or listen to `bitter-pi:jobs:changed`. The count is zero while the roster handles display. Use `busy` for maintenance; no reply is not confirmation of idleness.

## Session (`session`)

- `session({})` reads the current model, effort, time, context, compaction count and last compaction, plus recorded usage. Call directly or in Code Mode. Context usage may be unknown after compaction. Automatic compaction triggers **above** the threshold, not at it.
- `compact({})` requests Pi's normal compaction. Call it alone, directly, not inside Code Mode. Optional `instructions` select text summarization with Checkpoints. Pi resumes once on success or failure, not after cancellation or if a new turn supersedes the request. An internal command (`/bitter-session-continue`) checks for intervening work before delivering the result as a custom message, not user input. It does nothing without a pending continuation.

`lastInference` is the latest assistant response on this branch. `sinceInput` starts after its last user-role message (including extension-generated user input). `session` includes abandoned branches. Usage totals separate direct charges from any recorded subagent charges. They reflect available records, not subscription billing: zero recorded cost doesn't imply free inference. Timestamps on delegated charges reflect completion time. Unavailable values are null.

## Store (`store`)

In Code Mode (`pi --tools +codemode`), `await tools.store_keys({})` lists committed keys and character counts on this branch. Use Pi's `load(key)` to read a value.

## Source layout

Use `.ts` for Pi entry points and extension code by default. There are two exceptions, both checked by the same strict TypeScript configuration (`checkJs`):

- `.mjs` runs directly in Node outside the Pi loader: Archive’s worker, its standalone export and shared transcript projection.
- `.cjs` runs the synchronous Jobs implementation and presentation helpers without a TypeScript transform at startup. [Jobs](extensions/jobs.ts) and the [view adapter](src/shared/activity.ts) refresh their own modules on reload and use Pi's TUI, including on bare Git installs.

For loader changes, test a [helper-only update and reload](test/reload/update.test.mjs) and compare cold startup **plus first use**, not just import time.

## Verification

Run `npm ci --ignore-scripts`, then `npm run check` for type checks, tests and offline evaluation. `npm run bench` compares a fresh Pi and a restored long session with and without the suite. See [benchmarks](benchmarks/README.md) and [synthetic model evaluations](evals/README.md). Live model requests are opt-in.

[Changelog](CHANGELOG.md) · [MIT](LICENSE)

The Agents extension builds on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). [Upstream MIT notice](licenses/pi-subagents.txt).
