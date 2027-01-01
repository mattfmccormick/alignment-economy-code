// Checking an invite code with the node as it is typed (components/InviteCodeField.tsx).
// As soon as it is 20 letters and numbers, it asks whose invite it is, so a
// new person sees who is adding them, and a wrong or used code is caught
// before the account is made.

import { useEffect, useState } from 'react';
import { api } from './api';
import { inviteIdOfCode, normalizeInviteCode, type Invite } from './people';

export type InviteCheck =
  | { state: 'empty' }
  | { state: 'short' }
  | { state: 'checking' }
  | { state: 'ok'; invite: Invite }
  | { state: 'bad'; message: string };

export function useInviteCheck(code: string): InviteCheck {
  // The node's answer, for the code it was about: a different code is still
  // being checked. Empty and short are known without asking.
  const [answer, setAnswer] = useState<{ code: string; check: InviteCheck } | null>(null);
  const normal = normalizeInviteCode(code);
  useEffect(() => {
    if (!normal) return;
    let live = true;
    const done = (check: InviteCheck) => live && setAnswer({ code: normal, check });
    Promise.resolve()
      .then(() => api.getInvite(inviteIdOfCode(normal)))
      .then((r) => {
        if (!r.success) {
          done({
            state: 'bad',
            message:
              r.error?.code === 'NOT_FOUND'
                ? 'No invite on the network has this code. Check it with the person who gave it to you. A brand-new code can take about 10 seconds to reach the network.'
                : r.error?.message ?? 'Could not reach the network. Try again.',
          });
          return;
        }
        const inv = r.data.invite;
        const now = Math.floor(Date.now() / 1000);
        if (inv.status === 'used') done({ state: 'bad', message: 'This code was already used. Ask for a new one.' });
        else if (inv.status === 'cancelled') done({ state: 'bad', message: 'This code was cancelled. Ask for a new one.' });
        else if (inv.expiresAt < now) done({ state: 'bad', message: 'This code ran out. Ask for a new one.' });
        else if (r.data.inviterCanAdd) done({ state: 'bad', message: `The person who made this code cannot add people right now: ${r.data.inviterCanAdd}.` });
        else done({ state: 'ok', invite: inv });
      })
      .catch(() => done({ state: 'bad', message: 'Could not reach the network. Try again.' }));
    return () => {
      live = false;
    };
  }, [normal]);
  if (code.trim() === '') return { state: 'empty' };
  if (!normal) return { state: 'short' };
  return answer?.code === normal ? answer.check : { state: 'checking' };
}
