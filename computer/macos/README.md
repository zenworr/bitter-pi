# Bitter Computer for macOS

Let Pi take screenshots, use app controls or send clicks and keystrokes on your Mac. You choose the permissions in System Settings and the sharing time in Bitter Computer, a menu bar app for macOS 14 or later on Apple Silicon and Intel.

**Turn off Desktop access before leaving your Mac unattended.** The app [can miss a screen lock](#locking-sleep-and-user-switching). While sharing, any program that can reach the app’s socket can use the permissions you allow, including programs on another computer if you [forward it over SSH](../../docs/connect.md). Screenshots and app data sent to a model may leave this Mac and stay in chat history. See [Computer](../../docs/computer.md) for Pi setup and file retention.

## Install

Run **`/computer`** in interactive Pi on the Mac. Without Pi there, run this in the [matching package directory](../../docs/setup.md#without-pi-on-the-desktop) with Node.js 24 or later:

```sh
node bin/bitter-pi.mjs computer
```

The first run builds the app locally, installs it in `~/Applications` and asks macOS to open it. Allow several minutes. Pi shows elapsed time and stays usable. If Apple’s Command Line Tools are missing, run `xcode-select --install` in Terminal and try again. Bitter Pi doesn’t download anything for the build. There’s no ZIP to install. The app is signed locally, not notarized.

**Desktop access** starts **Off**. [Choose permissions and a duration](#testing-access-locally) in the app when you’re ready to share.

**Update:** After updating Bitter Pi, repeat your setup command. It replaces the app only if its source changed. If prompted, choose **Quit** in Bitter Computer and run the command again. macOS can keep showing the old build’s permissions. [Check the current copy](../../docs/computer.md#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting) before sharing again.

**Uninstall:** Choose **Quit** in Bitter Computer. Run `/computer uninstall` in Pi on the Mac or append `uninstall` to the `node` command above. This removes the app and its saved access file. Remove its entries in **System Settings → Privacy & Security** yourself. Setup only replaces or deletes a copy it installed in `~/Applications`.

## Testing access locally

Use a test account with the desktop owner’s consent. [Install the app](#install), or move a packaged build to Applications and open it from Finder. Access won’t turn on if you launch the executable directly from a terminal or macOS runs it from a temporary location. If Gatekeeper blocks a trusted build, use Apple’s [per-app approval](https://support.apple.com/en-us/102445#openanyway) where available. Don’t disable Gatekeeper.

1. Leave **Desktop access** off. Choose **Allow…** for **Screen Recording** (screenshots of every display) or **Accessibility** (app text, controls, clicks and typing). Enable **Bitter Computer** in System Settings. If macOS doesn’t prompt, use **Settings…** or **Permission help**.
2. Return to Bitter Computer. It checks permissions automatically. If **Accessibility** says **Allowed** but **Mouse and keyboard** shows **Reopen**, choose **Reopen**. If that row still needs approval, use **Allow…**. See [permission help](../../docs/computer.md#macos-says-a-permission-is-on-but-bitter-computer-is-still-waiting) if Settings and the app disagree.
3. Choose a duration and turn on **Desktop access**. Stay at the Mac for the first screenshot. macOS may [ask about its window picker](../../docs/computer.md#macos-asks-about-the-private-window-picker). Clicks and typing may not reach other apps until you answer.

**Agents can connect as soon as the switch is on and one permission is available.** Any permission you add while sharing becomes available immediately. **Reopen** disconnects agents without extending the time limit. It won’t turn sharing on if you turned it off.

`capabilities` reports screen capture, input and [accessibility](../../src/computer/reference/ax.md) separately. Check the effect in the app you’re testing. An app may refuse an action, and macOS doesn’t confirm that a click or key press reached it.

### Stop or resume sharing

- **Turn off Desktop access** to disconnect everyone and clear saved access. Sharing also ends when time runs out or Bitter Computer detects a removed permission. While sharing, it checks about once a second and before each request.
- **Quit** disconnects everyone but keeps the saved setting. Reopening the same build can restore access if time remains or you chose **Indefinitely**. The app doesn’t start at login. After a signature change, turn on access again. macOS may also ask for permissions again.
- **If the app can’t clear saved access**, delete `~/Library/Application Support/bitter-computer/grant` before reopening it. Otherwise sharing may resume. The [socket](../../src/computer/reference/protocol.md) is `~/Library/Caches/bitter-computer/control.sock`.

### Locking, sleep and user switching

The app tries to disconnect everyone and pause sharing when you lock the Mac, put it to sleep or switch users. Access can resume when you return if time remains and permissions still allow it. The timer keeps running throughout.

**What we observed:** On an Intel Mac running macOS 15.8.1, locking disconnected both an idle client and one waiting for input to finish. The app refused a new connection. After unlock it accepted a new connection and answered a ping.

**What we haven’t verified:** That test used the previously approved build. A separate observer using the updated lock checks detected the same lock but didn’t control the desktop. We haven’t verified unlock with the new notification handling, or tested sleep, wake or user switching on a live desktop.

The app relies on undocumented session state and lock notifications:

- It refuses access if `CGSessionCopyCurrentDictionary()` returns no session or `kCGSSessionOnConsoleKey` isn’t true.
- It treats a missing `CGSSessionScreenIsLocked` key or `false` as unlocked. Any other value blocks access. If both the key and lock notification are missing, the app can miss a lock.
- A lock notification pauses access until an unlock notification arrives, even across wake or a user switch. If the app misses the unlock notification, quit and reopen it after unlocking.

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

Hosted macOS 26 checks run the offline tests and installation and startup check on Intel for pull requests and on Intel and Apple Silicon for main. The full manual CI run also tests ZIP packaging and startup on both. None of these checks turn on Desktop access or install a downloaded copy.

**One live installation:** On an Intel Mac running macOS Sequoia, the first build and install took 4 min 36 s. A separate clean build took 2 min 40 s. The first screenshot succeeded, but an [extra macOS dialog](../../docs/computer.md#macos-asks-about-the-private-window-picker) took focus until the owner chose **Allow**. This doesn’t cover the ZIP, Apple Silicon or macOS 27.

## Before distributing a ZIP

Test all of the following on both Apple Silicon and Intel:

- **Installation:** Open a downloaded copy that macOS has quarantined. Then test a changed build.
- **Permissions:** Check the first launch and that macOS lists Bitter Computer, not the program that opened it. Check the window picker dialog at the first screenshot and whether it returns later. Allow only some permissions, remove permissions and try apps that refuse control.
- **Screen and input:** Check that positions in cropped Retina screenshots match where the pointer lands. Cancel input partway through.
- **Accessibility:** Read app controls, perform actions and receive notifications.
- **Lock, sleep and user switching:** Confirm that every agent loses access, even during a request. After unlocking, waking or reopening the app, confirm that the time limit still applies and earlier input isn’t repeated.
