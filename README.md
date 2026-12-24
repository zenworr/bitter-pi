# ![Bitter Pi](src/browser/extension/bitter-pi.svg)

Bitter Pi is a set of extensions for the [Pi coding agent](https://pi.dev) for running subagents and background jobs, exporting saved conversations, managing context and controlling a browser or desktop.

You can keep working in Pi while subagents and jobs run. A completion notice can wake an idle conversation.

<a id="usage"></a><a id="agents-and-jobs"></a><a id="conversation-history"></a>

## Extensions

| Extension | Description |
| --- | --- |
| [Agents](docs/agents.md) | Runs subagents with their own models, tools and conversations. Manage them with `/agents`. |
| [Jobs](docs/jobs.md) | Runs Bash commands and JavaScript programs in the background. Manage them with `/jobs`. |
| [History](docs/context.md#history) | Exports messages and tool results from the current branch, even after Pi summarizes them. |
| [Archive](docs/archive.md) | Exports saved Pi, Claude Code, Codex and OpenCode conversations across projects. |
| [Session](docs/context.md#session) | Reports context usage, tokens and costs. The model can also ask Pi to summarize earlier messages. |
| [Checkpoints](docs/context.md#checkpoints) | Lets OpenAI or Anthropic condense earlier messages in the provider’s own format when available. |
| [Store](docs/context.md#store) | Lists the keys and sizes of values saved in Pi’s [Code Mode](#enabling-code-mode). |
| [System](docs/system.md) | Replaces Pi’s default system prompt with one based on the active tools. |
| [Browser](docs/browser.md) | Inspects pages, runs JavaScript and takes screenshots in your browser. |
| [Computer](docs/computer.md) | Takes screenshots and controls your Linux desktop or Mac (experimental on macOS). |

## Requirements

Pi 1.10 or later, Node.js 24 or later and Git. No additional Node.js packages are required at runtime.

- **Jobs:** Bash on a Unix-like system (including WSL) for shell commands, or [Code Mode](#enabling-code-mode) for JavaScript.
- **Browser:** Chrome, Chromium, Brave or Edge on Linux or macOS with [Python 3.9 or later](docs/browser.md#registration-and-troubleshooting).
- **Computer:** [KDE Plasma or GNOME on Wayland with Python 3.13 or later, or macOS 14 or later](docs/computer.md#open-bitter-computer).

## Installation

Install the package:

```sh
pi install git:github.com/zenworr/bitter-pi
```

Start `pi` to load all extensions, or [choose which ones to load](#loading-selected-extensions) first. Browser and Computer also need [desktop setup](#desktop-setup).

Alternatively, load the package for one session without adding it to your settings:

```sh
pi -e git:github.com/zenworr/bitter-pi
```

Subagents and JavaScript jobs load extensions from Pi’s settings, not the parent session’s `-e` flags. Exit the trial before installing, then start `pi` without `-e`.

### Loading selected extensions

Run `pi config` in a terminal after installation. Turn individual extensions on or off, then start `pi`. You can also [select extensions by filename in Pi’s settings](docs/setup.md#loading-selected-extensions).

### Enabling Code Mode

Pi’s [Code Mode](https://pi.dev/docs/latest/codemode) lets the model call tools from JavaScript. To save values or run JavaScript jobs, start Pi with `pi --tools +codemode` or [enable Code Mode by default](docs/setup.md#enabling-code-mode).

<a id="browser"></a>

### Desktop setup

In Pi on the desktop, run [`/browser`](docs/browser.md#installing-bitter-browser) to set up Bitter Browser or [`/computer`](docs/computer.md#open-bitter-computer) to open Bitter Computer. If Pi runs elsewhere, follow the [remote setup instructions](docs/connect.md).

Access is off on first setup. In the Bitter Browser popup or the Bitter Computer window, choose a duration and turn on access.

## Before you use it

- **Running work:** Closing Pi, switching sessions or using `/reload` stops subagents and jobs and clears job logs.
- **Shared access:** While access is on, other programs under your account can also control your [browser profile](docs/browser.md#access-and-privacy) or [desktop](docs/computer.md#access-and-privacy). If you forward access, programs running under your remote account can use it too.
- **Privacy:** Pi can send page content, screenshots and conversations from other projects to your model provider. [Exclude private conversations from Archive](docs/archive.md#exclusions) before the first export.
- **Saved sessions:** Without Checkpoints, Pi sees only a placeholder for history stored in an [encrypted OpenAI checkpoint](docs/context.md#switching-models). This includes sessions saved during a trial.

## Updating and removing

After [updating Bitter Pi](docs/setup.md#updating), restart Pi to make sure all changes take effect. Update any desktop helpers separately.

[Removing Bitter Pi](docs/setup.md#removing) doesn’t remove desktop helpers or turn off access. Turn off access in each helper.

<a id="design"></a><a id="why-not-just-bash"></a><a id="performance"></a>

## Documentation

- [Setup and maintenance](docs/setup.md) · [Remote setup](docs/connect.md)
- Troubleshooting: [Browser](docs/browser.md#registration-and-troubleshooting) · [Computer permissions](docs/computer.md#turn-access-on-and-off) · [Remote connections](docs/connect.md#if-pi-cant-connect)
- [Messages and results for agents and jobs](docs/coordination.md) · [Events for extension authors](docs/events.md)
- [Design](docs/design.md) · [Benchmarks and stress tests](benchmarks/README.md) · [Terminal scenarios](extcheck/README.md) · [Model evaluations](evals/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). The Agents extension is based on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents) ([license notice](licenses/pi-subagents.txt)). The bundled [Browser](src/browser/reference/README.md) and [Computer](src/computer/reference/README.md) references have their own licenses.
