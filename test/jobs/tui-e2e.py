"""Drive the real Pi TUI with the packaged extension: direct inspector, retry and /reload.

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
  let id, cursor = 0;
  pi.on('tool_execution_end', e => {
    if (e.toolName === 'job_run') id = JSON.parse(e.result.content[0].text).id;
    if (e.toolName === 'job_read') cursor = JSON.parse(e.result.content[0].text).cursor ?? cursor;
  });
  provider.setResponses([
    reply(call('job_run', {label: 'Format check', timeoutSeconds: 30,
      command: 'printf done; while ! test -f gate-more && ((SECONDS < 30)); do sleep .05; done; printf :live; while ! test -f gate && ((SECONDS < 30)); do sleep .05; done; exit 7'}), {stopReason: 'toolUse'}),
    () => reply(call('job_watch', {id, enabled: true}), {stopReason: 'toolUse'}),
    () => reply(call('job_read', {id, view: 'status', waitSeconds: 1}), {stopReason: 'toolUse'}),
    () => reply(call('job_read', {id, cursor}), {stopReason: 'toolUse'}),
    () => reply(call('job_read', {id, cursor}), {stopReason: 'toolUse'}),
    reply(call('job_list', {}), {stopReason: 'toolUse'}),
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
            # 1. Retry works before any inspector (or inspector-only imports).
            m = command("/jobs retry")
            until("No background results are waiting for delivery", m)
            # 2. Bare /jobs takes one Enter, including on an empty branch.
            m = command("/jobs")
            until("No activity on this branch", m)
            send(ESC, 0.4)
            # 3. Unknown subcommand gives usage, not a crash.
            m = command("/jobs nonsense")
            until("Use /jobs or /jobs retry", m)
            # 4. Returning to retry after closing the inspector still takes one Enter.
            m = command("/jobs retry")
            until("No background results are waiting for delivery", m)
            # 5. /reload picks up changed package code (no stale ESM cache).
            src = home / "pkg/src/jobs/index.cjs"
            src.write_text(src.read_text().replace('"Inspect jobs or retry undelivered results"', '"Jobs RELOADED-MARKER"'))
            m = command("/reload")
            until("TUI-READY:reload", m)
            m = len(seen)
            send("/job", 0.6)
            until("RELOADED-MARKER", m)
            send("\x15", 0.2)  # clear the editor line
            # 6. After reload the inspector still works.
            m = command("/jobs")
            until("No activity on this branch", m)
            send(ESC, 0.4)
            # 7. Both renderer slots together show one named row per tool, not raw arguments.
            m = command("Run the gated formatter")
            until("↗ Format check", m)
            until("◉ Format check · wake on exit", m)
            until("4 B · +4 B", m)
            until("4 B · no new output", m)
            until("1 job", m)
            until("TUI-IDLE", m)
            compact = screen_since(m)
            assert re.search(r"▶ Format check · [^\r\n]*\d+s · 4 B", compact), compact[-1500:]
            assert not any(s in compact for s in ("printf done", "job_", "enabled: true", "jobs.jsonl"))
            m = len(seen)
            send("\x0f")  # Ctrl+O: arguments, compact handles/status, and structured read previews
            until("command: printf done; while ! test -f gate", m)
            until("id: job_", m)
            until("enabled: true", m)
            until('"wake":"enabled"', m)
            until("cursor: 4", m)
            until('"bytes":4', m)
            until("outputFile: ", m)
            until("JSONL: ", m)
            until("jobs.jsonl", m)
            until("(empty)", m)
            expanded = screen_since(m)
            assert re.search(r"Output\s*done", expanded), expanded[-2500:]
            assert re.search(r"Output\s*\(empty\)", expanded), expanded[-2500:]
            assert '"output":"done"' not in expanded
            m = len(seen)
            send("\x0f")
            until("↗ Format check", m)
            assert "printf done" not in screen_since(m)
            # 8. One live job row; toggle its wake without stopping or leaving detail.
            m = command("/jobs")
            until("› ▶ ◉ Format check", m)
            until("1 live · 0 finished", m)
            send("\r")
            until("Following", m)
            until("w wake off", m)
            # Output alone doesn't emit CHANGED: follow should still update without a keypress.
            m = len(seen)
            (home / "gate-more").touch()
            until("done:live", m)
            send("i")
            until("Output file", m)
            until(".log", m)
            send(ESC, 0.3)
            send("x")
            until("Stop job, descendants", m)
            send("n")
            m = len(seen)
            send("w")
            until("w wake on", m)
            m = len(seen)
            send("w")
            until("w wake off", m)
            send(ESC, 0.3)  # list
            send(ESC, 0.3)  # editor
            # 9. An idle wake shows the actual job duration and resumes the model.
            m = len(seen)
            (home / "gate").touch()
            until("✗ Format check · ", m)
            until("RESUMED", m)
            wake = screen_since(m)
            assert re.search(r"✗ Format check · [1-9]\d*s", wake)
            assert "Format check exit 7" not in wake
            # 10. Inspect completed output after the wake, with no live actions.
            m = command("/jobs")
            until("0 live · 1 finished", m)
            until("exit 7", m)
            until("wake sent", m)
            until("› ✗ Format check", m)
            m = len(seen)
            send("\r")
            until("done:live", m)
            assert "x stop" not in screen_since(m) and "w wake" not in screen_since(m)
            send(ESC, 0.3)
            send(ESC, 0.3)
            print("tui-e2e: ok (10 scenarios)")
        finally:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            os.close(fd)


if __name__ == "__main__":
    main()
