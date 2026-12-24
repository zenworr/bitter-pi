"""Synthetic RGB capture only. No desktop, portal or PipeWire connection."""
import asyncio
import base64
import gc
from pathlib import Path
import runpy
import sys

import gi.events

gi.require_version('Gst', '1.0')
gi.require_version('GstVideo', '1.0')
gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, GLib, Gst, GstVideo

app = runpy.run_path(sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).parent / 'AppDir/AppRun'))
Gst.init(None)


async def test(width, offset, stride):
    height = 5
    rows = [bytes(n for x in range(width) for n in (x, y, 123)) for y in range(height)]
    pipeline = app['rgb_pipeline'](
        f'appsrc name=src is-live=true caps=video/x-raw,format=RGB,'
        f'width={width},height={height},framerate=1/1')
    buffer = Gst.Buffer.new_wrapped(bytes(offset) + b''.join(row.ljust(stride, b'\xff') for row in rows))
    if offset:
        GstVideo.buffer_add_video_meta_full(buffer, 0, GstVideo.VideoFormat.RGB, width, height, 1,
                                            [offset, 0, 0, 0], [stride, 0, 0, 0])
    assert pipeline.get_by_name('src').emit('push-buffer', buffer) == Gst.FlowReturn.OK
    pixels = await asyncio.wait_for(app['read_frame'](pipeline), 5)
    del pipeline, buffer
    gc.collect()
    result = app['image'](pixels, 1, width, height, None, None)
    loader = GdkPixbuf.PixbufLoader.new_with_type('png')
    loader.write(base64.b64decode(result['png']))
    loader.close()
    decoded = loader.get_pixbuf()
    assert (decoded.get_width(), decoded.get_height()) == (width, height)
    for y, row in enumerate(rows):
        start = y * decoded.get_rowstride()
        assert decoded.get_pixels()[start:start + len(row)] == row


with asyncio.Runner(loop_factory=lambda: gi.events.GLibEventLoop(GLib.MainContext.default())) as runner:
    runner.run(test(7, 0, 24))
    runner.run(test(9, 16, 40))
print('Synthetic RGB capture OK')
