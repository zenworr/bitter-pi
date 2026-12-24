"""Run the packaged app on a private X display and private buses, and draw its window states.

GTK draws the same window on Xvfb. This checks startup, the switch and the tray item, not Wayland.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap

APPDIR = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).parent / 'AppDir').resolve()
SHOTS = os.environ.get('BITTER_COMPUTER_SHOTS')
if not shutil.which('Xvfb') or not shutil.which('dbus-daemon'):
    print('SKIPPED: needs Xvfb and dbus-daemon')
    sys.exit()

INNER = r'''
import asyncio, json, os, sys, time
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import app
from access import Refused
from gi.repository import Gio, GLib, Gtk, Gdk
from bus import LOCK, LOCK_PATH, LOGIN, PROPS, call
import tray, window

V, state = GLib.Variant, Path(os.environ['XDG_STATE_HOME']) / 'bitter-computer/grant'
socket = Path(os.environ['XDG_RUNTIME_DIR']) / 'bitter-computer/control.sock'


class Fake:
    streams, devices = {42: {'size': (800, 600)}}, 3
    gate, refuse, tokens, absolute_error = None, False, [], ''

    def __init__(self, access):
        self.access = access
        Fake.access = access

    async def start(self, token):
        app.register()
        self.tokens.append(token)
        if self.gate:
            await self.gate.wait()
        if self.refuse:
            raise Refused('Permission declined')
        return 'token'

    async def check(self):
        self.access.check()

    def release(self, client): pass
    def close(self): pass


async def until(test):
    async with asyncio.timeout(5):
        while not test():
            await asyncio.sleep(.01)


def shot(win, name):
    if not (folder := os.environ.get('BITTER_COMPUTER_SHOTS')):
        return
    paint = Gtk.WidgetPaintable.new(win)
    snapshot = Gtk.Snapshot()
    paint.snapshot(snapshot, win.get_width(), win.get_height())
    win.get_renderer().render_texture(snapshot.to_node(), None).save_to_png(f'{folder}/{name}.png')


class Accessibility:
    path, interface = '/org/a11y/bus', 'org.a11y.Status'
    enabled, ignore = None, True

    def __init__(self, bus):
        self.bus, self.calls = bus, []
        info = Gio.DBusNodeInfo.new_for_xml(f"""<node><interface name="{PROPS}">
          <method name="GetAll"><arg type="s"/><arg type="a{{sv}}" direction="out"/></method>
          <method name="Set"><arg type="s"/><arg type="s"/><arg type="v"/></method>
        </interface></node>""")
        bus.register_object(self.path, info.interfaces[0], self.reply, None, None)

    def reply(self, conn, sender, path, interface, method, args, invocation):
        status, *values = args.unpack()
        if status != self.interface:
            return invocation.return_dbus_error('org.example.Failed', 'Unknown interface')
        if method == 'GetAll':
            self.calls.append('read')
            props = {'ScreenReaderEnabled': V('b', False)}
            if self.enabled is not None:
                props['IsEnabled'] = V('b', self.enabled)
            return invocation.return_value(V('(a{sv})', (props,)))
        self.calls.append(tuple(values))
        if not self.ignore:
            self.enabled = values[1]
        invocation.return_value(None)  # No signal: the window must read back the setting.

    def external(self, enabled):
        self.enabled = enabled
        self.bus.emit_signal(None, self.path, PROPS, 'PropertiesChanged',
            V('(sa{sv}as)', (self.interface, {'IsEnabled': V('b', enabled)}, [])))


async def accessibility(win, service):
    assert isinstance(win.a11y, Gtk.Label) and isinstance(win.enable, Gtk.Button)
    def button(text):
        return win.enable.get_visible() and win.enable.get_sensitive() and win.enable.get_label() == text

    await until(lambda: service.calls and button('Check again'))
    assert 'Couldn’t' in win.a11y.get_label()
    service.enabled = False
    win.enable.emit('clicked')
    await until(lambda: 'Accessibility is off' in win.a11y.get_label() and button('Enable accessibility'))
    assert service.calls == ['read', 'read']

    for ignored, text in (True, 'Couldn’t'), (False, 'Accessibility is on'):
        service.ignore = ignored
        service.calls.clear()
        win.enable.emit('clicked')
        await until(lambda: text in win.a11y.get_label())
        assert service.calls == [('IsEnabled', True), 'read'], service.calls
        assert not win.access.grant and not Fake.tokens and not socket.exists() and not state.exists()
        if ignored:
            assert button('Enable accessibility')
    assert not win.enable.get_visible()
    service.calls.clear()
    service.external(False)
    await until(lambda: 'Accessibility is off' in win.a11y.get_label() and button('Enable accessibility'))


async def drive(task, service):
    await until(lambda: hasattr(window.Window, 'last') and tray.Tray.last.visible)
    win, item = window.Window.last, tray.Tray.last
    bus = item.bus
    access = win.access
    await until(lambda: access.ready and win.switch.get_sensitive())
    assert not socket.exists() and not state.exists() and not win.switch.get_active()
    await accessibility(win, service)
    await asyncio.sleep(.3)
    shot(win, 'off')
    Fake.gate = asyncio.Event()
    win.switch.set_active(True)
    assert access.portal and win.switch.get_active() and not win.switch.get_state()
    await asyncio.sleep(.3)
    shot(win, 'waiting')
    Fake.gate.set()
    await until(lambda: access.server)
    assert win.switch.get_state() and socket.exists()
    access.portal.absolute_error = 'Scaled display. Relative motion still works.'
    for devices in (0, 1, 2):
        access.portal.devices = devices
        access.changed()
        assert ('Relative motion' in win.detail.get_label()) == bool(devices & 2)
    access.portal.devices, access.portal.absolute_error = 3, ''
    access.changed()
    assert 899 - 5 < access.until - time.time() <= 900
    await asyncio.sleep(.3)
    shot(win, 'on')
    entry = Path(os.environ['XDG_DATA_HOME']) / f'applications/{app.APP}.desktop'
    info = Gio.DesktopAppInfo.new_from_filename(str(entry))
    ok, argv = GLib.shell_parse_argv(info.get_commandline())
    assert argv == [sys.argv[1] + '/AppRun'], argv
    props = (await call(bus, bus.get_unique_name(), tray.PATH, PROPS, 'GetAll', V('(s)', (tray.ITEM,)))).unpack()[0]
    assert props['IconPixmap'][0][:2] == (16, 16) and len(props['IconPixmap'][0][2]) == 16 * 16 * 4
    assert 'On until' in props['ToolTip'][3], props['ToolTip']

    # Closing the window leaves access and the tray item. The tray opens it again.
    win.close()
    assert not win.get_visible() and access.server and not win.timer
    await call(bus, bus.get_unique_name(), tray.PATH, tray.ITEM, 'Activate', V('(ii)', (0, 0)))
    await until(win.get_visible)

    # Lock and sleep suspend the original deadline. Waking while locked does not resume.
    deadline = access.until
    def lock(on): FAKE.emit_signal(None, LOCK_PATH, LOCK, 'ActiveChanged', V('(b)', (on,)))
    def sleep(on): FAKE.emit_signal(None, '/org/freedesktop/login1', LOGIN + '.Manager', 'PrepareForSleep', V('(b)', (on,)))
    lock(True)
    await until(lambda: not access.portal)
    assert not socket.exists() and state.exists() and win.switch.get_active() and not win.switch.get_state()
    assert 'Resumes by itself' in win.detail.get_label() and 'left' in win.detail.get_label()
    # Nothing redraws a paused tooltip, so it must not count down.
    assert time.strftime('%c', time.localtime(deadline)) in item.detail and ' left' not in item.detail, item.detail
    await asyncio.sleep(.3)
    shot(win, 'locked')
    sleep(True); sleep(False)
    await asyncio.sleep(.1)
    assert not access.portal
    lock(False)
    await until(lambda: access.server)
    assert access.until == deadline and Fake.tokens == [None, 'token']
    sleep(True)
    await until(lambda: not access.portal)
    sleep(False)
    await until(lambda: access.server)

    # A lost portal waits for Reconnect, even across a lock.
    access.stop('Desktop service disconnected', keep=True)
    assert win.reconnect.get_visible() and 'by itself' not in win.detail.get_label()
    assert time.strftime('%c', time.localtime(deadline)) in item.detail and ' left' not in item.detail, item.detail
    lock(True); lock(False)
    await asyncio.sleep(.1)
    assert not access.portal
    win.reconnect.emit('clicked')
    await until(lambda: access.server)

    # The switch clears the grant. Refusal explains why it is off.
    win.switch.set_active(False)
    assert not state.exists() and not socket.exists() and not win.switch.get_active()
    Fake.refuse = True
    win.duration.set_selected(5)
    win.switch.set_active(True)
    await until(lambda: not access.portal)
    assert win.detail.get_label() == 'Permission declined' and not win.switch.get_active()
    await asyncio.sleep(.3)
    shot(win, 'refused')
    Fake.refuse = False
    win.duration.set_selected(6)
    win.hours.set_value(2)
    win.switch.set_active(True)
    await until(lambda: access.server)
    assert 7190 < access.until - time.time() <= 7200
    os.kill(os.getpid(), 15)
    await task
    assert state.exists() and not socket.exists()


async def unwatched(task):
    """A saved grant can't resume in a process that failed to watch for locking."""
    await until(lambda: hasattr(window.Window, 'last') and 'watch for locking' in window.Window.last.access.reason)
    win = window.Window.last
    access = win.access
    await asyncio.sleep(.3)
    assert win.status.get_layout().get_pixel_size()[0] <= win.status.get_width()
    shot(win, 'unwatched')
    assert access.grant and access.resumes and not access.ready and not access.portal
    for text in win.status.get_label() + win.detail.get_label(), tray.Tray.last.detail:
        assert 'Quit and reopen' in text and 'no lock service' in text and 'by itself' not in text, text
    assert not win.reconnect.get_visible() and win.switch.get_sensitive()
    if sys.argv[2] == 'unwatched-off':
        win.switch.set_active(False)
        assert not win.switch.get_sensitive() and not win.options.get_visible()
        assert 'Quit and reopen' in win.detail.get_label() and 'Quit and reopen' in tray.Tray.last.detail
    os.kill(os.getpid(), 15)
    await task
    assert not socket.exists() and not Fake.tokens


for cls in (window.Window, tray.Tray):
    def record(self, *args, _init=cls.__init__, _cls=cls):
        _cls.last = self
        _init(self, *args)
    cls.__init__ = record
app.Registered = Fake


async def main():
    global FAKE
    flags = Gio.DBusConnectionFlags
    FAKE = await Gio.DBusConnection.new_for_address(os.environ['DBUS_SESSION_BUS_ADDRESS'],
        flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None)
    service = Accessibility(FAKE)
    for name in (LOCK, LOGIN, tray.WATCHER, 'org.a11y.Bus'):
        await call(FAKE, 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'RequestName', V('(su)', (name, 0)))
    broken = sys.argv[2] != 'normal'
    if broken:
        state.parent.mkdir()
        state.write_text(json.dumps({'until': time.time() + 900, 'token': 'token'}))
    def reply(conn, sender, path, interface, method, args, invocation):
        if broken and method == 'GetActive':
            return invocation.return_dbus_error('org.example.Failed', 'no lock service')
        invocation.return_value(V('(b)', (False,)) if method == 'GetActive' else
                                V('(v)', (V('b', False),)) if method == 'Get' else None)
    for path, name, body in ((LOCK_PATH, LOCK, '<method name="GetActive"><arg type="b" direction="out"/></method>'),
            ('/org/freedesktop/login1', PROPS, '<method name="Get"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method>'),
            ('/StatusNotifierWatcher', tray.WATCHER, '<method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>')):
        FAKE.register_object(path, Gio.DBusNodeInfo.new_for_xml(f'<node><interface name="{name}">{body}</interface></node>').interfaces[0], reply, None, None)
    task = asyncio.create_task(app.main())
    await asyncio.wait_for(unwatched(task) if broken else drive(task, service), 30)
    assert all(method == 'read' for method in service.calls), service.calls

import gi.events
with asyncio.Runner(loop_factory=lambda: gi.events.GLibEventLoop(GLib.MainContext.default())) as runner:
    runner.run(main())
'''

for desktop, case in ('KDE', 'normal'), ('ubuntu:GNOME', 'normal'), ('KDE', 'unwatched'), ('KDE', 'unwatched-off'):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        config = root / 'bus.xml'
        config.write_text(f'''<busconfig><listen>unix:tmpdir={root}</listen>
          <policy context="default"><allow user="*"/><allow own="*"/>
          <allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>''')
        ready, display = os.pipe()
        server = subprocess.Popen(['Xvfb', '-displayfd', str(display), '-screen', '0', '1024x768x24', '-nolisten', 'tcp'],
                                  pass_fds=[display], stderr=subprocess.DEVNULL)
        os.close(display)
        daemon = subprocess.Popen(['dbus-daemon', '--config-file=' + str(config), '--nofork', '--print-address=1'],
                                  stdout=subprocess.PIPE, text=True)
        try:
            address = daemon.stdout.readline().strip()
            assert address.startswith('unix:')
            number = os.read(ready, 16).decode().strip()
            env = {'PATH': os.environ['PATH'], 'XDG_CURRENT_DESKTOP': desktop,
                   'DISPLAY': ':' + number, 'GDK_BACKEND': 'x11', 'GSK_RENDERER': 'cairo',
                   'GTK_A11Y': 'none', 'GSETTINGS_BACKEND': 'memory', 'LC_ALL': 'C.UTF-8',
                   'DBUS_SESSION_BUS_ADDRESS': address, 'DBUS_SYSTEM_BUS_ADDRESS': address, 'HOME': str(root)}
            for name in ('RUNTIME_DIR', 'STATE_HOME', 'DATA_HOME', 'CONFIG_HOME', 'CACHE_HOME'):
                (root / name).mkdir(mode=0o700)
                env['XDG_' + name] = str(root / name)
            if SHOTS:
                env['BITTER_COMPUTER_SHOTS'] = SHOTS
            script = root / 'inner.py'
            script.write_text(textwrap.dedent(INNER))
            output = subprocess.run(['/usr/bin/python3', '-I', str(script), str(APPDIR), case], env=env, check=True,
                                    timeout=60, stdout=subprocess.PIPE, text=True).stdout
            assert output == 'open\n', output
            grant = root / 'STATE_HOME/bitter-computer/grant'
            if case == 'unwatched-off':
                assert not grant.exists()
            else:
                assert json.loads(grant.read_text())['token'] == 'token'
        finally:
            daemon.terminate()
            server.terminate()
            daemon.wait()
            server.wait()
print('Window and tray OK')
