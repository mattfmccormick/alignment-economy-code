// An account as a person sees it: the name you saved it under (your contacts),
// over its full account number.

import { useContacts } from '../lib/contacts';

export function AccountLabel({ id }: { id: string }) {
  const { nameOf } = useContacts();
  const name = nameOf(id);
  return (
    <div className="min-w-0">
      {name && <div className="text-sm text-white font-medium break-words">{name}</div>}
      <div className={`font-mono break-all ${name ? 'text-muted' : 'text-white'}`}>{id}</div>
    </div>
  );
}
