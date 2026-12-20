# Changelog

## [1.1.0]

The new [Browser](docs/browser.md) extension is experimental. It connects Pi to a Chromium-based browser you already use. It accepts Chrome DevTools Protocol commands, returns screenshots and can write full results and live events to local files. The browser extension and native host work without Pi.

Installing Bitter Pi doesn’t grant access. The **Bitter Browser** toolbar switch controls when programs running as your user can debug your signed-in browser. [Setup and permissions](docs/browser.md#access-and-privacy) explain what that allows.

If you use the standalone Bitter Browser Pi package, [switch to the bundled extension](docs/browser.md#upgrading-from-the-standalone-pi-package) before reloading. Loading both registers the same tool twice.

With Code Mode enabled, Pi lists `browser` by name and loads its description on request. The [first input](benchmarks/README.md#request-size-and-cache-reuse) still has 15 tool declarations. System now describes how scripts can filter results before returning them. The [Browser benchmark](benchmarks/README.md#browser) compares raw results, summaries and files.

## [1.0.3]

While an agent or job is set to notify the idle main session, [prompt cache warming](docs/coordination.md#prompt-cache-warming) uses Pi’s active-turn savings estimate. Pi’s model eligibility rules, cache settings and idle time limit still apply.

## [1.0.2]

Pi describes the tools available to each agent, including when you install extensions separately or restrict a subagent’s tools. An agent with a shared conversation snapshot can tell it has access. An agent without one no longer sees that option.

The tool descriptions explain what a process accepts, what a timeout leaves running and why a `ready` result doesn’t necessarily mean the work succeeded. Tool names, arguments and defaults are unchanged.

With all eight extensions enabled, the system prompt measured 592 tokens, down from 658. The more detailed tool definitions brought the complete first input from 3,642 to 3,730 tokens. These are [estimates](benchmarks/README.md#request-size-and-cache-reuse) for Pi 1.10.0 with Code Mode enabled.

## [1.0.1]

Fixed a Jobs status bug that could block automatic restarts and reloads for the rest of a session. A finished job with `cleanup_error` no longer keeps the session busy once all work and message delivery have finished. The result and the warning in `/jobs` remain available.

## [1.0.0]

Agents and Jobs share a common interface for messaging, result collection and cancellation. If your scripts or profiles use the old tool names, see [Updating scripts and profiles](#updating-scripts-and-profiles).

### Agents and jobs

`agent_run` takes an assignment and a profile. `job_run` takes a Bash command or a JavaScript program. Both return an ID immediately. Once a task starts, the same [four tools](docs/coordination.md) work with either kind of ID. This lets a single `wait` call collect results from a mix of agents and jobs.

- `processes()` lists live peers, their parent IDs and the caller’s saved results in a searchable JSONL file.
- `send` delivers messages between agents and JavaScript jobs. It also writes to Bash jobs started with `stdin: true`.
- `wait` receives the next message, waits for a specific sender or collects task results. Use `mode: "any"` to return as soon as one task finishes.
- `stop` cancels a running task and its descendants. On finished work it withdraws only the pending notice.

### Updating scripts and profiles

Use IDs for follow-ups. Names are display labels and can repeat. The model can make these calls directly or through `tools` in Code Mode.

| In 0.11 | In 1.0 |
| --- | --- |
| `agent` | `agent_run`, including `agent_run({ resume: id, prompt, description })` |
| `agent_result({})`, `job_list({})` | `processes()` returns `{ self, path, count }`. The file has one JSON object per line. |
| `agent_result` or `job_read` by ID | `wait({ completionOf: id })`. Add `timeout_ms: 0` for an immediate check. Read `outputFile` for a full job log. |
| Wait for any answer | `wait({ completionOf: ids, mode: "any" })`. Remove finished IDs before repeating. |
| `agent_steer` | `send({ to: id, input: message })` |
| `agent_stop`, `job_cancel` | `stop({ id })` |
| `job_watch`, `wakeOnExit` | Choose `notify` at launch. It defaults to true for agents and false for jobs. There’s no mid-run toggle. |
| `agent_history`, `parent_history` | `history({ id })` for a delegate or a shared parent snapshot. Use `history()` for the current branch. |

- Remove `run_in_background` from calls. Pi ignores this option in profiles and `backgroundByDefault` in `subagents.json`. It treats `widgetMode: "background"` as `"all"`.
- An agent keeps its ID on resume. Use `invocation` to tell its runs apart.
- Use `wait({ messageFrom: id })` for messages. Messages don’t interrupt `wait({ completionOf: id })`. Esc interrupts the wait without stopping the task.
- Collecting a result withdraws its pending notice. So does calling `stop` on finished work. Reading `processes()` doesn’t affect delivery.
- Check tool lists, `--exclude-tools` and [profile exclusions](docs/agents.md#tools-and-delegation). Shared exclusions affect agents and jobs alike. For instance, excluding `agent_result` also excludes `processes` and `wait` for jobs.

### Performance

With all eight extensions enabled, Pi sent 15 tool definitions instead of 19. The [first request](benchmarks/README.md#comparing-versions) used an estimated 3,642 tokens, down from 4,488 (18.9% fewer). Starting a fresh SDK session with an empty cache took 830 ms, compared with 743 ms on 0.11.0.

With 100,000 messages and [one idle subagent](benchmarks/README.md#one-idle-subagent), median turn latency fell from 262 and 256 ms in two runs to 61 and 65 ms. Timings exclude model and network latency.

## Earlier releases

| Version | Highlights |
| --- | --- |
| [0.11.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.11.0) | Searchable agent results and job listings, saved runs in `/agents`, duration formatting and separate subagent usage totals. Restricted custom compaction instructions to `/compact`. |
| [0.10.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.10.0) | JavaScript jobs with Pi tools, MCP, sleep and completion notices. Added worker capacity for running programs and support for `PI_CODEMODE_MAX_WORKERS` overrides. |
| [0.9.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.9.0) | Added the System extension and preserved the History reminder across repeated native OpenAI and Codex compactions. |
| [0.8.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.8.0) | Added Session, subagent usage reporting, Markdown profiles and conversation and output viewers. Shortened tool names and deferred checkpoint creation until compaction. |
| [0.7.3](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.3) | Fixed avoidable prompt-cache misses during native Claude compaction ([#1](https://github.com/zenworr/bitter-pi/issues/1)). |
| [0.7.2](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.2) | Clarified delegation, shared conversations, notification delivery and output cursors. |
| [0.7.1](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.1) | Reused rendered job cards and agent notifications until their content or width changed. |
| [0.7.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.0) | Handled changed tools and recovered rejected checkpoints without rewriting signed blocks. |
| [0.6.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.6.0) | Combined job and agent activity above the editor and added incremental output reads. |
| [0.5.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.5.0) | Showed elapsed time, token use and tool counts for each active agent. |
| [0.4.2](https://github.com/zenworr/bitter-pi/releases/tag/v0.4.2) | Moved tool names to `/agents` and used one clock for active timers. |
| [0.4.1](https://github.com/zenworr/bitter-pi/releases/tag/v0.4.1) | Compared answers with and without a History reminder and tested longer handoffs. |
| [0.4.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.4.0) | Introduced exact model IDs, simplified profiles and removed Receipts. |
| [0.3.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.3.0) | Added Code Mode timing reports and bounded the in-memory tail of job logs. |
| [0.2.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.2.0) | Delivered job notifications between tool calls and added expandable agent notices. |
| [0.1.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.1.0) | First release of History, Checkpoints, Agents, Jobs, Archive and Store. |
