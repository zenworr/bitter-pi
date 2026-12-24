"""D-Bus calls on the GLib asyncio loop."""
import asyncio

DESKTOP = 'org.freedesktop.portal.Desktop'
ROOT = '/org/freedesktop/portal/desktop'
REMOTE = 'org.freedesktop.portal.RemoteDesktop'
SCREEN = 'org.freedesktop.portal.ScreenCast'
LOCK = 'org.freedesktop.ScreenSaver'
LOGIN = 'org.freedesktop.login1'
PROPS = 'org.freedesktop.DBus.Properties'


class Failure(Exception):
    """An error whose extra fields are returned to the client with the message."""

    def __init__(self, message, **data):
        super().__init__(message)
        self.data = data


def pending(operation):
    # Task.cancel(msg) cannot cancel PyGObject 3.50's no-argument Async.cancel().
    future = asyncio.get_running_loop().create_future()

    def finish(done):
        error = done.exception()
        if future.cancelled():
            return
        if error:
            future.set_exception(error)
        else:
            future.set_result(done.result())

    operation.add_done_callback(finish)
    future.add_done_callback(lambda f: operation.cancel() if f.cancelled() else None)
    return future


def call(bus, name, path, interface, method, args=None):
    return pending(bus.call(name, path, interface, method, args, None, 0, -1))
