"""What the system lacks. Runs before the app does, so it can't assume a recent Python or any package."""
import json
import sys


def gstreamer():
    import gi
    for namespace in ('Gst', 'GstVideo'):
        try:
            gi.require_version(namespace, '1.0')
        except ValueError:
            return ['GStreamer introspection data (' + namespace + ' 1.0)']
    from gi.repository import Gst
    Gst.init(None)
    return ['GStreamer element ' + name for name in ('pipewiresrc', 'videoconvert', 'appsink')
            if not Gst.ElementFactory.find(name)]


def packages():
    """Return (missing, outdated)."""
    if sys.version_info < (3, 13):
        return [], ['Python 3.13 or later (/usr/bin/python3 is %d.%d)' % sys.version_info[:2]]
    try:
        import gi
    except ImportError:
        return ['PyGObject for /usr/bin/python3'], []
    if gi.version_info < (3, 50):
        return [], ['PyGObject 3.50 or later (found %s)' % gi.__version__]
    missing, outdated = gstreamer(), []
    try:
        for namespace, version in (('GdkPixbuf', '2.0'), ('Gdk', '4.0'), ('Gtk', '4.0')):
            gi.require_version(namespace, version)
    except ValueError:
        return missing + ['GTK 4 introspection data (%s %s)' % (namespace, version)], outdated
    from gi.repository import Gtk
    found = Gtk.get_major_version(), Gtk.get_minor_version()
    if found < (4, 14):
        outdated.append('GTK 4.14 or later (found %d.%d)' % found)
    return missing, outdated


if __name__ == '__main__':
    missing, outdated = packages()
    json.dump({'missing': missing, 'outdated': outdated}, sys.stdout)
