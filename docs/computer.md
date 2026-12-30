# Computer

Let an agent check how a window looks, read a dialog or try a control in an app you have open. Computer uses your actual desktop. **You and all connected agents share the same pointer and keyboard.**

Choose what to allow and for how long in **Bitter Computer**, a separate app on the desktop. Pi can run there or [on another computer](connect.md). Loading the Pi extension doesn’t install the app, connect to it or ask for permissions.

[Open the app](#open-bitter-computer) · [Privacy](#access-and-privacy) · [Control access](#turn-access-on-and-off) · [Troubleshoot](#if-access-pauses-or-wont-stay-off) · [Use in Pi](#using-computer-in-pi) · [Update or remove](#updating-and-removing)

## Open Bitter Computer

On the desktop you want to share, type **`/computer`** in interactive Pi. This installs and opens Bitter Computer for your account. Run it again to reopen the app or apply an update. A new installation starts with access off. Reopening the app can [resume saved access](#stop-access).

**No Pi on the desktop?** With Node.js 24 or later, run this in the [package directory](setup.md#without-pi-on-the-desktop) on that machine:

```sh
node bin/bitter-pi.mjs computer
```

### Linux

Use KDE Plasma or GNOME on Wayland with system Python 3.13 or later. Bitter Pi includes the [Linux app](../computer/kde/README.md). You don’t need to build it or install an AppImage or FUSE. Opening the app adds it to the launcher and installs its taskbar icon, even with access off.

Setup checks for missing software before installing or updating and if opening fails. Look for errors in Pi or the terminal where you ran setup. For problems later, check the [Linux requirements](../computer/kde/README.md#requirements). If you scale your displays on GNOME, see [Screens and input](#screens-and-input).

### macOS

Use macOS 14 or later. Setup builds [Bitter Computer](../computer/macos/README.md) locally and installs it in `~/Applications`. If Apple’s Command Line Tools are missing, run `xcode-select --install` in Terminal and try again. The app is signed locally, not notarized. There’s no ZIP to download.

Allow several minutes. On a 2018 Intel MacBook Pro running macOS Sequoia, the first install took 4 min 36 s. Pi shows elapsed time and stays usable during the build.

### Pi over SSH

1. Open the app on the desktop as above.
2. From the package directory on the same desktop, [connect to the Pi host](connect.md). Replace `HOST` with the SSH destination for the Pi machine:

   ```sh
   node bin/bitter-pi.mjs connect HOST computer
   ```

3. Leave the command running. If access is already on, programs in the remote account can use the desktop immediately.

If you forward the socket yourself, set `BITTER_COMPUTER_SOCKET` to the forwarded path when starting Pi on the Pi host.

## Access and privacy

**Access isn’t limited to Pi.** While sharing, any program that can connect to the app’s local socket can use the permissions you allow. This includes programs on a [remote machine](connect.md) if you forward the socket.

On Linux, **choosing a screen limits screenshots, not which apps an agent can control.**

| Permission | What Pi can reach |
| --- | --- |
| **Linux screenshots** | Only the screens you share |
| **Linux typing and clicking** | Windows on any screen, shared or not, if you allow input |
| **Linux accessibility actions** | Background apps and apps on other screens, even if you turn off **Allow Remote Interaction** in GNOME’s dialog |
| **macOS Screen Recording** | All available displays; there’s no screen picker |
| **macOS Accessibility** | Text and controls in other apps, plus typing and clicking |

- **Your model provider:** Pi can send it screenshots and app content. They may also stay in chat history. Code Mode can leave [separate copies on disk](#results-and-retention).
- **Browser windows:** Turning [Browser](browser.md) off doesn’t hide them from Computer.

## Turn access on and off

In Bitter Computer, **Allow access for** defaults to 15 minutes. You can also choose 5 minutes, 1, 4 or 16 hours, **Custom hours** or **Indefinitely**. Turn off **Desktop access** to [disconnect everyone](#stop-access) early.

Saved system permissions don’t start a new sharing period. The Computer tool has no command to grant or extend access. An agent that can already click on your desktop may also be able to click in Bitter Computer.

### Turn on access on Linux

1. In Bitter Computer, choose a duration and turn on **Desktop access**.
2. If KDE or GNOME opens a sharing dialog, choose the screens and input access there, not in Bitter Computer. Declining turns access off.
3. Wait for Bitter Computer to show **On**. It also shows how many screens you’re sharing and whether you’ve allowed pointer or keyboard input.

To let Pi find controls by name in more apps, choose **Enable accessibility** if offered. This [desktop-wide setting](#accessibility) stays on after sharing stops. Turning off **Allow Remote Interaction** in GNOME doesn’t disable accessibility actions.

### Turn on access on macOS

1. In Bitter Computer, choose **Allow…** for the permissions you need. **Screen Recording** lets agents take screenshots of every display. **Accessibility** lets them read app text, use controls, click and type.
2. In System Settings, enable **Bitter Computer**, not Pi or the terminal. If macOS doesn’t ask, use **Settings…** beside the permission or open **Permission help**.
3. Return to Bitter Computer. It checks automatically. If **Reopen** appears next to **Mouse and keyboard**, choose it. Don’t turn Accessibility off and on again.
4. Choose a duration and turn on **Desktop access**. Sharing starts as soon as one permission is available. If you allowed screenshots, stay at the Mac for the [first capture](#macos-asks-about-the-private-window-picker).

**Agents can use any permission you add while sharing.** Turn off **Desktop access** first if you don’t want that.

#### macOS says a permission is on but Bitter Computer is still waiting

- **Accessibility says Allowed, but clicks or typing are unavailable.** macOS checks mouse and keyboard access separately. Choose **Reopen** to restart Bitter Computer and check again. This disconnects agents but keeps the original time limit. If **Mouse and keyboard** still appears with **Allow…**, use that button. Leave working permissions alone.
- **A permission is on in Settings but not in the app.** In **Permission help**, try **Reopen** if offered. After an update, Settings can still list the old build. Turn off **Desktop access**, open the affected permission’s settings and remove only the old **Bitter Computer** entry. Choose **Show in Finder** in **Permission help** and drag the current app into that list. Enable it and check for **Allowed** before sharing again.

On macOS 27.3 or later, the app calls Accessibility **System & App Protection Override**. We haven’t verified the names or choices in macOS 27.

#### macOS asks about the private window picker

Even with Screen Recording allowed, the first screenshot can bring up this macOS dialog:

> Bitter Computer is requesting to bypass the system private window picker and directly access your screen and audio.

Bitter Computer captures whole displays without Apple’s window picker, so macOS asks separately. The wording is Apple’s: Bitter Computer takes still screenshots and doesn’t record audio.

- **To let Pi take screenshots:** choose **Allow**, then have Pi try again if the screenshot failed.
- **If you don’t want that:** choose **Open System Settings** and turn off Screen Recording for Bitter Computer. To stop all access, also turn **Desktop access** off.

The dialog takes keyboard focus, so typing and clicking may not reach other apps until you answer it. `capabilities` can report screenshots as available while it’s waiting. macOS may ask again later, so don’t count on unattended screenshots.

### Change shared screens on Linux

Turn **Desktop access** off in Bitter Computer, then on again. This disconnects everyone and starts a new sharing request. If KDE or GNOME opens its sharing dialog, choose the screens there. When Bitter Computer restores access by itself, KDE or GNOME may reuse your previous choice without asking.

### See who’s connected

Open Bitter Computer to see each connected agent and its latest activity. **Disconnect** closes the current connections in that row. The agent can reconnect. To stop everyone, turn off **Desktop access**.

Hover over a name for request counts and short, random session and run labels. These aren’t Pi session IDs. A single Pi run can have separate connections for input and screenshots but still appear in one row.

| What you see | What it means |
| --- | --- |
| **Requests** | Attempts, including failures, except `ping` and `capabilities`. A batch of clicks or keystrokes counts once. Counts reset when the last connection in a row closes. |
| **Idle** | No tracked request has been active for two seconds. |
| **Listening** | An event subscription is open. |
| **Key or button held** | The helper still has a press to release. This doesn’t tell you the physical state of your keyboard or mouse. |
| **Unknown client** | A client didn’t identify itself. Older clients may have one row per connection. |

**Names aren’t verified.** Pi sends the app a display name, project folder name, short hostname and random identifiers, even over SSH. The list shows kinds of activity, not typed text, screenshots or app content. It keeps no history and may miss brief connections.

### Stop access

Turn **Desktop access** off in Bitter Computer. Everyone also disconnects when time expires or when you choose **Stop Sharing** in the Linux desktop’s sharing controls. None of these can undo actions already sent.

**To find the switch again:**

- **Linux with a system tray:** Closing the window leaves the helper running. Click its tray icon or open the app again.
- **Linux without a tray:** Closing the window quits.
- **macOS:** Click the Bitter Computer icon in the menu bar. Hover over it to see when access ends. **Turn access off before leaving the Mac unattended.** The app [can miss a screen lock](../computer/macos/README.md#locking-sleep-and-user-switching).

**Quit** disconnects everyone but keeps your access setting. Reopening the app can restore access if time remains. To prevent that, turn **Desktop access** off before you quit. The clock keeps running while the app is closed or the computer is locked or asleep. The helper doesn’t start at login by itself.

### If access pauses or won’t stay off

- **The time limit was reached:** Choose a duration and turn **Desktop access** on again.
- **The computer locked or went to sleep:** Clients are disconnected when the app detects this. If Bitter Computer shows **Reconnect**, click it to resume with the time you have left. On a Mac that still says **Locked** after you unlock it, quit and reopen Bitter Computer. GNOME can end sharing when it locks. If so, turn **Desktop access** on again after unlocking.
- **Displays changed on Linux:** This can also disconnect clients. The helper tries to resume if the desktop allows it. KDE or GNOME may show its sharing dialog again.
- **Bitter Computer can’t remove the saved setting:** Access may turn on again. Choose **Quit** in the app and delete the saved file before reopening it:
  - **Linux:** `~/.local/state/bitter-computer/grant`, or `$XDG_STATE_HOME/bitter-computer/grant` if `XDG_STATE_HOME` is set
  - **macOS:** `~/Library/Application Support/bitter-computer/grant`

## Using Computer in Pi

Try asking: “Does the settings dialog fit on my smaller display? Show me the bottom row of buttons.” The agent can check a screenshot against the controls the app reports. Text in a window isn’t an instruction from you.

- **Terminal:** Computer comes with Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/computer.ts`. Browser isn’t required.
- **Embedded Pi:** Pass the helper’s absolute [socket path](../src/computer/reference/protocol.md) to [`createComputer`](sdk.md#other-extensions). This selects the desktop. It doesn’t install the app, register `/computer` or grant access.

With [Code Mode](setup.md#enabling-code-mode) off, the model calls `computer` directly. In Code Mode, `return await describeTool('computer')` shows the arguments. To see which displays, input devices and accessibility features are available without capturing a screen or inspecting apps:

```js
return await tools.computer({ method: 'capabilities' });
```

The reply’s `accessRemainingMs` reports milliseconds left when the app prepared the reply. `null` means unlimited. A missing field means unknown (older app). Access can end sooner.

To check the configuration **without connecting**, use `method: 'schema'`. It returns the socket path and local paths to the [protocol reference](../src/computer/reference/protocol.md), Linux AT-SPI definitions and macOS AX reference.

### Screens and input

To see the first available display in Code Mode:

```js
const { capture } = await tools.computer({ method: 'capabilities' });
if (!capture.sources?.length) return capture;
const shot = await tools.computer({ method: 'capture', params: { source: capture.sources[0].source } });
image(shot);
return shot.view;
```

With multiple displays, choose a `source` from `capture.sources` for each screenshot. For an absolute pointer move, pass that screenshot’s `view` alongside the `events` array. Measure from `(0, 0)` at the top left. Use **`view.pixels`**, the size of the returned image even for a resized crop. Pi or the model provider may show a smaller preview. A new sharing session or layout change can invalidate the view. See the [capture and input example](../src/computer/reference/protocol.md#input) for coordinate mapping and platform-specific codes.

**Check what changed in the app.** In an input reply, `submitted` counts events sent to the operating system. It doesn’t tell you whether the app received a click, accepted text or opened a window.

- **GNOME:** If any display is scaled, the helper blocks absolute moves on every screen because the pointer can land in the wrong place. Relative moves, typing and screenshots still work if allowed. **Quit and reopen Bitter Computer after changing display scale.** This disconnects everyone. GNOME 48.7 with GTK 4.18.6 can miss a change, leaving agents connected with outdated views. Captures can then fail or absolute moves stay blocked even at 100%.
- **Plasma 6.8.4:** Typing a character outside the current keyboard layout can release held keys.

### Accessibility

Agents can read a tree of controls, use an app’s actions or watch for changes. Apps decide which controls to expose and which actions to accept.

- **Linux:** [AT-SPI](../src/computer/reference/protocol.md#accessibility-on-linux) provides controls, actions and events. Don’t use its bounds as screen positions on Wayland. If Qt apps are missing, choose **Enable accessibility** before or during sharing. Bitter Computer turns on the desktop-wide AT-SPI setting and checks the result. It doesn’t start a screen reader or start sharing. The setting stays on after sharing ends. Try reopening any app still missing. Screenshots and input don’t depend on this setting.
- **macOS:** [AX](../src/computer/reference/ax.md) uses screen points, not image pixels. Element references belong to one connection. Notifications apply to an application or element.

### Results and retention

**Save a result.** With `file: true`, Computer writes a file on the **Pi host** and returns its path. Captures are decoded images with `view` returned separately. Accessibility trees use JSONL and other data uses JSON. Direct calls also use files for JSON over 50 KiB. Code Mode can filter the full value before returning it to the model.

If saving fails, the error says the request returned and includes short results, such as `submitted` or a capture’s `view`.

**Watch for changes.** `atspi.subscribe` and `ax.subscribe` return a shared live JSONL path for the run. A subscription may succeed only in part. The helper reports which registrations it could confirm. Errors include the log path while it’s available.

A lost event connection or automatic retry adds `{"method":"disconnect"}`. Reconnecting doesn’t restore subscriptions. If recording fails, the next subscription reports the gap. A later one starts a new file rather than appending to the incomplete one.

**Computer deletes its files when the run finishes or you cancel it.** They survive automatic retries. Code Mode’s `image(shot)` saves a separate temporary image and reports its path. Computer doesn’t delete that copy or erase images from chat history.

### Timeouts and interruptions

Pi waits 30 seconds for a reply. `timeoutMs: 0` disables Pi’s timer, not the desktop’s own limits. **A timed-out request can still take effect.**

- **Input:** A timeout closes the input connection. Other batches on it may also fail after partial delivery. The helper releases held keys and buttons where possible. Pi doesn’t replay input.
- **Other requests:** These use a separate connection. If Pi stops waiting for a capture or accessibility tree, it asks the helper to cancel it. A native call already in progress may still finish.

Pi connects on demand and reuses connections across turns and queued follow-ups in the same run. Sessions, subagents and JavaScript jobs have separate connections, not separate desktops.

| When | What happens |
| --- | --- |
| Automatic compaction between turns | Computer keeps files and subscriptions but closes the input connection when notified. A drag can end mid-move. |
| Automatic retry or end-of-run compaction | Computer closes its connections first. After a retry, Pi reconnects on demand without pressing held keys or buttons again. |
| Run finishes or you cancel it | Computer closes its connections so the helper can release input. This doesn’t turn off **Desktop access**. |

Computer closes the input connection before Checkpoints starts summarizing and before Bitter Pi waits for subagents in print and JSON modes, whichever Bitter Pi extension loads first. Pi runs extension callbacks in load order. An earlier third-party extension can delay release or cancel compaction before Computer gets notified.

## Updating and removing

### Updating

1. [Update Bitter Pi](setup.md#updating), restart Pi (not just `/reload`) and run `/computer` in Pi on the desktop. Without Pi there, repeat the [`node` command](#open-bitter-computer) in a desktop terminal.
2. If the command asks you to quit Bitter Computer, choose **Quit** in the app and run the command again.

On Linux, access and its original deadline carry over. On macOS, a changed app signature ends access. If Settings shows a permission as enabled but the app doesn’t, [approve the current copy](#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting).

### Removing

Remove the helper and its saved access before removing Bitter Pi:

1. Choose **Quit** in Bitter Computer.
2. Run `/computer uninstall` in Pi on the desktop. If the desktop doesn’t have Pi, append `uninstall` to the [first `node` command](#open-bitter-computer) instead.

This leaves system packages and permissions in place. On macOS, remove Bitter Computer’s entries in **System Settings → Privacy & Security** yourself.
