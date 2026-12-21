# ![Bitter Pi](src/browser/extension/bitter-pi.svg)

Bitter Pi is a collection of independent extensions for the [Pi coding agent](https://pi.dev). Use them together or load just the ones you need.

## Extensions

| Extension | Description |
| --- | --- |
| [Agents](docs/agents.md) | Run subagents with their own models, tools and conversations. |
| [Jobs](docs/jobs.md) | Run Bash commands and JavaScript programs in the background. |
| [History](docs/context.md#history) | Export the current branch, including messages and tool results from before compaction. |
| [Archive](docs/archive.md) | Export saved Pi, Claude Code, Codex and OpenCode conversations across projects. See [privacy and exclusions](docs/archive.md#privacy). |
| [Session](docs/context.md#session) | Track context usage, tokens and costs, and request compaction. |
| [Checkpoints](docs/context.md#checkpoints) | Use native OpenAI and Anthropic compaction when available. |
| [Store](docs/context.md#store) | List the keys and sizes of values saved in Pi’s Code Mode. |
| [System](docs/system.md) | Replace Pi’s default system prompt with instructions based on the active tools. |
| [Browser](docs/browser.md) | Inspect pages, run JavaScript and capture screenshots in your browser. |

## Installation

Requires Pi 1.10 or later and Node.js 24 or later. The extensions need no additional npm packages at runtime.

```sh
pi install git:github.com/zenworr/bitter-pi
```

This installs all nine extensions. Use `pi config` to choose which ones to load. Start Pi or run `/reload` to apply changes. **Reloading stops running subagents and jobs and clears job logs.**

Browser access is available on **macOS (Apple Silicon and Intel)** and **Linux**. [Set up Bitter Browser](docs/browser.md#installing-bitter-browser) separately with a Chromium-based browser and Python 3.9 or later.

### Enabling Code Mode

Pi’s Code Mode lets the model call tools from JavaScript and return just the results it needs. It’s required for JavaScript jobs and Store. To enable it for one session, start Pi with `pi --tools +codemode`. To enable it by default, add `"defaultTools": ["+codemode"]` to `~/.pi/agent/settings.json`. If `defaultTools` already lists tools by name, add `codemode`. If it contains only `+` and `-` entries, add `+codemode`.

### Loading selected extensions

To load only Agents and Jobs, put this entry in the `packages` array in `~/.pi/agent/settings.json`, replacing any existing Bitter Pi entry:

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/agents.ts", "extensions/jobs.ts"]
}
```

Choose from the [extension filenames](extensions), then start Pi or run `/reload`.

## Usage

### Agents and jobs

Ask Pi to delegate a task or run a command in the background. You can keep working in the main conversation. A completion notice can start another model turn, even if the conversation is idle. Notices are on by default for subagents and off for jobs.

| Command | Actions |
| --- | --- |
| `/agents` | Choose a profile, start a subagent, browse its conversation, send a message, stop it or resume it. |
| `/jobs` | Follow recent output, find log files and stop jobs. |

Bash jobs run on Linux, macOS and other Unix-like systems with Bash, including WSL. JavaScript jobs run in Pi’s Code Mode and can call Pi tools and connected Model Context Protocol (MCP) servers without a model request for each step.

Agents and Jobs share [four tools](docs/coordination.md) for listing tasks (`processes`), sending input (`send`), receiving messages and results (`wait`) and cancelling work (`stop`).

### Conversation history

Ask Pi to look up an earlier message or tool result. History exports the current branch, including messages from before compaction. Archive exports saved conversations across projects. Pi can search these files locally and send selected excerpts to your current model provider.

You can [exclude private sessions from Archive](docs/archive.md#exclusions). This doesn’t affect History.

### Browser

Open **Bitter Browser** in the browser toolbar, choose a duration and switch on access. You can [turn it off](docs/browser.md#access-and-privacy) at any time.

**While access is on, any program running under your operating system account can read private pages and act on sites where you’re signed in.**

## Design

**Give the model capabilities, not strategies.**

Bitter Pi takes its name from Rich Sutton’s [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). The model decides when to delegate, what to run in parallel, which messages to retrieve and how to inspect a page.

### Why not just Bash?

Bash can run a process in the background. It can’t, on its own, wake an idle Pi conversation when the process exits, route a message to a subagent or tell which branch of a conversation you’re on. Bitter Pi provides that integration and leaves file processing, filtering and scripting to existing tools.

## Performance

We tested Pi with 760 subagents and 240 jobs running together in a 4.12 GB conversation with 1,800 compactions. Opening it with all nine extensions took 7.32 seconds on repeat launches, compared with 7.28 seconds for Pi alone. When all 760 agents replied at once, the longest wait for a screen update was 1.15 seconds (median of three runs).

The test uses Pi’s real terminal, local files and processes, and scripted model replies. [See the workload, timings and memory use](benchmarks/README.md#terminal-responsiveness).

In a separate [Browser benchmark](benchmarks/README.md#browser), Code Mode sent the model about 40 KB of text for a preview of an 8,193-node accessibility tree, 83 bytes for two counts and a button name, or about 120 bytes for the path to the complete file.

[Benchmarks and methodology](benchmarks/README.md) · [Model evaluations](evals/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) · [Upstream notice for Agents](licenses/pi-subagents.txt) · [Browser reference licenses](src/browser/reference/README.md)
