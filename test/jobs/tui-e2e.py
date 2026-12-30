"""Drive the real Pi TUI with the packaged extension: activity, mail, inspector and /reload.

No network or credentials required. Run: python3 test/jobs/tui-e2e.py
Optional PI_CLI=/path/to/pi uses an installed Pi instead of the dev dependency.
"""
import fcntl, os, pty, re, select, signal, struct, subprocess, tempfile, termios, time
from pathlib import Path

from pi_fixture import JOBS_INDEX, jobs_cli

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
  let id;
  pi.on('tool_execution_end', e => {
    if (e.toolName === 'job_run') id = JSON.parse(e.result.content[0].text).id;
  });
  provider.setResponses([
    reply(call('job_run', {label: 'Format check', notify: true, timeoutSeconds: 30,
      command: 'printf done; while ! test -f gate-more && ((SECONDS < 30)); do sleep .05; done; printf :live; while ! test -f gate && ((SECONDS < 30)); do sleep .05; done; exit 7'}), {stopReason: 'toolUse'}),
    () => reply(call('wait', {completionOf: id, timeout_ms: 1000}), {stopReason: 'toolUse'}),
    reply(call('processes', {}), {stopReason: 'toolUse'}),
    reply('WAITING'), reply('RESUMED'),
  ]);
  pi.registerProvider(provider.provider);
  pi.on('session_start', (e, ctx) => ctx.ui.setWidget('t', ['TUI-READY:' + e.reason]));
  pi.on('agent_settled', (_, ctx) => ctx.ui.setWidget('t', ['TUI-IDLE']));
}
''')
        fd, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 100, 140, 0, 0))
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
            # /jobs is usable before the first launch.
            m = command("/jobs")
            until("No background jobs in this conversation branch", m)
            send(ESC, 0.4)
            # /reload picks up changed package code (no stale ESM cache).
            src = home / "pkg" / JOBS_INDEX
            src.write_text(src.read_text().replace('View background jobs, read their output or stop them', 'Jobs RELOADED-MARKER'))
            m = command("/reload")
            until("TUI-READY:reload", m)
            m = len(seen)
            send("/job", 0.6)
            until("RELOADED-MARKER", m)
            send("\x15", 0.2)  # clear the editor line
            # After reload the inspector still works.
            m = command("/jobs")
            until("No background jobs in this conversation branch", m)
            send(ESC, 0.4)
            # Both renderer slots together show one named row per tool, not raw arguments.
            m = command("Run the gated formatter")
            until("↗ Format check", m)
            until("↗ Format check · notify when done", m)
            until("◷ Wait timed out · Format check · running", m)
            until("Processes · 2 rows", m)
            until("TUI-IDLE", m)
            compact = screen_since(m)
            assert re.search(r"▶ Format check\s+will notify\s+\d+s left\s+\d+s", compact), compact[-1500:]
            assert not any(s in compact for s in ("printf done", "job_", "notify: true", "processes.jsonl"))
            m = len(seen)
            send("\x0f")  # Ctrl+O: command, receipt, timed wait and snapshot details
            until("command: printf done; while ! test -f gate", m)
            until("job_", m)
            until("notify: true", m)
            until("notice on completion · 4 B", m)
            until(".log", m)
            until("processes.jsonl", m)
            until("done", m)
            m = len(seen)
            send("\x0f")
            until("↗ Format check", m)
            assert "printf done" not in screen_since(m)
            # Follow and pause live output.
            m = command("/jobs")
            until("› ▶ ◉ Format check", m)
            until("1 live · 0 finished", m)
            send("\r")
            until("Following", m)
            until("f pause", m)
            # Output alone doesn't emit CHANGED: follow should still update without a keypress.
            m = len(seen)
            (home / "gate-more").touch()
            until("done:live", m)
            send("i")
            until("Output file", m)
            until(".log", m)
            send(ESC, 0.3)
            send("x")
            until("Stop this command", m)
            send("n")
            m = len(seen)
            send("f")
            until("f follow", m)
            m = len(seen)
            send("f")
            until("f pause", m)
            send(ESC, 0.3)  # list
            send(ESC, 0.3)  # editor
            # A completion notice shows the outcome and resumes the model.
            m = len(seen)
            (home / "gate").touch()
            until("✗ Format check · ", m)
            until("RESUMED", m)
            until("✗ Format check · exit 7", m)
            # Inspect completed output after the wake, with no live actions.
            m = command("/jobs")
            until("0 live · 1 finished", m)
            until("exit 7", m)
            until("notice sent", m)
            until("› ✗ Format check", m)
            m = len(seen)
            send("\r")
            until("done:live", m)
            assert "x stop" not in screen_since(m) and "w wake" not in screen_since(m)
            send(ESC, 0.3)
            send(ESC, 0.3)
            print("tui-e2e: activity, inspector, completion and reload passed")
        finally:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            os.close(fd)


if __name__ == "__main__":
    main()
