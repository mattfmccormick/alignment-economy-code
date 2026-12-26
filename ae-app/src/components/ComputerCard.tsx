import { useCallback, useEffect, useRef, useState } from 'react';
import { strictApi as api } from '../lib/api';
import { describeComputer, enrollThisComputer, hasComputer, type ComputerStatus } from '../lib/computer';

/** How often to look again: soon while something is about to change. */
const SOON_MS = 4_000;
const SETTLED_MS = 20_000;
/** Sent, and still in no block after this long: send it again. */
const RESEND_MS = 90_000;
/** It still works for its old account and is handing that over: ask again this soon. */
const ASK_AGAIN_MS = 5_000;

const TONE = {
  good: { box: 'bg-teal/10 border-teal/30', dot: 'bg-teal' },
  busy: { box: 'bg-gold/10 border-gold/30', dot: 'bg-gold' },
  bad: { box: 'bg-red/10 border-red/30', dot: 'bg-red' },
};

/**
 * What the computer this app runs on does for the network. A miner's computer
 * that nobody enrolled yet is enrolled here without asking: being a miner means
 * running a node (Tier 1 in the white paper). Only when the account already has
 * another computer does it wait for a click, because one person keeps the record
 * with one computer.
 */
export default function ComputerCard({ accountId, privateKey }: { accountId: string; privateKey: string }) {
  const [computer, setComputer] = useState<ComputerStatus | null>(null);
  const [elsewhere, setElsewhere] = useState(false);
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  /** How often it said that it has to hand over first. 0: it did not. */
  const [handingOver, setHandingOver] = useState(0);
  const [error, setError] = useState('');
  const asked = useRef(false);

  const enroll = useCallback(async () => {
    asked.current = true;
    setBusy(true);
    setError('');
    const result = await enrollThisComputer(accountId, privateKey);
    setSentAt(result.ok ? Date.now() : null);
    const wait = !result.ok && result.soon;
    setHandingOver((n) => (wait ? n + 1 : 0));
    if (!result.ok && !wait) setError(result.message);
    setBusy(false);
  }, [accountId, privateKey]);

  useEffect(() => {
    if (handingOver === 0) return;
    const timer = setTimeout(() => void enroll(), ASK_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [handingOver, enroll]);

  // A message can get lost on the way. The old one is refused once the new one is in.
  useEffect(() => {
    if (sentAt === null) return;
    const timer = setTimeout(() => void enroll(), RESEND_MS);
    return () => clearTimeout(timer);
  }, [sentAt, enroll]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function look() {
      let next = SOON_MS;
      try {
        const { data } = await api.getComputer();
        if (stopped) return;
        setComputer(data);
        if (data.activity === 'voting' || data.activity === 'standby') next = SETTLED_MS;
        if (data.accountId === accountId) setSentAt(null);
        if (data.thisComputer && data.activity === 'not-enrolled' && !asked.current) {
          const other = await hasComputer(accountId);
          if (stopped) return;
          setElsewhere(other === true);
          if (other === false) await enroll();
        }
      } catch {
        // Shown by the page: the node cannot be reached, or is still starting.
      }
      if (!stopped) timer = setTimeout(look, next);
    }
    void look();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [accountId, enroll]);

  // Looking at a node on another machine: that is not this person's computer.
  if (!computer || !computer.thisComputer) return null;

  if (computer.accountId !== null && computer.accountId !== accountId) {
    return (
      <Box tone="busy" title="This computer works for another account">
        <p className="text-xs text-muted font-mono break-all mt-2">{computer.accountId}</p>
        <p className="text-sm text-muted mt-2">
          One computer works for one person. Is it yours now? Then it can work for your account instead, and it stops working for the other one.
        </p>
        <button
          onClick={() => void enroll()}
          disabled={busy || sentAt !== null || handingOver > 0}
          className="mt-4 px-5 py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
        >
          {handingOver > 0 ? 'Handing over to the others first...' : busy ? 'Sending...' : sentAt !== null ? 'Sent, waiting for the next block' : 'Use it for my account'}
        </button>
        {error && <p className="text-sm text-red mt-3">{error}</p>}
      </Box>
    );
  }

  if (computer.activity === 'not-enrolled' && sentAt !== null) {
    return (
      <Box tone="busy" title="Signing this computer up">
        <p className="text-sm text-muted mt-2">The next block makes it yours. Then it helps keep the record by itself, whenever it is on.</p>
      </Box>
    );
  }

  const { tone, title, text } = describeComputer(computer);
  return (
    <Box tone={tone} title={title}>
      <p className="text-sm text-muted mt-2">{text}</p>
      {computer.activity === 'not-enrolled' && (
        <>
          {elsewhere && (
            <p className="text-sm text-muted mt-2">
              Your account already has another computer. One person keeps the record with one computer, so this one would take its place. Shut the other one down first.
            </p>
          )}
          <button
            onClick={() => void enroll()}
            disabled={busy}
            className="mt-4 px-5 py-2.5 bg-teal text-white rounded-lg text-sm font-medium hover:bg-teal-dark transition-colors disabled:opacity-50"
          >
            {busy ? 'Sending...' : elsewhere ? 'Use this computer instead' : 'Put this computer to work'}
          </button>
        </>
      )}
      {error && <p className="text-sm text-red mt-3">{error}</p>}
    </Box>
  );
}

function Box({ tone, title, children }: { tone: keyof typeof TONE; title: string; children: React.ReactNode }) {
  return (
    <div className={`border rounded-lg p-5 ${TONE[tone].box}`}>
      <div className="flex items-center gap-2.5">
        <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${TONE[tone].dot}`} />
        <h2 className="text-base font-semibold text-white">{title}</h2>
      </div>
      {children}
    </div>
  );
}
