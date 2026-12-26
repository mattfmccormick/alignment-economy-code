// The Prove Human page under the proof-of-human rules: how long the score
// holds and what happens after, and the miners the network drew for an open
// review.

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { AccountName } from '../AccountName';
import { DRAW_DELAY_TEXT, dayText, whenText, type Check, type HumanAccount, type HumanSettings } from '../../lib/human-ops';

const nowSec = () => Math.floor(Date.now() / 1000);

/** Replaces the old decay card: the date the score holds until, then the fade. */
export function ScoreHoldCard({ account, settings, percentHuman }: { account: HumanAccount | null; settings: HumanSettings; percentHuman: number }) {
  const fade = settings.fadePointsPerMonth;
  const renewBy = account?.renewBy ?? null;
  const now = nowSec();
  return (
    <div className="bg-navy rounded-xl p-4 border border-navy-light space-y-2">
      <h3 className="text-sm font-medium text-gray-300">How long your score holds</h3>
      {percentHuman === 0 || renewBy === null ? (
        <p className="text-xs text-gray-400">
          Once you pass a Prove Human review, your score holds for {settings.holdDays} days. After that it drops by {fade} points every 30
          days until you finish a new review.
        </p>
      ) : now < renewBy ? (
        <>
          <div className="flex justify-between text-sm">
            <span className="text-gray-400">Holds until</span>
            <span className="text-white">{dayText(renewBy)}</span>
          </div>
          <p className="text-xs text-gray-400">
            After that it drops by {fade} points every 30 days until you finish a new Prove Human review. A new review holds it for another{' '}
            {settings.holdDays} days.
          </p>
        </>
      ) : (
        <>
          <div className="flex justify-between text-sm">
            <span className="text-gray-400">Started dropping</span>
            <span className="text-white">{dayText(renewBy)}</span>
          </div>
          {account?.nextFadeAt != null && (
            <div className="flex justify-between text-sm">
              <span className="text-gray-400">Next drop of {fade} points</span>
              <span className="text-white">{dayText(account.nextFadeAt)}</span>
            </div>
          )}
          <p className="text-xs text-gray-400">Finish a new Prove Human review to stop the drops and hold your score for {settings.holdDays} days.</p>
        </>
      )}
    </div>
  );
}

/** The miners drawn for an open review, by full account number, or that the draw is still coming. */
export function DrawnReviewers({ panelId }: { panelId: string }) {
  const [check, setCheck] = useState<Check | null>(null);
  useEffect(() => {
    let live = true;
    const look = () => {
      api.getCheck(panelId).then((r) => { if (live && r.success) setCheck(r.data); }).catch(() => {});
    };
    look();
    const t = setInterval(look, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [panelId]);

  if (!check || check.draw.status === 'drawing') {
    return <p className="text-xs text-gray-400">The network picks the miners who review you {DRAW_DELAY_TEXT} after you ask.</p>;
  }
  const seated = check.seats.filter((s) => s.status === 'seated' || s.status === 'done' || s.status === 'missed');
  return (
    <div className="space-y-2">
      <p className="text-xs text-gray-300">The network picked {seated.length === 1 ? 'this miner' : `these ${seated.length} miners`} to review you:</p>
      <ul className="space-y-2">
        {seated.map((s) => (
          <li key={s.seat} className="border-l-2 border-navy-light pl-2">
            <AccountName id={s.accountId} />
            <p className="text-[11px] text-gray-400">
              {s.status === 'done' ? 'Scored you' : s.status === 'missed' ? 'Missed the deadline; another miner takes the seat' : s.deadline ? `Scores by ${whenText(s.deadline)}` : 'Has not scored yet'}
            </p>
          </li>
        ))}
      </ul>
      {seated.some((s) => s.status === 'seated') && (
        <p className="text-xs text-gray-400">
          If you meet one of them in person and they show you a meeting code, open{' '}
          <Link to="/meeting" className="text-teal">Confirm a meeting</Link>.
        </p>
      )}
    </div>
  );
}
