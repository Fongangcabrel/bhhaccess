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

export function QrScanner({ active, onDetect }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onDetectRef = useRef(onDetect);
  const activeRef = useRef(active);
  const [error, setError] = useState<string | null>(null);
  // Safari can refuse to start the video on its own: the agent then taps the viewfinder once.
  const [needsTap, setNeedsTap] = useState(false);
  // Bumped to open the camera again (iOS stops it when the app goes to the background).
  const [attempt, setAttempt] = useState(0);

  onDetectRef.current = onDetect;
  activeRef.current = active;

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    let decoder: QrDecoder | null = null;
    let watchdog = 0;

    const resume = () => {
      if (document.visibilityState !== "visible" || stopped) return;
      const track = stream?.getVideoTracks()[0];
      if (stream && track?.readyState !== "live") {
        setAttempt((n) => n + 1); // camera taken away while hidden: open it again
      } else {
        void playVideo();
      }
    };
    document.addEventListener("visibilitychange", resume);

    async function playVideo() {
      const video = videoRef.current;
      if (!video || stopped) return;
      try {
        await video.play();
        if (video.videoWidth) setNeedsTap(false);
      } catch {
        setNeedsTap(true);
      }
    }

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError(t("camera.https"));
        return;
      }
      const decoderReady = getQrDecoder(); // loads while the camera starts
      // Watchdog: some iPhones never deliver a picture and never report an error (black viewfinder).
      // With no image after a few seconds, the agent is offered a tap, which reopens the camera
      // from a touch (what iOS accepts most reliably).
      watchdog = window.setTimeout(() => {
        const video = videoRef.current;
        if (!stopped && (!video || !video.videoWidth)) setNeedsTap(true);
      }, NO_PICTURE_MS);
      try {
        stream = await openCamera();
      } catch (err) {
        setError(cameraError(err));
        return;
      }
      const video = videoRef.current;
      if (!video || stopped) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      video.onloadeddata = () => setNeedsTap(false);
      // iOS Safari plays a camera stream only when the element really carries these attributes;
      // React sets `muted` as a property only, so they are written here before the stream is attached.
      video.muted = true;
      video.setAttribute("muted", "");
      video.setAttribute("playsinline", "");
      video.setAttribute("autoplay", "");
      video.srcObject = stream;
      await playVideo();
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
      window.clearTimeout(watchdog);
      document.removeEventListener("visibilitychange", resume);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [attempt]);

  const tapToStart = () => {
    const video = videoRef.current;
    setNeedsTap(false);
    if (video?.srcObject && video.videoWidth) {
      void video.play().catch(() => setAttempt((n) => n + 1));
    } else {
      setAttempt((n) => n + 1); // no picture at all: close the camera and open it again
    }
  };

  if (error) return <p role="alert" className="error center">{error}</p>;
  return (
    <div className="viewfinder">
      <video ref={videoRef} playsInline muted autoPlay />
      <canvas ref={canvasRef} hidden />
      <div className="frame" aria-hidden />
      {needsTap && (
        <button type="button" className="camera-tap" onClick={tapToStart}>{t("camera.tap")}</button>
      )}
    </div>
  );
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
