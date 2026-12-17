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

With all seven extensions installed, Pi took about **2.5 ms longer per reply** in a fresh session. Starting Pi with an empty cache took an extra 0.64 seconds.

Times below are medians for a scripted reply after startup, excluding tools and network latency.

| Saved conversation | Stock Pi | With Bitter Pi |
| --- | ---: | ---: |
| Fresh session | 1.5 ms | 4.0 ms |
| About 1,000 exchanges | 4.0 ms | 7.4 ms |
| 180,000 exchanges | 1.65 s | 1.71 s |

The largest session occupied 5.86 GB on disk. After 900 simulated compactions, Pi reopened it with a summary and eight exchanges in context. History took 14.7 seconds to prepare the full transcript for search and reused it on the next request.

In a separate test, Pi started **256 subagents** and collected their scripted replies in a median of 0.71 seconds. We raised the default limit from 10 and held back all replies until every subagent was running.

A future evaluation will compare how well agents solve the same difficult tasks with and without Bitter Pi.

[How we ran the tests](benchmarks/README.md#scale-tests) · [Raw measurements](benchmarks/results/0.8.0.jsonl)

[Changelog](CHANGELOG.md) · [MIT license](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
