"""Bitter Computer. Nothing connects until the user turns access on at the desktop."""
import asyncio
import fcntl
import os
from pathlib import Path
import signal

import gi
import gi.events

for namespace, version in (('Gtk', '4.0'), ('Gdk', '4.0'), ('GdkPixbuf', '2.0')):
    gi.require_version(namespace, version)
from gi.repository import Gio, GLib, Gtk

from access import Access
from check import gstreamer
from desktop import Desktop, absolute_error
from portal import APP, Portal
from tray import Tray
from window import Window, describe

HERE = Path(__file__).resolve().parent


def register():
    """Portals and taskbars identify an app by an installed desktop entry with its ID."""
    command = os.environ.get('APPIMAGE') or str(HERE / 'AppRun')
    data = Path(GLib.get_user_data_dir())
    icon = data / f'icons/hicolor/128x128/apps/{APP}.png'
    entry = data / f'applications/{APP}.desktop'
    quoted = ''.join('\\' + c if c in '"`$\\' else '%%' if c == '%' else c for c in command)
    text = (HERE / f'{APP}.desktop').read_text().replace('Exec=AppRun', 'Exec="' + quoted.replace('\\', '\\\\') + '"')
    # A running Plasma can miss an icon folder created after it started, so give the full path.
    text = text.replace(f'\nIcon={APP}', '\nIcon=' + str(icon).replace('\\', '\\\\'))
    for path, content in ((icon, (HERE / 'icons/128.png').read_bytes()), (entry, text.encode())):
        if not path.exists() or path.read_bytes() != content:
            path.parent.mkdir(parents=True, exist_ok=True)
            partial = path.with_name(f'.{path.name}.new')
            partial.write_bytes(content)
            partial.replace(path)


class Registered(Portal):
    async def start(self, token):
        # Raised here, a missing package is explained in the window.
        if missing := gstreamer():
            raise RuntimeError(f'Missing {", ".join(missing)}. Install what’s missing on this computer, then quit and reopen Bitter Computer.')
        register()
        self.absolute_error = absolute_error()
        return await super().start(token)


async def main():
    os.umask(0o077)
    app = Gtk.Application(application_id=APP)
    app.register(None)
    if app.get_is_remote():
        app.activate()
        Gio.Application.get_dbus_connection(app).flush_sync()
        return
    runtime = Path(os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}') / 'bitter-computer'
    runtime.mkdir(mode=0o700, exist_ok=True)
    lock = (runtime / 'lock').open('w')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    state = Path(GLib.get_user_state_dir()) / 'bitter-computer'
    state.mkdir(parents=True, exist_ok=True)
    try:
        register()  # KDE looks up the taskbar icon when the window opens.
    except (OSError, UnicodeError):
        pass  # Turning on access tries again and shows the error.
    # Quit must also interrupt startup if a lock or sleep query is stuck.
    quit = asyncio.current_task().cancel
    window = tray = None

    def changed():
        if window:
            window.render()
        if tray:
            on, status, detail = describe(access)
            tray.update(on, ' '.join(filter(None, (status, detail))))

    access = Access(runtime / 'control.sock', state / 'grant', changed, Registered)
    Gtk.Window.set_default_icon_name(APP)
    window = Window(app, access, quit)
    tray = Tray(app.get_dbus_connection(), 'Bitter Computer', window.present)

    def close(*_):
        if not tray.visible:
            quit()
        window.set_visible(False)
        return True

    window.connect('close-request', close)
    app.connect('activate', lambda *_: window.present())
    window.present()
    print('open', flush=True)  # Setup waits for this.
    loop = asyncio.get_running_loop()
    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        loop.add_signal_handler(number, quit)
    try:
        try:
            await Desktop(access).start()
        except GLib.Error as error:
            failure = ('Desktop access is unavailable because Bitter Computer can’t watch for locking and sleep. '
                       f'Quit and reopen the app to try again. {error.message}')
            access.reason = ' '.join(filter(None, (access.reason, failure)))
        changed()
        await loop.create_future()  # Wait for Quit.
    except asyncio.CancelledError:
        pass
    finally:
        access.stop('Quit', keep=True)


def run():
    with asyncio.Runner(loop_factory=lambda: gi.events.GLibEventLoop(GLib.MainContext.default())) as runner:
        runner.run(main())
