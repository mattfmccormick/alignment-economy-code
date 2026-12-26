import { useEffect, useRef, useState } from 'react';

// The camera, reading QR codes: picking who to pay from their Receive screen,
// and reading the codes of proof of human (components/human/CodeInput.tsx).
//
// A browser lets a page use the camera only when the page is secure (localhost
// or https). The wallet normally runs on localhost, so it works there; opened
// at a plain network address, or with no camera, this says so and the page
// offers pasting instead. The decoder (jsQR) loads only when the camera opens,
// so it adds nothing to the wallet's first load. Each frame is read on this
// device; no picture is kept or sent anywhere.

type Status = 'starting' | 'scanning' | 'unavailable' | 'blocked' | 'no-camera' | 'failed';

/** Whether this page may ask for the camera at all. */
function cameraAvailable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/** Widest frame handed to the decoder, in pixels: enough for a dense code, fast enough to read several times a second. */
const MAX_FRAME_WIDTH = 800;
const SCAN_EVERY_MS = 120;

const MESSAGES: Record<Exclude<Status, 'scanning'>, string> = {
  starting: 'Starting the camera...',
  unavailable: "This browser can't use the camera on this page. Paste the code instead.",
  blocked: "The camera is blocked for this wallet. Allow it in the browser's site settings, or paste the code instead.",
  'no-camera': 'No camera was found on this device. Paste the code instead.',
  failed: "The camera didn't start. Paste the code instead.",
};

export function QrScanner({ label, onText, onClose }: {
  /** What to point the camera at. */
  label: string;
  /** Each new text the camera reads. */
  onText: (text: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState<Status>(() => (cameraAvailable() ? 'starting' : 'unavailable'));
  const onTextRef = useRef(onText);
  useEffect(() => {
    onTextRef.current = onText;
  });

  useEffect(() => {
    if (!cameraAvailable()) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => stream?.getTracks().forEach((t) => t.stop());

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (stopped) { stop(); return; }
        // jsQR is a CommonJS module that also sets exports.default; bundlers
        // differ on which one `default` is, so take the function either way.
        const mod = await import('jsqr');
        const loaded = mod.default as unknown as typeof mod.default | { default: typeof mod.default };
        const jsQR = typeof loaded === 'function' ? loaded : loaded.default;
        const video = videoRef.current;
        if (stopped || !video) { stop(); return; }
        video.srcObject = stream;
        await video.play();
        if (stopped) return;
        setStatus('scanning');

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        let last = '';
        const tick = () => {
          if (stopped) return;
          if (ctx && video.readyState >= 2 && video.videoWidth > 0) {
            const scale = Math.min(1, MAX_FRAME_WIDTH / video.videoWidth);
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const found = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
            if (found?.data && found.data !== last) {
              last = found.data;
              onTextRef.current(found.data);
            }
          }
          timer = setTimeout(tick, SCAN_EVERY_MS);
        };
        tick();
      } catch (e) {
        stop();
        if (stopped) return;
        const name = e instanceof DOMException ? e.name : '';
        setStatus(
          name === 'NotAllowedError' || name === 'SecurityError' ? 'blocked'
          : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'no-camera'
          : 'failed',
        );
      }
    })();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      stop();
    };
  }, []);

  const working = status === 'starting' || status === 'scanning';
  return (
    <div className="bg-navy border border-navy-light rounded-xl p-3 space-y-2">
      {working && (
        <video
          ref={videoRef}
          muted
          playsInline
          aria-label="Camera"
          className="w-full max-h-80 rounded-lg bg-black object-cover"
        />
      )}
      <p role="status" className={`text-xs ${working ? 'text-gray-400' : 'text-amber-400'}`}>
        {status === 'scanning' ? label : MESSAGES[status]}
      </p>
      <button
        type="button"
        onClick={onClose}
        className="w-full py-2 rounded-lg border border-navy-light text-xs text-gray-400 hover:text-white"
      >
        {working ? 'Stop the camera' : 'Close'}
      </button>
    </div>
  );
}
