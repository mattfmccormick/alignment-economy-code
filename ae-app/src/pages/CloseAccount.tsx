// Close a second account with both keys (lib/human-ops.ts same_owner_proof).
// The older account's wallet signs first and shows a code; the newer
// account's wallet reads it, says plainly what closing means, countersigns it
// and sends it. The newer account closes for good. No recovery words are asked
// for or shown: each wallet signs with the key it already holds.

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getChainDomain } from '../lib/api';
import type { ChainDomain } from '../lib/crypto';
import { loadWallet } from '../lib/keys';
import { useAccount } from '../hooks/useAccount';
import { displayPoints } from '../lib/formatting';
import { accountIdProblem } from '../lib/contacts';
import { reasonText, reviewCloseCode, useHumanStatus } from '../lib/human';
import {
  CLOSE_CODE_LIFETIME_SEC,
  CLOSE_CODE_PREFIX,
  codeTimeProblem,
  countersignCloseProof,
  encodeCloseCode,
  sameDomain,
  signCloseProof,
  type SameOwnerProofOp,
} from '../lib/human-ops';
import { AccountName } from '../components/AccountName';
import { AccountPicker } from '../components/human/HumanParts';
import { CodeDisplay } from '../components/human/CodeDisplay';
import { CodeInput } from '../components/human/CodeInput';

const nowSec = () => Math.floor(Date.now() / 1000);

type Side = null | 'older' | 'newer';

export function CloseAccount() {
  const wallet = loadWallet();
  const { loaded, active } = useHumanStatus();
  const [side, setSide] = useState<Side>(null);

  if (!wallet?.accountId) return null;
  if (loaded && !active) {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Close a second account</h2>
        <p className="text-sm text-gray-300">This starts when the network switches to the new proof-of-human rules.</p>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      <h2 className="text-xl font-serif text-white">Close a second account</h2>
      {side === null && (
        <>
          <p className="text-sm text-gray-300">
            If you have two accounts, close the newer one. Both accounts sign: first the older one, on its wallet, then the newer one. The
            newer account closes for good. What it paid the older account is taken back.
          </p>
          <div className="space-y-2">
            <button onClick={() => setSide('older')} className="w-full text-left bg-navy rounded-xl p-4 border border-navy-light hover:border-teal/50">
              <p className="text-sm text-white">This wallet has the older account, the one I keep</p>
              <p className="text-xs text-gray-500">Start here: make a code for the newer account&apos;s wallet.</p>
            </button>
            <button onClick={() => setSide('newer')} className="w-full text-left bg-navy rounded-xl p-4 border border-navy-light hover:border-teal/50">
              <p className="text-sm text-white">This wallet has the newer account, the one to close</p>
              <p className="text-xs text-gray-500">Scan the code the older account&apos;s wallet made.</p>
            </button>
          </div>
        </>
      )}
      {side === 'older' && <OlderSide me={wallet.accountId} privateKey={wallet.privateKey} onBack={() => setSide(null)} />}
      {side === 'newer' && <NewerSide me={wallet.accountId} privateKey={wallet.privateKey} onBack={() => setSide(null)} />}
    </div>
  );
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button onClick={onBack} className="text-sm text-gray-400 hover:text-white">
      &larr; Choose again
    </button>
  );
}

/** The older account: name the newer one, sign, and show the code. */
function OlderSide({ me, privateKey, onBack }: { me: string; privateKey: string; onBack: () => void }) {
  const [newer, setNewer] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ code: string; op: SameOwnerProofOp } | null>(null);
  const [now, setNow] = useState(nowSec);

  useEffect(() => {
    if (!made) return;
    const t = setInterval(() => setNow(nowSec()), 1000);
    return () => clearInterval(t);
  }, [made]);

  async function make() {
    const p = accountIdProblem(newer);
    if (p) { setProblem(p); return; }
    if (newer === me) { setProblem('That is this account. Name the newer account, the one to close.'); return; }
    setBusy(true);
    setProblem('');
    try {
      const [mine, theirs] = await Promise.all([api.getAccount(me), api.getAccount(newer)]);
      if (!theirs.success) { setProblem('The network has no open account with that number.'); return; }
      if (!mine.success) { setProblem("Couldn't look up this account. Try again in a moment."); return; }
      if (!theirs.data.isActive) { setProblem('That account is already closed.'); return; }
      const theyAreOlder = theirs.data.createdAt < mine.data.createdAt || (theirs.data.createdAt === mine.data.createdAt && newer < me);
      if (theyAreOlder) {
        setProblem('That account is older than this one. Only the newer account can be closed, so make the code on the wallet of that account instead, and name this one.');
        return;
      }
      const domain: ChainDomain = await getChainDomain();
      const op = signCloseProof({ olderId: me, newerId: newer, timestamp: nowSec() }, privateKey, domain);
      setMade({ code: encodeCloseCode(op, domain), op });
      setNow(nowSec());
    } catch {
      setProblem("Couldn't reach your node. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  if (made) {
    const left = made.op.timestamp + CLOSE_CODE_LIFETIME_SEC - now;
    return (
      <div className="space-y-4">
        <BackButton onBack={onBack} />
        <p className="text-sm text-gray-300">
          On the newer account&apos;s wallet, open <span className="text-white">More</span>, then{' '}
          <span className="text-white">Close a second account</span>, choose the newer account, and scan this code or paste it.
        </p>
        {left > 0 ? (
          <>
            <CodeDisplay code={made.code} label="Closing code" />
            <p className="text-xs text-gray-400">The newer account&apos;s wallet takes this code for {Math.max(1, Math.ceil(left / 60))} more minutes.</p>
          </>
        ) : (
          <p className="text-sm text-gold">This code has run out. Go back and make a new one.</p>
        )}
        <div className="bg-navy rounded-xl p-3 border border-navy-light">
          <p className="text-[11px] text-gray-500">The account that closes</p>
          <AccountName id={made.op.newerId} />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <BackButton onBack={onBack} />
      <p className="text-sm text-gray-300">
        This wallet signs that this account and the newer one have one owner. Nothing happens until the newer account&apos;s wallet signs too.
      </p>
      <AccountPicker label="The newer account, the one to close" value={newer} onChange={setNewer} inputId="close-newer" />
      {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}
      <button onClick={make} disabled={busy} className="w-full py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50">
        {busy ? 'Making the code...' : 'Make the code'}
      </button>
    </div>
  );
}

/** The newer account: read the code, say what closing means, countersign and send. */
function NewerSide({ me, privateKey, onBack }: { me: string; privateKey: string; onBack: () => void }) {
  const { account } = useAccount(me);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState('');
  const [checked, setChecked] = useState<{ op: SameOwnerProofOp; domain: ChainDomain } | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  async function check(code: string) {
    setChecking(true);
    setProblem('');
    try {
      const domain = await getChainDomain();
      const review = await reviewCloseCode(code, { me, domain, now: nowSec(), getAccount: api.getAccount });
      if (review.ok) setChecked({ op: review.op, domain });
      else setProblem(review.problem);
    } catch {
      setProblem("Couldn't reach your node to check this code. Try again in a moment.");
    } finally {
      setChecking(false);
    }
  }

  async function send() {
    if (!checked) return;
    setBusy(true);
    setProblem('');
    try {
      const domain = await getChainDomain();
      const late = codeTimeProblem(checked.op.timestamp, nowSec(), CLOSE_CODE_LIFETIME_SEC);
      if (late || !sameDomain(domain, checked.domain)) {
        setProblem(late ?? 'The node moved to another network. Make a new code on the older account.');
        setChecked(null);
        return;
      }
      const res = await api.sendHumanOperation(countersignCloseProof(checked.op, privateKey, domain));
      if (res.success) setDone(true);
      else setProblem(reasonText(res.error, 'It was not sent. Try again.'));
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'It was not sent. Try again.');
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div role="status" className="bg-teal/10 border border-teal/30 rounded-xl p-4 text-sm text-teal space-y-2">
        <p>Sent. This account closes once the next block carries it, usually about 10 seconds.</p>
        <p className="text-gray-300">From then on, use your older account&apos;s wallet.</p>
      </div>
    );
  }

  if (checked) {
    return (
      <div className="space-y-4">
        <BackButton onBack={() => { setChecked(null); setUnderstood(false); }} />
        <div className="bg-red-500/10 rounded-xl p-4 border border-red-500/40 space-y-2">
          <p className="text-sm font-medium text-red-400">This closes this account for good</p>
          <AccountName id={me} />
          <ul className="list-disc pl-5 text-xs text-gray-300 space-y-1">
            <li>It can never be opened again.</li>
            <li>
              Its earned points{account ? ` (${displayPoints(account.earnedBalance)})` : ''} and locked points
              {account && BigInt(account.lockedBalance) > 0n ? ` (${displayPoints(account.lockedBalance)})` : ''} are destroyed.
            </li>
            <li>What this account paid the older account, less what the older account paid it, is taken back from the older account.</li>
            <li>Flags it filed end, and flags on it end.</li>
          </ul>
        </div>
        <div className="bg-navy rounded-xl p-3 border border-navy-light">
          <p className="text-[11px] text-gray-500">The older account, which you keep</p>
          <AccountName id={checked.op.olderId} />
        </div>
        <label className="flex items-start gap-2 text-sm text-gray-300">
          <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} className="mt-1" />
          <span>I own both accounts, and I want this one closed for good.</span>
        </label>
        {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}
        <button
          onClick={send}
          disabled={!understood || busy}
          className="w-full py-3 bg-red-500/10 border border-red-500/40 text-red-400 rounded-xl text-sm font-medium disabled:opacity-50"
        >
          {busy ? 'Closing...' : 'Close this account for good'}
        </button>
        <Link to="/" className="block text-center text-sm text-gray-400 hover:text-white">Cancel</Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <BackButton onBack={onBack} />
      <p className="text-sm text-gray-300">Scan the code your older account&apos;s wallet shows, or paste it. You see what happens before anything is sent.</p>
      <CodeInput prefix={CLOSE_CODE_PREFIX} what="closing code" scanLabel="Point the camera at the code on the other screen." checking={checking} onCode={(c) => void check(c)} />
      {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}
    </div>
  );
}
