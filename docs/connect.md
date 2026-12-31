# Connecting a remote Pi session

If Pi runs on a server, `connect` lets it use the browser or desktop in front of you. You run it **on the desktop**. It opens an SSH connection to the Pi host and carries Browser and Computer requests back.

**Only connect to an account and host you trust.** While access is on, any program in the remote account can use the forwarded browser or desktop, not just Pi. If access is already on, sharing starts as soon as SSH connects.

## Before you connect

**On the desktop**, set up [Bitter Browser](browser.md#installing-bitter-browser), [Bitter Computer](computer.md#open-bitter-computer) or both. You need Node.js 24 or later and OpenSSH 8.7 or later. You [don’t need the Pi CLI](setup.md#without-pi-on-the-desktop).

**On the Pi host**, [install Bitter Pi](../README.md#installation) with Browser, Computer or both enabled. You need a shell account with `sh`, and an SSH server that allows Unix socket forwarding (`AllowStreamLocalForwarding`). The host doesn’t need a graphical desktop.

## Connecting

In a terminal on the desktop, replace `HOST` with the SSH destination for the account running Pi, such as `dev` or `alex@dev`:

```sh
npx bitter-pi@latest connect HOST
```

If you’ve pinned Bitter Pi on the host, use the same version here, for example `npx bitter-pi@4.0.0 connect HOST`. For a local build, see [Running `bitter-pi` commands](setup.md#running-bitter-pi-commands).

`connect` forwards both the browser and the desktop. To forward only one, add `browser` or `computer`:

```sh
npx bitter-pi@latest connect alex@dev browser
```

`connect` uses your normal SSH login and host key checks. It doesn’t change your SSH settings or open a TCP port.

**Leave the command running and check its output.** Usually Pi sessions on the host can connect without restarting. If `connect` prints a command for starting Pi, [run that on the Pi host](#if-pi-cant-connect).

When you’re ready, turn on **Browser access** in the Bitter Browser popup or **Desktop access** in Bitter Computer. On Linux, KDE or GNOME [may ask which screens to share](computer.md#turn-access-on-and-off). That dialog appears on your desktop, not on the Pi host.

![Terminal showing both tools forwarded to dev and how to disconnect](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/connect-both.png)

## Disconnecting

- **To end this SSH connection**, press **Ctrl+C** in the terminal running `connect`. The access switches don’t change, so programs on your desktop can keep using them.
- **To disconnect everyone from the browser or desktop**, turn off its access switch. If you’re sharing both, each switch works independently. The SSH connection can stay open.

Neither can undo a command that has already reached the desktop. If you force-kill `connect`, its SSH process can keep running and a client may stay connected.

## If Pi can’t connect

**Pi reports a disconnect.** Check that `connect` is still running and the access switch is on. SSH can accept connections even when Bitter Browser or Bitter Computer is off. If the connection broke during a command, check what happened before repeating it.

**The default path is in use.** `connect` won’t replace an existing socket or link on the Pi host, even an unused one. It also skips a path if Bitter Browser or Bitter Computer left a lock file there. Pi may still be reaching another desktop. Copy the startup command from the desktop terminal and run it on the Pi host. It points Pi at this connection and overrides any earlier socket settings. The paths in it only work for this connection.

**The network dropped.** Until the server notices, the old links remain and Pi may still reach the old desktop. A new connection won’t take over a path that’s in use, even after the old link disappears. Use the printed startup command if there is one. Otherwise, wait until the old link is gone, press **Ctrl+C** on the desktop and run `connect` again.

## Socket paths

Bitter Browser and Bitter Computer each listen on a local Unix socket:

| | Linux | macOS |
| --- | --- | --- |
| Bitter Browser | `$XDG_RUNTIME_DIR/bitter-browser/control.sock` | `~/Library/Caches/bitter-browser/control.sock` |
| Bitter Computer | `$XDG_RUNTIME_DIR/bitter-computer/control.sock` | `~/Library/Caches/bitter-computer/control.sock` |

On Linux, an empty or unset `XDG_RUNTIME_DIR` means `/run/user/<uid>`.

- **On the desktop**, `connect` always forwards these sockets. It ignores `BITTER_BROWSER_SOCKET` and `BITTER_COMPUTER_SOCKET`.
- **On the Pi host**, `connect` tries to link each default path to a private socket for this SSH connection. If you set either environment variable when you start Pi, that tool uses your path instead. [Pi SDK applications](sdk.md#other-extensions) pass an absolute socket path to each factory.

**While forwarding, don’t start Bitter Computer or turn on Bitter Browser in the same account on the Pi host.** Either can replace a link and send later requests to the Pi host’s own desktop or browser.
