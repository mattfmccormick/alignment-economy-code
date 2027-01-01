// An account picker that takes any full account number as well as a contact:
// the person you mean may not be saved in Contacts yet.

import { AccountName } from './AccountName';
import { accountIdProblem, useContacts } from '../lib/contacts';

const FIELD = 'w-full mt-1 bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm placeholder-gray-600 focus:border-teal focus:outline-none';

/**
 * Pick an account: paste any full account number, or tap a contact. Someone
 * who is not in your contacts can always be named by their number.
 */
export function AccountPicker({ label, value, onChange, inputId }: { label: string; value: string; onChange: (id: string) => void; inputId: string }) {
  const { contacts } = useContacts();
  const typed = value.trim().toLowerCase();
  const problem = typed ? accountIdProblem(typed) : null;
  return (
    <div className="space-y-1.5">
      <label htmlFor={inputId} className="text-xs text-gray-400 block">
        {label}
        <input
          id={inputId}
          value={value}
          onChange={(e) => onChange(e.target.value.trim().toLowerCase())}
          placeholder="Paste the full account number"
          spellCheck={false}
          autoComplete="off"
          className={`${FIELD} font-mono`}
        />
      </label>
      {problem && <p className="text-xs text-gold">{problem}</p>}
      {!problem && typed && <AccountName id={typed} />}
      {contacts.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {contacts.slice(0, 12).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => onChange(c.accountId)}
              className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                c.accountId === typed ? 'border-teal text-teal bg-teal/10' : 'border-navy-light text-gray-300 hover:text-white'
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
