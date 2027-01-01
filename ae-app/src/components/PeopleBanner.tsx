// What the add chain needs you to know on the wallet: your account is paused
// (no daily points until someone adds you back), daily points are being held
// back after a fake you added, someone flagged you, or a case waits for your
// answer. Nothing shows when none of that is true.

import { Link } from 'react-router-dom';
import { loadWallet } from '../lib/keys';
import { dateText, daysLeftText, pointsText } from '../lib/people';
import { usePeopleAccount } from '../lib/people-send';

export function PeopleBanner() {
  const me = loadWallet()?.accountId ?? null;
  const { data } = usePeopleAccount(me);
  if (!data || !me) return null;
  const a = data.account;
  const flagged = data.openCases.filter((c) => c.targetId === me);
  const toAnswer = data.openCases.filter((c) => c.deciderId === me || (c.adderId === me && c.adderAnswer === null && c.deciderId !== me));
  const owed = BigInt(data.owedDailyPoints);

  return (
    <>
      {a.status === 'waiting' && (
        <Link to="/people" className="block mx-4 bg-gold/10 rounded-xl p-4 border border-gold/40 hover:border-gold/70">
          <p className="text-sm font-medium text-gold">Your account is paused</p>
          <p className="text-xs text-gray-300 mt-0.5">
            No daily points until someone on the network adds you back. Your savings are safe.
            {a.waitingUntil ? ` ${daysLeftText(a.waitingUntil)} left, until ${dateText(a.waitingUntil)}.` : ''}
          </p>
        </Link>
      )}
      {flagged.length > 0 && (
        <Link to={`/people/cases/${flagged[0].id}`} className="block mx-4 bg-gold/10 rounded-xl p-4 border border-gold/40 hover:border-gold/70">
          <p className="text-sm font-medium text-gold">Someone flagged your account</p>
          <p className="text-xs text-gray-300 mt-0.5">
            They think it may not be a real person. The person who added you and the people above them will be asked. If you are found real, you get their deposit.
          </p>
        </Link>
      )}
      {toAnswer.length > 0 && (
        <Link to={`/people/cases/${toAnswer[0].id}`} className="block mx-4 bg-teal/10 rounded-xl p-4 border border-teal/40 hover:border-teal/70">
          <p className="text-sm font-medium text-teal">{toAnswer.length === 1 ? 'A flag needs your answer' : `${toAnswer.length} flags need your answer`}</p>
          <p className="text-xs text-gray-300 mt-0.5">Someone in your part of the add chain was flagged. Say whether they are a real person.</p>
        </Link>
      )}
      {owed > 0n && (
        <Link to="/people" className="block mx-4 bg-navy rounded-xl p-4 border border-gold/40 hover:border-gold/70">
          <p className="text-sm font-medium text-gold">Daily points held back: {pointsText(data.owedDailyPoints)}</p>
          <p className="text-xs text-gray-300 mt-0.5">An account you added was found fake. This comes out of your next daily points.</p>
        </Link>
      )}
    </>
  );
}
