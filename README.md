# Bitter Pi

Bitter Pi adds background jobs, subagents, searchable conversation history and more control over compaction to [Pi](https://pi.dev). Its eight extensions have no third-party runtime dependencies. You can [install](#install) them together or individually.

The name comes from Rich Sutton’s essay [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). The model decides how to divide up the work and what information to bring into context. In my experience, this works well only with frontier models such as Opus 5.5, Fable 5.2 and GPT-6.3 Astra.

## What the extensions do

[Jobs](docs/jobs.md) runs Bash commands and Code Mode scripts in the background. A [JavaScript job](docs/jobs.md#javascript-and-mcp) can check a Slack thread through MCP and notify Pi when someone replies, without asking a model to check each time. Open `/jobs` to see the output.

[Agents](docs/agents.md) lets Pi delegate work to subagents, each with its own session. Open `/agents` to follow a conversation, send instructions or resume a saved run.

To search a batch of results, Pi can get a read-only JSONL file of [agent answers](docs/agents.md#results-and-evidence) or [job states and log paths](docs/jobs.md#finding-jobs). It can filter the file locally and bring just the relevant rows into context. Neither tool requires History.

[History](docs/context.md#history) lets the model search the current branch for earlier messages, tool calls and results, even after compaction. [Archive](docs/archive.md) extends that search to other sessions and projects on your machine, including conversations from Codex, Claude Code and OpenCode.

The model can use [Session](docs/context.md#session) to check remaining context and estimated costs, or to request compaction and continue working.

[Checkpoints](docs/context.md#checkpoints) lets Pi use native compaction on supported OpenAI and Anthropic models. You can use an API key or a subscription with either provider. ChatGPT subscriptions work directly in Pi and through Codex. Claude subscriptions require a [Claude Code provider that supports signed compaction](https://github.com/zenworr/pi-claude-code).

[Store](docs/context.md#store) lists the keys and sizes of values saved in Code Mode without loading their contents.

## System

[System](docs/context.md#system) replaces Pi’s default instructions. It describes what the agent can do without telling it when to delegate, run commands in the background or compact its context.

We captured both prompts in Pi 1.10.0 with Code Mode and the other seven extensions enabled. These are excerpts. A dash means Pi’s original prompt has no corresponding passage. Both configurations send identical tool definitions.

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

Both prompts include the paths to Pi’s manual, documentation and examples. System keeps your project instructions and skills. If you already use `SYSTEM.md` or `--system-prompt`, your prompt takes precedence.

## Install

Bitter Pi requires Pi 1.10+ and Node.js 24+. Bash jobs require Bash on Linux, macOS, WSL or another Unix-like environment. JavaScript jobs require Code Mode.

```sh
pi install git:github.com/zenworr/bitter-pi
```

The full package includes System. To keep Pi’s original prompt, run `pi config`, disable `extensions/system.ts` under Bitter Pi and run `/reload`.

With Archive enabled, excerpts from other projects can reach your current model provider. You can [exclude private sessions](docs/archive.md#exclusions) or leave Archive out.

If you switch models after an encrypted OpenAI checkpoint, Pi may need the original model to produce a readable summary.

### Installing individual extensions

If you already use a subagent extension, background task runner or compaction extension, you can skip the equivalent here. To install only History and Jobs, put this entry under `packages` in `~/.pi/agent/settings.json` instead:

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/history.ts", "extensions/jobs.ts"]
}
```

Replace any existing Bitter Pi entry. A `+` prefix on the paths leaves all eight extensions enabled.

## Performance

We timed the same configuration change in stock Pi and with all eight extensions enabled. Pi read two files, edited one, ran a validator in Bash and checked the result in Code Mode. The tools ran against real files. We scripted the model’s replies to keep network and inference time out of the comparison.

| Previous exchanges | Stock Pi | With Bitter Pi |
| --- | ---: | ---: |
| 1,000 | 81 ms | 91 ms |
| 10,000 | 193 ms | 228 ms |
| 100,000 | 2.32 s | 2.27 s |

These are medians over 22 prompts per configuration. The largest session contained 1,000 compaction records. At that size, both versions could pause noticeably while processing a prompt. The longest pause per prompt was typically about 0.8 seconds in both.

We measured how long Pi took to draw a conversation with 80 tool calls. With Bitter Pi installed, scrolling three lines took about 0.11 ms and adding a line to a streaming reply took about 1.1 ms. These times exclude terminal I/O.

We ran **32 subagents and eight background jobs** while the main session checked two files. That check took about 56 ms, up from 8 ms without background work. In a separate [scale test](benchmarks/README.md#scale-tests), we raised the default limit of 10 subagents to 256 and ran all 256 concurrently.

Two [JavaScript jobs](benchmarks/README.md#sustained-polling) each checked a local MCP thread 1,025 times without a model request. Each held a worker and a separate MCP connection until it returned the new reply.

The [performance report](benchmarks/README.md#active-sessions) also covers startup, memory, prompt size, cache reuse and a 5.86 GB session. These tests measure local overhead, not the quality of the model’s answers.

[Raw measurements](benchmarks/results/0.11.0.jsonl) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
