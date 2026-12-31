# Computer

Computer lets the agent see and use the apps on your desktop. It can take screenshots, move the pointer, type, and read or operate the controls that apps expose through accessibility. For example:

> Does the settings dialog fit on my smaller display? Show me the bottom row of buttons.

There are two parts. **Computer** is the extension in Pi that gives the agent its tool. **Bitter Computer** is a separate app on your desktop, where you turn access on and off. Pi can run on the same machine or [on another one](connect.md).

**It’s your actual desktop.** You and every connected agent share one pointer and keyboard.

[Install](#open-bitter-computer) · [Access and privacy](#access-and-privacy) · [Turn it on and off](#turn-access-on-and-off) · [Troubleshoot](#if-access-pauses-or-wont-stay-off) · [Use it](#using-computer-in-pi) · [Update or remove](#updating-and-removing)

## Open Bitter Computer

In the Pi CLI on the desktop you want to share, run `/computer`. If the Pi CLI isn’t installed there, run this in a terminal with Node.js 24 or later:

```sh
npx bitter-pi@latest computer
```

To match a pinned version or use a local build, see [Running `bitter-pi` commands](setup.md#running-bitter-pi-commands).

This installs Bitter Computer for your account and opens it. A new installation starts with access off. Run the same command later to reopen the app or apply an update. If you left access on, [reopening the app can resume it](#stop-access).

### Linux

You need KDE Plasma or GNOME on Wayland, and the system’s Python 3.13 or later. The [app](../computer/kde/README.md) is included, so there’s nothing to build. Opening it adds a launcher entry and icon, even with access off.

If something is missing, setup says so in Pi or the terminal. See the [full requirements](../computer/kde/README.md#requirements). If you scale your displays on GNOME, read about [pointer limits](#screens-and-input) too.

### macOS

You need macOS 14 or later. Setup builds the [app](../computer/macos/README.md) on your Mac and installs it in `~/Applications`. If Apple’s Command Line Tools are missing, run `xcode-select --install` in Terminal and try again. The app is signed locally, not notarized.

Allow several minutes for the first build. It took 4 min 36 s on a 2018 Intel MacBook Pro running macOS Sequoia. The Pi CLI shows the elapsed time and stays usable.

### Pi over SSH

If Pi runs on another machine, open Bitter Computer on your desktop as above, then [connect it to the Pi host](connect.md):

```sh
npx bitter-pi@latest connect HOST computer
```

If you forward the socket yourself, set `BITTER_COMPUTER_SOCKET` to the forwarded path when you start Pi on the host.

## Access and privacy

**Any program running under your operating system account can use what you share**, not just Pi. If you [forward access over SSH](connect.md), so can programs in the remote account.

What that includes depends on your system and the permissions you give:

| Permission | What the agent can reach |
| --- | --- |
| **Linux screenshots** | Only the screens you share |
| **Linux typing and clicking** | Windows on any screen, shared or not, if you allow input |
| **Linux accessibility actions** | Background apps and apps on other screens, even if you turn off **Allow Remote Interaction** in GNOME’s dialog |
| **macOS Screen Recording** | All available displays; there’s no screen picker |
| **macOS Accessibility** | Text and controls in other apps, plus typing and clicking |

**On Linux, choosing a screen limits screenshots, not which apps the agent can control.**

**What the agent sees can leave your computer.** Pi can send screenshots and app contents to your model provider. They may also stay in your chat history, and Code Mode can leave [separate copies on disk](#results-and-retention).

Turning [Browser](browser.md) off doesn’t hide your browser windows from Computer.

## Turn access on and off

Bitter Computer has a **Desktop access** switch and a timer. **Allow access for** defaults to 15 minutes. You can also choose 5 minutes, 1, 4 or 16 hours, **Custom hours** or **Indefinitely**.

The agent’s tool has no command to grant or extend access. But an agent that can already click on your desktop may be able to click in Bitter Computer too.

### Turn on access on Linux

1. In Bitter Computer, choose a duration and turn on **Desktop access**.
2. If KDE or GNOME opens a sharing dialog, choose the screens and input access there. Declining turns access off.
3. Wait for Bitter Computer to show **On**. It also shows how many screens you’re sharing and whether you’ve allowed pointer or keyboard input.

To let the agent find controls by name in more apps, choose **Enable accessibility** if it’s offered. This is a [desktop-wide setting](#accessibility) that stays on after sharing stops. Turning off **Allow Remote Interaction** in GNOME doesn’t disable accessibility actions.

### Turn on access on macOS

1. In Bitter Computer, choose **Allow…** for the permissions you need. **Screen Recording** lets agents take screenshots of every display. **Accessibility** lets them read app text, use controls, click and type.
2. In System Settings, enable **Bitter Computer**, not Pi or the terminal. If macOS doesn’t ask, use **Settings…** beside the permission or open **Permission help**.
3. Return to Bitter Computer. It checks by itself. If **Reopen** appears next to **Mouse and keyboard**, choose it. Don’t turn Accessibility off and on again.
4. Choose a duration and turn on **Desktop access**. Sharing starts as soon as one permission is available. If you allowed screenshots, stay at the Mac for the [first one](#macos-asks-about-the-private-window-picker).

**A permission you add while sharing is available to agents right away.** If you don’t want that, turn off **Desktop access** first.

#### macOS says a permission is on but Bitter Computer is still waiting

- **Accessibility says Allowed, but clicks or typing are unavailable.** macOS checks mouse and keyboard access separately. Choose **Reopen** to restart Bitter Computer and check again. This disconnects agents but keeps the original time limit. If **Mouse and keyboard** still appears with **Allow…**, use that button. Leave working permissions alone.
- **A permission is on in Settings but not in the app.** In **Permission help**, try **Reopen** if offered. After an update, Settings can still list the old build. Turn off **Desktop access**, open the affected permission’s settings and remove only the old **Bitter Computer** entry. Choose **Show in Finder** in **Permission help** and drag the current app into that list. Enable it and check for **Allowed** before you share again.

On macOS 27.3 or later, the app calls Accessibility **System & App Protection Override**. We haven’t verified the names or choices in macOS 27.

#### macOS asks about the private window picker

Even with Screen Recording allowed, the first screenshot can bring up this macOS dialog:

> Bitter Computer is requesting to bypass the system private window picker and directly access your screen and audio.

macOS asks because Bitter Computer captures whole displays without Apple’s window picker. The wording is Apple’s: Bitter Computer takes still screenshots and doesn’t record audio.

- **To allow screenshots:** Choose **Allow**, then have Pi try again if the screenshot failed.
- **To refuse:** Choose **Open System Settings** and turn off Screen Recording for Bitter Computer. To stop all access, also turn **Desktop access** off.

The dialog takes keyboard focus, so typing and clicking may not reach other apps until you answer it. `capabilities` can report screenshots as available in the meantime. macOS may ask again later, so don’t count on unattended screenshots.

### Change shared screens on Linux

Turn **Desktop access** off and on again. This disconnects everyone and starts a new sharing request, and you can choose the screens if KDE or GNOME opens its dialog. When Bitter Computer restores access by itself, the desktop may reuse your previous choice without asking.

### See who’s connected

Bitter Computer lists each connected agent and what it did last.

![Bitter Computer on Linux with two connected agents, one shared screen and accessibility off](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/computer.png)

**Disconnect** closes one row’s current connections, but the agent can reconnect. To stop everyone, turn off **Desktop access**.

| What you see | What it means |
| --- | --- |
| **Requests** | Attempts, including failures, except `ping` and `capabilities`. A batch of clicks or keystrokes counts once. Counts reset when the last connection in a row closes. |
| **Idle** | No tracked request has been active for two seconds. |
| **Listening** | An event subscription is open. |
| **Key or button held** | The helper still has a press to release. This doesn’t tell you the physical state of your keyboard or mouse. |
| **Unknown client** | A client didn’t identify itself. Older clients may have one row per connection. |

Hover over a name for request counts and short, random session and run labels. These aren’t Pi session IDs. A single Pi run can have separate connections for input and screenshots but still appear in one row.

**Names aren’t verified.** Pi sends a display name, the project folder’s name, a short hostname and random identifiers, even over SSH. The list shows kinds of activity, not typed text, screenshots or app content. It keeps no history and may miss brief connections.

### Stop access

Turn **Desktop access** off in Bitter Computer. Everyone is also disconnected when time runs out, or when you choose **Stop Sharing** in the Linux desktop’s sharing controls. None of these can undo actions already sent.

**To find the switch again:**

- **Linux with a system tray:** Closing the window leaves the app running. Click its tray icon or open the app again.
- **Linux without a tray:** Closing the window quits the app.
- **macOS:** Click the Bitter Computer icon in the menu bar. Hover over it to see when access ends. **Turn access off before you leave the Mac unattended**, because the app [can miss a screen lock](../computer/macos/README.md#locking-sleep-and-user-switching).

**Quit isn’t the same as turning access off.** It disconnects everyone but keeps the setting, so reopening the app can restore access if time remains. The clock keeps running while the app is closed or the computer is locked or asleep. The app doesn’t start at login.

### If access pauses or won’t stay off

- **Time ran out:** Choose a duration and turn **Desktop access** on again.
- **The computer locked or went to sleep:** The app disconnects everyone when it detects this. If it shows **Reconnect**, click it to resume with the time you have left. On a Mac that still says **Locked** after you unlock it, quit and reopen Bitter Computer. GNOME can end sharing when it locks. If so, turn **Desktop access** on again after unlocking.
- **Displays changed on Linux:** This can also disconnect everyone. The app tries to resume if the desktop allows it. KDE or GNOME may show its sharing dialog again.
- **Bitter Computer can’t remove the saved setting:** Access may turn on again. Choose **Quit** and delete the saved file before you reopen the app:
  - **Linux:** `~/.local/state/bitter-computer/grant`, or `$XDG_STATE_HOME/bitter-computer/grant` if `XDG_STATE_HOME` is set
  - **macOS:** `~/Library/Application Support/bitter-computer/grant`

## Using Computer in Pi

Once access is on, just ask. The agent can compare a screenshot with the controls the app reports. Text in a window isn’t an instruction from you.

The extension comes with Bitter Pi and doesn’t need Browser. If you [load selected extensions](setup.md#loading-selected-extensions), include `extensions/computer.ts`. In a [Pi SDK application](sdk.md#other-extensions), pass the helper’s absolute [socket path](../src/computer/reference/protocol.md) to `createComputer`. That selects the desktop. It doesn’t install the app, register `/computer` or grant access.

The agent has one tool, `computer`, which it can call directly or from [Code Mode](setup.md#enabling-code-mode). To see which displays, input devices and accessibility features are available, without capturing a screen or inspecting apps:

```js
return await tools.computer({ method: 'capabilities' });
```

`accessRemainingMs` in the reply is the time left when the app prepared it. `null` means unlimited, and a missing field means unknown (an older app). Access can end sooner.

In Code Mode, `return await describeTool('computer')` shows the arguments. To check the configuration **without connecting**, use `method: 'schema'`. It returns the socket path and local paths to the [protocol reference](../src/computer/reference/protocol.md), Linux AT-SPI definitions and macOS AX reference.

### Screens and input

This script shows the first available display:

```js
const { capture } = await tools.computer({ method: 'capabilities' });
if (!capture.sources?.length) return capture;
const shot = await tools.computer({ method: 'capture', params: { source: capture.sources[0].source } });
image(shot);
return shot.view;
```

With several displays, choose a `source` from `capture.sources` for each screenshot.

**To click something in a screenshot**, pass that screenshot’s `view` alongside the `events` array. Coordinates start at `(0, 0)` in the top left and use **`view.pixels`**, the size of the returned image, even for a resized crop. Pi or the model provider may show a smaller preview, so don’t measure from that. A new sharing session or a layout change can invalidate the view. The [protocol reference](../src/computer/reference/protocol.md#input) has a complete example and the platform-specific codes.

**Always check what changed in the app.** `submitted` in the reply counts events sent to the operating system. It doesn’t tell you whether the app received a click, accepted text or opened a window.

Two desktop limitations to know about:

- **Scaled displays on GNOME:** If any display is scaled, the helper blocks absolute moves on every screen, because the pointer can land in the wrong place. Relative moves, typing and screenshots still work if allowed. **Quit and reopen Bitter Computer after changing display scale.** This disconnects everyone. GNOME 48.7 with GTK 4.18.6 can miss a change, leaving agents connected with outdated views. Captures can then fail or absolute moves stay blocked even at 100%.
- **Plasma 6.8.4:** Typing a character outside the current keyboard layout can release held keys.

### Accessibility

Agents can read an app’s tree of controls, use its actions or watch it for changes. Each app decides which controls to expose and which actions to accept.

**Linux** uses [AT-SPI](../src/computer/reference/protocol.md#accessibility-on-linux). Don’t use its bounds as screen positions on Wayland. If Qt apps are missing, choose **Enable accessibility** before or during sharing. This turns on AT-SPI for the whole desktop and stays on after sharing ends. It doesn’t start a screen reader or start sharing. Try reopening any app that’s still missing. Screenshots and input don’t depend on this setting.

**macOS** uses [AX](../src/computer/reference/ax.md), which measures in screen points, not image pixels. Element references belong to one connection. Notifications apply to an application or element.

### Results and retention

**To save a result**, add `file: true`. Computer writes a file on the **Pi host** and returns its path. Captures are saved as decoded images, with `view` returned separately. Accessibility trees use JSONL and other data uses JSON. Direct calls do this automatically for JSON over 50 KiB. Code Mode can filter the full value before returning it to the model. If saving fails, the error says that the request returned and includes short results, such as `submitted` or a capture’s `view`.

**To watch for changes**, use `atspi.subscribe` or `ax.subscribe`. Both return the path to a live JSONL file, shared for the run. A subscription may succeed only in part, and the reply reports which registrations the helper could confirm. Errors include the log path while it’s available.

A lost event connection or an automatic retry adds `{"method":"disconnect"}` to the file. Reconnecting doesn’t restore subscriptions. If recording fails, the next subscription reports the gap, and a later one starts a new file.

**Computer deletes its files when the run finishes or you cancel it.** They survive automatic retries. Code Mode’s `image(shot)` saves a separate temporary image and reports its path. Computer doesn’t delete that copy or erase images from chat history.

### Timeouts and interruptions

Pi waits 30 seconds for a reply. `timeoutMs: 0` disables Pi’s timer, not the desktop’s own limits. **A request that timed out can still take effect.**

- **Input:** A timeout closes the input connection. Other batches on it may also fail after partial delivery. The helper releases held keys and buttons where possible. Pi doesn’t replay input.
- **Other requests:** These use a separate connection. If Pi stops waiting for a capture or accessibility tree, it asks the helper to cancel it. A native call already in progress may still finish.

Pi connects on demand and keeps its connections across turns and queued follow-ups in the same run. Sessions, subagents and JavaScript jobs each have their own connections, but there’s still only one desktop.

| When | What happens |
| --- | --- |
| Automatic compaction between turns | Computer keeps files and subscriptions but closes the input connection when notified. A drag can end mid-move. |
| Automatic retry or end-of-run compaction | Computer closes its connections first. After a retry, Pi reconnects on demand without pressing held keys or buttons again. |
| The run finishes or you cancel it | Computer closes its connections so the helper can release input. This doesn’t turn off **Desktop access**. |

Computer also closes the input connection before Checkpoints starts summarizing, and before Bitter Pi waits for subagents in print and JSON modes. A third-party extension that loads earlier can delay the release, or cancel compaction before Computer gets notified, because Pi runs extension callbacks in load order.

## Updating and removing

### Updating

1. [Update Bitter Pi](setup.md#updating) and restart Pi. `/reload` isn’t enough.
2. On the desktop, run `/computer` again, or the [`npx` command](#open-bitter-computer) if the Pi CLI isn’t installed there.
3. If it asks you to quit Bitter Computer, choose **Quit** in the app and run the command again.

On Linux, access and its original deadline carry over. On macOS, a changed app signature ends access. If Settings shows a permission as enabled but the app doesn’t, [approve the current copy](#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting).

### Removing

Do this before you remove Bitter Pi:

1. Choose **Quit** in Bitter Computer.
2. Run `/computer uninstall` in the Pi CLI on the desktop, or `npx bitter-pi@latest computer uninstall` if it isn’t installed there.

This removes the app and its saved access. System packages and permissions stay in place. On macOS, remove Bitter Computer’s entries in **System Settings → Privacy & Security** yourself.
