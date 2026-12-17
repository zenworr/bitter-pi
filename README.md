# Bitter Pi

Bitter Pi adds background jobs, subagents, searchable conversation history and more control over compaction to [Pi](https://pi.dev). Its seven extensions have no third-party runtime dependencies. You can [install](#install) them together or individually.

The name comes from Rich Sutton’s essay [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). The model decides how to divide up the work and what information to bring into context. In my experience, this works well only with frontier models such as Opus 5.5, Fable 5.2 and GPT-6.3 Astra.

## What the extensions do

With [Jobs](docs/jobs.md), Pi can run Bash commands in the background and pick up where it left off when a command finishes. You can follow the output in `/jobs`.

[Agents](docs/agents.md) lets Pi delegate work to subagents, each with its own session. Open `/agents` to follow a conversation, send instructions or stop a run.

[History](docs/context.md#history) lets the model search the current branch for earlier messages, tool calls and results, even after compaction. [Archive](docs/archive.md) extends that search to other sessions and projects on your machine, including conversations from Codex, Claude Code and OpenCode.

The model can use [Session](docs/context.md#session) to check remaining context and estimated costs, or to request compaction and continue working.

[Checkpoints](docs/context.md#checkpoints) lets Pi use native compaction on supported OpenAI and Anthropic models. You can use an API key or a subscription with either provider. ChatGPT subscriptions work directly in Pi and through Codex. Claude subscriptions require a [Claude Code provider that supports signed compaction](https://github.com/zenworr/pi-claude-code).

[Store](docs/context.md#store) lists the keys and sizes of values saved in Code Mode without loading their contents.

## Install

Bitter Pi requires Pi 1.10+ and Node.js 24+. For Jobs, you’ll also need Bash on Linux, macOS, WSL or another Unix-like environment.

```sh
pi install git:github.com/zenworr/bitter-pi
```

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

Replace any existing Bitter Pi entry. A `+` prefix on the paths leaves all seven extensions enabled.

## Performance

We timed the same configuration change in stock Pi and with all seven extensions enabled. Pi read two files, edited one, ran a validator in Bash and checked the result in Code Mode. The tools ran against real files. We scripted the model’s replies to keep network and inference time out of the comparison.

| Previous exchanges | Stock Pi | With Bitter Pi |
| --- | ---: | ---: |
| 1,000 | 82 ms | 96 ms |
| 10,000 | 187 ms | 231 ms |
| 100,000 | 2.20 s | 2.24 s |

These are medians over 22 prompts per configuration. The largest session contained 1,000 compaction records. At that size, both versions could pause noticeably while processing a prompt. The longest pause per prompt was typically about 0.77 seconds in both.

We also measured how long Pi took to draw a conversation with 80 tool calls. With Bitter Pi installed, scrolling three lines took about 0.14 ms and adding a line to a streaming reply took 1.13 ms. These times exclude terminal I/O.

We also ran **32 subagents and eight background jobs** while the main session checked two files. That check took about 51 ms, up from 8 ms without background work. In a separate [scale test](benchmarks/README.md#scale-tests), we raised the default limit of 10 subagents to 256 and ran all 256 concurrently.

The [performance report](benchmarks/README.md#active-sessions) also covers startup, memory, prompt size, cache reuse and a 5.86 GB session. A future evaluation will compare how well agents solve the same difficult tasks with and without Bitter Pi.

[Raw measurements](benchmarks/results/active.jsonl) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
