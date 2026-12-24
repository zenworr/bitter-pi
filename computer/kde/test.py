"""Offline checks. Load the packaged entry point without running its GTK main."""
import asyncio
import json
import os
from pathlib import Path
import runpy
import socket
import stat
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

app = runpy.run_path(sys.argv.pop(1) if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir/AppRun'))


class Geometry(unittest.TestCase):
    def test_fractional_crop_would_truncate_and_misreport_origin(self):
        import gi
        gi.require_version('GdkPixbuf', '2.0')
        from gi.repository import GdkPixbuf
        pixels = GdkPixbuf.Pixbuf.new(0, False, 8, 4, 4)
        with self.assertRaises(ValueError):
            app['image'](pixels, 1, 4, 4, [0.7, 1, 2.4, 1], None)


class FakePortal:
    def __init__(self, access):
        self.access = access
        self.events = []
        self.locked = self.closed = False
        self.wait = asyncio.Event()

    async def start(self, token):
        self.token = token
        return 'replacement'

    async def check(self):
        if self.locked:
            self.access.stop('Locked', keep=True)
        self.access.check()

    async def dispatch(self, method, params, check):
        if method == 'capture':
            await self.wait.wait()
        self.events.append(method)
        return params

    def close(self):
        self.closed = True


class Boundaries(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'control.sock'
        self.state = self.path.with_name('grant')
        self.access = app['Access'](self.path, self.state, lambda status: None, FakePortal)
        self.addCleanup(self.access.stop, 'Done')
        self.until = time.time() + 300
        self.assertFalse(self.path.exists())
        await self.access.enable(self.until)
        self.portal = self.access.portal

    async def connect(self):
        reader, writer = await asyncio.open_unix_connection(self.path)
        self.addCleanup(writer.close)
        return reader, writer

    async def test_private_socket_off_and_pending_work(self):
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        first, second = await self.connect(), await self.connect()
        first[1].write(b'{"id":1,"method":"capture"}\n')
        second[1].write(b'{"id":2,"method":"ping"}\n')
        self.assertEqual(json.loads(await second[0].readline())['id'], 2)
        self.access.stop('Stop Sharing')
        self.portal.wait.set()
        for reader, _ in first, second:
            self.assertEqual(await reader.read(), b'')
        self.assertTrue(self.portal.closed)
        self.assertEqual(self.portal.events, ['ping'])
        self.assertFalse(self.path.exists() or self.state.exists())

    async def test_lock_requires_new_session_same_deadline(self):
        reader, writer = await self.connect()
        self.portal.locked = True
        writer.write(b'{"id":1,"method":"input"}\n')
        self.assertEqual(await reader.read(), b'')
        self.assertTrue(self.portal.closed)
        grant = json.loads(self.state.read_text())
        self.assertEqual(grant, {'until': self.until, 'token': 'replacement'})
        await self.access.enable(**grant)
        self.assertEqual(self.access.portal.token, 'replacement')
        self.assertEqual(self.portal.events, [])

    async def test_restart_requires_local_resume(self):
        self.access.stop('Quit', keep=True)
        resumed = app['Access'](self.path, self.state, lambda status: None, FakePortal)
        self.addCleanup(resumed.stop, 'Done')
        self.assertIsNone(resumed.portal)
        self.assertFalse(self.path.exists())
        await resumed.enable(**resumed.grant)
        self.assertEqual(resumed.until, self.until)
        self.assertEqual(resumed.portal.token, 'replacement')

    async def test_disconnect_cancels_only_its_work(self):
        started, cancelled = asyncio.Event(), asyncio.Event()
        original = self.portal.dispatch

        async def hold(method, params, check):
            if method == 'input':
                started.set()
                try:
                    await self.portal.wait.wait()
                finally:
                    cancelled.set()
            return await original(method, params, check)

        self.portal.dispatch = hold
        _, writer = await self.connect()
        reader, other = await self.connect()
        writer.write(b'{"id":1,"method":"input"}\n')
        await started.wait()
        writer.close()
        await cancelled.wait()
        other.write(b'{"id":2,"method":"ping"}\n')
        self.assertEqual(json.loads(await reader.readline())['id'], 2)
        self.assertEqual(self.portal.events, ['ping'])

    async def test_eof_during_post_motion_check(self):
        await self.disconnect_after_motion(reset=False)

    async def test_reset_with_unread_reply_during_post_motion_check(self):
        await self.disconnect_after_motion(reset=True)

    async def disconnect_after_motion(self, reset):
        peer = socket.socket(socket.AF_UNIX)
        self.addCleanup(peer.close)
        peer.setblocking(False)
        loop = asyncio.get_running_loop()
        await loop.sock_connect(peer, str(self.path))
        moved, release = asyncio.Event(), asyncio.Event()
        calls = []
        portal = app['Portal'](self.access)
        portal.bus, portal.session = None, '/session'
        portal.node, portal.width, portal.height = 42, 800, 600

        def notify(bus, name, path, interface, method, args):
            calls.append(method)
            moved.set()
            return asyncio.sleep(0)

        async def check():
            if moved.is_set():
                await release.wait()

        self.portal.check = check
        self.portal.dispatch = portal.dispatch
        with patch.dict(portal.click.__globals__, call=notify):
            if reset:
                await loop.sock_sendall(peer, b'{"id":0,"method":"ping"}\n')
            await loop.sock_sendall(peer, b'{"id":1,"method":"input","params":{"source":42,"x":8,"y":9}}\n')
            await moved.wait()
            client, = self.access.clients
            if reset:
                # Closing a Unix socket with an unread reply resets the connection, skipping EOF.
                self.assertIn(b'connected', peer.recv(128, socket.MSG_PEEK))
                peer.close()
            else:
                peer.shutdown(socket.SHUT_WR)
            # Complete the lock check in the same turn as the observed disconnect.
            loop.call_soon(release.set)
            await asyncio.gather(*client.pending, return_exceptions=True)
            self.assertTrue(client.transport.is_closing())
            self.assertEqual(calls, ['NotifyPointerMotionAbsolute'])

    async def test_off_during_listener_creation(self):
        self.access.stop('Off')

        async def interrupt(portal):
            asyncio.get_running_loop().call_soon(self.access.stop, 'Off')

        with patch.object(FakePortal, 'check', interrupt):
            await asyncio.gather(self.access.enable(None), return_exceptions=True)
        self.assertFalse(self.path.exists() or self.state.exists())
        with self.assertRaises(FileNotFoundError):
            await self.connect()

    async def test_wall_clock_expiry_before_dispatch(self):
        reader, writer = await self.connect()
        with patch.object(time, 'time', return_value=self.until):
            writer.write(b'{"id":1,"method":"input"}\n')
            self.assertEqual(await reader.read(), b'')
        self.assertEqual(self.portal.events, [])
        self.assertFalse(self.path.exists() or self.state.exists())

    async def test_off_before_start(self):
        self.access.stop('Off')
        task = self.access.enable(None)
        self.access.stop('Off')
        await asyncio.gather(task, return_exceptions=True)
        self.assertFalse(self.path.exists() or self.state.exists())

    async def test_suspended_expiry(self):
        self.access.stop('Off')
        await self.access.enable(time.time() + 0.05)
        self.access.stop('Sleep', keep=True)
        await asyncio.sleep(.1)
        self.assertFalse(self.path.exists() or self.state.exists())

    async def test_late_permission_reply(self):
        self.access.stop('Off')
        started = asyncio.Event()

        async def late(portal, token):
            started.set()
            await portal.wait.wait()

        with patch.object(FakePortal, 'start', late):
            task = self.access.enable(None)
            await started.wait()
            self.access.stop('Off')
            await asyncio.gather(task, return_exceptions=True)
        self.assertFalse(self.path.exists() or self.state.exists())


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()
