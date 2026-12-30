# Bitter Computer for Linux

Share a screen, let an agent type or click, or let it use controls in your open apps. Bitter Computer runs as your user on KDE Plasma or GNOME under Wayland. You choose when to share in the app and what to share in your desktop’s own dialog. Most testing has been on Plasma.

See [Computer](../../docs/computer.md) for Pi examples and [Connect](../../docs/connect.md) if Pi runs elsewhere.

## Install and open

Run **`/computer`** in interactive Pi on the desktop you want to share. Without Pi there, use Node.js 24 or later in the [matching package directory](../../docs/setup.md#without-pi-on-the-desktop):

```sh
node bin/bitter-pi.mjs computer
```

Or, with Git and Node.js 24 or later, run the current GitHub version directly:

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
```

Setup copies the [app files](AppDir) to `~/.local/share/bitter-computer/AppDir` by default, then opens Bitter Computer. You don’t need root, a build or an AppImage. A new installation starts with **Desktop access** off.

If software is missing, check the terminal or Pi for the setup message. Setup checks before installing or updating and again if the app fails to open. On Debian, Ubuntu, Fedora, Arch, openSUSE and related distributions, it suggests an install command.

To update after [updating Bitter Pi](../../docs/computer.md#updating-and-removing), choose **Quit** in Bitter Computer, then repeat your setup command. Turn access off first if you don’t want sharing to resume.

## Access and privacy

**Any program that can reach Bitter Computer’s socket can use what you share.** This includes programs on another computer if you forward the socket over SSH. Screenshots and app data sent to a model may leave this computer and stay in chat history.

Choose a duration and turn on **Desktop access**. If KDE or GNOME asks what to share, choose there. Programs can connect once you share a screen, the pointer or the keyboard.

| What you allow | What an agent can do |
| --- | --- |
| Screens | Capture only the screens you select. |
| Pointer or keyboard | Click or type in windows on **any screen**, even one you didn’t share. |
| Accessibility | Read text and use controls in apps, including background apps. This can work even if you refuse pointer and keyboard access. |

**Missing controls in KDE or other Qt apps?** Choose **Enable accessibility** if offered. It turns on accessibility for the whole desktop, even after sharing stops. You can do this before sharing. It doesn’t start a screen reader or turn on **Desktop access**.

**See who’s connected.** The app lists each agent’s latest activity. Hover over a name for session and run labels and request counts. Names aren’t verified. Older clients may appear as **Unknown client**. The app keeps no history of this list.

**Stop one agent or everyone.** Choose **Disconnect** to close an agent’s current connections. It can reconnect. Turn off **Desktop access** to disconnect everyone. Access also ends when time runs out, you stop sharing in KDE or GNOME, or you decline the sharing dialog. The app releases held keys and buttons where possible. It can’t undo actions already sent.

If the app warns that it couldn’t remove the saved access setting, quit and delete the file it names before reopening it. Otherwise access may turn on again.

**Change screens or input permissions.** Turn **Desktop access** off and on to request a new sharing session. Quitting and reopening alone can restore the previous choice without asking. No socket command grants or extends access, but an agent that can already click on your desktop can click in Bitter Computer too.

## Closing, locking and sleep

| What happened | What to expect |
| --- | --- |
| You closed the window | With a system tray, sharing continues. Click the tray icon or open the app again. Without a tray, closing the window quits the app. |
| You chose **Quit** | Everyone disconnects, but the app saves your access setting. Reopening while time remains can restore sharing or show **Reconnect**. The app doesn’t start at login. |
| The app detected a lock, sleep or display change | Everyone disconnects. The app tries to resume when the desktop allows it. You may see the sharing dialog again or need to choose **Reconnect**. The timer keeps running. |
| GNOME ended sharing on lock | After unlocking, turn on **Desktop access** again. |

## Scaled displays on GNOME

If any display is scaled, agents can’t move the pointer to a position in a screenshot because GNOME can put it in the wrong place. If you share the pointer, agents can still move it relative to its current position. Scaling doesn’t affect keyboard access. Check `input.absoluteMotion` in the `capabilities` reply for the reason.

**Quit and reopen Bitter Computer after changing the scale in GNOME’s settings.** GNOME 48.7 with GTK 4.18.6 can miss the change. Agents may then stay connected with outdated screen positions, screenshots can fail, and moving to a screenshot position can stay blocked even at 100%.

## Requirements

Use your distribution’s packages for these components. Neither Bitter Pi nor the AppImage bundles them:

- A Wayland session with xdg-desktop-portal, including its host app Registry, and a backend with RemoteDesktop and ScreenCast
- `/usr/bin/python3` 3.13 or later with PyGObject 3.50 or later
- GTK 4.14 or later, GdkPixbuf, and the GStreamer and GstVideo 1.0 introspection data
- PipeWire and the GStreamer elements `pipewiresrc`, `videoconvert` and `appsink`
- The desktop’s screen-lock service and logind. The app won’t start sharing if it can’t watch for locking and sleep.

Only the [AppImage](#build-the-appimage) needs FUSE to run directly. Without FUSE, set `APPIMAGE_EXTRACT_AND_RUN=1`.

## Files and connections

| Path | Contents |
| --- | --- |
| `$XDG_STATE_HOME/bitter-computer/grant`, normally under `~/.local/state` | The saved access setting |
| `$XDG_RUNTIME_DIR/bitter-computer/control.sock` | The socket. It exists only while access is on, and only your user account can open it. |
| `~/.local/share/applications/io.github.zenworr.BitterComputer.desktop` | The app launcher entry, with an icon under `~/.local/share/icons` |

If set, `XDG_DATA_HOME` replaces `~/.local/share` for the installed app, launcher and icon. An empty or unset `XDG_RUNTIME_DIR` means `/run/user/<uid>`.

The desktop needs the launcher entry to identify the app and show its taskbar icon. Opening the app creates it, or updates it if the app has moved.

The [protocol reference](../../src/computer/reference/protocol.md) describes the messages sent through the socket. The app disconnects a client that sends a malformed request or leaves more than 64 MiB of replies unread.

Each screenshot opens a new PipeWire stream. Up to two capture processes stay ready between screenshots, without an open stream. They exit after 30 seconds without use or when sharing stops.

## Remove the app

Choose **Quit** in Bitter Computer. Then run `/computer uninstall` in Pi on that desktop, or append `uninstall` to the `node` or `npx` command above. This removes the installed app and its saved access setting. It also removes the launcher entry and icon, unless another copy such as an AppImage has replaced them. Software from your distribution stays installed.

If you used the AppImage, quit it and delete it yourself. Also delete the launcher entry, its icon and the `bitter-computer` folder that contains `grant`.

## Build the AppImage

To package the app as a single file, build the AppImage. It still needs the [system packages](#requirements).

On x86-64 Linux, from the repository root:

```sh
make -C computer/kde check      # tests and .cache/kde/BitterComputer.AppDir.tgz
make -C computer/kde appimage   # also .cache/kde/BitterComputer-x86_64.AppImage and its .sha256
```

The `appimage` target runs `check`, downloads appimagetool and the AppImage runtime, and checks both downloads against the SHA-256 checksums in the [Makefile](Makefile). It then compares the finished image with the tested files. Building doesn’t require FUSE. Repeated builds of the same commit produced identical files on one machine.

On Debian 13, the build and tests need:

```sh
apt-get install --no-install-recommends make git ca-certificates curl python3-gi gir1.2-gtk-4.0 \
  gir1.2-gst-plugins-base-1.0 gstreamer1.0-plugins-base gstreamer1.0-pipewire dbus-daemon xvfb
```

The window test needs Xvfb and dbus-daemon. Without the GStreamer bindings, the frame tests are skipped. Without `pipewiresrc`, the stalled capture test is skipped. The test output reports skipped tests.

## What the tests cover

The tests use temporary sockets, private buses with a scripted portal, synthetic frames and a private X display. They never touch your desktop. They don’t show that a real desktop grants permission, delivers input or restores access.
