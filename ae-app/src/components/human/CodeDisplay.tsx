// A code for another device to scan (lib/human-ops.ts): shown as a short loop
// of QR parts, with a way to copy it as text instead.

import { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { codeParts } from '../../lib/human-ops';

/** How long each QR part stays on screen. */
const PART_MS = 800;

export function CodeDisplay({ code, label }: { code: string; label: string }) {
  const parts = useMemo(() => codeParts(code), [code]);
  const [images, setImages] = useState<string[]>([]);
  const [shown, setShown] = useState(0);
  const [copied, setCopied] = useState(false);
  const [showText, setShowText] = useState(false);

  useEffect(() => {
    let live = true;
    Promise.all(parts.map((p) => QRCode.toString(p, { type: 'svg', errorCorrectionLevel: 'L', margin: 2 })))
      .then((svgs) => { if (live) setImages(svgs.map((s) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(s)}`)); })
      .catch(() => {});
    return () => { live = false; };
  }, [parts]);

  useEffect(() => {
    if (parts.length < 2) return;
    const t = setInterval(() => setShown((i) => (i + 1) % parts.length), PART_MS);
    return () => clearInterval(t);
  }, [parts.length]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The clipboard needs a secure page. The text is right below to select by hand.
      setShowText(true);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col items-center gap-2 bg-navy border border-navy-light rounded-2xl p-4">
        {images[shown] ? (
          <img src={images[shown]} alt={`${label}, part ${shown + 1} of ${parts.length}`} className="w-72 h-72 max-w-full rounded-xl bg-white p-1" />
        ) : (
          <div className="w-72 h-72 max-w-full rounded-xl bg-navy-light animate-pulse" />
        )}
        {parts.length > 1 && (
          <p className="text-xs text-gray-400 text-center">
            Part {shown + 1} of {parts.length}. The code changes by itself; hold the screen steady until the other device has every part.
          </p>
        )}
      </div>
      <div className="flex gap-2">
        <button onClick={copy} className="flex-1 py-2.5 bg-teal/20 text-teal rounded-xl text-sm font-medium hover:bg-teal/30 transition-colors">
          {copied ? 'Copied' : 'Copy the code'}
        </button>
        <button onClick={() => setShowText((s) => !s)} className="flex-1 py-2.5 rounded-xl border border-navy-light text-sm text-gray-300 hover:text-white">
          {showText ? 'Hide the text' : 'Show the code as text'}
        </button>
      </div>
      {showText && (
        <textarea
          readOnly
          value={code}
          aria-label={label}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full h-32 bg-navy border border-navy-light rounded-xl p-2 text-[10px] text-gray-300 font-mono break-all"
        />
      )}
    </div>
  );
}
