// Pieces the miner's proof-of-human pages share: a flag's status, a flag in a
// list, one check with its drawn miners, an account picker that takes any full
// account number as well as a contact, and a code shown for a phone to scan.

import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { AccountLabel } from '../AccountLabel';
import { useContacts } from '../../lib/contacts';
import { accountIdProblem, flagKindText } from '../../lib/human';
import {
  CHECK_KIND_TEXT,
  FLAG_STATUS_TEXT,
  seatText,
  codeParts,
  dayText,
  pausedIds,
  whenText,
  type Check,
  type Flag,
  type FlagStatus,
} from '../../lib/human-ops';

const BADGE: Record<FlagStatus, string> = {
  open: 'bg-gold/10 text-gold',
  failed: 'bg-red/10 text-red',
  passed: 'bg-teal/10 text-teal',
  cleared: 'bg-teal/10 text-teal',
  withdrawn: 'bg-bg text-muted border border-border',
};

export function FlagStatusBadge({ status }: { status: FlagStatus }) {
  return <span className={`text-xs px-2 py-0.5 rounded-full font-medium shrink-0 ${BADGE[status]}`}>{FLAG_STATUS_TEXT[status]}</span>;
}


/** A flag in a list; opens its page. */
export function FlagCard({ flag, me }: { flag: Flag; me: string | null }) {
  return (
    <Link to={`/flags/${flag.id}`} className="block bg-panel border border-border rounded-lg p-4 hover:border-teal/50 transition-colors space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-white font-medium">{flagKindText(flag)}</span>
        <FlagStatusBadge status={flag.status} />
      </div>
      <div className="grid gap-2 sm:grid-cols-2 text-xs">
        <div>
          <div className="text-muted">{flag.kind === 'pair' ? `Newer account${pausedIds(flag).includes(flag.targetId) ? ' (paused)' : ''}` : 'Flagged account'}</div>
          <AccountLabel id={flag.targetId} />
        </div>
        {flag.otherId && (
          <div>
            <div className="text-muted">{`Older account${pausedIds(flag).includes(flag.otherId!) ? ' (paused)' : ''}`}</div>
            <AccountLabel id={flag.otherId} />
          </div>
        )}
      </div>
      <div className="text-xs text-muted">
        {flag.flaggerId === me ? 'You filed it' : 'Filed'} on {dayText(flag.openedAt)}
      </div>
    </Link>
  );
}

function checkStateText(c: Check): string {
  if (c.draw.status === 'drawing') return 'The network is picking the miners';
  if (c.draw.status === 'open') return 'Open';
  return 'Finished';
}

/** One check of a flag (a re-check or a pair check), with every drawn miner by full account number. */
export function CheckCard({ check }: { check: Check }) {
  // Every miner who sat; on a pair check also those released after meeting only one account, or nobody.
  const seated = check.seats.filter((s) => s.seatedAt !== null && (s.status !== 'released' || check.draw.kind === 'pair'));
  const alternates = check.seats.filter((s) => s.status === 'waiting');
  return (
    <div className="bg-bg border border-border rounded-lg p-3 space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-white">{CHECK_KIND_TEXT[check.draw.kind]}</span>
        <span className="text-muted">{checkStateText(check)}</span>
      </div>
      <div>
        <div className="text-muted">{check.draw.kind === 'pair' ? 'Meets both accounts' : 'Checks'}</div>
        {(check.draw.kind === 'pair' ? check.people : [check.draw.accountId]).map((id) => <AccountLabel key={id} id={id} />)}
      </div>
      {check.draw.drawnAt !== null && <div className="text-muted">Miners picked {whenText(check.draw.drawnAt)}</div>}
      {seated.length > 0 && (
        <div className="space-y-2">
          <div className="text-muted">Drawn {seated.length === 1 ? 'miner' : 'miners'}</div>
          <ul className="space-y-2">
            {seated.map((s) => (
              <li key={`${s.subject}-${s.seat}`} className="border-l-2 border-border pl-2">
                <AccountLabel id={s.accountId} />
                <div className="text-muted">
                  {seatText(check, s)}
                  {s.status === 'seated' && s.deadline !== null ? `, by ${whenText(s.deadline)}` : ''}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {alternates.length > 0 && (
        <div className="text-muted">
          {alternates.length} more {alternates.length === 1 ? 'miner waits' : 'miners wait'} as alternates, in case a drawn miner misses the deadline.
        </div>
      )}
      {check.meetings.length > 0 && (
        <div className="space-y-1">
          <div className="text-muted">Met in person</div>
          {check.meetings.map((m) => (
            <div key={m.id} className="text-white">
              {whenText(m.metAt)}: miner <span className="font-mono break-all">{m.minerAccountId}</span> met{' '}
              <span className="font-mono break-all">{m.personId}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const FIELD = 'w-full bg-bg border border-border rounded-lg px-3 py-2 text-sm text-white placeholder:text-muted focus:outline-none focus:border-teal';

/** Pick an account: paste any full account number, or click a contact. */
export function AccountPicker({ label, value, onChange, inputId }: { label: string; value: string; onChange: (id: string) => void; inputId: string }) {
  const { contacts } = useContacts();
  const typed = value.trim().toLowerCase();
  const problem = typed ? accountIdProblem(typed) : null;
  return (
    <div className="space-y-1.5">
      <label htmlFor={inputId} className="block text-xs text-muted">{label}</label>
      <input
        id={inputId}
        value={value}
        onChange={(e) => onChange(e.target.value.trim().toLowerCase())}
        placeholder="Paste the full account number"
        spellCheck={false}
        autoComplete="off"
        className={`${FIELD} font-mono`}
      />
      {problem && <p className="text-xs text-gold">{problem}</p>}
      {!problem && typed && <div className="text-xs"><AccountLabel id={typed} /></div>}
      {contacts.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {contacts.slice(0, 16).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => onChange(c.accountId)}
              className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                c.accountId === typed ? 'border-teal text-teal bg-teal/10' : 'border-border text-muted hover:text-white'
              }`}
            >
              {c.nickname}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** How long each QR part stays on screen. */
const PART_MS = 800;

/** A code for a phone to scan: a short loop of QR parts, with a way to copy it as text. */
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
      setShowText(true);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col items-center gap-2 bg-bg border border-border rounded-lg p-4">
        {images[shown] ? (
          // White in both views: a QR code needs a light frame to scan.
          <img src={images[shown]} alt={`${label}, part ${shown + 1} of ${parts.length}`} className="w-72 h-72 max-w-full rounded-lg p-1" style={{ backgroundColor: '#FFFFFF' }} />
        ) : (
          <div className="w-72 h-72 max-w-full rounded-lg bg-panel animate-pulse" />
        )}
        {parts.length > 1 && (
          <p className="text-xs text-muted text-center">
            Part {shown + 1} of {parts.length}. The code changes by itself; hold the screen steady until their phone has every part.
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={copy} className="px-3 py-2 rounded-lg text-sm bg-teal/10 text-teal border border-teal/40 hover:bg-teal/20">
          {copied ? 'Copied' : 'Copy the code'}
        </button>
        <button onClick={() => setShowText((s) => !s)} className="px-3 py-2 rounded-lg text-sm border border-border text-muted hover:text-white">
          {showText ? 'Hide the text' : 'Show the code as text'}
        </button>
      </div>
      {showText && (
        <textarea
          readOnly
          value={code}
          aria-label={label}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full h-32 bg-bg border border-border rounded-lg p-2 text-[10px] text-muted font-mono break-all"
        />
      )}
    </div>
  );
}
