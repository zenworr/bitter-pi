# Bitter Computer · KDE proof

A Wayland-only GTK window controls one portal session on the existing desktop. No Pi extension, login service or permission changes at installation. This is a desktop experiment, not a release.

## Offline build and checks

From the repository root:

```sh
make -C computer/kde check
```

The output is `.cache/kde/BitterComputer.AppDir.tgz`. The checks extract the package in a fresh directory, load its entry point without launching GTK and use temporary Unix sockets. A private D-Bus daemon with no service activation stands in for both desktop and system buses. Its monitor is a synthetic 1200×900 image at 150% scale. These tests need Linux, make, tar, Python 3.13+ (timerfd and Unix server cleanup), PyGObject 3.50+ (GLib asyncio), Gio, GdkPixbuf and dbus-daemon. They do **not** exercise the desktop, GStreamer or an AppImage runtime.

On a host with Gst and GstVideo 1.0 GI bindings, `appsrc`, `videoconvert` and `appsink`, run `python3 -I computer/kde/frame_test.py`. An optional argument selects an extracted `AppRun`. This test feeds synthetic odd-width RGB rows through the capture pipeline and compares the decoded PNG after pipeline teardown. It uses no portal or PipeWire source.

For an offline x86-64 AppImage build, provide appimagetool on PATH and a matching local type-2 runtime:

```sh
make -C computer/kde appimage RUNTIME=/absolute/path/to/runtime-x86_64
```

Output: `.cache/kde/BitterComputer-x86_64.AppImage`. The image packages the application, not its platform. The desktop needs the system Python and GI libraries above, GTK 4, Gst and GstVideo 1.0 GI bindings and the `pipewiresrc`, `videoconvert` and `appsink` elements. Check those names with `gst-inspect-1.0`. It also needs Plasma Wayland, a working KDE portal backend, PipeWire, the AT-SPI bus and accessible apps, the ScreenSaver lock service and logind. Verify the runtime's mount requirements on CachyOS.

## Owner's desktop check

1. Run the AppImage at the desktop. It starts disconnected. **Any process with socket access, including forwarded clients, can see and operate the desktop while on.** Monitor selection limits pixels, not AT-SPI or the pointer. Use a harmless test window. Select a duration and turn on locally. Verify that cancelling the chooser leaves no listener. No client command enables or extends access.
2. Record Plasma, portal frontend and KDE backend versions, actual devices, stream size, persistence and chooser behavior. Confirm the Registry accepts `io.github.zenworr.BitterComputer` and KDE sees that exact ID. Check whether a host desktop entry is required. Registration failure stops activation. Never pre-authorize an empty ID. On Plasma 6.3+ only the owner can decide whether to test [remote-desktop pre-authorization](https://develop.kde.org/docs/administration/portal-permissions/) for this ID. Whether it covers the combined session is unknown.
3. With the owner's socket forward in place, use two connections. Capture a cropped, resized region on a fractionally scaled monitor, click a known target and inspect and invoke a native control in another app. Check the effect separately. Stop Sharing must disconnect both clients. Repeat with Off and expiry, including while a request is pending.
4. Check lock, sleep, unlock, wake, quit, restart and refusal of persistence. Lock and sleep disconnect everyone. This proof requires local **Resume** after suspension or restart, with the original absolute deadline and a new OS session. Time asleep counts. The deadline and optional restore token live in `$XDG_STATE_HOME/bitter-computer/grant` (normally under `~/.local/state`). Off, expiry and portal revocation clear them. A saved token never starts access.

## Socket

`$XDG_RUNTIME_DIR/bitter-computer/control.sock` is present while enabled. Use newline-delimited JSON on a persistent connection. A request has an integer `id`, `method` and optional `params` object. Replies carry the same `id` and `result` or `error.message`. Replies may arrive out of order.

| Method | Parameters and result |
| --- | --- |
| `ping` | Returns `connected`. |
| `capabilities` | Returns `source`, portal `stream` metadata, devices and whether a restore token was issued. No capture or app inspection. |
| `capture` | `source`, optional `region: [x,y,w,h]` in full frame pixels and `size: [w,h]` in output pixels. Returns base64 `png`, `pixels: [W,H]`, `source` and source-local `logical: [L,T,w,h]`. |
| `input` | One move and left click: `source`, `x`, `y`. Pixel (i,j) maps to (L+(i+0.5)w/W, T+(j+0.5)h/H). Returns submitted event count, not app confirmation. |
| `GetChildren` | Omit `ref` for the AT-SPI desktop root or pass a returned `ref`. Returns child names and [bus name, object path] references. |
| `GetActions`, `DoAction` | Supply `ref`. The first returns native action tuples; the second also takes a zero-based `index` and returns the native boolean. |

A timeout or error does not prove that input stopped or failed. Disconnect cancels outstanding work on that connection when observed; submitted events cannot be recalled. No replay. The proof assumes one unchanged monitor layout per session. It does not detect in-session scale or layout changes. It has no keyboard, drags, event subscriptions, tray integration or cross-platform API guarantee.
