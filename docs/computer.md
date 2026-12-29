# Computer

**Computer** lets Pi see and operate your existing desktop. You control access from **Bitter Computer**, a separate app that runs on that desktop. Pi can run there or on another computer.

Loading the extension doesn’t install the app, connect to it or request permissions.

[Open the app](#open-bitter-computer) · [Privacy](#access-and-privacy) · [Control access](#turn-access-on-and-off) · [Troubleshoot](#if-access-pauses-or-wont-stay-off) · [Use in Pi](#using-computer-in-pi) · [Update or remove](#updating-and-removing)

## Open Bitter Computer

In interactive Pi on the desktop, type **`/computer`**. The first run installs and opens Bitter Computer for your account. After that, the same command reopens it.

**No Pi on the desktop?** With Node.js 24 or later and Git, run this in a terminal there:

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
```

### Linux

You need a Wayland session on KDE Plasma or GNOME, with system Python 3.13 or later. The [helper](../computer/kde/README.md) is included, with no build, AppImage or FUSE needed.

Opening Bitter Computer adds it to your app launcher and installs its taskbar icon. You don’t have to turn on access for this.

Setup checks dependencies before installing or updating and if opening fails. It reports problems in Pi or the terminal where you ran it. For missing components reported later, see the [Linux requirements](../computer/kde/README.md#requirements). GNOME has [input limitations](#screens-and-input).

### macOS

You need macOS 14 or later. The first run builds [Bitter Computer](../computer/macos/README.md) from source and installs it in `~/Applications`. Allow several minutes: the first installation took 4 min 36 s on a 2018 Intel MacBook Pro running macOS Sequoia. Pi shows elapsed time while it builds. You can keep using Pi. If setup says Apple’s Command Line Tools are missing, run `xcode-select --install` in a terminal on the Mac.

The app is signed locally, not notarized, and there’s no ZIP to download. Don’t rely on locking the screen to stop sharing. Turn **Desktop access** off before leaving the Mac unattended.

### Pi over SSH

1. Open the app on the desktop as above.
2. In a terminal on the same desktop, [connect to the Pi host](connect.md). Replace `HOST` with the SSH destination for the Pi machine:

   ```sh
   npx --allow-git=root github:zenworr/bitter-pi connect HOST computer
   ```

3. Keep the command running while Pi uses the desktop.

If you forward the socket yourself, set `BITTER_COMPUTER_SOCKET` to the forwarded path when starting Pi on the Pi host.

## Access and privacy

**While access is on, any program that can reach the helper’s socket can use the permissions you allow.** This includes programs on a [remote machine](connect.md) if you forward the socket.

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

The **Desktop access** switch in Bitter Computer starts **Off**. Under **Allow access for**, choose 5 or 15 minutes (default: 15), 1, 4 or 16 hours, **Custom hours** or **Indefinitely**. Neither a saved OS permission nor a Pi command can grant new access or extend the time.

### Turn on access on Linux

1. In Bitter Computer, choose a duration and turn on **Desktop access**.
2. If KDE or GNOME opens a sharing dialog, choose the screens and input access there, not in Bitter Computer. Declining turns access off.
3. Wait for Bitter Computer to show **On**. It also shows how many screens you’re sharing and whether you’ve allowed pointer or keyboard input.

Optional: if you want Pi to find controls by name, choose **Enable accessibility** if offered. This affects the whole desktop and stays on after sharing stops. [Accessibility actions](#accessibility) work separately from screen sharing.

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

Open Bitter Computer while access is on. Each row shows one connected agent and its latest activity. Hover over the name for counts by request type and short, random labels for the session and run. These aren’t Pi session IDs.

- **Requests** count attempts, including failed ones, but not `ping` or `capabilities`. A batch of keystrokes or clicks counts as one request. Counts reset when the last connection in a row closes.
- **Idle** means no tracked request has been active for two seconds. You’ll see **Listening** instead if an event subscription is open, or **Key or button held** if the helper still has a press to release. This tells you what the helper tracks, not the physical state of your keyboard or mouse. A brief connection may end before the list refreshes.
- **Disconnect** closes that row’s current connections. It can’t undo actions already sent, and agents can reconnect. To stop everyone, turn **Desktop access** off.
- **Names aren’t verified.** A Pi run using separate input and screen connections counts as one agent. Older clients can appear as separate **Unknown client** rows.
- **What the list receives:** Pi sends a display name, project folder name, short hostname and random identifiers to the Computer helper, including over forwarded connections. The list shows categories, not typed text, screenshots or page content. It keeps no history.

### Stop access

Turn **Desktop access** off in Bitter Computer. Everyone also disconnects when time expires or when you choose **Stop Sharing** in the Linux desktop’s sharing controls. None of these can undo actions already sent.

**To find the switch again:**

- **Linux with a system tray:** Closing the window leaves the helper running. Click its tray icon or open the app again.
- **Linux without a tray:** Closing the window quits.
- **macOS:** Click the Bitter Computer icon in the menu bar. Hover over it to see when access ends.

**Quit** disconnects everyone but keeps your access setting. Reopening the app can restore access if time remains. To prevent that, turn **Desktop access** off before you quit. The clock keeps running while the app is closed or the computer is locked or asleep. The helper doesn’t start at login by itself.

### If access pauses or won’t stay off

- **The time limit was reached:** Choose a duration and turn **Desktop access** on again.
- **The computer locked or went to sleep:** Clients are disconnected when the app detects this. If Bitter Computer shows **Reconnect**, click it to resume with the time you have left. On a Mac that still says **Locked** after you unlock it, quit and reopen Bitter Computer. GNOME can end sharing when it locks. If so, turn **Desktop access** on again after unlocking.
- **Displays changed on Linux:** This can also disconnect clients. The helper tries to resume if the desktop allows it. KDE or GNOME may show its sharing dialog again.
- **Bitter Computer can’t remove the saved setting:** Access may turn on again. Choose **Quit** in the app and delete the saved file before reopening it:
  - **Linux:** `~/.local/state/bitter-computer/grant`, or `$XDG_STATE_HOME/bitter-computer/grant` if `XDG_STATE_HOME` is set
  - **macOS:** `~/Library/Application Support/bitter-computer/grant`

## Updating and removing

### Updating

1. [Update Bitter Pi](setup.md#updating), restart Pi (not just `/reload`) and run `/computer` in Pi on the desktop. Without Pi there, repeat the [`npx` command](#open-bitter-computer) in a desktop terminal.
2. If the command asks you to quit Bitter Computer, choose **Quit** in the app and run the command again.

On Linux, access and its original deadline carry over. On macOS, a changed app signature ends access. If Settings shows a permission as enabled but the app doesn’t, [approve the current copy](#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting).

### Removing

Remove the helper and its saved access before removing Bitter Pi:

1. Choose **Quit** in Bitter Computer.
2. Run `/computer uninstall` in Pi on the desktop. If the desktop doesn’t have Pi, append `uninstall` to the [first `npx` command](#open-bitter-computer) instead.

OS packages and permissions are separate.

## Using Computer in Pi

Computer is included in Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/computer.ts`. Browser isn’t required.

With [Code Mode](setup.md#enabling-code-mode) off, the model can call `computer` directly. In Code Mode, `await describeTool('computer')` describes the tool. To check the connection and available operations without taking a screenshot or inspecting applications:

```js
return await tools.computer({ method: 'capabilities' });
```

`capabilities.accessRemainingMs` is the number of milliseconds left when the desktop app prepared the reply. `null` means no time limit. If the field is missing (older app), the limit is unknown. Access can end earlier.

`method: 'schema'` works offline. It returns the configured socket path and local paths to the [protocol reference](../src/computer/reference/protocol.md), AT-SPI definitions and macOS AX reference.

Pi connects on demand and reuses connections across turns in the same run, including queued follow-ups. Sessions, subagents and JavaScript jobs have separate connections but share your pointer and keyboard.

Computer closes its connections when a run ends or you cancel it, and before an automatic retry or end-of-run compaction. This lets the helper release held input and doesn’t turn desktop access off. After a retry, Pi connects again on demand but doesn’t press held keys or buttons again.

During automatic compaction between turns in the same run, Computer keeps its files and subscriptions but closes the input connection when Pi notifies it. A held key or button can be released mid-drag.

Computer closes the input connection before Checkpoints starts summarizing and before Bitter Pi waits for subagents in print and JSON modes, regardless of which Bitter Pi extension loads first. Pi runs extension callbacks in load order, so an earlier third-party extension can still delay release or cancel compaction before Computer is notified.

### Screens and input

When several screens are shared, specify a `source` from `capabilities` in the capture. To move to a point in a screenshot, pass the capture’s `view` with the input batch. Measure in **`view.pixels`**, the dimensions of the returned image, even for a resized crop. Pi or the model provider may display a smaller copy. A changed layout or sharing session can invalidate the view. See the [capture and input example](../src/computer/reference/protocol.md#input) for the coordinate mapping and platform-specific codes.

On GNOME, if **any** display is scaled, the helper refuses absolute moves on every screen because the pointer can land in the wrong place. Relative motion, keyboard input and capture remain available if granted. GNOME 48.7 with GTK 4.18.6 can miss scale changes, leaving clients connected with stale views. Capture can then fail or absolute motion can stay disabled at 100%. **After changing display scale in GNOME, choose Quit in Bitter Computer and open it again.** Quitting disconnects everyone.

On Plasma 6.8.4, typing a character outside the current keyboard layout can release held keys.

`submitted` counts events handed to the OS, not application responses. The default reply timeout is 30 seconds; `timeoutMs: 0` disables Pi’s timer, not the desktop’s own limits. If Pi stops waiting for a capture or accessibility tree, it asks the helper to cancel it. A native call already in progress may still finish. A timeout doesn’t mean the action stopped. An input timeout closes that input connection, so other batches on it may also fail after partial delivery. Held input is released where possible. Pi doesn’t replay events. Other requests use a separate connection and can still take effect after timing out.

### Accessibility

On Linux, [AT-SPI](../src/computer/reference/protocol.md#accessibility-on-linux) exposes application controls, actions and events. Don’t use its bounds as screen positions on Wayland. Qt applications can be missing when desktop accessibility is off. Capture and input don’t depend on this setting. Choose **Enable accessibility** in Bitter Computer, before or during sharing. This turns on the desktop-wide AT-SPI setting, not a screen reader. It stays on after sharing stops and does not itself start sharing. The window checks the result. If an app still doesn’t appear, try reopening that app.

On macOS, [AX](../src/computer/reference/ax.md) uses connection-specific element references and screen points, not image pixels. Notifications are per application or element. Neither platform guarantees that an application exposes a particular control or accepts an action.

### Results and retention

Computer writes files on the **Pi host**. `file: true` saves a capture as an image with its `view` returned separately, or saves data as JSON (JSONL for accessibility trees). Large direct JSON results also go to files. Code Mode can filter structured results before returning them to the model.

If Pi can’t save a result, the error says the request returned and includes the result if it’s short, such as the `submitted` count or a capture’s `view`.

`atspi.subscribe` and `ax.subscribe` return the path to a shared live JSONL file for the run. A subscription can take effect in part. Errors include the log path while it’s available, and the helper reports which registrations it could confirm. A lost connection or an automatic retry adds `{"method":"disconnect"}`. Reconnecting doesn’t restore subscriptions. If recording fails, the next subscription reports the gap instead of appending to an incomplete file. A later subscription starts a new file.

Computer’s own files last through automatic retries. Pi deletes them when the run finishes or is cancelled. **Code Mode’s `image(shot)` also saves a separate temporary image** and reports its path. Computer doesn’t delete that copy or remove images from conversation history.
