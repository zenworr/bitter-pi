# Checking Bitter Pi in a terminal

[pi-extcheck](https://github.com/zenworr/pi-extcheck) runs the extensions in a real Pi terminal with synthetic sessions and scripted replies. It doesn’t use your sessions, browser, desktop or model subscriptions.

Use Linux 5.12 or later with unprivileged user namespaces and mounts allowed, Python 3.11 or later, Node 24, Git, Bash, ripgrep and util-linux (`unshare`, `setpriv`, `pivot_root`). Some containers and distributions restrict the namespaces the checker needs.

Install Pi **outside** the Bitter Pi checkout. Otherwise the checker may attribute Pi’s own reads of session history to the extensions. Run these commands from the repository root. They copy the committed files to a temporary directory and install the version of Pi 1.11 in the lockfile alongside the copy:

```sh
export TMPDIR=/var/tmp
work=$(mktemp -d)
mkdir "$work/bitter-pi"
git archive HEAD | tar -x -C "$work/bitter-pi"
cd "$work"
git clone https://github.com/zenworr/pi-extcheck.git
git -C pi-extcheck checkout 4ea49dd4e7eb2fb1b296bdc3b211851f0746a95f # v0.2.1
cp bitter-pi/package.json bitter-pi/package-lock.json .
npm ci --ignore-scripts
export PATH="$PWD/pi-extcheck:$PWD/node_modules/.bin:$PATH"
export PI_CLI="$PWD/node_modules/.bin/pi"
ulimit -Sn 16384
cd bitter-pi
pi-extcheck . --pi "$PI_CLI" --list
pi-extcheck . --pi "$PI_CLI" --scenario conversation --prove
pi-extcheck . --pi "$PI_CLI"          # standard check and all scenarios not marked slow
```

The standard check doesn’t run Bitter Pi’s commands. Its “Not tested” list applies only to that check. The **56 regular scenarios** below exercise real extensions together. The [10 slow scenarios](#slow-scenarios) run only when named. To run both sets and the [regression controls](#known-regressions), use the [full benchmark commands](../benchmarks/README.md#with-pi-extcheck).

| Scenario | What to look for |
| --- | --- |
| `conversation` | Compare browsing 16 and 128 folded reads in `/agents`. Open a result, keep it still across new activity and a resize, then catch up with End. Verify failures and that the first run still ends at its own answer after a resume. |
| `selection` | Check which tools the model can see and call, directly and through Code Mode, when extensions load alone or in combination. |
| `cli-settings` | Re-enable editing with `--tools` and have a worker edit a file. Check that explicit exclusions still apply. Contrast foreground Bash with the shell and environment `job_run` describes and uses. |
| `agent-activity` | Stream reasoning and tool arguments. Check the agent’s progress in `/agents` and `processes`, overlapping calls, waiting for delegates, retry on resume and what a peer can see. |
| `depth` | Delegate past the old limit, check inherited instructions and a single current identity, run Bash with a custom profile, exhaust the shared slots and check an allowlist. After reload, check an explicit depth limit. |
| `capacity` | Fill the shared pool alongside a Bash job. Check live and queued counts from the main agent and a worker, a nested refusal, fresh slot counts from direct calls and Code Mode, and the next request after a warm model switch. |
| `saved-agent` | Simulate a usage write that reports failure after recording the charge. Keep the answer, count the charge once and read the worker’s transcript through two forks. |
| `worker-handoff` | Switch live and reopened workers with encrypted checkpoints. Verify that a conversion denial reaches the parent even when a smaller model needs compaction before its first turn. |
| `coordination` | A completion notice wakes the idle parent with both a report and a later acknowledgment. After restarting Pi, resume the same subagent on a different model and collect its new result without waking the parent again. |
| `recovery` | Fail a lead with two workers still running. Check supervision, timestamps and mail order. A late stop must preserve the first worker’s notice. The lead resumes before the second worker finishes. |
| `supervision` | Check who can collect, stop, read and resume a worker before, during and after supervision. Check live progress in Code Mode, a full pool refusing resume, the lead’s notice and revocation of a pending wait. |
| `undelivered` | Stop a running lead, then a failed one. Check recursive cancellation, non-delivery reports to the main agent and a resumed peer, and that discarded mail stays gone on resume. |
| `nested-steering` | Redirect Pi during a timed Code Mode inbox wait. Preserve earlier results, interrupt consecutive waits, leave targeted waits and polls alone and receive the correction once. |
| `steering` | Check the wait wording for a sender, a timeout and one, any or all results. Press Enter to interrupt the wait. The next request must receive the correction before the jobs can finish, and the same jobs must return their results. |
| `menu-stop` | Stop a job and a worker from the terminal while the caller waits, then again with an idle caller. Check who stopped the task, one requested notice and a result that’s still available by ID. |
| `roles` | Check an edited profile at acceptance. Follow named agents from launch through queue, narrow panel, `/agents`, message receipt, branch change and resume. Check which features an isolated profile actually loads. |
| `receipts` | Click identical-looking results received by `wait` and by notification. Open and close them separately, resize, then use Ctrl+O for both. Match a job without a label to its short ID. |
| `messages` | Compare automatic messages and replies to a wait. Check the sender, previews, grouped failures, narrow summaries and where to inspect a shortened result. |
| `details` | Expand session, export and capacity details. Distinguish long job labels before stopping one and verify the reason afterward. |
| `progress` | Leave a job’s output or a worker’s conversation open. The idle parent must answer the completion notice before the person closes the view. |
| `nested-stop` | Confirm that the main agent can’t stop the lead’s helper. Stop it yourself in `/agents`, check that its child stops too, and that the lead gets the notice and collects the sibling’s answer. |
| `agent-branches` | Change branches while a worker is running. Check human access, model isolation (including turn readings), Stop and the unsaved-result warning. Restart Pi and distinguish a recorded stop from an unknown outcome without exposing a later transcript. |
| `lifecycle` | Track nested agents with notices off. Check the lead’s slot count and each worker’s launch depth. Match start and end events to run IDs and check idle status. After `/reload`, resume the same agent with notices on, simulate a provider failure and check that the pending notice wakes the parent exactly once. |
| `activity` | Compare job change events with live status queries while a real Bash job runs, finishes with a pending notice and wakes its idle parent. Verify the last text-only turn keeps its original job count and the next drops it. Check the warning after Bash accepts part of a write and closes the pipe. |
| `events` | Follow public events through ordinary turns, compaction, reload with work in progress and restart. |
| `events-load` | Match start and end events to task IDs, count Store listings and check idle status through bursts of up to 60 jobs and six agents. |
| `discovery` | Verify the caller sees when a JavaScript job’s subagents stop. Check that a display extension loads only in the main session, while a second extension also loads in a JavaScript job and its nested agents. Repeat after `/reload`. |
| `jobs` | Scroll and resume a paused `/jobs` log with 128 vs 16,384 rows. Check live progress, resize, stop confirmation, writer exit, exact preview and full log, then cleanup. |
| `history` | Check branch discovery in the prompt and after compaction. Verify that compaction removes an earlier tool result from the model request but keeps it in the export. Verify links between calls and results, edits, branch selection, file reuse between direct and Code Mode calls, and expiry at run end. |
| `history-nested` | Check the sharing default in the actual request. Verify a worker can read a shared snapshot, including a nested call, without embedding the parent’s messages in its prompt. In the worker’s memory-only transcript, identify the edit that succeeded and verify Pi’s markers for missing arguments. |
| `history-branches` | Switch branches, check the exact exported rows and compare the cost of extending the export with rebuilding it. |
| `archive` | Search synthetic Pi, Claude Code, Codex and OpenCode sessions plus a peer snapshot. Check exclusions, per-message Claude project directories, path warnings, visible Pi corrections, interrupted OpenCode replies, edit invalidation, snapshot stability and cleanup. |
| `archive-churn` | Alternate between profiles that share saved sessions. Check edits, deletions and cache reuse as a few sessions change. |
| `session` | Account for a sibling branch, direct and delegated usage, one `compact` continuation and a cold restart. Match compaction facts with `session()` and check the arithmetic, timing and stability of a single reading after parallel tools. |
| `queued-input` | Deliver a queued correction after a billing diagnostic in chat. Answer a queued follow-up once and compact without an extra answer. If the native summary fails with the same diagnostic, check that Pi summarizes in text and resumes once. |
| `checkpoint-switch` | Switch models during native compaction, then reject a checkpoint with no readable copy. Verify the recovery instructions and resume from an earlier reply. |
| `checkpoints` | Use Pi’s Responses serializer and a scripted HTTP stream to check native compaction, replay and recovery. Verify that the model learns why automatic attempts paused, without a reminder on every turn. Switch models and reuse the text summary. |
| `retained-input` | Insert two exact corrections between large stylesheet reads. Check the prefix sent for compaction, then switch models and verify both corrections and the recent read with its tool result. |
| `compactions` | Compact repeatedly, check the prompts retained on every replay and reopen the saved session. |
| `branches` | Switch between two branches with different checkpoints. Check that neither checkpoint nor its text summary crosses branches. |
| `fallbacks` | Switch providers, reject checkpoints and check the content and number of requests needed to recover. |
| `signed` | Replay a signed Anthropic block exactly and fall back to its text after rejection. |
| `pressure` | Read 96 files in a single turn on each of two providers. Check automatic compactions, overflow recovery and the switch to text summaries. |
| `store` | Check Code Mode visibility, branch isolation, exact key sizes, updates, deletion and restart. |
| `store-spill` | List 2,500 keys directly. Check that the bounded reply points to a complete, ordered file that expires at settlement. |
| `store-churn` | Change keys on two branches, including a failed script and a restart. Verify sizes and deletions. |
| `store-history` | Time repeated listings on a 72,000-entry branch and measure retained memory. |
| `system` | Inspect actual provider requests as tools change. Check prompt overrides, the turn-reading explanation, project instructions, Browser exposure, reloads and cache reuse across a mid-task model switch. |
| `system-growth` | Change the active half of a tool catalog up to 400 tools wide. Check instructions, overrides and reloads. |
| `browser` | Use a simulated browser helper over a Unix socket to check offline references, concurrent out-of-order replies, UTF-8 files, event order, disconnect, reconnect and cleanup. No Chromium session. |
| `access-time` | Exercise the Browser service worker with a controlled browser API and clock. Check the toolbar deadline and renewal, then verify timed, unlimited and older helper replies for browser recording and desktop capabilities. |
| `desktop-recovery` | Retry after six parallel calls. Check result files, event logs, connection cleanup, the unchanged turn reading and evidence of completed actions when saving fails. Simulated Browser and Computer peers. |
| `browser-load` | Compare 1 and 10 agents with separate tabs, plus a job and up to 80 pending clicks. Type through the live event stream. Check event and result files, cancellation and recovery without replaying clicks. |
| `computer` | Simulate the desktop helper with 1 and 10 agents and up to 40 concurrent lead input batches. Check concurrent reads and input, disconnections and recovery without replaying input. |
| `agents` | Compare 6 vs 35 concurrent agents plus jobs. Verify replies, files, cancellation, input and an unrelated edit while measuring the main chat before, during and after the work. |
| `swarm` | Overlap generations of agents editing files. Check that Pi cancels descendant jobs and wakes idle agents. Measure memory use and resume agents after reload. |

In `swarm` and `soak`, nested agents keep their conversations in memory so their parents can resume them. Both scenarios check that `/reload` frees more than half the added heap after garbage collection and that a saved top-level agent still resumes with its full conversation.

Run timing checks on a quiet host, one at a time. The checker judges limits across rounds; a single visible stall can exceed a limit even if the run passes. Inspect the longest blocks as well as typical delays. See [sample delays during and after the work](../benchmarks/README.md#typing-during-a-run) and [host requirements](../benchmarks/README.md#run-the-benchmarks).

## Known regressions

`--prove` removes the whole package and, where applicable, drops measured keys and delays redraws. That doesn’t show that a scenario notices the bug it was written for. The [controls](controls.mjs) introduce one regression at a time in a copy of the package. A broken workflow can prevent measurement; the runner looks for the expected failure in the report. The Archive and History cache controls require a failing verdict on the specified ratio. An inconclusive measurement isn’t evidence of a slowdown.

```sh
node extcheck/controls.mjs --check    # validate edits only, without starting Pi
node extcheck/controls.mjs            # all of them
node extcheck/controls.mjs history    # one scenario
```

Set `PI_CLI` to choose Pi’s `cli.js`. The controls for a scenario are in `controls/NAME.mjs`. Before starting Pi, the runner checks that each selected edit changes exactly one occurrence in the current source. A stale edit fails the run.

To compare two revisions, use the same scenarios against both revisions. For example, with a throwaway directory containing the package from before `f195df6`:

```sh
pi-extcheck /path/to/old-package --pi "$PI_CLI" --scenarios "$PWD/extcheck" --scenario coordination
```

Expect the old version to miss `earlierAnswers`. A broken flow can be inconclusive (exit 2), not necessarily a timing failure (exit 1). The old viewer before `c503a5a` can show the next invocation’s answer; that race depends on frame timing.

The ordinary Browser and Computer loads use the default concurrency limit of 10. Event counts, payload sizes and pending calls scale with the number of agents. At 16 agents the hosted runs sometimes approached the 500 ms typing limit. In [one Computer run](https://github.com/zenworr/bitter-pi/actions/runs/51623065350/job/159563434071), the longest blocks were 439, 478, 533, 447, 460 and 400 ms. The limit stays at 500 ms; the separate stress scenarios still run 100 agents each.

## Slow scenarios

These run only when named. `node extcheck/slow.mjs` lists them. Use a temporary directory on a disk that supports hard links. For `stress` and `soak`, allow at least 9 GiB each of free memory and disk space. Both set an 8 GiB heap limit. Slow scenarios start with one timed round. The checker can run two more when the result is unclear or over budget.

The limits catch regressions, not every visible pause. `stress` allows a 4.5-second block during a burst and `compactions-stress` allows 4 seconds during compaction. Both require recovery afterward. Scripted peers delay replies with timers or deliberately withhold them. The results measure Pi’s response, not real network, browser or desktop latency. Retained-heap checks force garbage collection at comparison points. They don’t predict when a normal session will collect garbage or how much memory the OS will reclaim.

```sh
TMPDIR=/var/tmp pi-extcheck . --pi "$PI_CLI" --scenario stress
```

| Scenario | Load |
| --- | --- |
| `stress` | 1,000 agents and 240 jobs in a 4.1 GB session. |
| `soak` | Up to 112 generations of 50 agents, with earlier agents still available to resume. |
| `archive-churn-stress` | 12,000 saved sessions shared between profiles. |
| `history-branches-stress` | 50,000 exchanges (200,000 entries) before the branch point. |
| `compactions-stress` | 1,800 prior compactions, 39 more in one process and a cold reopen. |
| `browser-stress` | 100 agents, a million debugger events and a 48 MiB response. |
| `computer-stress` | 100 agents, 200 connections and a 32,768-node accessibility tree. |
| `events-sustained` | Three bursts of up to 200 jobs and 20 agents each. |
| `store-sustained` | 256 measured scripts at each of 16 and 640 keys, ten concurrent listings per script. |
| `system-sustained` | 1,000 changes to the active tools in one Pi process, 100 in each of ten sessions. |

`store-sustained` still starts with 12,000 entries and up to 5,120 Store commits. It compares the first and last 64 scripts and verifies the listing again after restart. The 500 ms responsiveness limit includes terminal resizes. With 400 measured scripts, [one hosted run](https://github.com/zenworr/bitter-pi/actions/runs/51674192352/job/159753105667) saw 518, 547 and 510 ms blocks despite a median of 7.2 ms per listing (batch time divided by ten).

On Linux with Pi 1.11, the 400-script check reached 661 ms. In a separate diagnostic run, all 14 typing cycles delayed by more than 500 ms included a resize. With Bitter Pi unloaded and no scripts running, Pi spent up to 475 ms rendering the saved conversation during a 488 ms resize. The 256-script check peaked at 395 ms in one timed round on that host. It doesn’t establish responsiveness at 400. To repeat the longer check, change `churn(256,` to `churn(400,` in `extcheck/store-sustained.ts` in a disposable copy and run `pi-extcheck . --pi "$PI_CLI" --scenario store-sustained`.

`system-growth` and `system-sustained` time tool selection through the next provider call, including Pi’s own work. The separate reread measurement only times access to the prepared prompt sections. With 400 tools, the last quarter of 100 switches took about 40 ms more per dispatch than the first on the Linux dev host with Pi 1.11 alone and the scripted catalog, and 45 ms more with Bitter Pi (three rounds). Pi copies the transcript, including earlier tool declarations, before each request. The sustained check uses `/new` between batches and reports the worst batch median and within-batch drift, plus the difference between the first and last batch medians. It does **not** establish latency for 1,000 switches in one conversation. An earlier GitHub-hosted run of all 1,000 switches in one conversation (Pi 1.11, 400 tools) failed the 500 ms freeze check: the longest block was 770 ms. Typical typing delay afterward was 1.2 ms. The 100-switch comparison doesn’t tell us how much of that pause came from Pi itself.

To investigate that longer history, replace `changeTools(100, 10,` with `changeTools(1000, 1,` in `extcheck/system-sustained.ts` and run `pi-extcheck . --pi "$PI_CLI" --scenario system-sustained`. The 100-switch limits still apply and the run can exceed them or time out.

With 1,800 saved compactions and 39 new ones, one GitHub-hosted `compactions-stress` run was inconclusive: typical typing delay was 185.4 ms, below the 250 ms limit, but varied too much across rounds. A second run passed at 155.5 ms typical (2,543 ms peak), recovering to 0.6 ms (26 ms peak).

A shorter comparison on the same Linux dev host used 1,800 saved compactions and nine cycles with matching file reads. Typical typing delay was 203.4 ms (1,783 ms peak) with stock Pi’s manual `/compact` and explicit continuation, versus 200.1 ms (3,278 ms peak) with native compaction and automatic continuation. Stock Pi produced two text summaries per cycle instead of one native checkpoint and didn’t replay encrypted data. These runs don’t isolate the cost of the extension.

## In CI

Pull requests and pushes to `main` run the standard check, all scenarios not marked `slow` with `--prove`, and all controls. Two runners split the control groups (`--part long` and `--part rest`); each runs its checks serially. Daily and manual runs also check each slow scenario on its own runner, without `--prove`. A failure in one doesn’t cancel the others. An inconclusive check fails CI. Mark a scenario `slow: true` to put it in the daily and manual group. CI pins the checker’s revision in [`action.yml`](../.github/actions/pi-extcheck/action.yml).
