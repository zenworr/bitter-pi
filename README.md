# Bitter Pi

Bitter Pi adds background jobs, subagents and searchable conversation history to [Pi](https://pi.dev). [Install](#install) any of the seven extensions independently. No build step or extra runtime dependencies.

The [Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html) inspired a simple design choice: let the model decide when to use each tool. If a compaction summary leaves out an error, the model can look up the original output instead of asking you to paste it again.

> **Model choice:** In my experience, this approach currently works well only with frontier models like Opus 5.5, Fable 5.2 and GPT-6.3 Astra.

## What the extensions do

| Extension | What changes in Pi |
| --- | --- |
| [Jobs](docs/jobs.md) | Run Bash commands in the background. Follow the output in `/jobs` or have Pi resume work when a command finishes. |
| [Agents](docs/agents.md) | Give another Pi session a task. Open `/agents` to see what it’s doing, send instructions, stop it or resume it later. |
| [History](docs/context.md#history) | Give the model access to messages, tool calls and results from before compaction on the current branch. |
| [Archive](docs/archive.md) | Find past conversations across projects in your local Pi, Codex, Claude Code and OpenCode history. |
| [Checkpoints](docs/context.md#checkpoints) | Use the provider’s own compaction instead of Pi’s usual text summary on supported OpenAI, Codex and Anthropic models. |
| [Session](docs/context.md#session) | Let the model check remaining context, time and estimated costs, or compact the session and continue working. |
| [Store](docs/context.md#store) | List what Pi’s Code Mode has saved with `store()` by key and size, without loading the values. |

<details>
<summary>What if I already use an extension for this?</summary>

If you’re happy with your current setup, [install only the extensions you’re missing](#install).

| If you already use… | Compare it with… |
| --- | --- |
| A subagent extension for parallel work or code review | **Agents** |
| A background shell or task runner | **Jobs** |
| An extension for looking up messages from before compaction | **History** |
| A cross-project memory or search extension | **Archive** |
| A provider-native compaction extension | **Checkpoints** |

These aren’t drop-in replacements. For example, Archive lets the model search your saved conversations rather than maintaining a separate set of memories.

</details>

## Performance

In a fresh session, all seven extensions together added about **2.5 milliseconds per reply**. Starting Pi with an empty cache took **0.64 seconds longer**.

These are median times for Pi to handle a fixed reply after startup. No tools ran, and there was no waiting for a model or network.

| Saved conversation | Stock Pi | With Bitter Pi |
| --- | ---: | ---: |
| Fresh session | 1.5 ms | 4.0 ms |
| About 1,000 exchanges | 4.0 ms | 7.4 ms |
| 180,000 exchanges (5.86 GB) | 1.65 s | 1.71 s |

The largest test simulated **900 compactions**. The saved conversation took up 5.86 GB on disk, not in the model’s context. Preparing the full transcript for search took 14.7 seconds the first time. A second request reused the file.

**Parallel work:** The default limit is 10 subagents. With the limit raised to **256**, Pi ran 256 subagents concurrently and collected their fixed replies in a median of 0.71 seconds. Real tasks also depend on your provider’s speed and rate limits.

[How we measured performance](benchmarks/README.md#scale-tests) · [Raw measurements](benchmarks/results/0.8.0.jsonl)

**Future work:** Does Bitter Pi help agents solve difficult tasks? We plan to compare their results on the same tasks with and without the extensions.

## Install

You’ll need Pi 1.10+, Node.js 24+ and Git. Jobs also requires Bash and a Unix-like environment such as Linux, macOS or WSL.

**To install all seven extensions:**

```sh
pi install git:github.com/zenworr/bitter-pi
```

- **Archive** searches other projects too. Excerpts the model reads go to its provider. [Exclude private sessions](docs/archive.md#exclusions) or leave it out.
- **Checkpoints** can use provider quota. If you switch models after an encrypted checkpoint, Pi may need access to the original model to create a readable summary.

**For just History and Jobs**, add this entry to `packages` in `~/.pi/agent/settings.json` instead:

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/history.ts", "extensions/jobs.ts"]
}
```

Use plain paths. A `+` prefix keeps all seven enabled. Restart Pi after changing the selection.

[Changelog](CHANGELOG.md) · [Performance tests](benchmarks/README.md) · [MIT](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
