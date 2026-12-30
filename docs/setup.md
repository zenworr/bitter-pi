# Setup and maintenance

[Install Bitter Pi in the Pi CLI](../README.md#pi-cli) or [use the Pi SDK](sdk.md). In the Pi CLI you can [choose extensions](#loading-selected-extensions), [enable JavaScript](#enabling-code-mode) and [connect a browser or desktop](#desktop-setup) independently.

Already installed? [Update in place](#updating), [switch from Git to npm](#switching-from-git) or [remove Bitter Pi](#removing).

## Trying Bitter Pi without installing it

```sh
pi -e npm:bitter-pi
```

Subagents and JavaScript jobs load extensions from the Pi CLI settings. They don’t inherit `-e`. If a session uses [encrypted checkpoints](context.md#switching-models), load Checkpoints again when you reopen it.

## Installing from a checkout

From the repository root, build the npm package and extract it to a new directory:

```sh
npm ci --ignore-scripts
out=$(mktemp -d)
npm run pack:release -- --pack-destination "$out"
mkdir "$HOME/bitter-pi-local"
tar -xzf "$out"/*.tgz -C "$HOME/bitter-pi-local" --strip-components=1
pi install "$HOME/bitter-pi-local"
```

The Pi CLI loads that directory in place. Keep it until you remove the package. For the Pi SDK, [install the tarball in your application](sdk.md#install) instead.

## Loading selected extensions

Run `pi config` in a terminal to turn individual extensions on or off. For one project, run `pi config --local` in its directory. Start a new session to use your selection.

To load only Agents and Jobs by editing settings, find Bitter Pi in `packages` in `~/.pi/agent/settings.json` (or `.pi/settings.json` for a project). Replace just that entry with the object below, keeping the `source` shown by `pi list`:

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

For other extensions, use the filenames under `pi.extensions` in [`package.json`](../package.json).

## Enabling Code Mode

To let the model call tools from JavaScript, run `pi --tools +codemode`. With [Code Mode](https://pi.dev/docs/latest/codemode), the model can filter a large result before returning it to the conversation. It also needs Code Mode to run [JavaScript jobs](jobs.md#javascript-and-mcp) or save values with [`store()`](context.md#store).

To enable Code Mode by default, add `"+codemode"` to the `defaultTools` array in `~/.pi/agent/settings.json`:

```json
{ "defaultTools": ["+codemode"] }
```

If `defaultTools` is intentionally empty (`[]`), use `["codemode"]` instead. `["+codemode"]` also enables Pi’s default tools.

## Desktop setup

Choose what the agent can use: the tabs in your [browser](browser.md), your [desktop and native apps](computer.md), or both. Installing Bitter Pi doesn’t start either helper or grant access. You turn access on and off on the desktop, even when Pi runs elsewhere.

In interactive Pi **on the desktop**, run the command for each helper you want:

| Command | What happens |
| --- | --- |
| [`/computer`](computer.md#open-bitter-computer) | Opens Bitter Computer. In its window, choose a duration and turn on **Desktop access**. On Linux, KDE or GNOME may then ask which screens to share. |
| [`/browser`](browser.md#installing-bitter-browser) | Registers the Bitter Browser helper. Follow the printed instructions to load the extension in your browser. Then choose a duration and turn on **Browser access** in its popup. |

### Without Pi on the desktop

With Node.js 24 or later, run the command for the helper you want in a terminal on the desktop. Match the version installed in Pi. For example, with Bitter Pi 4.0.0:

```sh
npx bitter-pi@4.0.0 computer
```

For Browser, open your browser at least once before running setup:

```sh
npx bitter-pi@4.0.0 browser
```

After Browser setup, [load the extension](browser.md#installing-bitter-browser). If Pi runs on another machine, [connect the desktop to it](connect.md). Turn on access in Bitter Computer or the Bitter Browser popup when you’re ready.

### Running `bitter-pi` commands

Use `npx bitter-pi@VERSION` followed by `computer`, `browser` or `connect`. If `bitter-pi` is on your `PATH`, you can run it directly. Add `--help` after a command to see its options.

For a local build, copy the [extracted package](#installing-from-a-checkout) to the desktop or use a matching source checkout. In that directory, run `node bin/bitter-pi.mjs computer` or `node bin/bitter-pi.mjs browser`.

## Switching from Git

**Keep only one copy enabled.** Pi treats Git, local directories and npm as different sources. Updating a Git install keeps you on Git. Running `pi install npm:bitter-pi` alongside it can load the same tools twice.

1. Let agents and jobs finish, save any logs you need and quit Pi. Update Pi to the latest stable release. If you want a local build instead of npm, [build and extract it](#installing-from-a-checkout) before you remove anything.
2. Run `pi list` and note the source and whether you installed it for one project. For a project, add `--local` to the `pi remove` and `pi install` commands below.
3. Save the Bitter Pi entries and extension filters in `~/.pi/agent/settings.json` and any project `.pi/settings.json`. To go back to this exact revision later, run `git -C /path/from/pi-list rev-parse HEAD` and save the commit ID.
4. Remove the source shown by `pi list`, for example `pi remove git:github.com/zenworr/bitter-pi`. Remove any separate extension paths or `-e` flags in launch scripts that point to the old copy.
5. Run `pi install npm:bitter-pi` (or `pi install "$HOME/bitter-pi-local"` for a local build). **Before starting Pi**, restore the [extension filters](#loading-selected-extensions) with the new `source`, including project overrides. Check `pi list` for duplicates. Restart Pi and [update the desktop helpers](#updating) to match.

**To roll back**, quit Pi, remove the replacement and restore the old source and filters. For Git, use `pi install git:github.com/zenworr/bitter-pi@COMMIT` with the commit ID you saved.

To switch from a local build to npm, follow the same steps but remove the directory entry with `pi remove "$HOME/bitter-pi-local"`. To pin a release, use `pi install npm:bitter-pi@VERSION`.

## Upgrading agent profiles

Check profiles that omit `tools`, including the fallback `general-purpose` agent. New agents now inherit the caller’s built-ins. With stock Pi that usually means `read`, `bash`, `edit` and `write`.

If a worker also needs `grep`, `find` and `ls` regardless of the caller’s selection, request all seven as earlier versions did. Add this to its [profile](agents.md#tools-and-delegation):

```yaml
tools: [read, bash, edit, write, grep, find, ls]
```

Profiles that already specify `tools` need no change. Explicit exclusions still apply. The list selects built-ins, not extension tools.

## Upgrading from 2.x

**If a subagent fails, the work it delegated can continue changing files and incurring charges.** The failed agent releases its slot. It doesn’t restart automatically. Open `/agents` and select the failed run to **Resume** it or **Stop** its remaining work. [How recovery works](agents.md#when-an-agent-fails)

**Delegation has no depth limit by default.** To keep the 2.x default, set `"maxSubagentDepth": 2` in `~/.pi/agent/subagents.json`. Existing limits still apply, as do the shared slot limit and each profile’s permissions. [Agent settings](agents.md#settings)

If you use scripts, check these calls before [updating](#updating):

| Call | What changed in 3.0 |
| --- | --- |
| `agent_run`, `processes` | `maxDepth` is `null` without a limit. Test for `null` before comparing it with a number. After a failure, check the lead’s `runningChildren` in `processes()` before launching replacements. |
| `tools.wait({ timeout_ms: … })` in Code Mode | While waiting for any message, a correction from the user can return `event: "interrupted"`. Return the results collected so far to let Pi read the correction. [Which waits can be interrupted](coordination.md#steering-during-a-wait) |
| `send`, `wait` | Messages and their receipts include a Unix millisecond `timestamp`. Check for `undelivered` on incoming messages and `pendingResume` on receipts and closed waits. [Message delivery](coordination.md#send) |
| `stop` | Stopping a failed agent cancels its remaining work and discards its unread messages. Stopping one of its surviving agents directly can produce `stopReason: "supervisor"`. |

## Upgrading from 1.x

Bitter Pi 2 removed two optional timers. Before [updating](#updating), check your scripts and settings for both, then review the [3.0 changes](#upgrading-from-2x).

| If you used… | What to change |
| --- | --- |
| `max_minutes` in an `agent_run` call | Remove it. To check back after 30 seconds, use `wait({ completionOf: id, timeout_ms: 30000 })`. This ends the wait, **not** the work. To cancel the agent and its descendants, use `stop({ id })`. |
| `headlessWaitMinutes` in `subagents.json` | Remove it from your user or project settings. Print and JSON modes wait for outstanding subagents without a deadline. Set a deadline in the program that runs Pi if you need one. |

Job deadlines (`timeoutSeconds` on `job_run`) still work.

**Resuming an agent:** `agent_run` now applies `model` and `thinking` on resume, subject to the profile’s restrictions. If your script forwards the same options on every launch, omit those two fields on resume to keep the agent’s previous choices.

**Reading tool results:** Check for an [unknown outcome](coordination.md#return-value) after a restart. Direct [`store_keys`](context.md#store) calls can return a file for large listings.

**Provider charges:** A Claude Code billing message alone no longer stops queued instructions or a fallback text summary. Either can incur charges. Use your provider’s spending controls to set a limit. See [checkpoint recovery](context.md#checkpoints).

## Updating

Check [agent profiles](#upgrading-agent-profiles) first. Coming from [2.x](#upgrading-from-2x) or [1.x](#upgrading-from-1x)? Check those changes too.

**Quit Pi before updating.** Let agents and jobs finish and save any job logs first. Quitting clears the logs. Updating while Pi runs can mix versions and prevent agents or jobs from starting. Turn off desktop and browser access first if you don’t want it to resume automatically.

1. Update Pi to the latest stable release with `pi update` or the package manager you used to install Pi. Run `pi list` to find the Bitter Pi source on each machine.
2. Update that source. Keep separate checkouts on the same version.
   - **npm:** Run `pi update npm:bitter-pi`. Pi checks unpinned installs for updates. An exact version stays pinned.
   - **Git:** To stay on Git, run `pi update` **with the source**, for example `pi update git:github.com/zenworr/bitter-pi` for an unpinned install. To use the compiled package, [switch sources](#switching-from-git) instead.
   - **Local build:** [Build and extract](#installing-from-a-checkout) into a fresh directory, then change the Bitter Pi `source` in settings to that path. Pi doesn’t update local directories.
3. Restart Pi. Don’t use `/reload` to switch versions.
4. Update the helpers you use on the desktop:
   - **[Bitter Computer](computer.md#updating-and-removing):** Choose **Quit** in the app, then run `/computer` in Pi on the desktop.
   - **[Bitter Browser](browser.md#updating-and-removing):** Run `/browser` in Pi on the desktop. Then open `chrome://extensions` in the browser and click **Reload** for Bitter Browser.

If the desktop doesn’t have Pi, repeat the [desktop setup command](#without-pi-on-the-desktop) with the new version instead of the slash command. If both the desktop and a remote machine run Bitter Pi, update both.

## Removing

**Before removing Bitter Pi**, check whether you need to reopen sessions with [encrypted OpenAI checkpoints](context.md#switching-models), including trial sessions. Without Checkpoints, Pi sees only a placeholder for the history in each encrypted checkpoint.

1. Turn off access and remove any helpers you no longer want. `pi remove` does neither:
   - **Bitter Computer:** Choose **Quit** in the app, then run `/computer uninstall` in Pi on the desktop. Without Pi there, run `npx bitter-pi@4.0.0 computer uninstall` (or `node bin/bitter-pi.mjs computer uninstall` from a local package) in a terminal.
   - **Bitter Browser:** Remove the extension from the browser, then [delete its registration and files](browser.md#updating-and-removing).
2. Run `pi list` on each machine, then `pi remove` with the source shown, for example `pi remove npm:bitter-pi` or `pi remove "$HOME/bitter-pi-local"`. Add `--local` for a project install.

Archive’s [local cache](archive.md#data-locations) stays until you delete it.
