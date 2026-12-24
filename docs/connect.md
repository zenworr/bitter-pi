# Use a desktop from a remote Pi session

On the **graphical desktop**, set up [Computer](computer.md), [Browser](browser.md) or both. On the **Pi host**, install the corresponding Pi extensions. You don’t need a graphical session there.

From a desktop terminal, replace `HOST` with the SSH destination you normally use to reach the account running Pi, such as `dev` or `alex@dev`:

```sh
npx --allow-git=root github:zenworr/bitter-pi connect HOST
```

See [Desktop setup](../README.md#desktop-setup) for other ways to run `bitter-pi`. To forward just one tool, append `computer` or `browser`.

Leave the command running. Turn access on at the desktop when you’re ready. You can connect while the switches are off. **Anyone who can reach a forwarded socket can use that tool while it’s on**, including other programs running under your remote account. Only connect to a host you trust.

Press **Ctrl+C** in the desktop terminal to disconnect. This doesn’t turn either switch off or disconnect local clients. To stop access immediately, turn it off at the desktop. Force-killing only the launcher can leave SSH serving an already connected client.

## What Pi connects to

The desktop needs OpenSSH 8.7 or later. The Pi host needs a shell account with `sh` and an SSH server that allows remote Unix socket forwarding (`AllowStreamLocalForwarding`). Use your usual SSH login and host key checks. The command doesn’t open a TCP port or change SSH settings.

Each machine uses its own paths:

| Tool | Linux | macOS |
| --- | --- | --- |
| Computer | `$XDG_RUNTIME_DIR/bitter-computer/control.sock` | `~/Library/Caches/bitter-computer/control.sock` |
| Browser | `$XDG_RUNTIME_DIR/bitter-browser/control.sock` | `~/Library/Caches/bitter-browser/control.sock` |

On Linux the fallback is `/run/user/<uid>` if `XDG_RUNTIME_DIR` is unset or empty. The command forwards the desktop helpers’ own sockets, not any overrides set for Pi.

On the Pi host, the command links each default path to a private forwarded socket. Pi sessions using those defaults can connect without restarting. If you set `BITTER_COMPUTER_SOCKET` or `BITTER_BROWSER_SOCKET` when starting Pi, that tool uses the specified path instead. Don’t start a desktop helper in that account while forwarding: it can replace the link so later connections reach that machine instead.

## If Pi can’t connect

- **Disconnected:** Check the desktop switch. While access is off, SSH can accept a connection but find no helper listening. If a connection breaks during a command, the action may already have taken effect.
- **Path already in use:** The command leaves existing paths alone, even stale sockets. It also skips a tool’s default path if a desktop helper has left its lock file there, even when switched off. Run the printed command on the Pi host to start Pi with every requested tool pointed at this connection, even if you previously set a different socket. The paths last for this connection only.
- **Network drop:** The server removes this connection’s links once it notices the disconnect. If you reconnect sooner, Pi can still reach the old desktop. The new connection won’t take over, even after the old link disappears. Use the printed command or disconnect and reconnect once the old link is gone.
