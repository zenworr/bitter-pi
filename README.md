# ![Bitter Pi](src/browser/extension/bitter-pi.svg)

Bitter Pi lets you keep talking to the [Pi coding agent](https://pi.dev) while subagents and background jobs run. A completion notice can wake an idle conversation. Pi can also look up earlier tool results, search saved conversations across projects and work in your browser or on your desktop.

Each extension works on its own. [Try them for one session](#installation) or [choose which ones to load](#loading-selected-extensions).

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
| [System](docs/system.md) | Replace Pi’s default system prompt with instructions based on the tools active when a run starts. |
| [Browser](docs/browser.md) | Inspect pages, run JavaScript and capture screenshots in your browser. |
| [Computer](docs/computer.md) | See and operate your Wayland desktop or Mac (experimental). |

Building a Pi extension? [Subscribe to Bitter Pi events](docs/events.md) to follow subagents and jobs, check whether a session is busy or react to a saved checkpoint.

## Installation

Requires Pi 1.10 or later, Node.js 24 or later and Git. The extensions need no additional Node.js packages at runtime.

Try Bitter Pi for one session without adding it to your settings:

```sh
pi -e git:github.com/zenworr/bitter-pi
```

For example, ask Pi to run your tests as a background job and notify you when they finish. Open `/jobs` to follow the output.

Exit the trial before installing all extensions for future sessions:

```sh
pi install git:github.com/zenworr/bitter-pi
```

Use `pi config` to choose which extensions to load, then start `pi` without `-e`. For later changes, run `/reload`. **Reloading stops running subagents and jobs and clears job logs.**

### Desktop setup

Bitter Pi includes both desktop helpers. Installing Bitter Pi or loading the extensions doesn’t start the helpers or turn on access. In interactive Pi on the desktop, type the command for the access you want:

| Command | What happens |
| --- | --- |
| [`/computer`](docs/computer.md) | Opens Bitter Computer. In its window, choose a duration and turn on **Desktop access**. Linux requires Wayland; macOS support is experimental. |
| [`/browser`](docs/browser.md#installing-bitter-browser) | Registers the Bitter Browser helper. Follow the setup instructions to load the extension in your browser and turn on access. |

**Access isn’t limited to one agent.** While access is on, other programs under your account can also control the [browser profile](docs/browser.md#access-and-privacy) or [desktop](docs/computer.md#access-and-privacy) you share. Pi can send page content, app data and screenshots to your model provider.

**If Pi runs elsewhere**, connect only to a machine and account you trust. Anyone who can reach the forwarded socket can use the tool while access is on.

To share only Computer with remote Pi, run these commands in a terminal **on the desktop**. You need Node.js 24 or later and Git there, but not Pi. Replace `dev` with your SSH destination:

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
npx --allow-git=root github:zenworr/bitter-pi connect dev computer
```

For Browser, replace `computer` with `browser` in both commands and [load the extension in your browser](docs/browser.md#installing-bitter-browser). Leave the second command running. Turn on access in Bitter Computer or the Bitter Browser popup on the desktop when you’re ready. [Remote setup](docs/connect.md) explains how to share both, disconnect and handle a remote machine that already has a helper.

The `bitter-pi` commands in the guides are also available as `node bin/bitter-pi.mjs` from a checkout or `npx --allow-git=root github:zenworr/bitter-pi` without one.

### Updating and removing

**Removing Bitter Pi or disabling Checkpoints affects sessions with [encrypted OpenAI checkpoints](docs/context.md#switching-models).** If you reopen one without Checkpoints, Pi sees only a placeholder for the earlier history stored in the checkpoint. This also applies to sessions saved during a trial.

**To update**, let running subagents and jobs finish and save any job logs you need. Restarting Pi stops that work and clears the logs. On each machine where you installed Bitter Pi, run `pi update git:github.com/zenworr/bitter-pi` in a terminal and restart Pi. `/reload` isn’t enough. If both the desktop and a remote machine run Bitter Pi, update both.

Then update the helpers you use on the desktop:

- [Bitter Computer](docs/computer.md#updating-and-removing): Choose **Quit** in the app, then run `/computer` in Pi on the desktop.
- [Bitter Browser](docs/browser.md#updating-and-removing): Run `/browser` in Pi on the desktop, then click **Reload** for Bitter Browser in `chrome://extensions`.

If the desktop doesn’t have Pi, repeat the corresponding `npx` setup command instead of the slash command.

**Before removing Bitter Pi**, remove any desktop helpers you no longer want. On the desktop, choose **Quit** in Bitter Computer and run `/computer uninstall` in Pi. Without Pi there, add `uninstall` to the `npx` command for Computer. [Remove Bitter Browser](docs/browser.md#updating-and-removing) separately.

In a terminal, run `pi remove git:github.com/zenworr/bitter-pi` wherever you want to remove Bitter Pi. This command alone doesn’t remove desktop helpers or turn off access.

### Enabling Code Mode

Pi’s Code Mode lets the model call tools from JavaScript and return just the results it needs. JavaScript jobs and saving values with `store()` require it. To enable it for one session, run `pi --tools +codemode`.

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

Agents and Jobs share [four tools](docs/coordination.md) for listing tasks (`processes`), sending input (`send`), receiving messages and results (`wait`) and cancelling work (`stop`). On Unix, local programs can send messages to Pi through the [session socket](docs/coordination.md#session-socket).

### Conversation history

Ask Pi to look up an earlier message or tool result. History exports the current branch, including messages Pi condensed to free up context (a process called *compaction*). Archive exports saved conversations across projects. Pi can search these files locally and send selected excerpts to your current model provider.

You can [exclude private sessions from Archive](docs/archive.md#exclusions). This doesn’t affect History.

### Browser

Open **Bitter Browser** from the browser’s extensions menu or toolbar, choose a duration and turn on **Browser access**. You can [turn it off](docs/browser.md#access-and-privacy) at any time.

**While access is on, any program running under your operating system account can read sensitive page content and act on sites where you’re signed in.**

## Design

Bitter Pi takes its name from Rich Sutton’s [The Bitter Lesson](http://www.incompleteideas.net/IncIdeas/BitterLesson.html). The model decides when to delegate, what to run in parallel, which messages to retrieve and how to inspect a page.

The setup commands install the helpers. The person at the desktop decides when to allow access and for how long. An unused extension shouldn’t start a service or poll for changes.

Bitter Pi is designed for frontier models. Smaller models may need more direction from you.

### Why not just Bash?

Bash can run a process in the background. It can’t, on its own, wake an idle Pi conversation when the process exits, route a message to a subagent or tell which branch of a conversation you’re on. Bitter Pi provides that integration and leaves file processing, filtering and scripting to existing tools.

## Performance

Each pair compares median times for **Pi alone → Pi with the nine extensions available before Computer**. Both used the same saved sessions, Code Mode, scripted replies and Node’s default heap on a Core i7-13700K.

| Saved session | Reopen | Type six characters | Read, edit and verify a file |
| --- | ---: | ---: | ---: |
| Normal · 357 KB | 285 → 315 ms | 0.74 → 0.73 ms | 17 → 31 ms |
| Big · 583 MB | 1.27 → 1.32 s | 0.74 → 0.75 ms | 149 → 155 ms |
| Huge · 4.12 GB | 8.48 → 8.69 s | 0.85 → 0.79 ms | 2.60 → 2.68 s |

For the 4.12 GB session, starting Pi with `NODE_OPTIONS=--max-old-space-size=8192 pi` cut the file-change time to **1.41 → 1.43 s**. We used that setting for the stress test.

**With 1,000 subagents and 240 jobs** in the same session, the terminal paused for up to **1.48 seconds** when the subagents replied together. All three [stress runs](benchmarks/README.md#stress-tests) finished with the expected results. Median typing delay returned to less than a millisecond.

[Benchmarks and methodology](benchmarks/README.md) · [Extension scenarios](extcheck/README.md) · [Model evaluations](evals/README.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) · [Upstream notice for Agents](licenses/pi-subagents.txt) · [Browser reference licenses](src/browser/reference/README.md) · [Computer reference license](src/computer/reference/README.md)
