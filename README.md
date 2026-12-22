# ![Bitter Pi](src/browser/extension/bitter-pi.svg)

Bitter Pi lets you keep talking to the [Pi coding agent](https://pi.dev) while subagents and background jobs run. A completion notice can wake an idle conversation. Pi can also look up earlier tool results, search saved conversations across projects and work in the browser you already use.

Each of the nine extensions works on its own. [Try them for one session](#installation) or [choose which ones to load](#loading-selected-extensions).

## Extensions

| Extension | Description |
| --- | --- |
| [Agents](docs/agents.md) | Run subagents with their own models, tools and conversations. |
| [Jobs](docs/jobs.md) | Run Bash commands and JavaScript programs in the background. |
| [History](docs/context.md#history) | Export messages and tool results from the current branch, including those Pi has summarized to free up context. |
| [Archive](docs/archive.md) | Export saved Pi, Claude Code, Codex and OpenCode conversations across projects. See [privacy and exclusions](docs/archive.md#privacy). |
| [Session](docs/context.md#session) | Track context usage, tokens and costs, and let the model ask Pi to condense earlier messages. |
| [Checkpoints](docs/context.md#checkpoints) | Let OpenAI or Anthropic condense earlier messages in the provider’s own format when available. |
| [Store](docs/context.md#store) | List the keys and sizes of values saved in Pi’s [Code Mode](#enabling-code-mode). |
| [System](docs/system.md) | Replace Pi’s default system prompt with instructions based on the active tools. |
| [Browser](docs/browser.md) | Inspect pages, run JavaScript and capture screenshots in your browser. |

## Installation

Requires Pi 1.10 or later, Node.js 24 or later and Git. The extensions need no additional Node.js packages at runtime.

Try Bitter Pi for one session without adding it to your settings:

```sh
pi -e git:github.com/zenworr/bitter-pi
```

For example, ask Pi to run your tests as a background job and notify you when they finish. Open `/jobs` to follow the output.

Exit the trial before installing all nine extensions for future sessions:

```sh
pi install git:github.com/zenworr/bitter-pi
```

Use `pi config` to choose which extensions to load, then start `pi` without `-e`. For later changes, run `/reload`. **Reloading stops running subagents and jobs and clears job logs.**

Browser access is available on **macOS (Apple Silicon and Intel)** and **Linux**. [Set up Bitter Browser](docs/browser.md#installing-bitter-browser) separately with a Chromium-based browser and Python 3.9 or later.

### What it costs

With all nine extensions and [Code Mode](#enabling-code-mode) on, the extra tool definitions and instructions cost about **1,900 input tokens per request**. That estimate comes from comparing the [first Codex request](benchmarks/prefix.mjs) on Pi 1.11.0 with and without Bitter Pi 1.3.0. Actual charges depend on your provider’s rates and prompt caching.

Subagents make their own model requests. A background command can run without further model calls, but a completion notice can start a billable turn.

On Unix, Agents and Jobs expose a private [session socket](docs/coordination.md#session-socket). A program running under your account can send a message to the current branch and start a billable turn, even when Pi is idle.

### Updating and removing

**Removing Bitter Pi or disabling Checkpoints affects sessions with [encrypted OpenAI checkpoints](docs/context.md#switching-models).** If you reopen one without Checkpoints, Pi sees only a placeholder for the earlier history stored in the checkpoint. This also applies to sessions saved during a trial.

- Update just Bitter Pi: `pi update git:github.com/zenworr/bitter-pi`
- Remove Bitter Pi: `pi remove git:github.com/zenworr/bitter-pi`
- [Update or remove Bitter Browser](docs/browser.md#updating-and-removing) separately.

### Enabling Code Mode

Pi’s Code Mode lets the model call tools from JavaScript and return just the results it needs. JavaScript jobs and Store require it. To enable it for one session, run `pi --tools +codemode`.

To enable it by default, add `"+codemode"` to the `defaultTools` array in `~/.pi/agent/settings.json`:

```json
{ "defaultTools": ["+codemode"] }
```

If `defaultTools` is intentionally empty (`[]`), use `["codemode"]` instead. `["+codemode"]` also enables Pi’s default tools.

### Loading selected extensions

To load only Agents and Jobs, put this entry in the `packages` array in `~/.pi/agent/settings.json`, replacing any existing Bitter Pi entry:

```json
{
  "source": "git:github.com/zenworr/bitter-pi",
  "extensions": ["extensions/agents.ts", "extensions/jobs.ts"]
}
```

See [all extension filenames](extensions).

## Usage

### Agents and jobs

Ask Pi to delegate a task or run a command in the background. Completion notices are on by default for subagents and off for jobs.

| Command | Actions |
| --- | --- |
| `/agents` | Choose a profile, start a subagent, browse its conversation, send a message, stop it or resume it. |
| `/jobs` | Follow recent output, find log files and stop jobs. |

Bash jobs run on Linux, macOS and other Unix-like systems with Bash, including WSL. JavaScript jobs run in Pi’s Code Mode and can call Pi tools and connected Model Context Protocol (MCP) servers without a model request for each step.

Agents and Jobs share [four tools](docs/coordination.md) for listing tasks (`processes`), sending input (`send`), receiving messages and results (`wait`) and cancelling work (`stop`).

### Conversation history

Ask Pi to look up an earlier message or tool result. History exports the current branch, including messages Pi condensed to free up context (a process called *compaction*). Archive exports saved conversations across projects. Pi can search these files locally and send selected excerpts to your current model provider.

You can [exclude private sessions from Archive](docs/archive.md#exclusions). This doesn’t affect History.

### Browser

Open **Bitter Browser** in the browser toolbar, choose a duration and switch on access. You can [turn it off](docs/browser.md#access-and-privacy) at any time.

**While access is on, any program running under your operating system account can read sensitive page content and act on sites where you’re signed in.**

## Design

**Give the model capabilities, not strategies.**

Bitter Pi takes its name from Rich Sutton’s [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). The model decides when to delegate, what to run in parallel, which messages to retrieve and how to inspect a page.

Bitter Pi is designed for frontier models. Smaller models may need more direction from you.

### Why not just Bash?

Bash can run a process in the background. It can’t, on its own, wake an idle Pi conversation when the process exits, route a message to a subagent or tell which branch of a conversation you’re on. Bitter Pi provides that integration and leaves file processing, filtering and scripting to existing tools.

## Performance

A [Linux terminal test](benchmarks/README.md#terminal-responsiveness) measured how long Pi 1.10.0 took to open a 4.12 GB conversation with 1,800 compactions. Both configurations used Code Mode. No subagents or jobs were running.

| Configuration | First launch | Repeat launch (median of two) |
| --- | ---: | ---: |
| Pi alone | 7.35 s | 7.28 s |
| Pi with all nine extensions (Bitter Pi 1.2.0 release candidate) | 7.69 s | 7.32 s |

With 760 subagents and 240 jobs running, the test released all 760 scripted replies at once. The longest wait for a screen update during that burst was 1.15 seconds (median of three runs). This excludes model and network latency.

[Benchmarks and methodology](benchmarks/README.md) · [Model evaluations](evals/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) · [Upstream notice for Agents](licenses/pi-subagents.txt) · [Browser reference licenses](src/browser/reference/README.md)
