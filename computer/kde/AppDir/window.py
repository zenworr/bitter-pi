"""The access switch, using Bitter Browser's artwork and wording."""
import asyncio
import os
from pathlib import Path
import time

from gi.repository import Gdk, GLib, Gtk, Pango

from atspi import Atspi
from bus import GNOME, PROPS, call
from desktop import SCALED

HERE = Path(__file__).resolve().parent
MINUTES = (5, 15, 60, 240, 960, None)
LABELS = ['5 minutes', '15 minutes', '1 hour', '4 hours', '16 hours', 'Indefinitely', 'Custom hours']
DESKTOP = 'GNOME' if GNOME else 'KDE' if 'KDE' in os.environ.get('XDG_CURRENT_DESKTOP', '').split(':') else 'your desktop'
PRIVACY = ('Programs under your account can use these permissions. If you forward access over SSH, programs in the remote account can too.',
           'Pi can send screenshots and app text to your AI provider. They may stay in chat history.')
CSS = '''
.bitter-header { background: #0c332a; color: #faf9ea; padding: 5px 18px 13px 3px; }
.bitter-brand { background: url("BRAND_URI") no-repeat left center; background-size: 182px 55px; }
.bitter-title { font-size: 11.25pt; font-weight: 600; }
.bitter-header .state { font-size: 9.75pt; line-height: 13.5pt; font-variant-numeric: tabular-nums; }
.bitter-header.on .state { color: #bafb81; }
.bitter-header switch { min-width: 38px; min-height: 20px; padding: 3px 2px; border: 0; border-radius: 20px;
                        background: #78918a; box-shadow: none; }
.bitter-header switch slider { min-width: 20px; min-height: 20px; margin: 0; border: 0; border-radius: 50%;
                               background: white; box-shadow: none; }
.bitter-header switch:checked { background: #bafb81; }
.bitter-header switch:checked slider { background: #0c332a; }
.bitter-header switch image { opacity: 0; }
.bitter-header switch:focus-visible { outline: 2px solid #bafb81; outline-offset: 3px; }
.bitter-scroll { background: #12241e; }
.bitter-scroll > scrollbar { background: #12241e; border: 0; }
.bitter-scroll > scrollbar slider { background: #78918a; min-width: 5px; border: 3px solid #12241e; }
.bitter-header:focus-visible { outline: 2px solid #bafb81; outline-offset: -3px; }
.bitter-body button:focus-visible, .bitter-body spinbutton:focus-within { outline: 2px solid #bafb81; outline-offset: 2px; }
.bitter-body { background: #12241e; color: #faf9ea; padding: 14px 18px; }
.bitter-body label { line-height: 1.35; }
.bitter-body .text { font-size: 9.75pt; line-height: 13.5pt; }
.bitter-body .muted { color: #afc5bb; font-size: 9pt; line-height: 12pt; }
.bitter-body .heading { font-size: 10.5pt; font-weight: 600; }
.bitter-section { border-top: 1px solid #355047; padding-top: 10px; }
.bitter-section expander-widget title { color: #bafb81; }
.bitter-section expander-widget:focus:focus-visible > box > title { outline: 2px solid #bafb81; outline-offset: 2px; }
.bitter-section button { min-height: 0; padding: 3px 10px; }
.bitter-body button, .bitter-body spinbutton { background: #19382e; color: #faf9ea; border: 1px solid #557268;
                                             border-radius: 6px; box-shadow: none; text-shadow: none; }
.bitter-body button:hover { background: #255142; }
.bitter-body button:active { background: #0c332a; }
.bitter-agents .heading { margin-bottom: 8px; }
.bitter-agents:focus:focus-visible { outline: 2px solid #bafb81; outline-offset: 4px; }
.bitter-agents .footer { color: #afc5bb; font-size: 9pt; margin-top: 8px; }
.bitter-agent { border-top: 1px solid #355047; padding: 8px 0; }
.bitter-agent label { font-size: 9.75pt; line-height: 12.75pt; }
.bitter-agent .identity { font-weight: 600; }
.bitter-agent .age { color: #afc5bb; font-variant-numeric: tabular-nums; }
.bitter-agent .meta { color: #afc5bb; font-size: 9pt; line-height: 12pt; }
.bitter-agent .dot { min-width: 6px; min-height: 6px; border: 1px solid #9db5ac; border-radius: 50%; }
.bitter-agent.active .dot { background: #bafb81; border-color: #bafb81; }
.bitter-agent button { min-width: 0; min-height: 0; padding: 0 3px; border: 0; background: none; color: #bafb81; }
.bitter-agent button label { font-size: 9pt; font-weight: 600; }
.bitter-agent button:hover { background: #255142; }
.bitter-agent button:focus-visible { outline: 1px solid #bafb81; outline-offset: -1px; }
'''


def remaining(until, now):
    seconds = max(0, int(-(-(until - now) // 1)))
    hours, minutes = seconds // 3600, seconds // 60 % 60
    return ' '.join(f'{n}{unit}' for n, unit in ((hours, 'h'), (minutes, 'm')) if n) or f'{seconds}s'


def ago(seconds):
    seconds = int(seconds)
    if seconds < 2:
        return 'now'
    size, unit = next(pair for pair in ((3600, 'h'), (60, 'm'), (1, 's')) if seconds >= pair[0])
    return f'{seconds // size}{unit} ago'


def text(label=''):
    return Gtk.Label(label=label, xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, max_width_chars=44,
                     css_classes=['text'])


def section(title, *children):
    """Group controls and text under a heading."""
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, accessible_role=Gtk.AccessibleRole.GROUP,
                  css_classes=['bitter-section'])
    heading = Gtk.Label(label=title, xalign=0, wrap=True, css_classes=['heading'])
    box.update_relation([Gtk.AccessibleRelation.LABELLED_BY], [Gtk.AccessibleList.new_from_list([heading])])
    for widget in (heading, *children):
        box.append(widget)
    return box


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
        count = len(portal.streams)
        desktop = 'Your desktop' if DESKTOP == 'your desktop' else DESKTOP
        screens = (f'{desktop} is sharing {count} screen' + 's' * (count != 1) + ' for screenshots.'
                   if count else 'No screens are shared for screenshots.')
        action = ('may still read text or use controls', 'can type', 'can click', 'can type and click')
        detail = f'{screens}\nAgents {action[portal.devices & 3]} on any screen.'
        if portal.devices & 2 and portal.absolute_error:
            detail += ('\nA display is scaled, so agents can move the pointer by a distance, not to a set position on any screen.'
                       if portal.absolute_error == SCALED else f'\n{portal.absolute_error}')
        return True, status, detail
    if portal:
        return False, 'Waiting for permission…', f'If {DESKTOP} opens a sharing dialog, choose what to share there.'
    if access.grant:
        reason = access.reason or 'Not connected'
        return False, f'Paused · {reason}', rest + (' Access resumes automatically.' if access.resumes and access.ready else '')
    if access.reason == 'Expired':
        return False, 'Off', 'Time limit reached. Turn on Desktop access to share again.'
    return False, 'Off', '' if access.reason in ('', 'Off') else access.reason.replace('Expired.', 'Time limit reached.', 1)


class Agent(Gtk.Grid):
    """One connected agent. Names come from clients, so they are only ever shown as plain text."""

    def __init__(self, row, disconnect):
        super().__init__(column_spacing=8, css_classes=['bitter-agent'])
        self.row = row
        identity = ' · '.join(filter(None, (row.name, row.project)))
        # A width of one character lets long text shrink instead of widening the window.
        text = {'xalign': 0, 'hexpand': True, 'ellipsize': Pango.EllipsizeMode.END,
                'single_line_mode': True, 'max_width_chars': 1}
        self.count = None
        self.identity = Gtk.Label(label=identity, **text, css_classes=['identity'], has_tooltip=True)
        # Setting tooltip text on every counter change makes GTK recheck the pointer for every row.
        self.identity.connect('query-tooltip', lambda widget, x, y, keyboard, tip: tip.set_text(row.tooltip) or True)
        self.action = Gtk.Label(**text)
        self.age = Gtk.Label(xalign=1, css_classes=['age'])
        # A long host must not hide the count after it.
        self.meta = Gtk.Label(**{**text, 'ellipsize': Pango.EllipsizeMode.MIDDLE}, css_classes=['meta'])
        self.button = Gtk.Button(label='Disconnect')
        self.button.update_property([Gtk.AccessibleProperty.LABEL], [f'Disconnect {identity}'])
        self.button.connect('clicked', lambda *_: disconnect(row))
        self.attach(Gtk.Box(valign=Gtk.Align.CENTER, css_classes=['dot']), 0, 0, 1, 1)
        self.attach(self.identity, 1, 0, 1, 1)
        self.attach(self.button, 2, 0, 1, 1)
        self.attach(self.action, 1, 1, 1, 1)
        self.attach(self.age, 2, 1, 1, 1)
        self.attach(self.meta, 1, 2, 2, 1)

    def update(self, now):
        row = self.row
        age = 0 if row.pending else now - row.last
        action = row.action if age < 2 else ''
        if not action and row.holding:
            action, age = 'Key or button held', 0
        (self.add_css_class if action else self.remove_css_class)('active')
        self.action.set_label(action or ('Listening' if row.listening else 'Idle'))
        self.age.set_label(ago(age))
        if self.count != row.operations:
            self.count = row.operations
            self.button.update_property([Gtk.AccessibleProperty.DESCRIPTION], [row.tooltip])
            actions = f'{self.count} request' + 's' * (self.count != 1)
            self.meta.set_label(' · '.join(filter(None, (row.host, actions))))


class Window(Gtk.ApplicationWindow):
    def __init__(self, app, access, quit):
        super().__init__(application=app, title='Bitter Computer', resizable=False, default_width=328)
        self.access = access
        self.io = GLib.main_current_source()  # Constructed by app.main on the GLib asyncio loop.
        self.timer = self.refreshing = self.shown = None
        css = Gtk.CssProvider()
        css.load_from_string(CSS.replace('BRAND_URI', (HERE / 'bitter-pi.svg').as_uri()))
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        page = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.set_child(page)

        self.header = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, focusable=True,
                              accessible_role=Gtk.AccessibleRole.GROUP, css_classes=['bitter-header'])
        self.header.update_property([Gtk.AccessibleProperty.LABEL], ['Bitter Computer'])
        page.append(self.header)
        # Until the lock watcher is ready, GTK would otherwise give initial focus to Quit.
        self.set_focus(self.header)
        self.header.append(Gtk.Box(height_request=55, css_classes=['bitter-brand']))
        # GtkSwitch waits for its animation before emitting state-set. A countdown update
        # can cancel it, and busy clients can starve the frame clock. Off must work immediately.
        self.get_settings().set_property('gtk-enable-animations', False)  # Only in this app.
        self.switch = Gtk.Switch(valign=Gtk.Align.CENTER)
        self.switch.update_property([Gtk.AccessibleProperty.LABEL], ['Desktop access'])
        self.handler = self.switch.connect('state-set', self.toggled)
        line = Gtk.Box(spacing=8, height_request=26, margin_top=4, margin_start=15)
        line.append(Gtk.Label(label='Desktop access', xalign=0, hexpand=True, wrap=True, mnemonic_widget=self.switch,
                              css_classes=['bitter-title']))
        line.append(self.switch)
        self.header.append(line)
        self.status = Gtk.Label(xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, margin_start=15,
                                css_classes=['state'])
        self.switch.update_relation([Gtk.AccessibleRelation.DESCRIBED_BY], [Gtk.AccessibleList.new_from_list([self.status])])
        self.header.append(self.status)

        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10, css_classes=['bitter-body'])
        # On short screens the body scrolls, so the switch stays in view.
        self.body = Gtk.ScrolledWindow(child=body, hscrollbar_policy=Gtk.PolicyType.NEVER, overlay_scrolling=False,
                                       propagate_natural_height=True, css_classes=['bitter-scroll'])
        # The default policy would shrink the agent list to its minimum height when the body overflows.
        self.body.get_child().set_vscroll_policy(Gtk.ScrollablePolicy.NATURAL)
        page.append(self.body)
        self.agents = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, focusable=True,
                              accessible_role=Gtk.AccessibleRole.GROUP, css_classes=['bitter-agents'])
        self.heading = Gtk.Label(xalign=0, css_classes=['heading'])
        self.agents.update_relation([Gtk.AccessibleRelation.LABELLED_BY], [Gtk.AccessibleList.new_from_list([self.heading])])
        self.rows = {}
        self.list = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.scroller = Gtk.ScrolledWindow(child=self.list, hscrollbar_policy=Gtk.PolicyType.NEVER,
                                           propagate_natural_height=True, overlay_scrolling=False,
                                           css_classes=['bitter-scroll'])
        # GTK otherwise scrolls both viewports to the button's old position, which can
        # put a newly focused Disconnect entirely outside the window on Shift+Tab.
        self.body.get_child().set_scroll_to_focus(False)
        self.scroller.get_child().set_scroll_to_focus(False)
        self.connect('notify::focus-widget', self.reveal_focus)
        self.footer = Gtk.Label(label='Names aren’t verified. Agents can reconnect.', xalign=0, wrap=True,
                                css_classes=['footer'])
        for widget in (self.heading, self.scroller, self.footer):
            self.agents.append(widget)
        self.detail, self.sharing, self.a11y = text(), text(), text()
        self.prompt = text(f'When you turn on Desktop access above, {DESKTOP} may ask which screens to share.')
        self.reconnect = Gtk.Button(label='Reconnect')
        self.reconnect.connect('clicked', lambda *_: access.resume())
        # Desktop-wide AT-SPI is independent of the screen share. Only a local button requests a change.
        self.bus = app.get_dbus_connection()
        self.enable = Gtk.Button(visible=False, halign=Gtk.Align.START)
        self.enable.connect('clicked', lambda *_: self.check_accessibility(enable=self.listed is False))
        self.listed = self.checking = None
        self.bus.signal_subscribe('org.a11y.Bus', PROPS, 'PropertiesChanged', '/org/a11y/bus', 'org.a11y.Status',
                                  0, lambda *_: self.check_accessibility())
        self.connect('map', lambda *_: self.check_accessibility())
        change = text('Turn off Desktop access above. This disconnects everyone. '
                      f'Turn it back on, then choose screens in {DESKTOP}’s sharing dialog if it appears.')
        change.set_margin_top(6)
        self.change = Gtk.Expander(label='How to change screens', child=change)
        self.change.get_label_widget().add_css_class('text')
        self.privacy = [text(line) for line in PRIVACY]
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
        label = Gtk.Label(label='Allow access for', xalign=0, mnemonic_widget=self.duration, css_classes=['heading'])
        for widget in (label, self.duration, self.hours):
            self.options.append(widget)
        self.leaving = text('Quit disconnects everyone. Access can resume when you reopen the app.')
        self.leaving.add_css_class('muted')
        button = Gtk.Button(label='Quit', halign=Gtk.Align.END, valign=Gtk.Align.END, hexpand=True)
        button.connect('clicked', lambda *_: quit())
        leave = Gtk.Box(spacing=12)
        leave.append(self.leaving)
        leave.append(button)
        for widget in (self.agents, self.detail, self.reconnect, self.options,
                       section('Screen sharing', self.prompt, self.sharing, self.change),
                       section('Accessibility', self.a11y, self.enable),
                       section('Privacy', *self.privacy), leave):
            body.append(widget)
        # Count down only while somebody can see it.
        self.connect('map', lambda *_: self.render())
        self.connect('unmap', lambda *_: self.render())

    def reveal_focus(self, *_):
        focus = self.get_focus()
        if focus and focus.is_ancestor(self.list):
            self.scroller.get_child().scroll_to(focus.get_parent())  # Show the whole agent row.
            focus = self.scroller
        if focus and focus.is_ancestor(self.body.get_child()):
            self.body.get_child().scroll_to(focus)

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
            message = 'On. Agents can read app text and use controls while you share. Accessibility stays on after sharing stops.'
        elif self.listed is False:
            message = ('Couldn’t enable accessibility. ' if enable else '') + (
                'Off. Turning it on can let agents read text and use controls in more apps. '
                'It stays on after sharing stops.')
        else:
            message = ('Couldn’t check. Review your desktop’s accessibility settings, then choose Check again. '
                       'Screenshots and input work separately.')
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
        # Show the top after a state change, but keep the scroll position while times and counts update.
        shown = on, bool(self.access.portal), bool(self.access.grant), self.access.reason
        if self.shown != shown:
            self.shown = shown
            self.body.get_vadjustment().set_value(0)
        self.status.set_label(status)
        self.detail.set_label('' if on else detail)
        self.detail.set_visible(bool(detail) and not on)
        self.prompt.set_visible(not requested and self.access.ready)
        self.sharing.set_label(detail if on else 'Only shared screens appear in screenshots. '
                               'Agents may still read text, type or click on other screens.')
        self.change.set_visible(on)
        (self.header.add_css_class if on else self.header.remove_css_class)('on')
        with self.switch.handler_block(self.handler):
            self.switch.set_active(requested)
            self.switch.set_state(on)
        self.switch.set_sensitive(self.access.ready or requested)
        self.leaving.set_visible(bool(self.access.grant))
        self.options.set_visible(self.access.ready and not requested)
        self.reconnect.set_visible(bool(self.access.grant and not self.access.portal and not self.access.resumes and self.access.ready))
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = None
        self.agents.set_visible(on)
        # Leave 80 pixels for the title bar and desktop panels.
        screen = min((monitor.get_geometry().height for monitor in self.get_display().get_monitors()), default=768)
        header = self.header.measure(Gtk.Orientation.VERTICAL, 328).natural
        self.body.set_max_content_height(max(160, screen - header - 80))
        self.refresh()

    def monitor_changed(self):
        # Clients can be much faster than the display. Draw at most ten times a second, and only if visible.
        if not self.refreshing:
            self.refreshing = GLib.timeout_add(100, self.refreshed)

    def refreshed(self):
        self.refreshing = None
        self.refresh()
        return GLib.SOURCE_REMOVE

    def refresh(self):
        mapped = self.get_mapped()
        # Map and unmap both refresh. Avoid two GTK calls per request to check visibility.
        self.access.monitor.changed = self.monitor_changed if mapped else lambda: None
        if not mapped and self.refreshing:
            GLib.source_remove(self.refreshing)
            self.refreshing = None
        current = self.access.monitor.rows.values() if mapped and self.access.server else ()
        repaint = mapped and (bool(current) or bool(self.rows))
        for row in self.rows.keys() - current:
            agent = self.rows.pop(row)
            if agent.button.has_focus():
                # Not the next Disconnect button: a repeated key press would reach another agent.
                self.agents.grab_focus()
            self.list.remove(agent)
        now = time.monotonic()
        for row in current:
            if row not in self.rows:
                self.rows[row] = Agent(row, self.access.monitor.disconnect)
                self.list.append(self.rows[row])
            self.rows[row].update(now)
        self.heading.set_label(f'{len(current) or "No"} agent' + 's' * (len(current) != 1) + ' connected')
        # Keep three complete rows visible and let the scrollbar indicate overflow.
        if len(current) > 3:
            row_height = self.list.get_first_child().measure(Gtk.Orientation.VERTICAL, -1).natural
            self.scroller.set_max_content_height(row_height * 3)
        else:
            self.scroller.set_max_content_height(-1)
        self.scroller.set_visible(bool(current))
        self.footer.set_visible(bool(current))
        # A continuously ready socket loop outranks GTK redraws. Share priority briefly
        # after a visible update, then restore it even if GTK never paints.
        if repaint and self.io.get_priority() == GLib.PRIORITY_DEFAULT:
            self.io.set_priority(Gdk.PRIORITY_REDRAW)
            GLib.timeout_add(16, self.restore_priority)
        counting = (self.access.portal or self.access.grant) and self.access.until is not None
        if mapped and (counting or current) and not self.timer:
            self.timer = GLib.timeout_add(1000, self.tick)

    def restore_priority(self):
        # The asyncio runner can destroy its selector source before this timeout.
        if not self.io.is_destroyed():
            self.io.set_priority(GLib.PRIORITY_DEFAULT)
        return GLib.SOURCE_REMOVE

    def tick(self):
        self.timer = None
        self.render()
        return GLib.SOURCE_REMOVE
