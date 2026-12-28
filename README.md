# <img src="src/browser/extension/bitter-pi.svg" alt="Bitter Pi" width="360">

Bitter Pi adds [extensions](#extensions) to the [Pi coding agent](https://pi.dev) for subagents, background jobs, conversation history, context management and browser or desktop control.

**Bitter Pi is built for the frontier models of the future.** [Our philosophy](PHILOSOPHY.md) is to give agents the tools and context they need and leave the strategy to them. As models improve, they can find better ways to use the same tools.

**GPT-6.3 Astra is the minimum level of model capability we recommend for good results today.** Less capable models can run the extensions, but may struggle to decide when to delegate, how to coordinate agents or which context to keep.

![The /agents view showing running, queued and finished tasks, including two nested agents](screenshots/agents.png)

*The `/agents` view in Pi. Screenshots use sample projects and data.*

<a id="requirements"></a>

## Installation

**Already using Bitter Pi?** In 3.0, subagents can keep working and incurring charges after the agent that started them fails. [Check what changes before updating.](docs/setup.md#upgrading-from-2x)

You need **Pi 1.10 or later**, **Node.js 24 or later** and **Git**. No additional Node.js packages are required at runtime.

In a terminal, run:

```sh
pi install git:github.com/zenworr/bitter-pi
```

**Before you start Pi**, [exclude private conversations from Archive](docs/archive.md#exclusions). The model can use Archive to search saved conversations across projects.

Start `pi` to load all extensions, or run `pi config` first to [choose which ones to load](#loading-selected-extensions).

<details>
<summary>Try Bitter Pi for one session instead</summary>

```sh
pi -e git:github.com/zenworr/bitter-pi
```

Subagents and JavaScript jobs load extensions from Pi’s settings, not the parent session’s `-e` flags. Exit the trial before installing, then start `pi` without `-e`.

Sessions saved during a trial can still need [Checkpoints](docs/context.md#switching-models) to read earlier history.

</details>

<a id="usage"></a><a id="agents-and-jobs"></a>

## First steps in Pi

- **Subagents:** Ask Pi to delegate work, or open [`/agents`](docs/agents.md#usage), press **Tab** for **Profiles** and open a profile with **Enter**. Choose **Start agent** and enter a task.
- **Background jobs:** Ask Pi to run a command in the background and notify you when it finishes. In [`/jobs`](docs/jobs.md#usage), press **Enter** to see a job’s output. To stop it, press **x** then **y**.
- **Browser or desktop control:** [Set up the helper](#desktop-setup) on the computer you want Pi to use. Access is off by default.

You can keep working while subagents and jobs run. A completion notice can wake an idle conversation.

**Closing Pi, switching sessions or using `/reload`** stops that work and clears job logs.

![Pi’s /jobs view lists live and finished background jobs](screenshots/jobs.png)

<details>
<summary>Agent messages, conversations, profiles and settings</summary>

**In the main chat**, the panel above the prompt shows each agent’s name, role and task when space allows. In fullscreen Pi, click a result marked ▸ for details. **Ctrl+O** expands or collapses all results.

![Two subagents report on offline maps and walking directions while browser tests run](screenshots/hero-live.png)

**In `/agents`**, open a run to see what the agent is doing and when Pi last saw progress. Here, `walking` has been running a Bash command for 17 seconds and has one unread message.

![Details for the walking agent, showing the active tool, last progress, pending mail and usage](screenshots/agent-details.png)

Press **c** to follow the conversation. Tools take one line each. Press **Enter** on a tool to inspect its output and **End** to catch up.

![An agent investigating walking routes that include stairs](screenshots/agent-conversation-live.png)

**Profiles** lists the agents you can launch. This example includes custom profiles for a mapping project.

![The Profiles tab with the reviewer selected](screenshots/agents-profiles.png)

**Settings** shows which configuration files apply. This project allows four agents to run at a time.

![The read-only Settings tab with a project limit of four concurrent agents](screenshots/agents-settings.png)

</details>

<details>
<summary>Live job output</summary>

Select a job in `/jobs` and press **Enter** to follow its output. Press **f** to pause following without stopping the job.

![The log of a running browser test suite with keyboard controls](screenshots/job-output.png)

</details>

<a id="browser"></a>

## Desktop setup

- **[Browser](docs/browser.md#registration-and-troubleshooting):** Chrome, Chromium, Brave or Edge on Linux or macOS with Python 3.9 or later.
- **[Computer](docs/computer.md#open-bitter-computer):** KDE Plasma or GNOME on Wayland with Python 3.13 or later, or macOS 14 or later with Apple’s Command Line Tools.

**Who gets access?** While the switch is on, other programs under your account can control your [browser profile](docs/browser.md#access-and-privacy) or [desktop](docs/computer.md#access-and-privacy). If you forward access, programs running under your remote account can use it too.

If Pi can run shell commands in your desktop session, **ask it to [set up the helper](docs/setup.md#without-pi-on-the-desktop)**. You still load the browser extension, approve any system permissions and turn on access yourself. If Pi runs elsewhere, [connect over SSH](docs/connect.md).

Or use a shortcut in Pi on the desktop:

- [`/browser`](docs/browser.md#installing-bitter-browser): Follow the printed steps to load the extension. Open **Bitter Browser** from your browser’s extensions menu.
- [`/computer`](docs/computer.md#open-bitter-computer): Installs and opens **Bitter Computer**. On macOS, [allow just the permissions you need](docs/computer.md#turn-on-access-on-macos).

Choose a duration under **Allow access for**, then switch on **Browser access** or **Desktop access**. On Linux, KDE or GNOME may ask which screens to share. **Screen selection limits screenshots**, not where agents can type, click or use app controls.

When access shows **On**, ask Pi to call `ping` on the tool you enabled. It returns `connected` without reading tabs or taking screenshots.

**Disconnect** closes one agent’s connections. To disconnect everyone and prevent reconnection, turn off that helper’s access switch.

<p align="center">
  <img src="screenshots/browser.png" width="380" alt="Bitter Browser popup showing three connected agents and the Browser access switch">
  <img src="screenshots/computer.png" width="380" alt="Bitter Computer on Linux with two connected agents, one shared screen and accessibility off">
</p>

*Pi runs on `dev` in these examples. With access on, the list of connected agents replaces the duration picker.*

<details>
<summary>Browser and Computer setup in Pi</summary>

**`/browser`** shows you where to find the extension folder and how to load it.

![Bitter Browser setup instructions in Pi on Linux](screenshots/browser-setup.png)

**`/computer`** explains what happens when you turn on access. On Linux, your desktop may ask which screens to share.

![Linux setup instructions in Pi for Bitter Computer](screenshots/computer-setup.png)

</details>

<details>
<summary>Bitter Computer on macOS</summary>

Bitter Computer shows the permissions it needs and a link to System Settings.

<img src="screenshots/computer-macos.png" width="328" alt="Bitter Computer on macOS with Desktop access off, Screen Recording allowed, a Settings link for Accessibility and Permission help">

</details>

<details>
<summary>Remote setup over SSH</summary>

Run [the connection command](docs/connect.md) on your desktop and leave it running. **Ctrl+C** stops forwarding without turning off local access.

![Terminal showing both tools forwarded to dev and how to disconnect](screenshots/connect-both.png)

</details>

<a id="before-you-use-it"></a>

## Privacy and saved sessions

- **Model provider:** Pi can send page content, screenshots and conversations from other projects to your model provider.
- **Saved sessions:** Without [Checkpoints](docs/context.md#checkpoints), Pi sees only a placeholder for history stored in an [encrypted OpenAI checkpoint](docs/context.md#switching-models). This includes sessions saved during a trial.

<details>
<summary>Session usage, conversation history and archive exports</summary>

Ask Pi for a **Session** report to see context usage and estimated costs for the main conversation and its subagents.

![Expanded session report with context, token usage and estimated costs](screenshots/session-expanded.png)

**History** and **Archive** report the number of exported rows. Press **Ctrl+O** to see the temporary file paths, which expire by the end of the run.

![Session costs and the temporary paths for 286 History rows and 12,840 Archive rows](screenshots/session-history.png)

</details>

<a id="conversation-history"></a>

## Extensions

| Guide | What it adds |
| --- | --- |
| [Agents](docs/agents.md) | Subagents with their own models, tools and conversations. |
| [Jobs](docs/jobs.md) | Background shell commands (Bash on Unix-like systems, including WSL) and [JavaScript jobs](#enabling-code-mode). |
| [History](docs/context.md#history) | Messages and tool results from the current branch, even after Pi summarizes them. |
| [Archive](docs/archive.md) | Exports of saved Pi, Claude Code, Codex and OpenCode conversations across projects. |
| [Session](docs/context.md#session) | Context, token and cost reports. The model can also ask Pi to summarize earlier messages. |
| [Checkpoints](docs/context.md#checkpoints) | OpenAI or Anthropic can condense earlier messages in the provider’s own format when available. |
| [Store](docs/context.md#store) | Keys and sizes of values saved in Pi’s [Code Mode](#enabling-code-mode). |
| [System](docs/system.md) | A system prompt based on the active tools, replacing Pi’s default. |
| [Browser](docs/browser.md) | Page inspection, JavaScript and screenshots in your browser. |
| [Computer](docs/computer.md) | Desktop screenshots, app controls, clicks and typing. |

### Loading selected extensions

After installation, run `pi config` in a terminal to turn individual extensions on or off. You can also [select extensions by filename in Pi’s settings](docs/setup.md#loading-selected-extensions). Then start `pi`.

### Enabling Code Mode

Start Pi with `pi --tools +codemode` or [enable Code Mode by default](docs/setup.md#enabling-code-mode). Pi’s [Code Mode](https://pi.dev/docs/latest/codemode) lets the model call tools from JavaScript, save values and run JavaScript jobs.

## Updating and removing

**Upgrading from 2.x?** [Check how delegation, recovery and waits have changed](docs/setup.md#upgrading-from-2x). From 1.x, also [check for removed timers and changes to checkpoint recovery](docs/setup.md#upgrading-from-1x).

Let agents and jobs finish, quit Pi, then [update Bitter Pi](docs/setup.md#updating) and start it again. Update any desktop helpers separately.

[Removing Bitter Pi](docs/setup.md#removing) doesn’t remove desktop helpers or turn off access. Turn off access in each helper.

<a id="design"></a><a id="why-not-just-bash"></a><a id="performance"></a>

## Documentation

- [Setup and maintenance](docs/setup.md) · [Remote setup](docs/connect.md)
- Troubleshooting: [Browser](docs/browser.md#registration-and-troubleshooting) · [Computer access](docs/computer.md#if-access-pauses-or-wont-stay-off) · [Remote connections](docs/connect.md#if-pi-cant-connect)
- [Messages and results for agents and jobs](docs/coordination.md) · [Events for extension authors](docs/events.md)
- [Philosophy](PHILOSOPHY.md) · [Design](docs/design.md) · [Benchmarks and stress tests](benchmarks/README.md) · [Terminal scenarios](extcheck/README.md) · [Model evaluations](evals/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). The Agents extension is based on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents) ([license notice](licenses/pi-subagents.txt)). The bundled [Browser](src/browser/reference/README.md) and [Computer](src/computer/reference/README.md) references have their own licenses.
