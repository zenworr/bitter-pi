# Bitter Computer for macOS

Bitter Computer lets an agent take screenshots of your Mac, use app controls, click and type. It’s a menu bar app for macOS 14 or later on Apple Silicon and Intel. You give it permissions in System Settings and choose how long to share in the app.

This page covers the Mac app. See [Computer](../../docs/computer.md) for how agents use it, and [Connecting a remote Pi session](../../docs/connect.md) if Pi runs elsewhere.

**Before you share:**

- **Turn off Desktop access before you leave your Mac unattended.** The app [can miss a screen lock](#locking-sleep-and-user-switching).
- **Any program that can reach the app’s socket can use the permissions you allow.** That includes programs on another computer if you forward the socket over SSH.
- **Screenshots and app data sent to a model may leave this Mac** and stay in chat history.

## Install

In the Pi CLI on the Mac, run `/computer`. If the Pi CLI isn’t installed there, run this in Terminal with Node.js 24 or later:

```sh
npx bitter-pi@latest computer
```

To match a pinned version or use a local build, see [Running `bitter-pi` commands](../../docs/setup.md#running-bitter-pi-commands).

The first run builds the app on your Mac, installs it in `~/Applications` and asks macOS to open it. Allow several minutes. The Pi CLI shows the elapsed time and stays usable. The build itself doesn’t download anything, but it needs Apple’s Command Line Tools. If they’re missing, run `xcode-select --install` and try again. The app is signed locally, not notarized.

**Desktop access** starts **Off**.

**To update**, [update Bitter Pi](../../docs/computer.md#updating) and run your setup command again. It replaces the app only if its source changed. If prompted, choose **Quit** in Bitter Computer and run the command once more. macOS can keep showing the old build’s permissions, so [check the current copy](../../docs/computer.md#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting) before you share again.

**To uninstall**, choose **Quit** in Bitter Computer, then run `/computer uninstall` in the Pi CLI or `npx bitter-pi@latest computer uninstall` in Terminal. This removes the app and its saved access file. Remove its entries in **System Settings → Privacy & Security** yourself. Setup only replaces or deletes a copy it installed in `~/Applications`.

<a id="testing-access-locally"></a>

## Turning access on

1. With **Desktop access** off, choose **Allow…** for **Screen Recording** (screenshots of every display), **Accessibility** (app text, controls, clicks and typing) or both. Enable **Bitter Computer** in System Settings. If macOS doesn’t ask, use **Settings…** or **Permission help**.
2. Return to Bitter Computer. It checks permissions by itself. If **Accessibility** says **Allowed** but **Mouse and keyboard** shows **Reopen**, choose **Reopen**. If that row still needs approval, use **Allow…**. If Settings and the app disagree, see [permission help](../../docs/computer.md#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting).
3. Choose a duration and turn on **Desktop access**. Stay at the Mac for the first screenshot, because macOS may [ask about its window picker](../../docs/computer.md#macos-asks-about-the-private-window-picker). Clicks and typing may not reach other apps until you answer.

**Agents can connect as soon as the switch is on and one permission is available.** A permission you add while sharing is available to them immediately. **Reopen** disconnects agents without extending the time limit, and it won’t turn sharing on if you turned it off.

An app may refuse an action, and macOS doesn’t confirm that a click or key press reached it, so agents should check the effect in the app itself. `capabilities` reports screen capture, input and [accessibility](../../src/computer/reference/ax.md) separately.

**If you’re using a packaged build**, move it to Applications and open it from Finder. Access won’t turn on if you launch the executable directly from a terminal or macOS runs it from a temporary location. If Gatekeeper blocks a build you trust, use Apple’s [per-app approval](https://support.apple.com/en-us/102445#openanyway) where available. Don’t disable Gatekeeper.

### Stop or resume sharing

- **Turn off Desktop access** to disconnect everyone and clear saved access. Sharing also ends when time runs out or Bitter Computer detects a removed permission. While sharing, it checks about once a second and before each request.
- **Quit** disconnects everyone but keeps the saved setting. Reopening the same build can restore access if time remains or you chose **Indefinitely**. The app doesn’t start at login. After a signature change, turn on access again. macOS may also ask for permissions again.
- **If the app can’t clear saved access**, delete `~/Library/Application Support/bitter-computer/grant` before you reopen it. Otherwise sharing may resume.

The [socket](../../src/computer/reference/protocol.md) is `~/Library/Caches/bitter-computer/control.sock`.

### Locking, sleep and user switching

The app tries to disconnect everyone and pause sharing when you lock the Mac, put it to sleep or switch users. Access can resume when you return, if time remains and permissions still allow it. The timer keeps running throughout.

**Don’t rely on this to protect an unattended Mac.** The app uses undocumented session state and lock notifications:

- It refuses access if `CGSessionCopyCurrentDictionary()` returns no session or `kCGSSessionOnConsoleKey` isn’t true.
- It treats a missing `CGSSessionScreenIsLocked` key or `false` as unlocked. Any other value blocks access. If both the key and lock notification are missing, the app can miss a lock.
- A lock notification pauses access until an unlock notification arrives, even across wake or a user switch. If the app misses the unlock notification, quit and reopen it after unlocking.

**What we’ve tested:** On an Intel Mac running macOS 15.8.1, locking disconnected both an idle client and one waiting for input to finish, and the app refused a new connection. After unlocking, it accepted one and answered a ping. That was an earlier build. With the current lock checks, we’ve confirmed only that they detect a lock. We haven’t verified unlocking with them, or tested sleep, wake or user switching on a live desktop.

## Build and test

From the repository root, with Xcode and Swift 5.9 or later:

```sh
make -C computer/macos check
make -C computer/macos zip
```

- `check` uses a simulated desktop and temporary sockets. It doesn’t test real permissions or input.
- `zip` tests packaging. It creates `.cache/macos/BitterComputer.zip` and a SHA-256 checksum, then extracts the ZIP and checks the signature, bundle identifier and support for both processor types. `/computer` doesn’t use this ZIP.
- `make -C computer/macos setup` builds from a read-only copy of the locally packed release. It needs Node.js 24 or later and the development dependencies (`npm ci --ignore-scripts` at the repository root). It installs, updates and removes the app in a temporary home without opening it or touching your own copy.

**Only on a disposable test account**, you can also check startup. A temporary home isolates the installation, **not** the running app or saved access.

- `make -C computer/macos smoke` opens the packaged app, checks it starts **Off** without a socket or saved access file, then quits it.
- `node test/computer/setup-macos-live.mjs --smoke` opens the updated app before uninstalling it. It checks startup with access **Off** and quits the app. It refuses to open the app if Bitter Computer is running or the account has saved access.

Changes to Bitter Computer run offline tests, installation and startup on Intel macOS 26. Daily and full manual CI runs test these steps and the universal ZIP on Intel (macOS 26) and Apple silicon (macOS 15). None of these checks turn on Desktop access or install a downloaded copy.

**One live installation:** On an Intel Mac running macOS Sequoia, the first build and install took 4 min 36 s. A separate clean build took 2 min 40 s. The first screenshot succeeded, but an [extra macOS dialog](../../docs/computer.md#macos-asks-about-the-private-window-picker) took focus until the owner chose **Allow**. This doesn’t cover the ZIP, Apple Silicon or macOS 27.

## Before distributing a ZIP

Test all of the following on both Apple Silicon and Intel:

- **Installation:** Open a downloaded copy that macOS has quarantined. Then test a changed build.
- **Permissions:** Check the first launch and that macOS lists Bitter Computer, not the program that opened it. Check the window picker dialog at the first screenshot and whether it returns later. Allow only some permissions, remove permissions and try apps that refuse control.
- **Screen and input:** Check that positions in cropped Retina screenshots match where the pointer lands. Cancel input partway through.
- **Accessibility:** Read app controls, perform actions and receive notifications.
- **Lock, sleep and user switching:** Confirm that every agent loses access, even during a request. After unlocking, waking or reopening the app, confirm that the time limit still applies and earlier input isn’t repeated.
