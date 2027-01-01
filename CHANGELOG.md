# Changelog

## [4.2.1]

- **Agents:** A temporary provider failure could leave a subagent stuck with “Model not found” even after access returned. If Pi knows the model specified by the profile or launch request but doesn’t list it as available, Agents now checks that provider once before accepting or rejecting the model.

## [4.2.0]

- **Session:** Extensions can now [follow work across agent runs](docs/events.md#following-work-across-runs) with `bitter-pi:workflow:start` and `bitter-pi:workflow:end`. A notifier can wait for the agent’s reply instead of announcing completion while `compact` is still running.

## [4.1.0]

- **Agents:** Instructions you send from `/agents` reach the subagent as user input. A script can’t consume them as mail. If the subagent is waiting directly for a result, it can read your correction without stopping the work.
- **Agents and Jobs:** Subagents and JavaScript jobs now use the Pi CLI flags you passed to extensions they load. A tool configured for a remote machine no longer falls back to its local default because the child missed the flag.
- **Browser:** When Pi retries a provider request, the debugger stays connected. Emulation settings and event subscriptions survive the retry. Computer still releases held keys and mouse buttons.
- **History:** Returning to an earlier branch lets you read the worker’s report as it was before a follow-up. After an interrupted run, the original parent session can inspect saved progress in History and `/agents` without resuming the worker.
- **Archive:** Detailed Pi exports now include `visibleParentId` when omitted entries or a message split into several rows would otherwise break the link to the previous visible row on that branch.

## [4.0.0]

### Before upgrading

- **Update Pi first.** Bitter Pi supports the latest stable Pi release. The terminal and Node SDK now use [the same npm package](README.md#installation). In the terminal, run `pi install npm:bitter-pi`. If you already use Git, [switch sources](docs/setup.md#switching-from-git) rather than loading both copies.
- **Check profiles without `tools`.** New agents inherit the caller’s built-ins instead of requesting all seven. [Keep the previous selection](docs/setup.md#upgrading-agent-profiles) for workers that need it.

### Embedding Pi

- [Load individual extensions in a Node application](docs/sdk.md). You can supply agent profiles and skills, choose an archive and desktop per conversation, and run JavaScript jobs. Local Bash jobs, including stdin, require an explicit grant in the SDK.
- To give JavaScript jobs the same `models` setting as Code Mode, use [`createJobCodemode`](docs/sdk.md#agents-and-jobs). Jobs no longer infer model access from tool descriptions.

### Running agents

- Interrupting a print or JSON turn now returns without waiting for delegates. They can keep working until you stop them or close the session. Closing the session can now stop them even after an interruption.
- A display error no longer hides a successful launch. Simultaneous launches and resumes respect the slot limit and keep the correct invocation numbers.
- If a lead fails, its caller can still collect results from surviving workers. A pending usage report no longer gives that caller access to a worker’s already finished answer.

## [3.1.0]

### Delegation and coordination

- Nested agents now see their own identity, working directory and where their answer goes, without repeated instructions addressed to their parent.
- The model sees how conversation sharing differs from project instructions and tool isolation. It also learns before launching a JavaScript job that the job’s subagents stop when the job ends. **The defaults haven’t changed.**
- After a lead fails, its caller can collect results or stop surviving workers, not resume them or read their conversations. The tools now explain that distinction. A premature resume can no longer interrupt the handoff of the team and its unread messages.
- `agent_run` reports a changed profile listing in `profileUpdate`. Resuming a conversation still in memory keeps its original instructions. `wait` now describes the live activity already returned by a status poll.

### Browser and Computer

- Browser stops recording and Computer releases held input before Bitter Pi waits for subagents in print and JSON modes, regardless of extension order. Computer also releases input before Checkpoints starts summarizing.
- When only some accessibility subscriptions succeed, Computer reports what the helper could confirm and keeps the original error and any available event log.
- The model can find the exact Browser and Computer tool descriptions in Code Mode even with a same-named MCP server. The direct tools point to local references for detailed arguments.

[Update Bitter Pi and the helpers you use](docs/setup.md#updating) · [Benchmarks and stress tests](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md)

## [3.0.0]

### Before upgrading

- **A failed agent no longer stops its team.** Workers can keep changing files and incurring charges. Open `/agents` to resume the lead or stop the remaining work. A normal finish still waits for delegates. Quitting Pi still stops them.
- **No default delegation depth limit.** Set `"maxSubagentDepth": 2` in `subagents.json` to keep the 2.x default. Existing limits, profile permissions and the shared slot budget still apply. `maxDepth` can now be `null`.
- **Timed inbox waits in Code Mode can return `event: "interrupted"`** when you steer Pi. The script can return what it already collected. Targeted waits in scripts still run to completion or timeout.

[Check scripts and settings](docs/setup.md#upgrading-from-2x) before [updating](docs/setup.md#updating).

### Following work and recovering from failures

- `/agents` shows the current activity, when Pi last saw progress and unread mail. `processes()` and status polls expose the same activity to the agent supervising the work.
- If a lead fails, its caller can inspect and stop surviving workers until the lead resumes. The lead releases its slot and doesn’t restart automatically. A resume with live workers needs a free slot.
- A warm resume after failure delivers unread messages with their original timestamps and senders. An explicit stop discards unread messages and reports non-delivery to senders whose inboxes are still open. The inbox doesn’t survive a reload or restart.

## [2.0.0]

### Before upgrading

[Check scripts and settings](docs/setup.md#upgrading-from-1x), then [update Bitter Pi and the desktop helpers](docs/setup.md#updating).

- **`agent_run` no longer takes `max_minutes`.** To wait up to 30 seconds, use `wait({ completionOf: id, timeout_ms: 30000 })`. A timeout ends the wait, not the worker. Use `send` or `stop` when needed. Job timeouts are unchanged.
- **Removed `headlessWaitMinutes`.** Print and JSON modes still wait for outstanding agents. Scripts that need a hard deadline must set it outside Pi.
- A Claude Code billing message alone no longer stops the task. Both queued instructions and a text summary after failed native compaction can trigger new requests and charges. Your provider’s spending controls still apply.
- Direct `store_keys` listings over 50 KiB return a JSONL file and row count instead of filling the model’s context. Code Mode still receives the full array.

### Following and steering work

- The live panel and `/agents` show each named agent’s profile. In **Conversation**, tool calls and results share one line. Press Enter to inspect a tool and End to follow the agent again.
- Pi checks for terminal input more often when starting a group of agents. In a long saved conversation, it still groups more starts together to avoid repeatedly scanning the history for the footer. [Measurements](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md#typing-during-a-run)
- Click a ▸ result or notification in fullscreen Pi to open just that row. Launches identify queued agents, waits say what they’re waiting for, and grouped notices name a single failed check when it fits. In `/jobs`, press `i` to check a long job label before stopping it.
- Press Enter to redirect the main agent during a direct `wait`, even when it’s waiting for a particular result or has set a timeout. The work keeps running. Watching `/jobs` or `/agents` no longer holds up the next reply.
- Stopping a task in `/jobs` or `/agents` tells its caller who stopped it. A requested completion notice still arrives once unless the caller collects the result first. You can stop one nested helper and its descendants without stopping its siblings.
- Jobs distinguish rejected input from a failed write that may have delivered some of it.
- `/agents` shows work running on other branches and flags results that still need to be saved. Return to that branch before quitting or reloading. If the last saved record doesn’t establish what happened, Pi reports **Outcome unknown** rather than a stop.

### Delegating and resuming

- `agent_run` describes the shared pool before launch and returns `state`, `freeSlots`, `slotLimit`, `depth` and `maxDepth` alongside `id` and `invocation`. Agents that can delegate see a fresh count when they start or resume. `processes()` reports current capacity.
- When resuming an agent you can now change its model or reasoning effort unless the profile pins it. Omit both to keep the previous settings.
- You can inspect and resume a saved agent after multiple conversation forks. If Pi can’t save a usage record, interactive Pi warns you without marking a successful run as failed.
- An explicit `--tools` list can restore a tool disabled by default for a worker. Profile restrictions and `--exclude-tools` still apply. `job_run` now states that it uses Bash from `PATH`, without Pi’s shell settings.

### Context and recovery

- The model sees one short [reading](docs/context.md#what-the-model-sees-after-each-turn) after each turn (except on Copilot or virtual models that could route to it): estimated context used, the size of returned tool results, elapsed tool time, any running jobs and agents, queued agents and a UTC timestamp. [System](docs/system.md) explains the reading, when Pi compacts automatically and how much recent conversation it aims to keep. `session()` now includes `context.keepRecentTokens`.
- Native compaction keeps recent corrections and attached images verbatim when they fit at a valid cut. The model learns when automatic compaction pauses. If a worker can’t carry its checkpoint over to a smaller model, the parent gets the cause instead of a generic abort.
- Switching models during compaction lets the original model finish the summary and the new one answer. A temporary rate limit during text conversion no longer stops work when Pi can still use the earlier checkpoint. The model sees the reason, not instructions about retrying.
- A `compact()` request can proceed when input is already queued. Pi can deliver the input first, then compact at the end of the run without asking for another answer.
- When a provider rejects a checkpoint with no saved text summary, Pi explains how to recover the most recent usable conversation in `/tree`.

### History and Archive

- `history()` includes the nested calls Pi recorded, so the agent can tell which edits in a script succeeded. [Recorded arguments](docs/context.md#history) can include values the script didn’t print. Archive omits these nested records.
- Direct and Code Mode calls to `history()` now share a branch transcript. Both paths remain usable until the run ends, including through automatic retries.
- History and detailed Archive exports include visible extension messages saved as ordinary Pi messages. Archive keeps each Claude Code message’s project directory, marks interrupted OpenCode replies and warns about relative configuration and cache paths. It doesn’t search archived Codex sessions.

### Browser and desktop access

- Hover over Bitter Browser’s toolbar icon or Bitter Computer’s Mac menu bar icon to see when access ends, as on KDE.
- [Update the helpers](docs/setup.md#updating) to see how much access time is left when starting a browser recording or checking desktop capabilities. This doesn’t change or extend access.
- On Linux, Bitter Computer tries to release held input even if it can’t check whether the screen is locked. [Update the desktop helper](docs/computer.md#updating) to get this fix.
- Browser and Computer keep result and event files through automatic retries. Connections and subscriptions still close. If saving fails, Pi reports that the command returned and includes short results.

## [1.6.1]

- Bitter Computer on macOS no longer asks you to allow Accessibility again when only mouse and keyboard input is unavailable. Choose **Reopen** to recheck input without changing your sharing deadline. The app asks before disconnecting active agents.
- The Mac app rechecks permissions when you return from Settings. If macOS won’t repeat a prompt, the app offers a direct **Settings…** link. Troubleshooting now lives under **Permission help**.
- To update, quit Bitter Computer, update Bitter Pi and run `/computer` on your Mac. macOS may ask you to [approve the new build](docs/computer.md#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting).

## [1.6.0]

**Upgrading?** Finish running jobs and agents, quit Pi, then [update Bitter Pi and the desktop helpers](docs/setup.md#updating). Restart Pi before using the extensions.

- Run `/computer` or `/browser` in interactive Pi to set up desktop access. Both helpers ship with Bitter Pi. Installing Bitter Pi alone doesn’t start them or grant access. You can also [connect a remote Pi over SSH](docs/connect.md) without installing Pi on the desktop.
- [Bitter Computer](docs/computer.md) supports KDE Plasma and GNOME on Wayland, and macOS 14 or later. On a Mac, `/computer` builds the menu bar app locally with Apple’s Command Line Tools. You can keep using Pi while it builds.
- Bitter Browser and Bitter Computer show connected agents, live activity and per-agent counts. **Disconnect** closes one agent’s current connections. The agent can reconnect while access is on. [Update both Bitter Pi and the desktop helper](README.md#updating-and-removing).
- Browser and Computer reject calls that arrive after a run ends and report when interrupted actions may have taken effect. Clicking **Cancel** on Chrome’s debugging banner turns off access for the entire browser profile.
- Subagents that inherit instructions through a JavaScript job now get the instructions in effect when the job started. Agents and Jobs keep results and transcripts through retries and report failures to deliver messages, cancel work or clean up.
- [History](docs/context.md#history) and [Archive](docs/archive.md) distinguish interrupted answers, retain branch summaries in detailed exports and keep files through automatic retries. Archive respects `PI_CODING_AGENT_SESSION_DIR`, checks exclusions and refuses ambiguous session IDs.
- [Session](docs/context.md#session) waits for the resumed answer after a requested compaction. The Checkpoints extension stops compaction if you switch models or branches and records usage that arrives late. When native compaction fails with a recoverable error, Checkpoints reports the reason and falls back to a text summary, which can incur additional charges.
- Calling `store_keys` directly now shows the saved keys and their sizes. System recognizes Bitter Pi tools across separate installations and no longer repeats Pi’s documentation index.
- Other Pi extensions can [subscribe to events](docs/events.md) from every Bitter Pi extension, check activity by session and keep themselves out of delegated sessions.
- Archive reuses its index when two profiles link to the same sessions directory. Switching between them no longer re-reads every saved conversation.
- [Performance scenarios](https://github.com/zenworr/bitter-pi/blob/main/extcheck/README.md) exercise the extensions in a real Pi terminal with scripted model replies.

## [1.5.2]

- Checkpoints no longer warns “Model changed during request preparation” when Pi warms the prompt cache after a reload. These requests also left out the native checkpoint, so they could pay to cache a prompt the next turn wouldn’t use.

## [1.5.1]

- Stopping a Bash job now signals the process group before closing standard input. Previously, a command waiting for input could see end-of-file and run more code during cancellation.

## [1.5.0]

- On Unix, each main Pi session running Agents or Jobs has a private [session socket](docs/coordination.md#session-socket). Its path appears in the session row of `processes()`. A local program running under your account can send a message to the current branch and wake an idle session.

## [1.4.0]

- Process cards show names, failure reasons, time limits and time left on a wait. Incoming messages identify named senders.
- `/agents` follows new messages while you’re at the end of a conversation. Scrolling back keeps your place. The list shows why a run failed, and the activity panel leaves more room for task descriptions on narrow terminals.
- `/jobs` shows the latest progress update and preserves indentation without changing the saved log. Running JavaScript jobs explain when output will appear.
- Bitter Browser requests the `tabs` permission so tab queries can return titles and URLs. Browser also accepts `windows.*` methods. Reload the unpacked extension after updating. Running `register` again can repair a registration that points to a previous copy of the helper.

## [1.3.0]

- A cold resume, such as after a restart or eviction from memory, saves a copy of the subagent conversation. Another branch can still resume from the original position. A warm resume appends to the open file. Restarting later can’t restore a position already passed in that file.
- `--exclude-tools 'job_*'` now excludes `job_run` without hiding the shared `processes`, `send`, `wait` or `stop` tools. Retired tool names no longer map to current ones. A retired name in `disallowed_tools` or the retired `run_in_background` field disables the profile.
- Install Agents, Jobs and History from the same Bitter Pi version. The extensions still work independently.

## [1.2.0]

- A message that arrives as a subagent finishes no longer hides its report. `result` holds the final answer. `earlierAnswers` holds previous complete answers from that invocation, even if the last turn failed. Completion notices use `state` instead of `status` and include up to 4 KiB. Finishing after a time warning reports `completed` with `limit: "time"` instead of `steered`.
- Agents see their time limit when they start. Profile descriptions identify which agents inherit project instructions. Memory-only conversations remain available until you reload extensions or end the main session. Resumed agents can find and collect jobs from earlier runs.
- Checkpoints retries a rejected signed compaction block once with its saved text. OpenAI checkpoints retain recent user prompts without adding notices, mail or summaries to that list. Failed handoffs show the provider’s reason when available.
- Bash jobs receive the caller’s Pi session variables, keep standard output and errors in order, and allow process substitutions to finish writing after Bash exits. The result flags incomplete output if the wait ends with pipes still open.
- Archive accepts the local `host:source:id` value in `exclude.json` and skips malformed Pi session lines. Process cards follow theme changes. Bitter Browser handles simultaneous requests on Python 3.9 and reports when a command may still be running after a timeout.

## [1.1.3]

- `pi --no-session` now keeps subagent conversations in memory too. Previously, Pi could save them as separate conversations visible in the session picker and Archive ([#2](https://github.com/zenworr/bitter-pi/issues/2)). This change doesn’t delete existing files.
- Large groups of subagents start in batches so the terminal can process input between launches. Isolated agents skip discarded context after compaction. Resuming a saved subagent no longer parses the entire file twice.
- Agents and Jobs skip unrelated waits when delivering messages. Their menus do less work when many tasks change state together. The Jobs extension reads less of a long log to show recent output.
- History can reuse an export after edits to newer messages. Archive uses less memory for large exports and detects changes to exclusions even when the file size and timestamp stay the same. Store no longer copies the entire branch to list keys.
- Browser batches event writes and can save large replies without decoding and re-encoding them. Cancelling a run stops recording even when another listener intercepts the abort event.
- The Checkpoints extension avoids repeated history scans and cancels a request if it can’t restore a required encrypted checkpoint.
- [CI](https://github.com/zenworr/bitter-pi/blob/main/.github/workflows/ci.yml) checks the locked and latest Pi versions, verifies SDK usage and tests [terminal performance](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md#what-ci-checks). Daily failures open a single tracking issue.

## [1.1.2]

[System](docs/system.md#comparing-the-prompts) now tells the model it can inspect and control the user’s browser when access is enabled. It omits the sentence if Browser is unavailable or Code Mode already includes the full description.

With all nine extensions and Code Mode enabled, the sentence added an estimated [16 tokens to the first input](https://github.com/zenworr/bitter-pi/blob/v1.1.2/benchmarks/README.md#request-size-and-shared-prefixes). The model still receives 15 tool declarations.

## [1.1.1]

- [Browser](docs/browser.md#installing-bitter-browser) now supports macOS (Apple Silicon and Intel) as well as Linux.
- On macOS, cancelling a Bash job stops the process group before killing it to prevent the shell from starting another command during cancellation.
- A small green or red dot shows browser access on the toolbar. The popup and README share the Bitter Pi wordmark.
- Browser respects Pi’s tool selection, including read-only configurations. Cancelling a run closes its browser connection immediately, even if another tool is still running.
- Browser uses less CPU when recording large event streams. The browser helper releases large replies sooner and handles JavaScript strings containing unpaired surrogates.
- Bitter Browser reports failed debugger detachments and warns if the browser can’t save the **Off** setting.
- Stopped and timed-out JavaScript jobs retain output already returned by Code Mode, including paths to saved images.
- In `/agents`, **Start agent** launches a profile and **Message** contacts an existing agent. In `/jobs`, the controls make clear that pausing output doesn’t pause the job.

## [1.1.0]

[Browser](docs/browser.md) lets Pi control a Chromium-based browser through the Chrome DevTools Protocol. It can return screenshots, save complete results to local files and stream events. With Code Mode on, the model can call `tools.browser()` without an extra tool declaration.

[Set up Bitter Browser](docs/browser.md#installing-bitter-browser) to control access from the browser toolbar. Installing Bitter Pi alone doesn’t grant access.

The [Browser benchmark](https://github.com/zenworr/bitter-pi/blob/v1.1.2/benchmarks/README.md#browser) compares how much text reaches the model for a preview, a summary and a file path.

## [1.0.3]

Pi can [keep the prompt cache warm](docs/coordination.md#prompt-cache-warming) while the main conversation waits for a completion notice from an agent or job. Pi’s model eligibility rules, cache settings and idle time limit still apply.

## [1.0.2]

Pi describes the tools available to each agent, even when you load only some extensions or restrict a subagent’s tools. The History tool mentions the parent transcript only when the parent shared it.

Tool descriptions distinguish messages from Bash input, explain which timeouts leave work running and clarify why a `ready` result doesn’t guarantee success. Tool names, arguments and defaults are unchanged.

With all eight extensions enabled, the system prompt measured 592 tokens, down from 658. The more detailed tool definitions brought the complete first input from 3,642 to 3,730 tokens. These are [estimates](https://github.com/zenworr/bitter-pi/blob/v1.0.2/benchmarks/README.md#request-size-and-cache-reuse) for Pi 1.10.0 with Code Mode enabled.

## [1.0.1]

Fixed a Jobs status bug that could block automatic restarts and reloads for the rest of a session. A finished job with `cleanup_error` no longer keeps the session busy once all work and message delivery have finished. The result and the warning in `/jobs` remain available.

## [1.0.0]

If your scripts or profiles use the old tool names, see [Updating scripts and profiles](#updating-scripts-and-profiles).

### Agents and jobs

`agent_run` takes an assignment and a profile. `job_run` takes a Bash command or a JavaScript program. Both return an ID immediately, even for queued agents. The same [four tools](docs/coordination.md) work with either kind of ID. A single `wait` call can collect results from a mix of agents and jobs.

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

With all eight extensions enabled, Pi sent 15 tool definitions instead of 19. The [first request](https://github.com/zenworr/bitter-pi/blob/v1.1.2/benchmarks/README.md#comparing-versions) used an estimated 3,642 tokens, down from 4,488 (18.9% fewer). Starting a fresh SDK session with no cached TypeScript transforms took 830 ms, compared with 743 ms on 0.11.0.

With 100,000 messages and [one subagent waiting for a scripted reply](https://github.com/zenworr/bitter-pi/blob/v1.1.2/benchmarks/README.md#one-subagent-waiting-for-a-reply), the main agent’s median turn latency fell from 262 and 256 ms in two runs on 0.11.0 to 61 and 65 ms on 1.0.0. Timings exclude model and network latency.

## Earlier releases

| Version | Highlights |
| --- | --- |
| [0.11.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.11.0) | Searchable agent results and job listings, saved runs in `/agents`, duration formatting and separate subagent usage totals. Restricted custom compaction instructions to `/compact`. |
| [0.10.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.10.0) | JavaScript jobs with Pi tools, MCP, sleep and completion notices. Added worker capacity for running programs and support for `PI_CODEMODE_MAX_WORKERS` overrides. |
| [0.9.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.9.0) | Added the System extension. OpenAI and Codex models retain a reminder that History can retrieve messages from before compaction. |
| [0.8.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.8.0) | Added Session, subagent usage reporting, Markdown profiles and conversation and output viewers. Shortened tool names and deferred checkpoint creation until compaction. |
| [0.7.3](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.3) | Fixed avoidable prompt-cache misses during native Claude compaction ([#1](https://github.com/zenworr/bitter-pi/issues/1)). |
| [0.7.2](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.2) | Clarified delegation, shared conversations, notification delivery and output cursors. |
| [0.7.1](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.1) | Reused rendered job cards and agent notifications until their content or width changed. |
| [0.7.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.7.0) | Fixed checkpoint recovery when the provider rejects a checkpoint. |
| [0.6.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.6.0) | Combined job and agent activity above the editor and added incremental output reads. |
| [0.5.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.5.0) | Showed elapsed time, token use and tool counts for each active agent. |
| [0.4.2](https://github.com/zenworr/bitter-pi/releases/tag/v0.4.2) | Moved tool names to `/agents`. |
| [0.4.1](https://github.com/zenworr/bitter-pi/releases/tag/v0.4.1) | Compared answer accuracy with and without a reminder about History. |
| [0.4.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.4.0) | Introduced exact model IDs and simplified agent profiles. |
| [0.3.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.3.0) | Added Code Mode timing reports and bounded the in-memory tail of job logs. |
| [0.2.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.2.0) | Delivered job notifications between tool calls and added expandable agent notices. |
| [0.1.0](https://github.com/zenworr/bitter-pi/releases/tag/v0.1.0) | First release of History, Checkpoints, Agents, Jobs, Archive and Store. |
