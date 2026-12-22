import { useEffect, useRef, useState, type ReactNode } from "react";

type CameraStatus = "off" | "requesting" | "on";

function cameraErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "Camera access was denied. Allow camera access in your browser and try again.";
      case "NotFoundError":
        return "No camera was found. Connect a camera and try again.";
      case "NotReadableError":
        return "Your camera may be in use by another app. Close it and try again.";
    }
  }
  return "Could not start the camera. Please try again.";
}

export default function InterviewCamera({ controls }: { controls?: ReactNode }) {
  const [status, setStatus] = useState<CameraStatus>("off");
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const requestRef = useRef(0);

  // Release the camera when leaving the interview, even if permission is pending.
  useEffect(() => {
    return () => {
      requestRef.current += 1;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    };
  }, []);

  function stopCamera(message: string | null = null) {
    requestRef.current += 1;
    const stream = streamRef.current;
    streamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    if (videoRef.current) videoRef.current.srcObject = null;
    setStatus("off");
    setError(message);
  }

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Camera access requires a supported browser on localhost or HTTPS.");
      return;
    }

    const request = ++requestRef.current;
    setStatus("requesting");
    setError(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "user" } },
        audio: false,
      });

      if (request !== requestRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack || !videoRef.current) {
        stopCamera("No camera video is available. Please try again.");
        return;
      }

      videoTrack.addEventListener("ended", () => {
        if (streamRef.current === stream) stopCamera("Camera disconnected. You can turn it on again.");
      }, { once: true });

      videoRef.current.srcObject = stream;
      setStatus("on");
    } catch (error) {
      if (request === requestRef.current) stopCamera(cameraErrorMessage(error));
    }
  }

  return (
    <section aria-label="Interview camera" className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-violet-500/30 bg-[#0d0820] shadow-[0_0_24px_rgba(139,92,246,0.12)]">
      <div className="relative flex min-h-[240px] flex-1 items-center justify-center overflow-hidden bg-[#060312] sm:min-h-[320px]">
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          aria-label="Your camera preview"
          className={`absolute inset-0 h-full w-full object-contain -scale-x-100 ${status === "on" ? "visible" : "invisible"}`}
        />
        {status !== "on" && (
          <div className="flex flex-col items-center justify-center gap-3 px-5 text-center text-violet-400">
            <div className="flex h-24 w-24 items-center justify-center rounded-full border border-violet-500/30 bg-violet-950/50 text-3xl font-semibold text-violet-100 shadow-[0_0_35px_rgba(139,92,246,0.15)]">YOU</div>
            <span className="text-sm text-violet-300">{status === "requesting" ? "Waiting for camera access…" : "Your camera is off"}</span>
            {status === "off" && <span className="text-xs text-violet-500">Turn on your camera when you're ready.</span>}
          </div>
        )}
        {status === "on" && (
          <span className="absolute bottom-4 left-4 flex items-center gap-2 rounded-md bg-black/65 px-3 py-1.5 text-sm font-medium text-white">
            <span className="h-2 w-2 rounded-full bg-emerald-400" /> You
          </span>
        )}
      </div>

      {error && <p role="alert" className="border-t border-violet-500/20 px-4 py-3 text-xs text-amber-300">{error}</p>}

      <div className="flex flex-wrap items-center justify-center gap-2 border-t border-violet-500/20 bg-[#100922] px-3 py-3 sm:gap-3">
        <button
          type="button"
          aria-pressed={status === "on"}
          onClick={status === "off" ? startCamera : () => stopCamera()}
          className={`flex min-w-[104px] items-center justify-center gap-2 rounded-full border px-4 py-2.5 text-xs font-medium transition-colors ${
            status === "on"
              ? "border-violet-400/50 bg-violet-500/20 text-violet-100 hover:bg-violet-500/30"
              : "border-violet-400/30 bg-[#1c1038] text-violet-200 hover:border-violet-400/60"
          }`}
        >
          <span aria-hidden="true">📹</span>
          {status === "on" ? "Turn camera off" : status === "requesting" ? "Cancel camera" : "Turn camera on"}
        </button>
        {controls}
      </div>
      <p className="bg-[#100922] px-4 pb-3 text-center text-[11px] text-violet-400">Your camera preview stays on your device.</p>
    </section>
  );
}
