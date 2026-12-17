# Bitter Pi

**Give the model capabilities, not strategies.**

Bitter Pi takes its cue from the Bitter Lesson. As models improve, access to computation, time, evidence and state should matter more than our guesses about how to use them. Prefer original records to inferred relevance, ordinary code to fixed workflows, explicit permissions to hidden decisions, and no extra model calls for orchestration. Measure what unused tools cost. Delete what better models make unnecessary.

One Git package, seven independent [Pi](https://pi.dev) extensions. Requires Pi 1.10+, Node.js 24+ and Git. No build step or external npm runtime dependencies.

## Install

Already using a standalone extension? [Migrate first](docs/migration.md) to avoid registering it twice.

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
- **Checkpoints** (`checkpoints`) changes what the model carries forward. Pi decides when to compact. `/compact` requests it now; `/compact <instructions>` requests a text summary. Supported OpenAI, Codex and Anthropic models can use native checkpoints. **Background compaction, handoffs and [checkpoint recovery](docs/migration.md) consume provider quota.** If the original checkpoint is unusable, recovery may summarize earlier branch messages and tool results with the selected model. History works without Checkpoints and vice versa.
- **Archive** (`archive`) spans projects. `archive({})` returns a JSONL path and row count for user and assistant text from Pi, Codex, Claude Code and OpenCode. Pass a row’s `session` value for local tool details. The path expires at run end; the local text cache persists. Excerpts sent to a model reach its provider. [Exclude sources or sessions before sharing](docs/migration.md#archive-privacy-and-sync).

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

`job_watch` wakes once on job exit or a change in a polled tool result. A busy agent gets evidence after its current tools finish, before the next model request; an idle agent starts a turn. A wake cannot interrupt an in-flight model request or tool. In the interactive UI, an unsent editor draft delays an idle wake until the editor is clear. Aborting a run pauses automatic delivery; `/jobs retry` retries pending evidence.

`job_read({ id })` returns a bounded job tail or watch evidence. Optional views:

- `view: "status"` skips the output and evidence entirely. For jobs it includes the number of bytes produced, even while running.
- `view: "new"` returns a job's new output since the previous such read, starting at byte zero. All callers share one position per job. A blank string means no new complete text. The same tail limit applies: check `truncated` and the file reference if you need the full output.
- For independent readers use an explicit byte `cursor` instead of a view. Default reads, explicit cursors and status checks never move the shared position. Reading never suppresses a pending wake. Tool watches cannot wait or advance a cursor.

Reattaching to a job reuses its exit watch and deadline. Without a filter, the **entire** result is compared to the first sample, including changing timings. A jq filter wakes on its first non-null output (including `false` or `0`); tool errors wake directly.

In the terminal, `/jobs` and `/jobs status` open the inspector. Enter opens output or evidence. Use ↑↓ to scroll, ←→ to pan, `f` to follow or pause, `i` for files and IDs, `w` to switch between a job and its exit watch, and `x` to stop or cancel with confirmation. Esc goes back. `job_cancel` takes a watch ID to cancel just the wake, or a job ID to stop the process group. Navigation, reload and shutdown clear work and files.

Above the editor, ▶ marks a running job, ◉ a standalone watch and ! a delivery problem. A linked exit watch appears on the job row. Labels, intervals, deadlines and elapsed times fit the available columns. Expand direct tool cards for arguments and bounded output previews. A countdown is time until a limit, not a completion estimate. Pending waits use existing redraws; completed cards are snapshots. Pi renders calls inside Code Mode. The activity area uses 2, 4, 6 or 8 rows at terminal heights under 15, 15–24, 25–39 or 40+ respectively, including any overflow line.

Jobs run Bash with Pi’s process environment, not the interactive Bash tool’s shell configuration or command prefix. Output previews are bounded; full logs use temporary storage until cleanup. Jobs require POSIX process groups (Linux or macOS, not native Windows). Normal process exit stops live groups, but forced termination can leave processes or files behind. Only explicit watch filters require `jq`.

## Session (`session`)

- `session({})` reads the current model, effort, time, context, compaction count and last compaction, plus recorded usage. Call directly or in Code Mode. Context usage may be unknown after compaction. Automatic compaction triggers **above** the threshold, not at it.
- `compact({})` requests Pi's normal compaction. Call it alone, directly, not inside Code Mode. Optional `instructions` select text summarization with Checkpoints. Pi resumes once on success or failure, not after cancellation or if a new turn supersedes the request. An internal command (`/bitter-session-continue`) checks for intervening work before delivering the result as a custom message, not user input. It does nothing without a pending continuation.

`lastInference` is the latest assistant response on this branch. `sinceInput` starts after its last user-role message (including extension-generated user input). `session` includes abandoned branches. Usage totals separate direct charges from any recorded subagent charges. They reflect available records, not subscription billing: zero recorded cost doesn't imply free inference. Timestamps on delegated charges reflect completion time. Unavailable values are null.

## Store (`store`)

In Code Mode (`pi --tools +codemode`), `await tools.store_keys({})` lists committed keys and character counts on this branch. Use Pi's `load(key)` to read a value.

## Source layout

Use `.ts` for Pi entry points and extension code by default. There are two exceptions, both checked by the same strict TypeScript configuration (`checkJs`):

- `.mjs` runs directly in Node outside the Pi loader: Archive's worker and export code, and the Jobs `jq` worker.
- `.cjs` runs the synchronous Jobs implementation and presentation helpers without a TypeScript transform at startup. [Jobs](extensions/jobs.ts) and the [view adapter](src/shared/activity.ts) refresh their own modules on reload and use Pi's TUI, including on bare Git installs.

For loader changes, test a [helper-only update and reload](test/reload/update.test.mjs) and compare cold startup **plus first use**, not just import time.

## Verification

Run `npm ci --ignore-scripts`, then `npm run check` for type checks, tests and offline evaluation. `npm run bench` compares a fresh Pi and a restored long session with and without the suite. See [benchmarks](benchmarks/README.md) and [synthetic model evaluations](evals/README.md). Live model requests are opt-in.

[Migration and rollback](docs/migration.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

The Agents extension builds on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents). [Upstream MIT notice](licenses/pi-subagents.txt).
