import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { api } from '../lib/api';
import {
  IN_PERSON_CODE_LIFETIME_SEC,
  inPersonAmountText,
  inPersonTxId,
  qrParts,
  type InPersonPayment,
} from '../lib/inPerson';
import { duration } from '../lib/chain';

// The payer's side of an in-person payment (lib/inPerson.ts): the signed
// payment as a QR code and as text, for the person being paid to scan or paste
// on their own wallet. This wallet does not send it: the receiver's wallet
// countersigns it and hands it to the network. Here we watch for it to arrive.

/** How long each QR part stays on screen. */
const PART_MS = 800;
/** How often to ask this node whether the payment has arrived. */
const WATCH_MS = 4000;
/** Keep watching this long after the code runs out: one confirmed at the last second still lands. */
const WATCH_GRACE_SEC = 5 * 60;

type Arrival = 'waiting' | 'confirmed' | 'paid';

export function InPersonCode({ payment, code, receiverName, onBack, onDone }: {
  payment: InPersonPayment;
  code: string;
  /** Their contact name, if saved. */
  receiverName?: string;
  /** Back to the form. The code still works. */
  onBack: () => void;
  onDone: () => void;
}) {
  const parts = useMemo(() => qrParts(code), [code]);
  const [images, setImages] = useState<string[]>([]);
  const [shown, setShown] = useState(0);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [arrival, setArrival] = useState<Arrival>('waiting');
  const [copied, setCopied] = useState(false);
  const [showText, setShowText] = useState(false);

  // Opened from the bottom of the payment form: start at the top, where the code is.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    let live = true;
    Promise.all(parts.map((p) => QRCode.toString(p, { type: 'svg', errorCorrectionLevel: 'L', margin: 2 })))
      .then((svgs) => { if (live) setImages(svgs.map((s) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(s)}`)); })
      .catch(() => {});
    return () => { live = false; };
  }, [parts]);

  useEffect(() => {
    if (parts.length < 2 || arrival !== 'waiting') return;
    const t = setInterval(() => setShown((i) => (i + 1) % parts.length), PART_MS);
    return () => clearInterval(t);
  }, [parts.length, arrival]);

  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);

  const txId = useMemo(() => inPersonTxId(payment.signature), [payment.signature]);
  const watchUntil = payment.timestamp + IN_PERSON_CODE_LIFETIME_SEC + WATCH_GRACE_SEC;
  useEffect(() => {
    if (arrival === 'paid') return;
    let live = true;
    const look = async () => {
      if (Math.floor(Date.now() / 1000) > watchUntil) return;
      try {
        const res = await api.getTransaction(txId);
        if (live && res.success) setArrival(res.data.blockNumber == null ? 'confirmed' : 'paid');
      } catch { /* the next look tries again */ }
    };
    void look();
    const t = setInterval(look, WATCH_MS);
    return () => { live = false; clearInterval(t); };
  }, [txId, arrival, watchUntil]);

  const left = payment.timestamp + IN_PERSON_CODE_LIFETIME_SEC - now;
  const expired = left <= 0;
  const what = inPersonAmountText(payment);
  const who = receiverName ?? 'them';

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

  const receiver = (
    <div className="bg-navy rounded-xl p-3 border border-navy-light text-sm space-y-1">
      <p className="text-white font-medium tabular-nums">{what}</p>
      <p className="text-xs text-gray-400">to {receiverName ? <span className="text-white">{receiverName}</span> : 'account'}</p>
      <p className="text-xs text-gray-400 font-mono break-all">{payment.to}</p>
      {payment.memo && <p className="text-xs text-gray-400">Memo: {payment.memo}</p>}
      {payment.recipientIsHuman && <p className="text-xs text-gray-400">You said this person is human.</p>}
    </div>
  );

  if (arrival !== 'waiting') {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Pay in person</h2>
        <div role="status" className="bg-teal/10 border border-teal/30 rounded-xl p-4 text-sm text-teal space-y-1">
          <p className="font-medium">{arrival === 'paid' ? 'Paid' : 'They confirmed'}</p>
          <p>
            {arrival === 'paid'
              ? `${what} went to ${who}.`
              : `${what} is on its way to ${who}. It settles with the next block, usually a few seconds.`}
          </p>
        </div>
        {receiver}
        <div className="flex gap-2">
          <Link to="/history" className="flex-1 py-3 rounded-xl border border-navy-light text-sm text-gray-300 text-center hover:text-white">
            See history
          </Link>
          <button onClick={onDone} className="flex-1 py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors">
            Done
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center gap-3">
        <button onClick={onBack} aria-label="Back to the payment" className="text-gray-400 hover:text-white text-lg">&larr;</button>
        <h2 className="text-xl font-serif text-white">Pay in person</h2>
      </div>

      {expired ? (
        <div className="bg-red-900/20 border border-red-500/40 rounded-xl p-3 text-sm text-red-300 space-y-1">
          <p className="font-medium">This code has run out</p>
          <p>Their wallet no longer accepts it. If they confirmed it in time, it shows in your history.</p>
        </div>
      ) : (
        <p className="text-sm text-gray-300">
          Show this to {who}. On their wallet they open <span className="text-white">Receive</span>, then{' '}
          <span className="text-white">Confirm a payment in person</span>, and scan it.
        </p>
      )}

      {!expired && (
        <div className="flex flex-col items-center gap-2 bg-navy border border-navy-light rounded-2xl p-4">
          {images[shown] ? (
            <img src={images[shown]} alt={`Payment code, part ${shown + 1} of ${parts.length}`} className="w-72 h-72 max-w-full rounded-xl bg-white p-1" />
          ) : (
            <div className="w-72 h-72 max-w-full rounded-xl bg-navy-light animate-pulse" />
          )}
          {parts.length > 1 && (
            <p className="text-xs text-gray-400 text-center">
              Part {shown + 1} of {parts.length}. The code changes by itself; hold the screen steady until their wallet has every part.
            </p>
          )}
          <p className="text-xs text-gray-400 text-center">
            Their wallet accepts this code for {left >= 60 ? duration(Math.ceil(left / 60) * 60) : duration(left)} more.
          </p>
        </div>
      )}

      {receiver}

      {!expired && (
        <div className="space-y-2">
          <p className="text-xs text-gray-400">Can't scan? Copy the code and send it to them in a message; they paste it on the same screen.</p>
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
              aria-label="Payment code"
              onFocus={(e) => e.currentTarget.select()}
              className="w-full h-32 bg-navy border border-navy-light rounded-xl p-2 text-[10px] text-gray-300 font-mono break-all"
            />
          )}
        </div>
      )}

      <p className="text-xs text-gray-400">
        Only account {payment.to} can accept this payment. Leaving this screen does not cancel it. If you make a new code, this one
        still works until it runs out, so check your history before paying twice.
      </p>

      <button onClick={expired ? onBack : onDone} className="w-full py-3 rounded-xl border border-navy-light text-sm text-gray-300 hover:text-white">
        {expired ? 'Make a new code' : 'Close'}
      </button>
    </div>
  );
}
