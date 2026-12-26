"""Input batches against a recording D-Bus connection. No desktop or bus needed."""
import asyncio
from pathlib import Path
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, sys.argv.pop(1) if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir'))
import input as module
from bus import Failure
from gi.repository import Gio

LEFT, SHIFT = 272, 0xffe1
VIEW = {'source': 42, 'geometry': 'now', 'logical': [100, 50, 400, 300], 'pixels': [200, 150]}


class Batches(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls = []
        self.fail_at = self.replies = None
        released = lambda name, path, iface, method, args, *_: self.record(method, args, 'released')
        self.portal = SimpleNamespace(bus=SimpleNamespace(call_sync=released), session='/session', geometry='now', absolute_error='',
                                      devices=3, streams={42: {'size': (800, 600)}})
        self.portal.access = SimpleNamespace(portal=self.portal)
        self.input = module.Input(self.portal)
        for name, value in ('call', self.call), ('KDE', False):
            patcher = patch.object(module, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def record(self, method, args, *extra):
        self.calls.append((method.removeprefix('Notify'), *args.unpack()[2:], *extra))

    def call(self, bus, name, path, interface, method, args):
        self.record(method, args)
        future = asyncio.get_running_loop().create_future()
        if self.fail_at == len(self.calls):
            future.set_exception(RuntimeError('refused'))
        elif self.replies is not None:
            self.replies.append(future)
        else:
            future.set_result(None)
        return future

    async def check(self):
        await asyncio.sleep(0)

    def run_batch(self, *events, owner='a', view=None):
        return self.input.dispatch(owner, self.check, {'events': list(events), 'view': view})

    async def test_notification_wire_types(self):
        for signature, args in [('iu', (-1, 1)), ('dd', (-3, 0.25)), ('udd', (2**32 - 1, 1.5, 2))]:
            expected = module.GLib.Variant(f'(oa{{sv}}{signature})', (self.portal.session, {}, *args))
            self.assertEqual(self.input.variant(signature, args), expected)

    async def test_image_pixels_map_through_crop_and_scale(self):
        await self.run_batch({'type': 'move', 'x': 0, 'y': 0}, {'type': 'move', 'x': 199, 'y': 149}, view=VIEW)
        self.assertEqual(self.calls, [('PointerMotionAbsolute', 42, 101, 51), ('PointerMotionAbsolute', 42, 499, 349)])

    async def test_drag_keys_and_scroll_keep_order(self):
        result = await self.run_batch(
            {'type': 'button', 'button': LEFT, 'down': True}, {'type': 'move', 'dx': 5, 'dy': -2},
            {'type': 'button', 'button': LEFT, 'down': False}, {'type': 'key', 'keysym': 'Shift_L', 'down': True},
            {'type': 'text', 'text': 'é\n'}, {'type': 'key', 'keysym': 'Shift_L', 'down': False},
            {'type': 'key', 'keycode': 30}, {'type': 'scroll', 'dx': 1, 'dy': 2},
            {'type': 'wait', 'ms': 1})
        self.assertEqual(result, {'submitted': 9})
        self.assertEqual(self.calls, [
            ('PointerButton', LEFT, 1), ('PointerMotion', 5, -2), ('PointerButton', LEFT, 0),
            ('KeyboardKeysym', SHIFT, 1), ('KeyboardKeysym', 0xe9, 1), ('KeyboardKeysym', 0xe9, 0),
            ('KeyboardKeysym', 0xff0d, 1), ('KeyboardKeysym', 0xff0d, 0), ('KeyboardKeysym', SHIFT, 0),
            ('KeyboardKeycode', 30, 1), ('KeyboardKeycode', 30, 0), ('PointerAxis', 1, 2)])

    async def test_positive_scroll_means_down_on_plasma(self):
        with patch.object(module, 'KDE', True):
            await self.run_batch({'type': 'scroll', 'dx': 30, 'dy': 40})
        self.assertEqual(self.calls, [('PointerAxis', 30, -40)])

    async def test_malformed_batches_send_nothing(self):
        good = {'type': 'button', 'button': LEFT}
        cases = [({'type': 'tap'}, VIEW), ({'type': 'move', 'x': 200, 'y': 0}, VIEW),
                 ({'type': 'move', 'x': 1, 'y': 1}, None), ({'type': 'move', 'x': 1, 'y': 1}, {k: VIEW[k] for k in ('geometry', 'source')}),
                 ({'type': 'move', 'x': 1}, VIEW),
                 ({'type': 'move', 'dx': float('nan'), 'dy': 0}, None), ({'type': 'button', 'button': LEFT, 'down': 1}, None),
                 ({'type': 'key', 'keysym': 'Contrl_L'}, None), ({'type': 'key'}, None), ({'type': 'text', 'text': '\x1b'}, None),
                 ({'type': 'scroll', 'steps': [1, 0]}, None), ({'type': 'wait', 'ms': -1}, None),
                 ({'type': 'button', 'button': 2 ** 40}, None), (3, None)]
        for event, view in cases:
            with self.subTest(event=event), self.assertRaisesRegex(Failure, r'events\[1\]'):
                await self.run_batch(good, event, view=view)
        self.portal.devices = 2
        with self.assertRaisesRegex(Failure, 'Keyboard access was not granted'):
            await self.run_batch({'type': 'text', 'text': 'a'})
        self.assertEqual(self.calls, [])

    async def test_outdated_view_rejects_clicks_and_releases_held_input(self):
        click = {'type': 'button', 'button': LEFT}
        for view in {**VIEW, 'geometry': 'old'}, {**VIEW, 'source': 7}, {}, 'view':
            self.calls.clear()
            await self.run_batch({'type': 'key', 'keysym': 'Shift_L', 'down': True})
            with self.subTest(view=view), self.assertRaisesRegex(Failure, 'view') as raised:
                await self.run_batch(click, view=view)
            self.assertEqual(raised.exception.data, {'submitted': 0, 'uncertain': False})
            self.assertEqual(self.calls, [('KeyboardKeysym', SHIFT, 1), ('KeyboardKeysym', SHIFT, 0, 'released')])

    async def test_unexpected_params_cannot_bypass_release(self):
        await self.run_batch({'type': 'key', 'keysym': 'Shift_L', 'down': True})
        with self.assertRaises(Failure) as raised:
            await self.input.dispatch('a', self.check, {'owner': 'b', 'events': []})
        self.assertEqual(raised.exception.data, {'submitted': 0, 'uncertain': False})
        self.assertEqual(self.calls[-1], ('KeyboardKeysym', SHIFT, 0, 'released'))

    async def test_unproven_coordinate_mapping_refuses_only_absolute_moves(self):
        self.portal.absolute_error = 'Scaled display'
        click = {'type': 'button', 'button': LEFT}
        with self.assertRaisesRegex(Failure, 'Scaled display') as raised:
            await self.run_batch(click, {'type': 'move', 'x': 1, 'y': 1}, view=VIEW)
        self.assertEqual((raised.exception.data, self.calls), ({'submitted': 0, 'uncertain': False}, []))
        self.assertEqual(await self.run_batch({'type': 'move', 'dx': 1, 'dy': 1}, click, view=VIEW), {'submitted': 2})

    async def test_failure_reports_progress_and_releases(self):
        self.fail_at = 2
        with self.assertRaises(Failure) as raised:
            await self.run_batch({'type': 'button', 'button': LEFT, 'down': True}, {'type': 'move', 'dx': 1, 'dy': 1},
                                 {'type': 'button', 'button': LEFT, 'down': False})
        self.assertEqual(raised.exception.data, {'submitted': 1, 'uncertain': True})
        self.assertEqual(self.calls[2:], [('PointerButton', LEFT, 0, 'released')])
        self.assertEqual(self.input.holding, {})

    async def test_failed_first_check_releases_only_its_owner_after_the_batch_ahead(self):
        shift = {'type': 'key', 'keysym': 'Shift_L'}
        await self.run_batch({'type': 'button', 'button': LEFT, 'down': True}, owner='b')
        self.replies = []
        ahead = asyncio.create_task(self.run_batch(dict(shift, down=True)))
        async with asyncio.timeout(1):
            while not self.replies:
                await asyncio.sleep(0)

        async def refuse():
            raise RuntimeError('Timeout was reached')

        late = asyncio.create_task(self.input.dispatch('a', refuse, {'events': [dict(shift, down=False)]}))
        await asyncio.sleep(.01)
        self.assertEqual(self.calls[1:], [('KeyboardKeysym', SHIFT, 1)])
        self.replies.pop().set_result(None)
        self.assertEqual(await ahead, {'submitted': 1})
        with self.assertRaisesRegex(Failure, 'Timeout was reached') as raised:
            await late
        self.assertEqual(raised.exception.data, {'submitted': 0, 'uncertain': False})
        self.assertEqual(self.calls[2:], [('KeyboardKeysym', SHIFT, 0, 'released')])
        self.assertEqual(self.input.holding, {'b': 1})

    async def test_held_input_lasts_until_its_connection_releases(self):
        await self.run_batch({'type': 'button', 'button': LEFT, 'down': True},
                             {'type': 'key', 'keysym': 'Shift_L', 'down': True})
        await self.run_batch({'type': 'move', 'dx': 1, 'dy': 1}, owner='b')
        self.input.release('b')
        self.assertEqual(len(self.calls), 3)
        self.input.release('a')
        self.input.release()
        self.assertEqual(self.calls[3:], [('KeyboardKeysym', SHIFT, 0, 'released'), ('PointerButton', LEFT, 0, 'released')])

    async def test_one_failed_release_does_not_skip_the_rest_or_mask_the_batch_error(self):
        await self.run_batch({'type': 'button', 'button': LEFT, 'down': True},
                             {'type': 'key', 'keycode': 30, 'down': True})
        record = self.portal.bus.call_sync

        def fail_first(*args):
            record(*args)
            if len(self.calls) == 3:
                raise module.GLib.Error('refused')

        self.portal.bus.call_sync = fail_first
        with self.assertRaisesRegex(Failure, 'Unknown type'):
            await self.run_batch({'type': 'bad'})
        self.input.release()
        self.assertEqual(self.calls[2:], [('KeyboardKeycode', 30, 0, 'released'),
                                          ('PointerButton', LEFT, 0, 'released')])

    async def test_stalled_releases_share_one_budget_across_clients_on_stop(self):
        for owner, start in (('a', 10), ('b', 20)):
            await self.run_batch(*({'type': 'key', 'keycode': i, 'down': True}
                                   for i in range(start, start + 10)), owner=owner)
        elapsed = 0
        attempts = []

        def stall(name, path, iface, method, args, reply, flags, timeout, cancellable):
            nonlocal elapsed
            self.assertGreater(timeout, 0)
            elapsed += timeout
            attempts.append(args.unpack()[2])
            raise module.GLib.Error('timeout')

        self.portal.bus.call_sync = stall
        self.portal.access.portal = None
        with patch.object(module, 'monotonic_ns', lambda: elapsed * 1_000_000):
            self.input.release('a')
            self.input.release('b')
            self.input.release()
        self.assertLessEqual(elapsed, 500)
        self.assertEqual(self.input.holding, {})
        self.assertCountEqual(attempts, range(10, 30))

    async def test_disconnect_still_sends_every_release_after_the_wait_budget_expires(self):
        await self.run_batch({'type': 'button', 'button': LEFT, 'down': True},
                             *({'type': 'key', 'keycode': i, 'down': True} for i in range(29)))
        elapsed = 0
        attempts = []
        queued = []

        def stall(name, path, iface, method, args, reply, flags, timeout, cancellable):
            nonlocal elapsed
            self.assertLess(elapsed, 500)
            elapsed += timeout + 5  # Scheduling overhead, even when the bus honors the timeout.
            attempts.append((method, *args.unpack()[2:]))
            raise module.GLib.Error('timeout')

        def send(message, flags):
            self.assertTrue(message.get_flags() & Gio.DBusMessageFlags.NO_REPLY_EXPECTED)
            self.assertEqual(message.get_destination(), module.DESKTOP)
            self.assertEqual(message.get_path(), module.ROOT)
            self.assertEqual(message.get_interface(), module.REMOTE)
            queued.append((message.get_member(), *message.get_body().unpack()[2:]))

        self.portal.bus.call_sync = stall
        self.portal.bus.send_message = send
        with patch.object(module, 'monotonic_ns', lambda: elapsed * 1_000_000):
            self.input.release('a')
            self.input.release('a')
        self.assertLessEqual(elapsed, 505)
        self.assertEqual(queued[-1], ('NotifyPointerButton', LEFT, 0))
        self.assertEqual(attempts + queued, [('NotifyKeyboardKeycode', i, 0) for i in reversed(range(29))] +
                         [('NotifyPointerButton', LEFT, 0)])
        await self.run_batch({'type': 'button', 'button': LEFT, 'down': True}, owner='b')
        self.input.release('a')
        self.assertEqual(len(attempts) + len(queued), 30)

    async def test_other_owners_holds_reject_the_whole_batch_even_for_text_or_raw_up(self):
        key = {'type': 'key', 'keysym': 'a'}
        button = {'type': 'button', 'button': LEFT}
        await self.run_batch(dict(key, down=True), dict(button, down=True))
        for conflict in (key, dict(key, down=True), dict(key, down=False), button, dict(button, down=False),
                         {'type': 'text', 'text': 'xyzab'}):
            with self.subTest(conflict=conflict), self.assertRaisesRegex(Failure, 'another connection') as raised:
                await self.run_batch({'type': 'move', 'dx': 1, 'dy': 2}, conflict, owner='b')
            self.assertEqual(raised.exception.data, {'submitted': 0, 'uncertain': False})
        self.assertEqual(self.calls, [('KeyboardKeysym', 97, 1), ('PointerButton', LEFT, 1)])
        # Raw up remains legal without a conflicting hold. Keycode 97 isn't keysym 97.
        await self.run_batch({'type': 'key', 'keycode': 97, 'down': False}, owner='b')
        self.assertEqual(self.input.holding, {'a': 2})
        await self.run_batch(dict(key, down=True), dict(key, down=False))
        self.assertEqual(self.input.holding, {'a': 1})
        self.input.release('a')
        await self.run_batch(button, owner='b')
        self.assertEqual(self.input.holding, {})
        self.assertEqual(self.calls[2:], [('KeyboardKeycode', 97, 0), ('KeyboardKeysym', 97, 1),
                                          ('KeyboardKeysym', 97, 0), ('PointerButton', LEFT, 0, 'released'),
                                          ('PointerButton', LEFT, 1), ('PointerButton', LEFT, 0)])

    async def test_disconnect_leaves_another_owners_pending_press_alone(self):
        await self.run_batch({'type': 'button', 'button': LEFT, 'down': True})
        self.replies = []
        batch = asyncio.create_task(self.run_batch({'type': 'key', 'keysym': 'a', 'down': True}, owner='b'))
        async with asyncio.timeout(1):
            while not self.replies:
                await asyncio.sleep(0)
        self.input.release('a')
        self.assertEqual(self.calls[2:], [('PointerButton', LEFT, 0, 'released')])
        self.assertEqual(self.input.holding, {'b': 1})
        self.replies.pop().set_result(None)
        await batch
        self.input.release('b')
        self.assertEqual(self.calls[3:], [('KeyboardKeysym', 97, 0, 'released')])
        self.assertEqual(self.input.holding, {})

    async def test_cancelled_press_retries_even_without_synchronous_disconnect(self):
        self.replies = []
        batch = asyncio.create_task(self.run_batch({'type': 'key', 'keysym': 'a'}))
        async with asyncio.timeout(1):
            while not self.replies:
                await asyncio.sleep(0)
        batch.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await batch
        self.assertEqual(self.calls[1:], [('KeyboardKeysym', 97, 0, 'released')] * 2)
        self.assertEqual(self.input.holding, {})

    async def test_cancellation_during_wait_releases_and_unblocks_the_next_batch(self):
        first = asyncio.create_task(self.run_batch({'type': 'button', 'button': LEFT, 'down': True},
                                                   {'type': 'wait', 'ms': 60000}, {'type': 'move', 'dx': 9, 'dy': 9}))
        second = asyncio.create_task(self.run_batch({'type': 'move', 'dx': 1, 'dy': 1}, owner='b'))
        for _ in range(20):
            await asyncio.sleep(0)
        self.assertEqual(self.calls, [('PointerButton', LEFT, 1)])
        first.cancel()
        await second
        with self.assertRaises(asyncio.CancelledError):
            await first
        self.assertEqual(self.calls[1:], [('PointerButton', LEFT, 0, 'released'), ('PointerMotion', 1, 1)])

    async def test_queued_batch_sends_nothing_after_its_session_ends(self):
        first = asyncio.create_task(self.run_batch({'type': 'wait', 'ms': 60000}))
        second = asyncio.create_task(self.run_batch({'type': 'move', 'x': 1, 'y': 1}, owner='b', view=VIEW))
        for _ in range(5):
            await asyncio.sleep(0)
        # Access.stop cancels every request in one turn.
        first.cancel()
        second.cancel()
        await asyncio.gather(first, second, return_exceptions=True)
        self.assertEqual(self.calls, [])

    async def test_large_batches_are_not_packed_up_front(self):
        started = time.perf_counter()
        steps = self.input.prepare([{'type': 'text', 'text': 'aé' * 500_000}] + [{'type': 'button', 'button': LEFT}] * 30_000, None)
        self.assertLess(time.perf_counter() - started, 0.5)
        self.assertEqual([args for _, _, args, _ in next(iter(steps[0]))], [(97, 1), (97, 0)])

    async def test_release_waits_for_its_press_to_be_handled(self):
        self.replies = []
        batch = asyncio.create_task(self.run_batch({'type': 'key', 'keysym': 'a'}))
        await asyncio.sleep(.01)
        self.assertEqual(self.calls, [('KeyboardKeysym', 97, 1)])
        self.replies.pop().set_result(None)
        await asyncio.sleep(.01)
        self.assertEqual(self.calls[1:], [('KeyboardKeysym', 97, 0)])
        self.replies.pop().set_result(None)
        await batch
        self.input.release()
        self.assertEqual(len(self.calls), 2)

    async def test_disconnect_during_a_press_releases_again_in_case_the_first_overtakes(self):
        self.replies = []
        batch = asyncio.create_task(self.run_batch({'type': 'key', 'keysym': 'a'}))
        await asyncio.sleep(.01)
        batch.cancel()
        self.input.release('a')
        await asyncio.gather(batch, return_exceptions=True)
        self.assertEqual(self.calls[1:], [('KeyboardKeysym', 97, 0, 'released')] * 2)


if __name__ == '__main__':
    unittest.main()
