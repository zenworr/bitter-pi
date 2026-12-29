# Setup and maintenance

Start with the [installation commands](../README.md#installation) in the README. This guide covers extension selection, the desktop helpers, updates, removal and Code Mode.

## Loading selected extensions

Pi uses npm or its configured package manager when installing a Git package. After installing, run `pi config` in a terminal to turn individual extensions on or off.

To choose extensions by filename instead, edit `~/.pi/agent/settings.json`. This example loads only Agents and Jobs. If you already have settings, keep them and replace only the Bitter Pi entry in `packages`:

```json
{
  "packages": [
    {
      "source": "git:github.com/zenworr/bitter-pi",
      "extensions": ["extensions/agents.ts", "extensions/jobs.ts"]
    }
  ]
}
```

The [`extensions` directory](../extensions) contains all the filenames. Start a new session to apply your changes.

## Desktop setup

Bitter Pi includes the helpers for [Browser](browser.md) and [Computer](computer.md). Installing Bitter Pi or loading the extensions doesn’t start the helpers or turn on access.

In interactive Pi on the desktop, type the command for the access you want:

| Command | What happens |
| --- | --- |
| [`/computer`](computer.md#open-bitter-computer) | Opens Bitter Computer. In its window, choose a duration and turn on **Desktop access**. On Linux, KDE or GNOME may then ask which screens to share. |
| [`/browser`](browser.md#installing-bitter-browser) | Registers the Bitter Browser helper. Follow the printed instructions to load the extension in your browser. Then choose a duration and turn on **Browser access** in its popup. |

### Without Pi on the desktop

You need Node.js 24 or later and Git on the desktop. Run the command for the helper you want in a terminal there.

**Computer:**

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
```

**Browser:** Open your browser once before running setup. Then [load the extension](browser.md#installing-bitter-browser).

```sh
npx --allow-git=root github:zenworr/bitter-pi browser
```

If Pi runs on another machine, [connect the desktop to it](connect.md) next. Turn on access in Bitter Computer or the Bitter Browser popup when you’re ready.

### Running `bitter-pi` commands

Some guides shorten these commands to `bitter-pi computer`, `bitter-pi browser` and `bitter-pi connect`. Replace `bitter-pi` with either:

- `npx --allow-git=root github:zenworr/bitter-pi`
- `node bin/bitter-pi.mjs` from a checkout of the repository

Add `--help` after a command to see its options.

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

Read the [3.0 changes](#upgrading-from-2x) as well. Bitter Pi 2 removed two optional timers. If you use scripts or custom settings, check these calls before following the [usual update steps](#updating).

| If you used… | What to change |
| --- | --- |
| `max_minutes` in an `agent_run` call | Remove it. To check back after 30 seconds, use `wait({ completionOf: id, timeout_ms: 30000 })`. This ends the wait, **not** the work. To cancel the agent and its descendants, use `stop({ id })`. |
| `headlessWaitMinutes` in `subagents.json` | Remove it from your user or project settings. Print and JSON modes wait for outstanding subagents without a deadline. Set a deadline in the program that runs Pi if you need one. |

Job deadlines (`timeoutSeconds` on `job_run`) still work.

**Resuming an agent:** `agent_run` now applies `model` and `thinking` on resume, subject to the profile’s restrictions. If your script forwards the same options on every launch, omit those two fields on resume to keep the agent’s previous choices.

**Reading tool results:** Check for an [unknown outcome](coordination.md#return-value) after a restart. Direct [`store_keys`](context.md#store) calls can return a file for large listings.

**Provider charges:** A Claude Code billing message alone no longer stops queued instructions or a fallback text summary. Either can incur charges. Use your provider’s spending controls to set a limit. See [checkpoint recovery](context.md#checkpoints).

## Updating

Let subagents and jobs finish, save any job logs you need, then **quit Pi before updating**. A running session can mix old and new code and fail to start agents or jobs. If you load extensions from separate checkouts, keep them on the same version. Quitting clears job logs. Turn off access before updating a helper if you don’t want it to resume automatically.

1. In a terminal on each machine where you installed Bitter Pi, run:

   ```sh
   pi update git:github.com/zenworr/bitter-pi
   ```

2. Start Pi again. Don’t rely on `/reload` to switch versions.
3. Update the helpers you use on the desktop:
   - **[Bitter Computer](computer.md#updating-and-removing):** Choose **Quit** in the app, then run `/computer` in Pi on the desktop.
   - **[Bitter Browser](browser.md#updating-and-removing):** Run `/browser` in Pi on the desktop. Then open `chrome://extensions` in the browser and click **Reload** for Bitter Browser.

If the desktop doesn’t have Pi, repeat the [`npx` command](#without-pi-on-the-desktop) instead of the slash command. If both the desktop and a remote machine run Bitter Pi, update both.

## Removing

**Sessions with [encrypted OpenAI checkpoints](context.md#switching-models) still need Checkpoints.** If you remove Bitter Pi or disable Checkpoints and reopen one, Pi sees only a placeholder for the earlier history stored in the checkpoint. This also applies to sessions saved during a trial.

1. Remove the desktop helpers you no longer want:
   - **Bitter Computer:** Choose **Quit** in the app, then run `/computer uninstall` in Pi on the desktop. Without Pi there, run `npx --allow-git=root github:zenworr/bitter-pi computer uninstall` in a terminal.
   - **Bitter Browser:** Remove the extension from the browser, then [delete its registration and files](browser.md#updating-and-removing).
2. In a terminal on each machine where you want to remove Bitter Pi, run:

   ```sh
   pi remove git:github.com/zenworr/bitter-pi
   ```

`pi remove` alone doesn’t remove the desktop helpers or turn off access. Archive’s [local cache](archive.md#data-locations) also stays until you delete it.

## Enabling Code Mode

Pi’s [Code Mode](https://pi.dev/docs/latest/codemode) lets the model call tools from JavaScript and return just the results it needs. [JavaScript jobs](jobs.md#javascript-and-mcp) and saving values with [`store()`](context.md#store) require it.

To enable it for one session, run `pi --tools +codemode`. To enable it by default, add `"+codemode"` to the `defaultTools` array in `~/.pi/agent/settings.json`:

```json
{ "defaultTools": ["+codemode"] }
```

If `defaultTools` is intentionally empty (`[]`), use `["codemode"]` instead. `["+codemode"]` also enables Pi’s default tools.
