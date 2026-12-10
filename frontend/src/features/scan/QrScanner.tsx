import { t } from "../../i18n";
import { useEffect, useRef, useState } from "react";
import { getQrDecoder, type QrDecoder } from "./decoder";

interface Props {
  /** Paused while a verdict is displayed or a request is in flight. */
  active: boolean;
  onDetect: (token: string) => void;
}

const CROP_RATIO = 0.8; // analyse the centre square (the viewfinder), not the whole picture
const CROP_MAX_SIDE = 720; // enough pixels for a 4 cm badge, cheap to decode
const MIN_INTERVAL_MS = 90; // ~11 analyses per second, never two at the same time
const NO_PICTURE_MS = 3000; // no image by then: offer the agent a tap to reopen the camera
const REOPEN_DELAY_MS = 700; // camera cut by iOS: reopen after the sound has started
const MAX_AUTO_REOPEN = 3; // automatic reopenings allowed within ENDINGS_WINDOW_MS
const ENDINGS_WINDOW_MS = 15000;

export function QrScanner({ active, onDetect }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onDetectRef = useRef(onDetect);
  const activeRef = useRef(active);
  const [error, setError] = useState<string | null>(null);
  // No picture: the agent taps the viewfinder (iOS starts a video most reliably from a touch).
  const [needsTap, setNeedsTap] = useState(false);
  // What the camera and the video say when there is no picture (shown small, for the support).
  const [diagnostic, setDiagnostic] = useState("");
  // Bumped to open the camera again (iOS stops it when the app goes to the background).
  const [attempt, setAttempt] = useState(0);
  const freshRef = useRef(false); // next opening must close the camera first (second tap)
  const tapsRef = useRef(0);
  const watchdogRef = useRef(0);
  const endingsRef = useRef<number[]>([]); // when iOS cut the camera lately (automatic reopenings)

  onDetectRef.current = onDetect;
  activeRef.current = active;

  /** After NO_PICTURE_MS without any image, offer the tap and say why. */
  const armWatchdog = () => {
    window.clearTimeout(watchdogRef.current);
    watchdogRef.current = window.setTimeout(() => {
      const video = videoRef.current;
      if (video && video.videoWidth) return;
      setDiagnostic(describe(video));
      setNeedsTap(true);
    }, NO_PICTURE_MS);
  };

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    let decoder: QrDecoder | null = null;

    const resume = () => {
      if (document.visibilityState !== "visible" || stopped) return;
      const track = stream?.getVideoTracks()[0];
      if (stream && track?.readyState !== "live") {
        freshRef.current = true;
        setAttempt((n) => n + 1); // camera taken away while hidden: open it again
      } else {
        void videoRef.current?.play().catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", resume);

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError(t("camera.https"));
        return;
      }
      const decoderReady = getQrDecoder(); // loads while the camera starts
      armWatchdog();
      const fresh = freshRef.current;
      freshRef.current = false;
      try {
        stream = await acquireCamera(fresh);
      } catch (err) {
        setError(cameraError(err));
        return;
      }
      const video = videoRef.current;
      if (!video || stopped) {
        releaseCamera(stream);
        stream = null;
        return;
      }
      video.onloadeddata = () => {
        tapsRef.current = 0;
        setNeedsTap(false);
      };
      // In the app installed on the home screen, iOS ends the camera when the page makes a sound
      // (voice announcement, beep). Open it again by itself, a moment later; after several cuts in
      // a short time, leave it to the agent's tap.
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (stopped) return;
        const now = Date.now();
        endingsRef.current = [...endingsRef.current.filter((at) => now - at < ENDINGS_WINDOW_MS), now];
        if (endingsRef.current.length > MAX_AUTO_REOPEN) {
          setDiagnostic(`${describe(videoRef.current)} · ${endingsRef.current.length} coupures`);
          setNeedsTap(true);
          return;
        }
        window.setTimeout(() => {
          if (stopped) return;
          freshRef.current = true;
          setAttempt((n) => n + 1);
        }, REOPEN_DELAY_MS);
      });
      attach(video, stream);
      await video.play().catch(() => undefined); // refused: the watchdog offers the tap
      void enableContinuousFocus(stream);
      try {
        decoder = await decoderReady;
      } catch {
        setError(t("camera.reader"));
        return;
      }
      loop();
    }

    function loop() {
      if (stopped) return;
      const startedAt = performance.now();
      void analyse().finally(() => {
        const wait = Math.max(0, MIN_INTERVAL_MS - (performance.now() - startedAt));
        if (!stopped) timer = window.setTimeout(loop, wait);
      });
    }

    async function analyse() {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!decoder || !activeRef.current || !video || !canvas || video.readyState < 2 || !video.videoWidth) return;
      const side = Math.floor(Math.min(video.videoWidth, video.videoHeight) * CROP_RATIO);
      const size = Math.min(side, CROP_MAX_SIDE);
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return;
      const sx = (video.videoWidth - side) / 2;
      const sy = (video.videoHeight - side) / 2;
      context.drawImage(video, sx, sy, side, side, 0, 0, size, size);
      try {
        const text = await decoder.decode(canvas);
        if (text && activeRef.current && !stopped) onDetectRef.current(text.trim());
      } catch {
        /* one unreadable frame: try the next one */
      }
    }

    void start();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearTimeout(watchdogRef.current);
      document.removeEventListener("visibilitychange", resume);
      if (stream) releaseCamera(stream);
    };
  }, [attempt]);

  /**
   * First tap: plug the running camera into the video again and start it, inside the touch.
   * Second tap (still nothing): close the camera and open it again.
   */
  const tapToStart = () => {
    const video = videoRef.current;
    const stream = video?.srcObject instanceof MediaStream ? video.srcObject : null;
    setNeedsTap(false);
    if (video && stream && stream.getVideoTracks()[0]?.readyState === "live" && tapsRef.current === 0) {
      tapsRef.current = 1;
      video.srcObject = null;
      attach(video, stream);
      void video.play().catch(() => undefined);
      armWatchdog();
    } else {
      tapsRef.current = 0;
      endingsRef.current = []; // the agent asks again: automatic reopenings allowed again
      freshRef.current = true;
      setAttempt((n) => n + 1);
    }
  };

  if (error) return <p role="alert" className="error center">{error}</p>;
  return (
    <div className="viewfinder">
      <video ref={videoRef} playsInline muted autoPlay />
      <canvas ref={canvasRef} hidden />
      <div className="frame" aria-hidden />
      {needsTap && (
        <button type="button" className="camera-tap" onClick={tapToStart}>
          {t("camera.tap")}
          {diagnostic && <small>{diagnostic}</small>}
        </button>
      )}
    </div>
  );
}

/** iOS Safari plays a camera stream only when the element really carries these attributes;
 * React sets `muted` as a property only, so they are written before the stream is attached. */
function attach(video: HTMLVideoElement, stream: MediaStream) {
  video.muted = true;
  video.setAttribute("muted", "");
  video.setAttribute("playsinline", "");
  video.setAttribute("autoplay", "");
  video.srcObject = stream;
}

/** Short state of the camera and the video, e.g. "piste live · vidéo 0 · 0x0 · app". */
function describe(video: HTMLVideoElement | null): string {
  const stream = video?.srcObject instanceof MediaStream ? video.srcObject : null;
  const track = stream?.getVideoTracks()[0];
  const trackState = track ? `${track.readyState}${track.muted ? " muette" : ""}${track.enabled ? "" : " off"}` : "aucune";
  const standalone = (navigator as { standalone?: boolean }).standalone || matchMedia("(display-mode: standalone)").matches;
  const videoState = video ? `${video.readyState} · ${video.videoWidth}x${video.videoHeight}${video.paused ? " pause" : ""}` : "absente";
  return `piste ${trackState} · vidéo ${videoState} · ${standalone ? "app" : "navigateur"}`;
}

// --- one camera for the whole app ------------------------------------------------------------
// In development React mounts the scanner twice in a row; two cameras opened at once, one of them
// stopped at once, can leave the other one black on iOS. The scanners share a single stream,
// stopped a moment after the last one lets go.
let camera: { stream: MediaStream; users: number; stopTimer: number } | null = null;
let opening: Promise<MediaStream> | null = null;

const isLive = (stream: MediaStream) => stream.getVideoTracks().some((track) => track.readyState === "live");

function stopCamera() {
  if (!camera) return;
  window.clearTimeout(camera.stopTimer);
  camera.stream.getTracks().forEach((track) => track.stop());
  camera = null;
}

async function acquireCamera(fresh: boolean): Promise<MediaStream> {
  if (fresh || (camera && !isLive(camera.stream))) stopCamera();
  if (!camera) {
    opening ??= openCamera().finally(() => { opening = null; });
    const stream = await opening;
    // Another scanner may have registered the same stream while this one waited.
    const shared = camera as { stream: MediaStream } | null;
    if (shared?.stream !== stream) {
      stopCamera();
      camera = { stream, users: 0, stopTimer: 0 };
    }
  }
  const current = camera!;
  window.clearTimeout(current.stopTimer);
  current.users += 1;
  return current.stream;
}

function releaseCamera(stream: MediaStream) {
  if (!camera || camera.stream !== stream) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }
  camera.users -= 1;
  if (camera.users <= 0) camera.stopTimer = window.setTimeout(stopCamera, 500);
}

/** Back camera in good resolution; if the phone refuses these settings, the plainest request. */
async function openCamera(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
  } catch (err) {
    if (err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError")) throw err;
    return navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
  }
}

/** A message the agent can act on, with the browser's error name to help the support. */
function cameraError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return t("camera.denied");
  if (name === "NotReadableError" || name === "AbortError") return t("camera.busy");
  if (name === "NotFoundError" || name === "OverconstrainedError") return t("camera.none");
  return `${t("camera.denied")}${name ? ` (${name})` : ""}`;
}

/** Ask for continuous autofocus where the camera supports it (Android); ignored elsewhere. */
async function enableContinuousFocus(stream: MediaStream) {
  const track = stream.getVideoTracks()[0];
  const capabilities = (track?.getCapabilities?.() ?? {}) as { focusMode?: string[] };
  if (!capabilities.focusMode?.includes("continuous")) return;
  try {
    await track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] });
  } catch {
    /* not critical */
  }
}
