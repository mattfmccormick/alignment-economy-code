// The home screen's notice when a flag pauses this account's daily points (or
// names it as the older account of a same-person flag). Nothing shows before
// the network switches to the proof-of-human rules.

import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { loadWallet } from '../../lib/keys';
import { useHumanAccount, useHumanStatus } from '../../lib/human';
import { isLive, type FlagDetail } from '../../lib/human-ops';
import { RecheckCard } from './RecheckCard';

/** While a request waits for its block or a check is being drawn, look again this often. */
const REFRESH_MS = 15_000;

export function FlagBanner() {
  const wallet = loadWallet();
  const { active, status } = useHumanStatus();
  const { account, refresh } = useHumanAccount(wallet?.accountId ?? null, active);
  const me = wallet?.accountId ?? null;
  // The flag that pauses this account, or a live same-person flag naming it (which may pause it later).
  const flag = account?.paused ?? account?.flags.find((f) => f.kind === 'pair' && (f.otherId === me || f.targetId === me) && isLive(f)) ?? null;
  const [detail, setDetail] = useState<FlagDetail | null>(null);
  const flagId = flag?.id ?? null;

  useEffect(() => {
    if (!flagId) return;
    let live = true;
    const look = () => {
      api.getFlag(flagId).then((r) => { if (live && r.success) setDetail(r.data); }).catch(() => {});
    };
    look();
    const t = setInterval(() => { look(); void refresh(); }, REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, [flagId, refresh]);

  if (!active || !status || !account || !flag) return null;
  return (
    <div className="mx-4">
      <RecheckCard flag={flag} detail={detail?.flag.id === flag.id ? detail : null} settings={status.settings} pending={account.pending} onSent={() => void refresh()} />
    </div>
  );
}
