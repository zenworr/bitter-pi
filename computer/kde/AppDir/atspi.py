"""AT-SPI calls, bulk tree reads and events on a private accessibility bus connection."""
import asyncio
from collections import defaultdict
import re

from gi.repository import Gio, GLib

from bus import PROPS, Failure, call, pending

V = GLib.Variant
PREFIX = 'org.a11y.atspi.'
REGISTRY = PREFIX + 'Registry'
ROOT = (REGISTRY, '/org/a11y/atspi/accessible/root')
# Input signatures from at-spi2-core. Members not listed take no arguments.
# Registry, Socket and DeviceEventController are not offered.
INPUTS = {
    'Accessible': {'GetChildAtIndex': 'i'},
    'Action': dict.fromkeys(('GetDescription', 'GetName', 'GetLocalizedName', 'GetKeyBinding', 'DoAction'), 'i'),
    'Application': {'GetLocale': 'u'},
    'Cache': {},
    'Collection': {
        'GetMatches': '(aiia{ss}iaiiasib)uib',
        'GetMatchesTo': 'o(aiia{ss}iaiiasib)uubib',
        'GetMatchesFrom': 'o(aiia{ss}iaiiasib)uuib',
    },
    'Component': {
        'Contains': 'iiu', 'GetAccessibleAtPoint': 'iiu', 'GetExtents': 'u', 'GetPosition': 'u',
        'SetExtents': 'iiiiu', 'SetPosition': 'iiu', 'SetSize': 'ii', 'ScrollTo': 'u', 'ScrollToPoint': 'uii',
    },
    'Document': {'GetAttributeValue': 's', 'SetTextSelections': 'a((so)i(so)ib)'},
    'EditableText': {
        'SetTextContents': 's', 'InsertText': 'isi', 'CopyText': 'ii', 'CutText': 'ii', 'DeleteText': 'ii',
        'PasteText': 'i',
    },
    'Hyperlink': {'GetObject': 'i', 'GetURI': 'i'},
    'Hypertext': {'GetLink': 'i', 'GetLinkIndex': 'i'},
    'Image': {'GetImageExtents': 'u', 'GetImagePosition': 'u'},
    'Selection': dict.fromkeys(('GetSelectedChild', 'SelectChild', 'DeselectSelectedChild', 'IsChildSelected',
                                'DeselectChild'), 'i'),
    'Table': {
        **dict.fromkeys(('GetAccessibleAt', 'GetIndexAt', 'GetRowExtentAt', 'GetColumnExtentAt', 'IsSelected'), 'ii'),
        **dict.fromkeys(('GetRowAtIndex', 'GetColumnAtIndex', 'GetRowDescription', 'GetColumnDescription',
                         'GetRowHeader', 'GetColumnHeader', 'IsRowSelected', 'IsColumnSelected', 'AddRowSelection',
                         'AddColumnSelection', 'RemoveRowSelection', 'RemoveColumnSelection',
                         'GetRowColumnExtentsAtIndex'), 'i'),
    },
    'TableCell': {},
    'Text': {
        'GetStringAtOffset': 'iu', 'GetText': 'ii', 'SetCaretOffset': 'i', 'GetTextBeforeOffset': 'iu',
        'GetTextAtOffset': 'iu', 'GetTextAfterOffset': 'iu', 'GetCharacterAtOffset': 'i', 'GetAttributeValue': 'is',
        'GetAttributes': 'i', 'GetCharacterExtents': 'iu', 'GetOffsetAtPoint': 'iiu', 'GetSelection': 'i',
        'AddSelection': 'ii', 'RemoveSelection': 'i', 'SetSelection': 'iii', 'GetRangeExtents': 'iiu',
        'GetBoundedRanges': 'iiiiuuu', 'GetAttributeRun': 'ib', 'ScrollSubstringTo': 'iiu',
        'ScrollSubstringToPoint': 'iiuii',
    },
    'Value': {},
}
PROPERTIES = {'Get': 'ss', 'GetAll': 's', 'Set': 'ssv'}
# AtspiStateType, in bit order.
STATES = '''invalid active armed busy checked collapsed defunct editable enabled expandable expanded focusable focused
has-tooltip horizontal iconified modal multi-line multiselectable opaque pressed resizable selectable selected
sensitive showing single-line stale transient vertical visible manages-descendants indeterminate required truncated
animated invalid-entry supports-autocompletion selectable-text is-default visited checkable has-popup
read-only'''.split()


def marshal(method, args=()):
    """Resolve a native method and pack its arguments: (interface, member, variant)."""
    interface, _, member = method.rpartition('.')
    if interface == PROPS and member in PROPERTIES:
        signature = PROPERTIES[member]
        if not args or not str(args[0]).startswith(PREFIX):
            raise Failure(f'{method}: expected an {PREFIX}* interface')
        if member == 'Set' and len(args) == 3:
            kind = {bool: 'b', int: 'd', float: 'd', str: 's'}.get(type(args[2]))
            if kind is None:
                raise Failure(f'{method}: expected a number, boolean or string')
            args = [*args[:2], V(kind, args[2])]
    elif interface.startswith(PREFIX) and interface.removeprefix(PREFIX) in INPUTS:
        signature = INPUTS[interface.removeprefix(PREFIX)].get(member, '')
    else:
        raise Failure(f'Unknown method: {method}')
    if not Gio.dbus_is_member_name(member):
        raise Failure(f'Unknown method: {method}')
    kind = GLib.VariantType.new(f'({signature})')
    if len(args) != kind.n_items():
        raise Failure(f'{method}: expected {kind.n_items()} arguments ({signature}), got {len(args)}')
    try:
        return interface, member, V(f'({signature})', tuple(args)) if signature else None
    except (TypeError, ValueError, OverflowError) as error:
        raise Failure(f'{method}: expected ({signature}): {error}') from None


def target(ref):
    if ref is None or tuple(ref) == ROOT:
        return ROOT
    if not (len(ref) == 2 and all(type(part) is str for part in ref)
            and Gio.dbus_is_unique_name(ref[0]) and V.is_object_path(ref[1])):
        raise Failure('Expected an AT-SPI object reference: [bus name, object path]')
    return tuple(ref)


def states(words):
    bits = [32 * i + bit for i, word in enumerate(words) for bit in range(32) if word >> bit & 1]
    return [STATES[bit] if bit < len(STATES) else bit for bit in bits]


def camel(name):
    return ''.join(part[:1].upper() + part[1:] for part in name.split('-'))


def kebab(name):
    return re.sub('(?<!^)(?=[A-Z])', '-', name).lower()


class Atspi:
    """One client's view of the accessibility bus. Closing the connection ends its subscriptions."""

    def __init__(self, session, emit, closed):
        self.session, self.emit, self.closed = session, emit, closed
        self.bus = self.connecting = None
        self.stopped = False

    @staticmethod
    async def status(session):
        values, = (await call(session, 'org.a11y.Bus', '/org/a11y/bus', PROPS, 'GetAll',
                              V('(s)', ('org.a11y.Status',)))).unpack()
        return values

    async def connect(self):
        address, = (await call(self.session, 'org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus', 'GetAddress')).unpack()
        flags = Gio.DBusConnectionFlags
        bus = await pending(Gio.DBusConnection.new_for_address(
            address, flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None))
        if self.stopped:
            bus.close_sync()
            raise asyncio.CancelledError
        bus.connect('closed', self.disconnected)
        self.bus = bus

    def disconnected(self, *_):
        if not self.stopped:
            self.closed('Accessibility bus disconnected')

    def close(self):
        self.stopped = True
        if self.connecting:
            self.connecting.cancel()
        if self.bus and not self.bus.is_closed():
            self.bus.close_sync()

    async def dispatch(self, method, params, check):
        if self.connecting is None or (self.connecting.done() and self.bus is None):
            self.connecting = asyncio.create_task(self.connect())
        # One cancelled request must not take the connection from the others.
        await asyncio.shield(self.connecting)
        await check()
        if method == 'atspi.tree':
            return await self.tree(**params)
        if method == 'atspi.subscribe':
            return await self.subscribe(**params)
        return await self.native(method, **params)

    async def native(self, method, ref=None, args=()):
        return await self.invoke(target(ref), *marshal(method, args))

    async def invoke(self, ref, interface, member, args=None):
        try:
            result = (await call(self.bus, *ref, interface, member, args)).unpack()
        except GLib.Error as error:
            raise Failure(error.message, timedOut=error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.TIMED_OUT)) from None
        return result[0] if len(result) == 1 else result or None

    async def tree(self, ref=None, depth=None, get=None):
        reads = {}
        for field, (method, *args) in (get or {}).items():
            interface, member, packed = marshal(method, args)
            if not member.startswith('Get'):
                raise Failure(f'{method}: a tree can only read Get* members')
            reads[field] = args[0] if interface == PROPS else interface, (interface, member, packed)
        accessible = PREFIX + 'Accessible'
        # Separate windows, so an unresponsive application only delays itself.
        windows = defaultdict(lambda: asyncio.Semaphore(32))
        unresponsive = {}
        seen = set()

        async def visit(ref, parent, left):
            node = {'ref': ref, 'parent': parent}
            errors = {}
            expand = left != 0 and ref not in seen
            seen.add(ref)

            async def read(field, interface, member, args=None, label=None):
                async with windows[ref[0]]:
                    try:
                        if ref[0] in unresponsive:
                            raise unresponsive[ref[0]]
                        node[field] = await self.invoke(ref, interface, member, args)
                    except Failure as error:
                        if error.data.get('timedOut'):
                            unresponsive[ref[0]] = error
                        errors[label or f'{interface}.{member}'] = str(error)

            def prop(field, name):
                return read(field, PROPS, 'Get', V('(ss)', (accessible, name)), f'{accessible}.{name}')

            await asyncio.gather(
                prop('name', 'Name'), read('role', accessible, 'GetRoleName'), read('states', accessible, 'GetState'),
                read('interfaces', accessible, 'GetInterfaces'),
                read('children', accessible, 'GetChildren') if expand else prop('childCount', 'ChildCount'))
            await asyncio.gather(*(read(field, *native) for field, (needs, native) in reads.items()
                                   if needs in node.get('interfaces', ())))
            if 'states' in node:
                node['states'] = states(node['states'])
            children = node.pop('children', ())
            if expand and f'{accessible}.GetChildren' not in errors:
                node['childCount'] = len(children)
            if errors:
                node['errors'] = errors
            below = await asyncio.gather(*(visit(child, ref, None if left is None else left - 1)
                                           for child in children if child[0]))
            return node, below

        nodes = []
        stack = [await visit(target(ref), None, depth)]
        while stack:
            node, below = stack.pop()
            nodes.append(node)
            stack.extend(reversed(below))
        return nodes

    async def subscribe(self, events, app=None):
        if app is not None and not Gio.dbus_is_unique_name(app):
            raise Failure('app: expected a unique bus name')
        parsed = []
        for event in events:
            kind, member, detail = (event.split(':', 2) + ['', ''])[:3]
            if not re.fullmatch('[A-Za-z]+', kind) or not re.fullmatch('[A-Za-z-]*', member):
                raise Failure(f'Expected an AT-SPI event name: {event}')
            parsed.append((event, f'{PREFIX}Event.{camel(kind)}', camel(member) or None, detail.replace(':', '/')))
        for event, interface, member, detail in parsed:
            flags = Gio.DBusSignalFlags
            self.bus.signal_subscribe(app, interface, member, None, detail or None, flags.NONE, self.receive)
            if detail:
                # Also match qualified details: text-changed:insert covers insert/system.
                self.bus.signal_subscribe(app, interface, member, None, detail + '/', flags.MATCH_ARG0_PATH, self.receive)
            await self.invoke(ROOT[:1] + ('/org/a11y/atspi/registry',), REGISTRY, 'RegisterEvent',
                              V('(sass)', (event, [], app or '')))
        return {'events': events}

    def receive(self, bus, sender, path, interface, member, args):
        if self.stopped or not args.get_type_string().startswith('(siiv'):
            return
        detail, detail1, detail2, data, *rest = args.unpack()
        event = ':'.join((kebab(interface.rpartition('.')[2]), kebab(member), *filter(None, detail.split('/'))))
        params = {'event': event, 'ref': (sender, path), 'detail1': detail1, 'detail2': detail2, 'data': data}
        # Older toolkits put the application root here instead of cached properties.
        if rest and type(rest[0]) is dict and rest[0]:
            params['properties'] = rest[0]
        self.emit({'method': 'atspi.event', 'params': params})
