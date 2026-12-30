# <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/src/browser/extension/bitter-pi.svg" alt="Bitter Pi" width="360">

Bitter Pi is a set of **ten independent extensions** for the [Pi](https://pi.dev) terminal and apps that embed Pi through its Node.js SDK. Give your agents the tools to work in teams, run background jobs, search past conversations or use your browser and desktop.

[Install in the terminal](#pi-terminal) · [Embed in an app](docs/sdk.md) · [Extensions](#extensions) · [Screenshots](#screenshots) · [Documentation](#documentation)

<p align="center">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/architecture.svg" width="640" alt="The Pi terminal and apps using Pi’s Node.js SDK load the same Bitter Pi extensions: Agents, Jobs, History, Archive, Session, Checkpoints, Store, System, Browser and Computer. Pi runs the agent loop, including model calls, tool dispatch and compaction.">
</p>

Load just what you need. A chat app can use [Session alone](docs/sdk.md#one-conversation-no-coding-tools) to let its assistant check context and usage without giving it file or shell access. Add [Jobs](docs/sdk.md#agents-and-jobs) to run tasks in the background. Either way, **Pi runs the agent loop**. Bitter Pi doesn’t add a second one.

## Why Bitter Pi?

We build for the frontier models of the future. Our [philosophy](PHILOSOPHY.md) is simple: you set the goal and decide what the agent can access. The agent chooses how to get there.

For example, give an agent the full test log and a shell. It can look up one error, compare two runs or write a script to investigate a pattern we didn’t anticipate. If we give it only a summary, we’ve already decided which details matter.

We recommend **GPT-6.3 Astra at a minimum**. Bitter Pi relies on the model to coordinate work and manage its own context.

<a id="requirements"></a>

## Installation

Both setups require the **latest stable [Pi](https://pi.dev)** and Node.js 24 or later.

### Node.js application

[Install Bitter Pi alongside the Pi SDK](docs/sdk.md#install) and pass the extension factories you want to Pi’s resource loader. No terminal setup is required.

### Pi terminal

If you already use the Git version, [switch sources](docs/setup.md#switching-from-git) to avoid loading both copies. Otherwise, run:

```sh
pi install npm:bitter-pi
```

<a id="loading-selected-extensions"></a>

The terminal loads all ten extensions by default. To [choose a subset](docs/setup.md#loading-selected-extensions), run `pi config` before starting Pi.

**Before your first session:** Archive can read saved conversations across projects. [Exclude private conversations](docs/archive.md#exclusions) or disable Archive. Browser and Computer require you to [turn on access separately](#desktop-setup).

<a id="enabling-code-mode"></a>

Start `pi`, or run `pi --tools +codemode` to let the agent call tools from JavaScript and run JavaScript jobs. You can also [enable Code Mode by default](docs/setup.md#enabling-code-mode).

<details>
<summary>Try it for one session without installing</summary>

```sh
pi -e npm:bitter-pi
```

Subagents and JavaScript jobs load extensions from Pi’s settings, not the parent’s `-e` flags. A trial can still save sessions that need [Checkpoints](docs/context.md#switching-models) to read earlier messages.

</details>

<details>
<summary>Build the compiled package from a checkout</summary>

To build a local copy instead of installing from npm, run these commands from your checkout’s root. Start with a new directory so you don’t mix versions.

```sh
npm ci --ignore-scripts
out=$(mktemp -d)
npm run pack:release -- --pack-destination "$out"
mkdir "$HOME/bitter-pi-local"
tar -xzf "$out"/*.tgz -C "$HOME/bitter-pi-local" --strip-components=1
pi install "$HOME/bitter-pi-local"
```

Pi loads that directory in place. Keep it where you installed it. For a Node.js application, [install the package in your project](docs/sdk.md#install) instead.

</details>

<a id="usage"></a>

## Quick start

With Agents and Jobs enabled in the Pi terminal, try this in your project:

> Run the test suite in the background. While it runs, have two agents review the latest change independently. Ask them to compare their findings, then check whether the tests cover the issues they found.

Open `/agents` to follow a conversation or `/jobs` to watch the test output. You can keep talking to Pi while they work. Closing Pi, switching sessions or using `/reload` stops the work and clears job logs.

![The /agents view showing running, queued and finished tasks, including two nested agents](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agents.png)

## Extensions

<a id="agents-and-jobs"></a>

### [Agents](docs/agents.md)

Give each agent its own conversation, model and tools. Agents can delegate further, message one another directly and resume earlier work. Two agents investigating the same failure can compare evidence without asking their parent to relay every message.

Agents can inspect the transcripts of agents they start. A parent can also share its conversation as it stood at launch. Peers can exchange files and findings, but appearing in the [process list](docs/coordination.md#processes) doesn’t grant access to another agent’s transcript.

### [Jobs](docs/jobs.md)

Start a server, follow a build log or run a benchmark while the conversation continues. The agent can send input to a running Bash job and ask to be notified when it finishes.

[Code Mode](docs/setup.md#enabling-code-mode) programs can run in the background too. A program can call Pi tools, launch agents, compare their results or send a reminder back to the conversation. When the program exits, Pi stops any agents it launched.

<a id="performance"></a>

**Scale.** We want one session to stay responsive with hundreds or thousands of agents and jobs. Our [desktop stress test](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md#1000-subagents-and-240-jobs) runs 1,000 agents and 240 jobs with scripted replies. It measures how long you wait for a keystroke to appear, not just how quickly the work finishes.

<a id="conversation-history"></a>

### [History](docs/context.md#history)

Pi summarizes older messages when the conversation fills up. History gives the agent a way back to the original exchange, including tool calls and results from before that summary. It exports the current branch as a chronological JSONL file. The agent can search it with `rg`, filter it with `jq` or write a script of its own.

### [Archive](docs/archive.md)

A project note that says “we use SQLite” goes stale the day you switch databases. The conversation where you chose SQLite still tells you why. A later one explains what changed.

That’s our approach to long-term memory. Archive exports conversations saved by Pi, Claude Code, Codex and OpenCode across projects. The agent can search the files, follow the decisions in order and check the original evidence instead of maintaining a separate set of notes.

### [Session](docs/context.md#session)

How much time has passed? How much room is left? Who’s still working? After each turn, the agent gets a [short update](docs/context.md#what-the-model-sees-after-each-turn):

```text
[Pi] ctx 180k/272k • tools +18k/2m18s • running 2 jobs, 3 agents (+1 queued) • 01:55:24 UTC
```

The agent can see how much context the tool results added and how long they took. Agents and Jobs supply the activity counts when loaded. The agent can also check estimated costs or ask Pi to summarize older messages before it needs the space. Pi calls this *compaction*.

### [Checkpoints](docs/context.md#checkpoints)

We prefer the model provider’s own compaction when available. The provider may have access to reasoning or other model state that an external summarizer never sees. Checkpoints uses the native compaction APIs from OpenAI and Anthropic on supported models.

Pi can still use a text summary. If you later disable Checkpoints, Pi alone can’t read the earlier history inside an [encrypted OpenAI checkpoint](docs/context.md#switching-models).

### [Store](docs/context.md#store)

Pi’s Code Mode can save a value and load it by name. Store adds the missing lookup: `store_keys()` lists saved names and sizes, so the agent can find a value after compaction without loading the entire store.

### [System](docs/system.md)

System replaces Pi’s default prompt with one that describes the tools available and leaves the strategy to the model. We recommend it, but it’s a separate extension so you can keep Pi’s prompt and use everything else.

<a id="browser"></a>

### [Browser](docs/browser.md)

The agent can verify a change in the tab where you saw the problem, with your existing sign-in, extensions and settings. There’s no need to recreate your browser profile in a separate automation session.

Browser exposes Chromium’s tabs and windows APIs and the Chrome DevTools Protocol commands available through the debugger. The agent can inspect a network request, run JavaScript or take a screenshot to check what actually appeared.

### [Computer](docs/computer.md)

Some bugs only show up in the running app. Computer lets the agent operate your desktop and check the result. It can inspect native controls through AT-SPI on Linux or Accessibility on macOS, send keyboard and pointer input, or capture just the part of the screen it needs.

Both Browser and Computer let the agent save large results to files and examine the parts it needs instead of filling the conversation with every page or window.

<a id="before-you-use-it"></a>

## Desktop setup

You control browser access in the browser extension and desktop access in the desktop app. Each has its own switch and timer. Run the setup command in Pi on your desktop, or [set up the helpers without Pi](docs/setup.md#without-pi-on-the-desktop).

| In Pi | On your desktop | Supported systems |
| --- | --- | --- |
| [`/browser`](docs/browser.md#installing-bitter-browser) | Load the extension from the folder Pi prints. Open **Bitter Browser** and turn on **Browser access**. | Chrome, Chromium, Brave or Edge on Linux or macOS |
| [`/computer`](docs/computer.md#open-bitter-computer) | Pi installs and opens **Bitter Computer**. Grant the requested system permissions and turn on **Desktop access**. | KDE Plasma or GNOME on Wayland, or macOS 14+ |

<p align="center">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/browser.png" width="380" alt="Bitter Browser popup showing three connected agents and the Browser access switch">
  <img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer.png" width="380" alt="Bitter Computer on Linux with two connected agents, one shared screen and accessibility off">
</p>

**The switch grants access to your account, not just Pi.** While it’s on, any program running under your operating system account can use that helper. If you [forward access over SSH](docs/connect.md), programs under the remote account can use it too. Turn the switch off to disconnect everyone and prevent reconnection. Disconnecting one agent doesn’t turn off access.

Browser access covers the profile, not just one tab. On Linux, choosing a screen limits screenshots, not where the agent can click or type. Page contents, screenshots and text from saved conversations can reach your model provider. [Browser privacy](docs/browser.md#access-and-privacy) · [Desktop privacy](docs/computer.md#access-and-privacy)

## Screenshots

The examples use sample projects and data.

<details>
<summary>Agent messages, conversations, profiles and settings</summary>

**In the main chat**, the panel above the prompt shows each agent’s name, role and task when space allows. In fullscreen Pi, click a result marked ▸ for details. **Ctrl+O** expands or collapses all results.

![Two subagents report on offline maps and walking directions while browser tests run](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/hero-live.png)

**In `/agents`**, open a run to see what the agent is doing and when Pi last saw progress. Here, `walking` has been running a Bash command for 17 seconds and has one unread message.

![Details for the walking agent, showing the active tool, last progress, pending mail and usage](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agent-details.png)

Press **c** to follow the conversation. Tools take one line each. Press **Enter** on a tool to inspect its output and **End** to catch up.

![An agent investigating walking routes that include stairs](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agent-conversation-live.png)

**Profiles** lists the agents you can launch. This example includes custom profiles for a mapping project.

![The Profiles tab with the reviewer selected](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agents-profiles.png)

**Settings** shows which configuration files apply. This project allows four agents to run at a time.

![The read-only Settings tab with a project limit of four concurrent agents](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/agents-settings.png)

</details>

<details>
<summary>Background jobs and live output</summary>

![Pi’s /jobs view lists live and finished background jobs](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/jobs.png)

Select a job in `/jobs` and press **Enter** to follow its output. Press **f** to pause following without stopping the job.

![The log of a running browser test suite with keyboard controls](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/job-output.png)

</details>

<details>
<summary>Session usage, conversation history and archive exports</summary>

Ask Pi for a **Session** report to see context usage and estimated costs for the main conversation and its subagents.

![Expanded session report with context, token usage and estimated costs](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/session-expanded.png)

**History** and **Archive** report the number of exported rows. Press **Ctrl+O** to see the temporary file paths, which expire by the end of the run.

![Session costs and the temporary paths for 286 History rows and 12,840 Archive rows](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/session-history.png)

</details>

<details>
<summary>Browser and Computer setup in Pi</summary>

**`/browser`** shows you where to find the extension folder and how to load it.

![Bitter Browser setup instructions in Pi on Linux](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/browser-setup.png)

**`/computer`** explains what happens when you turn on access. On Linux, your desktop may ask which screens to share.

![Linux setup instructions in Pi for Bitter Computer](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer-setup.png)

</details>

<details>
<summary>Bitter Computer on macOS</summary>

Bitter Computer shows the permissions it needs and a link to System Settings.

<img src="https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer-macos.png" width="328" alt="Bitter Computer on macOS with Desktop access off, Screen Recording allowed, a Settings link for Accessibility and Permission help">

</details>

<details>
<summary>Remote setup over SSH</summary>

Run [the connection command](docs/connect.md) on your desktop and leave it running. **Ctrl+C** stops forwarding without turning off local access.

![Terminal showing both tools forwarded to dev and how to disconnect](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/connect-both.png)

</details>

## Updating and removing

Let work finish before you quit Pi. [Update or remove Bitter Pi](docs/setup.md#updating) and its desktop helpers separately. Removing the Pi package doesn’t turn off desktop or browser access.

- **From 3.1 or earlier:** [Check your agent profiles](docs/setup.md#upgrading-agent-profiles). Without a `tools` list, a subagent now inherits its caller’s built-in tools.
- **From 2.x or 1.x:** Check [what keeps running after an agent fails](docs/setup.md#upgrading-from-2x) and [changes to timers and checkpoint recovery](docs/setup.md#upgrading-from-1x).

<a id="design"></a><a id="why-not-just-bash"></a>

## Documentation

- [Setup and maintenance](docs/setup.md) · [Remote access](docs/connect.md) · [Messages and results](docs/coordination.md)
- [Embed Bitter Pi](docs/sdk.md) · [Events for extension authors](docs/events.md) · [Design](docs/design.md)
- [Benchmarks](https://github.com/zenworr/bitter-pi/blob/main/benchmarks/README.md) · [Terminal scenarios](https://github.com/zenworr/bitter-pi/blob/main/extcheck/README.md) · [SDK scenarios](https://github.com/zenworr/bitter-pi/blob/main/extcheck/sdk/README.md) · [Model evaluations](https://github.com/zenworr/bitter-pi/blob/main/evals/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). The Agents extension is based on [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) via the [zenworr fork](https://github.com/zenworr/pi-subagents) ([license notice](licenses/pi-subagents.txt)). The bundled [Browser](src/browser/reference/README.md) and [Computer](src/computer/reference/README.md) references have their own licenses.
