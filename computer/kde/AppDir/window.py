"""The access switch, using Bitter Browser's artwork and wording."""
import asyncio
from pathlib import Path
import time

from gi.repository import Gdk, GLib, Gtk, Pango

from atspi import Atspi
from bus import PROPS, call

HERE = Path(__file__).resolve().parent
MINUTES = (5, 15, 60, 240, 960, None)
LABELS = ['5 minutes', '15 minutes', '1 hour', '4 hours', '16 hours', 'Indefinitely', 'Custom hours']
NOTICE = ('While access is on, any program that can reach the socket, including over a forwarded connection, '
          'can see and operate your desktop. The screens you share limit pixels, not control. '
          'Content sent to a model can leave this computer and stay in its history.')
CSS = '''
.bitter-header { background: #0c332a; color: #faf9ea; padding: 5px 18px 13px 3px; }
.bitter-brand { background: url("BRAND_URI") no-repeat left center; background-size: 182px 55px; }
.bitter-header .state { font-variant-numeric: tabular-nums; }
.bitter-header.on .state { color: #bafb81; }
.bitter-header switch { min-width: 38px; min-height: 20px; padding: 3px; border: 0; border-radius: 20px;
                        background: #78918a; box-shadow: none; }
.bitter-header switch slider { min-width: 20px; min-height: 20px; margin: 0; border: 0; border-radius: 50%;
                               background: white; box-shadow: none; }
.bitter-header switch:checked { background: #bafb81; }
.bitter-header switch:checked slider { background: #0c332a; }
.bitter-header switch image { opacity: 0; }
.bitter-header switch:focus-visible { outline: 2px solid #bafb81; outline-offset: 3px; }
.bitter-title { font-weight: 600; }
.bitter-body { background: #12241e; color: #faf9ea; padding: 14px 18px 18px; }
.bitter-body label { line-height: 1.35; }
.bitter-body button, .bitter-body spinbutton { background: #19382e; color: #faf9ea; border: 1px solid #557268;
                                             border-radius: 6px; box-shadow: none; text-shadow: none; }
.bitter-body button:hover { background: #255142; }
.bitter-body button:active { background: #0c332a; }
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
        return True, status, detail
    if portal:
        return False, 'Waiting for permission…', 'Choose what to share if your desktop asks.'
    if access.grant:
        reason = access.reason or 'Not connected'
        return False, f'Paused · {reason}', rest + (' Resumes by itself.' if access.resumes and access.ready else '')
    return False, 'Off', '' if access.reason in ('', 'Off') else access.reason


class Window(Gtk.ApplicationWindow):
    def __init__(self, app, access, quit):
        super().__init__(application=app, title='Bitter Computer', resizable=False, default_width=328)
        self.access = access
        self.timer = None
        css = Gtk.CssProvider()
        css.load_from_string(CSS.replace('BRAND_URI', (HERE / 'bitter-pi.svg').as_uri()))
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        page = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.set_child(page)

        self.header = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4, css_classes=['bitter-header'])
        page.append(self.header)
        top = Gtk.Box(height_request=55, css_classes=['bitter-brand'])
        self.header.append(top)
        self.switch = Gtk.Switch(valign=Gtk.Align.CENTER, halign=Gtk.Align.END, hexpand=True)
        self.switch.update_property([Gtk.AccessibleProperty.LABEL], ['Desktop access'])
        self.handler = self.switch.connect('state-set', self.toggled)
        top.append(self.switch)
        line = Gtk.Box(spacing=4, margin_start=15)
        self.header.append(line)
        line.append(Gtk.Label(label='Desktop access:', valign=Gtk.Align.START, css_classes=['bitter-title']))
        self.status = Gtk.Label(xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, css_classes=['state'])
        line.append(self.status)

        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, css_classes=['bitter-body'])
        page.append(body)
        self.detail = Gtk.Label(xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, max_width_chars=44)
        self.reconnect = Gtk.Button(label='Reconnect')
        self.reconnect.connect('clicked', lambda *_: access.resume())
        # Desktop-wide AT-SPI is independent of the screen share. Only a local button requests a change.
        self.bus = app.get_dbus_connection()
        self.a11y = Gtk.Label(xalign=0, wrap=True, max_width_chars=44)
        self.enable = Gtk.Button(visible=False)
        self.enable.connect('clicked', lambda *_: self.check_accessibility(enable=self.listed is False))
        self.listed = self.checking = None
        self.bus.signal_subscribe('org.a11y.Bus', PROPS, 'PropertiesChanged', '/org/a11y/bus', 'org.a11y.Status',
                                  0, lambda *_: self.check_accessibility())
        self.connect('map', lambda *_: self.check_accessibility())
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
        label = Gtk.Label(label='Allow access for', xalign=0, mnemonic_widget=self.duration, css_classes=['bitter-title'])
        for widget in (label, self.duration, self.hours):
            self.options.append(widget)
        leave = Gtk.Button(label='Quit', halign=Gtk.Align.END)
        leave.connect('clicked', lambda *_: quit())
        for widget in (self.detail, self.reconnect, self.a11y, self.enable, notice, self.options, leave):
            body.append(widget)
        # Count down only while somebody can see it.
        self.connect('map', lambda *_: self.render())
        self.connect('unmap', lambda *_: self.render())

    def check_accessibility(self, enable=False):
        if not self.checking or self.checking.done():
            self.enable.set_sensitive(False)
            self.checking = asyncio.create_task(self.accessibility(enable))

    async def accessibility(self, enable):
        try:
            if enable:
                await call(self.bus, 'org.a11y.Bus', '/org/a11y/bus', PROPS, 'Set', GLib.Variant(
                    '(ssv)', ('org.a11y.Status', 'IsEnabled', GLib.Variant('b', True))))
            self.listed = (await Atspi.status(self.bus)).get('IsEnabled')
        except GLib.Error:
            self.listed = None
        if self.listed:
            message = 'Accessibility is on.'
        elif self.listed is False:
            message = ('Couldn’t enable accessibility. ' if enable else '') + (
                'Accessibility is off. Let apps expose controls by name across your desktop. '
                'This stays on after sharing stops.')
        else:
            message = ('Couldn’t check accessibility. Check your desktop’s Accessibility settings, '
                       'then try again. Screen capture and input still work independently.')
        self.a11y.set_label(message)
        self.enable.set_label('Enable accessibility' if self.listed is False else 'Check again')
        self.enable.set_visible(not self.listed)
        self.enable.set_sensitive(True)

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
