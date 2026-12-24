import contextlib
import json
import os
import select
import shutil
import socket
import struct
import sys
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

HOST = Path(__file__).resolve().parents[2] / "src/browser/bitter-browser"


class Registration(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.profile = Path(temp.name).resolve()
        self.target = self.profile / "NativeMessagingHosts/org.bitter_browser.host.json"
        self.register = [sys.executable, HOST, "register", self.profile]

    def test_registration_matches_the_unpacked_extension(self):
        proc = subprocess.run(self.register, capture_output=True, check=True, text=True)
        manifest = json.loads(self.target.read_text())
        self.assertEqual(manifest["path"], str(HOST))
        (origin,) = manifest["allowed_origins"]
        self.assertRegex(origin, r"^chrome-extension://[a-p]{32}/$")
        self.assertIn(proc.stdout.split()[-1], origin)

    def test_unchanged_registration_stays_in_place(self):
        subprocess.run(self.register, capture_output=True, check=True)
        with self.target.open() as original:
            subprocess.run(self.register, capture_output=True, check=True)
            self.assertTrue(os.path.samefile(self.target, original.fileno()))

    def test_register_again_after_moving_the_helper(self):
        copy = self.profile / HOST.name
        shutil.copyfile(HOST, copy)
        subprocess.run([sys.executable, copy, "register", self.profile], capture_output=True, check=True)
        original = self.target.read_bytes()
        first = json.loads(original)
        duplicate = subprocess.run(self.register, capture_output=True, text=True)
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertIn("Registration already exists", duplicate.stderr)
        self.assertEqual(self.target.read_bytes(), original)
        copy.unlink()
        subprocess.run(self.register, capture_output=True, check=True)
        second = json.loads(self.target.read_text())
        self.assertEqual(second["path"], str(HOST))
        self.assertNotEqual(first["allowed_origins"], second["allowed_origins"])

    def test_does_not_replace_foreign_registrations(self):
        subprocess.run(self.register, capture_output=True, check=True)
        manifest = json.loads(self.target.read_text())
        for contents in (
            "existing",
            json.dumps({**manifest, "name": "another.host"}),
            json.dumps({**manifest, "path": str(HOST.with_name("other-host"))}),
            json.dumps({**manifest, "allowed_origins": []}),
        ):
            self.target.write_text(contents)
            duplicate = subprocess.run(self.register, capture_output=True, text=True)
            self.assertNotEqual(duplicate.returncode, 0)
            self.assertEqual(duplicate.stderr.strip(), f"Registration already exists: {self.target}")
            self.assertEqual(self.target.read_text(), contents)

    def test_does_not_replace_linked_registration(self):
        subprocess.run(self.register, capture_output=True, check=True)
        source = self.target.rename(self.profile / "original.json")
        self.target.symlink_to(source)
        self.assertNotEqual(subprocess.run(self.register, capture_output=True).returncode, 0)
        self.assertTrue(self.target.is_symlink())

    def test_missing_data_directory(self):
        missing = self.profile / "missing"
        proc = subprocess.run([sys.executable, HOST, "register", missing], capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(proc.stderr.strip(), f"Browser data directory not found: {missing}")
        self.assertFalse(missing.exists())


class SocketPath(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(temp.cleanup)
        self.env = {"HOME": temp.name, "XDG_RUNTIME_DIR": temp.name}
        runtime = Path(temp.name)
        if sys.platform == "darwin":
            runtime /= "Library/Caches"
        self.path = runtime / "bitter-browser/control.sock"
        self.path.parent.mkdir(parents=True)
        self.command = [sys.executable, HOST, "chrome-extension://fixture/"]

    def launch(self):
        return subprocess.run(self.command, env=self.env, input=b"", capture_output=True, timeout=3)

    def test_refuses_regular_file_and_unrelated_link(self):
        self.path.write_text("mine")
        self.assertNotEqual(self.launch().returncode, 0)
        self.assertEqual(self.path.read_text(), "mine")
        other = self.path.rename(self.path.with_name("other"))
        self.path.symlink_to(other)
        self.assertNotEqual(self.launch().returncode, 0)
        self.assertTrue(self.path.is_symlink())

    def test_recovers_stale_socket_but_not_listener(self):
        with socket.socket(socket.AF_UNIX) as other:
            other.bind(str(self.path))
            other.listen()
            before = self.path.stat()
            self.assertNotEqual(self.launch().returncode, 0)
            self.assertTrue(os.path.samestat(before, self.path.stat()))
        self.launch().check_returncode()
        self.assertFalse(self.path.exists())

    def test_local_helper_can_replace_connect_forward(self):
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="bitter-pi.") as forward:
            target = Path(forward) / "browser/control.sock"
            target.parent.mkdir()
            target.write_text("forward")
            self.path.symlink_to(target)
            self.launch().check_returncode()
            self.assertEqual(target.read_text(), "forward")
        self.assertFalse(self.path.is_symlink())
        self.assertFalse(self.path.exists())

    def test_second_helper_and_eof_leave_other_paths_alone(self):
        lock = self.path.with_name("lock")
        lock.write_text("mine")
        for replacement in ("file", "link"):
            with subprocess.Popen(self.command, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as host:
                self.assertTrue(select.select([host.stdout], [], [], 2)[0])
                (size,) = struct.unpack("=I", host.stdout.read(4))
                self.assertEqual(json.loads(host.stdout.read(size)), {"ready": 4, "disconnect": True})
                before = self.path.stat()
                self.assertNotEqual(self.launch().returncode, 0)
                self.assertTrue(os.path.samestat(before, self.path.stat()))
                if replacement == "file":
                    self.path.unlink()
                    self.path.write_text("replacement")
                else:
                    moved = self.path.rename(self.path.with_name("moved"))
                    self.path.symlink_to(moved)  # stat follows this back to the original socket.
                after = self.path.lstat()
                host.communicate(timeout=3)
            self.assertEqual(host.returncode, 0)
            self.assertTrue(os.path.samestat(after, self.path.lstat()))
            self.assertEqual(lock.read_text(), "mine")
            self.path.unlink()


class Host(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/tmp" if sys.platform == "darwin" else None)
        self.addCleanup(temp.cleanup)
        runtime = Path(temp.name)
        if sys.platform == "darwin":
            runtime /= "Library/Caches"
        self.path = runtime / "bitter-browser/control.sock"
        self.host = subprocess.Popen(
            [sys.executable, HOST, "chrome-extension://fixture/"],
            env={"HOME": temp.name, "XDG_RUNTIME_DIR": temp.name},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=0,
        )
        self.addCleanup(self.shutdown)
        self.assertEqual(self.message(), {"ready": 4, "disconnect": True})

    def shutdown(self):
        self.host.stdin.close()
        self.host.wait(3)
        self.host.stdout.close()
        self.assertEqual(self.host.returncode, 0)
        self.assertFalse(self.path.exists())

    def message(self):
        self.assertTrue(select.select([self.host.stdout], [], [], 2)[0])
        (n,) = struct.unpack("=I", self.host.stdout.read(4))
        data = bytearray()
        while len(data) < n:
            part = self.host.stdout.read(n - len(data))
            self.assertTrue(part)
            data.extend(part)
        return json.loads(data)

    def deliver(self, channel, packet):
        payload = json.dumps([channel, packet], ensure_ascii=False).encode()
        chunk = memoryview(struct.pack("=I", len(payload)) + payload)
        while chunk:
            chunk = chunk[self.host.stdin.write(chunk):]

    def connect(self):
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(2)
            sock.connect(str(self.path))
            client = sock.makefile("rwb")
        self.addCleanup(client.close)
        return client

    def call(self, client, **request):
        client.write(json.dumps(request, ensure_ascii=False).encode() + b"\n")
        client.flush()
        channel, forwarded = self.message()
        self.assertEqual(forwarded, request)
        return channel

    def expect(self, client, packet):
        self.assertEqual(json.loads(client.readline()), packet)

    def test_resume_before_evaluation_returns(self):
        client = self.connect()
        channel = self.call(client, id=1, method="Runtime.evaluate", tabId=1, params={"expression": "42"})
        self.assertEqual(self.call(client, id=2, method="Debugger.resume", tabId=1), channel)
        packets = [
            {"method": "Debugger.resumed", "tabId": 1, "params": {}},
            {"id": 2, "result": {}},
            {"id": 1, "error": {"message": "Evaluation failed"}},
        ]
        for packet in packets:
            self.deliver(channel, packet)
        for packet in packets:
            self.expect(client, packet)

    def test_channels_isolate_reused_ids_and_late_replies(self):
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o700)
        first, second = self.connect(), self.connect()
        a = self.call(first, id=1, method="debugger.events", tabId=1)
        b = self.call(second, id=1, method="ping", channel=a, ready=True)
        self.assertNotEqual(a, b)
        event = {"method": "Debugger.paused", "tabId": 1, "params": {"reason": "other"}}
        self.deliver(a, event)
        self.expect(first, event)
        first.close()
        self.assertEqual(self.message(), [a])
        self.deliver(a, {"id": 1, "result": "late"})
        self.deliver(b, {"id": 1, "result": "connected"})
        self.expect(second, {"id": 1, "result": "connected"})

    def test_two_clients_while_browser_stops_reading(self):
        clients = [self.connect(), self.connect()]
        expression = "x" * 300000
        for rid, client in enumerate(clients):
            request = {"id": rid, "method": "Runtime.evaluate", "params": {"expression": expression}}
            client.write(json.dumps(request).encode() + b"\n")
            client.flush()
        # Leave stdout full so both clients reach drain(). Neither should disconnect.
        time.sleep(0.2)
        for _ in clients:
            channel, request = self.message()
            self.assertEqual(request["params"]["expression"], expression)
            self.deliver(channel, {"id": request["id"], "result": True})
        for rid, client in enumerate(clients):
            self.expect(client, {"id": rid, "result": True})

    def test_browser_disconnects_one_client_without_running_buffered_requests(self):
        first, second = self.connect(), self.connect()
        a = self.call(first, id=1, method="debugger.events", tabId=1)
        b = self.call(second, id=1, method="ping")
        blocker = {"id": 2, "method": "ping", "params": "x" * 300000}
        # Fill stdout so the later requests wait inside the helper.
        first.write(json.dumps(blocker).encode() + b"\n" + b'{"id":3,"method":"tabs.create"}\n' * 50)
        first.flush()
        time.sleep(0.2)
        payload = json.dumps([a]).encode()
        self.host.stdin.write(struct.pack("=I", len(payload)) + payload)
        with contextlib.suppress(ConnectionResetError):
            self.assertEqual(first.read(1), b"")
        self.assertEqual(self.message(), [a, blocker])
        self.assertEqual(self.message(), [a])
        self.deliver(a, {"id": 1, "result": "late"})
        self.host.stdin.write(struct.pack("=I", len(payload)) + payload)
        self.deliver(b, {"id": 1, "result": "connected"})
        self.expect(second, {"id": 1, "result": "connected"})
        self.assertEqual(self.call(second, id=2, method="ping"), b)

    def test_large_nested_unicode_values(self):
        text = '雪🌐,[]"\n' * 40000
        client = self.connect()
        channel = self.call(
            client, id=1, method="Runtime.callFunctionOn", targetId="target", sessionId="child",
            params={"arguments": [{"value": {"items": [None, False, text]}}]},
        )
        packet = {"id": 1, "result": {"value": [text, text, text]}}
        self.deliver(channel, packet)
        self.expect(client, packet)

    def test_unpaired_surrogate_preserves_pending_request(self):
        client = self.connect()
        channel = self.call(client, id=1, method="ping")
        request = {"id": 2, "method": "Runtime.evaluate", "tabId": 1, "params": {"expression": "'雪\ud83d'"}}
        client.write(json.dumps(request).encode() + b"\n")
        client.flush()
        self.assertEqual(self.message(), [channel, request])
        packet = {"id": 1, "result": "connected"}
        self.deliver(channel, packet)
        self.expect(client, packet)

    def test_invalid_requests_only_send_disconnect(self):
        other = self.connect()
        channel = self.call(other, id=1, method="ping")
        # A valid line that doesn't fit the native envelope fails only its own call.
        large = b'{"id":2,"method":"ping","params":"'.ljust(1024 * 1024 - 3, b"x") + b'"}\n'
        other.write(large)
        other.flush()
        failed = json.loads(other.readline())
        self.assertEqual(failed["id"], 2)
        self.assertIn("1 MiB", failed["error"]["message"])
        for bad in (
            b"{", b"null", b"\xff", b'{"method":"ping"}', b'{"id":1}', b'{"id":1,"method":7}',
            b'{"id":true,"method":"ping"}', b'{"id":"1","method":"ping"}',
            b'{"id":1,"method":"ping","params":NaN}',
            b'{"id":9007199254740992,"method":"ping"}',
        ):
            with self.subTest(payload=bad[:50]):
                client = self.connect()
                client.write(bad + b"\n")
                client.flush()
                error = json.loads(client.readline())["error"]
                self.assertTrue(error)
                self.assertEqual(client.read(1), b"")
                closed = self.message()
                self.assertEqual(len(closed), 1)
                self.assertNotEqual(closed[0], channel)
        self.deliver(channel, {"id": 1, "result": "connected"})
        self.expect(other, {"id": 1, "result": "connected"})
        self.assertEqual(self.call(other, id=2, method="ping"), channel)

    def test_client_eof_discards_unterminated_request(self):
        client = self.connect()
        channel = self.call(client, id=1, method="ping")
        client.write(b'{"id":2,"method":"ping"}')
        client.close()
        self.assertEqual(self.message(), [channel])

    def test_large_batch_does_not_block_control_commands(self):
        client = self.connect()
        ids = range(1, 65)
        channels = {self.call(client, id=i, method="Runtime.evaluate", tabId=1) for i in ids}
        self.assertEqual(len(channels), 1)
        other = self.connect()
        control = self.call(other, id=1, method="Debugger.resume", tabId=1)
        self.deliver(control, {"id": 1, "result": {}})
        self.expect(other, {"id": 1, "result": {}})
        channel = channels.pop()
        for i in reversed(ids):
            self.deliver(channel, {"id": i, "result": i})
        for i in reversed(ids):
            self.expect(client, {"id": i, "result": i})

    def test_blocked_reader_does_not_hold_the_tab(self):
        stalled = self.connect()
        channel = self.call(stalled, id=1, method="Page.captureScreenshot", tabId=1)
        self.deliver(channel, {"id": 1, "result": {"data": "a" * 1800000}})
        other = self.connect()
        channel = self.call(other, id=1, method="Page.getFrameTree", tabId=1)
        self.deliver(channel, {"id": 1, "result": {}})
        self.expect(other, {"id": 1, "result": {}})

    def test_native_eof_closes_pending_client(self):
        client = self.connect()
        self.call(client, id=1, method="tabs.query", params=[{}])
        self.host.stdin.close()
        self.assertEqual(client.read(1), b"")


if __name__ == "__main__":
    unittest.main()
