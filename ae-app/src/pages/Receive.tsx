import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { loadWallet } from '../lib/keys';

export function Receive() {
  const wallet = loadWallet();
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!wallet?.accountId) return;
    QRCode.toDataURL(wallet.accountId, { width: 240, margin: 1 })
      .then(setQr)
      .catch(() => {});
  }, [wallet?.accountId]);

  if (!wallet?.accountId) return null;

  function copyId() {
    navigator.clipboard.writeText(wallet!.accountId);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="p-4 space-y-5">
      <h2 className="text-xl font-serif text-white">Receive Points</h2>
      {/* Copying the id is the path that always works, so it leads. Send can
          also read this code with the camera (Send, Search, Scan), where the
          browser allows the camera. */}
      <p className="text-sm text-gray-400">
        Share your Account ID and they can paste it into Send. With you in
        person, their wallet can also scan the code below (Send, then Search).
      </p>

      <div className="flex flex-col items-center gap-4 bg-navy border border-navy-light rounded-2xl p-6">
        {qr ? (
          <img src={qr} alt="Your account QR code" className="w-56 h-56 rounded-xl bg-white p-2" />
        ) : (
          <div className="w-56 h-56 rounded-xl bg-navy-light animate-pulse" />
        )}
        <div className="w-full text-center">
          <p className="text-xs text-gray-500 mb-1">Your Account ID</p>
          <p className="text-sm text-white font-mono break-all">{wallet.accountId}</p>
        </div>
        <button
          onClick={copyId}
          className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors"
        >
          {copied ? 'Copied!' : 'Copy Account ID'}
        </button>
      </div>

      {/* The receiver's half of an in-person payment (lib/inPerson.ts). */}
      <div className="bg-navy border border-navy-light rounded-2xl p-4 space-y-2">
        <h3 className="text-base text-white font-medium">Being paid in person?</h3>
        <p className="text-xs text-gray-400">
          When someone pays you face to face, their wallet shows a payment code. Scan it or paste it here, check who is
          paying and how much, and confirm.
        </p>
        <Link
          to="/receive/in-person"
          className="block w-full py-3 text-center bg-teal/20 text-teal rounded-xl text-sm font-medium hover:bg-teal/30 transition-colors"
        >
          Confirm a payment in person
        </Link>
      </div>
    </div>
  );
}
