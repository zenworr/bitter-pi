# Bitter Computer for macOS

A menu bar app for macOS 14 and later, on Apple Silicon and Intel. It gives programs that can reach its socket access to your desktop while its switch is on.

**Status:** in development. The offline tests don’t cover macOS permission prompts, screen capture, input or accessibility on a real desktop.

## Build

You need Xcode with Swift 5.9 or later. From the repository root:

```sh
make -C computer/macos check
make -C computer/macos zip
```

`check` runs the tests with a fake desktop and temporary sockets. `zip` writes a universal app to `.cache/macos/BitterComputer.zip`, with a SHA-256 checksum next to it, then verifies a fresh extraction.

`make -C computer/macos smoke` also opens the packaged app, checks that access is off and quits it. Run it only on a disposable account.

## Install

1. Check the ZIP: `shasum -a 256 -c BitterComputer.zip.sha256`.
2. Extract it and move **Bitter Computer** to the Applications folder. It doesn’t work from a quarantined Downloads folder, where macOS runs it from a temporary location.
3. Open it from Finder. The app is signed ad hoc and isn’t notarized, so macOS blocks the first launch. Use [**Open Anyway** in Privacy & Security](https://support.apple.com/en-us/102445#openanyway). You don’t need to disable Gatekeeper.
4. Allow **Screen Recording** and **Accessibility**, which macOS 27.3 calls **System & App Protection Override**. macOS may ask you to reopen the app.
5. Choose a duration and turn on **Desktop access**.

Starting the app from a terminal won’t work, because macOS would use the terminal’s permissions.

## Access

Access starts off. No socket exists until you turn access on and macOS has granted at least one permission. The window shows which permissions are missing. On macOS 27.3 you can limit control to chosen apps, and the window can’t show that limit.

| When | Access |
| --- | --- |
| Turned off, expired or a macOS permission removed | Ends. You must turn it on again. |
| Screen locked, Mac asleep or another user active | Pauses and disconnects every client. Resumes with the original deadline. |
| App quit or Mac restarted | Pauses. Resumes when you open the app, if the deadline hasn’t passed and the permissions remain. |
| App updated | Ends. macOS ties permissions to the exact copy of an ad hoc-signed app, so you may need to remove and add it in System Settings. |

macOS has no public interface for the lock state. The app reads the login session’s state before every request and also listens for lock and unlock notifications. It pauses if the session state is unavailable. While access is on, it also checks the macOS permissions every second.

The app never starts at login. The saved deadline is in `~/Library/Application Support/bitter-computer/grant`.

The socket is `~/Library/Caches/bitter-computer/control.sock`. See the [protocol](../../src/computer/reference/protocol.md).
