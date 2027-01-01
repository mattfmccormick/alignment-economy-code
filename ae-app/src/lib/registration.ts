// What this wallet sends so the network creates a new account.
//
// The node no longer creates an account the moment it is asked. A new account
// rides a block, and to get there it needs two proofs, both checked by every
// node (see ae-node src/core/account-registration.ts for the source of truth):
//
//   1. A signature by the account's own key over five lines joined with "\n":
//        ae-account-register-v2
//        <networkId>       GET /status networkId
//        <genesisHash>     GET /status genesisHash (this chain's first block)
//        <accountId>
//        <type>
//      So nobody can register someone else's key first, and a registration
//      made for one chain does not work on another.
//
//   Plus the invite (lib/people.ts): the person adding this account gave an
//   invite code; the code's key signs this account id and type on this chain,
//   and the registration carries inviteId and inviteSignature. No invite, no
//   account.
//
//   2. Proof of work over that signature: sha256 over
//        "ae-account-pow-v2\n<networkId>\n<publicKey>\n<sigHash>\n<nonce>"
//      (sigHash = sha256 of the signature's bytes, as hex) must start with
//      `powBits` zero bits. GET /status says how many: 20 by default, about a
//      million tries, a little more in an hour when many people are joining.
//      Cheap for one person, costly for someone making thousands of fake
//      accounts. Sign first, then search.
//
// The search runs in short slices and gives the page back between them, so the
// screen keeps responding and can show progress while it works.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, deriveAccountId, hexToBytes } from './crypto';
import { inviteIdOfCode, signInviteUse } from './people';

export const REGISTRATION_SIGNATURE_PREFIX = 'ae-account-register-v2';
export const REGISTRATION_POW_PREFIX = 'ae-account-pow-v2';
/** The protocol default, used if the node does not say. */
export const DEFAULT_REGISTRATION_POW_BITS = 20;

export type AccountType = 'individual' | 'company' | 'government' | 'ai_bot';

export interface AccountRegistration {
  accountId: string;
  publicKey: string;
  type: AccountType;
  nonce: number;
  signature: string;
  /** The invite this account joins by (lib/people.ts), and the code key's signature over it. */
  inviteId: string | null;
  inviteSignature: string | null;
}

export interface PowProgress {
  /** Hashes tried so far. */
  tries: number;
  /** Rough share of the expected work done, 0 to 99 (never claims 100 before it finishes). */
  percent: number;
}

export function registrationSigningString(
  networkId: string,
  genesisHash: string,
  accountId: string,
  type: AccountType,
): string {
  return [REGISTRATION_SIGNATURE_PREFIX, networkId, genesisHash, accountId, type].join('\n');
}

/** sha256 (lowercase hex) of a hex signature's bytes: how the proof of work names the signature. */
export function registrationSignatureHash(signatureHex: string): string {
  return bytesToHex(sha256(hexToBytes(signatureHex)));
}

function powPrefix(networkId: string, publicKey: string, signatureHex: string): string {
  return `${REGISTRATION_POW_PREFIX}\n${networkId}\n${publicKey.toLowerCase()}\n${registrationSignatureHash(signatureHex)}\n`;
}

/** Leading zero bits of a digest, most significant bit of the first byte first. */
export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/** The zero bits `nonce` earns for this key and signature on this network. */
export function registrationPowZeroBits(networkId: string, publicKey: string, signatureHex: string, nonce: number): number {
  return leadingZeroBits(sha256(new TextEncoder().encode(powPrefix(networkId, publicKey, signatureHex) + String(nonce))));
}

function yieldToPage(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Find the first nonce (counting up from 0) whose hash has `bits` leading zero
 * bits. Works in slices of about `sliceMs`, yielding to the page between them.
 */
export async function findRegistrationNonce(
  networkId: string,
  publicKey: string,
  signatureHex: string,
  bits: number,
  opts: { onProgress?: (p: PowProgress) => void; signal?: AbortSignal; sliceMs?: number } = {},
): Promise<number> {
  const encoder = new TextEncoder();
  // Hash the fixed prefix once; each try only adds the nonce digits.
  const base = sha256.create().update(encoder.encode(powPrefix(networkId, publicKey, signatureHex)));
  const work = sha256.create();
  const digest = new Uint8Array(32);
  const expected = 2 ** bits;
  const sliceMs = opts.sliceMs ?? 30;
  let nonce = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('Account setup was cancelled.');
    const sliceEnd = Date.now() + sliceMs;
    do {
      // Check a few thousand tries between clock reads.
      for (let i = 0; i < 2048; i++, nonce++) {
        base._cloneInto(work);
        work.update(encoder.encode(String(nonce)));
        work.digestInto(digest);
        if (leadingZeroBits(digest) >= bits) return nonce;
      }
    } while (Date.now() < sliceEnd);
    opts.onProgress?.({
      tries: nonce,
      percent: Math.min(99, Math.floor(100 * (1 - Math.exp(-nonce / expected)))),
    });
    await yieldToPage();
  }
}

/** Build a complete registration: the signature, then the proof of work over it. */
export async function buildAccountRegistration(args: {
  networkId: string;
  /** GET /status genesisHash: which chain this account joins. */
  genesisHash: string;
  publicKey: string;
  privateKey: string;
  type?: AccountType;
  /** The invite code of the person adding this account. */
  inviteCode?: string;
  powBits: number;
  onProgress?: (p: PowProgress) => void;
  signal?: AbortSignal;
}): Promise<AccountRegistration> {
  const publicKey = args.publicKey.toLowerCase();
  const type = args.type ?? 'individual';
  const accountId = deriveAccountId(publicKey);
  const message = new TextEncoder().encode(registrationSigningString(args.networkId, args.genesisHash, accountId, type));
  const signature = bytesToHex(ml_dsa65.sign(message, hexToBytes(args.privateKey)));
  const nonce = await findRegistrationNonce(args.networkId, publicKey, signature, args.powBits, {
    onProgress: args.onProgress,
    signal: args.signal,
  });
  const domain = { networkId: args.networkId, genesisHash: args.genesisHash };
  const invite = args.inviteCode
    ? { inviteId: inviteIdOfCode(args.inviteCode), inviteSignature: signInviteUse(args.inviteCode, domain, accountId, type) }
    : { inviteId: null, inviteSignature: null };
  return { accountId, publicKey, type, nonce, signature, ...invite };
}

/** Where creating an account is up to, for the progress line on screen. */
export type RegistrationStage =
  | { stage: 'working'; percent: number }
  | { stage: 'sending' }
  | { stage: 'waiting'; secondsWaited: number };

/** Plain-language progress text for each stage. */
export function registrationStageText(s: RegistrationStage): string {
  switch (s.stage) {
    case 'working':
      return `Setting up your account (${s.percent}% done). This takes a few seconds and only happens once.`;
    case 'sending':
      return 'Sending your new account to the Alignment Economy network...';
    case 'waiting':
      return s.secondsWaited < 20
        ? 'Waiting for the network to add your account. This usually takes less than a minute.'
        : `Still waiting for the network to add your account (${s.secondsWaited} seconds so far).`;
  }
}
