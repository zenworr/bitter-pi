"""One combined RemoteDesktop and ScreenCast portal session, on private bus connections."""
import asyncio
import os
from pathlib import Path
from uuid import uuid4

from gi.repository import Gio, GLib

from access import Refused
from atspi import Atspi
from bus import DESKTOP, LOCK, LOCK_PATH, PROPS, REMOTE, ROOT, SCREEN, call, pending
from capture import capture
from input import Input

APP = 'io.github.zenworr.BitterComputer'
try:
    VERSION = Path(__file__).with_name('VERSION').read_text().strip()
except FileNotFoundError:
    VERSION = 'development'
DEVICES = {2: 'pointer', 1: 'keyboard'}
V = GLib.Variant


class Portal:
    def __init__(self, access):
        self.access = access
        self.bus = None
        self.devices, self.streams = 0, {}
        self.geometry = uuid4().hex
        self.apps_listed = None  # Whether the desktop's accessibility setting is on, once known.
        self.absolute_error = ''  # Why positions from a capture can't be used, if they can't.
        self.input = Input(self)

    def close(self):
        if self.bus is None or self.bus.is_closed():
            return
        self.input.release()
        # Closing doesn't flush. It does cancel outstanding portal requests.
        try:
            self.bus.flush_sync()
            self.bus.close_sync()
        except GLib.Error:
            pass  # The bus went away first.

    def release(self, client):
        if self.bus is not None and not self.bus.is_closed():
            self.input.release(client)
        if client.atspi:
            client.atspi.close()
            client.atspi = None

    def stop(self, reason, **options):
        if self.access.portal is self:
            self.access.stop(reason, **options)

    async def check(self):
        self.access.check()
        active, = (await call(self.bus, LOCK, LOCK_PATH, LOCK, 'GetActive')).unpack()
        if active:
            self.stop('Locked', keep=True, resume=True)
        self.access.check()

    async def request(self, interface, method, prefix='', args=(), **options):
        token = 'r' + uuid4().hex
        options['handle_token'] = V('s', token)
        path = f'{ROOT}/request/{self.sender}/{token}'
        response = asyncio.get_running_loop().create_future()

        def receive(bus, sender, path, interface, signal, data):
            if not response.done():
                response.set_result(data.unpack())

        sub = self.bus.signal_subscribe(DESKTOP, 'org.freedesktop.portal.Request',
                                        'Response', path, None, 0, receive)
        try:
            result = await call(self.bus, DESKTOP, ROOT, interface, method,
                                V('(' + prefix + 'a{sv})', (*args, options)))
            if result.unpack() != (path,):
                raise RuntimeError(f'{method}: unexpected request path {result}')
            code, values = await response
            if code == 1:
                raise Refused('Permission declined')
            if code:
                raise RuntimeError(f'The desktop could not start sharing ({method}, portal response {code})')
            return values
        finally:
            self.bus.signal_unsubscribe(sub)

    async def start(self, token):
        flags = Gio.DBusConnectionFlags
        bus = self.bus = await pending(Gio.DBusConnection.new_for_address(
            Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION),
            flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None))
        bus.connect('closed', lambda *_: self.stop('Session bus disconnected', keep=True))
        await call(bus, DESKTOP, ROOT, 'org.freedesktop.host.portal.Registry', 'Register',
                   V('(sa{sv})', (APP, {})))
        for service in (LOCK, DESKTOP):
            bus.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
                                 None, service, 0, lambda *args: args[5].unpack()[1] and
                                 self.stop('Desktop service disconnected', keep=True))
        await self.check()
        self.sender = bus.get_unique_name()[1:].replace('.', '_')
        handle = 's' + uuid4().hex
        self.session = f'{ROOT}/session/{self.sender}/{handle}'
        bus.signal_subscribe(DESKTOP, 'org.freedesktop.portal.Session', 'Closed', self.session,
                             None, 0, lambda *_: self.stop('Sharing stopped'))
        session = await self.request(REMOTE, 'CreateSession', session_handle_token=V('s', handle))
        if session['session_handle'] != self.session:
            raise RuntimeError(f'Unexpected session: {session}')
        restore = {'restore_token': V('s', token)} if token else {}
        await self.request(REMOTE, 'SelectDevices', 'o', (self.session,),
                           types=V('u', 3), persist_mode=V('u', 2), **restore)
        modes, = (await call(bus, DESKTOP, ROOT, PROPS, 'Get',
                             V('(ss)', (SCREEN, 'AvailableCursorModes')))).unpack()
        await self.request(SCREEN, 'SelectSources', 'o', (self.session,), types=V('u', 1),
                           multiple=V('b', True), cursor_mode=V('u', 2 if modes & 2 else 1))
        result = await self.request(REMOTE, 'Start', 'os', (self.session, ''))
        self.devices = result.get('devices', 0)
        self.streams = dict(result.get('streams', ()))
        if not self.devices & 3 and not self.streams:
            raise Refused('No screen, pointer or keyboard was shared')
        # Many apps hide from AT-SPI until the user enables this setting. Report it, never change it.
        bus.signal_subscribe(None, PROPS, 'PropertiesChanged', '/org/a11y/bus', 'org.a11y.Status', 0,
                             lambda *args: self.accessibility(args[5].unpack()[1]))
        try:
            self.accessibility(await Atspi.status(bus))
        except GLib.Error:
            pass  # Still unknown.
        return result.get('restore_token')

    def accessibility(self, status):
        listed = status.get('IsEnabled', self.apps_listed)
        if listed != self.apps_listed:
            self.apps_listed = listed
            self.access.changed()

    async def capabilities(self):
        def part(available, reason, **values):
            return {'available': True, **values} if available else {'available': False, 'reason': reason}

        devices = [name for bit, name in DEVICES.items() if self.devices & bit]
        sources = [{'source': node, 'size': properties['size'],
                    **({'position': properties['position']} if 'position' in properties else {})}
                   for node, properties in self.streams.items()]
        absolute_error = self.absolute_error
        if not self.devices & 2:
            absolute_error = 'No pointer was shared'
        elif not sources:
            absolute_error = 'No screen was shared'
        try:
            accessibility = part(True, None, api='at-spi2', **await Atspi.status(self.bus))
        except Exception as error:
            accessibility = part(False, str(error))
        return {'platform': 'linux', 'desktop': os.environ.get('XDG_CURRENT_DESKTOP', ''), 'version': VERSION,
                'capture': part(sources, 'No screen was shared', sources=sources),
                'input': part(devices, 'No pointer or keyboard was shared', devices=devices,
                              absoluteMotion=part(not absolute_error, absolute_error)),
                'accessibility': accessibility}

    async def dispatch(self, client, method, params):
        if method == 'ping':
            return 'connected'
        if method == 'capabilities':
            return await self.capabilities()
        if method == 'capture':
            return await capture(self, client.check, **params)
        if method == 'input':
            return await self.input.dispatch(client, client.check, params)
        if '.' in method:
            if client.atspi is None:
                client.atspi = Atspi(self.bus, client.send, lambda reason: client.abort())
            return await client.atspi.dispatch(method, params, client.check)
        raise ValueError(f'Unknown method: {method}')
