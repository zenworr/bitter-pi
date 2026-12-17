# Bitter Pi

**Give the model capabilities, not strategies.**

Seven independent extensions for [Pi](https://pi.dev) · Zero extra runtime dependencies · [Install](#install)

> **Model fit:** In my experience, this approach currently works well only with frontier models like Opus 5.5, Fable 5.2 and GPT-6.3 Astra.

A test fails again, three compactions later. With Bitter Pi, the model can pull up the original stack trace, rerun the suite in the background or ask another Pi session to review the diff.

Bitter Pi takes its cue from the [Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html): give the model access to the evidence and let it choose the approach. No separate model plans the work, ranks memories or judges the result.

## What Bitter Pi adds to stock Pi

| Extension | What it adds |
| --- | --- |
| [History](docs/context.md#history) | Recover original messages, tool calls and results from before compaction on the current branch. |
| [Jobs](docs/jobs.md) | Run Bash in the background, inspect output in `/jobs` and optionally wake an idle session on exit. |
| [Agents](docs/agents.md) | Delegate to other Pi sessions. Steer, stop or resume them and inspect their conversations in `/agents`. |
| [Checkpoints](docs/context.md#checkpoints) | Use provider-native compaction on supported OpenAI, Codex and Anthropic models. Pi still controls automatic compaction. |
| [Session](docs/context.md#session) | Let the model inspect its context budget, time and usage, or request compaction and continue. |
| [Archive](docs/archive.md) | Search across projects using local transcripts from Pi, Codex, Claude Code and OpenCode. |
| [Store](docs/context.md#store) | List the keys and sizes of values saved with Pi’s Code Mode `store()`. |

<details>
<summary>Already using pi-subagents, pi-background, pi-native-compaction or pi-global-memory?</summary>

| If you use… | Bitter Pi covers… |
| --- | --- |
| [pi-subagents](https://github.com/tintinweb/pi-subagents) | Delegation, steering and resumption with **Agents** |
| [pi-background](https://github.com/zenworr/pi-background) | Background commands and exit notifications with **Jobs** |
| [pi-native-compaction](https://github.com/zenworr/pi-native-compaction) | Native compaction and transcript access with **Checkpoints** and **History** |
| [pi-global-memory](https://github.com/zenworr/pi-global-memory) | Cross-project conversation history with **Archive** |

Disable overlapping extensions before switching. The APIs differ. Bitter Pi doesn't include a workflow engine or arbitrary tool polling.

</details>

## Performance

Pi 1.10.0 and Node 24, using scripted replies. These are warm medians, excluding network and model latency.

| Workload | Stock Pi | All seven extensions |
| --- | ---: | ---: |
| Text turn, fresh session | 1.45 ms | 4.06 ms |
| Text turn, 5.86 GB session | 1.71 s | 1.79 s |
| Code Mode turn, same session | 2.69 s | 2.81 s |

The large session had **720,900 entries and 900 compactions**. Only 33 messages were active on reopen. Exporting the full branch on demand took 15 seconds.

**256 simultaneous subagents** took 672 ms per batch with Agents alone. All 256 reached the scripted provider before any could finish. The benchmark verified all 1,536 replies, transcripts and usage totals across six batches. The default limit is 10.

**What it costs:** All seven added 655 ms to a cold start with an empty transform cache. Their tool declarations added 11.7 KiB of JSON to the first request.

[Reproduce the benchmarks](benchmarks/README.md#scale-tests) · [Raw measurements](benchmarks/results/0.8.0.jsonl)

## Install

Requires Pi 1.10+, Node.js 24+ and Git. No build step or additional npm packages: Pi supplies the SDK and TypeBox. The Jobs extension requires Bash and POSIX process groups.

```sh
pi install git:github.com/zenworr/bitter-pi
```

This enables **all seven**. Archive can expose other projects’ conversations to the model. [Review exclusions](docs/archive.md) before first use. Checkpoints can use provider quota, and switching models may require access to the original provider.

For **only History and Jobs**, add this entry to `packages` in `~/.pi/agent/settings.json` **instead**:

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/history.ts", "extensions/jobs.ts"]
}
```

Use plain paths. A `+` prefix alone still loads everything. Restart Pi after changing the package selection.

[Changelog](CHANGELOG.md) · [Tests and benchmarks](benchmarks/README.md) · [MIT](LICENSE) · [Upstream MIT notice](licenses/pi-subagents.txt)
