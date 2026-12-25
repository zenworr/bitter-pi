"""Image geometry, synthetic frames and a silent socket in place of a PipeWire server."""
import asyncio
import base64
import gc
import os
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock, patch

import gi.events

sys.path.insert(0, sys.argv.pop(1) if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir'))
from bus import Failure
from capture import __file__ as capture_script
from capture import area, capture, frame, image, read_frame, rgb_pipeline, stop_capture, workers
from gi.repository import GdkPixbuf, GLib

try:
    gi.require_version('Gst', '1.0')
    gi.require_version('GstVideo', '1.0')
    from gi.repository import Gst, GstVideo
    Gst.init(None)
except ValueError:
    Gst = None


def decode(data, format='png'):
    loader = GdkPixbuf.PixbufLoader.new_with_type(format)
    loader.write(base64.b64decode(data))
    loader.close()
    return loader.get_pixbuf()


class Geometry(unittest.TestCase):
    def setUp(self):
        self.pixels = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, 1200, 900)
        self.pixels.fill(0x112233ff)

    def test_crop_and_resize_keep_the_logical_area(self):
        region = [30, 60, 150, 300]
        crop = self.pixels.new_subpixbuf(*region)
        for format in 'png', 'jpeg':
            data, view = image(crop, (1200, 900), (800, 600), region, [25, 50], format)
            self.assertEqual(view, {'frame': [1200, 900], 'pixels': [25, 50], 'logical': [20, 40, 100, 200]})
            decoded = decode(data, format)
            self.assertEqual((decoded.get_width(), decoded.get_height()), (25, 50))

    def test_png_preserves_pixels_across_padded_rows(self):
        region = [5, 6, 51, 27]
        data, _ = image(self.pixels.new_subpixbuf(*region), (1200, 900), (800, 600), region, None, 'png')
        decoded = decode(data)
        stride = decoded.get_rowstride()
        for y in range(27):
            self.assertEqual(decoded.get_pixels()[y * stride:y * stride + 153], bytes.fromhex('112233') * 51)

    def test_refuses_areas_it_would_have_to_adjust(self):
        for region, size in [([.5, 0, 9, 9], None), ([0, 0, 1201, 9], None), ([0, 0, 0, 9], None), ([-1, 0, 9, 9], None),
                             ([0, 0, 9], None), (None, [0, 9]), (None, [9.5, 9]), (None, [9])]:
            with self.subTest(region=region, size=size), self.assertRaises(ValueError):
                area(1200, 900, region)
                image(self.pixels, (1200, 900), (800, 600), region, size, 'png')


class Watchdog(unittest.IsolatedAsyncioTestCase):
    async def test_stalled_portal_and_child_release_both_slots(self):
        portal = Mock(session='/test', streams={42: {'size': [640, 480]}}, geometry='g')
        opening, reading = asyncio.Future(), asyncio.Future()
        reply, fds = Mock(), Mock()
        reply.unpack.return_value = (0,)
        fds.get.side_effect = lambda _: os.open(os.devnull, os.O_RDONLY)
        ready = asyncio.Future()
        ready.set_result((reply, fds))
        portal.bus.call_with_unix_fd_list.side_effect = [opening, ready, ready]
        descriptors = []

        async def stalled(owner, fd, *args):
            self.assertIs(owner, portal)
            descriptors.append(fd)
            if len(descriptors) == 1:
                await reading
            return 'data', {}

        with patch('capture.CAPTURE_TIMEOUT', .05), patch('capture.pending', lambda f: f), \
                patch('capture.frame', stalled), patch('capture.slots', asyncio.Semaphore(2)):
            results = await asyncio.gather(*(capture(portal, AsyncMock()) for _ in range(3)), return_exceptions=True)
        for fd in descriptors:
            with self.assertRaises(OSError):
                os.fstat(fd)
        self.assertTrue(opening.cancelled() and reading.cancelled())
        for error in results[:2]:
            self.assertIsInstance(error, Failure)
            self.assertEqual(error.data, {'timedOut': True})
            self.assertIn('Linux capture timed out', str(error))
        self.assertEqual(results[2]['data'], 'data')


@unittest.skipUnless(Gst, 'GStreamer bindings are not installed')
class Frames(unittest.TestCase):
    def test_row_padding_and_offset(self):
        for case in (7, 0, 24), (9, 16, 40):
            self.frame(*case, None)
            self.frame(*case, [2, 1, case[0] - 2, 4])
            self.frame(*case, [3, 2, 1, 1])

    def frame(self, width, offset, stride, region, height=5):
        rows = [bytes(n for x in range(width) for n in (x, y, 123)) for y in range(height)]
        pipeline = rgb_pipeline(f'appsrc name=src is-live=true caps=video/x-raw,format=RGB,'
                                f'width={width},height={height},framerate=1/1')
        buffer = Gst.Buffer.new_wrapped(bytes(offset) + b''.join(row.ljust(stride, b'\xff') for row in rows))
        if offset:
            GstVideo.buffer_add_video_meta_full(buffer, 0, GstVideo.VideoFormat.RGB, width, height, 1,
                                                [offset, 0, 0, 0], [stride, 0, 0, 0])
        self.assertEqual(pipeline.get_by_name('src').emit('push-buffer', buffer), Gst.FlowReturn.OK)
        pixels, frame = read_frame(pipeline, region)
        del pipeline, buffer
        gc.collect()
        data, view = image(pixels, frame, (width * 2, height * 2), region, None, 'png')
        x, y, w, h = region or [0, 0, width, height]
        self.assertEqual(view, {'frame': [width, height], 'pixels': [w, h], 'logical': [2 * x, 2 * y, 2 * w, 2 * h]})
        decoded = decode(data)
        for n, row in enumerate(rows[y:y + h]):
            start = n * decoded.get_rowstride()
            self.assertEqual(decoded.get_pixels()[start:start + w * 3], row[x * 3:(x + w) * 3])

    def child(self, portal):
        worker, = workers[portal]
        process = Path('/proc') / worker.process.get_identifier()
        self.assertTrue(process.exists())
        return process

    async def wait_reaped(self, process):
        while process.exists():
            await asyncio.sleep(.01)

    def test_reuses_child_but_not_the_frame_or_remote(self):
        if not Gst.ElementFactory.find('videotestsrc'):
            self.skipTest('GStreamer test source is not installed')
        with TemporaryDirectory() as directory:
            script = Path(directory) / 'capture.py'
            code = Path(capture_script).read_text()
            code = code.replace('pipewiresrc fd={fd} path={int(source)}', 'videotestsrc pattern={int(source)}')
            script.write_text(code)
            with patch('capture.__file__', str(script)), \
                    asyncio.Runner(loop_factory=lambda: gi.events.GLibEventLoop(GLib.MainContext.default())) as runner:
                runner.run(asyncio.wait_for(self.reuse(), 5))

    async def reuse(self):
        children = set()
        portal = Mock()
        try:
            for source, color in [(4, b'\xff\x00\x00'), (6, b'\x00\x00\xff')]:  # red, blue
                client, peer = socket.socketpair()
                with client, peer:
                    peer.setblocking(False)
                    data, _ = await frame(portal, client.fileno(), source, [320, 240], None, None, 'png')
                    children.add(self.child(portal))
                    self.assertEqual(decode(data).get_pixels()[:3], color)
                    client.close()
                    self.assertEqual(await asyncio.get_running_loop().sock_recv(peer, 1), b'')
            self.assertEqual(len(children), 1)
            client, peer = socket.socketpair()
            with client, peer, patch('capture.IDLE_SECONDS', .05):
                await frame(portal, client.fileno(), 4, [320, 240], None, None, 'png')
                await self.wait_reaped(next(iter(children)))
                self.assertFalse(workers[portal])
                await frame(portal, client.fileno(), 6, [320, 240], None, None, 'png')
                restarted = self.child(portal)
                worker, = workers[portal]
                worker.process.force_exit()
                await self.wait_reaped(restarted)
                data, _ = await frame(portal, client.fileno(), 4, [320, 240], None, None, 'png')
                self.assertEqual(decode(data).get_pixels()[:3], b'\xff\x00\x00')
                restarted = self.child(portal)
        finally:
            stop_capture(portal)
        await self.wait_reaped(restarted)

    def test_disconnect_during_pipewire_startup(self):
        if not Gst.ElementFactory.find('pipewiresrc'):
            self.skipTest('GStreamer PipeWire plugin is not installed')
        with asyncio.Runner(loop_factory=lambda: gi.events.GLibEventLoop(GLib.MainContext.default())) as runner:
            runner.run(asyncio.wait_for(self.stalled(), 5))

    async def stalled(self):
        loop = asyncio.get_running_loop()
        client, peer = socket.socketpair()
        with client, peer:
            peer.setblocking(False)
            portal = Mock()
            self.addCleanup(stop_capture, portal)
            task = asyncio.create_task(frame(portal, client.fileno(), 42, [640, 480], None, None, 'png'))
            # Never answer the PipeWire handshake. Off and connection_lost both cancel.
            self.assertTrue(await loop.sock_recv(peer, 65536))
            process = self.child(portal)
            client.close()
            task.cancel()
            loop.call_soon(task.cancel)
            with self.assertRaises(asyncio.CancelledError):
                await task
            await self.wait_reaped(process)
            # The child may have sent more than one message before it stopped.
            try:
                while await loop.sock_recv(peer, 65536):
                    pass
            except ConnectionResetError:
                pass


if __name__ == '__main__':
    unittest.main()
