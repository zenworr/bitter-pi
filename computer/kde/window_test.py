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
from types import SimpleNamespace
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import app
from access import Refused
from gi.repository import Gio, GLib, Gtk, Gdk
from bus import LOCK, LOCK_PATH, LOGIN, PROPS, call
import tray, window

V, state = GLib.Variant, Path(os.environ['XDG_STATE_HOME']) / 'bitter-computer/grant'
socket = Path(os.environ['XDG_RUNTIME_DIR']) / 'bitter-computer/control.sock'
HELD = []  # The lock query, unanswered until startup() has checked the window.


class Fake:
    streams, devices = {42: {'size': (800, 600)}}, 3
    gate, refuse, tokens, absolute_error = None, False, [], ''
    input = SimpleNamespace(holding={})

    def __init__(self, access):
        self.access = access
        Fake.access = access

    async def start(self, token):
        self.tokens.append(token)
        if self.gate:
            await self.gate.wait()
        if self.refuse:
            raise Refused('Permission declined')
        return 'token'

    async def check(self):
        self.access.check()

    async def dispatch(self, client, method, params):
        if method == 'capture':
            await Fake.busy.wait()
        return {}

    def release(self, client): pass
    def close(self): pass


async def until(test):
    async with asyncio.timeout(5):
        while not test():
            await asyncio.sleep(.01)


async def shot(win, name):
    if not (folder := os.environ.get('BITTER_COMPUTER_SHOTS')):
        return
    paint = Gtk.WidgetPaintable.new(win)
    # A timer can invalidate layout between a state assertion and the next frame.
    async with asyncio.timeout(5):
        while True:
            snapshot = Gtk.Snapshot()
            paint.snapshot(snapshot, win.get_width(), win.get_height())
            if node := snapshot.to_node():
                win.get_renderer().render_texture(node, None).save_to_png(f'{folder}/{name}.png')
                return
            await asyncio.sleep(.02)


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
    await until(lambda: win.a11y.get_label().startswith('Off. ') and button('Enable accessibility'))
    assert service.calls == ['read', 'read']

    for ignored, text in (True, 'Couldn’t'), (False, 'On. '):
        service.ignore = ignored
        service.calls.clear()
        win.enable.emit('clicked')
        await until(lambda: win.a11y.get_label().startswith(text))
        assert service.calls == [('IsEnabled', True), 'read'], service.calls
        assert not win.access.grant and not Fake.tokens and not socket.exists() and not state.exists()
        if ignored:
            assert 'Off. ' in win.a11y.get_label() and button('Enable accessibility')
    assert not win.enable.get_visible()
    service.calls.clear()
    service.external(False)
    await until(lambda: win.a11y.get_label().startswith('Off. ') and button('Enable accessibility'))


def uuid(n):
    return f'00000000-0000-4000-8000-{n:012x}'


async def connect(method='input', **client):
    reader, writer = await asyncio.open_unix_connection(socket)
    writer.write(json.dumps({'id': 1, 'method': method, 'params': {'events': [{'type': 'key'}]},
                             'client': client}).encode() + b'\n')
    if method != 'capture':
        await reader.readline()
    return reader, writer


async def startup(win):
    """Focus starts on the header, which does nothing, and stays there when the switch becomes usable."""
    async def resting(ready):
        await until(lambda: win.access.ready == win.switch.get_sensitive() == ready and win.get_focus() is win.header)
        await asyncio.sleep(.1)
        assert win.get_focus() is win.header and win.body.get_vadjustment().get_value() == 0
        assert not win.header.activate() and not win.access.grant and not win.access.portal

    await until(lambda: HELD)
    await resting(False)
    await shot(win, 'startup')
    HELD.pop().return_value(V('(b)', (False,)))
    await resting(True)
    win.child_focus(Gtk.DirectionType.TAB_FORWARD)
    assert win.get_focus() is win.switch
    win.header.grab_focus()


class PaintedAgent(window.Agent):
    painted = None

    def do_snapshot(self, snapshot):
        Gtk.Grid.do_snapshot(self, snapshot)
        self.painted = self.count


window.Agent = PaintedAgent


async def agents(win):
    access, monitor, Fake.busy = win.access, win.access.monitor, asyncio.Event()

    def shown():
        found, child = [], win.list.get_first_child()
        while child:
            found.append(child)
            child = child.get_next_sibling()
        assert found == list(win.rows.values())
        return found

    def text(agent):
        return [agent.get_child_at(1, y).get_label() for y in range(3)] + [agent.age.get_label()]

    async def settle(count):
        await until(lambda: len(shown()) == count)
        await asyncio.sleep(.3)

    assert win.agents.get_visible() and win.heading.get_label() == 'No agents connected'
    assert not win.scroller.get_visible() and not win.footer.get_visible()
    width = win.get_width()
    await shot(win, 'agents-none')

    pi = await connect(id=uuid(1), name='Pi', project='bitter-pi', host='dev', session='12345678')
    await settle(1)
    assert win.heading.get_label() == '1 agent connected' and win.footer.get_visible()
    assert text(shown()[0]) == ['Pi · bitter-pi', 'Keyboard input', 'dev · 1 request', 'now']
    assert shown()[0].has_css_class('active')
    assert shown()[0].button.get_label() == 'Disconnect'
    assert shown()[0].identity.get_has_tooltip()
    assert shown()[0].identity.emit('query-tooltip', 0, 0, False, Gtk.Tooltip())
    assert shown()[0].row.tooltip == ('Pi · bitter-pi · dev\nSession 12345678 · Run 00000000\n'
                                                       '0 captures · 1 input · 0 accessibility calls')
    await shot(win, 'agents-one')

    # A second socket joins its agent. Markup is plain text, and long names don't widen the window.
    again = await connect(id=uuid(1), name='Other')
    # Keep asyncio ready as under sustained socket traffic. A label update alone isn't a paint.
    first = shown()[0]
    async with asyncio.timeout(3):
        while first.painted != 2:
            await asyncio.sleep(0)
    odd = await connect('capture', id=uuid(2), name='<b>&' + 'W' * 60, project='P' * 64, host='h' * 64)
    unknown = await connect('ping')
    await settle(3)
    assert text(shown()[0])[2] == 'dev · 2 requests'
    assert text(shown()[1])[0].startswith('<b>&W') and text(shown()[1])[1] == 'Capturing screen'
    assert text(shown()[2])[:3] == ['Unknown client', 'Idle', '0 requests']
    assert win.get_width() == width, (win.get_width(), width)

    # On a short screen the body scrolls instead of squeezing the list. Counters don't move it.
    natural = win.list.measure(Gtk.Orientation.VERTICAL, win.list.get_width()).natural
    assert win.scroller.get_height() == natural, (win.scroller.get_height(), natural)
    screen = win.get_display().get_monitors().get_item(0).get_geometry().height
    assert win.get_height() <= screen, (win.get_height(), screen)
    scroll = win.body.get_vadjustment()
    room = scroll.get_upper() - scroll.get_page_size()
    assert room > 0 or screen > 600
    scroll.set_value(room / 2)
    position = scroll.get_value()

    # Work in flight stays active, finished work ages, and an unlimited grant still refreshes.
    until_, access.until = access.until, None
    monitor.rows[uuid(1)].last -= 240
    monitor.rows[uuid(2)].last -= 240
    await until(lambda: text(shown()[0])[1:] == ['Idle', 'dev · 2 requests', '4m ago'])
    assert not shown()[0].has_css_class('active')
    assert text(shown()[1])[1::2] == ['Capturing screen', 'now'] and shown()[1].has_css_class('active')
    await asyncio.sleep(.1)  # Lay out the new text before drawing it.
    assert scroll.get_value() == position, (scroll.get_value(), position)
    scroll.set_value(0)
    await shot(win, 'agents-mixed')
    peer = next(iter(monitor.rows[uuid(1)].clients))
    peer.atspi = SimpleNamespace(listening=True)
    await until(lambda: text(shown()[0])[1] == 'Listening')
    assert not shown()[0].has_css_class('active')
    # A hold on the other connection outranks listening but not current or recent work.
    first, second, third = shown()
    holder, = first.row.clients - {peer}
    Fake.input.holding.update({holder: 1, next(iter(second.row.clients)): 1})
    now = time.monotonic()
    for agent in shown():
        agent.update(now)
    assert text(first)[1::2] == ['Key or button held', 'now'] and first.has_css_class('active')
    assert text(second)[1] == 'Capturing screen' and text(third)[1] == 'Idle'
    first.update(first.row.last)
    assert text(first)[1] == 'Keyboard input'
    Fake.input.holding.clear()
    first.update(now)
    assert text(first)[1::2] == ['Listening', '4m ago'] and not first.has_css_class('active')
    peer.atspi = None
    assert [agent.row.tooltip.count('\n') for agent in shown()] == [2, 2, 1]
    access.until = until_

    # Disconnecting keeps the others, and pressing the key again can't reach one.
    first, second, third = shown()
    stale = first.button
    assert stale.grab_focus()
    stale.emit('clicked')
    assert not await pi[0].read() and not await again[0].read()
    await settle(2)
    assert win.get_focus() is win.agents and not win.agents.activate()
    await asyncio.sleep(.2)
    assert shown() == [second, third] and access.server
    win.set_focus_visible(True)
    await asyncio.sleep(.1)
    await shot(win, 'agents-disconnected')
    win.child_focus(Gtk.DirectionType.TAB_FORWARD)
    assert win.get_focus() is second.button
    assert win.switch.get_state()

    # A stale button can't reach the group that replaced it.
    replaced = await connect(id=uuid(1), name='Pi')
    await settle(3)
    stale.emit('clicked')
    await settle(3)
    assert text(shown()[2])[0] == 'Pi'

    many = [await connect(id=uuid(n), name=f'Worker {n}', project='bitter-pi', host='dev') for n in range(10, 130)]
    await settle(123)
    row = shown()[0].measure(Gtk.Orientation.VERTICAL, -1).natural
    assert win.heading.get_label() == '123 agents connected'
    assert win.scroller.get_height() == row * 3, (win.scroller.get_height(), row)
    assert win.scroller.get_vscrollbar().get_mapped() and not win.scroller.get_overlay_scrolling()
    assert win.get_width() == width, (win.get_width(), width)
    await shot(win, 'agents-many')
    # Both viewports must show the focused row, not just the inner list.
    win.set_focus_visible(True)
    last = shown()[-1]
    last.button.grab_focus()
    def visible(viewport):
        ok, bounds = last.compute_bounds(viewport)
        return ok and 0 <= bounds.origin.y <= viewport.get_height() - bounds.size.height
    await until(lambda: visible(win.scroller) and visible(win.body))
    await shot(win, 'agents-focus')

    # A burst redraws the list a few times, not once per call.
    draws, refresh = [], win.refresh
    win.refresh = lambda: (draws.append(1), refresh())
    reader, writer = replaced
    writer.write(b''.join(b'{"id":%d,"method":"input","params":{}}\n' % n for n in range(500)))
    for _ in range(500):
        await reader.readline()
    await until(lambda: text(shown()[2])[2] == '501 requests')
    assert len(draws) < 20, len(draws)
    assert shown()[-1].button.has_focus()

    # Nothing is drawn or kept while the window is hidden.
    win.set_visible(False)
    assert not shown() and not win.timer and not win.refreshing
    draws.clear()
    late = await connect(id=uuid(3), name='Late')
    await asyncio.sleep(.2)
    assert not draws and not win.refreshing
    del win.refresh
    win.present()
    await settle(124)
    shown()[5].button.grab_focus()
    # The last disconnect must also reach the screen when the event loop stays busy.
    clock, empty = win.get_frame_clock(), asyncio.Event()
    watch = clock.connect('after-paint', lambda *_: empty.set() if not win.rows else None)
    for _, writer in (odd, unknown, replaced, late, *many):
        writer.close()
    async with asyncio.timeout(3):
        while not empty.is_set():
            await asyncio.sleep(0)
    clock.disconnect(watch)
    assert win.heading.get_label() == 'No agents connected' and win.get_focus() is win.agents


async def drive(task, service):
    await until(lambda: hasattr(window.Window, 'last') and tray.Tray.last.visible)
    win, item = window.Window.last, tray.Tray.last
    bus = item.bus
    access = win.access
    await startup(win)
    await until(lambda: access.ready and win.switch.get_sensitive())
    assert not socket.exists() and not state.exists() and not win.switch.get_active()
    # The taskbar needs the launcher and lemon on first show, before any access request.
    assert win.get_application().get_application_id() == Gtk.Window.get_default_icon_name() == app.APP
    entry = Path(os.environ['XDG_DATA_HOME']) / f'applications/{app.APP}.desktop'
    info = Gio.DesktopAppInfo.new_from_filename(str(entry))
    ok, argv = GLib.shell_parse_argv(info.get_commandline())
    assert argv == [sys.argv[1] + '/AppRun'], argv
    icon = Path(os.environ['XDG_DATA_HOME']) / f'icons/hicolor/128x128/apps/{app.APP}.png'
    assert info.get_icon().get_file().get_path() == str(icon)
    assert icon.read_bytes() == (app.HERE / 'icons/128.png').read_bytes()
    await accessibility(win, service)
    await asyncio.sleep(.3)
    assert win.prompt.get_mapped() and f'Desktop access above, {window.DESKTOP} may ask which screens to share' in win.prompt.get_label()
    assert 'read text, type or click on other screens' in win.sharing.get_label()
    assert win.status.get_label() == 'Off' and win.options.get_visible()
    assert not any(widget.get_visible() for widget in (win.detail, win.change, win.agents, win.leaving))
    privacy = ' '.join(label.get_label() for label in win.privacy if label.get_mapped())
    assert 'over SSH' in privacy and 'AI provider' in privacy and 'chat history' in privacy
    # The switch ends the row that starts with its label.
    ok, bounds = win.switch.compute_bounds(win.header)
    assert ok and (bounds.size.width, bounds.size.height) == (44, 26), (bounds.size.width, bounds.size.height)
    assert bounds.origin.x + bounds.size.width == win.header.get_width() and win.get_width() == 328
    assert win.switch.get_prev_sibling().get_label() == 'Desktop access'
    await shot(win, 'off')
    Fake.gate = asyncio.Event()
    win.switch.set_active(True)
    assert access.portal and win.switch.get_active() and not win.switch.get_state()
    assert win.status.get_label() == 'Waiting for permission…' and not win.header.has_css_class('on')
    assert win.detail.get_visible() and 'sharing dialog' in win.detail.get_label()
    assert not any(widget.get_visible() for widget in (win.prompt, win.change, win.leaving))
    await asyncio.sleep(.3)
    await shot(win, 'waiting')
    # Activation also cancels a pending permission request, before the next frame.
    starting = access.starting
    assert win.switch.activate()
    assert not access.portal and not win.switch.get_active() and starting.cancelling()
    assert win.switch.activate()
    Fake.gate.set()
    await until(lambda: access.server)
    assert win.switch.get_state() and socket.exists()
    access.portal.absolute_error = 'Scaled display. Relative motion still works.'
    for devices, action in enumerate(('read text or use controls', 'type', 'click', 'type and click')):
        access.portal.devices = devices
        access.changed()
        sharing = win.sharing.get_label()
        assert ('Relative motion' in sharing) == bool(devices & 2)
        assert f'{window.DESKTOP} is sharing 1 screen for screenshots.' in sharing
        assert f'{action} on any screen' in sharing
        assert ('type' in sharing) == bool(devices & 1)
        assert ('click' in sharing) == bool(devices & 2)
    assert not win.detail.get_visible() and win.leaving.get_visible() and win.header.has_css_class('on')
    assert win.change.get_visible() and not win.change.get_expanded()
    change = win.change.get_child().get_label()
    assert 'Turn off Desktop access above' in change and 'disconnects everyone' in change
    assert f'{window.DESKTOP}’s sharing dialog' in change
    access.portal.absolute_error = window.SCALED
    access.changed()
    assert 'A display is scaled' in win.sharing.get_label()
    access.portal.streams = {}
    access.changed()
    assert 'No screens are shared' in win.sharing.get_label() and 'any screen' in win.sharing.get_label()
    access.portal.streams, access.portal.absolute_error = Fake.streams, ''
    access.changed()
    assert 899 - 5 < access.until - time.time() <= 900
    await asyncio.sleep(.3)
    await shot(win, 'on')
    await agents(win)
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
    scroll = win.body.get_vadjustment()
    scroll.set_value(scroll.get_upper())
    def lock(on): FAKE.emit_signal(None, LOCK_PATH, LOCK, 'ActiveChanged', V('(b)', (on,)))
    def sleep(on): FAKE.emit_signal(None, '/org/freedesktop/login1', LOGIN + '.Manager', 'PrepareForSleep', V('(b)', (on,)))
    lock(True)
    await until(lambda: not access.portal)
    assert not socket.exists() and state.exists() and win.switch.get_active() and not win.switch.get_state()
    assert 'Access resumes automatically' in win.detail.get_label() and 'left' in win.detail.get_label()
    assert win.detail.get_visible() and scroll.get_value() == 0
    # Nothing redraws a paused tooltip, so it must not count down.
    assert time.strftime('%c', time.localtime(deadline)) in item.detail and ' left' not in item.detail, item.detail
    await asyncio.sleep(.3)
    await shot(win, 'locked')
    sleep(True); sleep(False)
    await asyncio.sleep(.1)
    assert not access.portal
    lock(False)
    await until(lambda: access.server)
    assert access.until == deadline and Fake.tokens == [None, None, 'token']
    sleep(True)
    await until(lambda: not access.portal)
    sleep(False)
    await until(lambda: access.server)

    # A lost portal waits for Reconnect, even across a lock.
    held = await connect(id=uuid(1), name='Pi')
    await until(lambda: win.rows)
    access.stop('Desktop service disconnected', keep=True)
    assert not win.agents.get_visible() and not win.rows and not await held[0].read()
    assert win.reconnect.get_visible() and 'automatically' not in win.detail.get_label()
    assert time.strftime('%c', time.localtime(deadline)) in item.detail and ' left' not in item.detail, item.detail
    lock(True); lock(False)
    await asyncio.sleep(.1)
    assert not access.portal
    win.reconnect.emit('clicked')
    await until(lambda: access.server)

    # Unlike set_active(), activation normally animates. Even a countdown render in the
    # same turn must not swallow Off or leave a grant that can resume automatically.
    assert win.switch.activate()
    win.render()
    assert not state.exists() and not socket.exists() and not win.switch.get_active()
    access.stop('Expired')
    for text in win.detail.get_label(), item.detail:
        assert 'Time limit reached' in text and 'Expired' not in text, text
    Fake.refuse = True
    win.duration.set_selected(5)
    win.switch.set_active(True)
    await until(lambda: not access.portal)
    assert win.detail.get_label() == 'Permission declined' and not win.switch.get_active()
    await asyncio.sleep(.3)
    await shot(win, 'refused')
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
    await shot(win, 'unwatched')
    assert access.grant and access.resumes and not access.ready and not access.portal
    for text in win.status.get_label() + win.detail.get_label(), tray.Tray.last.detail:
        assert 'Quit and reopen' in text and 'no lock service' in text and 'automatically' not in text, text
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
    broken = sys.argv[2].startswith('unwatched')
    if broken:
        state.parent.mkdir()
        state.write_text(json.dumps({'until': time.time() + 900, 'token': 'token'}))
    def reply(conn, sender, path, interface, method, args, invocation):
        if method == 'GetActive':
            return (invocation.return_dbus_error('org.example.Failed', 'no lock service') if broken
                    else HELD.append(invocation))
        invocation.return_value(V('(v)', (V('b', False),)) if method == 'Get' else None)
    for path, name, body in ((LOCK_PATH, LOCK, '<method name="GetActive"><arg type="b" direction="out"/></method>'),
            ('/org/freedesktop/login1', PROPS, '<method name="Get"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method>'),
            ('/StatusNotifierWatcher', tray.WATCHER, '<method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>')):
        FAKE.register_object(path, Gio.DBusNodeInfo.new_for_xml(f'<node><interface name="{name}">{body}</interface></node>').interfaces[0], reply, None, None)
    task = asyncio.create_task(app.main())
    if sys.argv[2] == 'quit-starting':
        # Quit must work even when the lock service hasn't answered the startup query.
        await until(lambda: HELD)
        button = window.Window.last.leaving.get_next_sibling()
        assert button.get_label() == 'Quit'
        button.emit('clicked')
        await until(task.done)
        await task
        return
    await asyncio.wait_for(unwatched(task) if broken else drive(task, service), 30)
    assert all(method == 'read' for method in service.calls), service.calls

import gi.events
with asyncio.Runner(loop_factory=lambda: gi.events.GLibEventLoop(GLib.MainContext.default())) as runner:
    runner.run(main())
'''

# GNOME also covers a short screen.
for desktop, case in (('KDE', 'normal'), ('ubuntu:GNOME', 'normal'), ('KDE', 'quit-starting'),
                      ('KDE', 'unwatched'), ('KDE', 'unwatched-off')):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        config = root / 'bus.xml'
        config.write_text(f'''<busconfig><listen>unix:tmpdir={root}</listen>
          <policy context="default"><allow user="*"/><allow own="*"/>
          <allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>''')
        height = 600 if 'GNOME' in desktop else 768
        ready, display = os.pipe()
        server = subprocess.Popen(['Xvfb', '-displayfd', str(display), '-screen', '0', f'1024x{height}x24', '-nolisten', 'tcp'],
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
            if case in ('unwatched-off', 'quit-starting'):
                assert not grant.exists()
            else:
                assert json.loads(grant.read_text())['token'] == 'token'
        finally:
            daemon.terminate()
            server.terminate()
            daemon.wait()
            server.wait()
print('Window and tray OK')
