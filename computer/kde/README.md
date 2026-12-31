# Bitter Computer for Linux

Bitter Computer lets an agent see your screen, use the pointer and keyboard, and operate the controls in your open apps. It runs as your user on KDE Plasma or GNOME under Wayland. You turn access on in the app, and choose what to share in your desktop’s own dialog. Most testing has been on Plasma.

This page covers the Linux app. See [Computer](../../docs/computer.md) for how agents use it, and [Connecting a remote Pi session](../../docs/connect.md) if Pi runs elsewhere.

## Install and open

In the Pi CLI on the desktop you want to share, run `/computer`. If the Pi CLI isn’t installed there, run this in a terminal with Node.js 24 or later:

```sh
npx bitter-pi@latest computer
```

To match a pinned version or use a local build, see [Running `bitter-pi` commands](../../docs/setup.md#running-bitter-pi-commands). With Git installed, you can also run the current GitHub version:

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
```

Setup copies the [app files](AppDir) to `~/.local/share/bitter-computer/AppDir` by default and opens Bitter Computer. You don’t need root, a build or an AppImage. A new installation starts with **Desktop access** off.

If software is missing, setup says so in the terminal or in Pi. On Debian, Ubuntu, Fedora, Arch, openSUSE and related distributions, it also suggests an install command. The full list is under [Requirements](#requirements).

**To update**, [update Bitter Pi](../../docs/computer.md#updating), choose **Quit** in Bitter Computer and run your setup command again. If you don’t want sharing to resume, turn access off first.

## Access and privacy

**Any program that can reach Bitter Computer’s socket can use what you share.** That includes programs on another computer if you forward the socket over SSH. Screenshots and app data sent to a model may leave this computer and stay in chat history.

To start sharing, choose a duration and turn on **Desktop access**. If KDE or GNOME asks what to share, choose there. Programs can connect once you share a screen, the pointer or the keyboard.

| What you allow | What an agent can do |
| --- | --- |
| Screens | Capture only the screens you select. |
| Pointer or keyboard | Click or type in windows on **any screen**, even one you didn’t share. |
| Accessibility | Read text and use controls in apps, including background apps. This can work even if you refuse pointer and keyboard access. |

**If controls are missing in KDE or other Qt apps**, choose **Enable accessibility** if it’s offered. This turns on accessibility for the whole desktop, even after sharing stops. It doesn’t start a screen reader or turn on **Desktop access**, so you can do it before you share.

**To change screens or input permissions**, turn **Desktop access** off and on again. Quitting and reopening isn’t enough, because the desktop can restore your previous choice without asking.

**To stop sharing**, turn off **Desktop access**. This disconnects everyone. Sharing also ends when time runs out, when you stop it in KDE or GNOME, or if you decline the sharing dialog. The app releases held keys and buttons where possible, but it can’t undo actions already sent.

**To see who’s connected**, look at the list in the app. It shows each agent’s latest activity. Hover over a name for session and run labels and request counts. Names aren’t verified, older clients may appear as **Unknown client**, and the app keeps no history. **Disconnect** closes one agent’s current connections, but it can reconnect.

No socket command grants or extends access. But an agent that can already click on your desktop can click in Bitter Computer too.

If the app warns that it couldn’t remove the saved access setting, quit and delete the file it names before you reopen it. Otherwise access may turn on again.

## Closing, locking and sleep

| What happened | What to expect |
| --- | --- |
| You closed the window | With a system tray, sharing continues. Click the tray icon or open the app again. Without a tray, closing the window quits the app. |
| You chose **Quit** | Everyone disconnects, but the app saves your access setting. Reopening while time remains can restore sharing or show **Reconnect**. The app doesn’t start at login. |
| The app detected a lock, sleep or display change | Everyone disconnects. The app tries to resume when the desktop allows it. You may see the sharing dialog again or need to choose **Reconnect**. The timer keeps running. |
| GNOME ended sharing on lock | After unlocking, turn on **Desktop access** again. |

## Scaled displays on GNOME

If any display is scaled, agents can’t move the pointer to a position in a screenshot, because GNOME can put it in the wrong place. They can still move it relative to where it is, if you share the pointer, and scaling doesn’t affect the keyboard. `input.absoluteMotion` in the `capabilities` reply gives the reason.

**Quit and reopen Bitter Computer after changing the scale in GNOME’s settings.** GNOME 48.7 with GTK 4.18.6 can miss the change. Agents may then stay connected with outdated screen positions, screenshots can fail, and moving to a screenshot position can stay blocked even at 100%.

## Requirements

Install these from your distribution’s packages. Neither Bitter Pi nor the AppImage includes them:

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

Choose **Quit** in Bitter Computer. Then run `/computer uninstall` in the Pi CLI on that desktop, or add `uninstall` to the `npx` command you used to install it.

This removes the app and its saved access setting. It also removes the launcher entry and icon, unless another copy such as an AppImage has replaced them. Software from your distribution stays installed.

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
