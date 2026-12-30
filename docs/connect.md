# Use a desktop from a remote Pi session

Run Pi on a server and let an agent check a page in your signed-in browser or use an app on your desktop. Start `connect` **on the desktop**. It uses SSH to carry Browser and Computer requests from the Pi host back to you.

**Only connect to an account and host you trust.** While access is on, any program that can reach a forwarded socket can use that tool, including other programs in the remote account. If access is already on, sharing starts as soon as SSH connects.

## Set up both machines

- **Pi host:** [Install Bitter Pi](../README.md#installation) with Browser, Computer or both enabled. You need a shell account with `sh` and an SSH server that allows remote Unix socket forwarding (`AllowStreamLocalForwarding`). You don’t need a graphical desktop there.
- **Desktop:** In your graphical session, set up [Bitter Browser](browser.md#installing-bitter-browser) or [Bitter Computer](computer.md#open-bitter-computer). For `connect` you need Node.js 24 or later and OpenSSH 8.7 or later, but [not Pi](setup.md#without-pi-on-the-desktop).

## Connect from the desktop

In a desktop terminal, change to the [package directory](setup.md#without-pi-on-the-desktop). Replace `HOST` with the SSH destination for the account running Pi, such as `dev` or `alex@dev`.

```sh
node bin/bitter-pi.mjs connect HOST
```

This forwards **both tools**. If [the package command is on your `PATH`](setup.md#running-bitter-pi-commands), `bitter-pi connect HOST` does the same.

To forward just one tool, append `browser` or `computer`. For example, to share only the browser with `alex@dev`:

```sh
node bin/bitter-pi.mjs connect alex@dev browser
```

Use your usual SSH login and host key checks. `connect` doesn’t change your SSH settings or open a TCP port.

**Leave the command running.** Check its output. If it prints a command to start Pi, [run that command on the Pi host](#if-pi-cant-connect). Otherwise, Pi sessions using the default paths can connect without restarting.

You can set up forwarding with access off. When you’re ready, turn on **Browser access** in the Bitter Browser popup or **Desktop access** in Bitter Computer. On Linux, KDE or GNOME [may ask which screens to share](computer.md#turn-access-on-and-off) on the desktop, not on the Pi host.

## Disconnect

- **Stop this SSH connection:** Press **Ctrl+C** in the desktop terminal running `connect`. Local programs keep their access and neither switch changes. If you force-kill only `connect`, SSH can keep running and an existing client may stay connected.
- **Stop everyone using a tool, including local programs:** Turn off **Browser access** or **Desktop access** on the desktop. Forwarding can stay open, but no one can use that tool through it until you turn access back on.

Disconnecting can’t undo a command that already reached the desktop.

## What Pi connects to

Each desktop helper listens on a local Unix socket. Each machine uses its own paths:

| Tool | Linux | macOS |
| --- | --- | --- |
| Computer | `$XDG_RUNTIME_DIR/bitter-computer/control.sock` | `~/Library/Caches/bitter-computer/control.sock` |
| Browser | `$XDG_RUNTIME_DIR/bitter-browser/control.sock` | `~/Library/Caches/bitter-browser/control.sock` |

On Linux, an empty or unset `XDG_RUNTIME_DIR` means `/run/user/<uid>`.

- **On the desktop**, `connect` always forwards the helpers’ own sockets, ignoring `BITTER_COMPUTER_SOCKET` and `BITTER_BROWSER_SOCKET`.
- **On the Pi host**, `connect` tries to link each default path to a private socket for this SSH connection. If you set either environment variable when starting Pi, that tool uses your path instead. [Embedded applications](sdk.md#other-extensions) pass an absolute socket path to each tool’s factory.

**While forwarding, don’t start Bitter Computer or turn on Bitter Browser in the same account on the Pi host.** Either can replace a link. Later requests could then reach the Pi host’s own desktop or browser.

## If Pi can’t connect

**Pi reports a disconnect.** Check that `connect` is still running and that the tool’s access switch is on. SSH can accept connections while the desktop helper is off. If the connection broke during a command, check what happened before repeating it.

**The default path is in use.** `connect` won’t replace an existing path, even an unused socket. It also skips a path if a helper left a lock file there, even with access off. Pi may still reach another desktop.

Copy the startup command printed in the **desktop** terminal and run it on the **Pi host**. It points every requested tool at this connection, overriding any earlier socket settings. Those paths work only for this connection.

**The network dropped.** The server removes the old links when it notices the disconnect. Until then, Pi may still reach the old desktop. A new connection won’t take over a busy path, even after the old link disappears. Use the printed startup command if available. Otherwise, wait until the old link is gone, press **Ctrl+C** on the desktop and run `connect` again.
