"""Grant, deadline and socket boundaries with a fake portal. No desktop or bus."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, sys.argv.pop(1) if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir'))
from access import Access, Refused, UNREAD
from monitor import describe

AGENT = '6f1c1f0a-3b1d-4c55-9a53-0d6f7a1b2c3d'
OTHER = 'a81bc81b-dead-4e5d-abff-90865d1e13b1'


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
        if method == 'input':
            await client.check()  # As Input.dispatch does.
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

    async def test_local_socket_replaces_only_connect_links(self):
        self.access.stop('Off')
        folder = Path('/tmp') / f'bitter-pi.{os.urandom(3).hex()}'
        folder.mkdir(mode=0o700)
        self.addCleanup(shutil.rmtree, folder)
        with (tempfile.TemporaryDirectory(dir='/tmp', prefix='bitter-pi.dev') as unrelated,
              socket.socket(socket.AF_UNIX) as forward):
            target = folder / 'computer/control.sock'
            target.parent.mkdir()
            for live in (False, True):
                if live:
                    forward.bind(str(target))
                    forward.listen()
                self.path.symlink_to(target)
                await self.access.enable(self.until)
                self.assertTrue(self.access.server, self.access.reason)
                self.assertFalse(self.path.is_symlink())
                self.assertEqual(target.is_socket(), live)
                self.access.stop('Off')

            # asyncio would remove even a user-created link to a live socket.
            other = target.parent.rename(Path(unrelated) / 'computer') / 'control.sock'
            self.path.symlink_to(other)
            await self.access.enable(self.until)
            self.assertIsNone(self.access.server)
            self.assertEqual(self.path.readlink(), other)
            self.assertIn(str(self.path), self.access.reason)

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

    async def greet(self, client=None, **request):
        """Connect, send one request and return its reader, writer and row."""
        monitor = self.access.monitor
        busy = sum(row.pending for row in monitor.rows.values())
        reader, writer = await self.connect()
        request = {'id': 1, 'method': 'ping', **request}
        writer.write(json.dumps({**request, 'client': client} if client else request).encode() + b'\n')
        if request['method'] != 'capture':  # FakePortal holds captures.
            await reader.readline()
        else:
            while sum(row.pending for row in monitor.rows.values()) == busy:
                await asyncio.sleep(0)
        return reader, writer, tuple(monitor.rows.values())[-1]

    async def test_monitor_groups_connections_by_agent_until_the_last_leaves(self):
        rows = self.access.monitor.rows
        me = {'id': AGENT, 'name': 'Worker', 'project': 'site', 'host': 'dev'}
        idle, _ = await self.connect()
        _, first, row = await self.greet(me)
        reader, second, same = await self.greet({**me, 'name': 'Renamed'}, method='input')
        self.assertIs(row, same)
        self.assertEqual((row.name, row.project, row.host, row.operations), ('Worker', 'site', 'dev', 1))
        second.write(json.dumps({'id': 2, 'method': 'ping', 'client': {'id': OTHER}}).encode() + b'\n')
        await reader.readline()
        self.assertEqual(list(rows.values()), [row])
        changed = asyncio.Event()
        self.access.monitor.changed = changed.set
        first.close()
        await changed.wait()
        self.assertEqual(list(rows.values()), [row])
        changed.clear()
        second.close()
        await changed.wait()
        self.assertFalse(rows)
        _, _, row = await self.greet(me)
        self.assertEqual((row.operations, row.action), (0, ''))
        self.access.stop('Off')
        self.assertFalse(rows)
        self.assertEqual(await idle.read(), b'')

    async def test_monitor_keeps_unidentified_clients_apart_and_drops_unsafe_labels(self):
        for client in (None, 'me', {'name': 'Pi'}, {'id': 5}, {'id': AGENT.upper(), 'name': 'Pi'},
                       {'id': AGENT + '\n'}, {'id': AGENT.replace('-4c', '-1c')}, {'id': [AGENT]}):
            *_, row = await self.greet(client)
            self.assertEqual((row.name, row.project, row.host), ('Unknown client', '', ''))
        self.assertEqual(len(self.access.monitor.rows), 8)
        *_, row = await self.greet({'id': AGENT, 'name': ' ' + 'é' * 70, 'project': '/home/me/site', 'host': 7})
        self.assertEqual((row.name, row.project, row.host), ('é' * 64, '', ''))
        for index, unsafe in enumerate(('a\nb', 'a\0', '\u202eevil', '\u2066x', '\ud800', 'a/b', 'a\\b', '  ')):
            *_, row = await self.greet({'id': OTHER[:-1] + str(index), 'name': unsafe, 'project': unsafe, 'host': 'dev'})
            self.assertEqual((row.name, row.project, row.host), ('Unknown client', '', 'dev'))

    async def test_monitor_tooltip_uses_only_valid_aliases_and_fixed_totals(self):
        me = {'id': AGENT, 'session': '1234abcd', 'name': 'Worker', 'project': 'site', 'host': 'dev'}
        reader, _, row = await self.greet(me, method='capture')
        self.portal.wait.set()
        await reader.readline()
        await self.greet(me, method='atspi.tree')
        await self.greet(me, method='input')
        await self.greet(me, method='unknown')
        await self.greet(me, method='org.freedesktop.DBus.Properties.Get')
        self.assertEqual(row.tooltip, 'Worker · site · dev\nSession 1234abcd · Run 6f1c1f0a\n'
                                      '1 capture · 1 input · 2 accessibility calls')
        _, _, other = await self.greet({'id': OTHER, 'session': '1234ABCD'})
        self.assertEqual(other.tooltip, 'Unknown client\nRun a81bc81b\n0 captures · 0 inputs · 0 accessibility calls')
        _, _, anonymous = await self.greet({'session': '1234abcd'})
        self.assertEqual(anonymous.tooltip, 'Unknown client\n0 captures · 0 inputs · 0 accessibility calls')

    async def test_monitor_notifies_once_per_start_and_finish_but_not_ping(self):
        reader, writer, row = await self.greet()
        updates = []
        self.access.monitor.changed = lambda: updates.append(row.pending)
        writer.write(b'{"id":2,"method":"capture"}\n{"id":3,"method":"ping"}\n')
        await reader.readline()
        await asyncio.sleep(0)
        self.assertEqual(updates, [1])
        self.portal.wait.set()
        await reader.readline()
        await asyncio.sleep(0)
        self.assertEqual(updates, [1, 0])

    async def test_monitor_action_outlives_a_shorter_call(self):
        reader, writer, row = await self.greet(method='capture')
        for rid, method in (2, 'input'), (3, 'ping'), (4, 'capabilities'), (5, 'cancel'):
            writer.write(json.dumps({'id': rid, 'method': method}).encode() + b'\n')
            await reader.readline()
        await asyncio.sleep(0)
        self.assertEqual((row.pending, row.action, row.operations), (1, 'Capturing screen', 2))
        started = row.last
        self.portal.wait.set()
        await reader.readline()
        await asyncio.sleep(0)
        self.assertEqual((row.pending, row.action, row.operations), (0, 'Capturing screen', 2))
        self.assertGreater(row.last, started)

    def test_monitor_labels_reveal_nothing_the_client_sent(self):
        def events(*kinds):
            return {'events': [{'type': kind, 'text': 'secret'} for kind in kinds]}

        for method, params, expected in (
                ('capture', {}, 'Capturing screen'), ('atspi.subscribe', {}, 'Listening'),
                ('atspi.tree', {}, 'Accessibility'), ('org.a11y.atspi.Secret.Do', {}, 'Accessibility'),
                ('input', events('key', 'wait', 'text'), 'Keyboard input'),
                ('input', events(*(['key'] * 1000)), 'Desktop input'),
                ('input', events('move', 'button', 'scroll'), 'Pointer input'),
                ('input', events('move', 'text'), 'Desktop input'), ('input', events('wait'), 'Desktop input'),
                ('input', events('secret', []), 'Desktop input'), ('input', {'events': 5}, 'Desktop input'),
                ('input', {'events': ['secret']}, 'Desktop input'), ('secret', {}, 'Desktop input')):
            self.assertEqual(describe(method, params), expected, (method, params))

    async def test_monitor_disconnect_spares_other_agents_and_a_replacement(self):
        monitor = self.access.monitor
        first, _, row = await self.greet({'id': AGENT})
        second, *_ = await self.greet({'id': AGENT}, method='capture')
        reader, writer, other = await self.greet({'id': OTHER}, method='capture')
        monitor.disconnect(row)
        self.assertEqual(list(monitor.rows.values()), [other])
        self.assertEqual(len(self.portal.released), 2)
        self.assertEqual((await first.read(), await second.read()), (b'', b''))
        self.assertEqual(row.pending, 0)
        # The same agent may reconnect at once. The old row can no longer reach it.
        again, writer, new = await self.greet({'id': AGENT})
        self.assertIsNot(new, row)
        monitor.disconnect(row)
        writer.write(b'{"id":2,"method":"ping"}\n')
        self.assertEqual(json.loads(await again.readline())['id'], 2)
        self.portal.wait.set()
        self.assertEqual(json.loads(await reader.readline()), {'id': 1, 'result': {}})
        self.assertTrue(self.access.server and self.state.exists())

    async def test_monitor_disconnect_discards_queued_commands_and_draining_replies(self):
        reader, _, row = await self.greet({'id': AGENT})
        first, = row.clients
        other, _, _ = await self.greet({'id': AGENT})
        second, = row.clients - {first}
        first.send({'id': 2, 'result': 'x' * 4_000_000})
        first.reject('Malformed')  # No longer taking requests but still flushing replies.
        batch = b'{"id":2,"method":"input"}\n' * 3
        second.data_received(batch)
        self.access.monitor.disconnect(row)
        second.data_received(batch)
        self.assertEqual(row.operations, 3)
        self.assertEqual(await other.read(), b'')
        self.assertLess(len(await reader.read()), 2_000_000)
        self.assertEqual(self.portal.events, ['ping', 'ping'])

    async def test_monitor_replacement_before_connection_lost(self):
        _, _, old = await self.greet({'id': AGENT}, method='input')
        first, = old.clients
        reader, _ = await self.connect()
        while len(self.access.clients) < 2:
            await asyncio.sleep(0)
        second, = self.access.clients - old.clients
        # Model a reset and the replacement's first request in the same event-loop turn.
        first.transport.abort()
        second.receive(json.dumps({'id': 1, 'method': 'ping', 'client': {'id': AGENT}}).encode())
        self.access.monitor.disconnect(old)
        self.assertEqual(json.loads(await reader.readline())['id'], 1)
        self.assertEqual(self.access.monitor.rows[AGENT].operations, 0)

    async def test_monitor_survives_churn_of_many_agents(self):
        rows = self.access.monitor.rows
        peers = [await self.greet({'id': f'{n:08x}{AGENT[8:]}'}) for n in range(150)]
        self.assertEqual(list(rows.values()), [row for *_, row in peers])
        for _, writer, _ in peers[::2]:
            writer.close()
        while len(rows) > 75:
            await asyncio.sleep(0)
        self.assertEqual(list(rows.values()), [row for *_, row in peers[1::2]])
        with patch.object(time, 'time', return_value=self.until):
            with self.assertRaises(asyncio.CancelledError):
                self.access.check()
        self.assertFalse(rows)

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
        self.assertIn(str(self.state), self.access.reason)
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
