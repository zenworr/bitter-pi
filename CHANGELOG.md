# Changelog

## [1.0.1]

A finished job could block automatic restarts and reloads for the rest of the session if Pi couldn’t confirm cleanup. Jobs now reports the session as idle once work and message delivery have finished.

The job keeps its `cleanup_error` result and `/jobs` still shows a warning. Check the host for leftover processes if you see one.

## [1.0.0]

You can ask Pi to run your tests and get a second opinion on a patch at the same time. If a test fails halfway through the review, Pi can send the failure straight to the reviewer. You can follow both tasks in `/jobs` and `/agents`.

**If you use tool names in a script, profile or launch command, [update them for 1.0](#updating-scripts-and-profiles).** If you use Pi through the chat, you can ask for what you want in plain language.

### Running a command and asking for help

If you know which test to run, Pi can start `npm test` with `job_run`. If you want someone to investigate why a customer got charged twice, Pi can describe the problem to another model with `agent_run`.

Both tools return an ID right away. That leaves Pi free to decide when it needs the answer. In Code Mode, where Pi calls tools from JavaScript, it can start a review and wait for it in one script. Or it can wait for whichever finishes first, the review or the tests.

Once a task starts, Pi uses the same four tools for agents and jobs:

| Tool | Example |
| --- | --- |
| `processes()` | Find the earlier test run and its log, even after hundreds of other runs. |
| `send` | Give the reviewer a failing test case, or write a line to a running command. |
| `wait` | Listen for a question, collect both results or take whichever finishes first. |
| `stop` | Cancel a review and the work it started without interrupting an independent test run. |

Why share the controls? Suppose the tests fail first. Pi can send the failure to the reviewer, start a narrower test and wait for that result alongside the same review. We don’t need a special tool or setting for that sequence.

### A few requests to try

> That test only fails occasionally. Run it up to 20 times and bring me the first failure.

Pi can write one shell loop and ask for a notice when it ends. The model doesn’t have to check after every run. If Pi has already finished replying, the notice can wake it up to read the log.

> Ask the reviewer whether we still need the old settings file. If so, have it point me to a caller.

Pi can message a reviewer that’s still working or resume a finished review. The reviewer keeps its conversation. If the answer depends on what you originally asked for, Pi can [share a snapshot](docs/agents.md#instructions-and-conversation-access) when it starts the review.

> Did the build already fail this way before we changed anything?

Pi can [look up the original run](docs/jobs.md#finding-jobs) and compare the logs. If a subagent ran the command, Pi can also open its [transcript](docs/context.md#history) and check what it actually ran.

### Updating scripts and profiles

Use IDs for follow-ups. Names are display labels and can repeat. The following calls are available directly and through `tools` in Code Mode.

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
- To receive a question before a review ends, use `wait({ messageFrom: id })`. A [completion wait](docs/agents.md#reading-a-wait-result) won’t stop for questions. Esc interrupts the wait and leaves the work running.
- Collecting a result withdraws its pending notice. So does calling `stop` on finished work. Reading `processes()` doesn’t affect delivery.
- Check tool lists, `--exclude-tools` and [profile exclusions](docs/agents.md#tools-and-delegation). Shared exclusions affect agents and jobs alike. For instance, excluding `agent_result` also excludes `processes` and `wait` for jobs.

### Performance

With all eight extensions enabled, Pi sent 15 tool definitions instead of 19. The [first request](benchmarks/README.md#comparing-versions) used an estimated 3,642 tokens, down from 4,488 (18.9% fewer). Starting a fresh SDK session with an empty cache took 830 ms, compared with 743 ms on 0.11.0.

We also timed the main conversation while a [subagent waited for a reply](benchmarks/README.md#one-quiet-worker). In a session with 100,000 messages, short turns took a median of 61 and 65 ms in two runs, compared with 262 and 256 ms on 0.11.0. We used scripted replies to measure local work without network or model latency.

## [0.11.0]

[Agent answers and job listings](https://github.com/zenworr/bitter-pi/releases/tag/v0.11.0) became searchable files. The `/agents` menu included saved reviews, and the terminal showed elapsed time in days, hours, minutes and seconds. Session separated direct usage from delegated work. Only the user could give instructions for a compaction summary.

## [0.10.0]

[JavaScript jobs](https://github.com/zenworr/bitter-pi/releases/tag/v0.10.0) could call Pi tools and connected services, sleep between checks and report back when finished. Jobs could outlive their creator. Pi allowed extra Code Mode workers for running programs and respected an explicit `PI_CODEMODE_MAX_WORKERS` limit.

## [0.9.0]

The [System extension](https://github.com/zenworr/bitter-pi/releases/tag/v0.9.0) let the model choose how to use the available tools. Explicit prompts still took precedence. OpenAI and Codex kept the same History reminder across repeated native compactions.

## [0.8.0]

[Session](https://github.com/zenworr/bitter-pi/releases/tag/v0.8.0) gave the model access to context and usage totals and let it request compaction. Agents reported usage to Pi by default. The release also introduced shorter tool names, local Markdown profiles and conversation and output viewers in `/agents` and `/jobs`. Checkpoints began waiting for Pi to request compaction instead of preparing checkpoints in advance.

### Earlier releases

| Version | Highlights |
| --- | --- |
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
