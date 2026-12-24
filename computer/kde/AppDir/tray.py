"""A StatusNotifierItem that opens the window. The desktop draws it if it has a tray."""
from pathlib import Path

from gi.repository import GdkPixbuf, Gio, GLib

WATCHER = 'org.kde.StatusNotifierWatcher'
ITEM = 'org.kde.StatusNotifierItem'
PATH = '/StatusNotifierItem'
ICONS = Path(__file__).resolve().parent / 'icons'
XML = f'''<node><interface name="{ITEM}">
  <property name="Category" type="s" access="read"/><property name="Id" type="s" access="read"/>
  <property name="Title" type="s" access="read"/><property name="Status" type="s" access="read"/>
  <property name="IconName" type="s" access="read"/><property name="IconPixmap" type="a(iiay)" access="read"/>
  <property name="ToolTip" type="(sa(iiay)ss)" access="read"/><property name="ItemIsMenu" type="b" access="read"/>
  <method name="Activate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="SecondaryActivate"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="ContextMenu"><arg type="i" direction="in"/><arg type="i" direction="in"/></method>
  <method name="Scroll"><arg type="i" direction="in"/><arg type="s" direction="in"/></method>
  <signal name="NewIcon"/><signal name="NewToolTip"/>
</interface></node>'''


def pixmap(path):
    """StatusNotifierItem wants ARGB bytes. GdkPixbuf has RGBA rows that may be padded."""
    image = GdkPixbuf.Pixbuf.new_from_file(str(path)).add_alpha(False, 0, 0, 0)
    width, height, stride = image.get_width(), image.get_height(), image.get_rowstride()
    pixels = image.get_pixels()
    rgba = b''.join(pixels[y * stride:y * stride + width * 4] for y in range(height))
    argb = bytearray(len(rgba))
    for source, target in ((3, 0), (0, 1), (1, 2), (2, 3)):
        argb[target::4] = rgba[source::4]
    return width, height, bytes(argb)


class Tray:
    def __init__(self, bus, title, activate):
        self.bus, self.title, self.activate = bus, title, activate
        self.visible = False
        self.icons = {on: [pixmap(ICONS / f'{"on" if on else "off"}-{size}.png') for size in (16, 24, 32, 48)]
                      for on in (False, True)}
        self.on, self.detail = False, ''
        bus.register_object(PATH, Gio.DBusNodeInfo.new_for_xml(XML).interfaces[0], self.invoke, self.get, None)
        # The watcher restarts with Plasma's panel, so register each time it appears.
        Gio.bus_watch_name_on_connection(bus, WATCHER, 0, self.appeared, self.vanished)

    def appeared(self, bus, name, owner):
        def registered(bus, result):
            try:
                bus.call_finish(result)
                self.visible = True
            except GLib.Error:
                self.visible = False

        bus.call(WATCHER, '/StatusNotifierWatcher', WATCHER, 'RegisterStatusNotifierItem',
                 GLib.Variant('(s)', (bus.get_unique_name(),)), None, 0, -1, None, registered)

    def vanished(self, *_):
        self.visible = False

    def invoke(self, bus, sender, path, interface, method, args, invocation):
        invocation.return_value(None)
        if method in ('Activate', 'ContextMenu'):
            self.activate()

    def get(self, bus, sender, path, interface, name):
        return {
            'Category': lambda: GLib.Variant('s', 'SystemServices'), 'Id': lambda: GLib.Variant('s', 'bitter-computer'),
            'Title': lambda: GLib.Variant('s', self.title), 'Status': lambda: GLib.Variant('s', 'Active'),
            'IconName': lambda: GLib.Variant('s', ''), 'ItemIsMenu': lambda: GLib.Variant('b', False),
            'IconPixmap': lambda: GLib.Variant('a(iiay)', self.icons[self.on]),
            'ToolTip': lambda: GLib.Variant('(sa(iiay)ss)', ('', [], self.title, self.detail)),
        }[name]()

    def update(self, on, detail):
        if on != self.on:
            self.on = on
            self.bus.emit_signal(None, PATH, ITEM, 'NewIcon', None)
        if detail != self.detail:
            self.detail = detail
            self.bus.emit_signal(None, PATH, ITEM, 'NewToolTip', None)
