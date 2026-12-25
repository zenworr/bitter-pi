# Bitter Computer for macOS

Bitter Computer is a menu bar app for macOS 14 or later on Apple Silicon and Intel. It lets Pi see and control your Mac. Run `/computer` in Pi to build and install it locally. There’s no ZIP to download.

**While access is on, any program that can connect to Bitter Computer, even over SSH, can use the permissions you give the app.** These can include screenshots of every display, mouse and keyboard control, and reading text or using controls in other apps. Screenshots and app data sent to a model may leave this Mac and stay in chat history. See [Computer](../../docs/computer.md) for Pi setup and how long files are kept.

## Install

Run `/computer` in Pi on the Mac. The first run builds the app on your Mac, installs it in `~/Applications` and asks macOS to open it. Allow several minutes. You can keep using Pi while the build timer runs. The build needs Apple’s Command Line Tools. If they’re missing, run `xcode-select --install`. Bitter Pi doesn’t download anything for this build. Access stays **Off** until you turn it on in the app.

After a package update, the next `/computer` replaces the app only if its source code changed. If the app is running, choose **Quit** in the Bitter Computer window, then run `/computer` again to update it. macOS permissions apply to one exact build. After an update, remove the old Bitter Computer entries in **System Settings → Privacy & Security** and allow the permissions again.

To uninstall, choose **Quit** in the Bitter Computer window, then run `/computer uninstall` in Pi on the Mac. This removes the app and its saved access file. Remove its entries under **System Settings → Privacy & Security** yourself. `/computer` only replaces or deletes a copy that it installed in `~/Applications`.

## Build and test

With Xcode and Swift 5.9 or later, from the repository root:

```sh
make -C computer/macos check
make -C computer/macos zip
```

`check` uses a fake desktop and temporary sockets. `zip` is for testing packaging, not for installing with `/computer`. It creates `.cache/macos/BitterComputer.zip` and a SHA-256 checksum, then extracts the ZIP and checks the app’s signature, bundle identifier and support for both processor types. The app is signed locally. Apple hasn’t notarized it.

`make -C computer/macos smoke` opens the packaged app, checks that it starts **Off** without a socket or saved access file, then quits it. Run this only on a separate test account.

`make -C computer/macos setup` builds from a read-only copy of the npm package, then installs, updates and removes the app in a temporary home. It doesn’t open the app or touch your own copy.

Hosted macOS 26 checks on Apple Silicon and Intel cover offline tests, packaging and startup. They don’t turn on Desktop access or install a downloaded copy.

On one Intel Mac running macOS Sequoia, the installer took 4 min 36 s on the first run and 2 min 40 s in a separate clean build. The first screenshot succeeded, but an [extra macOS dialog](../../docs/computer.md#macos-asks-about-the-private-window-picker) took focus until the owner chose **Allow**. This doesn’t cover the ZIP, Apple Silicon or macOS 27.

## Testing access locally

Use a test account with the desktop owner’s consent. [Install the app](#install), or move a packaged build to Applications and open it from Finder. Access won’t turn on if you start the app directly from a terminal or if macOS runs it from a temporary location. If Gatekeeper blocks a trusted build, use Apple’s [per-app approval](https://support.apple.com/en-us/102445#openanyway) where available. Don’t disable Gatekeeper.

1. Leave **Desktop access** off during setup. In Bitter Computer, choose **Allow…** next to **Accessibility** to request permission to use app controls, the mouse and the keyboard. **Screen Recording** has its own **Allow…** button and covers every display. Bitter Computer doesn’t offer a choice of screens on macOS.
2. If macOS doesn’t ask again for **Screen Recording**, choose **Allow…** next to it to open the corresponding pane in System Settings. For mouse, keyboard or app control, choose **Open Accessibility Settings…**. This link stays visible until the app detects both the accessibility and input permissions. You can also go to **System Settings → Privacy & Security → Accessibility** (the app calls it **System & App Protection Override** on macOS 27.3 and later, but we haven’t verified the names or choices in macOS 27).
3. Turn on **Bitter Computer**, not Pi or the terminal. If it’s missing, expand **Bitter Computer isn’t listed?** in the app. In System Settings, click **+**, press **⌘⇧G** and paste the app path (normally `~/Applications/Bitter Computer.app`). Approve the change yourself in macOS.
4. Return to the app. The window checks automatically while visible. If **Recheck** is still visible, you can also choose it to check right away. If macOS requires it, quit and reopen the same app. In the Bitter Computer window, choose a duration and turn on **Desktop access** when ready.
5. If you allowed Screen Recording, stay at the Mac for the first screenshot. macOS may [ask about bypassing its window picker](../../docs/computer.md#macos-asks-about-the-private-window-picker), and typing and clicking may not reach other apps until you answer.

Requesting permissions, opening Settings and rechecking don’t turn on Desktop access or extend its time limit. **If Desktop access is already on, agents can use new permissions immediately.** If it’s waiting for its first permission, allowing one starts access. To prevent this, turn off Desktop access before allowing more permissions.

Desktop access and macOS permissions are separate. Agents can connect only while Desktop access is on and at least one permission is allowed. `capabilities` reports screen capture, input and [accessibility](../../src/computer/reference/ax.md) separately. An available capability may still not work in every app. macOS doesn’t confirm that an app received a click or key press.

- Access ends and all agents disconnect when you turn it off, time runs out or the app detects that a permission was removed. While access is on, the app checks permissions about once a second and before each request. If the app can’t delete the saved access file, delete it yourself before reopening the app, or access may turn back on.
- Locking the Mac, putting it to sleep or switching users is intended to disconnect agents and pause access. When you return, access can resume if time remains and the permissions are still allowed. Time spent locked or asleep counts toward the limit.
- **Quit** disconnects agents but keeps the saved access file. Reopening the same build can resume access if time remains or you chose **Indefinitely**. To prevent this, turn off Desktop access before quitting. The app doesn’t start at login. After the app changes, turn on Desktop access again. macOS may also ask for its permissions again.

**Lock detection has limits.** On an Intel Mac running macOS 15.8.1, locking the screen disconnected an idle client and one waiting for input to finish. A new connection was refused. After the owner unlocked the Mac, the same app accepted a new connection and answered a ping. That test used the previously approved build. A separate observer running the updated lock checks detected the same lock, but didn’t control the desktop. We haven’t verified unlock with the new notification handling, or tested sleep, wake or user switching on a live desktop.

The app relies on undocumented session state and lock notifications. It refuses access if `CGSessionCopyCurrentDictionary()` returns no session or `kCGSSessionOnConsoleKey` isn’t true. It treats a missing `CGSSessionScreenIsLocked` key or a value of `false` as unlocked. Any other value blocks access. A lock notification also pauses access until an unlock notification arrives, even across wake or a user switch. If the unlock notification is missed, quit and reopen the app after unlocking. If both the lock notification and the key are missing, the app can miss a lock. Turn off Desktop access before leaving the Mac unattended.

The saved access file is `~/Library/Application Support/bitter-computer/grant`. The [socket](../../src/computer/reference/protocol.md) is `~/Library/Caches/bitter-computer/control.sock`.

## Before distributing a ZIP

Test all of the following on both Apple Silicon and Intel:

- **Installation:** Open a downloaded copy that macOS has quarantined. Then test a changed build.
- **Permissions:** Check the first launch and that macOS lists Bitter Computer, not the program that opened it. Check the window picker dialog at the first screenshot and whether it returns later. Allow only some permissions, remove permissions and try apps that refuse control.
- **Screen and input:** Check that positions in cropped Retina screenshots match where the pointer lands. Cancel input partway through.
- **Accessibility:** Read app controls, perform actions and receive notifications.
- **Lock, sleep and user switching:** Confirm that every agent loses access, even during a request. After unlocking, waking or reopening the app, confirm that the time limit still applies and earlier input isn’t repeated.
