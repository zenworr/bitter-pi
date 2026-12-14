# The zenworr fork

This branch (`pi-package`) is [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) plus the changes below. It follows upstream `master`. `CHANGELOG.md` is upstream's file and is not edited here, so that upstream merges apply without conflicts; this file lists what the fork adds.

## Install

```bash
pi install git:github.com/zenworr/pi-subagents@pi-package
```

The npm package `@tintinweb/pi-subagents` is upstream, not this fork.

Pi loads `dist/index.js` on startup and reload. The Git package includes the JavaScript, so installation does not need TypeScript. After changing `src/`, run `npm ci` and `npm run build` and commit the changed JavaScript with the source. CI checks the files against a clean build. The upstream sync rebuilds them before testing and pushing.

## Added

- The conversation viewer reuses completed rows. It shows an unfinished code fence as plain text and highlights it after the closing fence. The widget uses recent provider usage when it can determine the exact context percentage from the session tail.

- **`stop_subagent`.** The model stops a running or queued agent that it started and gets the partial output back as a read result. Nested agents get an ownership-scoped copy. The status note says that the caller stopped the agent, not the user.
- **`get_subagent_result` without `agent_id` lists every agent.** Each line has the id, handle, type, status, description, duration, tool uses and tokens, and says if a finished result is unread.
- **`get_subagent_result` takes a list of agents.** `agent_id` accepts a list of ids or handles. `wait: "all"` (or `true`) waits until every listed agent has finished, and `wait: "any"` waits until one has a result not read yet.
- **The tool prompt explains when to wait for results.** It distinguishes a completion preview from the full result and explains how to wait for one or more agents without polling. The tool guidelines leave the decision to delegate to the caller.
- **Steer or stop.** The prompt explains that steering leaves the current tool call running, while stopping also cancels child agents. All four nested tools include prompt snippets.
- **`get_subagent_result` takes `timeout_ms`** (upstream [#229](https://github.com/tintinweb/pi-subagents/issues/229)). With `wait: true`, the wait ends after that time. The agent keeps running.
- **Background agents and workflows that wake the session request prompt-cache warming for their parent.** When no such work is pending, Pi decides normally. Refreshes can use quota and remain subject to Pi’s cache eligibility and idle limit.
- **`Agent` takes `max_minutes`.** At the limit the agent is told to wrap up. One minute later the run is aborted with its partial output. Results name the limit that fired: `turn limit` or `time limit`. The limit also ends an agent's wait for its background children. `subagents:rpc:spawn` accepts it as `maxMinutes`.
- **`resume` takes a handle as well as an id.** A live agent wins. An evicted agent is found through the saved record on the current branch of the session.
- **`/tree` restores saved handles on the selected branch.** Upstream 0.27.0 now restores handles at session start, including after reload and restart. This fork also reserves those names when navigating the session tree.

## Fixed

- With pi-background 0.4.2 or newer, watches keep a worker running. Stopping or finishing the worker cancels its remaining jobs and wakes. An explicit resume starts fresh.
- A failed overflow recovery reports an error, not the last progress message as a successful answer. Slash-prefixed tasks no longer silently run extension commands.
- After `/tree`, completions wait for their originating branch. Return there or read the result before reloading. The `list` RPC reports pending deliveries across branches.
- Long schedules wait until their deadline instead of firing immediately.

- **A stopped run cannot stay `running` forever** (upstream [#318](https://github.com/tintinweb/pi-subagents/issues/318)). Every stop gives up on the run after 5 seconds and settles it with the output so far. This covers a tool that ignores its abort signal and a `session_start` that never returns.
  - The run keeps its worktree, and the result names the path.
  - The session cannot be resumed until the tool call returns. Until then, neither the agent nor its parents are removed from memory. A reload ends this protection.
  - `subagents:rpc:stop` and `get` report the agent as not settled until the tool call returns.
- **A stopped agent's result is not read before it exists.** `get_subagent_result` reports the agent as stopping, and `wait: true` waits for the output.
- **A run that ends on an unanswered tool call is a failure** (upstream [#355](https://github.com/tintinweb/pi-subagents/issues/355)). It was reported as completed with an empty result.
- **`inherit_context` passes the active conversation only.** Pi applies the latest compaction, including a summary from a custom compactor. Upstream passes every entry of the branch, including messages that a compaction replaced.
- **A failed worktree cleanup keeps the worktree.** Upstream removes it and reports no changes, which deletes the agent's uncommitted work. The result names the path.
- **A foreground resume says when it hit a limit or was stopped.** The result carries the same outcome note as a foreground spawn.
- **A foreground resume of an agent that is still running is refused.** An agent that waits for its background children has an idle session, and upstream starts a second run on it.
- **A live resume ignores what the caller's `subagent_type` pins.** Upstream resolves `run_in_background` and the transcript setting from that placeholder type's file.
- **The foreground agent card repaints on its timer only** (upstream [#317](https://github.com/tintinweb/pi-subagents/issues/317)). A repaint per streamed text delta made pi redraw at up to 60 Hz.
- **Tools that start in the same millisecond get separate activity keys.**
- **The conversation viewer shows the reply that is still streaming.** Upstream shows a one-line activity note until the reply ends.

## Upstream changes

Upstream 0.27.0 now handles prompt inheritance on Pi 1.9.1 and later. Children render their own model and configured skills once. Mention clones retain the parent’s skills but render their own model and working directory.

## Performance

- **Parallel launches leave time for input.** Pi yields between competing interactive requests and worker initializations. Workers share only an in-flight Git probe in the same directory. Their sessions, extensions and tools remain independent.
- **Worker turns share the UI thread.** Extension-enabled workers yield between simultaneous message completions, not between streamed tokens. Neither change limits how many agents can run.
- **The agent widget formats visible rows only.** Hidden workers still contribute to counts. Activity previews no longer split a whole streamed reply to display its first line.

- **The conversation viewer keeps the rows of finished messages.** Upstream builds every row of the transcript on each frame and on each scroll key. A frame over 501 messages takes 0.5 ms, down from 2.3 ms.
- **The widget timer stops when no agent is active.** Finished rows no longer keep an 80 ms redraw clock running.
- **Context usage is read once per session change**, keyed by the session leaf and the model.
- **The parent context for `inherit_context` is built once per parent leaf**, not once per spawned child.
- **The tool-scope check reads no package manifests** unless the agent uses an `ext:` selector.

## Tests and CI

- **The suite runs against an empty home directory.** The developer's own agents and settings do not reach the tests.
- **CI runs on `pi-package`, and the current-Pi job blocks.** Pi installs this branch directly and runs it on the current Pi.
- **Development dependencies:** vitest 4.1.12 and an override of undici to 8.12.2 under the pinned `pi-coding-agent` 1.1.0. They clear 4 of the 6 advisories of a development install.
- **Sync upstream** tests clean merges from `master` every six hours, including performance guards, floor Pi and current Pi. The write job reproduces the tested tree without running merged code and triggers CI on the published revision. Conflicts and workflow changes need review; the installed branch does not advance on failure.
