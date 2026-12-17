# Bitter Pi

Bitter Pi adds background jobs, subagents and searchable conversation history to [Pi](https://pi.dev). It also gives the model more control over how it uses its context window. You can [install](#install) the seven extensions together or pick the ones you want. None require a build step or third-party runtime dependencies.

The name comes from Rich Sutton’s essay [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). Rather than build a particular workflow into Pi, I wanted to give the model more tools and let it decide when to use them. In my experience, that approach currently works well only with frontier models such as Opus 5.5, Fable 5.2 and GPT-6.3 Astra.

## What the extensions do

With [Jobs](docs/jobs.md), Pi can run Bash commands in the background and pick up where it left off when a command finishes. You can follow the output in `/jobs`.

Pi can also delegate a task to a subagent through [Agents](docs/agents.md). Each subagent works in its own Pi session. Open `/agents` to follow the conversation, send instructions or stop the run.

[History](docs/context.md#history) lets the model search the current branch for earlier messages, tool calls and results, even after compaction. [Archive](docs/archive.md) extends that search to other sessions and projects on your machine, including conversations from Codex, Claude Code and OpenCode.

The model can use [Session](docs/context.md#session) to check remaining context and estimated costs, or to request compaction and continue working. [Checkpoints](docs/context.md#checkpoints) lets Pi use the provider’s own compaction format instead of the usual text summary on supported OpenAI, Codex and Anthropic models.

If you use Code Mode, [Store](docs/context.md#store) lets the model see which keys it saved with `store()` and how large the values are before loading them.

## Install

You’ll need Pi 1.10 or later, Node.js 24 or later and Git. Jobs also needs Bash and a Unix-like environment such as Linux, macOS or WSL.

To install all seven extensions:

```sh
pi install git:github.com/zenworr/bitter-pi
```

The full installation includes Archive. Excerpts the model reads from other projects can go to your current provider. You can [exclude private sessions](docs/archive.md#exclusions) or leave Archive out.

Checkpoints can use provider quota. If you switch models after an encrypted checkpoint, Pi may need the original model to produce a readable summary.

### Installing individual extensions

If you already use a subagent extension, a background task runner or a compaction extension, you can skip its counterpart here. For example, to install only History and Jobs, use this entry in the `packages` array in `~/.pi/agent/settings.json` instead of the command above:

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/history.ts", "extensions/jobs.ts"]
}
```

If the package is already listed, replace its entry. Use plain paths as shown above. A `+` prefix leaves all seven enabled. Restart Pi after changing the selection.

## Performance

With all seven extensions installed, Pi took about **2.5 ms longer per reply** in a fresh session. Starting Pi with an empty cache took an extra 0.64 seconds.

The table shows the median time Pi took to process a fixed reply after startup. No tools ran and there were no network requests.

| Saved conversation | Stock Pi | With Bitter Pi |
| --- | ---: | ---: |
| Fresh session | 1.5 ms | 4.0 ms |
| About 1,000 exchanges | 4.0 ms | 7.4 ms |
| 180,000 exchanges | 1.65 s | 1.71 s |

The largest session took up 5.86 GB on disk. After 900 simulated compactions, Pi reopened it with a summary and eight exchanges in context. History took 14.7 seconds to prepare the full transcript for the first search. A second request reused the file.

For the parallel test, I raised the default limit of 10 subagents to **256**. Starting all 256 and collecting their scripted replies took a median of 0.71 seconds. The test held back every reply until all the agents were running. With a live model, your provider’s speed and rate limits also matter.

These figures measure local overhead. I also plan to compare how well agents solve the same difficult tasks with and without Bitter Pi.

[How we ran the tests](benchmarks/README.md#scale-tests) · [Raw measurements](benchmarks/results/0.8.0.jsonl)

[Changelog](CHANGELOG.md) · [MIT license](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
