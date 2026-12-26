// Sign in with a key file (keystore.json) instead of 12 words. A computer that
// was set up as one of a network's first validators has its account in a key
// file and no 12 words; the miner app took that file, and so does the wallet
// now. The file stays on this device: only its account is checked against the
// node (it must exist here, with the same public key).

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { hasWallet, saveJoinerWallet } from '../lib/keys';

export function KeyFileSignIn() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function signIn(file: File) {
    setError('');
    setBusy(true);
    try {
      let parsed: { accountId?: unknown; account?: { publicKey?: unknown; privateKey?: unknown } };
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error("That file isn't a key file. Pick the keystore.json from the computer's setup.");
      }
      const id = parsed?.accountId;
      const pub = parsed?.account?.publicKey;
      const priv = parsed?.account?.privateKey;
      if (typeof id !== 'string' || typeof pub !== 'string' || typeof priv !== 'string') {
        throw new Error("That file isn't a key file. Pick the keystore.json from the computer's setup.");
      }
      // A key file for another network signs perfectly and is refused everywhere,
      // so check the node has this account, with this key, first.
      const res = await api.getAccount(id);
      if (!res.success || !res.data) throw new Error(`This network has no account ${id}. Check the key file is for this network.`);
      if (res.data.publicKey && res.data.publicKey !== pub) throw new Error('This key file does not match that account on this network.');
      if (hasWallet()) throw new Error('This device already has an account signed in. Log out of it first.');
      saveJoinerWallet({ accountId: id, account: { publicKey: pub, privateKey: priv } });
      navigate('/', { replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read that key file.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-center justify-center min-h-dvh px-6 text-center bg-navy-dark">
      <h2 className="text-2xl font-serif text-white mb-2">Sign in with a key file</h2>
      <p className="text-gray-400 text-sm mb-6 max-w-sm">
        For a computer set up as one of the network&apos;s first validators: its account is in a key file (keystore.json), not in 12 words.
        The file stays on this device.
      </p>
      <label className={`w-full max-w-xs py-3.5 bg-teal text-white rounded-xl font-medium hover:bg-teal-dark transition-colors cursor-pointer ${busy ? 'opacity-50' : ''}`}>
        {busy ? 'Checking...' : 'Choose the key file'}
        <input
          type="file"
          accept="application/json,.json"
          className="hidden"
          aria-label="Key file"
          disabled={busy}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void signIn(f);
          }}
        />
      </label>
      {error && <p role="alert" className="text-sm text-red-400 mt-4 max-w-sm">{error}</p>}
      <button onClick={() => navigate('/onboarding')} className="text-sm text-gray-500 hover:text-gray-300 mt-6">
        Back
      </button>
    </div>
  );
}
