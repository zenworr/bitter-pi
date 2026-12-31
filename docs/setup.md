# Setup

This guide covers the Pi CLI after [installation](../README.md#pi-cli): choosing extensions, turning on Code Mode, setting up a desktop, updating and removing. If you’re building an application, see the [Pi SDK guide](sdk.md).

- **Configure:** [extensions](#loading-selected-extensions) · [Code Mode](#enabling-code-mode) · [browser and desktop](#desktop-setup)
- **Install another way:** [try it first](#trying-bitter-pi-without-installing-it) · [from a checkout](#installing-from-a-checkout)
- **Maintain:** [update](#updating) · [switch from Git to npm](#switching-from-git) · [upgrade notes](#upgrading-agent-profiles) · [remove](#removing)

## Loading selected extensions

All ten extensions are on by default. Run `pi config` to turn individual ones on or off, or `pi config --local` in a project directory to choose for that project. Your selection applies to new sessions.

You can also edit settings directly. In `~/.pi/agent/settings.json` (or `.pi/settings.json` for a project), find the Bitter Pi entry in `packages`. This one loads only Agents and Jobs:

```json
{
  "packages": [
    {
      "source": "npm:bitter-pi",
      "extensions": ["extensions/agents.ts", "extensions/jobs.ts"]
    }
  ]
}
```

Replace just that entry and keep the `source` shown by `pi list`. The other filenames are listed under `pi.extensions` in [`package.json`](../package.json).

## Enabling Code Mode

[Code Mode](https://pi.dev/docs/latest/codemode) is part of Pi. It lets the model call tools from JavaScript, so it can combine several calls or filter a large result before any of it reaches the conversation. The model needs it to run [JavaScript jobs](jobs.md#javascript-and-mcp) and to save values with [`store()`](context.md#store).

To turn it on for one session:

```sh
pi --tools +codemode
```

To turn it on by default, add `"+codemode"` to the `defaultTools` array in `~/.pi/agent/settings.json`:

```json
{ "defaultTools": ["+codemode"] }
```

The `+` adds Code Mode to Pi’s default tools. If you’ve deliberately set `defaultTools` to `[]`, use `["codemode"]` to enable Code Mode without them.

## Desktop setup

Browser and Computer need a small helper on the machine you want to share. Installing Bitter Pi doesn’t start either helper or grant access.

In the Pi CLI **on that machine**, run the command for each one you want:

| Command | What to do next |
| --- | --- |
| [`/browser`](browser.md#installing-bitter-browser) | Follow the printed instructions to load **Bitter Browser** in your browser. Then choose a duration in its popup and turn on **Browser access**. |
| [`/computer`](computer.md#open-bitter-computer) | **Bitter Computer** opens. Choose a duration and turn on **Desktop access**. On Linux, KDE or GNOME may ask which screens to share. |

### Without Pi on the desktop

If Pi runs on another machine, you can install either helper on your desktop with Node.js 24 or later. Run the command for the helper you want. For Bitter Browser, open your browser at least once first.

```sh
npx bitter-pi@latest browser
npx bitter-pi@latest computer
```

These use the latest release. If you’ve pinned a version on the Pi host, use the same one here, for example `npx bitter-pi@4.0.0 browser`.

Next, [load the browser extension](browser.md#installing-bitter-browser) if you’re using Bitter Browser, and [connect the desktop to the Pi host](connect.md).

### Running `bitter-pi` commands

The `bitter-pi` command has three subcommands: `browser`, `computer` and `connect`. Add `--help` after one to see its options.

- **Match the version you use in Pi.** If you’ve pinned a release there, use the same one here, for example `npx bitter-pi@4.0.0 computer`.
- **With a local build or checkout**, run `node bin/bitter-pi.mjs computer` from the package directory. For a local build, that’s the directory you [extracted it to](#installing-from-a-checkout).
- **With `bitter-pi` on your `PATH`**, run it directly.

## Trying Bitter Pi without installing it

```sh
pi -e npm:bitter-pi
```

Subagents and JavaScript jobs load extensions from your settings, so they won’t have the ones you added with `-e`. If the session creates an [encrypted OpenAI checkpoint](context.md#switching-models), you’ll need Checkpoints again to reopen it.

## Installing from a checkout

From the repository root, build the package and extract it to a new directory:

```sh
npm ci --ignore-scripts
out=$(mktemp -d)
npm run pack:release -- --pack-destination "$out"
mkdir "$HOME/bitter-pi-local"
tar -xzf "$out"/*.tgz -C "$HOME/bitter-pi-local" --strip-components=1
pi install "$HOME/bitter-pi-local"
```

The Pi CLI loads Bitter Pi from that directory, so keep it for as long as the package is installed. For the Pi SDK, [install the tarball in your application](sdk.md#install) instead.

## Updating

If you’re coming from an earlier major version, read the upgrade notes first: [agent profiles](#upgrading-agent-profiles), [2.x](#upgrading-from-2x), [1.x](#upgrading-from-1x).

**Quit Pi before you update.** Updating while it runs can mix versions and stop agents or jobs from starting. Quitting clears job logs, so let work finish and save any logs you need. If you don’t want browser or desktop access to resume by itself afterward, turn it off too.

1. Update Pi to the latest stable release with `pi update`, or with the package manager you used to install it.
2. Run `pi list` to find your Bitter Pi source, then update it:
   - **npm:** `pi update npm:bitter-pi`. A pinned version stays where it is.
   - **Git:** `pi update git:github.com/zenworr/bitter-pi`. This keeps you on Git. To use the compiled package, [switch to npm](#switching-from-git).
   - **Local build:** [Build and extract](#installing-from-a-checkout) into a new directory, then change the Bitter Pi `source` in settings to that path. Pi doesn’t update local directories.
3. Start Pi again. `/reload` isn’t enough to switch versions.
4. On the desktop, update the helpers you use:
   - **[Bitter Browser](browser.md#updating-and-removing):** Run `/browser`, then open `chrome://extensions` and click **Reload** for Bitter Browser.
   - **[Bitter Computer](computer.md#updating-and-removing):** Choose **Quit** in the app, then run `/computer`.

If the desktop doesn’t have the Pi CLI, repeat its [setup commands](#without-pi-on-the-desktop) instead of the slash commands. If Pi runs on several machines, update Bitter Pi on each one to the same version.

## Switching from Git

Pi treats npm, Git and local directories as separate sources. If you install from npm while the Git copy is still enabled, Pi can load the same tools twice. Remove the old source first.

1. Let agents and jobs finish, save any logs you need and quit Pi. Update Pi to the latest stable release.
2. Run `pi list` and note the Bitter Pi source and whether it’s installed for one project. For a project install, add `--local` to the `pi remove` and `pi install` commands below.
3. Save the Bitter Pi entries and extension filters from `~/.pi/agent/settings.json` and any project `.pi/settings.json`. If you might want to return to this exact revision, also save the commit ID from `git -C /path/from/pi-list rev-parse HEAD`.
4. Remove the source shown by `pi list`:

   ```sh
   pi remove git:github.com/zenworr/bitter-pi
   ```

   Also remove any extension paths or `-e` flags in launch scripts that point to the old copy.
5. Install from npm:

   ```sh
   pi install npm:bitter-pi
   ```

6. **Before you start Pi**, restore your [extension filters](#loading-selected-extensions) with the new `source`, including any project overrides. Check `pi list` for duplicates.
7. Start Pi and [update Bitter Browser and Bitter Computer](#updating) to match.

The same steps work between any two sources. For a local build, [build and extract it](#installing-from-a-checkout) before you remove anything, and use `"$HOME/bitter-pi-local"` as the source. To pin a release, install `npm:bitter-pi@VERSION`.

**To go back**, quit Pi, remove the replacement and restore the old source and filters. For Git, run `pi install git:github.com/zenworr/bitter-pi@COMMIT` with the commit ID you saved.

## Upgrading agent profiles

Since 4.0, an agent profile that doesn’t list `tools` inherits the caller’s built-in tools. Earlier versions requested all seven. In a standard Pi session, that usually means the agent gets `read`, `bash`, `edit` and `write`. This also applies to the `general-purpose` agent you get without any profiles.

If an agent needs `grep`, `find` and `ls` whatever the caller has, add this to its [profile](agents.md#tools-and-delegation):

```yaml
tools: [read, bash, edit, write, grep, find, ls]
```

Profiles that already list `tools` don’t need changes, and explicit exclusions still apply. The list covers built-in tools only, not tools from extensions.

## Upgrading from 2.x

**A failed subagent no longer takes its team down with it.** Work it delegated can keep changing files and incurring charges. Open the failed run in `/agents` to **Resume** it or **Stop** what’s left. [How recovery works](agents.md#when-an-agent-fails)

**Subagents can delegate to any depth.** To keep the 2.x default, set `"maxSubagentDepth": 2` in `~/.pi/agent/subagents.json`. Limits you’ve already set still apply, as do each profile’s permissions and the shared number of slots. [Agent settings](agents.md#settings)

If you have scripts that call these tools, check them too:

| Call | What changed in 3.0 |
| --- | --- |
| `agent_run`, `processes` | `maxDepth` is `null` when there’s no limit. Test for `null` before comparing it with a number. After a failure, check the lead’s `runningChildren` in `processes()` before launching replacements. |
| `tools.wait({ timeout_ms: … })` in Code Mode | While waiting for any message, a correction from the user can return `event: "interrupted"`. Return the results collected so far to let Pi read the correction. [Which waits can be interrupted](coordination.md#steering-during-a-wait) |
| `send`, `wait` | Messages and their receipts include a Unix millisecond `timestamp`. Check for `undelivered` on incoming messages and `pendingResume` on receipts and closed waits. [Message delivery](coordination.md#send) |
| `stop` | Stopping a failed agent cancels its remaining work and discards its unread messages. Stopping one of its surviving agents directly can produce `stopReason: "supervisor"`. |

## Upgrading from 1.x

Version 2 removed two optional timers. Check your scripts and settings for both, then read the [3.0 changes](#upgrading-from-2x).

| If you used… | Do this instead |
| --- | --- |
| `max_minutes` in an `agent_run` call | Remove it. To check back after 30 seconds, use `wait({ completionOf: id, timeout_ms: 30000 })`. This ends the wait, **not** the work. To cancel the agent and its descendants, use `stop({ id })`. |
| `headlessWaitMinutes` in `subagents.json` | Remove it from your user or project settings. Print and JSON modes wait for outstanding subagents without a deadline. If you need one, set it in the program that runs Pi. |

Job deadlines (`timeoutSeconds` on `job_run`) still work.

A few behaviors changed as well:

- **Resuming an agent** now applies `model` and `thinking` from the call, within the profile’s limits. Omit both to keep the agent’s previous settings.
- **After a restart**, a result can have an [unknown outcome](coordination.md#return-value). Direct [`store_keys`](context.md#store) calls can return a file for large listings.
- **Provider charges:** A Claude Code billing message alone no longer stops queued instructions or a fallback text summary. Either can incur charges. Set a spending limit with your provider. [Checkpoint recovery](context.md#if-compaction-fails)

## Removing

**First, check whether you need any session with an [encrypted OpenAI checkpoint](context.md#switching-models).** Without Checkpoints, Pi sees only a placeholder for the history in it.

1. Remove the desktop helpers you no longer want. `pi remove` doesn’t remove them or turn off access.
   - **Bitter Browser:** Remove the extension from the browser, then [delete its registration and files](browser.md#removing).
   - **Bitter Computer:** Choose **Quit** in the app, then run `/computer uninstall` in the Pi CLI, or `npx bitter-pi@latest computer uninstall` if the desktop doesn’t have it.
2. On each machine, run `pi list`, then `pi remove` with the source shown, for example `pi remove npm:bitter-pi`. Add `--local` for a project install.
3. Archive leaves a [cache of conversation text](archive.md#data-locations). Delete it if you don’t want to keep it.
