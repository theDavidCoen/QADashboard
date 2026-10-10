"""Android WebKit preview: live JPEG frames.

Primary path: transcode scrcpy H.264 → MJPEG with ffmpeg (smooth, same stream as
touch/control). Fallback: ``adb exec-out screencap`` if ffmpeg is unavailable.
"""

from __future__ import annotations

import asyncio
import io
import logging
import shutil
import subprocess
import time
from typing import TYPE_CHECKING, AsyncIterator

from PIL import Image

from .ios_stream import MSG_CONFIG, MSG_JPEG

if TYPE_CHECKING:
    from .scrcpy_stream import ScrcpyStream

logger = logging.getLogger(__name__)

MSG_VIDEO = 2


def _capture_jpeg(serial: str, *, max_width: int = 720, quality: int = 60) -> tuple[bytes, int, int]:
    result = subprocess.run(
        ["adb", "-s", serial, "exec-out", "screencap", "-p"],
        capture_output=True,
        check=False,
        timeout=8,
    )
    if result.returncode != 0 or not result.stdout:
        detail = (result.stderr or b"").decode("utf-8", errors="replace").strip()
        raise RuntimeError(detail or f"screencap failed ({result.returncode})")

    image = Image.open(io.BytesIO(result.stdout)).convert("RGB")
    width, height = image.size
    if max_width > 0 and width > max_width:
        ratio = max_width / width
        image = image.resize((max_width, int(height * ratio)), Image.Resampling.BILINEAR)
        width, height = image.size
    buf = io.BytesIO()
    image.save(buf, format="JPEG", quality=quality, optimize=False)
    return buf.getvalue(), width, height


async def iter_jpeg_packets(
    serial: str,
    *,
    fps: float = 10.0,
    max_width: int = 720,
    quality: int = 60,
    stop_event: asyncio.Event | None = None,
) -> AsyncIterator[bytes | None]:
    """Fallback screencap loop (slower; used only if ffmpeg transcode fails)."""
    interval = 1.0 / max(fps, 1.0)
    sent_config = False
    failures = 0
    loop = asyncio.get_running_loop()

    while stop_event is None or not stop_event.is_set():
        started = time.monotonic()
        try:
            jpeg, width, height = await loop.run_in_executor(
                None,
                lambda: _capture_jpeg(serial, max_width=max_width, quality=quality),
            )
            failures = 0
            if not sent_config and width > 0 and height > 0:
                yield bytes([MSG_CONFIG]) + width.to_bytes(4, "big") + height.to_bytes(4, "big")
                sent_config = True
            yield bytes([MSG_JPEG]) + jpeg
        except Exception as exc:
            failures += 1
            if failures in (1, 5, 15):
                logger.warning("Android JPEG capture failed for %s: %s", serial, exc)
            if failures >= 30:
                yield None
                return

        elapsed = time.monotonic() - started
        delay = interval - elapsed
        if delay <= 0:
            continue
        if stop_event is None:
            await asyncio.sleep(delay)
            continue
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=delay)
            return
        except asyncio.TimeoutError:
            pass


def _split_jpegs(buffer: bytearray) -> tuple[list[bytes], bytearray]:
    """Extract complete JPEG images from a concatenated MJPEG byte stream."""
    frames: list[bytes] = []
    while True:
        start = buffer.find(b"\xff\xd8")
        if start < 0:
            # Keep trailing bytes — SOI may arrive in a later chunk.
            return frames, buffer
        if start > 0:
            del buffer[:start]
        end = buffer.find(b"\xff\xd9", 2)
        if end < 0:
            return frames, buffer
        end += 2
        frames.append(bytes(buffer[:end]))
        del buffer[:end]


async def iter_scrcpy_jpeg_packets(
    stream: "ScrcpyStream",
    *,
    max_width: int = 720,
    quality: int = 8,
    stop_event: asyncio.Event | None = None,
) -> AsyncIterator[bytes | None]:
    """
    Live JPEG from the scrcpy H.264 socket via ffmpeg.

    ``quality`` is ffmpeg MJPEG ``-q:v`` (2=best, 31=worst); 8 balances size vs CPU
    for the WebKitGTK desktop path.
    """
    if shutil.which("ffmpeg") is None:
        logger.warning("ffmpeg not found; falling back to adb screencap for %s", stream.serial)

        async def _drain() -> None:
            async for _ in stream.stream_packets():
                if stop_event is not None and stop_event.is_set():
                    break

        drain = asyncio.create_task(_drain())
        try:
            async for packet in iter_jpeg_packets(
                stream.serial, stop_event=stop_event, max_width=max_width
            ):
                yield packet
        finally:
            if stop_event is not None:
                stop_event.set()
            drain.cancel()
            try:
                await drain
            except asyncio.CancelledError:
                pass
        return

    # Full-range yuvj MJPEG. Do NOT pass -flags low_delay here — it yields 0 frames
    # with image2pipe on ffmpeg 7.x. Keep the demux probe small for faster first frame.
    scale = f"scale={max_width}:-2,format=yuvj420p" if max_width > 0 else "format=yuvj420p"
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-probesize",
        "32",
        "-analyzeduration",
        "0",
        "-f",
        "h264",
        "-i",
        "pipe:0",
        "-an",
        "-vf",
        scale,
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-q:v",
        str(max(2, min(31, quality))),
        "pipe:1",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert proc.stdin is not None and proc.stdout is not None

    jpeg_buf = bytearray()
    feed_error: Exception | None = None
    # Keep at most one queued JPEG so the UI tracks realtime, not a backlog.
    pending: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=1)

    async def feed_h264() -> None:
        nonlocal feed_error
        try:
            async for packet in stream.stream_packets():
                if stop_event is not None and stop_event.is_set():
                    break
                if not packet or packet[0] != MSG_VIDEO:
                    continue
                annex_b = packet[2:]  # strip MSG_VIDEO + flags
                if not annex_b:
                    continue
                proc.stdin.write(annex_b)
                # Drain only when the write buffer grows — draining every NAL serialized
                # the pipeline and made the desktop look like still images.
                transport = getattr(proc.stdin, "transport", None)
                buffered = transport.get_write_buffer_size() if transport is not None else 0
                if buffered > 256_000:
                    await proc.stdin.drain()
        except Exception as exc:  # noqa: BLE001
            feed_error = exc
            logger.warning("H.264 feed failed for %s: %s", stream.serial, exc)
        finally:
            try:
                await proc.stdin.drain()
            except Exception:  # noqa: BLE001
                pass
            try:
                proc.stdin.close()
            except Exception:  # noqa: BLE001
                pass

    async def read_mjpeg() -> None:
        try:
            while True:
                chunk = await proc.stdout.read(65536)
                if not chunk:
                    break
                jpeg_buf.extend(chunk)
                frames, remaining = _split_jpegs(jpeg_buf)
                jpeg_buf[:] = remaining
                for jpeg in frames:
                    # Drop backlog so UI stays near realtime under CPU load.
                    while pending.full():
                        try:
                            pending.get_nowait()
                        except asyncio.QueueEmpty:
                            break
                    await pending.put(jpeg)
        finally:
            await pending.put(None)

    feed_task = asyncio.create_task(feed_h264())
    read_task = asyncio.create_task(read_mjpeg())

    sent_config = False
    if stream.width > 0 and stream.height > 0:
        out_w = stream.width
        out_h = stream.height
        if max_width > 0 and out_w > max_width:
            out_h = max(1, int(out_h * (max_width / out_w)))
            out_w = max_width
        yield bytes([MSG_CONFIG]) + out_w.to_bytes(4, "big") + out_h.to_bytes(4, "big")
        sent_config = True

    try:
        while stop_event is None or not stop_event.is_set():
            if feed_error is not None and pending.empty():
                break
            if proc.returncode is not None and pending.empty():
                err = b""
                if proc.stderr:
                    try:
                        err = await asyncio.wait_for(proc.stderr.read(), timeout=0.2)
                    except asyncio.TimeoutError:
                        pass
                logger.warning(
                    "ffmpeg exited (%s) for %s: %s",
                    proc.returncode,
                    stream.serial,
                    err.decode("utf-8", errors="replace")[:300],
                )
                break
            try:
                jpeg = await asyncio.wait_for(pending.get(), timeout=1.0)
            except asyncio.TimeoutError:
                continue
            if jpeg is None:
                break
            if not sent_config:
                try:
                    with Image.open(io.BytesIO(jpeg)) as im:
                        w, h = im.size
                    yield bytes([MSG_CONFIG]) + w.to_bytes(4, "big") + h.to_bytes(4, "big")
                    sent_config = True
                except Exception:  # noqa: BLE001
                    pass
            yield bytes([MSG_JPEG]) + jpeg
    finally:
        read_task.cancel()
        try:
            await read_task
        except asyncio.CancelledError:
            pass
        if stop_event is not None:
            stop_event.set()
        feed_task.cancel()
        try:
            await feed_task
        except asyncio.CancelledError:
            pass
        if proc.returncode is None:
            proc.kill()
            try:
                await asyncio.wait_for(proc.wait(), timeout=2)
            except (asyncio.TimeoutError, ProcessLookupError):
                pass
