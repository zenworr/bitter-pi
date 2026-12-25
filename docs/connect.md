# Use a desktop from a remote Pi session

**Only connect to a host you trust.** Anyone who can reach a forwarded socket can use that tool while access is on, including other programs running under your remote account.

## Set up both machines

- **Pi host** (where Pi runs): [Install Bitter Pi](../README.md#installation) with Browser, Computer or both enabled. You don’t need a graphical session there.
- **Desktop** (where you browse or share screens): Set up [Bitter Browser](browser.md#installing-bitter-browser) or [Bitter Computer](computer.md#open-bitter-computer) in your graphical session. You need Node.js 24 or later, Git and OpenSSH 8.7 or later, but [not Pi](setup.md#without-pi-on-the-desktop).

## Connect from the desktop

In a terminal on the desktop, run this command. Replace `HOST` with the SSH destination you normally use to reach the account running Pi, such as `dev` or `alex@dev`:

```sh
npx --allow-git=root github:zenworr/bitter-pi connect HOST
```

To forward just one tool, append `computer` or `browser`. From a checkout, you can [run `bitter-pi` with Node.js](setup.md#running-bitter-pi-commands) instead.

**Leave the command running.** You can connect before turning on access. When you’re ready, use the switch on the desktop:

- **Bitter Browser popup:** Turn on **Browser access**.
- **Bitter Computer:** Turn on **Desktop access**. On Linux, KDE or GNOME [may ask which screens to share](computer.md#turn-access-on-and-off) on the desktop, not on the Pi host.

## Disconnect

- **To stop remote forwarding**, press **Ctrl+C** in the desktop terminal running `connect`. This leaves both switches and local clients alone. If you force-kill only `connect`, SSH can keep running and an already connected client can keep its access.
- **To disconnect everyone**, including local clients, turn off **Desktop access** in Bitter Computer or **Browser access** in the Bitter Browser popup for the tool you want to stop.

## What Pi connects to

The Pi host needs a shell account with `sh` and an SSH server that allows remote Unix socket forwarding (`AllowStreamLocalForwarding`). Use your usual SSH login and host key checks. The command doesn’t open a TCP port or change SSH settings.

Each machine uses its own paths:

| Tool | Linux | macOS |
| --- | --- | --- |
| Computer | `$XDG_RUNTIME_DIR/bitter-computer/control.sock` | `~/Library/Caches/bitter-computer/control.sock` |
| Browser | `$XDG_RUNTIME_DIR/bitter-browser/control.sock` | `~/Library/Caches/bitter-browser/control.sock` |

On Linux, `/run/user/<uid>` is used if `XDG_RUNTIME_DIR` is unset or empty. The command always forwards the desktop helpers’ own sockets, even if `BITTER_COMPUTER_SOCKET` or `BITTER_BROWSER_SOCKET` is set on the desktop.

On the Pi host, the command links each default path to a private forwarded socket. Pi sessions using those defaults can connect without restarting. If you set `BITTER_COMPUTER_SOCKET` or `BITTER_BROWSER_SOCKET` when starting Pi, that tool uses the specified path instead. While `connect` is running, don’t start Bitter Computer or turn on Bitter Browser in that account on the Pi host. Either can replace the link, so later connections reach the Pi host’s own desktop or browser instead.

## If Pi can’t connect

- **Disconnected:** On the desktop, check that **Desktop access** in Bitter Computer or **Browser access** in the Bitter Browser popup is on. While access is off, SSH can accept a connection but find no helper listening. If a connection breaks during a command, the action may already have taken effect.
- **Path already in use:** The command leaves existing paths alone, even sockets nothing is using. It also skips a tool’s default path if a desktop helper has left its lock file there, even when switched off. The `connect` command prints another command in the desktop terminal. Run that one in a terminal on the Pi host to start Pi with every requested tool pointed at this connection, even if you previously set a different socket. The paths last for this connection only.
- **Network drop:** The server removes this connection’s links once it notices the disconnect. If you reconnect sooner, Pi can still reach the old desktop. The new connection won’t take over, even after the old link disappears. If `connect` printed a command for starting Pi, run it on the Pi host. Otherwise, wait until the old link is gone, press **Ctrl+C** in the desktop terminal and run `connect` again.
