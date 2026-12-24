"""The access switch, using Bitter Browser's artwork and wording."""
from pathlib import Path
import time

from gi.repository import Gdk, GLib, Gtk, Pango

HERE = Path(__file__).resolve().parent
MINUTES = (5, 15, 60, 240, 960, None)
LABELS = ['5 minutes', '15 minutes', '1 hour', '4 hours', '16 hours', 'Indefinitely', 'Custom hours']
NOTICE = ('While access is on, any program that can reach the socket, including over a forwarded connection, '
          'can see and operate your desktop. The screens you share limit pixels, not control. '
          'Content sent to a model can leave this computer and stay in its history.')
CSS = '''
.bitter-header { background: #0c332a; color: #faf9ea; padding: 8px 18px 14px; }
.bitter-header .state { font-weight: 600; }
.bitter-header.on .state { color: #bafb81; }
.bitter-header switch { background: #78918a; }
.bitter-header switch:checked { background: #bafb81; }
.bitter-body { padding: 14px 18px 18px; }
'''


def remaining(until, now):
    seconds = max(0, int(-(-(until - now) // 1)))
    hours, minutes = seconds // 3600, seconds // 60 % 60
    return ' '.join(f'{n}{unit}' for n, unit in ((hours, 'h'), (minutes, 'm')) if n) or f'{seconds}s'


def describe(access, now=None):
    """Return (on, status, detail) from the actual access state.

    Without `now`, show the deadline instead of a countdown. Tooltips aren't redrawn every second.
    """
    portal, until = access.portal, access.until
    if until is None:
        status, rest = 'On until you turn it off', 'No time limit.'
    elif now is None:
        deadline = time.strftime('%c', time.localtime(until))
        status, rest = f'On until {deadline}', f'Ends {deadline}.'
    else:
        left = f'{remaining(until, now)} left'
        status, rest = f'On · {left}', f'{left}.'
    if access.server:
        shared = [f'{len(portal.streams)} screen' + 's' * (len(portal.streams) != 1)] if portal.streams else []
        shared += [name for bit, name in ((2, 'pointer'), (1, 'keyboard')) if portal.devices & bit]
        detail = f'Sharing {", ".join(shared)}.'
        if portal.devices & 2 and portal.absolute_error:
            detail += f' {portal.absolute_error}'
        if not portal.apps_listed:
            detail += (' Couldn’t check whether accessibility is on. If it’s off,' if portal.apps_listed is None
                       else ' Accessibility is off in this desktop, so')
            detail += ' many apps can’t be inspected or operated by name. Capture and input don’t need it.'
        return True, status, detail
    if portal:
        return False, 'Waiting for permission…', 'Choose what to share if your desktop asks.'
    if access.grant:
        reason = access.reason or 'Not connected'
        return False, f'Paused · {reason}', rest + (' Resumes by itself.' if access.resumes and access.ready else '')
    return False, 'Off', '' if access.reason in ('', 'Off') else access.reason


class Window(Gtk.ApplicationWindow):
    def __init__(self, app, access, quit):
        super().__init__(application=app, title='Bitter Computer', resizable=False, default_width=360)
        self.access = access
        self.timer = None
        css = Gtk.CssProvider()
        css.load_from_string(CSS)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        page = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.set_child(page)

        self.header = Gtk.Box(spacing=12, css_classes=['bitter-header'])
        page.append(self.header)
        logo = Gtk.Image.new_from_file(str(HERE / 'icons/128.png'))
        logo.set_pixel_size(48)
        self.header.append(logo)
        text = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, hexpand=True, valign=Gtk.Align.CENTER)
        self.header.append(text)
        text.append(Gtk.Label(label='Desktop access', xalign=0))
        self.status = Gtk.Label(xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, css_classes=['state'])
        text.append(self.status)
        self.switch = Gtk.Switch(valign=Gtk.Align.CENTER)
        self.switch.update_property([Gtk.AccessibleProperty.LABEL], ['Desktop access'])
        self.handler = self.switch.connect('state-set', self.toggled)
        self.header.append(self.switch)

        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, css_classes=['bitter-body'])
        page.append(body)
        self.detail = Gtk.Label(xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, max_width_chars=44)
        self.reconnect = Gtk.Button(label='Reconnect')
        self.reconnect.connect('clicked', lambda *_: access.resume())
        notice = Gtk.Label(label=NOTICE, xalign=0, wrap=True, max_width_chars=44)
        self.options = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self.duration = Gtk.DropDown.new_from_strings(LABELS)
        self.duration.set_selected(1)
        self.hours = Gtk.SpinButton.new_with_range(0.001, 87600, 0.5)
        self.hours.set_digits(3)
        self.hours.set_value(1.5)
        self.hours.set_visible(False)
        self.hours.update_property([Gtk.AccessibleProperty.LABEL], ['Hours'])
        self.duration.connect('notify::selected',
                              lambda *_: self.hours.set_visible(self.duration.get_selected() == len(MINUTES)))
        label = Gtk.Label(label='Allow access for', xalign=0, mnemonic_widget=self.duration)
        for widget in (label, self.duration, self.hours):
            self.options.append(widget)
        leave = Gtk.Button(label='Quit', halign=Gtk.Align.END)
        leave.connect('clicked', lambda *_: quit())
        for widget in (self.detail, self.reconnect, notice, self.options, leave):
            body.append(widget)
        # Count down only while somebody can see it.
        self.connect('map', lambda *_: self.render())
        self.connect('unmap', lambda *_: self.render())

    def toggled(self, switch, wanted):
        access = self.access
        if not wanted:
            access.stop('Off')
        elif not access.portal and not access.grant:
            option = self.duration.get_selected()
            self.hours.update()
            minutes = self.hours.get_value() * 60 if option == len(MINUTES) else MINUTES[option]
            access.enable(None if minutes is None else time.time() + minutes * 60)
        self.render()
        return True  # The switch shows the actual state, set in render().

    def render(self):
        on, status, detail = describe(self.access, time.time())
        requested = bool(self.access.portal or self.access.grant)
        self.status.set_label(status)
        self.detail.set_label(detail)
        self.detail.set_visible(bool(detail))
        (self.header.add_css_class if on else self.header.remove_css_class)('on')
        with self.switch.handler_block(self.handler):
            self.switch.set_active(requested)
            self.switch.set_state(on)
        self.switch.set_sensitive(self.access.ready or requested)
        self.options.set_visible(self.access.ready and not requested)
        self.reconnect.set_visible(bool(self.access.grant and not self.access.portal and not self.access.resumes and self.access.ready))
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = None
        if self.get_mapped() and requested and self.access.until is not None:
            self.timer = GLib.timeout_add(1000, self.tick)

    def tick(self):
        self.timer = None
        self.render()
        return GLib.SOURCE_REMOVE
