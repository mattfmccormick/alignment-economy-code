// The person's side of a meeting with a drawn miner (lib/human-ops.ts
// meeting_attest). The miner's app shows a meeting code it signed the moment
// they met; this reads it, checks it names this account and an open check of
// it, shows the miner's full account number, and on Confirm countersigns it
// and sends it to the network.

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getChainDomain } from '../lib/api';
import type { ChainDomain } from '../lib/crypto';
import { loadWallet } from '../lib/keys';
import { reasonText, reviewMeetingCode, useHumanStatus } from '../lib/human';
import {
  CHECK_KIND_TEXT,
  MEETING_CLOCK_SKEW_SEC,
  MEETING_CODE_LIFETIME_SEC,
  MEETING_CODE_PREFIX,
  codeTimeProblem,
  countersignMeeting,
  sameDomain,
  whenText,
  type Check,
  type MeetingAttestOp,
} from '../lib/human-ops';
import { AccountName } from '../components/AccountName';
import { CodeInput } from '../components/human/CodeInput';

const nowSec = () => Math.floor(Date.now() / 1000);

export function ConfirmMeeting() {
  const wallet = loadWallet();
  const { status } = useHumanStatus();
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState('');
  const [checked, setChecked] = useState<{ op: MeetingAttestOp; check: Check; domain: ChainDomain } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState(false);
  const [now, setNow] = useState(nowSec);
  const [round, setRound] = useState(0);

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
      const review = await reviewMeetingCode(code, { me, domain, now: nowSec(), getCheck: api.getCheck, getAccount: api.getAccount });
      if (review.ok) {
        setChecked({ op: review.op, check: review.check, domain });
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

  async function confirm() {
    if (!checked || !wallet) return;
    setConfirming(true);
    setProblem('');
    try {
      const domain = await getChainDomain();
      const late = codeTimeProblem(checked.op.timestamp, nowSec(), MEETING_CODE_LIFETIME_SEC, MEETING_CLOCK_SKEW_SEC);
      if (late || !sameDomain(domain, checked.domain)) {
        setProblem(late ?? 'The node moved to another network. Ask the miner for a new code.');
        setChecked(null);
        return;
      }
      const res = await api.sendHumanOperation(countersignMeeting(checked.op, wallet.privateKey, domain));
      if (res.success) {
        setDone(true);
        setChecked(null);
      } else {
        setProblem(reasonText(res.error, 'The meeting was not sent. Try again.'));
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'The meeting was not sent. Try again.');
    } finally {
      setConfirming(false);
    }
  }

  function startOver() {
    setChecked(null);
    setProblem('');
    setDone(false);
    setRound((r) => r + 1);
  }

  if (done) {
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Confirm a meeting</h2>
        <div role="status" className="bg-teal/10 border border-teal/30 rounded-xl p-4 text-sm text-teal">
          Sent. The meeting counts once the next block carries it, usually about 10 seconds.
        </div>
        <div className="flex gap-2">
          <Link to="/flags" className="flex-1 py-3 rounded-xl border border-navy-light text-sm text-gray-300 text-center hover:text-white">
            See your flags
          </Link>
          <button onClick={startOver} className="flex-1 py-3 bg-teal text-white rounded-xl text-sm font-medium hover:bg-teal-dark transition-colors">
            Confirm another
          </button>
        </div>
      </div>
    );
  }

  if (checked) {
    const { op, check } = checked;
    const left = op.timestamp + MEETING_CODE_LIFETIME_SEC - now;
    const pair = check.draw.kind === 'pair';
    return (
      <div className="p-4 space-y-4">
        <h2 className="text-xl font-serif text-white">Confirm a meeting</h2>
        <div className="bg-navy rounded-2xl p-4 border border-navy-light space-y-3">
          <div>
            <p className="text-xs text-gray-400">Miner you met</p>
            <AccountName id={op.accountId} offerSave />
          </div>
          <div>
            <p className="text-xs text-gray-400">For</p>
            <p className="text-sm text-white">{CHECK_KIND_TEXT[check.draw.kind]} of this account</p>
          </div>
          <div>
            <p className="text-xs text-gray-400">The miner signed at</p>
            <p className="text-sm text-white">{whenText(op.timestamp)}</p>
          </div>
          {pair && (
            <p className="text-xs text-gray-300">
              This is one side of a pair check. The miner meeting the other account must sign within {status?.settings.sameMomentSeconds ?? 60}{' '}
              seconds of this time, or the pair check does not pass.
            </p>
          )}
          <p className="text-xs text-gray-400">
            {left > 0 ? `This code works for ${left <= 60 ? `${Math.max(1, left)} more seconds` : `${Math.ceil(left / 60)} more minutes`}.` : 'This code has run out. Ask the miner for a new one.'}
          </p>
        </div>
        <p className="text-xs text-gray-400">
          Confirm only if you are with this miner in person right now. Your wallet signs the meeting too and sends it to the network.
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
            {confirming ? 'Confirming...' : 'Confirm we met'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      <h2 className="text-xl font-serif text-white">Confirm a meeting</h2>
      <p className="text-sm text-gray-300">
        When a miner the network picked for your check meets you in person, their app shows a meeting code. Scan it, or paste it below. You see
        which miner it is before anything is sent.
      </p>
      <CodeInput key={round} prefix={MEETING_CODE_PREFIX} what="meeting code" scanLabel="Point the camera at the code on the miner's screen." checking={checking} onCode={(c) => void check(c)} />
      {problem && <p role="alert" className="text-sm text-red-400">{problem}</p>}
    </div>
  );
}
