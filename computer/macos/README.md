# Bitter Computer for macOS

**Experimental, source only.** This menu bar app targets macOS 14 and later on Apple Silicon and Intel. It isn’t ready for production. Don’t publish a ZIP until the permission, lock and deployment checks below pass on real Macs.

**Any program that can reach the socket, including over SSH, can see and operate the desktop while access is on**, subject to macOS permissions. Screenshots and application content sent to a model can leave the Mac and remain in conversation history. See [Computer](../../docs/computer.md) for Pi setup and file lifetimes.

## Build and test

With Xcode and Swift 5.9 or later, from the repository root:

```sh
make -C computer/macos check
make -C computer/macos zip
```

`check` uses a fake desktop and temporary sockets. `zip` creates `.cache/macos/BitterComputer.zip` and a SHA-256 checksum, then verifies the signature, bundle identifier and both architectures in a fresh extraction. The app is signed ad hoc and isn’t notarized.

`make -C computer/macos smoke` opens the packaged app, checks that it starts **Off** without a socket or saved grant, and terminates it. Run this only on a disposable account.

Hosted macOS 26 runners on Apple Silicon and Intel each passed 50 offline tests, universal packaging and the startup check. Neither run tested an enabled desktop or installation from a download.

## Testing access locally

Use a test account with the desktop owner’s consent. Move **Bitter Computer** to Applications and open it from Finder. The app refuses to enable access when launched directly from a shell or when macOS runs it from a temporary location. If Gatekeeper blocks a trusted build, use Apple’s [per-app approval](https://support.apple.com/en-us/102445#openanyway) where available. Don’t disable Gatekeeper.

Choose **Allow…** for **Screen Recording** or **Accessibility** in the app. The control pane is called **System & App Protection Override** on macOS 27.3 and later. Grant permission to Bitter Computer, not Pi or the terminal. macOS may require reopening the app. Choose a duration and turn on **Desktop access**.

The switch and OS permissions are separate. The socket opens only with a valid grant and at least one available permission. `capabilities` reports capture, input and [AX accessibility](../../src/computer/reference/ax.md) separately. It can’t guarantee control of a particular app. Posting a Core Graphics event doesn’t confirm delivery to its target.

- **Off**, expiry or detected removal of a previously granted permission ends access and disconnects clients. While on, the app checks permissions every second and before dispatch.
- Lock, sleep or switching users is intended to disconnect clients and pause access. On return the app rechecks the grant and permissions. Time asleep or locked counts toward the deadline.
- Quitting disconnects clients but keeps the grant. The app doesn’t start at login. Reopening the same build can restore an unexpired or indefinite grant. A changed code signature invalidates the grant, and macOS may require fresh approval.

**Lock detection is unverified.** The app relies on undocumented session state and lock notifications. It refuses access if `CGSessionCopyCurrentDictionary()` returns no session or `kCGSSessionOnConsoleKey` isn’t true. It treats a missing `CGSSessionScreenIsLocked` key or a value of `false` as unlocked. Any other value blocks access. If macOS stops supplying that key while locked, the check could miss a lock. Turn access off before leaving a test session unattended.

The saved grant is `~/Library/Application Support/bitter-computer/grant`. The [socket](../../src/computer/reference/protocol.md) is `~/Library/Caches/bitter-computer/control.sock`.

## Before distribution

Test a quarantined download and a changed build on both architectures. Check first launch, permission ownership, partial grants, per-app refusals and revocation. Verify Retina crops against real pointer targets, AX reads, actions and notifications, and cancellation mid-input. Confirm every client loses access on lock, sleep and user switch, including during pending requests, and that unlock, wake and relaunch respect expiry and don’t replay input.
