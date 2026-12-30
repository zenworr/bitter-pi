# Checking embedded Pi sessions

Can two conversations share a Node process and working directory without mixing up tools, skill files or results? Run [pi-extcheck](https://github.com/zenworr/pi-extcheck) with `--driver sdk` to test the public SDK entries directly, without opening a terminal.

Follow the [terminal setup](../README.md) to install the pinned checker and Pi with Node 24 on Linux. From the temporary Bitter Pi checkout, list the scenarios, check two kinds of access, or run the full suite:

```sh
check=../pi-extcheck/pi-extcheck
"$check" . --driver sdk --list
"$check" . --driver sdk --scenario models --scenario skills --prove
"$check" . --driver sdk --prove --json
```

Each scenario loads the public SDK entries from source or a compiled package and opens real Pi sessions with scripted providers. Bash jobs execute local commands in the checker’s Linux sandbox. You don’t need credentials, a live model or connected devices. The tests set enough Code Mode workers for their scripts to run together. Those counts aren’t SDK defaults or measurements of capacity.

The checker uses the SDK installed alongside Pi. Pass `--pi /path/to/node_modules/.bin/pi` to choose another installation. To test an [installed release](../../docs/sdk.md#install), point the checker at the package and supply the scenarios from this checkout:

```sh
"$check" /path/to/node_modules/bitter-pi --driver sdk --scenarios extcheck/sdk --prove --json
```

To compare two versions, put the older package in `../previous`. Both must support the same workload. Run one comparison at a time on a quiet host. If the result is inconclusive, try `--pairs 9`.

```sh
"$check" . --driver sdk --scenario peers --against ../previous --json
```

## Capability checks

Each host opens its own top-level session. The checks look at what the session can actually do, not just what its tool descriptions say. With [`--prove`](#proofs), the checker also introduces specific mistakes to see whether each test catches them.

| Scenario | What must happen | Mistakes the test must catch |
| --- | --- | --- |
| [`bash`](bash.ts) · Jobs without Agents | Two hosts open pipes, inspect their process lists, send UTF-8 input in parts, close stdin and collect the exact output and exit status. A third has Code Mode but no shell access. It can neither run a command nor write to the first host’s job. Closing a session with a new pipe open must cancel its job. | Pass an extra environment variable to Bash or grant the third host a shell. |
| [`skills`](skills.ts) · Agents without Jobs | Two hosts offer different files under the same skill name. Each agent uses `read` on the path Pi advertises. Changing the original skill list, reloading or disabling extensions must leave the right skill available. Isolation, disabled skills or loss of `read` must hide the catalog. | Give one host the other’s catalog or enable skills for a profile that disables them. |
| [`models`](models.ts) | Of the three configurations tested, only `createJobCodemode({ models: true })` lets a nested job call the classifier. Neither disabling models nor enabling them only in Pi’s foreground driver grants that access. The answer must reach the caller and the five tokens of usage must belong to the inner job ID. | Switch driver factories without changing foreground access. The test deliberately uses misleading descriptions. |
| [`context`](context.ts) · System, Session, History, Archive, Store and Jobs | Code Mode passes History and Archive file paths to a Bash job and saves the exported user messages in Store. The files must expire before the next prompt. Each session must still retrieve its own notes. | Point one session at the other’s archive. |

## Concurrent workloads

The checker schedules and times work outside Node so it can observe delays before Node starts handling a request. The time limits below apply to these tests, not to your application.

### Opening a session during delegation (`nesting`)

[Session B opens while A’s delegate starts](nesting.ts), with Agents and Jobs registered in reverse order. B must remain independent. Two parent scripts wait until both delegates reach their providers. Each delegate then runs a script of its own. With four workers, each host operation must run once and only its filtered result may reach its parent. The proof removes B’s filter.

### Closing one session while another runs (`peers`)

[Both hosts](peers.ts) use the same tool names. Each sends a distinct marker through an agent, a JavaScript job and a second agent, then back to the caller. The test checks which implementation ran, which operations were excluded and how each process ended.

1. Hold the last provider request in A while B repeats the whole sequence. The `peer` time includes B’s entire repeat, not just its first request.
2. Verify that A’s prompt is still open and its lead agent is waiting for the job. A separate run with a detached job shows why the `before-drain` event alone isn’t enough: it can also fire when the prompt finishes without waiting.
3. Close A. Its provider must receive the abort within 750 ms, both agents must stop and the job must be cancelled. `join` measures the remaining cleanup. Its one-second limit matches the time JavaScript jobs have to stop cooperatively.
4. Run B again. Any later request or operation from A fails the check.

### Replacing a session with a read in progress (`session`)

[Compare the same work with and without Session](session.ts). A returns a 64 KiB or 2 MiB document while B requests 32 bytes. Scheduling B before releasing A includes dispatch delays. It doesn’t guarantee both reach the provider at once.

Six times per round, the checker opens a replacement while a cancelled read is still pending. It times opening, dispatch to the first provider call, answer delivery after release and completion of the old read separately. Neither the old prompt nor its late result may appear in the replacement.

Two checks with stock Pi close a session during `before_agent_start` and during a held provider request. They don’t cover earlier input or credential hooks.

## Proofs

`--prove` first needs a clean run. It then removes the package and tries each other deliberate failure separately. Timed scenarios must detect a stall in `peer` or `pair`.

For `peers`, one proof routes A’s job to B’s marker (`wrong-binding`). Another intercepts `abort()` on the session with the held request (`missed-abort`). Only this second proof uses the private map of child sessions. After the deadline, cleanup restores the method and cancels the request.

Check the JSON findings, proof results, counts and timing samples. A proof must fail for the expected reason. A checker error, timeout or unrelated failure doesn’t count. Inconclusive is not a pass.
