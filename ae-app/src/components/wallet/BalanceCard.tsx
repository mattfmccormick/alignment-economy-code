import { Link } from 'react-router-dom';
import { displayPoints } from '../../lib/formatting';

interface Props {
  earnedBalance: string;
  lockedBalance: string;
}

/** The balance on the home screen. Opens what it was on every day before. */
export function BalanceCard({ earnedBalance, lockedBalance }: Props) {
  return (
    <Link
      to="/balance"
      aria-label="See your balance day by day"
      className="block bg-navy rounded-xl p-4 mx-4 border border-navy-light hover:border-teal/40 transition-colors"
    >
      <div className="flex items-baseline justify-between gap-3">
        <div>
          <p className="text-2xl font-serif text-white tabular-nums">
            {displayPoints(earnedBalance)}
          </p>
          <p className="text-xs text-gray-400 mt-0.5">earned points</p>
        </div>
        {BigInt(lockedBalance) > 0n && (
          <div className="text-right">
            <p className="text-sm text-gray-300 tabular-nums">{displayPoints(lockedBalance)}</p>
            <p className="text-xs text-gray-500">locked</p>
          </div>
        )}
      </div>
      <p className="text-[11px] text-teal mt-2">See each day →</p>
    </Link>
  );
}
