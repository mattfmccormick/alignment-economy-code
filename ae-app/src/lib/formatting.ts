const PRECISION = 100_000_000;

/**
 * Points for people to read, written out in full like a bank does it:
 * "1,400,000.00". Never shortened to "1.40M". Rounded to two decimals, so it is
 * for reading only.
 */
export function displayPoints(raw: string | bigint | number): string {
  const units = typeof raw === 'bigint' ? raw : /^-?\d+$/.test(String(raw)) ? BigInt(raw) : BigInt(Math.round(Number(raw)) || 0);
  const size = units < 0n ? -units : units;
  // In whole numbers: past about 90 million points a float loses the cents.
  const cents = (size + 500_000n) / 1_000_000n;
  return `${units < 0n && cents > 0n ? '-' : ''}${(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`;
}

/** The same for an amount that is already in points (a preview of what is being typed). */
export function displayAmount(points: number): string {
  return points.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * What is typed in an amount box, with its commas: "1400000.5" shows as
 * "1,400,000.5". Takes and leaves the decimals as typed.
 */
export function groupAmount(amount: string): string {
  const [whole, decimals] = amount.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ',');
  return decimals === undefined ? grouped : `${grouped}.${decimals}`;
}

/** A finished amount: at least two decimals, "1400000" as "1400000.00". Empty stays empty. */
export function tidyAmount(amount: string): string {
  if (!/\d/.test(amount)) return '';
  const [whole, decimals = ''] = amount.split('.');
  return `${whole || '0'}.${decimals.padEnd(2, '0')}`;
}

/** "Dec 22", or "Tue, Dec 22" with the weekday, for a day of the history (YYYY-MM-DD). */
export function historyDate(iso: string, weekday = false): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {
    ...(weekday ? { weekday: 'short' } : {}), month: 'short', day: 'numeric', timeZone: 'UTC',
  });
}

const PRECISION_BIG = BigInt(PRECISION);
const DECIMALS = 8;

/**
 * Exact, machine-readable rendering of a base-unit balance as points.
 *
 * Distinct from displayPoints, which is for HUMANS and is lossy on purpose: it
 * inserts thousands separators and rounds to two decimals. Feeding that back
 * into an amount is how the MAX button used to produce amounts you could not
 * send: toBaseUnits rejects the commas, and the rounding could go UP past the
 * balance and come back as "insufficient balance" on a button whose entire
 * promise is "all of it".
 *
 * This one truncates rather than rounds (you can never end up asking for more
 * than you hold), emits no separators or suffixes, and does the arithmetic in
 * bigint so balances above 2^53 base units stay exact.
 */
export function baseUnitsToExactDisplay(raw: string | bigint): string {
  const units = typeof raw === 'bigint' ? raw : BigInt(raw || '0');
  if (units <= 0n) return '0';
  const whole = units / PRECISION_BIG;
  const frac = units % PRECISION_BIG;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return `${whole}.${fracStr}`;
}

/**
 * Convert a display amount (points, may be fractional) into the canonical
 * base-unit integer string (10^8 per point) that the protocol signs and stores.
 * This is the single place the wallet turns a user-entered amount into money;
 * it matches the server's base-unit contract (see the transaction route).
 *
 * Plain decimal strings are parsed digit by digit in bigint rather than through
 * a float. `Math.round(n * 1e8)` is exact only while `n * 1e8` stays under
 * 2^53, i.e. about 90 million points — beyond that it silently rounds someone's
 * balance. Digits past 8 decimal places are truncated, never rounded up, so a
 * conversion can never produce more money than the user typed.
 */
export function toBaseUnits(displayAmount: string | number): string {
  const asText = typeof displayAmount === 'string' ? displayAmount.trim() : String(displayAmount);

  // Plain decimal: exact bigint path. Anything else (exponential notation from
  // String(1e-7), stray characters) falls through to the numeric path below,
  // which validates and rejects.
  const m = /^(\d+)(?:\.(\d*))?$/.exec(asText);
  if (m) {
    const whole = BigInt(m[1]);
    const fracDigits = (m[2] ?? '').slice(0, DECIMALS).padEnd(DECIMALS, '0');
    return (whole * PRECISION_BIG + BigInt(fracDigits)).toString();
  }

  const n = typeof displayAmount === 'string' ? Number(displayAmount) : displayAmount;
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`invalid amount: ${displayAmount}`);
  }
  return BigInt(Math.round(n * PRECISION)).toString();
}

export function displayPercent(share: number): string {
  if (share >= 1) return share.toFixed(2) + '%';
  if (share >= 0.01) return share.toFixed(4) + '%';
  return share.toFixed(6) + '%';
}

/**
 * What a person reads for a point type.
 *
 * The protocol still calls the 1,440-a-day allocation `active` (column names,
 * signed payloads, the white paper's math). People see it as "Daily", which is
 * what it is: the points that arrive every day and reset every night. Only the
 * label changes; every value sent to the node stays `active`.
 */
/** What kind of account this is, for one that is not a person's. */
export function accountKindText(type: string): string {
  if (type === 'government') return 'Government account';
  if (type === 'ai_bot') return 'Bot account';
  return 'Business account';
}

export function pointTypeLabel(pointType: string): string {
  if (pointType === 'active') return 'Daily';
  return pointType.charAt(0).toUpperCase() + pointType.slice(1);
}

export function truncateId(id: string, chars: number = 8): string {
  if (id.length <= chars * 2 + 3) return id;
  return id.slice(0, chars) + '...' + id.slice(-chars);
}

export function countdown(seconds: number): string {
  if (seconds <= 0) return 'Expired';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/**
 * Block height for a status line (Mining).
 *
 * At roughly a block a second the chain passes 31 million in a year and 315
 * million in a decade, so a raw grouped number stops being readable long before
 * it stops being wrong. Abbreviate past a million, with two decimals: a height
 * is an identifier people compare between machines, so "2.85M" carries useful
 * signal where "2.8M" hides a 50,000-block gap. Callers put the exact number
 * in a `title`, one hover away.
 */
export function formatBlockHeight(n: number): string {
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + 'B';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
  return n.toLocaleString('en-US');
}

export function timeAgo(timestamp: number): string {
  const diff = Math.floor(Date.now() / 1000) - timestamp;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

/**
 * Seconds until the next daily expiry boundary (08:59 UTC).
 *
 * The protocol expires unspent Active, Supportive and Ambient points at 08:59
 * UTC every day — a fixed global clock, deliberately not shifted by daylight
 * saving. Everything in this economy is scoped to that boundary, and it is the
 * single most surprising mechanic for a new user, so the number in front of
 * them has to be real.
 *
 * It was not: the wallet rendered the literal string "Expires in 14h" at every
 * hour of every day. Someone opening the app ten minutes before the boundary
 * was told they had fourteen hours.
 */
export function secondsUntilDailyExpiry(now: Date = new Date()): number {
  const boundary = new Date(now);
  boundary.setUTCHours(8, 59, 0, 0);
  // Already past today's boundary — the next one is tomorrow.
  if (boundary.getTime() <= now.getTime()) {
    boundary.setUTCDate(boundary.getUTCDate() + 1);
  }
  return Math.floor((boundary.getTime() - now.getTime()) / 1000);
}
