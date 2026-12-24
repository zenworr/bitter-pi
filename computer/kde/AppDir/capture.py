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
        if not output:
            raise RuntimeError('Capture process stopped unexpectedly')
        result = json.loads(output)
        if isinstance(result, str):
            raise RuntimeError(result)
        return result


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


def read_frame(pipeline):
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
        # Own the RGB bytes after releasing the sample and stopping the pipeline.
        length = (info.height - 1) * stride + info.width * 3
        ok, mapping = buffer.map(Gst.MapFlags.READ)
        if not ok:
            raise RuntimeError('Cannot map captured frame')
        try:
            offset = layout.offset[0]
            data = GLib.Bytes.new(bytes(mapping.data[offset:offset + length]))
        finally:
            buffer.unmap(mapping)
        return GdkPixbuf.Pixbuf.new_from_bytes(data, GdkPixbuf.Colorspace.RGB, False, 8,
                                               info.width, info.height, stride)
    finally:
        pipeline.set_state(Gst.State.NULL)


def image(pixels, logical, region, size, format):
    width, height = logical
    w, h = pixels.get_width(), pixels.get_height()
    region = [0, 0, w, h] if region is None else region
    if len(region) != 4 or not all(type(n) is int for n in region):
        raise ValueError('region must be [x, y, width, height] in whole pixels')
    x, y, cw, ch = region
    if not (0 <= x < x + cw <= w and 0 <= y < y + ch <= h):
        raise ValueError(f'region is outside the {w}×{h} frame')
    crop = pixels.new_subpixbuf(x, y, cw, ch)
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
        pixels = read_frame(rgb_pipeline(f'pipewiresrc fd={fd} path={int(source)}'))
    finally:
        os.close(fd)
    client.sendall(json.dumps(image(pixels, logical, region, size, format)).encode())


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
            message, fds, _, _ = socket.recv_fds(channel, 1, 2, socket.MSG_CMSG_CLOEXEC)
            if not message:
                break
            remote, reply = fds
            with socket.socket(fileno=reply) as client:
                try:
                    serve(client, remote)
                except Exception as error:
                    client.sendall(json.dumps(str(error)).encode())
                    sys.exit(1)
