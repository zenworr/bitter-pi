"""Suspend for lock, sleep and display changes. Resume a saved grant afterwards."""
from gi.repository import Gdk, Gio

from bus import LOCK, LOGIN, call


class Desktop:
    def __init__(self, access):
        self.access = access
        self.locked = self.asleep = True
        self.settle = None

    async def start(self):
        bus, system = Gio.bus_get_sync(Gio.BusType.SESSION), Gio.bus_get_sync(Gio.BusType.SYSTEM)
        self.system = system  # Gio's shared connection closes with its last reference.
        bus.signal_subscribe(LOCK, LOCK, 'ActiveChanged', None, None, 0,
                             lambda *args: self.update(locked=args[5].unpack()[0]))
        system.signal_subscribe(LOGIN, LOGIN + '.Manager', 'PrepareForSleep', None, None, 0,
                                lambda *args: self.update(asleep=args[5].unpack()[0]))
        monitors = Gdk.Display.get_default().get_monitors()
        monitors.connect('items-changed', self.watch)
        self.watch(monitors)
        locked, = (await call(bus, LOCK, '/ScreenSaver', LOCK, 'GetActive')).unpack()
        self.update(locked=locked, asleep=False)

    def update(self, locked=None, asleep=None):
        self.locked = self.locked if locked is None else locked
        self.asleep = self.asleep if asleep is None else asleep
        if (self.locked or self.asleep) and self.access.portal:
            self.access.stop('Locked' if self.locked else 'Sleep', keep=True)
        else:
            self.resume()

    def resume(self):
        # Without a token KDE would ask again, so leave that to the Reconnect button.
        if not self.locked and not self.asleep and self.access.grant and self.access.grant['token']:
            self.access.resume()

    def watch(self, monitors, *_):
        self.monitors = list(monitors)
        for monitor in self.monitors:
            if not getattr(monitor, 'watched', False):
                monitor.watched = True
                monitor.connect('notify::geometry', self.changed)
                monitor.connect('notify::scale', self.changed)
        self.changed()

    def layout(self):
        return [(m.get_connector(), m.get_scale(), *(getattr(m.get_geometry(), k) for k in ('x', 'y', 'width', 'height')))
                for m in self.monitors]

    def changed(self, *_):
        layout, previous = self.layout(), getattr(self, 'previous', None)
        self.previous = layout
        if previous is None or layout == previous:
            return
        if self.access.portal:
            self.access.stop('Display changed', keep=True)
        # One hotplug arrives as several notifications.
        loop = self.access.loop
        if self.settle:
            self.settle.cancel()
        self.settle = loop.call_later(1, self.resume)
