# Computer

**Computer** lets Pi see and operate your existing desktop. A separate application, **Bitter Computer**, runs in the graphical session. Pi can run there or on another computer. Loading the extension doesn’t install the helper, connect to it or request permissions.

## Open Bitter Computer

In interactive Pi on the desktop, type **`/computer`**. The first open sets up the app for your account. Opening it again asks the app to show the access switch. No Pi on the desktop? With Node.js 24 or later and Git, run:

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
```

- **Linux:** Use a Wayland session on KDE Plasma or GNOME with system Python 3.13 or later. The package includes the [helper](../computer/kde/README.md). No build, AppImage or FUSE is needed. Setup checks dependencies before installing or updating and if opening fails. For missing components reported later, see the [Linux requirements](../computer/kde/README.md#requirements). GNOME has [input limitations](#screens-and-input).
- **macOS 14 or later (experimental):** The first open builds [Bitter Computer](../computer/macos/README.md) locally in `~/Applications`. This can take a few minutes. Install Apple’s Command Line Tools with `xcode-select --install` if prompted. The app is signed locally, not notarized. Lock detection is **unverified**. Turn access off before leaving a test session unattended.
- **Pi over SSH:** Open the app on the desktop as above. From the same desktop, [connect to the Pi host](connect.md) with `npx --allow-git=root github:zenworr/bitter-pi connect HOST computer`. Keep it running. Replace `HOST` with the SSH destination for the Pi machine. If you forward the socket yourself, set `BITTER_COMPUTER_SOCKET` to the forwarded path when starting Pi.

## Access and privacy

**Any program that can reach the socket can see and operate the desktop while access is on.** Forwarding the socket extends that access to clients at the other end. Sharing one screen limits captured pixels, not necessarily the keyboard target, pointer or applications accessible by name. Native actions can affect background applications. On GNOME, turning off **Allow Remote Interaction** in the sharing dialog can still leave AT-SPI actions available. Turning [Browser](browser.md) off doesn’t hide browser windows from Computer.

Screenshots and application content sent to the model go to your model provider and can remain in conversation history. Code Mode can also leave [separate copies on disk](#results-and-retention).

Open the desktop app while access is on to see connected agents. Each row shows the current action and a count. After two seconds without activity, it shows **Idle** or **Listening** for an open event subscription. A Pi run using separate input and screen connections counts as one agent. Hover over the name for session and run aliases and counts by action type.

Pi sends a display name, project folder name, short hostname and random identifiers to the Computer helper, including over forwarded connections. The list shows categories, not typed text, screenshots or page content. It keeps no history. Older clients can appear as separate **Unknown client** rows.

**Disconnect** closes that row’s current connections. It can’t undo actions already sent. Clients identify themselves and can reconnect. To stop everyone, turn access off.

## Turn access on and off

1. Access starts **Off**. On Linux, choose **Enable accessibility** if offered so Pi can find controls by name. On macOS, use **Allow…** to request Screen Recording and Accessibility (System & App Protection Override on macOS 27.3 or later). If macOS doesn’t prompt, use **Open Accessibility Settings…**, enable Bitter Computer and choose **Recheck**. Grant permissions to Bitter Computer, not Pi or the terminal.
2. Choose 5 or 15 minutes (default 15), 1, 4 or 16 hours, **Custom hours** or **Indefinitely**. Turn on **Desktop access**. On Linux the helper installs a launcher entry and icon so the desktop can identify it.
3. On Linux, choose what to share when prompted. On macOS, Screen Recording covers all available displays. Wait for **On**. Neither a saved OS permission nor a Pi command can create or extend a grant.

With a tray, closing the window leaves the helper running. Click the tray icon or open the app again to see the switch. Without a tray, closing the window quits.

- **Off**, expiry and **Stop Sharing** disconnect everyone. Already delivered actions can’t be undone. If the app warns that it couldn’t remove the saved grant, delete that file before reopening or unexpired access may resume.
- Detected lock and sleep disconnect clients. On Linux, display changes can also disconnect clients, and the helper tries to resume with a restore token. You may see another Linux chooser or need to click **Reconnect**. GNOME can end sharing on lock, requiring a new grant.
- **Quit** disconnects clients but keeps the grant. Reopening the app can restore it. The original deadline still applies, including time locked, asleep or away. The helper doesn’t start at login by itself.

## Updating and removing

After [updating Bitter Pi](../README.md#updating-and-removing), restart Pi (not just `/reload`) and run `/computer`. On a standalone desktop, repeat the `npx` command above. If an update is waiting, choose **Quit** in the app and run the command again. Linux keeps the original grant and deadline. A changed macOS signature invalidates the grant and can require fresh OS approvals.

To remove the helper and clear its saved grant, choose **Quit**, then run `/computer uninstall` before removing Bitter Pi. From a terminal, append `uninstall` to the same `npx` command. OS packages and permissions are separate.

## Using Computer in Pi

Computer is included in Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/computer.ts`. Browser isn’t required.

With [Code Mode](../README.md#enabling-code-mode) off, the model can call `computer` directly. In Code Mode, `await api('computer')` describes the tool. To check the connection and available operations without taking a screenshot or inspecting applications:

```js
return await tools.computer({ method: 'capabilities' });
```

`method: 'schema'` works offline. It returns the configured socket path and local paths to the [protocol reference](../src/computer/reference/protocol.md), AT-SPI definitions and macOS AX reference.

Pi connects on demand and reuses connections across turns in the same run, including queued follow-ups. Sessions, subagents and JavaScript jobs have separate connections but share your pointer and keyboard.

When a run ends or you cancel it, Computer closes its connections so the helper can release held input. This happens before manual or end-of-run compaction and doesn’t change the desktop grant. If Pi starts another run to retry or continue, it connects again on demand.

During automatic compaction between turns in the same run, Computer keeps its files and subscriptions but closes the input connection when Pi notifies it. A held key or button can be released mid-drag.

Pi runs extension callbacks in load order. The package loads Computer first. If you load extensions individually, put Computer before Agents, Jobs and Checkpoints. Otherwise, in print and JSON modes, input can stay held while Pi waits for subagents. An earlier extension can also start summarizing or cancel compaction before Computer is notified.

### Screens and input

When several screens are shared, specify a `source` from `capabilities` in the capture. To move to a point in a screenshot, pass the capture’s `view` with the input batch. Measure in **`view.pixels`**, the dimensions of the returned image, even for a resized crop. Pi or the model provider may display a smaller copy. A changed layout or sharing session can invalidate the view. See the [capture and input example](../src/computer/reference/protocol.md#input) for the coordinate mapping and platform-specific codes.

On GNOME, if **any** display is scaled, the helper refuses absolute moves because the pointer can land in the wrong place. Relative motion, keyboard input and capture remain available if granted. GNOME 48.7 with GTK 4.18.6 can miss scale changes, leaving clients connected with stale views. Capture can then fail or absolute motion can stay disabled at 100%. **Quit and reopen the helper after changing scale on GNOME.**

On Plasma 6.8.4, typing a character outside the current keyboard layout can release held keys.

`submitted` counts events handed to the OS, not application responses. The default reply timeout is 30 seconds; `timeoutMs: 0` disables Pi’s timer, not the desktop’s own limits. Pi asks the helper to cancel abandoned captures and tree reads. A native call already in progress may still finish. A timeout doesn’t mean the action stopped. An input timeout closes that input connection, so other batches on it may also fail after partial delivery. Held input is released where possible. Pi doesn’t replay events. Other requests use a separate connection and can still take effect after timing out.

### Accessibility

On Linux, [AT-SPI](../src/computer/reference/protocol.md#accessibility-on-linux) exposes application controls, actions and events. Don’t use its bounds as screen positions on Wayland. Qt applications can be missing when desktop accessibility is off. Capture and input don’t depend on this setting. Choose **Enable accessibility** in Bitter Computer, before or during sharing. This turns on the desktop-wide AT-SPI setting, not a screen reader. It stays on after sharing stops and does not itself start sharing. The window checks the result. If an app still doesn’t appear, try reopening that app.

On macOS, [AX](../src/computer/reference/ax.md) uses connection-specific element references and screen points, not image pixels. Notifications are per application or element. Neither platform guarantees that an application exposes a particular control or accepts an action.

### Results and retention

Computer writes files on the **Pi host**. `file: true` saves a capture as an image with its `view` returned separately, or saves data as JSON (JSONL for accessibility trees). Large direct JSON results also go to files. Code Mode can filter structured results before returning them to the model.

`atspi.subscribe` and `ax.subscribe` return the path to a shared live JSONL file for the run. A lost connection adds `{"method":"disconnect"}`. Reconnecting doesn’t restore subscriptions. If recording fails, the next subscription reports the gap instead of appending to an incomplete file. A later subscription starts a new file.

Computer deletes its own files when the run ends or is cancelled. **Code Mode’s `image(shot)` also saves a separate temporary image** and reports its path. Computer doesn’t delete that copy or remove images from conversation history.
