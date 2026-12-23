import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { api, getChainDomain, resetNetworkId } from '../lib/api';
import { getChain, isStopped } from '../lib/chain';
import { useContacts } from '../lib/contacts';
import { displayPoints, pointTypeLabel } from '../lib/formatting';
import {
  countersignInPersonPayment,
  inPersonAmountText,
  inPersonCodeProblem,
  inPersonReceived,
  inPersonSubmission,
  inPersonSubmitProblem,
  QrPartCollector,
  reviewInPersonCode,
  type Review,
} from '../lib/inPerson';
import { QrScanner } from '../components/QrScanner';

// The receiver's side of an in-person payment (lib/inPerson.ts). Their wallet
// shows a payment code; this reads it (camera or paste), checks it, shows who
// pays how much, and on Confirm countersigns it and sends the whole payment to
// this wallet's own node.

type Checked = Extract<Review, { ok: true }>;

const nowSec = () => Math.floor(Date.now() / 1000);

function clock(seconds: number): string {
  return new Date(seconds * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function ConfirmInPerson() {
  const wallet = loadWallet();
  const { nameOf } = useContacts();
  const [text, setText] = useState('');
  const [camera, setCamera] = useState(false);
  const [progress, setProgress] = useState<{ have: number; of: number } | null>(null);
  const collector = useRef(new QrPartCollector());
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState('');
  const [checked, setChecked] = useState<Checked | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState('');
  const [now, setNow] = useState(nowSec);

  useEffect(() => {
    if (!checked) return;
    const t = setInterval(() => setNow(nowSec()), 1000);
    return () => clearInterval(t);
  }, [checked]);

  if (!wallet?.accountId) return null;
  const me = wallet.accountId;

  async function check(code: string) {
    setChecking(true);
    setProblem('');
    try {
      const domain = await getChainDomain();
      const review = await reviewInPersonCode(code, {
        me,
        domain,
        now: nowSec(),
        getAccount: api.getAccount,
        getTransaction: api.getTransaction,
      });
      if (review.ok) {
        setChecked(review);
        setNow(nowSec());
      } else {
        setProblem(review.problem);
      }
    } catch {
      setProblem("Couldn't reach your node to check this code. Try again in a moment.");
    } finally {
      setChecking(false);
    }
  }

  function onScan(scanned: string) {
    const step = collector.current.add(scanned);
    if (step.kind === 'code') {
      setCamera(false);
      setProgress(null);
      setText(step.code);
      void check(step.code);
    } else if (step.kind === 'part') {
      setProblem('');
      setProgress({ have: step.have, of: step.of });
    } else if (/^[0-9a-fA-F]{40}$/.test(step.text)) {
      setProblem("That's an account number, not a payment code. On their wallet they choose Send, then In person, and show you the code it makes.");
    } else {
      setProblem("That QR code isn't an Alignment Economy payment code.");
    }
  }

  async function confirm() {
    if (!checked || !wallet) return;
    setConfirming(true);
    setProblem('');
    const p = checked.payment;
    try {
      // Checked again at the moment of confirming: the code may have run out
      // while it sat on screen, or the node may have moved to another network.
      const domain = await getChainDomain();
      const late = inPersonCodeProblem(p, { me, domain, now: nowSec() });
      if (late) {
        setProblem(late);
        setChecked(null);
        return;
      }
      const receiverSignature = countersignInPersonPayment(p, wallet.privateKey, domain);
      const res = await api.sendTransaction(inPersonSubmission(p, receiverSignature));
      if (res.success) {
        const what = `${inPersonAmountText(p)} from ${nameOf(p.from) ?? p.from}`;
        const chain = getChain();
        setDone(
          chain?.state === 'halted'
            ? `Your node took ${what}, but it has stopped following the network, so the payment may not go through. Check your history.`
            : isStopped(chain)
              ? `Accepted: ${what}. The network is paused, and this settles when it is back.`
              : `Accepted: ${what}. It settles with the next block, usually a few seconds.`,
        );
        setChecked(null);
        setText('');
      } else {
        if (res.error?.code === 'INVALID_SIGNATURE') resetNetworkId();
        setProblem(inPersonSubmitProblem(res.error, p));
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'The payment could not be sent. Try again.');
    } finally {
      setConfirming(false);
    }
  }

  function startOver() {
    setChecked(null);
    setProblem('');
    setText('');
    setProgress(null);
    setDone('');
    collector.current = new QrPartCollector();
  }

  if (done) {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Confirm a payment in person</h2>
        <div role="status" className="bg-teal/10 border border-teal/30 rounded-xl p-4 text-sm text-teal">{done}</div>
        <div className="flex gap-2">
          <Link to="/history" className="flex-1 py-3 rounded-xl border border-navy-light text-sm text-gray-300 text-center hover:text-white">
            See history
          </Link>
          <button onClick={startOver} className="flex-1 py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors">
            Confirm another
          </button>
        </div>
      </div>
    );
  }

  if (checked) {
    const p = checked.payment;
    const payerName = nameOf(p.from);
    const got = inPersonReceived(p.amount, p.pointType, checked.payer);
    const left = checked.expiresAt - now;
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Confirm a payment in person</h2>

        <div className="bg-navy rounded-2xl p-4 border border-navy-light space-y-3">
          <div>
            <p className="text-xs text-gray-400">Paying you</p>
            {payerName && <p className="text-base text-white font-medium">{payerName}</p>}
            <p className="text-sm text-white font-mono break-all">{p.from}</p>
          </div>
          <div>
            <p className="text-2xl text-white font-medium tabular-nums">{displayPoints(p.amount)}</p>
            <p className="text-sm text-gray-300">{pointTypeLabel(p.pointType)} points</p>
          </div>
          {p.memo && <p className="text-sm text-gray-300">Memo: {p.memo}</p>}
          {p.recipientIsHuman && <p className="text-xs text-gray-400">They marked you as a human.</p>}

          <div className="border-t border-navy-light pt-2 text-sm space-y-1">
            <div className="flex justify-between text-gray-400">
              <span>They pay</span>
              <span className="tabular-nums">{displayPoints(p.amount)} pts</span>
            </div>
            {got.burn > 0n && (
              <div className="flex justify-between text-amber-400">
                <span>Burns (they are {checked.payer.percentHuman}% human)</span>
                <span className="tabular-nums">-{displayPoints(got.burn)} pts</span>
              </div>
            )}
            <div className="flex justify-between text-gray-400">
              <span>Fee (0.5%)</span>
              <span className="tabular-nums">{displayPoints(got.fee)} pts</span>
            </div>
            <div className="flex justify-between text-white font-medium">
              <span>You receive</span>
              <span className="tabular-nums">{displayPoints(got.net)} pts</span>
            </div>
          </div>

          <p className="text-xs text-gray-400">
            Paid to your account <span className="font-mono break-all">{p.to}</span>
          </p>
          <p className="text-xs text-gray-400">
            {left > 0 ? `This code works until ${clock(checked.expiresAt)}.` : 'This code has run out. Ask them to make a new one.'}
          </p>
        </div>

        <p className="text-xs text-gray-400">
          Confirming says you are with this person and accept the payment. Your wallet signs it too and sends it to the network.
        </p>

        {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}

        <div className="flex gap-2">
          <button onClick={startOver} className="flex-1 py-3 rounded-xl border border-navy-light text-sm text-gray-300 hover:text-white">
            Cancel
          </button>
          <button
            onClick={confirm}
            disabled={confirming || left <= 0}
            className="flex-1 py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {confirming ? 'Confirming...' : 'Confirm'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      <h2 className="text-xl font-serif text-white">Confirm a payment in person</h2>
      <p className="text-sm text-gray-300">
        When someone pays you face to face, their wallet shows a payment code. Scan it, or paste it below. You see who is paying
        and how much before anything happens.
      </p>

      {camera ? (
        <QrScanner label="Point the camera at the code on their screen." onText={onScan} onClose={() => setCamera(false)} />
      ) : (
        <button
          onClick={() => { setCamera(true); setProblem(''); }}
          className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors"
        >
          Scan their code with the camera
        </button>
      )}
      {progress && progress.have > 0 && (
        <p role="status" className="text-xs text-teal">
          Got {progress.have} of {progress.of} parts. Keep the camera on their screen.
        </p>
      )}

      <div className="space-y-2">
        <label htmlFor="in-person-code" className="text-xs text-gray-400 block">Or paste the code they sent you</label>
        <textarea
          id="in-person-code"
          value={text}
          onChange={(e) => { setText(e.target.value); setProblem(''); }}
          placeholder="AEPAY1..."
          spellCheck={false}
          className="w-full h-28 bg-navy border border-navy-light rounded-xl p-3 text-xs text-white font-mono break-all placeholder-gray-600 focus:border-teal focus:outline-none"
        />
        <button
          onClick={() => void check(text)}
          disabled={!text.trim() || checking}
          className="w-full py-3 rounded-xl border border-teal text-sm text-teal font-medium hover:bg-teal/10 transition-colors disabled:opacity-50"
        >
          {checking ? 'Checking...' : 'Check the code'}
        </button>
      </div>

      {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}
    </div>
  );
}
