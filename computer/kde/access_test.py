"""Grant, deadline and socket boundaries with a fake portal. No desktop or bus."""
import asyncio
import json
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, sys.argv.pop(1) if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir'))
from access import Access, Refused, UNREAD


class FakePortal:
    def __init__(self, access):
        self.access = access
        self.events, self.released = [], []
        self.locked = self.closed = False
        self.wait = asyncio.Event()

    async def start(self, token):
        self.token = token
        return 'replacement'

    async def check(self):
        if self.locked:
            self.access.stop('Locked', keep=True)
        self.access.check()

    async def dispatch(self, client, method, params):
        if method == 'capture':
            await self.wait.wait()
        self.events.append(method)
        return params

    def release(self, client):
        self.released.append(client)

    def close(self):
        self.closed = True


class Boundaries(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'control.sock'
        self.state = self.path.with_name('grant')
        self.access = Access(self.path, self.state, lambda: None, FakePortal)
        self.access.ready = True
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

    async def test_lock_needs_a_new_session_and_keeps_the_deadline(self):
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

    async def test_restart_reconnects_with_the_original_deadline(self):
        self.access.stop('Quit', keep=True)
        resumed = Access(self.path, self.state, lambda: None, FakePortal)
        self.addCleanup(resumed.stop, 'Done')
        self.assertIsNone(resumed.resume())
        resumed.ready = True
        self.assertIsNone(resumed.portal)
        self.assertFalse(self.path.exists())
        await resumed.enable(**resumed.grant)
        self.assertEqual(resumed.until, self.until)
        self.assertEqual(resumed.portal.token, 'replacement')

    async def test_cancel_after_timeout_only_stops_this_clients_reads(self):
        started, cancelled = asyncio.Queue(), []

        async def hold(client, method, params):
            started.put_nowait(method)
            try:
                await self.portal.wait.wait()
            except asyncio.CancelledError:
                cancelled.append(method)
                raise
            return method

        self.portal.dispatch = hold
        reader, writer = await self.connect()
        other, peer = await self.connect()
        peer.write(b'{"id":1,"method":"capture"}\n')
        self.assertEqual(await started.get(), 'capture')
        for rid, method in enumerate(('capture', 'atspi.tree', 'input', 'atspi.subscribe'), 1):
            writer.write(json.dumps({'id': rid, 'method': method}).encode() + b'\n')
            self.assertEqual(await started.get(), method)
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(reader.readline(), 0.01)

        for rid, target in enumerate((True, 1.0, None, '1', 99, 3, 4, 1, 2), 10):
            request = {'id': rid, 'method': 'cancel', 'params': {'id': target}}
            writer.write(json.dumps(request).encode() + b'\n')
            reply = json.loads(await reader.readline())
            self.assertEqual(reply['id'], rid)
            self.assertIs(reply['result'], type(target) is int and target in (1, 2))

        self.portal.wait.set()
        self.assertEqual(json.loads(await other.readline()), {'id': 1, 'result': 'capture'})
        writer.write(b'{"id":20,"method":"ping"}\n')
        for rid, method in ((3, 'input'), (4, 'atspi.subscribe'), (20, 'ping')):
            self.assertEqual(json.loads(await reader.readline()), {'id': rid, 'result': method})
        self.assertEqual(cancelled, ['capture', 'atspi.tree'])
        self.assertFalse(self.portal.released)

    async def test_cancel_in_same_batch_prevents_dispatch(self):
        reader, writer = await self.connect()
        writer.write(b'{"id":1,"method":"atspi.tree"}\n'
                     b'{"id":2,"method":"cancel","params":{"id":1}}\n'
                     b'{"id":3,"method":"ping"}\n')
        self.assertEqual(json.loads(await reader.readline()), {'id': 2, 'result': True})
        self.assertEqual(json.loads(await reader.readline()), {'id': 3, 'result': {}})
        self.assertEqual(self.portal.events, ['ping'])

    async def test_disconnect_cancels_only_its_work(self):
        started, cancelled = asyncio.Event(), asyncio.Event()
        original = self.portal.dispatch

        async def hold(client, method, params):
            if method == 'input':
                started.set()
                try:
                    await self.portal.wait.wait()
                finally:
                    cancelled.set()
            return await original(client, method, params)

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

    async def test_eof_after_a_side_effect(self):
        await self.disconnect_between_checks(reset=False)

    async def test_reset_with_unread_reply_after_a_side_effect(self):
        await self.disconnect_between_checks(reset=True)

    async def disconnect_between_checks(self, reset):
        peer = socket.socket(socket.AF_UNIX)
        self.addCleanup(peer.close)
        peer.setblocking(False)
        loop = asyncio.get_running_loop()
        await loop.sock_connect(peer, str(self.path))
        moved, release = asyncio.Event(), asyncio.Event()
        calls = []

        async def dispatch(client, method, params):
            if method == 'ping':
                return 'connected'
            calls.append('first')
            moved.set()
            await client.check()
            calls.append('second')

        async def check():
            if moved.is_set():
                await release.wait()

        self.portal.check, self.portal.dispatch = check, dispatch
        if reset:
            await loop.sock_sendall(peer, b'{"id":0,"method":"ping"}\n')
        await loop.sock_sendall(peer, b'{"id":1,"method":"input"}\n')
        await moved.wait()
        client, = self.access.clients
        pending = tuple(client.pending)
        if reset:
            # Closing a Unix socket with an unread reply resets the connection, skipping EOF.
            self.assertIn(b'connected', peer.recv(128, socket.MSG_PEEK))
            peer.close()
        else:
            peer.shutdown(socket.SHUT_WR)
        # Complete the lock check in the same turn as the observed disconnect.
        loop.call_soon(release.set)
        await asyncio.gather(*pending, return_exceptions=True)
        self.assertTrue(client.transport.is_closing())
        self.assertEqual(calls, ['first'])
        await asyncio.sleep(0)
        self.assertIn(client, self.portal.released)

    async def test_malformed_requests_close_only_their_connection(self):
        good = await self.connect()
        for line in (b'nonsense', b'[]', b'{"id":1.5,"method":"ping"}', b'{"id":1,"method":"ping","params":[]}',
                     b'{"id":1,"method":"ping","params":{"x":NaN}}', b'[' * 100_000):
            reader, writer = await self.connect()
            writer.write(line + b'\n{"id":2,"method":"input"}\n')
            reply = json.loads(await reader.readline())
            self.assertEqual(list(reply), ['error'])
            self.assertIsInstance(reply['error']['message'], str)
            self.assertEqual(await reader.read(), b'')
        good[1].write(b'{"id":3,"method":"ping"}\n')
        self.assertEqual(json.loads(await good[0].readline())['id'], 3)
        self.assertEqual(self.portal.events, ['ping'])

    async def test_large_fragmented_and_coalesced_requests(self):
        reader, writer = await asyncio.open_unix_connection(self.path, limit=16 * 1024 * 1024)
        self.addCleanup(writer.close)
        requests = [{'id': 1, 'method': 'input', 'params': {'text': 'é' * 1_500_000}},
                    {'id': 2, 'method': 'ping', 'params': {}},
                    {'id': 3, 'method': 'input', 'params': {'text': 'x' * 2_000_000}}]
        data = b''.join(json.dumps(request, ensure_ascii=False).encode() + b'\n' for request in requests)
        # The odd size splits characters and puts the end of one request in the same write as the next.
        for start in range(0, len(data), 99_999):
            writer.write(data[start:start + 99_999])
            await writer.drain()
            await asyncio.sleep(0)
        for request in requests:
            self.assertEqual(json.loads(await reader.readline()), {'id': request['id'], 'result': request['params']})

    async def test_errors_keep_native_fields_and_unencodable_results(self):
        class Partial(Exception):
            data = {'submitted': 2, 'uncertain': True}

        async def dispatch(client, method, params):
            if method == 'nan':
                return float('nan')
            raise Partial('Stopped')

        self.portal.dispatch = dispatch
        reader, writer = await self.connect()
        writer.write(b'{"id":1,"method":"input"}\n')
        self.assertEqual(json.loads(await reader.readline()),
                         {'id': 1, 'error': {'submitted': 2, 'uncertain': True, 'message': 'Stopped'}})
        writer.write(b'{"id":2,"method":"nan"}\n')
        self.assertIn('error', json.loads(await reader.readline()))

    async def test_client_that_stops_reading_is_disconnected(self):
        _, writer = await self.connect()
        writer.write(b'{"id":1,"method":"ping"}\n')
        while not self.portal.events:
            await asyncio.sleep(0)
        client, = self.access.clients
        client.send({'method': 'big', 'params': 'x' * (UNREAD + 1024 * 1024)})
        self.assertFalse(client.transport.is_closing())
        client.send({'method': 'next'})
        self.assertTrue(client.transport.is_closing())

    async def test_off_discards_unsent_replies_of_a_closing_client(self):
        for finish in (lambda peer: peer.shutdown(socket.SHUT_WR), lambda peer: peer.send(b'bad\n')):
            peer = socket.socket(socket.AF_UNIX)
            self.addCleanup(peer.close)
            peer.setblocking(False)
            loop = asyncio.get_running_loop()
            await loop.sock_connect(peer, str(self.path))
            await loop.sock_sendall(peer, b'{"id":1,"method":"ping"}\n')
            while not self.access.clients:
                await asyncio.sleep(0)
            client, = self.access.clients
            client.send({'id': 2, 'result': 'x' * 4_000_000})
            finish(peer)
            await asyncio.sleep(.02)
            self.access.stop('Off')
            received = 0
            while data := await loop.sock_recv(peer, 1 << 20):
                received += len(data)
            self.assertLess(received, 2_000_000)
            self.assertFalse(self.access.clients)
            await self.access.enable(None)

    async def test_event_after_the_deadline_is_not_sent(self):
        reader, writer = await self.connect()
        writer.write(b'{"id":1,"method":"ping"}\n')
        await reader.readline()
        client, = self.access.clients
        with patch.object(time, 'time', return_value=self.until):
            client.send({'method': 'atspi.event', 'params': {}})
        self.assertEqual(await reader.read(), b'')
        self.assertEqual(self.access.reason, 'Expired')

    async def test_off_invalidates_a_writable_grant_in_a_read_only_directory(self):
        with patch.object(Path, 'unlink', side_effect=PermissionError('Denied')):
            self.access.stop('Off')
            self.assertEqual(self.access.reason, 'Off')
            self.assertEqual(self.state.read_bytes(), b'')
            reopened = Access(self.path, self.state, lambda: None, FakePortal)
            self.assertIsNone(reopened.grant)

    async def test_off_does_not_truncate_a_linked_file(self):
        other = self.state.with_name('other')
        other.hardlink_to(self.state)
        saved = other.read_bytes()
        with patch.object(Path, 'unlink', side_effect=PermissionError('Denied')):
            self.access.stop('Off')
        self.assertEqual(other.read_bytes(), saved)
        self.assertIn('couldn’t be removed', self.access.reason)

    async def test_off_reports_a_grant_it_cannot_delete(self):
        with (patch.object(Path, 'unlink', side_effect=PermissionError('Denied')),
              patch.object(os, 'open', side_effect=PermissionError('Read-only'))):
            self.access.stop('Off')
        self.assertIn('couldn’t be removed', self.access.reason)
        self.assertIsNone(self.access.grant)
        self.assertFalse(self.path.exists())

    async def test_expiry_keeps_watcher_and_grant_removal_errors(self):
        self.access.stop('Quit', keep=True)
        reopened = Access(self.path, self.state, lambda: None, FakePortal)
        reopened.reason = 'No lock service. Quit and reopen.'
        with patch.object(reopened, 'forget', side_effect=OSError('Read-only')):
            reopened.stop('Expired')
        self.assertIsNone(reopened.grant)
        for text in ('Expired', 'Quit and reopen', 'couldn’t be removed'):
            self.assertIn(text, reopened.reason)

    async def test_stays_off_until_the_desktop_is_watched(self):
        self.access.stop('Off')
        self.access.ready = False
        with self.assertRaises(RuntimeError):
            self.access.enable(None)
        self.assertFalse(self.path.exists() or self.state.exists())

    async def test_failure_keeps_a_saved_grant_but_refusal_clears_it(self):
        async def start(portal, token):
            raise error

        for error, kept in ((RuntimeError('Portal is starting'), True), (Refused('Permission declined'), False)):
            self.access.stop('Locked', keep=True)
            with patch.object(FakePortal, 'start', start):
                await self.access.resume()
            self.assertEqual((self.access.reason, bool(self.access.grant), self.state.exists()),
                             (str(error), kept, kept))
            self.assertFalse(self.path.exists() or self.access.resumes)

    async def test_unusable_saved_grants_stay_off(self):
        self.access.stop('Off')
        for text in ('', '{', '[]', '{"until":"soon","token":null}', '{"until":1,"token":"old"}',
                     '{"until":NaN,"token":"x"}', '{"until":Infinity,"token":"x"}', '{"until":1e300,"token":"x"}',
                     '{"until":true,"token":"x"}', '{"until":null,"token":5}', '{"until":null}'):
            self.state.write_text(text)
            access = Access(self.path, self.state, lambda: None, FakePortal)
            self.assertIsNone(access.grant, text)
            self.assertFalse(self.state.exists(), text)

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
