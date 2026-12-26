"""Ordered pointer and keyboard batches through the RemoteDesktop portal."""
import asyncio
import math
import os
from time import monotonic_ns

import gi

gi.require_version('Gdk', '4.0')
from gi.repository import Gdk, Gio, GLib

from bus import DESKTOP, REMOTE, ROOT, Failure, call

KEYBOARD, POINTER = 1, 2
V = GLib.Variant
OPTIONS = V('a{sv}', {})
KDE = 'KDE' in os.environ.get('XDG_CURRENT_DESKTOP', '').split(':')


def number(value, name):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError(f'{name} must be a finite number')
    return value


def integer(value, name):
    if type(value) is not int or not -2 ** 31 <= value < 2 ** 31:
        raise ValueError(f'{name} must be a 32-bit integer')
    return value


def symbol(value):
    if type(value) is int:
        return integer(value, 'keysym')
    if type(value) is not str or not value:
        raise ValueError('keysym must be an XKB name, one character or an integer')
    if len(value) == 1:
        if ord(value) < 32 or ord(value) == 127:
            raise ValueError(f'No key for control character {value!r}')
        return Gdk.unicode_to_keyval(ord(value))
    code = Gdk.keyval_from_name(value)
    if code in (0, Gdk.KEY_VoidSymbol):
        raise ValueError(f'Unknown keysym: {value}')
    return code


class Input:
    def __init__(self, portal):
        self.portal = portal
        self.lock = asyncio.Lock()
        self.owner = None
        self.held = {}
        self.holding = {}  # Owner to its number of entries in held. Never zero.
        self.pressing = None

    async def dispatch(self, owner, check, params):
        async with self.lock:
            self.owner = owner
            submitted, sending = 0, False
            try:
                await check()
                # Reject a malformed or outdated batch before sending any of it.
                for step in self.prepare(**params):
                    for item in step:
                        await check()
                        if type(item) is float:
                            await asyncio.sleep(item)
                        else:
                            sending = True
                            await self.send(item)
                    submitted, sending = submitted + 1, False
            except BaseException as error:
                self.release(owner)
                if isinstance(error, Exception):
                    raise Failure(str(error), submitted=submitted, uncertain=sending) from error
                raise
            finally:
                self.owner = self.pressing = None
        return {'submitted': submitted}

    def prepare(self, events, view=None):
        """Return one iterable per event. Items are a delay or a list of calls."""
        if type(events) is not list:
            raise ValueError('events must be an array')
        if view is not None:
            # A click that follows a look at an old layout is as wrong as a move.
            if type(view) is not dict:
                raise ValueError('view must be the object returned by capture')
            if view.get('geometry') != self.portal.geometry or view.get('source') not in self.portal.streams:
                raise ValueError('The view is out of date. Capture again.')
        kinds = {'move': self.move, 'button': self.button, 'key': self.key,
                 'text': self.text, 'scroll': self.scroll, 'wait': self.wait}
        steps = []
        for index, event in enumerate(events):
            try:
                fields = dict(event)
                kind = fields.pop('type', None)
                if kind not in kinds:
                    raise ValueError(f'Unknown type: {kind}')
                if kind == 'move':
                    fields['view'] = view
                steps.append(kinds[kind](**fields))
            except (KeyError, TypeError, ValueError, OverflowError) as error:
                raise ValueError(f'events[{index}]: {error}') from error
        return steps

    def notify(self, device, method, signature, *args, hold=None):
        if not self.portal.devices & device:
            raise ValueError(f'{"Keyboard" if device == KEYBOARD else "Pointer"} access was not granted')
        return method, signature, args, hold

    def variant(self, signature, args):
        # Built only when sent: packing a large batch up front would block the Off button.
        # Typed constructors avoid reparsing the nested signature on every notification.
        session = V.new_object_path(self.portal.session)
        if signature == 'iu':
            return V.new_tuple(session, OPTIONS, V.new_int32(args[0]), V.new_uint32(args[1]))
        if signature == 'dd':
            return V.new_tuple(session, OPTIONS, V.new_double(args[0]), V.new_double(args[1]))
        if signature == 'udd':
            return V.new_tuple(session, OPTIONS, V.new_uint32(args[0]), V.new_double(args[1]), V.new_double(args[2]))
        raise ValueError(f'Unknown input signature: {signature}')

    def press(self, device, method, signature, code, down):
        if down is not None and type(down) is not bool:
            raise ValueError('down must be a boolean')
        # Check during batch validation, including each distinct character of text.
        press = method, signature, code
        if press in self.held and self.held[press] != self.owner:
            raise ValueError('Key or button held by another connection')
        states = (True, False) if down is None else (down,)
        return [self.notify(device, method, signature, code, int(state), hold=(press, state))
                for state in states]

    def move(self, view, x=None, y=None, dx=None, dy=None):
        if x is None and y is None:
            return [[self.notify(POINTER, 'NotifyPointerMotion', 'dd', number(dx, 'dx'), number(dy, 'dy'))]]
        if dx is not None or dy is not None:
            raise ValueError('Use x and y, or dx and dy')
        if self.portal.absolute_error:
            raise ValueError(self.portal.absolute_error)
        if view is None:
            raise ValueError('x and y need the view returned by capture')
        point = []
        for value, name, origin, extent, pixels, limit in zip(
                (x, y), 'xy', view['logical'][:2], view['logical'][2:], view['pixels'],
                self.portal.streams[view['source']]['size'], strict=True):
            if not 0 <= number(value, name) <= pixels - 1:
                raise ValueError(f'{name} is outside the {pixels}-pixel view')
            position = origin + (value + 0.5) * extent / pixels
            if not 0 <= position < limit:
                raise ValueError(f'{name} is outside the source')
            point.append(position)
        return [[self.notify(POINTER, 'NotifyPointerMotionAbsolute', 'udd', view['source'], *point)]]

    def button(self, button, down=None):
        return [self.press(POINTER, 'NotifyPointerButton', 'iu', integer(button, 'button'), down)]

    def key(self, keysym=None, keycode=None, down=None):
        if (keysym is None) == (keycode is None):
            raise ValueError('Expected keysym or keycode')
        if keysym is None:
            return [self.press(KEYBOARD, 'NotifyKeyboardKeycode', 'iu', integer(keycode, 'keycode'), down)]
        return [self.press(KEYBOARD, 'NotifyKeyboardKeysym', 'iu', symbol(keysym), down)]

    def text(self, text):
        if type(text) is not str:
            raise ValueError('text must be a string')
        special = {'\n': 'Return', '\t': 'Tab'}
        text = text.replace('\r\n', '\n')
        for char in set(text):
            self.key(keysym=special.get(char, char))
        return (item for char in text for item in self.key(keysym=special.get(char, char)))

    def scroll(self, dx, dy):
        # Plasma's portal inverts only the vertical axis (measured on 6.8.4, same source in 6.3.5).
        vertical = -number(dy, 'dy') if KDE else number(dy, 'dy')
        return [[self.notify(POINTER, 'NotifyPointerAxis', 'dd', number(dx, 'dx'), vertical)]]

    def wait(self, ms):
        if number(ms, 'ms') < 0:
            raise ValueError('ms must not be negative')
        return [ms / 1000]

    async def send(self, calls):
        # The portal handles each call on its own thread, so only a reply guarantees order.
        for method, signature, args, hold in calls:
            if hold:
                press, down = hold
                if down:
                    if press not in self.held:
                        self.holding[self.owner] = self.holding.get(self.owner, 0) + 1
                    self.held[press] = self.owner
                    self.pressing = press
            await call(self.portal.bus, DESKTOP, ROOT, REMOTE, method, self.variant(signature, args))
            self.pressing = None
            # A raw up may have no recorded press, or a disconnect may have released it already.
            if hold and not down and press in self.held:
                owner = self.held.pop(press)
                self.holding[owner] -= 1
                if not self.holding[owner]:
                    del self.holding[owner]

    def release(self, owner=None):
        """Submit releases before returning. With no owner, release for every connection."""
        if not self.held:
            return
        # Access.stop detaches the portal before aborting clients one at a time.
        # Drain once so a stuck portal costs one timeout, not one per client.
        if self.portal.access.portal is None:
            owner = None
        deadline = monotonic_ns() + 500_000_000
        pending = [press for press, client in reversed(self.held.items()) if owner is None or client == owner]
        for press in pending:
            del self.held[press]
        if owner is None:
            self.holding.clear()
        else:
            self.holding.pop(owner, None)
        if self.pressing in pending:
            # Its press has no reply yet, so the first release could overtake it. KWin ignores a spare one.
            pending.append(self.pressing)
        for index, (method, signature, code) in enumerate(pending):
            args = self.variant(signature, (code, 0))
            remaining = deadline - monotonic_ns()
            try:
                if remaining > 0:
                    timeout = max(1, remaining // (len(pending) - index) // 1_000_000)
                    self.portal.bus.call_sync(DESKTOP, ROOT, REMOTE, method, args, None, 0, timeout, None)
                else:
                    # No more blocking or delayed retries that could release a later hold.
                    message = Gio.DBusMessage.new_method_call(DESKTOP, ROOT, REMOTE, method)
                    message.set_flags(Gio.DBusMessageFlags.NO_REPLY_EXPECTED)
                    message.set_body(args)
                    self.portal.bus.send_message(message, Gio.DBusSendMessageFlags.NONE)
            except GLib.Error:
                continue  # One failed release must not strand the other keys or buttons.
