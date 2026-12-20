# Bitter Pi

**Give the model capabilities, not strategies.**

Bitter Pi is a set of eight extensions for [Pi](https://pi.dev), a coding agent that runs in your terminal. You can keep working with Pi while your tests run, get a second opinion on a patch or look up a command from last week’s chat.

## Install

You’ll need Pi 1.10 or later and Node.js 24 or later. Bitter Pi has no third-party runtime dependencies.

```sh
pi install git:github.com/zenworr/bitter-pi
```

This installs all eight extensions, including [Archive](docs/archive.md). Archive lets Pi search chats from other projects on this machine. Excerpts can go to your current model provider. You can [exclude private chats](docs/archive.md#exclusions) before the first search or [install just the extensions you want](#installing-individual-extensions).

## Run tests in the background

With the [Jobs](docs/jobs.md) extension, you can ask Pi to run a Bash command while you work on something else:

> Run the full test suite in the background. While it’s running, draft a pull request description from the diff. Let me know if anything fails.

Type `/jobs` to follow the test output or stop the run. Keep Pi open until the tests finish. Closing Pi stops the job.

### Why not just Bash?

Bash can run `npm test` in the background and write the output to a file. If Pi finishes the draft and goes idle, though, writing to a file won’t wake it up.

With Jobs, Pi can [ask for a notification](docs/jobs.md#what-happens-when-a-job-finishes) when the command finishes. That gives it a chance to read the log and explain any failures without waiting for you to come back and ask.

## Ask another agent to review a patch

> I’d like a second opinion on the checkout fix. Give the reviewer the bug report and the diff, but leave out our discussion.

With [Agents](docs/agents.md), Pi starts another agent in a separate session. This *subagent* sees the assignment but doesn’t automatically get your chat history. That lets the reviewer examine the code without seeing your theory about the bug. You can also [share the discussion](docs/agents.md#instructions-and-conversation-access) or [choose a different model](docs/agents.md#choosing-a-model) for the review.

Type `/agents` to follow the review, [send a message](docs/agents.md#messages-and-questions) or resume the conversation later. If the reviewer finds that clicking **Place order** twice creates two orders, try asking it to write a failing test.

A test run and a review can happen in parallel. If a test fails, Pi can pass the error straight to the reviewer.

<details>
<summary>How Pi coordinates jobs and subagents</summary>

`job_run` starts a command or a program. `agent_run` gives an agent a task. Both return an ID right away, so Pi can start one without waiting for the other to finish.

| Tool | What Pi can do with it |
| --- | --- |
| `wait` | Collect both results, take whichever finishes first or listen for a question. |
| `send` | Message an agent or a JavaScript job, or write to a command’s standard input if it’s open. |
| `stop` | Cancel the review and any work the reviewer started. |
| `processes` | Find a running job or look up a previous answer. |

`processes` returns the path to a file the model can search locally. Even after hundreds of test runs, Pi can find one failed run without bringing every result into the conversation.

</details>

## Background scripts that use Pi’s tools

If Pi has a tool for reading Slack, you can ask it to [watch a thread for replies](docs/jobs.md#javascript-and-mcp). The model writes a short script that checks the thread once a minute and reports back when someone answers. Each check runs without a model request.

Pi’s *Code Mode* lets the model call tools from JavaScript. The Jobs extension runs the script in the background.

In the main conversation, Code Mode scripts can save results for later. The [Store](docs/context.md#store) extension shows the model what’s saved and how large each item is before it decides what to load.

## Find a command from an earlier conversation

> What was the `ffmpeg` command we used last week to get my screen recording under 10 MB? I think I was using Claude Code.

[Archive](docs/archive.md) searches conversations saved on your machine by Pi, Claude Code, Codex and OpenCode. Once Pi finds the right chat, it can read the commands and their output. If it took five tries, Pi can look for the file size `ffmpeg` reported after each one.

For the current chat, [History](docs/context.md#history) gives Pi a transcript it can search with ordinary tools like `grep`. If you used Pi’s `/tree` command to go back and try a different approach, the transcript follows only the path you took to get here. A passing test on a branch you abandoned won’t turn up in the search.

## Long conversations and compaction

The text a model can see at any one time is called its *context*. When the context is nearly full, Pi normally replaces older messages with a summary. This is called *compaction*. With History, Pi can still look up the exact error you pasted at the start or check the output of a command the summary left out.

[Session](docs/context.md#session) lets the model check how much room it has left and request compaction at a convenient time, such as after finishing a review. Expand a Session result to see token counts and estimated costs, including work by subagents.

[Checkpoints](docs/context.md#checkpoints) lets Pi use the model provider’s own compaction format when available. You can still ask for a text summary with specific instructions, for example `/compact Keep the steps to reproduce the bug`.

<details>
<summary>OpenAI and Anthropic support for Checkpoints</summary>

OpenAI and Anthropic API keys work directly in Pi. With a ChatGPT subscription, sign in through Pi or use Codex. For a Claude subscription, use a Claude Code provider that supports signed compaction, such as [pi-claude-code](https://github.com/zenworr/pi-claude-code).

OpenAI checkpoints can be encrypted. If you [switch models](docs/context.md#switching-models), Pi may need access to the original model to produce a readable summary.

</details>

## System

Pi gives the model a set of instructions called a *system prompt*. The [System](docs/context.md#system) extension replaces Pi’s default prompt. For instance, it explains how to delegate work and lets the model decide when to ask for help.

A one-line patch might fix a typo or change who can read a private document. I’d pay for a second opinion on the permissions change. For the typo, I’d rather Pi just fix it.

Bitter Pi takes its name from Rich Sutton’s essay [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). As models improve, I expect the tools to stay useful longer than my advice about when to use them. In my experience, leaving those decisions to the model works well only with frontier models such as Opus 5.5, Fable 5.2 and GPT-6.3 Astra.

<details>
<summary>Compare Pi’s default system prompt with Bitter Pi’s</summary>

These excerpts come from Pi 1.10.0 with Code Mode and the other seven extensions enabled. Both setups give the model the same tool definitions. A dash marks a passage with no counterpart in Pi’s default prompt.

| Pi’s original system prompt| Bitter Pi’s system prompt |
| --- | --- |
| You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code. | You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context. |
| Use edit for targeted changes. Batch changes to one file in a single call.<br><br>Each `edits[].oldText` must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions. | Each `edits[].oldText` must match exactly once in the original file. Matches must not overlap. |
| Use `codemode` to batch independent tool calls (`Promise.allSettled`), chain them, or filter large output, instead of many separate calls. | Code Mode runs JavaScript in a sandbox. You can batch tool calls in one script, run independent calls concurrently and pass results from one call to the next. You can filter results before they enter your context and store values for later scripts on this branch. |
| — | You can run Bash commands or Code Mode scripts in the background and receive a notification when a job finishes. |
| — | You can delegate work to subagents. Each has its own context and can work independently while you continue. |
| — | The processes tool lists peers and results. The send and wait tools let you exchange messages. You can also wait for work to finish. |
| — | The session tool shows how much context you have used and how much remains. It also reports the automatic compaction threshold, elapsed time, token usage and estimated costs. |
| — | You can request compaction to reduce the size of your working context and continue where you left off. The compact tool must be called on its own. |
| — | The history tool gives you access to the full conversation on this branch, including messages, tool calls and results from before compaction. |
| — | The archive tool lets you search other sessions across projects on this machine. |
| Before implementing harness changes, read the relevant docs and examples in full, following related cross-references. | You can extend Pi with your own tools, extensions, skills and themes, or embed Pi in an application through its SDK. |

</details>

Your project instructions and skills still apply. If you supply your own system prompt, Pi uses it instead. To keep Pi’s default prompt, disable `extensions/system.ts` in `pi config` and run `/reload`.

## Installing individual extensions

To install just Jobs and History, add this entry to the `packages` array in `~/.pi/agent/settings.json`. If Bitter Pi is already listed, replace its entry.

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/jobs.ts", "extensions/history.ts"]
}
```

Use the [extension filenames](extensions) without a `+` prefix. A `+` would leave all eight enabled.

Bash jobs run on Unix-like systems with Bash, including Linux, macOS and WSL. JavaScript jobs require Code Mode.

## Performance

We timed Pi reading two files, editing a setting and checking the result. The table shows median times over 22 prompts on Linux. We used scripted replies to exclude network and model latency.

| Previous exchanges in the conversation | Pi alone | Pi with all eight extensions |
| ---: | ---: | ---: |
| 1,000 | 85 ms | 98 ms |
| 10,000 | 195 ms | 218 ms |
| 100,000 | 2.42 s | 2.60 s |

We also [tested the terminal](benchmarks/README.md#a-586-gb-session-with-470-live-tasks) in a 5.86 GB conversation with 220 agents and 250 Bash jobs running. When many finished at once, the longest delay between a keystroke and Pi’s response in the terminal was 2.30 seconds.

[Benchmarks](benchmarks/README.md) · [Raw measurements](benchmarks/results/1.0.0.jsonl) · [Model evaluations](evals/README.md)

[Changelog](CHANGELOG.md) · [Updating scripts and profiles](CHANGELOG.md#updating-scripts-and-profiles) · [MIT license](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
