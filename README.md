# Bitter Pi

Bitter Pi adds background jobs, subagents, searchable conversation history and more control over compaction to [Pi](https://pi.dev). You can [install](#install) all eight extensions together or choose the ones you want.

Bitter Pi takes its name from Rich Sutton’s essay [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). The extensions give the model tools to manage its work and context, then leave it to decide how to use them. In my experience, this works well only with frontier models such as Opus 5.5, Fable 5.2 and GPT-6.3 Astra.

## What the extensions do

### Working in parallel

[Jobs](docs/jobs.md) runs Bash commands in the background. Pi can start a long test run and keep working while you follow the output in `/jobs`. With Code Mode enabled, jobs can also run JavaScript programs that call Pi tools. A script can [check a Slack thread](docs/jobs.md#javascript-and-mcp) through MCP and notify Pi when someone replies, without a model request for each check.

With [Agents](docs/agents.md), Pi can delegate a task to a subagent in its own session. You can follow the conversation in `/agents`, send a message or resume a saved run. Pi can [search a batch of answers](docs/agents.md#searching-a-batch-of-answers) locally and bring just the relevant parts into context.

### Finding earlier work

[History](docs/context.md#history) lets Pi search the current branch for messages, tool calls and results, including those that fell out of context during compaction. [Archive](docs/archive.md) searches across sessions and projects on your machine, including conversations from Codex, Claude Code and OpenCode.

[Store](docs/context.md#store) lists the names and sizes of values saved in Code Mode so the model can decide which ones to load.

### Context and instructions

[Session](docs/context.md#session) lets the model check how much context it has left and request compaction when it needs more room. Expand a Session result to see token counts and estimated costs for the main conversation and its subagents.

[Checkpoints](docs/context.md#checkpoints) lets Pi use native compaction on supported OpenAI and Anthropic models. Both providers support API keys and subscriptions.

- **OpenAI:** ChatGPT subscriptions work directly in Pi and through Codex. If you [switch models](docs/context.md#switching-models) after an encrypted checkpoint, Pi may need the original model to produce a readable summary.
- **Anthropic:** Claude subscriptions require a [Claude Code provider that supports signed compaction](https://github.com/zenworr/pi-claude-code). The Anthropic API works directly in Pi.

[System](#system) replaces Pi’s default instructions. It describes what the model can do without prescribing a workflow.

## Install

You’ll need Pi 1.10 or later and Node.js 24 or later. Bash jobs run on Linux, macOS, WSL and other Unix-like systems with Bash. JavaScript jobs require Code Mode.

To install all eight extensions:

```sh
pi install git:github.com/zenworr/bitter-pi
```

With Archive enabled, text from other projects can reach your current model provider. [Exclude private sessions](docs/archive.md#exclusions) before the first search or leave Archive out.

To keep Pi’s default instructions, disable `extensions/system.ts` under Bitter Pi in `pi config` and run `/reload`. If you already supply your own system prompt, Pi uses it instead.

### Installing individual extensions

If you already use a subagent or compaction extension, you can leave its equivalent out. For example, to install just History and Jobs, put this entry in the `packages` array in `~/.pi/agent/settings.json`, replacing any existing Bitter Pi entry:

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/history.ts", "extensions/jobs.ts"]
}
```

Use the paths as shown. A `+` prefix would leave all eight extensions enabled.

## System

Pi’s default prompt recommends batching tool calls in Code Mode. [System](docs/context.md#system) explains how batching works and lets the model decide when to use it. It keeps tool requirements such as the exact match needed for an edit, along with your project instructions, skills and the paths to Pi’s documentation and examples.

Here are excerpts from Pi 1.10.0 with Code Mode and the other seven extensions enabled. Both prompts go to the model with the same tool definitions. A dash means there’s no corresponding passage in Pi’s default prompt.

| Pi’s original system prompt | Bitter Pi’s system prompt |
| --- | --- |
| You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code. | You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context. |
| Use edit for targeted changes. Batch changes to one file in a single call.<br><br>Each `edits[].oldText` must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions. | Each `edits[].oldText` must match exactly once in the original file. Matches must not overlap. |
| Use `codemode` to batch independent tool calls (`Promise.allSettled`), chain them, or filter large output, instead of many separate calls. | Code Mode runs JavaScript in a sandbox. You can batch tool calls in one script, run independent calls concurrently and pass results from one call to the next. You can filter results before they enter your context and store values for later scripts on this branch. |
| — | You can run Bash commands or Code Mode scripts in the background and receive a notification when a job finishes. |
| — | You can delegate work to subagents. Each has its own context and can work independently while you continue. |
| — | The session tool shows how much context you have used and how much remains. It also reports the automatic compaction threshold, elapsed time, token usage and estimated costs. |
| — | You can request compaction to reduce the size of your working context and continue where you left off. The compact tool must be called on its own. |
| — | The history tool gives you access to the full conversation on this branch, including messages, tool calls and results from before compaction. |
| — | The archive tool lets you search other sessions across projects on this machine. |
| Before implementing harness changes, read the relevant docs and examples in full, following related cross-references. | You can extend Pi with your own tools, extensions, skills and themes, or embed Pi in an application through its SDK. |

## Performance

To measure how much time the extensions add to an edit, we had Pi read two files, change a setting and verify the result with Bash and Code Mode. We used real files and scripted replies to exclude network and model latency.

| Previous exchanges | Stock Pi | With Bitter Pi |
| --- | ---: | ---: |
| 1,000 | 81 ms | 91 ms |
| 10,000 | 193 ms | 228 ms |
| 100,000 | 2.32 s | 2.27 s |

Each time is the median of 22 prompts. Long conversations could cause noticeable pauses even after compaction. In the largest session, which included 1,000 compactions, the longest pause per prompt was typically about 0.8 seconds with or without Bitter Pi.

We also measured how long Pi took to check two files while **32 subagents and eight Bash jobs** ran in the background. With all eight extensions installed, the check took about 56 ms under load and 8 ms with nothing else running.

The [performance report](benchmarks/README.md#active-sessions) also covers startup, scrolling, memory use, JavaScript jobs and [sessions up to 5.86 GB](benchmarks/README.md#scale-tests). For tests of how well models use the tools and recover information after compaction, see [Evals](evals/README.md).

[Raw measurements](benchmarks/results/0.11.0.jsonl) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
