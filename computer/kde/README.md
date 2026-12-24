# Bitter Computer for Linux

Bitter Computer lets agents see and control your Wayland desktop while you have access turned on. This guide covers the Linux app. See [Computer](../../docs/computer.md) to set it up and use it with Pi.

The app is tested mainly for KDE Plasma and also supports GNOME. It asks for permission through your desktop’s own sharing dialog and doesn’t need root access.

## Install and open

On the desktop you want to share, run `/computer` in Pi. Without Pi there, run this in a terminal on that desktop. It needs Node.js 24 or later and Git:

```sh
npx --allow-git=root github:zenworr/bitter-pi computer
```

Either command copies the [app files](AppDir) to `~/.local/share/bitter-computer/AppDir` and opens Bitter Computer. You don’t need to build anything.

Setup checks for missing software before it installs or updates the app, and again if the app doesn’t open. On Debian, Ubuntu, Fedora, Arch, openSUSE and systems based on them, it shows the command that installs what’s missing.

To update the app after [updating Bitter Pi](../../docs/computer.md#updating-and-removing), choose **Quit** in Bitter Computer, then run the same command again.

## Requirements

Your Linux distribution provides this software. Neither the package nor the AppImage includes it:

- A Wayland session with xdg-desktop-portal, including its host app Registry, and a backend with RemoteDesktop and ScreenCast
- `/usr/bin/python3` 3.13 or later with PyGObject 3.50 or later
- GTK 4.14 or later, GdkPixbuf, and the GStreamer and GstVideo 1.0 introspection data
- PipeWire and the GStreamer elements `pipewiresrc`, `videoconvert` and `appsink`
- The desktop’s screen-lock service and logind. You can’t turn on access if the app can’t watch for locking and sleep.
- FUSE, only to run the AppImage directly. To run it without FUSE, set `APPIMAGE_EXTRACT_AND_RUN=1`.

## Access and privacy

**While access is on, any program that can reach the app’s socket can see and control your desktop, within what you share.** The socket is a local file that programs connect through. If you forward it over SSH, programs on the other computer can use it too. Data sent to a model may leave this computer and stay in chat history.

- **Turning on access.** In Bitter Computer, choose a duration and turn on **Desktop access**. KDE or GNOME may then open its own system dialog and ask what to share. Programs can connect once you share a screen, the pointer or the keyboard.
- **What the system dialog limits.** Choosing one screen there limits which screens agents can capture. If you also allow input, agents can still type or click in apps on other screens. Accessibility can still let agents read and operate apps, even if you don’t allow input.
- **Changing what you share.** Turn **Desktop access** off, then on again. This disconnects every agent and requests a new sharing session from KDE or GNOME. Quitting and reopening the app isn’t enough, because your desktop may restore the earlier choice without asking.
- **Connected agents.** While access is on, Bitter Computer lists each agent and its current action. Hover over a name to see its session, run and action counts. Names aren’t verified. Older versions appear as **Unknown client**. The app keeps no history of this list.
- **Disconnect**, next to an agent’s name, closes that agent’s current connections. The agent can reconnect. To stop every agent, turn off **Desktop access**.
- **Turning off access.** Access ends when you turn off **Desktop access**, the time runs out, you stop sharing from KDE or GNOME, or you decline the system dialog. Every agent is disconnected. The app releases held keys and buttons where possible. It can’t undo actions already sent.
- **If the app can’t remove the saved access setting**, Bitter Computer shows a warning with a file path. Delete that file before you reopen the app. Otherwise, access may turn on again.
- **Accessibility.** Turning on accessibility can let agents read text and use controls in more apps, including KDE and other Qt apps. If Bitter Computer shows **Enable accessibility**, choose it to turn on accessibility for the whole desktop. You can do this before sharing. It doesn’t start a screen reader or turn on **Desktop access**. It stays on after sharing stops.

No command sent through the socket can turn on access or extend it. An agent that can already click on your desktop can still click in Bitter Computer.

## Closing, locking and sleep

- **Closing the window** leaves access on if your desktop has a tray. Click the tray icon or open the app again to show the window. Without a tray, closing the window quits the app.
- **Quit** in Bitter Computer disconnects every agent but keeps the saved access setting. If time remains when you reopen the app, access can turn on again by itself, or the window shows **Reconnect**. The app doesn’t start when you log in.
- **Locking, sleep and detected display changes** disconnect every agent. Afterward, the app reconnects if your desktop allows it, although the desktop may ask for permission again. Otherwise, choose **Reconnect** in Bitter Computer. Time spent locked or asleep counts toward the time limit.
- **Locking on GNOME** may end access completely. If it does, unlock the screen and turn on **Desktop access** again.

## Scaled displays on GNOME

If any display is scaled, agents can’t move the pointer to a position in a screenshot because GNOME can put it in the wrong place. If you share the pointer, agents can still move it relative to its current position. Scaling doesn’t affect keyboard access. `capabilities` reports the reason.

**Quit and reopen Bitter Computer after changing the scale in GNOME’s settings.** GNOME 48.7 with GTK 4.18.6 can miss the change. Agents may then stay connected with outdated screen positions, screenshots can fail, and moving to a screenshot position can stay blocked even at 100%.

## Files and connections

| Path | Contents |
| --- | --- |
| `$XDG_STATE_HOME/bitter-computer/grant`, normally under `~/.local/state` | The saved access setting |
| `$XDG_RUNTIME_DIR/bitter-computer/control.sock` | The socket. It exists only while access is on, and only your user account can open it. |
| `~/.local/share/applications/io.github.zenworr.BitterComputer.desktop` | The app launcher entry, with an icon under `~/.local/share/icons` |

The desktop needs the launcher entry to identify the app and show its taskbar icon. Opening the app creates it, or updates it if the app has moved.

The [protocol reference](../../src/computer/reference/protocol.md) describes the messages sent through the socket. The app disconnects a client that sends a malformed request or leaves more than 64 MiB of replies unread.

Each screenshot opens a new PipeWire stream. Up to two capture processes stay ready between screenshots, without an open stream. They exit after 30 seconds without use or when sharing stops.

## Remove the app

Choose **Quit** in Bitter Computer. Then run `/computer uninstall` in Pi on that desktop, or add `uninstall` to the `npx` command above. This removes the installed app and its saved access setting. It also removes the launcher entry and icon, unless another copy such as an AppImage has replaced them. Software from your distribution stays installed.

If you used the AppImage, quit it and delete it yourself. Also delete the launcher entry, its icon and the `bitter-computer` folder that contains `grant`.

## Build the AppImage

The AppImage is a single-file alternative to the installed copy. It has the same requirements.

On x86-64 Linux, from the repository root:

```sh
make -C computer/kde check      # tests and .cache/kde/BitterComputer.AppDir.tgz
make -C computer/kde appimage   # also .cache/kde/BitterComputer-x86_64.AppImage and its .sha256
```

`appimage` downloads appimagetool and the AppImage runtime at the versions and SHA-256 checksums in the [Makefile](Makefile). It then checks that the finished image contains the tested files. The build doesn’t need FUSE. Builds from the same commit produced identical files on the same machine.

On Debian 13, the build and tests need:

```sh
apt-get install --no-install-recommends make git ca-certificates curl python3-gi gir1.2-gtk-4.0 \
  gir1.2-gst-plugins-base-1.0 gstreamer1.0-plugins-base gstreamer1.0-pipewire dbus-daemon xvfb
```

The window test needs Xvfb and dbus-daemon. Without the GStreamer bindings, the frame tests are skipped. Without `pipewiresrc`, the stalled capture test is skipped. The test output reports skipped tests.

## What the tests cover

The tests use temporary sockets, private buses with a scripted portal, synthetic frames and a private X display. They never touch your desktop. They don’t show that a real desktop grants permission, delivers input or restores access.
