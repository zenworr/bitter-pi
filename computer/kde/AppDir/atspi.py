"""AT-SPI calls, bulk tree reads and events on a private accessibility bus connection."""
import asyncio
from collections import Counter, defaultdict
from functools import cache
from pathlib import Path
import re

from gi.repository import Gio, GLib

from bus import PROPS, Failure, call, pending

V = GLib.Variant
PREFIX = 'org.a11y.atspi.'
REGISTRY = PREFIX + 'Registry'
ROOT = (REGISTRY, '/org/a11y/atspi/accessible/root')
NULL = '/org/a11y/atspi/null'
# AtspiStateType, in bit order.
STATES = '''invalid active armed busy checked collapsed defunct editable enabled expandable expanded focusable focused
has-tooltip horizontal iconified modal multi-line multiselectable opaque pressed resizable selectable selected
sensitive showing single-line stale transient vertical visible manages-descendants indeterminate required truncated
animated invalid-entry supports-autocompletion selectable-text is-default visited checkable has-popup
read-only'''.split()


@cache
def declared():
    """Input signatures of the methods, and types of the properties, in the bundled interface files."""
    # No GetAll: on Qt 6.8 it never returns data and can crash the application.
    methods, properties = {f'{PROPS}.Get': 'ss', f'{PROPS}.Set': 'ssv'}, {}
    for file in Path(__file__).with_name('atspi').glob('*.xml'):
        for interface in Gio.DBusNodeInfo.new_for_xml(file.read_text('utf-8')).interfaces:
            for method in interface.methods or ():
                methods[f'{interface.name}.{method.name}'] = ''.join(arg.signature for arg in method.in_args or ())
            for prop in interface.properties or ():
                properties[f'{interface.name}.{prop.name}'] = prop.signature
    return methods, properties


def marshal(method, args=()):
    """Resolve a native method and pack its arguments: (interface, member, variant)."""
    methods, properties = declared()
    if method not in methods:
        raise Failure(f'Unknown method: {method}')
    interface, _, member = method.rpartition('.')
    signature = methods[method]
    count = GLib.VariantType.new(f'({signature})').n_items()
    if len(args) != count:
        raise Failure(f'{method}: expected {count} arguments ({signature}), got {len(args)}')
    if interface == PROPS:
        name = f'{args[0]}.{args[1]}'
        if name not in properties:
            raise Failure(f'Unknown property: {name}')
    try:
        if interface == PROPS and member == 'Set':
            signature = f'ss{properties[name]}'
            return interface, member, V('(ssv)', (*args[:2], V(properties[name], args[2])))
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
            if error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.TIMED_OUT):
                raise Failure(error.message, timedOut=True) from None
            raise Failure(error.message) from None
        return result[0] if len(result) == 1 else result or None

    async def tree(self, ref=None, depth=None, get=None):
        if depth is not None and (type(depth) is not int or depth < 0):
            raise Failure('depth: expected a nonnegative integer')
        reads = {}
        for field, (method, *args) in (get or {}).items():
            interface, member, packed = marshal(method, args)
            if not member.startswith('Get'):
                raise Failure(f'{method}: a tree can only read Get* members')
            if field in ('ref', 'parent', 'name', 'role', 'states', 'interfaces', 'children', 'childCount', 'errors'):
                raise Failure(f'get: {field} is already a node field')
            reads[field] = args[0] if interface == PROPS else interface, (interface, member, packed)
        accessible = PREFIX + 'Accessible'
        name_args = V('(ss)', (accessible, 'Name'))
        count_args = V('(ss)', (accessible, 'ChildCount'))
        hung, seen = set(), set()

        async def read(node, field, interface, member, args=None, label=None):
            try:
                node[field] = await self.invoke(node['ref'], interface, member, args)
            except Failure as error:
                node.setdefault('errors', {})[label or f'{interface}.{member}'] = str(error)
                return error.data.get('timedOut')

        async def visit(node, below, left):
            ref = node['ref']
            if ref[0] in hung:
                node['errors'] = {'atspi.tree': 'Not read: the application timed out on another object'}
                return
            expand = left != 0 and ref not in seen
            seen.add(ref)
            timeouts = await asyncio.gather(
                read(node, 'name', PROPS, 'Get', name_args, f'{accessible}.Name'),
                read(node, 'role', accessible, 'GetRoleName'),
                read(node, 'states', accessible, 'GetState'), read(node, 'interfaces', accessible, 'GetInterfaces'),
                read(node, 'children', accessible, 'GetChildren') if expand else
                read(node, 'childCount', PROPS, 'Get', count_args, f'{accessible}.ChildCount'))
            # Stop scheduling an application only if none of its basic reads answered.
            if all(timeouts):
                hung.add(ref[0])
            if reads:
                interfaces = node.get('interfaces', ())
                await asyncio.gather(*(read(node, field, *native) for field, (needs, native) in reads.items()
                                       if needs in interfaces))
            if 'states' in node:
                node['states'] = states(node['states'])
            if 'children' in node:
                children = node.pop('children')
                node['childCount'] = len(children)
                below.extend(({'ref': child, 'parent': ref}, [], None if left is None else left - 1)
                             for child in children if child[0] and child[1] != NULL)

        # A few workers per application: an unresponsive one only delays itself, and
        # cancelling a large read stays cheap.
        waiting, workers = defaultdict(list), Counter()

        async def work(name, item):
            while item:
                await visit(*item)
                for child in item[1]:
                    start(child)
                item = waiting[name].pop() if waiting[name] else None
            workers[name] -= 1

        def start(item):
            name = item[0]['ref'][0]
            if workers[name] < 16:
                workers[name] += 1
                group.create_task(work(name, item))
            else:
                waiting[name].append(item)

        root = {'ref': target(ref), 'parent': None}, [], depth
        async with asyncio.TaskGroup() as group:
            start(root)
        nodes, stack = [], [root]
        while stack:
            node, below, _ = stack.pop()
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
