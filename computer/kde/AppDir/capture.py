"""One frame per request from the ScreenCast session."""
import asyncio
import base64
import os

import gi

gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, GLib

from bus import DESKTOP, ROOT, SCREEN, pending


async def capture(portal, check, source=None, region=None, size=None, format='png'):
    if source is None and len(portal.streams) == 1:
        source, = portal.streams
    if source not in portal.streams:
        raise ValueError(f'Expected a source from capabilities: {list(portal.streams)}')
    if format not in ('png', 'jpeg'):
        raise ValueError('format must be png or jpeg')
    await check()
    reply, fds = await pending(portal.bus.call_with_unix_fd_list(
        DESKTOP, ROOT, SCREEN, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (portal.session, {})),
        None, 0, -1, None))
    fd = fds.get(reply.unpack()[0])
    try:
        pixels = await frame(fd, source)
    finally:
        os.close(fd)
    # Encoding a large frame takes long enough to delay the Off button.
    data, view = await asyncio.to_thread(image, pixels, portal.streams[source]['size'], region, size, format)
    # A layout change or lock ends the session, so this view cannot outlive its geometry.
    await check()
    return {'data': data, 'mimeType': 'image/' + format,
            'view': {'source': source, 'geometry': portal.geometry, **view}}


def rgb_pipeline(source):
    gi.require_version('Gst', '1.0')
    from gi.repository import Gst
    return Gst.parse_launch(f'{source} num-buffers=1 ! videoconvert ! video/x-raw,format=RGB ! '
                            'appsink name=sink wait-on-eos=false sync=false')


def frame(fd, source):
    return read_frame(rgb_pipeline(f'pipewiresrc fd={fd} path={source}'))


async def read_frame(pipeline):
    gi.require_version('GstVideo', '1.0')
    from gi.repository import Gst, GstVideo
    bus = pipeline.get_bus()
    result = asyncio.get_running_loop().create_future()

    def receive(bus, message):
        if result.done():
            return
        if message.type == Gst.MessageType.ERROR:
            result.set_exception(message.parse_error()[0])
        elif message.type == Gst.MessageType.EOS:
            result.set_result(None)

    bus.add_signal_watch()
    handler = bus.connect('message', receive)
    try:
        pipeline.set_state(Gst.State.PLAYING)
        await result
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
        bus.disconnect(handler)
        bus.remove_signal_watch()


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
    _, data = crop.save_to_bufferv(format, [], [])
    return base64.b64encode(data).decode(), {
        'frame': [w, h], 'pixels': [crop.get_width(), crop.get_height()],
        'logical': [x * width / w, y * height / h, cw * width / w, ch * height / h]}
