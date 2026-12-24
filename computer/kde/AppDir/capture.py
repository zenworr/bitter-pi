"""One frame per request from the ScreenCast session."""
import base64
import json
import os
import sys

import gi

gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, Gio, GLib

if __name__ != '__main__':
    import asyncio
    from bus import DESKTOP, ROOT, SCREEN, Failure, pending

    CAPTURE_TIMEOUT = 20

    # Allow another capture during a stall without starting a process for every queued request.
    slots = asyncio.Semaphore(2)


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
        data, view = await frame(fd, source, portal.streams[source]['size'], region, size, format)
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


async def frame(fd, source, logical, region, size, format):
    # PipeWire can block even in set_state(NULL). A process lets Off stop it without
    # waiting on GStreamer or closing a descriptor still in use by another thread.
    launcher = Gio.SubprocessLauncher.new(Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE)
    launcher.take_fd(os.dup(fd), 3)
    try:
        process = launcher.spawnv([sys.executable, '-I', __file__, str(os.getpid())])
    finally:
        launcher.close()
    try:
        args = json.dumps([source, logical, region, size, format])
        _, output, _ = await pending(process.communicate_utf8_async(args, None))
    except BaseException:
        process.force_exit()
        raise
    if not process.get_successful():
        raise RuntimeError(output or 'Capture process stopped unexpectedly')
    return json.loads(output)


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
        data = GLib.Bytes.new(buffer.extract_dup(layout.offset[0], length))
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


if __name__ == '__main__':
    import ctypes
    import signal

    # Linux PR_SET_PDEATHSIG. Check for a parent exit before prctl took effect too.
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != int(sys.argv[1]):
        sys.exit(1)
    try:
        source, logical, region, size, format = json.load(sys.stdin)
        gi.require_version('Gst', '1.0')
        from gi.repository import Gst
        Gst.init(None)
        pixels = read_frame(rgb_pipeline(f'pipewiresrc fd=3 path={int(source)}'))
        json.dump(image(pixels, logical, region, size, format), sys.stdout)
    except Exception as error:
        sys.stdout.write(str(error))
        sys.exit(1)
