# ![Bitter Pi](docs/assets/bitter-pi.svg)

Bitter Pi is a collection of nine independent extensions for the [Pi coding agent](https://pi.dev). It adds subagents, background jobs, inter-agent messaging, searchable conversation history, context management and browser access.

## Extensions

| Extension | Description |
| --- | --- |
| [Agents](docs/agents.md) | Run subagents with their own models, tools and conversations. |
| [Jobs](docs/jobs.md) | Run Bash commands and JavaScript programs in the background. |
| [History](docs/context.md#history) | Search messages, tool calls and results on the current branch, including those from before compaction. |
| [Archive](docs/archive.md) | Search local Pi, Claude Code, Codex and OpenCode sessions across projects. See [privacy and exclusions](docs/archive.md#privacy). |
| [Session](docs/context.md#session) | Track context usage, tokens and costs, and request compaction. |
| [Checkpoints](docs/context.md#checkpoints) | Use native OpenAI and Anthropic compaction when available. |
| [Store](docs/context.md#store) | List the keys and sizes of values saved in Pi’s Code Mode. |
| [System](docs/system.md) | Replace Pi’s default system prompt with instructions based on the active tools. |
| [Browser](docs/browser.md) | Inspect and control your signed-in browser through the Chrome DevTools Protocol. |

## Installation

Requires Pi 1.10 or later and Node.js 24 or later. No third-party runtime dependencies.

If you installed the standalone Bitter Browser Pi package, [follow the migration steps](docs/browser.md#upgrading-from-the-standalone-pi-package) before installing or updating Bitter Pi.

```sh
pi install git:github.com/zenworr/bitter-pi
```

This installs all nine Pi extensions. Start Pi or run `/reload` in an existing session. Use `pi config` to enable or disable individual extensions.

Installing Bitter Pi doesn’t grant browser access. That requires [setting up Bitter Browser](docs/browser.md#installing-bitter-browser-on-linux) on the machine running the browser.

### Installing individual extensions

To load only specific extensions, add the following entry to `packages` in `~/.pi/agent/settings.json`. Replace the existing Bitter Pi entry if present.

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/agents.ts", "extensions/jobs.ts"]
}
```

Use the [extension filenames](extensions) without a `+` prefix. A `+` adds to the default selection, which already includes all nine.

## Usage

### Agents and jobs

The model starts a subagent with `agent_run` or a job with `job_run`. Both return immediately, so you can keep working in the main conversation. Each task can notify Pi when it finishes, even if the conversation is idle.

| Command | Actions |
| --- | --- |
| `/agents` | Start, message, stop or resume subagents. Inspect transcripts and manage profiles. |
| `/jobs` | Follow live command output, inspect logs and stop jobs. |

Bash jobs run on Linux, macOS and other Unix-like systems with Bash, including WSL. JavaScript jobs run in Pi’s Code Mode and can call Pi tools and connected MCP servers without a model request for each step.

Agents and Jobs share [four tools](docs/coordination.md) for listing tasks (`processes`), sending input (`send`), receiving messages and results (`wait`) and cancelling work (`stop`).

### Conversation history

When Pi condenses a conversation to fit the model’s context window, History keeps the original messages and tool results searchable. Archive extends the search to other sessions and projects. Both return local files the model can filter before reading the results into context.

Excerpts can go to your current model provider. [Exclude private sessions](docs/archive.md#exclusions) before the first Archive search.

### Browser

The experimental [Browser extension](docs/browser.md) lets Pi inspect pages, run JavaScript and capture screenshots in your existing tabs. Use the Bitter Browser toolbar switch to grant access for a set time or until you turn it off.

**While access is on, any program running as your user can read private data and act on your behalf.** Forwarding the socket extends that access to the other machine.

## Design

**Give the model capabilities, not strategies.**

Bitter Pi takes its name from Rich Sutton’s [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). The premise is that tools for delegation, communication and recall will outlast any particular advice about how to use them. The model decides when to delegate, what to run in parallel, which messages to retrieve and how to inspect a page. Project-specific rules belong in your own instructions.

### Why not just Bash?

Bash can run a process in the background. It can’t, on its own, wake an idle Pi conversation when the process exits, route a message to a subagent or tell which branch of a conversation you’re on. Bitter Pi provides that integration and leaves file processing, filtering and scripting to existing tools.

## Performance

Median time to edit a file and validate the change over 22 prompts on Linux, excluding model and network latency:

| Previous exchanges | Stock Pi | Bitter Pi 1.0.0 (all eight extensions) |
| ---: | ---: | ---: |
| 1,000 | 85 ms | 98 ms |
| 10,000 | 195 ms | 218 ms |
| 100,000 | 2.42 s | 2.60 s |

In the [Browser benchmark](benchmarks/README.md#browser), returning an 8,193-node accessibility tree through Code Mode put 40,587 bytes of truncated output into context. A JavaScript summary took 83 bytes. A path to the complete JSON file took 117–118 bytes.

[Benchmarks and methodology](benchmarks/README.md) · [Model evaluations](evals/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) · [Upstream notice for Agents](licenses/pi-subagents.txt) · [Browser reference licenses](src/browser/reference/README.md)
