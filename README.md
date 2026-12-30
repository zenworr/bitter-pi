# <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/src/browser/extension/bitter-pi.svg" alt="Bitter Pi" width="360">

Bitter Pi is a set of ten independent extensions for the [Pi CLI](https://pi.dev/docs/latest/usage) and the [Pi SDK](https://pi.dev/docs/latest/sdk). Agents can delegate work, run background jobs, search past conversations, manage context and control a browser or desktop.

[Pi CLI](#pi-cli) · [Pi SDK](#pi-sdk) · [Extensions](#extensions) · [Screenshots](#screenshots) · [Philosophy](PHILOSOPHY.md)

<p align="center">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/architecture.svg" width="640" alt="The Pi CLI and Node.js applications using the Pi SDK load the same Bitter Pi extensions. Pi runs the agent loop.">
</p>

## Installation

Bitter Pi supports the latest stable release of [Pi](https://pi.dev) and requires Node.js 24 or later. It’s designed for frontier models that can coordinate subagents and manage their own context. Minimum recommended model: **GPT-6.3 Astra**.

### Pi CLI

```sh
pi install npm:bitter-pi
```

<a id="loading-selected-extensions"></a>

The Pi CLI enables all ten extensions by default. Run `pi config` to [select extensions](docs/setup.md#loading-selected-extensions) before starting a session. If you installed Bitter Pi from Git, [switch to npm](docs/setup.md#switching-from-git) to avoid loading it twice.

**Archive can read conversations from other projects.** [Exclude private sessions](docs/archive.md#exclusions) before the first export, or disable Archive in `pi config`.

Start the Pi CLI with `pi`. To let the agent run JavaScript jobs and call tools from JavaScript, enable [Code Mode](docs/setup.md#enabling-code-mode) with `pi --tools +codemode`.

Example prompt:

> Run the tests in the background. Have two subagents review the latest commit independently, then compare their findings with the test results.

Open `/agents` to follow a subagent’s conversation or `/jobs` to watch the test output. Quitting the Pi CLI, switching sessions or running `/reload` stops active work and clears job logs.

![Running and queued subagents in the Pi CLI](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agents.png)

### Pi SDK

In a Node.js application that already uses the [Pi SDK](docs/sdk.md#install):

```sh
npm install bitter-pi
```

To add Session and History to an existing application, pass their factories to the Pi SDK’s `DefaultResourceLoader`:

```ts
import { DefaultResourceLoader, getAgentDir } from '@earendil-works/pi-coding-agent'
import sessionTools from 'bitter-pi/session'
import history from 'bitter-pi/history'

const resourceLoader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  noExtensions: true, // Skip extension discovery on disk.
  extensionFactories: [sessionTools, history],
})
await resourceLoader.reload()
```

Pass `resourceLoader` to `createAgentSession`. The Pi SDK guide includes examples of [a session without coding tools](docs/sdk.md#one-conversation-no-coding-tools) and [subagents with background jobs](docs/sdk.md#agents-and-jobs).

## Extensions

| Extension | What it does |
| --- | --- |
| [Agents](docs/agents.md) | Runs subagents in separate conversations. Each can use a different model and tool set, delegate work and message other agents directly. |
| [Jobs](docs/jobs.md) | Runs Bash commands and Code Mode programs in the background. The agent can send input, read output and request a completion notice. |
| [History](docs/context.md#history) | Exports the current conversation branch as JSONL for use with `rg` or `jq`. The file includes original messages and tool results even after compaction. |
| [Archive](docs/archive.md) | Exports the original messages from saved Pi, Claude Code, Codex and OpenCode conversations across projects. |
| [Session](docs/context.md#session) | Reports context usage, elapsed time and active work after each turn. The agent can check estimated costs or request compaction to free up context. |
| [Checkpoints](docs/context.md#checkpoints) | Uses the model provider’s native compaction API on supported OpenAI and Anthropic models. Keep it enabled to reopen [encrypted OpenAI checkpoints](docs/context.md#switching-models). |
| [Store](docs/context.md#store) | Adds `store_keys()` to Code Mode so the agent can list saved values by name and size without loading them. |
| [System](docs/system.md) | Replaces the default system prompt with a description of available tools that leaves the choice of strategy to the model. |
| [Browser](docs/browser.md) | Controls tabs and windows in an existing Chromium profile and exposes the Chrome DevTools Protocol. |
| [Computer](docs/computer.md) | Reads native controls through AT-SPI or macOS Accessibility, captures screenshots and sends keyboard and pointer input. |

## Browser and desktop access

Bitter Browser and Bitter Computer each have an access switch and a timer. Both are off by default. Run the setup commands in the Pi CLI on the machine you want the agent to control.

| Pi CLI command | Setup | Supported systems |
| --- | --- | --- |
| [`/browser`](docs/browser.md#installing-bitter-browser) | Load **Bitter Browser** from the directory shown in the Pi CLI. Turn on **Browser access** in the browser extension. | Chrome, Chromium, Brave or Edge on Linux or macOS |
| [`/computer`](docs/computer.md#open-bitter-computer) | The Pi CLI installs and opens **Bitter Computer**. Grant the requested system permissions and turn on **Desktop access**. | KDE Plasma or GNOME on Wayland, or macOS 14+ |

<p align="center">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/browser.png" width="380" alt="Bitter Browser popup showing three connected agents and the Browser access switch">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer.png" width="380" alt="Bitter Computer on Linux with two connected agents, one shared screen and accessibility off">
</p>

**Any program running under your operating system account can use Bitter Browser or Bitter Computer while its access switch is on.** The same applies to the remote account if you [forward access over SSH](docs/connect.md). Turn off the corresponding switch to disconnect all clients.

Browser access covers the entire profile. On Linux, choosing a screen limits what the agent can capture, but it can still click and type on other screens. Your model provider may receive page contents, screenshots and text from saved conversations.

[Setup without the Pi CLI](docs/setup.md#without-pi-on-the-desktop) · [Browser permissions](docs/browser.md#access-and-privacy) · [Desktop permissions](docs/computer.md#access-and-privacy)

## Screenshots

<details>
<summary>Pi CLI: subagents and conversations</summary>

![Two subagents report on offline maps and walking directions while browser tests run](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/hero-live.png)

![Details for the walking agent, showing the active tool, last progress, pending mail and usage](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agent-details.png)

![An agent investigating walking routes that include stairs](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agent-conversation-live.png)

![The Profiles tab with the reviewer selected](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agents-profiles.png)

![The read-only Settings tab with a project limit of four concurrent agents](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agents-settings.png)

</details>

<details>
<summary>Pi CLI: background jobs</summary>

![The Pi CLI /jobs view lists live and finished background jobs](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/jobs.png)

![The log of a running browser test suite with keyboard controls](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/job-output.png)

</details>

<details>
<summary>Pi CLI: context usage and conversation exports</summary>

![Expanded session report with context, token usage and estimated costs](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/session-expanded.png)

![Session costs and the temporary paths for 286 History rows and 12,840 Archive rows](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/session-history.png)

</details>

<details>
<summary>Browser and desktop setup</summary>

![Bitter Browser setup instructions in the Pi CLI on Linux](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/browser-setup.png)

![Bitter Computer setup instructions in the Pi CLI on Linux](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer-setup.png)

<img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer-macos.png" width="328" alt="Bitter Computer on macOS with Desktop access off, Screen Recording allowed, a Settings link for Accessibility and Permission help">

![Terminal showing both tools forwarded to dev and how to disconnect](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/connect-both.png)

</details>

## Updating and removing

[Update](docs/setup.md#updating) or [remove](docs/setup.md#removing) Bitter Pi and its desktop helpers separately. Removing Bitter Pi from the Pi CLI doesn’t revoke browser or desktop access.

[Build from source](docs/setup.md#installing-from-a-checkout) · [Extension events](docs/events.md) · [Design](docs/design.md) · [Benchmarks](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). The Agents extension is based on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents) ([license notice](licenses/pi-subagents.txt)). The bundled [Browser](src/browser/reference/README.md) and [Computer](src/computer/reference/README.md) references have their own licenses.
