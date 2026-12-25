"""Suspend for lock, sleep and display changes. Resume a saved grant afterwards."""
from gi.repository import Gdk, Gio, GLib

from bus import GNOME, LOCK, LOCK_PATH, LOGIN, PROPS, call


SCALED = 'GNOME misplaces absolute pointer positions on scaled displays. Relative motion still works.'


def absolute_error():
    # Mutter divides portal positions by the monitor scale, then rejects the ones that would correct for it.
    if GNOME and any(monitor.get_scale() != 1 for monitor in Gdk.Display.get_default().get_monitors()):
        return SCALED
    return ''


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
        # These also fail if nobody would send the signals.
        # Keep the lock state now. A signal may change it during the next call.
        self.locked, = (await call(bus, LOCK, LOCK_PATH, LOCK, 'GetActive')).unpack()
        asleep, = (await call(system, LOGIN, '/org/freedesktop/login1', PROPS, 'Get',
                              GLib.Variant('(ss)', (LOGIN + '.Manager', 'PreparingForSleep')))).unpack()
        self.access.ready = True
        self.update(asleep=asleep)

    def update(self, locked=None, asleep=None):
        self.locked = self.locked if locked is None else locked
        self.asleep = self.asleep if asleep is None else asleep
        if (self.locked or self.asleep) and self.access.portal:
            self.access.stop('Locked' if self.locked else 'Computer went to sleep', keep=True, resume=True)
        else:
            self.resume()

    def resume(self):
        # KDE refuses to share with no monitor, and a failed attempt would wait for the user.
        if not self.locked and not self.asleep and self.monitors and not self.settle and self.access.resumes:
            self.access.resume()

    def settled(self):
        self.settle = None
        self.resume()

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
            self.access.stop('Display changed', keep=True, resume=True)
        # One hotplug arrives as several notifications.
        loop = self.access.loop
        if self.settle:
            self.settle.cancel()
        self.settle = loop.call_later(1, self.settled)
