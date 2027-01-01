# Checking Bitter Pi in a terminal

To check a change to `/agents`, run `conversation`. It opens a worker’s result, resizes the terminal while more work arrives and checks that you can still read the same answer. Pick another [scenario](#choose-a-scenario) to test a different change. For an embedded application, use the same checker to [test concurrent SDK sessions](sdk/README.md) without a terminal.

[pi-extcheck](https://github.com/zenworr/pi-extcheck) runs the extensions in a real Pi terminal. It creates test sessions and scripts the model replies. It doesn’t use your conversations, browser, desktop or model subscriptions.

## Run a terminal check

You need Linux 5.12 or later, Python 3.11 or later, Node 24, Git, Bash, ripgrep and util-linux (`unshare`, `setpriv`, `pivot_root`). The checker needs unprivileged user namespaces and permission to mount filesystems. Some containers and distributions restrict both.

From the repository root, copy **the last commit, not your uncommitted changes**, to a temporary directory. Install the Pi version from the lockfile outside that copy. Otherwise the checker can count Pi’s own reads of session history against the extensions.

```sh
export TMPDIR=/var/tmp
work=$(mktemp -d)
mkdir "$work/bitter-pi"
git archive HEAD | tar -x -C "$work/bitter-pi"
cd "$work"
git clone https://github.com/zenworr/pi-extcheck.git
git -C pi-extcheck checkout c506db9375eeea20084345c074b92aaf3bbdb018 # v0.3.0
cp bitter-pi/package.json bitter-pi/package-lock.json .
npm ci --ignore-scripts
export PATH="$PWD/pi-extcheck:$PWD/node_modules/.bin:$PATH"
export PI_CLI="$PWD/node_modules/.bin/pi"
ulimit -Sn 16384
cd bitter-pi
```

To test uncommitted edits, copy the changed files into this temporary `bitter-pi` directory first. To test what users install instead, [check a release build](#check-a-release-build).

```sh
pi-extcheck . --pi "$PI_CLI" --list
pi-extcheck . --pi "$PI_CLI" --scenario conversation --prove
pi-extcheck . --pi "$PI_CLI"          # standard check and all 58 regular scenarios
```

The standard check measures what the package costs during ordinary Pi use. It doesn’t run Bitter Pi’s commands. Its “Not tested” list applies only to that check. The scenarios below exercise the commands and tools. Add `--json` for the full report. Exit codes: `0` clean, `1` problems found, `2` inconclusive, `3` checker error.

Run timing checks one at a time on a quiet host. The checker compares results across rounds. A single pause can exceed a limit even when the check passes. Compare [typical delays and the longest blocks](../benchmarks/README.md#typing-during-a-run) and check the [host requirements](../benchmarks/README.md#run-the-benchmarks).

## Choose a scenario

Pass a name from the first column to `--scenario`. Each name links to the test. The [10 slow scenarios](#slow-scenarios) run only when named. The [full benchmark commands](../benchmarks/README.md#with-pi-extcheck) run both sets and the [regression controls](#known-regressions).

### Inspect work in progress

| Scenario | What the test checks |
| --- | --- |
| [`conversation`](conversation.ts) | Browse 16 and 128 folded reads in `/agents`. Keep an open result still through updates and a resize, then catch up with End. Inspect failures. Resuming the worker must not change where its first answer ends. |
| [`agent-activity`](agent-activity.ts) | While reasoning and tool arguments stream in, compare `/agents` with `processes`. Follow overlapping calls, waits for delegates and a retry on resume. Check what a peer can see. |
| [`jobs`](jobs.ts) | Pause, scroll and resume `/jobs` logs of 128 and 16,384 rows. Check live updates, resizing, stop confirmation, writer exit, exact preview and full log, then cleanup. |
| [`receipts`](receipts.ts) | Click identical-looking results received by `wait` and by notification. Open and close them separately, resize, then use Ctrl+O for both. Match a job without a label to its short ID. |
| [`messages`](messages.ts) | Compare automatic messages and replies to a wait. Check the sender, previews, grouped failures, narrow summaries and where to inspect a shortened result. |
| [`details`](details.ts) | Expand session, export and capacity details. Distinguish long job labels before stopping one and verify the reason afterward. |
| [`progress`](progress.ts) | Leave a job’s output or a worker’s conversation open. The idle parent must answer the completion notice before the person closes the view. |

### Choose tools and delegate

| Scenario | What the test checks |
| --- | --- |
| [`selection`](selection.ts) | Load extensions alone and together. Compare what the model can see and call directly and through Code Mode. The default worker must inherit `read`, `bash`, `edit` and `write` from this caller. |
| [`cli-settings`](cli-settings.ts) | Re-enable editing with `--tools` and have a worker edit a file. Explicit exclusions must still apply. Compare foreground Bash with the shell and environment `job_run` describes and actually uses. |
| [`roles`](roles.ts) | Check which built-ins each agent inherits or gets from its profile at launch, including after a profile edit. Follow names through the queue, narrow panel, `/agents`, messages, branch switch and in-memory resume after the caller changes tools. Check the isolated profile’s settings. |
| [`depth`](depth.ts) | Delegate three levels deep. Each worker must inherit instructions but see only its own active identity. The reviewer inherits just `read`; the orchestrator explicitly requests Bash too. Test the profile allowlist, all three slots in use and a depth limit set at reload. |
| [`capacity`](capacity.ts) | Fill two agent slots and run a Bash job. The main agent can queue another worker; the lead can’t. Compare live and queued counts from both agents, free slots in direct and Code Mode calls, and the next request after resuming on a different model. |
| [`queued-settings`](queued-settings.ts) | Change the settings file while an isolated worker waits. When the child opens, it must honor the new exclusions without gaining a previously denied tool or receiving parent text. |
| [`discovery`](discovery.ts) | The caller must see before launch that the job’s subagents stop when the job ends. Load a display extension only in the main session. Check that the job and its nested agents get the second extension’s CLI flags before and after `/reload`. |
| [`system`](system.ts) | Inspect actual provider requests as tools change. Check prompt overrides, the turn-reading explanation, project instructions, Browser exposure, reloads and cache reuse across a mid-task model switch. |
| [`system-growth`](system-growth.ts) | Switch which half of up to 400 tools are active. Check instructions, overrides and reloads. |

### Interrupt, stop or resume work

| Scenario | What the test checks |
| --- | --- |
| [`steering`](steering.ts) | Check how Pi describes waits for a sender, a timeout and one, any or all results. Press Enter to interrupt a wait. The next request must include the correction before the jobs finish. The same jobs must still return their results. |
| [`nested-steering`](nested-steering.ts) | Send a correction during a timed Code Mode wait for mail. It must interrupt successive waits for mail from any sender, leave sender-specific waits and polls alone, preserve previous results and arrive once. Send instructions through `/agents` to a queued lead, during a script and during a direct wait. Only the direct wait should yield, without losing the worker’s result. |
| [`menu-stop`](menu-stop.ts) | Stop a job and a worker from the terminal while the caller waits, then again with an idle caller. Check who stopped the task, one requested notice and a result that’s still available by ID. |
| [`nested-stop`](nested-stop.ts) | Confirm that the main agent can’t stop the lead’s helper. Stop it yourself in `/agents`, check that its child stops too, and that the lead gets the notice and collects the sibling’s answer. |
| [`coordination`](coordination.ts) | A completion notice wakes the idle parent with both a report and a later acknowledgment. After restarting Pi, resume the same subagent on a different model and collect its new result without waking the parent again. |
| [`recovery`](recovery.ts) | Fail a lead with two workers still running. Check supervision, timestamps and mail order. A late stop must preserve the first worker’s notice. The lead resumes before the second worker finishes. |
| [`supervision`](supervision.ts) | When the lead fails, the main agent can collect or stop its workers, but can’t read their history or resume them. Check Code Mode progress, a refused resume when all slots are full, the lead’s notice and cancellation of the supervisor’s wait when the lead resumes. |
| [`undelivered`](undelivered.ts) | Stop a running lead, then a failed one. Descendants must stop, the main agent and a resumed peer must learn which messages didn’t arrive, and discarded mail must stay gone on resume. |
| [`saved-agent`](saved-agent.ts) | Simulate a usage write that reports failure after recording the charge. Keep the answer and count the charge once. After a follow-up, read the original transcript on the earlier branch and through two forks without seeing the follow-up. |
| [`worker-handoff`](worker-handoff.ts) | Switch live and reopened workers with encrypted checkpoints. Verify that a conversion denial reaches the parent even when a smaller model needs compaction before its first turn. |
| [`reload-order`](reload-order.ts) | Reload while one agent runs, another waits and a JavaScript job starts. Agents and Jobs must both stop work before waiting for cleanup, whichever extension registered first. |
| [`agent-branches`](agent-branches.ts) | Switch branches with a worker running. Compare what you can inspect and stop with what the model sees, including turn readings. Check the unsaved-result warning. After restart, check History and the conversation viewer for progress saved before the parent lost its final record. Distinguish a recorded stop from an unknown outcome without exposing later work to an earlier branch. |

### Watch events and usage

| Scenario | What the test checks |
| --- | --- |
| [`lifecycle`](lifecycle.ts) | Track nested agents with notices off. Check the lead’s slot count and each worker’s launch depth. Match start and end events to run IDs and check idle status. After `/reload`, resume the same agent with notices on, simulate a provider failure and check that the pending notice wakes the parent exactly once. |
| [`activity`](activity.ts) | Compare job change events with live status queries while a real Bash job runs, finishes with a pending notice and wakes its idle parent. Verify the last text-only turn keeps its original job count and the next drops it. Check the warning after Bash accepts part of a write and closes the pipe. |
| [`events`](events.ts) | Follow public events through ordinary turns, a `compact` workflow with matching start and end IDs, reload with work in progress and restart. |
| [`events-load`](events-load.ts) | Match start and end events to task IDs, count Store listings and check idle status through bursts of up to 60 jobs and six agents. |
| [`session`](session.ts) | Account for a sibling branch, direct and delegated usage, one `compact` continuation and a cold restart. Match compaction facts with `session()` and check the arithmetic, timing and stability of a single reading after parallel tools. |

### Find evidence and keep results

| Scenario | What the test checks |
| --- | --- |
| [`history`](history.ts) | After compaction, find an earlier tool result in the export but not in the model request. Check how the prompt describes the branch before and after compaction, links between calls and results, edits, branch choice, file reuse across direct and Code Mode calls, and expiry at run end. |
| [`history-nested`](history-nested.ts) | Check the sharing default in the model request. A worker can read a shared snapshot, including a nested call, without getting the parent’s messages in its prompt. Use the worker’s in-memory transcript to identify the successful edit and check how Pi marks missing arguments. |
| [`history-branches`](history-branches.ts) | Switch branches, check the exact exported rows and compare the cost of extending the export with rebuilding it. |
| [`archive`](archive.ts) | Search sample Pi, Claude Code, Codex and OpenCode sessions plus a peer snapshot. Check exclusions, Claude project directories per message, path warnings, visible Pi corrections, approvals on different branches and interrupted OpenCode replies. Edits must refresh later exports without changing existing snapshots. Check cleanup. |
| [`archive-churn`](archive-churn.ts) | Alternate between profiles that share saved sessions. Check edits, deletions and cache reuse as a few sessions change. |
| [`store`](store.ts) | Check Code Mode visibility, branch isolation, exact key sizes, updates, deletion and restart. |
| [`store-spill`](store-spill.ts) | List 2,500 keys directly. The short reply must point to a complete, ordered file that expires when the run ends. |
| [`store-churn`](store-churn.ts) | Change keys on two branches, including a failed script and a restart. Verify sizes and deletions. |
| [`store-history`](store-history.ts) | Time repeated listings on a 72,000-entry branch and measure retained memory. |

### Compact a conversation or switch models

| Scenario | What the test checks |
| --- | --- |
| [`checkpoints`](checkpoints.ts) | Use Pi’s Responses serializer and a scripted HTTP stream to test native compaction, replay and recovery. The model must learn why automatic attempts paused without a reminder on every turn. Switch models and reuse the text summary. |
| [`checkpoint-switch`](checkpoint-switch.ts) | Switch models during native compaction, then reject a checkpoint with no readable copy. Verify the recovery instructions and resume from an earlier reply. |
| [`queued-input`](queued-input.ts) | Deliver a queued correction after a billing diagnostic in chat. Answer a queued follow-up once and compact without an extra answer. If the native summary fails with the same diagnostic, check that Pi summarizes in text and resumes once. |
| [`retained-input`](retained-input.ts) | Insert two exact corrections between large stylesheet reads. Check the prefix sent for compaction, then switch models and verify both corrections and the recent read with its tool result. |
| [`compactions`](compactions.ts) | Compact repeatedly, check the prompts retained on every replay and reopen the saved session. |
| [`branches`](branches.ts) | Switch between two branches with different checkpoints. Check that neither checkpoint nor its text summary crosses branches. |
| [`fallbacks`](fallbacks.ts) | Switch providers, reject checkpoints and check the content and number of requests needed to recover. |
| [`signed`](signed.ts) | Replay a signed Anthropic block exactly and fall back to its text after rejection. |
| [`pressure`](pressure.ts) | Read 96 files in a single turn on each of two providers. Check automatic compactions, overflow recovery and the switch to text summaries. |

### Check browser and desktop access

These scenarios simulate the helpers. They don’t open Chromium, control a desktop or verify the state of a real app. To check a change on your own device, see [Browser](../docs/browser.md) or [Computer](../docs/computer.md).

| Scenario | What the test checks |
| --- | --- |
| [`browser`](browser.ts) | Connect to a simulated browser helper over a Unix socket. Check offline references, concurrent replies arriving out of order, UTF-8 files, event order, disconnect, reconnect and cleanup. |
| [`access-time`](access-time.ts) | Exercise the Browser service worker with a controlled browser API and clock. Check the toolbar deadline and renewal, then verify timed, unlimited and older helper replies for browser recording and desktop capabilities. |
| [`desktop-recovery`](desktop-recovery.ts) | Retry after six parallel calls. Browser must keep recording on the same connection and Computer must release held keys. Check result files, event logs, cleanup and the unchanged turn reading. If saving fails, the caller must still learn which actions completed. |
| [`browser-load`](browser-load.ts) | Compare 1 and 10 agents with separate tabs, plus a job and up to 80 pending clicks. Type through the live event stream. Check event and result files, cancellation and recovery without replaying clicks. |
| [`computer`](computer.ts) | Compare 1 and 10 agents with up to 40 input batches from the lead in flight at once. Check concurrent reads and input, disconnections and recovery without repeating input. |

The regular Browser and Computer loads use the default limit of 10 agents. Events, response sizes and pending calls grow with the team. At 16 agents, [one hosted Computer run](https://github.com/zenworr/bitter-pi/actions/runs/51623065350/job/159563434071) saw longest blocks of 439, 478, 533, 447, 460 and 400 ms. The typing limit remains 500 ms. The separate stress tests each use 100 agents.

### Run many agents at once

| Scenario | What the test checks |
| --- | --- |
| [`agents`](agents.ts) | Run 6 and 35 agents alongside jobs. Verify replies, files, cancellation, input and an unrelated edit. Measure the main chat before, during and after the work. |
| [`swarm`](swarm.ts) | Overlap generations of agents editing files. Check that Pi cancels descendant jobs and wakes idle agents. Measure memory use and resume agents after reload. |

In `swarm` and `soak`, nested agents keep their conversations in memory so their parents can resume them. Both scenarios check that `/reload` frees more than half the added heap after garbage collection and that a saved top-level agent still resumes with its full conversation.

## Known regressions

Does `history` catch a transcript file that disappears too soon, or just notice that the whole package is missing? Run a [control](controls.mjs) to test a specific failure:

```sh
node extcheck/controls.mjs --check    # validate edits without starting Pi
node extcheck/controls.mjs history    # run the controls for one scenario
node extcheck/controls.mjs            # run all controls
```

`--prove` removes the package and, where applicable, drops measured keystrokes and delays redraws. The controls instead break one thing at a time in a copy of the source. Set `PI_CLI` to choose the Pi executable. Each edit in `controls/NAME.mjs` must match exactly once before Pi starts. A stale edit fails the run.

The report must show the expected failure. A bug can prevent a test from reaching the measurement at all. For the Archive and History cache controls, the specified timing ratio must actually fail. An inconclusive measurement doesn’t demonstrate a slowdown.

To check an older revision, give both versions the same scenarios. For example, put the package from before `f195df6` in a temporary directory and run today’s `coordination` scenario against it:

```sh
pi-extcheck /path/to/old-package --pi "$PI_CLI" --scenarios "$PWD/extcheck" --scenario coordination
```

Expect the old version to miss `earlierAnswers`. A broken flow can be inconclusive (exit 2), not necessarily a timing failure (exit 1). The old viewer before `c503a5a` can show the next invocation’s answer; that race depends on frame timing.

## Slow scenarios

Use a temporary directory on a disk that supports hard links. For `stress` and `soak`, leave at least 9 GiB of memory and 9 GiB of disk space free. Both set an 8 GiB heap limit.

```sh
node extcheck/slow.mjs                # list the slow scenarios
TMPDIR=/var/tmp pi-extcheck . --pi "$PI_CLI" --scenario stress
```

The checker starts with one timed round and can run two more if the result is unclear or over budget. **A pass can include a visible pause.** `stress` allows 4.5 seconds during a burst and `compactions-stress` allows 4 seconds during compaction. Both require recovery afterward.

The tests deliberately delay or withhold replies to measure how Pi responds, not network, browser or desktop latency. Memory checks force garbage collection at comparison points. They can’t predict when a normal session will collect garbage or how much memory the OS will reclaim.

| Scenario | Load |
| --- | --- |
| [`stress`](stress.ts) | 1,000 agents and 240 jobs in a 4.1 GB session. |
| [`soak`](soak.ts) | Up to 112 generations of 50 agents, with earlier agents still available to resume. |
| [`archive-churn-stress`](archive-churn-stress.ts) | 12,000 saved sessions shared between profiles. |
| [`history-branches-stress`](history-branches-stress.ts) | 50,000 exchanges (200,000 entries) before the branch point. |
| [`compactions-stress`](compactions-stress.ts) | 1,800 prior compactions, 39 more in one process and a cold reopen. |
| [`browser-stress`](browser-stress.ts) | 100 agents, a million debugger events and a 48 MiB response. |
| [`computer-stress`](computer-stress.ts) | 100 agents, 200 connections and a 32,768-node accessibility tree. |
| [`events-sustained`](events-sustained.ts) | Three bursts of up to 200 jobs and 20 agents each. |
| [`store-sustained`](store-sustained.ts) | 256 measured scripts at each of 16 and 640 keys, ten concurrent listings per script. |
| [`system-sustained`](system-sustained.ts) | 1,000 changes to the active tools in one Pi process, 100 in each of ten sessions. |

### How long can a resize take during Store listings?

`store-sustained` starts with 12,000 entries and up to 5,120 Store commits. It compares the first and last 64 scripts and verifies the listing again after restart. The 500 ms responsiveness limit includes terminal resizes. With 400 measured scripts, [one hosted run](https://github.com/zenworr/bitter-pi/actions/runs/51674192352/job/159753105667) saw 518, 547 and 510 ms blocks despite a median of 7.2 ms per listing (batch time divided by ten).

On Linux with Pi 1.11, the 400-script check reached 661 ms. In a separate diagnostic run, all 14 typing cycles delayed by more than 500 ms included a resize. With Bitter Pi unloaded and no scripts running, Pi spent up to 475 ms rendering the saved conversation during a 488 ms resize. The 256-script check peaked at 395 ms in one timed round on that host. It doesn’t establish responsiveness at 400.

To repeat the longer check, change `churn(256,` to `churn(400,` in `extcheck/store-sustained.ts` in a disposable copy and run `pi-extcheck . --pi "$PI_CLI" --scenario store-sustained`.

### Does changing tools get slower in a long conversation?

`system-growth` and `system-sustained` time tool selection through the next provider call, including Pi’s own work. The separate reread measurement only times access to the prepared prompt sections.

On the Linux development host, we switched tools 100 times with 400 tools available. We compared the last 25 switches with the first 25 over three rounds. Sending the next request took about 40 ms longer with Pi 1.11 alone and 45 ms longer with Bitter Pi. Pi copies the transcript, including earlier tool declarations, before each request.

The sustained check uses `/new` between batches. It reports the highest batch median, the largest increase within a batch and the difference between the first and last batch medians. It does **not** establish latency for 1,000 switches in one conversation.

An earlier GitHub-hosted run of all 1,000 switches in one conversation (Pi 1.11, 400 tools) failed the 500 ms freeze check: the longest block was 770 ms. Typical typing delay afterward was 1.2 ms. The 100-switch comparison doesn’t tell us how much of that pause came from Pi itself.

To investigate that longer history, replace `changeTools(100, 10,` with `changeTools(1000, 1,` in `extcheck/system-sustained.ts` and run `pi-extcheck . --pi "$PI_CLI" --scenario system-sustained`. The 100-switch limits still apply and the run can exceed them or time out.

### How much does repeated compaction delay typing?

With 1,800 saved compactions and 39 new ones, one GitHub-hosted `compactions-stress` run was inconclusive: typical typing delay was 185.4 ms, below the 250 ms limit, but varied too much across rounds. A second run passed at 155.5 ms typical (2,543 ms peak), recovering to 0.6 ms (26 ms peak).

A shorter comparison on the same Linux dev host used 1,800 saved compactions and nine cycles with matching file reads. Typical typing delay was 203.4 ms (1,783 ms peak) with stock Pi’s manual `/compact` and explicit continuation, versus 200.1 ms (3,278 ms peak) with native compaction and automatic continuation. Stock Pi produced two text summaries per cycle instead of one native checkpoint and didn’t replay encrypted data. These runs don’t isolate the cost of the extension.

## Check a release build

From the temporary `bitter-pi` checkout above, build once and test the same files a user installs. Place the fixtures beside the package so terminal scenarios can load their companion extensions. This does not modify the tarball.

```sh
mkdir -p ../compiled/test
npm run pack:release -- --silent --pack-destination ..
tar xzf ../bitter-pi-*.tgz -C ../compiled --strip-components=1
cp -R extcheck ../compiled/
cp -R test/events ../compiled/test/
pi-extcheck ../compiled --pi "$PI_CLI" --driver sdk --prove
pi-extcheck ../compiled --pi "$PI_CLI" --prove
```

## In CI

Implementation changes run the standard package check, all regular terminal scenarios and all [SDK scenarios](sdk/README.md) against the compiled release. Eight runners share the terminal scenarios. Each runs one scenario at a time so they don’t compete for resources during measurements.

CI checks that every mutation still applies to the source. Change a regular scenario or its control and CI also runs that scenario’s `--prove` checks and its regression controls. SDK scenarios always run with `--prove`.

Daily and full manual checks run all regular proofs and controls. One failure doesn’t cancel other scenarios. An inconclusive check fails CI.

Mark a scenario `slow: true` to run it only on the dedicated benchmark host, without `--prove`. GitHub skips slow scenarios even when you edit them. Run any slow scenario you edit on the benchmark host. Run the entire group for [releases that could affect performance or stability at scale](../benchmarks/README.md#release-qualification).

See the [selection rules](../.github/ci.mjs), [runner groups](shard.mjs) and [pinned checker revision](../.github/actions/pi-extcheck/action.yml).
