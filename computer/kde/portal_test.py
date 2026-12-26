"""Exercise Gio and the real control socket against a private, activation-free bus."""
import asyncio
import base64
import struct
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from unittest.mock import MagicMock, patch

import gi.events
gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, Gio, GLib

SOURCE = Path(__file__).resolve().parent / 'AppDir'
APPDIR = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else SOURCE
sys.path.insert(0, str(APPDIR))
import capture
from access import Access
from bus import DESKTOP, LOCK, LOCK_PATH, LOGIN, PROPS, REMOTE, ROOT, SCREEN, call
from portal import APP, Portal
import desktop  # After portal, which selects the Gdk version.
V = GLib.Variant


async def test(root, address):
    flags = Gio.DBusConnectionFlags
    bus = await Gio.DBusConnection.new_for_address(
        address, flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None)
    for name in (DESKTOP, LOCK, LOGIN):
        await call(bus, 'org.freedesktop.DBus', '/org/freedesktop/DBus',
                          'org.freedesktop.DBus', 'RequestName', V('(su)', (name, 0)))
    calls = []
    motion, locked, broken = None, False, False
    devices, code, token = 3, 0, 'one'
    streams = [(42, {'size': V('(ii)', (800, 600)), 'position': V('(ii)', (10, 20))})]

    def reply(conn, sender, path, interface, method, args, invocation):
        calls.append((method, args.unpack()))
        if method == 'GetActive' and broken:
            invocation.return_dbus_error('org.freedesktop.DBus.Error.NoReply', 'Lock check failed')
        elif method == 'GetActive':
            invocation.return_value(V('(b)', (locked,)))
        elif method == 'OpenPipeWireRemote':
            fds = Gio.UnixFDList.new_from_array([os.open(os.devnull, os.O_RDONLY)])
            invocation.return_value_with_unix_fd_list(V('(h)', (0,)), fds)
        elif method == 'Get':
            invocation.return_value(V('(v)', (V('u', 7),)))
        elif method == 'NotifyPointerMotion' and motion:
            motion.set_result(invocation)
        elif method.startswith('Notify') or method == 'Register':
            invocation.return_value(None)
        else:
            options = args.unpack()[-1]
            prefix = sender[1:].replace('.', '_') + '/'
            request = ROOT + '/request/' + prefix + options['handle_token']
            result = {}
            if method == 'CreateSession':
                session = ROOT + '/session/' + prefix + options['session_handle_token']
                result['session_handle'] = V('s', session)
            if method == 'Start':
                result['devices'] = V('u', devices)
                result['streams'] = V('a(ua{sv})', streams)
                if token:
                    result['restore_token'] = V('s', token)
            conn.emit_signal(sender, request, 'org.freedesktop.portal.Request', 'Response',
                             V('(ua{sv})', (code if method == 'Start' else 0, result)))
            invocation.return_value(V('(o)', (request,)))

    def register(path, interface, methods):
        xml = f'<node><interface name="{interface}">'
        for method, signature in methods.items():
            xml += f'<method name="{method}">'
            for param in signature.split():
                xml += f'<arg type="{param.lstrip("+")}" direction="{"out" if param.startswith("+") else "in"}"/>'
            xml += '</method>'
        info = Gio.DBusNodeInfo.new_for_xml(xml + '</interface></node>')
        bus.register_object(path, info.interfaces[0], reply, None, None)

    register(ROOT, PROPS, {'Get': 's s +v'})
    register(LOCK_PATH, LOCK, {'GetActive': '+b'})
    register(ROOT, 'org.freedesktop.host.portal.Registry', {'Register': 's a{sv}'})
    register(ROOT, SCREEN, {'SelectSources': 'o a{sv} +o', 'OpenPipeWireRemote': 'o a{sv} +h'})
    register(ROOT, REMOTE, {
        'CreateSession': 'a{sv} +o', 'SelectDevices': 'o a{sv} +o', 'Start': 'o s a{sv} +o',
        'NotifyPointerMotion': 'o a{sv} d d', 'NotifyPointerMotionAbsolute': 'o a{sv} u d d', 'NotifyPointerButton': 'o a{sv} i u',
        'NotifyKeyboardKeysym': 'o a{sv} i u'})
    access = Access(root / 'socket', root / 'state', lambda: None, Portal)
    access.ready = True
    await access.enable(None)
    assert access.server, access.reason
    assert calls[0] == ('Register', (APP, {}))
    options = {name: args[-1] for name, args in calls if name.startswith('Select')}
    assert options['SelectDevices']['types'] == 3 and options['SelectDevices']['persist_mode'] == 2
    assert options['SelectSources']['cursor_mode'] == 2 and options['SelectSources']['multiple']

    def notified():
        return [(name.removeprefix('Notify'), args[2:]) for name, args in calls if name.startswith('Notify')]

    assert not notified()
    reader, writer = await asyncio.open_unix_connection(access.path, limit=1 << 24)

    async def request(method, **params):
        writer.write(json.dumps(dict(id=2, method=method, params=params)).encode() + b'\n')
        reply = json.loads(await reader.readline())
        assert 'result' in reply, reply
        return reply['result']

    async def pixels(portal, fd, node, logical, region, size, format):
        assert os.read(fd, 1) == b'' and node == 42
        frame = GdkPixbuf.Pixbuf.new(0, False, 8, 1200, 900)
        frame.fill(0x001122ff)
        return capture.image(frame.new_subpixbuf(*region), (1200, 900), logical, region, size, format)

    found = await request('capabilities')
    assert found['accessRemainingMs'] is None
    version = 'development' if APPDIR == SOURCE else json.loads((SOURCE.parents[2] / 'package.json').read_text())['version']
    assert found['version'] == version, found['version']
    assert found['capture'] == {'available': True, 'sources': [{'source': 42, 'size': [800, 600], 'position': [10, 20]}]}
    assert found['input'] == {'available': True, 'devices': ['pointer', 'keyboard'],
                              'absoluteMotion': {'available': True}}
    assert not found['accessibility']['available'] and found['accessibility']['reason']
    assert all(method != 'OpenPipeWireRemote' for method, _ in calls)
    capture.frame = pixels
    crop = await request('capture', region=[30, 60, 150, 300], size=[25, 50])
    assert crop['view']['logical'] == [20, 40, 100, 200]
    assert struct.unpack_from('>II', base64.b64decode(crop['data']), 16) == (25, 50)
    view = crop['view']
    click = [{'type': 'move', 'x': 0, 'y': 0}, {'type': 'button', 'button': 272}]
    assert await request('input', view=view, events=click) == {'submitted': 2}
    assert notified() == [('PointerMotionAbsolute', (42, 22.0, 42.0)),
                          ('PointerButton', (272, 1)), ('PointerButton', (272, 0))]

    # A failed lock check on key up still releases the key. The connection stays usable.
    await request('input', events=[{'type': 'key', 'keysym': 'Shift_L', 'down': True}])
    del calls[:]
    broken = True
    writer.write(b'{"id":3,"method":"input","params":{"events":[{"type":"key","keysym":"Shift_L","down":false}]}}\n')
    error = json.loads(await reader.readline())['error']
    broken = False
    assert 'Lock check failed' in error['message'] and (error['submitted'], error['uncertain']) == (0, False), error
    assert notified() == [('KeyboardKeysym', (0xffe1, 0))]
    assert await request('ping') == 'connected'

    # Another client's disconnect releases only its key. Off releases the rest before the bus closes.
    other_reader, other = await asyncio.open_unix_connection(access.path)
    other.write(b'{"id":1,"method":"input","params":{"events":[{"type":"key","keysym":"Shift_L","down":true}]}}\n')
    await request('input', events=[{'type': 'button', 'button': 273, 'down': True}])
    # Wait for the press reply. Disconnect during an in-flight press can send a spare release.
    assert json.loads(await other_reader.readline())['result'] == {'submitted': 1}
    assert ('KeyboardKeysym', (0xffe1, 1)) in notified()
    del calls[:]
    first, second = access.monitor.rows.values()
    assert first.holding and second.holding
    access.monitor.disconnect(second)
    assert first.holding and not second.holding
    assert await other_reader.read() == b''
    assert list(access.monitor.rows.values()) == [first] and await request('ping') == 'connected'
    other.close()
    while not notified():
        await asyncio.sleep(0)
    assert notified() == [('KeyboardKeysym', (0xffe1, 0))]

    # Stop Sharing clears the grant and disconnects everyone.
    bus.emit_signal(None, access.portal.session, 'org.freedesktop.portal.Session', 'Closed',
                    V('(a{sv})', ({},)))
    assert await reader.read() == b''
    assert not access.path.exists() and not access.state.exists(), access.reason
    writer.close()
    while ('PointerButton', (273, 0)) not in notified():
        await asyncio.sleep(0)

    # A lock stops a pending batch. The next session reuses the token once and saves its replacement.
    token = 'two'
    await access.enable(None)
    reader, writer = await asyncio.open_unix_connection(access.path)
    del calls[:]
    motion = asyncio.get_running_loop().create_future()
    move = b'{"id":1,"method":"input","params":{"events":[{"type":"move","dx":1,"dy":1},{"type":"button","button":272}]}}\n'
    writer.write(move + move)
    pending = await motion
    locked = True
    bus.emit_signal(None, LOCK_PATH, LOCK, 'ActiveChanged', V('(b)', (True,)))
    writer.write(b'{"id":3,"method":"ping"}\n')
    assert await reader.read() == b''
    pending.return_value(None)
    assert access.reason == 'Locked' and json.loads(access.state.read_text())['token'] == 'two'
    assert [name for name, _ in notified()] == ['PointerMotion']
    writer.close()
    motion = None
    await asyncio.gather(access.resume(), return_exceptions=True)
    assert access.reason == 'Locked' and access.grant and not access.path.exists()
    locked, token = False, 'three'
    del calls[:]
    await access.resume()
    assert access.server, access.reason
    restored, = (args[-1].get('restore_token') for name, args in calls if name == 'SelectDevices')
    assert restored == 'two' and access.grant['token'] == 'three'

    # KDE may refuse to persist, share only part of the request, or be cancelled by the user.
    access.stop('Off')
    token, devices = None, 1
    await access.enable(None)
    assert access.server and access.grant == {'until': None, 'token': None}
    reader, writer = await asyncio.open_unix_connection(access.path)
    keyboard = (await request('capabilities'))['input']
    assert keyboard['devices'] == ['keyboard']
    assert keyboard['absoluteMotion'] == {'available': False, 'reason': 'No pointer was shared'}
    writer.close()
    access.stop('Off')
    devices, streams = 2, []
    until = time.time() + 60
    await access.enable(until)
    reader, writer = await asyncio.open_unix_connection(access.path)
    before = time.time()
    found = await request('capabilities')
    assert int((until - time.time()) * 1000) <= found['accessRemainingMs'] <= int((until - before) * 1000)
    pointer = found['input']
    assert pointer == {'available': True, 'devices': ['pointer'],
                       'absoluteMotion': {'available': False, 'reason': 'No screen was shared'}}
    writer.close()
    access.stop('Locked', keep=True)
    code = 1
    await access.resume()
    assert access.reason.startswith('The system sharing request was declined.') and not access.grant and not access.state.exists()
    assert not access.path.exists()
    await bus.close()


async def test_reconnect():
    """Scripted monitor, lock and sleep changes. Uses no bus or display."""
    access = MagicMock(resumes=True)  # Records each reconnect.
    watcher = desktop.Desktop(access)
    monitors = MagicMock()
    monitors.__iter__.side_effect = lambda: iter([MagicMock()])

    # An unlock during the sleep query must win over the earlier lock reply.
    async def query(bus, name, *_):
        if name == LOGIN:
            watcher.update(locked=False)
        return V('(b)', (name == LOCK,))

    with (patch.object(desktop, 'call', query), patch.object(desktop.Gio, 'bus_get_sync'),
          patch.object(desktop.Gdk.Display, 'get_default') as display):
        display.return_value.get_monitors.return_value = monitors
        await watcher.start()
    access.resume.assert_called_once()

    # Unplugged displays: wait for one to return and settle, even across sleep.
    access.reset_mock()
    watcher.watch([])
    access.stop.assert_called_once_with('Display changed', keep=True, resume=True)
    watcher.settled()
    watcher.update(asleep=True)
    watcher.update(asleep=False)
    access.resume.assert_not_called()
    watcher.watch(monitors)
    watcher.update(locked=False)
    access.resume.assert_not_called()
    watcher.settled()
    access.resume.assert_called_once()


os.umask(0o077)
asyncio.run(test_reconnect())
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    config = root / 'bus.xml'
    config.write_text(f'''<busconfig><listen>unix:tmpdir={root}</listen>
      <policy context="default"><allow user="*"/><allow own="*"/>
      <allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>''')
    with subprocess.Popen(['dbus-daemon', '--config-file=' + str(config), '--nofork', '--print-address=1'],
                          stdout=subprocess.PIPE, text=True) as daemon:
        try:
            address = daemon.stdout.readline().strip()
            assert address.startswith('unix:')
            os.environ['DBUS_SESSION_BUS_ADDRESS'] = os.environ['DBUS_SYSTEM_BUS_ADDRESS'] = address
            with asyncio.Runner(loop_factory=lambda: gi.events.GLibEventLoop(GLib.MainContext.default())) as runner:
                runner.run(asyncio.wait_for(test(root, address), 5))
        finally:
            daemon.terminate()
print('Private portal OK')
