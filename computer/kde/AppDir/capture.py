"""One frame per request from the ScreenCast session."""
import base64
import json
import os
import socket
import sys

import gi

gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, Gio, GLib

if __name__ != '__main__':
    import asyncio
    from bus import DESKTOP, ROOT, SCREEN, Failure, pending

    CAPTURE_TIMEOUT = 20
    IDLE_SECONDS = 30

    # Allow another capture during a stall without starting a process for every queued request.
    slots = asyncio.Semaphore(2)
    workers = {}


async def capture(portal, check, source=None, region=None, size=None, format='png'):
    if source is None and len(portal.streams) == 1:
        source, = portal.streams
    if source not in portal.streams:
        raise ValueError(f'Expected a source from capabilities: {list(portal.streams)}')
    if format not in ('png', 'jpeg'):
        raise ValueError('format must be png or jpeg')
    async with slots:
        try:
            async with asyncio.timeout(CAPTURE_TIMEOUT):
                return await take_frame(portal, check, source, region, size, format)
        except TimeoutError:
            raise Failure(f'Linux capture timed out after {CAPTURE_TIMEOUT} seconds', timedOut=True) from None


async def take_frame(portal, check, source, region, size, format):
    await check()
    reply, fds = await pending(portal.bus.call_with_unix_fd_list(
        DESKTOP, ROOT, SCREEN, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (portal.session, {})),
        None, 0, -1, None))
    fd = fds.get(reply.unpack()[0])
    try:
        data, view = await frame(portal, fd, source, portal.streams[source]['size'], region, size, format)
    finally:
        os.close(fd)
    # A layout change or lock ends the session, so this view cannot outlive its geometry.
    await check()
    return {'data': data, 'mimeType': 'image/' + format,
            'view': {'source': source, 'geometry': portal.geometry, **view}}


def rgb_pipeline(source):
    gi.require_version('Gst', '1.0')
    from gi.repository import Gst
    return Gst.parse_launch(f'{source} num-buffers=1 ! videoconvert ! video/x-raw,format=RGB ! '
                            'appsink name=sink wait-on-eos=false sync=false')


class Worker:
    # PipeWire can block even in set_state(NULL). Reuse Python and Gst, never the
    # remote or pipeline. One outstanding request per process; cancel kills it.
    def __init__(self):
        self.expiry = None
        self.channel, child = socket.socketpair()
        self.channel.setblocking(False)
        launcher = Gio.SubprocessLauncher.new(Gio.SubprocessFlags.NONE)
        launcher.take_fd(child.detach(), 3)
        try:
            self.process = launcher.spawnv([sys.executable, '-I', __file__, str(os.getpid())])
        except BaseException:
            self.channel.close()
            raise
        finally:
            launcher.close()

    def stop(self):
        if self.expiry:
            self.expiry.cancel()
        self.process.force_exit()
        self.channel.close()

    async def request(self, fd, args):
        loop = asyncio.get_running_loop()
        # A separate reply socket gives every request its own EOF boundary.
        client, child = socket.socketpair()
        with client, child:
            client.setblocking(False)
            socket.send_fds(self.channel, [b'!'], [fd, child.fileno()])
            child.close()
            await loop.sock_sendall(client, json.dumps(args).encode())
            client.shutdown(socket.SHUT_WR)
            output = bytearray()
            while chunk := await loop.sock_recv(client, 256 * 1024):
                output.extend(chunk)
        # Base64 contains no newlines. Require a complete JSON trailer before
        # returning any pixels, even if the worker died mid-write.
        split = output.find(b'\n')
        if split < 0:
            raise RuntimeError('Capture process stopped unexpectedly')
        view = json.loads(output[split + 1:])
        if isinstance(view, str):
            raise RuntimeError(view)
        return str(memoryview(output)[:split], 'ascii'), view


def stop_capture(portal):
    for worker in workers.pop(portal, ()):
        worker.stop()


async def frame(portal, fd, source, logical, region, size, format):
    pool = workers.setdefault(portal, set())
    for worker in tuple(pool):
        if worker.expiry is None:
            continue
        worker.expiry.cancel()
        worker.expiry = None
        if worker.process.get_identifier() is not None:
            break
        # Already reaped while idle (for example under memory pressure).
        worker.channel.close()
        pool.remove(worker)
    else:
        worker = Worker()
        pool.add(worker)

    def discard():
        pool.discard(worker)
        worker.stop()

    try:
        result = await worker.request(fd, [source, logical, region, size, format])
    except BaseException:
        discard()
        raise
    # Keep imports warm between calls, not for the lifetime of an indefinite grant.
    worker.expiry = asyncio.get_running_loop().call_later(IDLE_SECONDS, discard)
    return result


def read_frame(pipeline, region=None):
    gi.require_version('GstVideo', '1.0')
    from gi.repository import Gst, GstVideo
    try:
        pipeline.set_state(Gst.State.PLAYING)
        message = pipeline.get_bus().timed_pop_filtered(Gst.CLOCK_TIME_NONE, Gst.MessageType.ERROR | Gst.MessageType.EOS)
        if message.type == Gst.MessageType.ERROR:
            raise message.parse_error()[0]
        sample = pipeline.get_by_name('sink').emit('try-pull-sample', 0)
        if sample is None:
            raise RuntimeError('End of stream before first frame')
        buffer = sample.get_buffer()
        info = GstVideo.VideoInfo.new_from_caps(sample.get_caps())
        layout = GstVideo.buffer_get_video_meta(buffer) or info
        stride = layout.stride[0]
        # Only copy rows touched by the crop. Slicing mapping.data alone can
        # materialize the entire desktop on systems without Gst overrides.
        w, h = info.width, info.height
        x, y, cw, ch = area(w, h, region)
        offset = layout.offset[0] + y * stride + x * 3
        length = (ch - 1) * stride + cw * 3
        if stride < w * 3 or offset + length > buffer.get_size():
            raise RuntimeError('Invalid captured frame layout')
        if offset or length != buffer.get_size():
            buffer = buffer.copy_region(Gst.BufferCopyFlags.MEMORY, offset, length)
        ok, mapping = buffer.map(Gst.MapFlags.READ)
        if not ok:
            raise RuntimeError('Cannot map captured frame')
        try:
            data = GLib.Bytes.new(bytes(mapping.data))
        finally:
            buffer.unmap(mapping)
        pixels = GdkPixbuf.Pixbuf.new_from_bytes(data, GdkPixbuf.Colorspace.RGB, False, 8, cw, ch, stride)
        return pixels, (w, h)
    finally:
        pipeline.set_state(Gst.State.NULL)


def area(w, h, region):
    region = [0, 0, w, h] if region is None else region
    if len(region) != 4 or not all(type(n) is int for n in region):
        raise ValueError('region must be [x, y, width, height] in whole pixels')
    x, y, cw, ch = region
    if not (0 <= x < x + cw <= w and 0 <= y < y + ch <= h):
        raise ValueError(f'region is outside the {w}×{h} frame')
    return x, y, cw, ch


def image(crop, frame, logical, region, size, format):
    width, height = logical
    w, h = frame
    x, y, cw, ch = (0, 0, w, h) if region is None else region
    if size is not None:
        if len(size) != 2 or not all(type(n) is int and n > 0 for n in size):
            raise ValueError('size must be [width, height] in positive whole pixels')
        crop = crop.scale_simple(*size, GdkPixbuf.InterpType.BILINEAR)
        if crop is None:
            raise MemoryError('Not enough memory for the requested size')
    # Fast lossless compression: default PNG compression can cost more than acquiring a 4K frame.
    keys, values = (['compression'], ['1']) if format == 'png' else ([], [])
    _, data = crop.save_to_bufferv(format, keys, values)
    return base64.b64encode(data).decode(), {
        'frame': [w, h], 'pixels': [crop.get_width(), crop.get_height()],
        'logical': [x * width / w, y * height / h, cw * width / w, ch * height / h]}


def serve(client, fd):
    try:
        with client.makefile('rb') as request:
            source, logical, region, size, format = json.load(request)
        pixels, frame = read_frame(rgb_pipeline(f'pipewiresrc fd={fd} path={int(source)}'), region)
    finally:
        os.close(fd)
    data, view = image(pixels, frame, logical, region, size, format)
    client.sendall(data.encode('ascii'))
    client.sendall(b'\n' + json.dumps(view).encode())


if __name__ == '__main__':
    import ctypes
    import signal

    # Linux PR_SET_PDEATHSIG. Check for a parent exit before prctl took effect too.
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != int(sys.argv[1]):
        sys.exit(1)
    gi.require_version('Gst', '1.0')
    from gi.repository import Gst
    Gst.init(None)
    with socket.socket(fileno=3) as channel:
        while True:
            message, fds, _, _ = socket.recv_fds(channel, 1, 2)
            if not message:
                break
            # Python 3.13 recv_fds ignores MSG_CMSG_CLOEXEC.
            for fd in fds:
                os.set_inheritable(fd, False)
            remote, reply = fds
            with socket.socket(fileno=reply) as client:
                try:
                    serve(client, remote)
                except Exception as error:
                    client.sendall(b'\n' + json.dumps(str(error)).encode())
                    sys.exit(1)
