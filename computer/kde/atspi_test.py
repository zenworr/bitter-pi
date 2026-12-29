"""AT-SPI against a synthetic application on a private, activation-free bus. No desktop access."""
import asyncio
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, sys.argv.pop(1) if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir'))
import gi.events
from gi.repository import Gio, GLib

import atspi
from bus import PROPS, Failure, call, pending

V = GLib.Variant
A11Y = atspi.PREFIX
APP = '/org/a11y/atspi/accessible/'


async def private(address):
    flags = Gio.DBusConnectionFlags
    return await pending(Gio.DBusConnection.new_for_address(
        address, flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None))


def serve(bus, path, interface, methods, handler):
    xml = f'<node><interface name="{interface}">'
    for method, (inputs, outputs) in methods.items():
        xml += f'<method name="{method}">'
        xml += ''.join(f'<arg type="{kind}" direction="in"/>' for kind in inputs)
        xml += ''.join(f'<arg type="{kind}" direction="out"/>' for kind in outputs) + '</method>'
    info = Gio.DBusNodeInfo.new_for_xml(xml + '</interface></node>')

    def receive(conn, sender, path, interface, method, args, invocation):
        handler(path, interface, method, args.unpack(), invocation)

    bus.register_object(path, info.interfaces[0], receive, None, None)


class App:
    """Objects 0..n-1. Children come from a table; any object can hang."""

    def __init__(self, bus, children):
        self.bus, self.children = bus, children
        self.calls, self.held, self.hang = [], [], set()
        self.value, self.nulls = 1.5, set()
        for path in children:
            text = ['Text', 'Action', 'Value'] if not children[path] else []
            serve(bus, APP + path, A11Y + 'Accessible', {
                'GetChildren': ([], ['a(so)']), 'GetRoleName': ([], ['s']), 'GetState': ([], ['au']),
                'GetInterfaces': ([], ['as'])}, self.reply)
            serve(bus, APP + path, PROPS, {
                'Get': (['s', 's'], ['v']), 'GetAll': (['s'], ['a{sv}']), 'Set': (['s', 's', 'v'], [])}, self.reply)
            if text:
                serve(bus, APP + path, A11Y + 'Text', {
                    'GetText': (['i', 'i'], ['s']), 'GetSelection': (['i'], ['i', 'i'])}, self.reply)
                serve(bus, APP + path, A11Y + 'Action', {'DoAction': (['i'], ['b'])}, self.reply)

    def ref(self, path):
        return self.bus.get_unique_name(), APP + path

    def reply(self, path, interface, method, args, invocation):
        path = path.removeprefix(APP)
        self.calls.append((path, method, args))
        if path in self.hang:
            self.held.append(invocation)
            return
        children = self.children[path]
        if method == 'Get':
            result = V('(v)', ({'Name': V('s', f'Object {path}'), 'ChildCount': V('i', len(children)),
                                'CurrentValue': V('d', self.value)}[args[1]],))
        elif method == 'Set':
            self.value, result = args[2], None
        elif method == 'GetChildren':
            result = V('(a(so))', ([self.ref(child) for child in children]
                                       + [(self.bus.get_unique_name(), atspi.NULL)] * (path in self.nulls),))
        elif method == 'GetRoleName':
            result = V('(s)', ('panel' if children else 'text',))
        elif method == 'GetState':
            result = V('(au)', ([1 << 12, 1 << 11],))
        elif method == 'GetInterfaces':
            result = V('(as)', ([A11Y + name for name in ('Accessible', *([] if children else ['Text', 'Action', 'Value']))],))
        elif method == 'GetText':
            result = V('(s)', (f'text {path} {args}',))
        elif method == 'GetSelection':
            result = V('(ii)', (2, 5))
        elif method == 'DoAction':
            if args[0]:
                invocation.return_dbus_error('org.example.NoSuchAction', 'only action 0 exists')
                return
            result = V('(b)', (True,))
        invocation.return_value(result)


class Calls(unittest.TestCase):
    def test_rejects_before_any_bus_traffic(self):
        for method, args in (
                ('org.freedesktop.DBus.ListNames', []), (A11Y + 'Registry.RegisterEvent', ['object:']),
                (A11Y + 'DeviceEventController.GenerateKeyboardEvent', [1, '', 0]), (A11Y + 'Socket.Unembed', []),
                (PROPS + '.Get', ['org.a11y.Status', 'IsEnabled']), (PROPS + '.Get', []),
                (PROPS + '.GetAll', [A11Y + 'Text']),
                (A11Y + 'Action.DoAction', []), (A11Y + 'Action.DoAction', ['x']), (A11Y + 'Action.DoAction', [1, 2]),
                (A11Y + 'Action.Do Action', []), (A11Y + 'Accessible.GetRole', [1]),
                (A11Y + 'Accessible.Missing', []), (A11Y + 'Event.Object.StateChanged', []),
                (A11Y + 'Component.Contains', [2 ** 31, 0, 0]), (A11Y + 'Component.Contains', [0, 0, -1]),
                (A11Y + 'Collection.GetMatches', [[[1, 2]], 0, 0, True]),
                (PROPS + '.Get', [A11Y + 'Value', 'Missing']), (PROPS + '.Get', [A11Y + 'Registry', 'Name']),
                (PROPS + '.Get', [[A11Y + 'Value'], 'CurrentValue']),
                (PROPS + '.Set', [A11Y + 'Value', 'CurrentValue']), (PROPS + '.Set', [A11Y + 'Value', 'Missing', 1]),
                (PROPS + '.Set', [A11Y + 'Value', 'CurrentValue', [1]]),
                (PROPS + '.Set', [A11Y + 'Value', 'CurrentValue', '1']),
                (PROPS + '.Set', [A11Y + 'Application', 'Id', 2 ** 31])):
            with self.subTest(method=method, args=args), self.assertRaises(Failure):
                atspi.marshal(method, args)
        for ref in (['org.kde.KWin', '/KWin'], [':1.2'], [':1.2', 'nope'], [1, 2], []):
            with self.subTest(ref=ref), self.assertRaises(Failure):
                atspi.target(ref)

    def test_states(self):
        self.assertEqual(atspi.states([1 << 12, 1 << 11]), ['focused', 'read-only'])
        self.assertEqual(atspi.states([0, 1 << 31]), [63])
        self.assertEqual(atspi.states([0, (1 << 11) | (1 << 31)]), ['read-only', 63])

    def test_packs_arguments_with_the_declared_signatures(self):
        rule = [[1, 2], 1, {'toolkit': 'Qt'}, 1, [7], 1, [A11Y + 'Text'], 1, False]
        for method, args, signature, values in (
                (A11Y + 'Accessible.GetChildren', [], None, None),
                (A11Y + 'Action.DoAction', [3], '(i)', (3,)),
                (A11Y + 'Component.GetAccessibleAtPoint', [-4, 5, 1], '(iiu)', (-4, 5, 1)),
                (A11Y + 'EditableText.InsertText', [0, 'hé', 3], '(isi)', (0, 'hé', 3)),
                (A11Y + 'Collection.GetMatches', [rule, 1, 0, True], '((aiia{ss}iaiiasib)uib)', (tuple(rule), 1, 0, True)),
                (A11Y + 'Document.SetTextSelections', [[[[':1.2', '/a'], 0, [':1.2', '/b'], 4, True]]],
                 '(a((so)i(so)ib))', ([((':1.2', '/a'), 0, (':1.2', '/b'), 4, True)],)),
                (PROPS + '.Get', [A11Y + 'Accessible', 'Name'], '(ss)', (A11Y + 'Accessible', 'Name'))):
            with self.subTest(method=method):
                interface, member, packed = atspi.marshal(method, args)
                self.assertEqual(f'{interface}.{member}', method)
                self.assertEqual(packed and (packed.get_type_string(), packed.unpack()), signature and (signature, values))
        for interface, name, kind in (('Application', 'Id', 'i'), ('Value', 'CurrentValue', 'd')):
            packed = atspi.marshal(PROPS + '.Set', [A11Y + interface, name, 7])[2]
            value = packed.get_child_value(2).get_variant()
            self.assertEqual((packed.get_type_string(), value.get_type_string(), value.unpack()), ('(ssv)', kind, 7))


class Bus(unittest.IsolatedAsyncioTestCase):
    loop_factory = staticmethod(lambda: gi.events.GLibEventLoop(GLib.MainContext.default()))

    async def asyncSetUp(self):
        self.session = await private(ADDRESS)
        self.addCleanup(lambda: self.session.is_closed() or self.session.close_sync())
        self.address = ADDRESS
        self.registered = []
        for name in ('org.a11y.Bus', atspi.REGISTRY):
            await call(self.session, 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                       'RequestName', V('(su)', (name, 0)))
        self.apps = []
        serve(self.session, '/org/a11y/bus', 'org.a11y.Bus', {'GetAddress': ([], ['s'])}, self.desktop)
        serve(self.session, '/org/a11y/bus', PROPS, {'GetAll': (['s'], ['a{sv}'])}, self.desktop)
        serve(self.session, atspi.ROOT[1], A11Y + 'Accessible', {
            'GetChildren': ([], ['a(so)']), 'GetRoleName': ([], ['s']), 'GetState': ([], ['au']),
            'GetInterfaces': ([], ['as'])}, self.desktop)
        serve(self.session, atspi.ROOT[1], PROPS, {'Get': (['s', 's'], ['v'])}, self.desktop)
        serve(self.session, '/org/a11y/atspi/registry', atspi.REGISTRY, {'RegisterEvent': (['s', 'as', 's'], [])},
              self.desktop)
        self.events = asyncio.Queue()
        self.closed = []
        self.client = self.connect()

    def desktop(self, path, interface, method, args, invocation):
        if method == 'RegisterEvent':
            self.registered.append(args)
        invocation.return_value({
            'GetAddress': lambda: V('(s)', (self.address,)),
            'GetAll': lambda: V('(a{sv})', ({'IsEnabled': V('b', False)},)),
            'GetChildren': lambda: V('(a(so))', ([app.ref('0') for app in self.apps],)),
            'GetRoleName': lambda: V('(s)', ('desktop frame',)),
            'GetState': lambda: V('(au)', ([0, 0],)),
            'GetInterfaces': lambda: V('(as)', ([A11Y + 'Accessible'],)),
            'Get': lambda: V('(v)', (V('s', 'main') if args[1] == 'Name' else V('i', len(self.apps)),)),
            'RegisterEvent': lambda: None,
        }[method]())

    def connect(self):
        client = atspi.Atspi(self.session, self.events.put_nowait, self.closed.append)
        self.addCleanup(client.close)
        return client

    async def app(self, children):
        bus = await private(ADDRESS)
        self.addCleanup(lambda: bus.is_closed() or bus.close_sync())
        app = App(bus, children)
        self.apps.append(app)
        return app

    async def request(self, method, client=None, **params):
        async def check():
            pass
        result = await (client or self.client).dispatch(method, params, check)
        return json.loads(json.dumps(result, allow_nan=False))

    def expire(self, matches):
        """Stand in for GDBus's 25-second timeout. Returns the calls that got it."""
        original, expired = atspi.call, []

        def call(bus, name, path, interface, member, args=None):
            if not matches(name, path, member):
                return original(bus, name, path, interface, member, args)
            expired.append((path, member))
            future = asyncio.get_running_loop().create_future()
            future.set_exception(GLib.Error.new_literal(Gio.io_error_quark(), 'Timeout was reached',
                                                        Gio.IOErrorEnum.TIMED_OUT))
            return future

        atspi.call = call
        self.addCleanup(setattr, atspi, 'call', original)
        return expired

    async def test_native_calls_keep_values_and_errors(self):
        app = await self.app({'0': []})
        ref = app.ref('0')
        self.assertEqual(await atspi.Atspi.status(self.session), {'IsEnabled': False})
        self.assertEqual(await self.request(A11Y + 'Accessible.GetChildren'), [list(ref)])
        self.assertIs(await self.request(A11Y + 'Action.DoAction', ref=ref, args=[0]), True)
        self.assertEqual(await self.request(A11Y + 'Text.GetSelection', ref=ref, args=[0]), [2, 5])
        self.assertIsNone(await self.request(PROPS + '.Set', ref=ref, args=[A11Y + 'Value', 'CurrentValue', 7]))
        self.assertEqual(await self.request(PROPS + '.Get', ref=ref, args=[A11Y + 'Value', 'CurrentValue']), 7)
        with self.assertRaisesRegex(Failure, 'org.example.NoSuchAction.*only action 0') as caught:
            await self.request(A11Y + 'Action.DoAction', ref=ref, args=[3])
        self.assertEqual(caught.exception.data, {})
        app.bus.close_sync()
        with self.assertRaisesRegex(Failure, 'ServiceUnknown|NameHasNoOwner'):
            await self.request(A11Y + 'Action.DoAction', ref=ref, args=[0])

    async def test_native_timeout_is_marked(self):
        app = await self.app({'0': []})
        self.expire(lambda name, path, member: member == 'DoAction')
        with self.assertRaisesRegex(Failure, 'Timeout was reached') as caught:
            await self.request(A11Y + 'Action.DoAction', ref=app.ref('0'), args=[0])
        self.assertEqual(caught.exception.data, {'timedOut': True})

    async def test_tree_rejects_invalid_depth_before_reading(self):
        app = await self.app({'0': []})
        for depth in (-1, False, True, 1.0, '1'):
            with self.subTest(depth=depth), self.assertRaisesRegex(Failure, 'depth'):
                await self.request('atspi.tree', ref=app.ref('0'), depth=depth)
        self.assertEqual(app.calls, [])

    async def test_tree_depth_zero_reads_only_the_root(self):
        app = await self.app({'0': ['1'], '1': []})
        root, = await self.request('atspi.tree', ref=app.ref('0'), depth=0)
        self.assertEqual((root['ref'], root['childCount']), (list(app.ref('0')), 1))
        self.assertFalse(any(method == 'GetChildren' for _, method, _ in app.calls))

    async def test_tree_order_depth_reads_and_cycles(self):
        app = await self.app({'0': ['1', '4'], '1': ['2', '3'], '2': [], '3': [], '4': ['5', '0'], '5': []})
        app.nulls.add('1')
        ref = app.ref('0')
        nodes = await self.request('atspi.tree', ref=ref, get={
            'text': [A11Y + 'Text.GetText', 0, -1], 'value': [PROPS + '.Get', A11Y + 'Value', 'CurrentValue']})
        self.assertEqual([node['ref'][1].removeprefix(APP) for node in nodes], list('0123450'))
        self.assertEqual(nodes[3], {
            'ref': list(app.ref('3')), 'parent': list(app.ref('1')), 'name': 'Object 3', 'role': 'text',
            'states': ['focused', 'read-only'], 'childCount': 0, 'text': 'text 3 (0, -1)', 'value': 1.5,
            'interfaces': [A11Y + name for name in ('Accessible', 'Text', 'Action', 'Value')]})
        self.assertIsNone(nodes[0]['parent'])
        self.assertNotIn('text', nodes[0])
        self.assertEqual(nodes[-1]['childCount'], 2)
        app.calls.clear()
        self.assertEqual([node['childCount'] for node in await self.request('atspi.tree', ref=ref, depth=1)], [2, 2, 2])
        self.assertEqual([path for path, method, _ in app.calls if method == 'GetChildren'], ['0'])
        with self.assertRaisesRegex(Failure, 'only read'):
            await self.request('atspi.tree', ref=ref, get={'x': [A11Y + 'Action.DoAction', 0]})
        with self.assertRaisesRegex(Failure, 'already a node field'):
            await self.request('atspi.tree', ref=ref, get={'errors': [A11Y + 'Text.GetText', 0, -1]})

    async def test_large_tree_stops_promptly(self):
        app = await self.app({'0': [str(n) for n in range(1, 1501)], **{str(n): [] for n in range(1, 1501)}})
        tree = asyncio.create_task(self.request('atspi.tree', ref=app.ref('0')))
        while len(app.calls) < 100:
            await asyncio.sleep(.001)
        self.assertLess(len(asyncio.all_tasks()), 200)
        tree.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await tree
        await app.bus.flush()
        await asyncio.sleep(.02)
        calls = len(app.calls)
        await asyncio.sleep(.02)
        self.assertEqual(len(app.calls), calls)

    async def test_unresponsive_app_does_not_hide_the_others(self):
        good, bad = await self.app({'0': ['1'], '1': []}), await self.app({'0': ['1'], '1': []})
        bad.hang.add('0')
        pid = asyncio.create_task(self.request('atspi.tree'))
        while len(bad.held) < 5:
            await asyncio.sleep(.001)
        self.assertFalse(pid.done())
        pid.cancel()
        await asyncio.gather(pid, return_exceptions=True)

        self.expire(lambda name, path, member: name == bad.bus.get_unique_name())
        nodes = await self.request('atspi.tree')
        self.assertEqual([node.get('name') for node in nodes], ['main', 'Object 0', 'Object 1', None])
        self.assertEqual(nodes[-1]['errors'][A11Y + 'Accessible.GetChildren'], 'Timeout was reached')

    async def test_optional_timeout_is_reported_once_and_reads_continue(self):
        app = await self.app({'0': [str(n) for n in range(1, 41)], **{str(n): [] for n in range(1, 41)}})
        text = A11Y + 'Text.GetText'
        self.expire(lambda name, path, member: member == 'GetText')
        nodes = await self.request('atspi.tree', ref=app.ref('0'), get={'text': [text, 0, -1]})
        self.assertEqual([node['name'] for node in nodes], [f'Object {n}' for n in range(41)])
        self.assertNotIn('errors', nodes[0])
        for node in nodes[1:]:
            self.assertEqual(node['errors'], {text: 'Timeout was reached'})

    async def test_one_slow_member_does_not_hide_healthy_children(self):
        app = await self.app({'0': ['1'], '1': []})
        self.expire(lambda name, path, member: path == APP + '0' and member == 'GetRoleName')
        root, child = await self.request('atspi.tree', ref=app.ref('0'))
        self.assertEqual(root['errors'], {A11Y + 'Accessible.GetRoleName': 'Timeout was reached'})
        self.assertEqual(child['name'], 'Object 1')
        self.assertNotIn('errors', child)

    async def test_hung_app_reports_only_calls_that_were_made(self):
        app = await self.app({'0': [str(n) for n in range(1, 41)], **{str(n): [] for n in range(1, 41)}})
        bus = app.bus.get_unique_name()
        calls = self.expire(lambda name, path, member: name == bus and path != APP + '0')
        nodes = await self.request('atspi.tree', ref=app.ref('0'))
        self.assertEqual(len(nodes), 41)
        self.assertEqual(nodes[0]['childCount'], 40)
        unread = [node for node in nodes if 'atspi.tree' in node.get('errors', ())]
        failed = [node for node in nodes[1:] if node not in unread]
        # Only the visits already under way wait for the application.
        self.assertEqual((len(failed), len(unread), len(calls)), (16, 24, 16 * 5))
        self.assertTrue(all(len(node['errors']) == 5 for node in failed))
        self.assertTrue(all(node.keys() == {'ref', 'parent', 'errors'} and len(node['errors']) == 1 for node in unread))

    async def test_subscription_timeout_keeps_both_signal_handlers(self):
        app = await self.app({'0': []})
        events = ['object:state-changed', 'object:text-changed', 'object:property-change']
        expired = self.expire(lambda name, path, member: member == 'RegisterEvent' and self.registered)
        with self.assertRaisesRegex(Failure, 'Timeout was reached') as caught:
            await self.request('atspi.subscribe', events=events)
        self.assertEqual(len(expired), 1)
        self.assertEqual(self.registered, [(events[0], [], '')])
        self.assertTrue(self.client.listening)
        for member in ['StateChanged', 'TextChanged']:
            app.bus.emit_signal(None, APP + '0', A11Y + 'Event.Object', member,
                                V('(siiv)', ('', 1, 0, V('i', 0))))
        self.assertEqual([(await asyncio.wait_for(self.events.get(), 5))['params']['event'] for _ in range(2)],
                         events[:2])
        self.assertEqual(caught.exception.data, {'timedOut': True, 'events': events[:1], 'unconfirmed': events[1],
                                                 'handlerInstalled': True, 'notAttempted': events[2:]})

    async def test_events_are_filtered_and_end_with_the_client(self):
        app, other = await self.app({'0': []}), await self.app({'0': []})
        self.assertFalse(self.client.listening)
        events = ['object:state-changed:focused', 'object:text-changed:insert']
        self.assertEqual(await self.request('atspi.subscribe', events=events, app=app.ref('0')[0]), {'events': events})
        self.assertTrue(self.client.listening)
        self.assertEqual(self.registered, [(event, [], app.ref('0')[0]) for event in events])

        def emit(app, member, detail, data=V('i', 0), tail=V('a{sv}', {})):
            app.bus.emit_signal(None, APP + '0', A11Y + 'Event.Object', member, V.new_tuple(
                V('s', detail), V('i', 1), V('i', 0), V('v', data), tail))

        emit(other, 'StateChanged', 'focused')
        await other.bus.flush()
        emit(app, 'StateChanged', 'enabled')
        emit(app, 'StateChanged', 'focused', tail=V('(so)', app.ref('0')))
        emit(app, 'TextChanged', 'insert/system', V('s', 'hé'), V('a{sv}', {'Name': V('s', 'Field')}))
        ref = list(app.ref('0'))
        first, second = [json.loads(json.dumps(await asyncio.wait_for(self.events.get(), 5))) for _ in range(2)]
        self.assertEqual(first, {'method': 'atspi.event', 'params': {
            'event': 'object:state-changed:focused', 'ref': ref, 'detail1': 1, 'detail2': 0, 'data': 0}})
        self.assertEqual(second['params'], {
            'event': 'object:text-changed:insert:system', 'ref': ref, 'detail1': 1, 'detail2': 0, 'data': 'hé',
            'properties': {'Name': 'Field'}})
        survivor = self.connect()
        await self.request('atspi.subscribe', survivor, events=['object:state-changed'])
        self.client.close()
        self.assertFalse(self.client.listening)
        emit(app, 'StateChanged', 'focused')
        await asyncio.wait_for(self.events.get(), 5)
        await survivor.bus.flush()
        self.assertTrue(self.events.empty())
        self.assertEqual(self.closed, [])

    async def test_cancelled_request_keeps_the_shared_connection(self):
        app = await self.app({'0': []})
        first = asyncio.create_task(self.request(A11Y + 'Accessible.GetRoleName', ref=app.ref('0')))
        second = asyncio.create_task(self.request(A11Y + 'Accessible.GetRoleName', ref=app.ref('0')))
        await asyncio.sleep(0)
        first.cancel()
        self.assertEqual(await second, 'text')
        self.assertTrue(first.cancelled())

    async def test_close_before_connected_leaves_no_connection(self):
        client = self.connect()
        task = asyncio.create_task(self.request(A11Y + 'Accessible.GetChildren', client))
        await asyncio.sleep(0)
        client.close()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertIsNone(client.bus)

    async def test_no_action_after_access_ends_while_connecting(self):
        app = await self.app({'0': []})

        async def check():
            raise asyncio.CancelledError
        with self.assertRaises(asyncio.CancelledError):
            await self.client.dispatch(A11Y + 'Action.DoAction', {'ref': app.ref('0'), 'args': [0]}, check)
        self.assertEqual(app.calls, [])

    async def test_bus_loss_drops_the_client(self):
        with bus_daemon() as (daemon, self.address):
            await self.client.connect()
            daemon.terminate()
            async with asyncio.timeout(5):
                while not self.closed:
                    await asyncio.sleep(.001)
        self.assertEqual(self.closed, ['Accessibility bus disconnected'])


@contextmanager
def bus_daemon():
    with tempfile.TemporaryDirectory() as directory:
        config = Path(directory) / 'bus.xml'
        config.write_text(f'''<busconfig><listen>unix:tmpdir={directory}</listen>
          <policy context="default"><allow user="*"/><allow own="*"/>
          <allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>''')
        with subprocess.Popen(['dbus-daemon', f'--config-file={config}', '--nofork', '--print-address=1'],
                              stdout=subprocess.PIPE, text=True) as daemon:
            try:
                yield daemon, daemon.stdout.readline().strip()
            finally:
                daemon.terminate()


if __name__ == '__main__':
    os.umask(0o077)
    with bus_daemon() as (_, ADDRESS):
        unittest.main()
