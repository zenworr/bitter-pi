# Computer

**Computer** lets Pi see and operate your existing desktop. A separate application, **Bitter Computer**, runs in the graphical session. Pi can run there or on another computer. Loading the extension doesn’t install the helper, connect to it or request permissions.

## Open Bitter Computer

In interactive Pi on the desktop, type **`/computer`**. The first time you run the command, Pi sets up the app for your account. Run it again to see the access switch. No Pi on the desktop? With Node.js 24 or later and Git, run:

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
```

- **Linux:** Use a Wayland session on KDE Plasma or GNOME with system Python 3.13 or later. The package includes the [helper](../computer/kde/README.md). No build, AppImage or FUSE is needed. Setup checks dependencies before installing or updating and if opening fails, and reports problems in Pi or the terminal where you ran it. For missing components reported later, see the [Linux requirements](../computer/kde/README.md#requirements). GNOME has [input limitations](#screens-and-input).
- **macOS 14 or later (experimental):** The first time you run the command, it builds [Bitter Computer](../computer/macos/README.md) locally in `~/Applications`. This can take a few minutes. If setup says Apple’s Command Line Tools are missing, run `xcode-select --install` in a terminal on the Mac. The app is signed locally, not notarized. Lock detection is **unverified**. Turn **Desktop access** off in Bitter Computer before leaving a test session unattended.
- **Pi over SSH:** Open the app on the desktop as above. In a terminal on the same desktop, [connect to the Pi host](connect.md) with `npx --allow-git=root github:zenworr/bitter-pi connect HOST computer`. Keep it running. Replace `HOST` with the SSH destination for the Pi machine. If you forward the socket yourself, set `BITTER_COMPUTER_SOCKET` to the forwarded path when starting Pi on the Pi host.

## Access and privacy

**While access is on, any program that can reach the helper’s socket can use the permissions you allow.** This includes programs on a [remote machine](connect.md) if you forward the socket. Turning [Browser](browser.md) off doesn’t hide browser windows from Computer.

- **Linux:** After you turn on **Desktop access**, KDE or GNOME may ask which screens to share in a system dialog. Pi can take screenshots of the screens you share. If you allow input, Pi may still type or click in windows on other screens. Accessibility actions can reach background apps and apps on other screens, even if you turn off **Allow Remote Interaction** in GNOME’s dialog.
- **macOS:** Screen Recording covers all available displays. There’s no screen picker. To avoid sharing a new permission immediately, turn **Desktop access** off before approving it.

Pi can send screenshots and app content to your model provider. They may also stay in chat history. Code Mode can also leave [separate copies on disk](#results-and-retention).

While access is on, open Bitter Computer on the desktop to see connected agents. Each row shows the current action and how many actions the agent has taken. After two seconds without activity, it shows **Idle**, or **Listening** if the agent is subscribed to events. A Pi run using separate input and screen connections counts as one agent. Hover over the name for short session and run IDs and counts by type of action.

Pi sends a display name, project folder name, short hostname and random identifiers to the Computer helper, including over forwarded connections. The list shows categories, not typed text, screenshots or page content. It keeps no history. Older clients can appear as separate **Unknown client** rows.

In Bitter Computer, **Disconnect** closes that row’s current connections. It can’t undo actions already sent. Names aren’t verified. Agents can reconnect. To stop everyone, turn **Desktop access** off.

## Turn access on and off

1. The first time you open Bitter Computer, **Desktop access** is **Off**.
   - **Linux:** If you want Pi to find controls by name, choose **Enable accessibility** if offered. This optional setting affects the whole desktop and stays on after sharing stops.
   - **macOS:** In Bitter Computer, choose **Allow…** only for the permissions you need: **Screen Recording** for screenshots or **Accessibility** for app controls, mouse and keyboard. If you requested Accessibility but macOS didn’t prompt you, choose **Open Accessibility Settings…** in Bitter Computer. In System Settings, enable Bitter Computer, not Pi or the terminal. On macOS 27.3 or later, look under **System & App Protection Override** for Accessibility. Then return to Bitter Computer and choose **Recheck**.
2. In Bitter Computer, choose how long to allow access. The default is 15 minutes. You can also choose 5 minutes, 1, 4 or 16 hours, **Custom hours** or **Indefinitely**. Turn on **Desktop access**. On Linux the helper installs a launcher entry and icon so the desktop can identify it.
3. **Linux:** If KDE or GNOME opens a sharing dialog, choose what to share there. Declining turns access off. Bitter Computer shows how many screens you’re sharing and whether you’ve allowed pointer or keyboard input. [Accessibility actions](#accessibility) work separately.

   **macOS:** Pi can use the permissions you approved in step 1. If you approved none, access waits for permission.
4. Wait for Bitter Computer to show **On**. Neither a saved OS permission nor a Pi command can grant new access or extend the time.

When Bitter Computer restores access on Linux, KDE or GNOME may reuse your previous choice without asking. **To request different screens**, turn **Desktop access** off in Bitter Computer, then on again. This disconnects everyone and starts a new sharing request.

On Linux, if your desktop has a system tray, closing the Bitter Computer window leaves the helper running. Click its tray icon or open the app again to see the switch. Without a tray, closing the window quits. On macOS, use the Bitter Computer icon in the menu bar to reach the switch.

- Everyone disconnects when you turn **Desktop access** off in Bitter Computer, when time expires or when you choose **Stop Sharing** in the Linux desktop’s sharing controls. None of these can undo actions already sent.
- **If Bitter Computer can’t remove the saved setting**, access may turn on again. Choose **Quit** in the app and delete the saved file before reopening it. On Linux, delete `~/.local/state/bitter-computer/grant` or `$XDG_STATE_HOME/bitter-computer/grant` if `XDG_STATE_HOME` is set. On macOS, delete `~/Library/Application Support/bitter-computer/grant`.
- Clients are disconnected when the app detects that the computer has locked or gone to sleep. On Linux, display changes can also disconnect clients, and the helper tries to resume if the desktop allows it. KDE or GNOME may show its sharing dialog again. If Bitter Computer shows **Reconnect**, click it to resume with the time you have left. GNOME can end sharing when it locks. If so, turn **Desktop access** on again after unlocking.
- **Quit** in Bitter Computer disconnects clients but keeps your access setting. Reopening the app can restore it if time remains. The clock keeps running while the app is closed or the computer is locked or asleep. The helper doesn’t start at login by itself.

## Updating and removing

After [updating Bitter Pi](../README.md#updating-and-removing), restart Pi (not just `/reload`) and run `/computer` in Pi on the desktop. Without Pi there, repeat the [`npx` command](#open-bitter-computer) in a desktop terminal. If the command reports that an update is waiting, choose **Quit** in Bitter Computer and run the command again. On Linux, access and its original deadline carry over. On macOS, a changed app signature ends access. If the app was rebuilt, remove the old Bitter Computer entries in **System Settings → Privacy & Security**, then [approve the new build](#turn-access-on-and-off).

To remove the helper and its saved access, choose **Quit** in Bitter Computer, then run `/computer uninstall` in Pi on the desktop before removing Bitter Pi. If the desktop doesn’t have Pi, append `uninstall` to the [first `npx` command](#open-bitter-computer) instead. OS packages and permissions are separate.

## Using Computer in Pi

Computer is included in Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/computer.ts`. Browser isn’t required.

With [Code Mode](../README.md#enabling-code-mode) off, the model can call `computer` directly. In Code Mode, `await api('computer')` describes the tool. To check the connection and available operations without taking a screenshot or inspecting applications:

```js
return await tools.computer({ method: 'capabilities' });
```

`method: 'schema'` works offline. It returns the configured socket path and local paths to the [protocol reference](../src/computer/reference/protocol.md), AT-SPI definitions and macOS AX reference.

Pi connects on demand and reuses connections across turns in the same run, including queued follow-ups. Sessions, subagents and JavaScript jobs have separate connections but share your pointer and keyboard.

When a run ends or you cancel it, Computer closes its connections so the helper can release held input. This happens before manual or end-of-run compaction and doesn’t turn desktop access off. If Pi starts another run to retry or continue, it connects again on demand.

During automatic compaction between turns in the same run, Computer keeps its files and subscriptions but closes the input connection when Pi notifies it. A held key or button can be released mid-drag.

Pi runs extension callbacks in load order. The package loads Computer first. If you load extensions individually, put Computer before Agents, Jobs and Checkpoints. Otherwise, in print and JSON modes, input can stay held while Pi waits for subagents. An earlier extension can also start summarizing or cancel compaction before Computer is notified.

### Screens and input

When several screens are shared, specify a `source` from `capabilities` in the capture. To move to a point in a screenshot, pass the capture’s `view` with the input batch. Measure in **`view.pixels`**, the dimensions of the returned image, even for a resized crop. Pi or the model provider may display a smaller copy. A changed layout or sharing session can invalidate the view. See the [capture and input example](../src/computer/reference/protocol.md#input) for the coordinate mapping and platform-specific codes.

On GNOME, if **any** display is scaled, the helper refuses absolute moves because the pointer can land in the wrong place. Relative motion, keyboard input and capture remain available if granted. GNOME 48.7 with GTK 4.18.6 can miss scale changes, leaving clients connected with stale views. Capture can then fail or absolute motion can stay disabled at 100%. **After changing display scale in GNOME, choose Quit in Bitter Computer and open it again.** Quitting disconnects everyone.

On Plasma 6.8.4, typing a character outside the current keyboard layout can release held keys.

`submitted` counts events handed to the OS, not application responses. The default reply timeout is 30 seconds; `timeoutMs: 0` disables Pi’s timer, not the desktop’s own limits. If Pi stops waiting for a capture or accessibility tree, it asks the helper to cancel it. A native call already in progress may still finish. A timeout doesn’t mean the action stopped. An input timeout closes that input connection, so other batches on it may also fail after partial delivery. Held input is released where possible. Pi doesn’t replay events. Other requests use a separate connection and can still take effect after timing out.

### Accessibility

On Linux, [AT-SPI](../src/computer/reference/protocol.md#accessibility-on-linux) exposes application controls, actions and events. Don’t use its bounds as screen positions on Wayland. Qt applications can be missing when desktop accessibility is off. Capture and input don’t depend on this setting. Choose **Enable accessibility** in Bitter Computer, before or during sharing. This turns on the desktop-wide AT-SPI setting, not a screen reader. It stays on after sharing stops and does not itself start sharing. The window checks the result. If an app still doesn’t appear, try reopening that app.

On macOS, [AX](../src/computer/reference/ax.md) uses connection-specific element references and screen points, not image pixels. Notifications are per application or element. Neither platform guarantees that an application exposes a particular control or accepts an action.

### Results and retention

Computer writes files on the **Pi host**. `file: true` saves a capture as an image with its `view` returned separately, or saves data as JSON (JSONL for accessibility trees). Large direct JSON results also go to files. Code Mode can filter structured results before returning them to the model.

`atspi.subscribe` and `ax.subscribe` return the path to a shared live JSONL file for the run. A lost connection adds `{"method":"disconnect"}`. Reconnecting doesn’t restore subscriptions. If recording fails, the next subscription reports the gap instead of appending to an incomplete file. A later subscription starts a new file.

Computer deletes its own files when the run ends or is cancelled. **Code Mode’s `image(shot)` also saves a separate temporary image** and reports its path. Computer doesn’t delete that copy or remove images from conversation history.
