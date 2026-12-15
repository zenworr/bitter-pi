"""Drive the real Pi TUI with the packaged extension: menu, status inspector, retry and /reload.

No network or credentials required. Run: python3 test/jobs/tui-e2e.py
Optional PI_CLI=/path/to/pi uses an installed Pi instead of the dev dependency.
"""
import fcntl, os, pty, re, select, signal, struct, subprocess, tempfile, termios, time
from pathlib import Path

from pi_fixture import jobs_cli

ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]")


def main():
    with tempfile.TemporaryDirectory() as d:
        home = Path(d)
        cmd, env = jobs_cli(home)
        env["TERM"] = "xterm-256color"
        marker = home / "ready.ts"
        marker.write_text('''
import { fauxProvider, fauxAssistantMessage as reply, fauxToolCall as call } from '@earendil-works/pi-ai';
export default (pi) => {
  const provider = fauxProvider({ tokensPerSecond: 100000 });
  provider.setResponses([
    reply(call('background_run', {label: 'Format check', wakeOnExit: true, timeoutSeconds: 30,
      command: 'while ! test -f gate; do sleep .05; done; exit 7'}), {stopReason: 'toolUse'}),
    reply('WAITING'), reply('RESUMED'),
  ]);
  pi.registerProvider(provider.provider);
  pi.on('session_start', (e, ctx) => ctx.ui.setWidget('t', ['TUI-READY:' + e.reason]));
  pi.on('agent_settled', (_, ctx) => ctx.ui.setWidget('t', ['TUI-IDLE']));
}
''')
        fd, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 140, 0, 0))
        proc = subprocess.Popen([*cmd, "--no-extensions", "-e", str(marker),
                                 "--provider", "faux", "--model", "faux-1", "--api-key", "offline-test-only"],
                                stdin=slave, stdout=slave, stderr=slave, start_new_session=True, cwd=d, env=env)
        os.close(slave)
        seen = bytearray()

        def pump(t=0.15):
            end = time.monotonic() + t
            while time.monotonic() < end:
                if select.select([fd], [], [], 0.05)[0]:
                    try:
                        seen.extend(os.read(fd, 65536))
                    except OSError:
                        return

        def screen_since(mark):
            return ANSI.sub(b"", bytes(seen[mark:])).decode(errors="replace")

        def until(text, mark=0, timeout=8):
            end = time.monotonic() + timeout
            while time.monotonic() < end:
                pump(0.1)
                if text in screen_since(mark):
                    return
            raise AssertionError(f"missing {text!r}; tail: {screen_since(mark)[-1500:]!r}")

        def send(text, pause=0.15):
            os.write(fd, text.encode())
            pump(pause)

        def command(text):
            mark = len(seen)
            send(text)
            send("\r", 0.3)
            return mark

        ESC = "\x1b"
        try:
            until("TUI-READY")
            # 1. Bare /background opens the menu; Escape closes it without side effects.
            m = command("/background")
            until("Status — inspect jobs and watches", m)
            until("Retry — deliver unconfirmed results", m)
            send(ESC, 0.4)
            # 2. Menu → Status opens the inspector with an empty branch, Escape closes.
            m = command("/background")
            until("Status — inspect", m)
            send("\r", 0.4)
            until("No activity on this branch", m)
            send(ESC, 0.4)
            # 3. Direct /background status opens it with a single Enter (no completion popup in the way).
            m = command("/background status")
            until("No activity on this branch", m)
            send(ESC, 0.4)
            m = command("/background retry")
            until("No background results are waiting for delivery", m)
            # 4. Unknown subcommand gives usage, not a crash.
            m = command("/background nonsense")
            until("Use /background status or /background retry", m)
            # 5. /reload picks up changed package code (no stale ESM cache).
            src = home / "pkg/src/jobs/index.cjs"
            src.write_text(src.read_text().replace('"Background status and delivery retry"', '"Background RELOADED-MARKER"'))
            m = command("/reload")
            until("TUI-READY:reload", m)
            m = len(seen)
            send("/backgr", 0.6)
            until("RELOADED-MARKER", m)
            send("\x15", 0.2)  # clear the editor line
            # 6. After reload the menu still works.
            m = command("/background status")
            until("No activity on this branch", m)
            send(ESC, 0.4)
            # 7. A real idle wake updates the display as well as resuming the model.
            m = command("Run the gated formatter")
            until("registered · job_", m)
            until("TUI-IDLE", m)
            m = len(seen)
            (home / "gate").touch()
            until("✗ Format check", m)
            until("RESUMED", m)
            assert "Format check exit 7" not in screen_since(m)
            print("tui-e2e: ok (7 scenarios)")
        finally:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            os.close(fd)


if __name__ == "__main__":
    main()
