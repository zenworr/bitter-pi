"""Exercise Gio and the real control socket against a private, activation-free bus."""
import asyncio
import base64
import struct
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

import gi.events
gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, Gio, GLib

app = runpy.run_path(sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir/AppRun'))
V = GLib.Variant


async def test(root, address):
    flags = Gio.DBusConnectionFlags
    bus = await Gio.DBusConnection.new_for_address(
        address, flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None)
    for name in (app['DESKTOP'], app['LOCK'], app['LOGIN'], 'org.a11y.Bus', 'org.a11y.atspi.Registry'):
        await app['call'](bus, 'org.freedesktop.DBus', '/org/freedesktop/DBus',
                          'org.freedesktop.DBus', 'RequestName', V('(su)', (name, 0)))
    calls = []
    obj = '/org/example/Editor/a11y/12c6fb9d_b490_4c20_9a93_601247e865e3'
    ref = (bus.get_unique_name(), obj)
    motion = None
    devices = 2

    def reply(conn, sender, path, interface, method, args, invocation):
        calls.append((method, args.unpack()))
        if method == 'GetActive':
            invocation.return_value(V('(b)', (False,)))
        elif method == 'OpenPipeWireRemote':
            fds = Gio.UnixFDList.new_from_array([os.open(os.devnull, os.O_RDONLY)])
            invocation.return_value_with_unix_fd_list(V('(h)', (0,)), fds)
        elif method == 'GetAddress':
            invocation.return_value(V('(s)', (address,)))
        elif method == 'GetChildren':
            invocation.return_value(V('(a(so))', ([] if path == obj else [ref],)))
        elif method == 'Get':
            invocation.return_value(V('(v)', (V('s', 'Control'),)))
        elif method == 'GetActions':
            invocation.return_value(V('(a(sss))', ([('press', '', '')],)))
        elif method == 'DoAction':
            invocation.return_value(V('(b)', (args.unpack() == (0,),)))
        elif method == 'NotifyPointerMotionAbsolute' and motion:
            motion.set_result(invocation)
        elif method.startswith('Notify') or method == 'Register':
            invocation.return_value(None)
        else:
            options = args.unpack()[-1]
            prefix = sender[1:].replace('.', '_') + '/'
            request = app['ROOT'] + '/request/' + prefix + options['handle_token']
            result = {}
            if method == 'CreateSession':
                session = app['ROOT'] + '/session/' + prefix + options['session_handle_token']
                result['session_handle'] = V('s', session)
            if method == 'Start':
                result['devices'] = V('u', devices)
                result['streams'] = V('a(ua{sv})', [(42, {'size': V('(ii)', (800, 600))})])
            conn.emit_signal(sender, request, 'org.freedesktop.portal.Request', 'Response',
                             V('(ua{sv})', (0, result)))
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

    register('/org/a11y/bus', 'org.a11y.Bus', {'GetAddress': '+s'})
    register('/org/a11y/atspi/accessible/root', 'org.a11y.atspi.Accessible', {'GetChildren': '+a(so)'})
    register(obj, 'org.a11y.atspi.Accessible', {'GetChildren': '+a(so)'})
    register(obj, app['PROPS'], {'Get': 's s +v'})
    register(obj, 'org.a11y.atspi.Action', {'GetActions': '+a(sss)', 'DoAction': 'i +b'})
    register('/ScreenSaver', app['LOCK'], {'GetActive': '+b'})
    register(app['ROOT'], 'org.freedesktop.host.portal.Registry', {'Register': 's a{sv}'})
    register(app['ROOT'], app['SCREEN'], {'SelectSources': 'o a{sv} +o', 'OpenPipeWireRemote': 'o a{sv} +h'})
    register(app['ROOT'], app['REMOTE'], {
        'CreateSession': 'a{sv} +o', 'SelectDevices': 'o a{sv} +o', 'Start': 'o s a{sv} +o',
        'NotifyPointerMotionAbsolute': 'o a{sv} u d d', 'NotifyPointerButton': 'o a{sv} i u'})
    status = []
    access = app['Access'](root / 'socket', root / 'state', status.append, app['Portal'])
    await access.enable(None)
    assert status[-1] == 'On', status
    assert calls[0] == ('Register', (app['APP'], {}))
    assert not any(name.startswith('Notify') for name, _ in calls)
    reader, writer = await asyncio.open_unix_connection(access.path)
    async def request(method, **params):
        writer.write(json.dumps(dict(id=2, method=method, params=params)).encode() + b'\n')
        reply = json.loads(await reader.readline())
        assert 'result' in reply, reply
        return reply['result']

    async def pixels(fd, node):
        assert os.read(fd, 1) == b'' and node == 42
        frame = GdkPixbuf.Pixbuf.new(0, False, 8, 1200, 900)
        frame.fill(0x001122ff)
        return frame

    assert not (await request('capabilities'))['restoreTokenIssued']
    assert all(method != 'OpenPipeWireRemote' for method, _ in calls)
    app['Portal'].capture.__globals__['frame'] = pixels
    crop = await request('capture', source=42, region=[30, 60, 150, 300], size=[25, 50])
    assert crop['logical'] == [20, 40, 100, 200]
    assert struct.unpack_from('>II', base64.b64decode(crop['png']), 16) == (25, 50)
    assert await request('GetChildren') == [{'ref': list(ref), 'name': 'Control'}]
    assert await request('GetChildren', ref=ref) == []
    assert await request('GetActions', ref=ref) == [['press', '', '']]
    assert await request('DoAction', ref=ref, index=0)
    click = b'{"id":1,"method":"input","params":{"source":42,"x":1.25,"y":26}}\n'
    writer.write(click)
    assert json.loads(await reader.readline()) == {'id': 1, 'result': {'submitted': 3}}
    assert [(name, args[2:]) for name, args in calls if name.startswith('Notify')] == [
        ('NotifyPointerMotionAbsolute', (42, 1.25, 26.0)),
        ('NotifyPointerButton', (272, 1)), ('NotifyPointerButton', (272, 0))]
    bus.emit_signal(None, access.portal.session, 'org.freedesktop.portal.Session', 'Closed',
                    V('(a{sv})', ({},)))
    assert await reader.read() == b''
    assert not access.path.exists() and not access.state.exists(), status
    writer.close()
    await access.enable(None)
    reader, writer = await asyncio.open_unix_connection(access.path)
    motion = asyncio.get_running_loop().create_future()
    writer.write(click + click)
    pending = await motion
    bus.emit_signal(None, '/ScreenSaver', app['LOCK'], 'ActiveChanged', V('(b)', (True,)))
    assert await reader.read() == b''
    pending.return_value(None)
    assert status[-1] == 'Locked' and access.state.exists(), status
    assert [name for name, _ in calls if name.startswith('Notify')][3:] == ['NotifyPointerMotionAbsolute']
    writer.close()
    access.stop('Off')
    devices = 0
    await access.enable(None)
    assert 'did not grant' in status[-1] and not access.path.exists() and not access.state.exists()
    await bus.close()


os.umask(0o077)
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
