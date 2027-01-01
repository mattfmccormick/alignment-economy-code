// The invite code a new person types when making their account (lib/people.ts).
// As soon as it is 20 letters and numbers, it asks the node whose invite it is
// and shows that, so the person sees who is adding them before the account is
// made, and a wrong or used code is caught here rather than after the work.

import type { InviteCheck } from '../lib/invite-check';

export function InviteCodeField({ code, onChange, check }: { code: string; onChange: (v: string) => void; check: InviteCheck }) {
  return (
    <div>
      <label htmlFor="invite-code" className="block text-sm text-gray-300 mb-1">
        Invite code
      </label>
      <input
        id="invite-code"
        value={code}
        onChange={(e) => onChange(e.target.value)}
        placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
        autoComplete="off"
        spellCheck={false}
        className="w-full bg-navy border border-navy-light rounded-xl px-4 py-3 text-white font-mono tracking-wide placeholder:text-gray-600 focus:outline-none focus:border-teal"
      />
      <p className="text-xs text-gray-400 mt-2" role="status">
        {check.state === 'empty' && 'Everyone on the Alignment Economy is added by someone already on it. Ask them for a code.'}
        {check.state === 'short' && 'An invite code is 20 letters and numbers.'}
        {check.state === 'checking' && 'Checking the code...'}
        {check.state === 'ok' && (
          <span className="text-teal">
            Good code. You will be added by account <span className="font-mono break-all">{check.invite.inviterId}</span>.
          </span>
        )}
        {check.state === 'bad' && <span className="text-red-400">{check.message}</span>}
      </p>
    </div>
  );
}
