# Bitter Computer for Linux

A Wayland desktop helper for [Computer](../../docs/computer.md). It shows the access switch and, while access is on, serves screen capture, input and accessibility on a Unix socket. The [protocol reference](../../src/computer/reference/protocol.md) describes the socket. KDE Plasma is the main target. It uses the desktop's own portal for permission and needs no root access.

`/computer` in Pi, or `bitter-pi computer` in a terminal, copies [AppDir](AppDir) from the package to `~/.local/share/bitter-computer/AppDir` and opens it. It needs no build. Before installing or updating, or if opening fails, it checks for missing packages and, if needed, shows the install command for Debian, Ubuntu, Fedora, Arch, openSUSE and systems based on them. If the helper changes, setup replaces the copy the next time you open it after quitting.

## Build the AppImage

The AppImage is a standalone alternative with the same requirements.

On x86-64 Linux, from the repository root:

```sh
make -C computer/kde check      # tests and .cache/kde/BitterComputer.AppDir.tgz
make -C computer/kde appimage   # also .cache/kde/BitterComputer-x86_64.AppImage and its .sha256
```

`appimage` downloads appimagetool and the AppImage runtime at the versions and SHA-256 checksums in the [Makefile](Makefile). It compares the finished image with the tested files. The build doesn't need FUSE. Builds from the same commit produced identical files on the same machine.

On Debian 13, the build and tests need:

```sh
apt-get install --no-install-recommends make git ca-certificates curl python3-gi gir1.2-gtk-4.0 \
  gir1.2-gst-plugins-base-1.0 gstreamer1.0-plugins-base gstreamer1.0-pipewire dbus-daemon xvfb
```

Missing GStreamer bindings skip the frame tests. Without `pipewiresrc`, the stalled capture test is skipped. The window test needs Xvfb and dbus-daemon. The test output reports skips.

## Requirements

The package and AppImage contain only the application. The desktop provides the rest:

- A Wayland session with xdg-desktop-portal, including its host app Registry, and a backend with RemoteDesktop and ScreenCast
- `/usr/bin/python3` 3.13 or later with PyGObject 3.50 or later
- GTK 4.14 or later, GdkPixbuf, and the GStreamer and GstVideo 1.0 introspection data
- PipeWire and the GStreamer elements `pipewiresrc`, `videoconvert` and `appsink`
- The desktop's screen-lock service and logind. Access can't be turned on if the helper can't watch for locking and sleep.
- FUSE to run the AppImage directly, or start it with `APPIMAGE_EXTRACT_AND_RUN=1`

## Behavior

**Any program that can reach the socket can see and operate the desktop while access is on.** Sharing one screen limits pixels, not input or accessibility.

- **Turning on.** Choose a duration and use the switch. The desktop then asks what to share. The socket appears only after it grants something. No socket command can turn on or extend access.
- **Connected agents.** Hover over a name for session and run labels and action counts. Clients identify themselves. Older connections appear separately as **Unknown client**. The list keeps no history.
- **Disconnect** closes only that agent’s current connections. It can reconnect. Use the access switch to stop sharing with everyone.
- **Capture.** Each screenshot opens a fresh PipeWire stream. Up to two isolated workers stay ready between requests, without an open stream. They exit after 30 seconds idle or when sharing stops.
- **Launcher entry.** Portals identify an app by its installed desktop entry. Turning access on therefore writes `io.github.zenworr.BitterComputer.desktop` under `~/.local/share/applications` and an icon under `~/.local/share/icons`. They are updated if the helper moves.
- **Closing the window** leaves access on if the desktop has a tray. The tray icon, or opening the application again, brings the window back. Without a tray, closing the window quits.
- **Off, expiry, Stop Sharing or declining permission** ends access and disconnects every client. If the helper warns that it couldn’t remove the saved grant, delete the grant file before reopening. Held keys and buttons are released where possible. Actions already delivered can't be undone.
- **Locking, sleep and detected display changes** disconnect every client. The helper tries to resume if the desktop issued a restore token, although the desktop may ask again. Otherwise the window offers **Reconnect**. The deadline doesn't move, and time locked or asleep counts.
- **Locking on GNOME** may turn access off instead. GNOME can end the sharing session as it locks, which looks the same as Stop Sharing. Turn access on again after unlocking.
- **Quitting** disconnects every client. Reopening can restore an unexpired grant. Without a restore token, choose **Reconnect**. It never starts at login by itself.
- **Accessibility.** KDE and other Qt apps can be missing until accessibility is enabled for the desktop. Choose **Enable accessibility** in the window to turn on AT-SPI for the whole desktop. This works even before sharing starts. It doesn’t start a screen reader or grant desktop access. The setting stays on after sharing stops.
- **Scaled displays on GNOME.** Clicking a position from a capture is refused, because GNOME puts the pointer elsewhere. `capabilities` gives the reason. Relative motion and keys still work. GNOME 48.7 with GTK 4.18.6 can miss scale changes. Clients may stay connected with stale views, capture can fail, and absolute motion can stay disabled at 100%. Quit and reopen the helper after changing scale.

The grant is one file, `$XDG_STATE_HOME/bitter-computer/grant`, normally under `~/.local/state`. The socket is `$XDG_RUNTIME_DIR/bitter-computer/control.sock`, readable only by its owner. It is there only while access is on. Clients are disconnected if they send a malformed request or leave more than 64 MiB unread.

To remove the helper and clear its saved grant, quit and run `/computer uninstall`. If you used the AppImage, delete it, the launcher entry, the icon and the state directory yourself.

## What the tests cover

The checks use temporary sockets, private buses with a scripted portal, synthetic frames and a private X display. They never touch your desktop. They don't show that a real compositor grants permission, delivers input or restores a session.
