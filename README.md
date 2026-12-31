# <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/src/browser/extension/bitter-pi.svg" alt="Bitter Pi" width="360">

Bitter Pi is a set of ten extensions for the [Pi CLI](https://pi.dev/docs/latest/usage) and the [Pi SDK](https://pi.dev/docs/latest/sdk). They let an agent run subagents and background jobs, search past conversations, manage its own context, and use your browser and desktop.

It’s built for future frontier models: the extensions give the agent capabilities and leave the strategy to the model. The recommended minimum today is **GPT-6.3 Astra**. Smaller models may need more direction from you.

[Installation](#installation) · [Extensions](#extensions) · [Browser and desktop](#browser-and-desktop-access) · [Screenshots](#screenshots) · [Philosophy](PHILOSOPHY.md)

<p align="center">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/architecture.svg" width="640" alt="The Pi CLI and Node.js applications using the Pi SDK load the same Bitter Pi extensions. Pi runs the agent loop.">
</p>

## Installation

You need Node.js 24 or later and the latest stable release of [Pi](https://pi.dev).

### Pi CLI

```sh
pi install npm:bitter-pi
```

<a id="loading-selected-extensions"></a>

This enables all ten extensions. Run `pi config` to [choose which ones to load](docs/setup.md#loading-selected-extensions). If you installed Bitter Pi from Git before, [switch to npm](docs/setup.md#switching-from-git) so you don’t load it twice.

**Check what Archive can read.** It lets the agent search saved conversations from all your projects, including those from Claude Code, Codex and OpenCode. You can [exclude private sessions](docs/archive.md#exclusions) or turn Archive off.

Start the Pi CLI with `pi`, or use `pi --tools +codemode` to let the agent call tools from JavaScript and run JavaScript jobs. You can also [enable Code Mode by default](docs/setup.md#enabling-code-mode).

Try a prompt like this:

> Run the tests in the background. Have two subagents review the latest commit independently, then compare their findings with the test results.

Open `/agents` to follow a subagent’s conversation or `/jobs` to watch the test output. Agents and jobs belong to the session: quitting the Pi CLI, switching sessions or running `/reload` stops them and clears the job logs.

![Running and queued subagents in the Pi CLI](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agents.png)

### Pi SDK

In a Node.js application that already uses the [Pi SDK](docs/sdk.md#install):

```sh
npm install bitter-pi
```

Each extension has its own import. To add Session and History, pass them to the Pi SDK’s `DefaultResourceLoader`:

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

Then pass `resourceLoader` to `createAgentSession`. The [Pi SDK guide](docs/sdk.md) has complete examples, including [a session without coding tools](docs/sdk.md#one-conversation-no-coding-tools) and [subagents with background jobs](docs/sdk.md#agents-and-jobs).

## Extensions

You can load any of these on its own.

| Extension | What it adds |
| --- | --- |
| [Agents](docs/agents.md) | Subagents with their own conversation, model and tools. They can delegate further and message each other directly. |
| [Jobs](docs/jobs.md) | Bash commands and JavaScript programs that run in the background and can notify the agent when they finish. |
| [History](docs/context.md#history) | The current conversation as a file, including messages and tool results from before compaction. The agent can search it with `rg` or `jq`. |
| [Archive](docs/archive.md) | Saved Pi, Claude Code, Codex and OpenCode conversations from all your projects, also as a file. |
| [Session](docs/context.md#session) | A short reading after each turn: context used, time and active work. The agent can also check costs and request compaction. |
| [Checkpoints](docs/context.md#checkpoints) | Compaction through the model provider’s own API on supported OpenAI and Anthropic models. |
| [Store](docs/context.md#store) | `store_keys()` in Code Mode, which lists the names and sizes of values saved by earlier scripts without loading them. |
| [System](docs/system.md) | A system prompt that describes what the agent can do without telling it how to work. |
| [Browser](docs/browser.md) | Your existing Chromium profile, controlled through the Chrome DevTools Protocol. |
| [Computer](docs/computer.md) | Your desktop on Linux or macOS: screenshots, keyboard, pointer and accessibility controls. |

If you use OpenAI models with Checkpoints, keep it enabled. Pi needs it to [reopen sessions with encrypted checkpoints](docs/context.md#switching-models).

## Browser and desktop access

The agent can work in the browser where you’re already signed in, and in the apps on your desktop. Each has a switch and a timer on the machine being shared. Both start off.

| | Browser | Desktop |
| --- | --- | --- |
| **Set up** | Run [`/browser`](docs/browser.md#installing-bitter-browser) in the Pi CLI, then load the **Bitter Browser** extension from the folder it prints | Run [`/computer`](docs/computer.md#open-bitter-computer) in the Pi CLI to install and open **Bitter Computer** |
| **Turn on** | **Browser access** in the Bitter Browser popup | **Desktop access** in Bitter Computer |
| **Works with** | Chrome, Chromium, Brave or Edge on Linux or macOS | KDE Plasma or GNOME on Wayland, or macOS 14+ |

<p align="center">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/browser.png" width="380" alt="Bitter Browser popup showing three connected agents and the Browser access switch">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer.png" width="380" alt="Bitter Computer on Linux with two connected agents, one shared screen and accessibility off">
</p>

Before you turn a switch on, know what it shares:

- **Any program running under your operating system account can use it**, not just Pi. If you [forward access over SSH](docs/connect.md), so can programs in the remote account. Turning the switch off disconnects everyone.
- **Browser access covers the whole profile**, not one tab.
- **On Linux, choosing a screen limits screenshots, not input.** The agent can still click and type on your other screens if you allow input.
- **Your model provider can receive what the agent sees**, including page contents and screenshots.

Read more about [browser](docs/browser.md#access-and-privacy) and [desktop](docs/computer.md#access-and-privacy) permissions. If Pi runs on a server, you can [connect your desktop to it](docs/connect.md). The desktop itself [doesn’t need the Pi CLI](docs/setup.md#without-pi-on-the-desktop).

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

See [Updating](docs/setup.md#updating) and [Removing](docs/setup.md#removing). Bitter Browser and Bitter Computer are installed separately, so removing Bitter Pi from the Pi CLI doesn’t remove them or turn off access.

## More documentation

- [Setup](docs/setup.md): choosing extensions, Code Mode, updates and upgrade notes
- [Coordination](docs/coordination.md): the tools shared by agents and jobs
- [Pi SDK](docs/sdk.md) and [extension events](docs/events.md): for application and extension developers
- [Benchmarks](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md): startup time, typing delays, memory and context use
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). The Agents extension is based on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents) ([license notice](licenses/pi-subagents.txt)). The bundled [Browser](src/browser/reference/README.md) and [Computer](src/computer/reference/README.md) references have their own licenses.
