import { useEffect, useRef } from "react";
import type { Platform } from "../types";
import { PhoneMockup } from "./PhoneMockup";

const MSG_CONFIG = 1;
const MSG_VIDEO = 2;
const MSG_JPEG = 3;

const ACTION_DOWN = 0;
const ACTION_UP = 1;
const ACTION_MOVE = 2;

const KEYCODE_BACK = 4;
const KEYCODE_HOME = 3;
const KEYCODE_APP_SWITCH = 187;
const KEYCODE_ENTER = 66;
const KEYCODE_DEL = 67;

interface DeviceStreamProps {
  deviceId: string;
  platform: Platform;
  mockupId: string;
  /** When true, Esc is reserved for stop-and-save (handled in App). */
  recordingActive?: boolean;
  /** Landscape phone chrome + upright stream (device already rotated via ADB). */
  landscape?: boolean;
}

/** Which device currently receives PC keyboard input (hover or last click). */
let keyboardTargetId: string | null = null;

type TextInjector = (text: string) => void;
const textInjectors = new Map<string, TextInjector>();

/**
 * Synchronous host clipboard mirror — only from intentional copies (Ctrl+C/X).
 * Idle devices must not push their local clipboard into the browser/system clipboard.
 */
let hostClipboardMirror = "";
let hostClipboardMirrorAt = 0;

/** Last clipboard text reported by each device (for change detection). */
const deviceClipboards = new Map<string, string>();

/** Device ids with an in-flight Ctrl+C/X clipboard_get. */
const pendingClipboardGets = new Set<string>();

/** Ignore unsolicited clipboard from a device briefly after it becomes the keyboard target. */
const deviceClipboardMuteUntil = new Map<string, number>();

/** Correlate Ctrl/⌘+V keydown with the following paste event to avoid double-send. */
let pasteGestureId = 0;
let handledPasteGestureId = 0;

function rememberHostClipboard(text: string): void {
  if (!text) return;
  hostClipboardMirror = text;
  hostClipboardMirrorAt = Date.now();
}

/**
 * Apply a device→host clipboard message.
 * Unsolicited updates from a newly-armed device are muted so focusing Xiaomi to paste
 * cannot overwrite the PC clipboard with that phone's stale local clip.
 */
function ingestDeviceClipboard(deviceId: string, text: string): void {
  const prev = deviceClipboards.get(deviceId);
  const seen = deviceClipboards.has(deviceId);
  deviceClipboards.set(deviceId, text);

  if (pendingClipboardGets.delete(deviceId)) {
    rememberHostClipboard(text);
    void navigator.clipboard.writeText(text).catch(() => {
      /* ignore */
    });
    return;
  }

  // First observation while idle: track only (do not clobber host).
  if (!seen) {
    return;
  }

  if (Date.now() < (deviceClipboardMuteUntil.get(deviceId) ?? 0)) {
    return;
  }

  // On-device Copy that changed the clip — mirror into the browser/OS clipboard.
  // (Server also wl-copy's on the same change so other desktop apps see it.)
  if (text !== prev) {
    rememberHostClipboard(text);
    void navigator.clipboard.writeText(text).catch(() => {
      /* ignore */
    });
  }
}

async function resolvePasteText(clipboardData?: DataTransfer | null): Promise<string> {
  const fromEvent = clipboardData?.getData("text/plain") ?? "";
  if (fromEvent) {
    rememberHostClipboard(fromEvent);
    return fromEvent;
  }

  try {
    const fromApi = await navigator.clipboard.readText();
    if (fromApi) {
      rememberHostClipboard(fromApi);
      return fromApi;
    }
  } catch {
    /* permission denied or unsupported */
  }

  const mirrorAgeMs = Date.now() - hostClipboardMirrorAt;
  if (hostClipboardMirror && mirrorAgeMs < 120_000) {
    return hostClipboardMirror;
  }
  return "";
}

type ControlSender = (msg: Record<string, unknown>) => void;

/**
 * Ask the server to paste the OS clipboard (wl-paste) into the device via INJECT_TEXT.
 * Optional client text is only a fallback if the server cannot read the host clipboard.
 */
function pasteTextToAndroid(sendControl: ControlSender, text = ""): void {
  sendControl({ type: "paste_from_host", text });
}

export function getKeyboardTargetId(): string | null {
  return keyboardTargetId;
}

/** Inject plain text into the armed device (used for short Space after shortcut hold). */
export function injectTextToKeyboardTarget(text: string): boolean {
  if (!keyboardTargetId || !text) return false;
  const inject = textInjectors.get(keyboardTargetId);
  if (!inject) return false;
  inject(text);
  return true;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
    return true;
  }
  // Only block when focus is inside an open dialog form field, not any dialog ancestor of body.
  return Boolean(target.closest("dialog input, dialog textarea, dialog select, [contenteditable='true']"));
}

function armKeyboard(deviceId: string, stream: HTMLElement, statusEl: HTMLElement | null) {
  keyboardTargetId = deviceId;
  // Mute unsolicited clipboard sync briefly — focusing a device often re-emits its
  // local clipboard and would otherwise overwrite the PC clipboard before paste.
  deviceClipboardMuteUntil.set(deviceId, Date.now() + 1500);
  stream.classList.add("is-keyboard-hot");
  // Focus after the current pointer event so preventDefault cannot cancel it.
  window.requestAnimationFrame(() => {
    if (keyboardTargetId === deviceId) {
      stream.focus({ preventScroll: true });
    }
  });
  if (statusEl?.textContent?.startsWith("Live")) {
    statusEl.textContent = "Live · keyboard active";
  }
}

function disarmKeyboard(deviceId: string, stream: HTMLElement, statusEl: HTMLElement | null) {
  if (keyboardTargetId !== deviceId) return;
  keyboardTargetId = null;
  stream.classList.remove("is-keyboard-hot");
  if (statusEl?.textContent?.startsWith("Live")) {
    statusEl.textContent = "Live · hover or click for keyboard";
  }
}

function isWebKitEngine(): boolean {
  return (
    /\bAppleWebKit\b/i.test(navigator.userAgent) &&
    !/\bChrom(e|ium)\b/i.test(navigator.userAgent)
  );
}

/** Qt WebEngine often exposes VideoDecoder but cannot decode H.264 (no proprietary codecs). */
async function h264WebCodecsSupported(): Promise<boolean> {
  if (!("VideoDecoder" in window)) return false;
  try {
    const result = await VideoDecoder.isConfigSupported({
      codec: "avc1.64001F",
      codedWidth: 720,
      codedHeight: 1280,
      optimizeForLatency: true,
    });
    return Boolean(result.supported);
  } catch {
    return false;
  }
}

function wsUrl(deviceId: string, display?: "h264" | "jpeg"): string {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const base = `${protocol}://${window.location.host}/ws/stream/${encodeURIComponent(deviceId)}`;
  if (display === "jpeg") return `${base}?display=jpeg`;
  return base;
}

export function DeviceStream({
  deviceId,
  platform,
  mockupId,
  recordingActive = false,
  landscape = false,
}: DeviceStreamProps) {
  const streamRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const videoSizeRef = useRef({ width: 0, height: 0 });
  const draggingRef = useRef(false);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const recordingActiveRef = useRef(recordingActive);
  recordingActiveRef.current = recordingActive;

  useEffect(() => {
    if (platform !== "android") return;

    const stream = streamRef.current;
    const canvas = canvasRef.current;
    const img = imgRef.current;
    const status = statusRef.current;
    if (!stream || !canvas || !img || !status) return;

    let closed = false;
    let decoder: VideoDecoder | null = null;
    let configured = false;
    /** After dropping late deltas, wait for a keyframe so the decoder stays consistent. */
    let awaitKeyAfterDrop = false;
    let canvasCtx: CanvasRenderingContext2D | null = null;
    const webkit = isWebKitEngine();
    let objectUrl: string | null = null;
    /** Last SPS/PPS config packet — used to recover after WebKit decode errors. */
    let lastConfigPayload: Uint8Array | null = null;
    let lastSps: Uint8Array | null = null;
    let lastPps: Uint8Array | null = null;
    let blackStreak = 0;
    let paintInFlight = false;
    let pendingFrame: VideoFrame | null = null;
    /** Avoid infinite recreate loops when the decoder keeps failing. */
    let decodeErrorRetries = 0;
    /** WebKit MJPEG: coalesce paints so ObjectURL/img thrash cannot freeze the UI. */
    let jpegPaintInFlight = false;
    let pendingJpeg: Uint8Array | null = null;

    const setStatus = (text: string) => {
      status.textContent = text;
    };

    const markLive = (surface: "canvas" | "img" = "canvas") => {
      // JPEG/WebKit paints into <img>; flipping to an empty canvas made Live look black
      // even though MJPEG bytes were arriving (~27MB on the wire).
      if (surface === "img") {
        img.hidden = false;
        canvas.hidden = true;
      } else {
        canvas.hidden = false;
        img.hidden = true;
      }
      setStatus("Live · hover or click for keyboard");
    };

    const closeDecoder = () => {
      if (decoder && decoder.state !== "closed") {
        try {
          decoder.close();
        } catch {
          /* ignore */
        }
      }
      decoder = null;
      configured = false;
      awaitKeyAfterDrop = false;
      canvasCtx = null;
      if (pendingFrame) {
        try {
          pendingFrame.close();
        } catch {
          /* ignore */
        }
        pendingFrame = null;
      }
    };

    const ensureCanvasCtx = () => {
      if (!canvasCtx) {
        if (webkit) {
          // willReadFrequently: copyTo/putImageData path + black-frame sampling.
          canvasCtx =
            canvas.getContext("2d", { alpha: false, willReadFrequently: true }) ??
            canvas.getContext("2d", { alpha: false }) ??
            canvas.getContext("2d");
        } else {
          // desynchronized: lower display latency on Chromium; unsafe on WebKitGTK.
          canvasCtx =
            canvas.getContext("2d", { desynchronized: true, alpha: false }) ??
            canvas.getContext("2d");
        }
      }
      return canvasCtx;
    };

    const resizeCanvasToFrame = (fw: number, fh: number) => {
      if (fw > 0 && fh > 0 && (fw !== canvas.width || fh !== canvas.height)) {
        canvas.width = fw;
        canvas.height = fh;
        videoSizeRef.current = { width: fw, height: fh };
        canvasCtx = null;
      }
    };

    const sampleLooksBlack = (ctx: CanvasRenderingContext2D) => {
      try {
        const x = Math.max(0, (canvas.width >> 1) - 2);
        const y = Math.max(0, (canvas.height >> 1) - 2);
        const data = ctx.getImageData(x, y, 4, 4).data;
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) {
          sum += data[i] + data[i + 1] + data[i + 2];
        }
        return sum < 64; // nearly black 4x4
      } catch {
        return false;
      }
    };

    const paintFrameChromium = (frame: VideoFrame) => {
      const fw = frame.displayWidth || frame.codedWidth;
      const fh = frame.displayHeight || frame.codedHeight;
      resizeCanvasToFrame(fw, fh);
      const ctx = ensureCanvasCtx();
      if (ctx) ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
      frame.close();
      markLive();
    };

    const paintFrameWebKit = async (frame: VideoFrame) => {
      const fw = frame.displayWidth || frame.codedWidth;
      const fh = frame.displayHeight || frame.codedHeight;
      resizeCanvasToFrame(fw, fh);
      const ctx = ensureCanvasCtx();
      if (!ctx) {
        frame.close();
        return;
      }

      let painted = false;

      // WebKitGTK probe (2.54): drawImage(VideoFrame) and copyTo(RGBA/NV12) yield black/zeros.
      // createImageBitmap(frame) + drawImage(bitmap) is the path that actually has pixels.
      try {
        const bitmap = await createImageBitmap(frame);
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        painted = true;
      } catch {
        try {
          ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          painted = true;
        } catch {
          painted = false;
        }
      }

      frame.close();
      if (!painted) return;

      if (sampleLooksBlack(ctx)) {
        blackStreak += 1;
        if (blackStreak > 90) {
          setStatus("WebKit: frames black (paint)");
        }
      } else {
        blackStreak = 0;
        decodeErrorRetries = 0;
        markLive();
      }
    };

    const enqueueWebKitFrame = (frame: VideoFrame) => {
      if (paintInFlight) {
        if (pendingFrame) {
          try {
            pendingFrame.close();
          } catch {
            /* ignore */
          }
        }
        pendingFrame = frame;
        return;
      }
      paintInFlight = true;
      void paintFrameWebKit(frame).finally(() => {
        paintInFlight = false;
        if (pendingFrame && !closed) {
          const next = pendingFrame;
          pendingFrame = null;
          enqueueWebKitFrame(next);
        }
      });
    };

    const paintFrame = (frame: VideoFrame) => {
      if (webkit) {
        enqueueWebKitFrame(frame);
        return;
      }
      paintFrameChromium(frame);
    };

    const paintJpeg = (payload: Uint8Array) => {
      // Copy: WS buffers may be reused.
      const bytes = payload.slice();

      // Coalesce: under load, keep only the latest JPEG (still images were from
      // stacking ObjectURL/<img> loads slower than the wire).
      if (jpegPaintInFlight) {
        pendingJpeg = bytes;
        return;
      }
      jpegPaintInFlight = true;

      const finish = () => {
        jpegPaintInFlight = false;
        if (closed) {
          pendingJpeg = null;
          return;
        }
        if (pendingJpeg) {
          const next = pendingJpeg;
          pendingJpeg = null;
          paintJpeg(next);
        }
      };

      const blob = new Blob([bytes], { type: "image/jpeg" });

      const paintBitmap = (bitmap: ImageBitmap) => {
        if (closed) {
          bitmap.close();
          finish();
          return;
        }
        if (bitmap.width > 0 && bitmap.height > 0) {
          if (bitmap.width !== canvas.width || bitmap.height !== canvas.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            canvasCtx = null;
          }
          videoSizeRef.current = { width: bitmap.width, height: bitmap.height };
        }
        const ctx = ensureCanvasCtx();
        if (ctx) ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        markLive("canvas");
        finish();
      };

      const paintViaImg = () => {
        const prev = objectUrl;
        const url = URL.createObjectURL(blob);
        objectUrl = url;
        img.onload = () => {
          if (prev) URL.revokeObjectURL(prev);
          if (!closed) {
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              videoSizeRef.current = { width: img.naturalWidth, height: img.naturalHeight };
            }
            markLive("img");
          }
          finish();
        };
        img.onerror = () => {
          if (!closed) setStatus("JPEG decode failed");
          finish();
        };
        img.src = url;
        img.hidden = false;
        canvas.hidden = true;
      };

      // JPEG→ImageBitmap→canvas works on WebKitGTK (unlike VideoFrame). Prefer it
      // so the desktop updates every frame instead of stalling on <img> loads.
      if (typeof createImageBitmap === "function") {
        void createImageBitmap(blob).then(paintBitmap).catch(paintViaImg);
        return;
      }
      paintViaImg();
    };

    const onDecoderError = (err: DOMException) => {
      setStatus(`Decoder: ${err.message}`);
      configured = false;
      if (!webkit || closed || !lastConfigPayload || decodeErrorRetries >= 2) return;
      decodeErrorRetries += 1;
      const { width, height } = videoSizeRef.current;
      // WebKit leaves the decoder unusable after a decode error — recreate + AVCC reconfigure.
      closeDecoder();
      videoSizeRef.current = { width: 0, height: 0 };
      ensureDecoder(width, height);
      if (lastConfigPayload) configureFromConfigPacket(lastConfigPayload);
      awaitKeyAfterDrop = true;
      setStatus("WebKit: recovering decoder…");
    };

    const ensureDecoder = (width: number, height: number) => {
      if (!("VideoDecoder" in window)) {
        setStatus("WebCodecs not supported in this browser");
        return;
      }
      if (width <= 0 || height <= 0) return;
      const prev = videoSizeRef.current;
      if (decoder && prev.width === width && prev.height === height) return;

      closeDecoder();
      videoSizeRef.current = { width, height };
      canvas.width = width;
      canvas.height = height;
      canvasCtx = null;
      decoder = new VideoDecoder({
        output(frame) {
          paintFrame(frame);
        },
        error(err) {
          onDecoderError(err);
        },
      });
    };

    const configureFromConfigPacket = (payload: Uint8Array) => {
      if (!decoder) return;
      lastConfigPayload = payload.slice();
      const nals = splitAnnexB(payload);
      const sps = nals.find((nal) => (nal[0] & 0x1f) === 7);
      const pps = nals.find((nal) => (nal[0] & 0x1f) === 8);
      if (!sps || !pps) return;
      lastSps = sps;
      lastPps = pps;

      try {
        if (configured && decoder.state === "configured") {
          decoder.reset();
        }
        // WebKitGTK requires avcC description + length-prefixed (AVCC) NALs.
        // Annex-B without description configures but then fails with "Decode error".
        const config: VideoDecoderConfig = {
          codec: codecFromSps(sps),
          codedWidth: canvas.width || 1080,
          codedHeight: canvas.height || 1920,
          description: buildAvcDescription(sps, pps),
          optimizeForLatency: true,
        };
        if (!webkit) {
          config.hardwareAcceleration = "prefer-hardware";
        } else if (decodeErrorRetries === 0) {
          config.hardwareAcceleration = "prefer-software";
        }
        // Second recovery attempt: omit hardwareAcceleration hint entirely.
        decoder.configure(config);
        configured = true;
        awaitKeyAfterDrop = true; // next packet must be a keyframe
        blackStreak = 0;
      } catch (err) {
        configured = false;
        setStatus(`Decoder: ${err instanceof Error ? err.message : "configure failed"}`);
      }
    };

    const sendControl = (payload: Record<string, unknown>) => {
      const socket = socketRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(payload));
      }
    };

    const sendKey = (keycode: number) => {
      sendControl({ type: "key", action: 0, keycode });
      sendControl({ type: "key", action: 1, keycode });
    };

    const mapPoint = (clientX: number, clientY: number) => {
      const rect = stream.getBoundingClientRect();
      const { width, height } = videoSizeRef.current;
      const x = Math.round(((clientX - rect.left) / Math.max(rect.width, 1)) * width);
      const y = Math.round(((clientY - rect.top) / Math.max(rect.height, 1)) * height);
      return {
        x: Math.max(0, Math.min(width, x)),
        y: Math.max(0, Math.min(height, y)),
        width,
        height,
      };
    };

    const sendTouch = (action: number, clientX: number, clientY: number, pressure = 1) => {
      const point = mapPoint(clientX, clientY);
      sendControl({ type: "touch", action, pressure, ...point });
    };

    const decodeVideoPacket = (payload: Uint8Array, isKey: boolean) => {
      if (!decoder || !configured) return;
      // Bound decoder backlog: under CPU/USB load, queued frames become visible lag.
      // Drop deltas until the next keyframe instead of letting latency grow unboundedly.
      if (decoder.decodeQueueSize > 2) {
        awaitKeyAfterDrop = true;
      }
      if (awaitKeyAfterDrop) {
        if (!isKey) return;
        awaitKeyAfterDrop = false;
      }
      // Always AVCC when description is set (Chromium + WebKitGTK).
      const data = annexBToAvcc(payload);
      const chunk = new EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp: performance.now() * 1000,
        data,
      });
      if (decoder.state === "configured") {
        try {
          decoder.decode(chunk);
        } catch (err) {
          setStatus(`Decoder: ${err instanceof Error ? err.message : "decode failed"}`);
        }
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      // Trackpads often synthesize a click at the end of a two-finger scroll.
      if (performance.now() < wheelSuppressClicksUntil) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      endWheelScroll();
      armKeyboard(deviceId, stream, status);
      stream.setPointerCapture(event.pointerId);
      draggingRef.current = true;
      sendTouch(ACTION_DOWN, event.clientX, event.clientY);
      event.preventDefault();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!draggingRef.current) return;
      sendTouch(ACTION_MOVE, event.clientX, event.clientY);
      event.preventDefault();
    };

    const onPointerUp = (event: PointerEvent) => {
      if (performance.now() < wheelSuppressClicksUntil && !draggingRef.current) {
        event.preventDefault();
        return;
      }
      if (!draggingRef.current) return;
      draggingRef.current = false;
      sendTouch(ACTION_UP, event.clientX, event.clientY, 0);
      if (stream.hasPointerCapture(event.pointerId)) {
        stream.releasePointerCapture(event.pointerId);
      }
      armKeyboard(deviceId, stream, status);
      event.preventDefault();
    };

    const onPointerEnter = () => {
      armKeyboard(deviceId, stream, status);
    };

    const onPointerLeave = (event: PointerEvent) => {
      // setPointerCapture often synthesizes leave — keep keyboard armed while dragging/captured.
      if (draggingRef.current || stream.hasPointerCapture(event.pointerId)) return;
      if (document.activeElement === stream) return;
      disarmKeyboard(deviceId, stream, status);
    };

    // Trackpad / mouse wheel → touch-drag, but only after clearing Android touch-slop
    // so a tiny two-finger nudge never becomes a tap.
    const WHEEL_SLOP_PX = 28;
    const WHEEL_CLICK_SUPPRESS_MS = 400;
    type WheelScroll = {
      x: number;
      y: number;
      downX: number;
      downY: number;
      width: number;
      height: number;
      dragged: number;
    };
    let wheelScroll: WheelScroll | null = null;
    let wheelScrollTimer: number | null = null;
    let wheelAccX = 0;
    let wheelAccY = 0;
    let wheelPendingX = 0; // device-px accumulated before DOWN
    let wheelPendingY = 0;
    let wheelRaf = 0;
    let wheelPointerX = 0;
    let wheelPointerY = 0;
    let wheelSuppressClicksUntil = 0;

    const endWheelScroll = () => {
      if (wheelScrollTimer != null) {
        window.clearTimeout(wheelScrollTimer);
        wheelScrollTimer = null;
      }
      if (wheelRaf) {
        window.cancelAnimationFrame(wheelRaf);
        wheelRaf = 0;
      }
      wheelAccX = 0;
      wheelAccY = 0;
      wheelPendingX = 0;
      wheelPendingY = 0;
      if (!wheelScroll) return;
      const { x, y, width, height, dragged } = wheelScroll;
      wheelScroll = null;
      // If we somehow UP without enough travel, nudge first so Android won't tap.
      if (dragged < WHEEL_SLOP_PX) {
        const ny = Math.max(0, Math.min(height, y + (y > height / 2 ? -WHEEL_SLOP_PX : WHEEL_SLOP_PX)));
        sendControl({ type: "touch", action: ACTION_MOVE, pressure: 1, x, y: ny, width, height });
        sendControl({ type: "touch", action: ACTION_UP, pressure: 0, x, y: ny, width, height });
      } else {
        sendControl({ type: "touch", action: ACTION_UP, pressure: 0, x, y, width, height });
      }
      wheelSuppressClicksUntil = performance.now() + WHEEL_CLICK_SUPPRESS_MS;
    };

    const flushWheelScroll = () => {
      wheelRaf = 0;
      const { width, height } = videoSizeRef.current;
      if (width <= 0 || height <= 0) {
        wheelAccX = 0;
        wheelAccY = 0;
        return;
      }

      const moveX = Math.trunc(wheelAccX);
      const moveY = Math.trunc(wheelAccY);
      wheelAccX -= moveX;
      wheelAccY -= moveY;
      if (moveX === 0 && moveY === 0) return;

      wheelSuppressClicksUntil = performance.now() + WHEEL_CLICK_SUPPRESS_MS;

      if (!wheelScroll) {
        wheelPendingX += moveX;
        wheelPendingY += moveY;
        const pendingDist = Math.hypot(wheelPendingX, wheelPendingY);
        if (pendingDist < WHEEL_SLOP_PX) return;

        const start = mapPoint(wheelPointerX, wheelPointerY);
        const x = start.x;
        const y = Math.max(Math.floor(height * 0.2), Math.min(Math.floor(height * 0.8), start.y));
        // DOWN then immediately MOVE by the buffered delta so the first frame
        // already exceeds touch-slop (never a zero-length tap).
        sendControl({ type: "touch", action: ACTION_DOWN, pressure: 1, x, y, width, height });
        let nextX = Math.max(0, Math.min(width, x + wheelPendingX));
        let nextY = Math.max(0, Math.min(height, y + wheelPendingY));
        const dragged = Math.hypot(nextX - x, nextY - y);
        wheelScroll = { x: nextX, y: nextY, downX: x, downY: y, width, height, dragged };
        wheelPendingX = 0;
        wheelPendingY = 0;
        sendControl({
          type: "touch",
          action: ACTION_MOVE,
          pressure: 1,
          x: nextX,
          y: nextY,
          width,
          height,
        });
        return;
      }

      let nextX = wheelScroll.x + moveX;
      let nextY = wheelScroll.y + moveY;
      const hitX = nextX < 0 || nextX > width;
      const hitY = nextY < 0 || nextY > height;
      nextX = Math.max(0, Math.min(width, nextX));
      nextY = Math.max(0, Math.min(height, nextY));

      if (hitX || hitY) {
        sendControl({
          type: "touch",
          action: ACTION_UP,
          pressure: 0,
          x: wheelScroll.x,
          y: wheelScroll.y,
          width,
          height,
        });
        const reX = hitX ? (moveX < 0 ? Math.floor(width * 0.75) : Math.floor(width * 0.25)) : nextX;
        const reY = hitY ? (moveY < 0 ? Math.floor(height * 0.75) : Math.floor(height * 0.25)) : nextY;
        sendControl({ type: "touch", action: ACTION_DOWN, pressure: 1, x: reX, y: reY, width, height });
        const contX = Math.max(0, Math.min(width, reX + (hitX ? Math.trunc(moveX * 0.35) : 0)));
        const contY = Math.max(0, Math.min(height, reY + (hitY ? Math.trunc(moveY * 0.35) : 0)));
        const dragged = Math.hypot(contX - reX, contY - reY);
        wheelScroll = {
          x: contX,
          y: contY,
          downX: reX,
          downY: reY,
          width,
          height,
          dragged: Math.max(dragged, WHEEL_SLOP_PX),
        };
        if (contX !== reX || contY !== reY) {
          sendControl({
            type: "touch",
            action: ACTION_MOVE,
            pressure: 1,
            x: contX,
            y: contY,
            width,
            height,
          });
        }
      } else {
        const dragged =
          wheelScroll.dragged + Math.hypot(nextX - wheelScroll.x, nextY - wheelScroll.y);
        wheelScroll = {
          ...wheelScroll,
          x: nextX,
          y: nextY,
          dragged,
        };
        sendControl({
          type: "touch",
          action: ACTION_MOVE,
          pressure: 1,
          x: nextX,
          y: nextY,
          width,
          height,
        });
      }
    };

    const onWheel = (event: WheelEvent) => {
      if (draggingRef.current) return;
      if (event.ctrlKey || event.metaKey) return;
      armKeyboard(deviceId, stream, status);

      const rect = stream.getBoundingClientRect();
      const { width, height } = videoSizeRef.current;
      if (width <= 0 || height <= 0) return;

      let dx = event.deltaX;
      let dy = event.deltaY;
      if (event.deltaMode === 1) {
        dx *= 16;
        dy *= 16;
      } else if (event.deltaMode === 2) {
        dx *= rect.width;
        dy *= rect.height;
      }

      const sx = width / Math.max(rect.width, 1);
      const sy = height / Math.max(rect.height, 1);
      const gain = 1.15;
      wheelAccX += -dx * sx * gain;
      wheelAccY += -dy * sy * gain;
      wheelPointerX = event.clientX;
      wheelPointerY = event.clientY;
      wheelSuppressClicksUntil = performance.now() + WHEEL_CLICK_SUPPRESS_MS;

      if (!wheelRaf) {
        wheelRaf = window.requestAnimationFrame(flushWheelScroll);
      }
      if (wheelScrollTimer != null) window.clearTimeout(wheelScrollTimer);
      wheelScrollTimer = window.setTimeout(endWheelScroll, 280);
      event.preventDefault();
    };

    const onBlur = () => {
      // Keep armed while pointer is still over the stream.
      if (stream.matches(":hover")) return;
      disarmKeyboard(deviceId, stream, status);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (keyboardTargetId !== deviceId) return;
      if (isEditableTarget(event.target)) return;

      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "v") {
          // Prefer the paste event (clipboardData). Fallback reads OS clipboard on the server.
          const gesture = ++pasteGestureId;
          window.setTimeout(() => {
            if (handledPasteGestureId >= gesture) return;
            if (keyboardTargetId !== deviceId) return;
            void (async () => {
              const text = await resolvePasteText(null);
              handledPasteGestureId = gesture;
              pasteTextToAndroid(sendControl, text);
              setStatus("Pasting from host clipboard…");
            })();
          }, 0);
          return;
        }
        if (key === "c" || key === "x") {
          event.preventDefault();
          pendingClipboardGets.add(deviceId);
          sendControl({ type: "clipboard_get", copyKey: key === "x" ? "cut" : "copy" });
          return;
        }
      }

      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        // Esc → BACK only while the pointer is on this stream; otherwise App
        // handles Focus Mode exit / Rec stop-and-save.
        if (recordingActiveRef.current || !stream.matches(":hover")) return;
        sendKey(KEYCODE_BACK);
        event.preventDefault();
        return;
      }
      // Space / Shift+Space are App-level shortcuts (hold → screenshot, Shift → Rec).
      if (event.code === "Space" || event.key === " ") return;
      if (event.key === "Home") {
        sendKey(KEYCODE_HOME);
        event.preventDefault();
        return;
      }
      if (event.key === "Meta" || event.key === "OS") {
        sendKey(KEYCODE_APP_SWITCH);
        event.preventDefault();
        return;
      }
      if (event.key === "Enter") {
        sendKey(KEYCODE_ENTER);
        event.preventDefault();
        return;
      }
      if (event.key === "Backspace" || event.key === "Delete") {
        sendKey(KEYCODE_DEL);
        event.preventDefault();
        return;
      }
      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        sendControl({ type: "text", text: event.key });
        event.preventDefault();
      }
    };

    const onPaste = (event: ClipboardEvent) => {
      if (keyboardTargetId !== deviceId) return;
      if (isEditableTarget(event.target)) return;
      if (event.defaultPrevented) return;
      const text = event.clipboardData?.getData("text/plain") ?? "";
      event.preventDefault();
      handledPasteGestureId = pasteGestureId;
      if (text) rememberHostClipboard(text);
      pasteTextToAndroid(sendControl, text);
      setStatus("Pasting from host clipboard…");
    };

    // Prefer H.264/WebCodecs when the engine can actually decode AVC (Google Chrome).
    // WebKitGTK paints black; Qt WebEngine often reports VideoDecoder but lacks H.264
    // proprietary codecs → "H.264 decoding is not supported". Those use MJPEG.
    let displayMode: "h264" | "jpeg" = "h264";
    let socket: WebSocket | null = null;

    const attachSocket = (mode: "h264" | "jpeg") => {
      displayMode = mode;
      const next = new WebSocket(wsUrl(deviceId, mode));
      socketRef.current = next;
      socket = next;
      next.binaryType = "arraybuffer";
      setStatus("Connecting…");
      next.onopen = () =>
        setStatus(mode === "jpeg" ? "MJPEG preview…" : "Streaming…");
      next.onerror = () => setStatus("Connection error");
      next.onclose = () => {
        const current = status.textContent ?? "";
        if (
          !current.startsWith("scrcpy") &&
          !current.includes("failed") &&
          !current.includes("Decoder")
        ) {
          setStatus("Disconnected");
        }
      };
      next.onmessage = onSocketMessage;
    };

    const onSocketMessage = (event: MessageEvent) => {
      if (closed) return;

      if (typeof event.data === "string") {
        try {
          const payload = JSON.parse(event.data) as {
            error?: string;
            type?: string;
            text?: string;
            ok?: boolean;
            preview?: string;
            length?: number;
            source?: string;
            method?: string;
          };
          if (payload.type === "clipboard" && typeof payload.text === "string") {
            ingestDeviceClipboard(deviceId, payload.text);
            return;
          }
          if (payload.type === "paste_result") {
            if (payload.ok) {
              const preview = payload.preview ?? "";
              const short = preview.length > 40 ? `${preview.slice(0, 40)}…` : preview;
              setStatus(`Pasted ${payload.length ?? "?"} chars via ${payload.method ?? "?"}: ${short}`);
            } else {
              setStatus(payload.error ? `Paste failed: ${payload.error}` : "Paste failed");
            }
            return;
          }
          if (payload.error) setStatus(payload.error);
        } catch {
          setStatus(event.data);
        }
        return;
      }

      const handleBinary = (buffer: Uint8Array) => {
        const type = buffer[0];

        if (type === MSG_CONFIG) {
          const view = new DataView(buffer.buffer, buffer.byteOffset + 1, 8);
          const width = view.getUint32(0);
          const height = view.getUint32(4);
          videoSizeRef.current = { width, height };
          if (displayMode === "h264") {
            ensureDecoder(width, height);
          }
          return;
        }

        if (type === MSG_JPEG) {
          paintJpeg(buffer.subarray(1));
          return;
        }

        if (type === MSG_VIDEO) {
          if (displayMode === "jpeg") return;
          canvas.hidden = false;
          img.hidden = true;
          const flags = buffer[1];
          const payload = buffer.subarray(2);
          const isConfig = (flags & 0x01) !== 0;
          const isKey = (flags & 0x02) !== 0;

          if (isConfig) {
            configureFromConfigPacket(payload);
            return;
          }
          if (!configured) return;
          decodeVideoPacket(payload, isKey);
        }
      };

      // WebKit may deliver Blob even with binaryType=arraybuffer after backpressure.
      const raw = event.data;
      if (raw instanceof ArrayBuffer) {
        handleBinary(new Uint8Array(raw));
        return;
      }
      if (typeof Blob !== "undefined" && raw instanceof Blob) {
        void raw.arrayBuffer().then((ab) => {
          if (!closed) handleBinary(new Uint8Array(ab));
        });
        return;
      }
      if (ArrayBuffer.isView(raw)) {
        handleBinary(
          new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
        );
      }
    };

    void (async () => {
      if (closed) return;
      if (webkit) {
        attachSocket("jpeg");
        return;
      }
      const h264Ok = await h264WebCodecsSupported();
      if (closed) return;
      attachSocket(h264Ok ? "h264" : "jpeg");
    })();

    stream.addEventListener("pointerdown", onPointerDown);
    stream.addEventListener("pointermove", onPointerMove);
    stream.addEventListener("pointerup", onPointerUp);
    stream.addEventListener("pointercancel", onPointerUp);
    stream.addEventListener("pointerenter", onPointerEnter);
    stream.addEventListener("pointerleave", onPointerLeave);
    stream.addEventListener("wheel", onWheel, { passive: false });
    stream.addEventListener("blur", onBlur);
    // Single window-capture listener avoids double clipboard_set (stream + window).
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("paste", onPaste, true);
    textInjectors.set(deviceId, (text) => sendControl({ type: "text", text }));

    return () => {
      closed = true;
      endWheelScroll();
      if (keyboardTargetId === deviceId) keyboardTargetId = null;
      textInjectors.delete(deviceId);
      stream.removeEventListener("pointerdown", onPointerDown);
      stream.removeEventListener("pointermove", onPointerMove);
      stream.removeEventListener("pointerup", onPointerUp);
      stream.removeEventListener("pointercancel", onPointerUp);
      stream.removeEventListener("pointerenter", onPointerEnter);
      stream.removeEventListener("pointerleave", onPointerLeave);
      stream.removeEventListener("wheel", onWheel);
      stream.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("paste", onPaste, true);
      stream.classList.remove("is-keyboard-hot");
      socket.close();
      socketRef.current = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (decoder && decoder.state !== "closed") {
        decoder.close();
      }
    };
  }, [deviceId, platform]);

  useEffect(() => {
    if (platform !== "ios") return;
    const stream = streamRef.current;
    const img = imgRef.current;
    const canvas = canvasRef.current;
    const status = statusRef.current;
    if (!stream || !img || !canvas || !status) return;

    let closed = false;
    let objectUrl: string | null = null;

    const sendControl = (payload: Record<string, unknown>) => {
      const socket = socketRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(payload));
      }
    };

    const mapPoint = (clientX: number, clientY: number) => {
      const rect = stream.getBoundingClientRect();
      const { width, height } = videoSizeRef.current;
      const x = Math.round(((clientX - rect.left) / Math.max(rect.width, 1)) * width);
      const y = Math.round(((clientY - rect.top) / Math.max(rect.height, 1)) * height);
      return {
        x: Math.max(0, Math.min(width, x)),
        y: Math.max(0, Math.min(height, y)),
      };
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      armKeyboard(deviceId, stream, status);
      stream.setPointerCapture(event.pointerId);
      draggingRef.current = true;
      const point = mapPoint(event.clientX, event.clientY);
      dragStartRef.current = point;
      event.preventDefault();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!draggingRef.current) return;
      event.preventDefault();
    };

    const onPointerUp = (event: PointerEvent) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      const end = mapPoint(event.clientX, event.clientY);
      const start = dragStartRef.current;
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      if (Math.hypot(dx, dy) < 8) {
        sendControl({ type: "touch", action: ACTION_UP, ...end });
      } else {
        sendControl({
          type: "touch",
          action: ACTION_MOVE,
          ...start,
          endX: end.x,
          endY: end.y,
        });
      }
      if (stream.hasPointerCapture(event.pointerId)) {
        stream.releasePointerCapture(event.pointerId);
      }
      armKeyboard(deviceId, stream, status);
      event.preventDefault();
    };

    const onPointerEnter = () => {
      armKeyboard(deviceId, stream, status);
    };

    const onPointerLeave = (event: PointerEvent) => {
      if (draggingRef.current || stream.hasPointerCapture(event.pointerId)) return;
      if (document.activeElement === stream) return;
      disarmKeyboard(deviceId, stream, status);
    };

    const onBlur = () => {
      if (stream.matches(":hover")) return;
      disarmKeyboard(deviceId, stream, status);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (keyboardTargetId !== deviceId) return;
      if (isEditableTarget(event.target)) return;

      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.altKey && event.key.toLowerCase() === "v") {
        const gesture = ++pasteGestureId;
        window.setTimeout(() => {
          if (handledPasteGestureId >= gesture) return;
          if (keyboardTargetId !== deviceId) return;
          void (async () => {
            const text = await resolvePasteText(null);
            if (!text) return;
            handledPasteGestureId = gesture;
            sendControl({ type: "text", text });
          })();
        }, 0);
        return;
      }

      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        if (recordingActiveRef.current || !stream.matches(":hover")) return;
        sendControl({ type: "key", action: 0, keycode: KEYCODE_HOME });
        event.preventDefault();
        return;
      }
      // Space / Shift+Space are App-level shortcuts (hold → screenshot, Shift → Rec).
      if (event.code === "Space" || event.key === " ") return;
      if (event.key === "Home") {
        sendControl({ type: "key", action: 0, keycode: KEYCODE_HOME });
        event.preventDefault();
        return;
      }
      if (event.key === "Enter") {
        sendControl({ type: "text", text: "\n" });
        event.preventDefault();
        return;
      }
      if (event.key === "Backspace" || event.key === "Delete") {
        sendControl({ type: "text", text: "\b" });
        event.preventDefault();
        return;
      }
      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        sendControl({ type: "text", text: event.key });
        event.preventDefault();
      }
    };

    const onPaste = (event: ClipboardEvent) => {
      if (keyboardTargetId !== deviceId) return;
      if (isEditableTarget(event.target)) return;
      if (event.defaultPrevented) return;
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (!text) return;
      event.preventDefault();
      handledPasteGestureId = pasteGestureId;
      rememberHostClipboard(text);
      sendControl({ type: "text", text });
    };

    const applyScreenSize = (width: number, height: number) => {
      videoSizeRef.current = { width, height };
      sendControl({ type: "screen", width, height });
    };

    const socket = new WebSocket(wsUrl(deviceId));
    socketRef.current = socket;
    socket.binaryType = "arraybuffer";
    status.textContent = "Connecting…";

    socket.onopen = () => {
      status.textContent = "Mounting iOS…";
    };

    socket.onmessage = (event) => {
      if (closed) return;
      if (typeof event.data === "string") {
        try {
          const payload = JSON.parse(event.data) as { error?: string; control?: boolean };
          if (payload.error) {
            status.textContent = payload.control ? payload.error : payload.error;
          }
        } catch {
          /* ignore */
        }
        return;
      }

      const buffer = new Uint8Array(event.data as ArrayBuffer);
      if (buffer[0] === MSG_CONFIG) {
        const view = new DataView(buffer.buffer, buffer.byteOffset + 1, 8);
        applyScreenSize(view.getUint32(0), view.getUint32(4));
        return;
      }
      if (buffer[0] === MSG_JPEG) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        const blob = new Blob([buffer.subarray(1)], { type: "image/jpeg" });
        objectUrl = URL.createObjectURL(blob);
        img.onload = () => {
          if (videoSizeRef.current.width === 0 && img.naturalWidth > 0) {
            applyScreenSize(img.naturalWidth, img.naturalHeight);
          }
        };
        img.src = objectUrl;
        img.hidden = false;
        canvas.hidden = true;
        status.textContent = "Live · hover or click for keyboard";
        return;
      }
      try {
        const text = new TextDecoder().decode(buffer);
        const payload = JSON.parse(text) as { error?: string; control?: boolean };
        if (payload.error) status.textContent = payload.error;
      } catch {
        /* ignore */
      }
    };

    socket.onerror = () => {
      status.textContent = "Connection error";
    };

    socket.onclose = () => {
      if (!closed) status.textContent = "Disconnected";
    };

    stream.addEventListener("pointerdown", onPointerDown);
    stream.addEventListener("pointermove", onPointerMove);
    stream.addEventListener("pointerup", onPointerUp);
    stream.addEventListener("pointercancel", onPointerUp);
    stream.addEventListener("pointerenter", onPointerEnter);
    stream.addEventListener("pointerleave", onPointerLeave);
    stream.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("paste", onPaste, true);
    textInjectors.set(deviceId, (text) => sendControl({ type: "text", text }));

    return () => {
      closed = true;
      if (keyboardTargetId === deviceId) keyboardTargetId = null;
      textInjectors.delete(deviceId);
      stream.removeEventListener("pointerdown", onPointerDown);
      stream.removeEventListener("pointermove", onPointerMove);
      stream.removeEventListener("pointerup", onPointerUp);
      stream.removeEventListener("pointercancel", onPointerUp);
      stream.removeEventListener("pointerenter", onPointerEnter);
      stream.removeEventListener("pointerleave", onPointerLeave);
      stream.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("paste", onPaste, true);
      stream.classList.remove("is-keyboard-hot");
      socket.close();
      socketRef.current = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [deviceId, platform]);

  return (
    <div className="device-stream-wrap">
      <PhoneMockup mockupId={mockupId} landscape={landscape}>
        <div
          ref={streamRef}
          className="device-stream"
          tabIndex={0}
          aria-label="Device screen — hover or click to type, click to touch"
        >
          <div className="device-stream__video">
            <canvas ref={canvasRef} className="stream-canvas" hidden={platform === "ios"} />
            <img ref={imgRef} className="stream-image" alt="" hidden={platform !== "ios"} />
          </div>
        </div>
      </PhoneMockup>
      <div className="device-stream-footer">
        <span ref={statusRef} className="stream-status">
          Connecting…
        </span>
      </div>
    </div>
  );
}

function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i < data.length - 3; i++) {
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) {
        starts.push(i + 3);
        i += 2;
      } else if (i + 3 < data.length && data[i + 2] === 0 && data[i + 3] === 1) {
        starts.push(i + 4);
        i += 3;
      }
    }
  }
  if (starts.length === 0) return data.length ? [data] : [];
  const nals: Uint8Array[] = [];
  for (let i = 0; i < starts.length; i++) {
    const begin = starts[i];
    const end =
      i + 1 < starts.length ? starts[i + 1] - (data[starts[i + 1] - 3] === 0 ? 4 : 3) : data.length;
    if (end > begin) nals.push(data.subarray(begin, end));
  }
  return nals;
}

function annexBToAvcc(data: Uint8Array): Uint8Array {
  const nals = splitAnnexB(data);
  const total = nals.reduce((sum, nal) => sum + 4 + nal.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const nal of nals) {
    out[offset++] = (nal.length >> 24) & 0xff;
    out[offset++] = (nal.length >> 16) & 0xff;
    out[offset++] = (nal.length >> 8) & 0xff;
    out[offset++] = nal.length & 0xff;
    out.set(nal, offset);
    offset += nal.length;
  }
  return out;
}

function codecFromSps(sps: Uint8Array): string {
  const hex = (value: number) => value.toString(16).padStart(2, "0").toUpperCase();
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

function buildAvcDescription(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const config = new Uint8Array(11 + sps.length + pps.length);
  config[0] = 1;
  config[1] = sps[1];
  config[2] = sps[2];
  config[3] = sps[3];
  config[4] = 0xff;
  config[5] = 0xe1;
  config[6] = (sps.length >> 8) & 0xff;
  config[7] = sps.length & 0xff;
  config.set(sps, 8);
  const ppsOffset = 8 + sps.length;
  config[ppsOffset] = 1;
  config[ppsOffset + 1] = (pps.length >> 8) & 0xff;
  config[ppsOffset + 2] = pps.length & 0xff;
  config.set(pps, ppsOffset + 3);
  return config;
}
