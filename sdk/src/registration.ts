// New-account registration, byte for byte what ae-node checks
// (ae-node/src/core/account-registration.ts).
//
// A node no longer creates an account the moment it is asked. The account
// rides a block, and to get there the registration carries two proofs:
//
//   Signature by the account's own ML-DSA-65 key over four lines joined with
//   "\n" (no trailing newline):
//     ae-account-register-v1
//     <networkId>        from GET /api/v1/status
//     <accountId>        first 20 bytes of sha256(publicKey), hex
//     <type>             individual | company | government | ai_bot
//
//   Proof of work: sha256 of
//     "ae-account-pow-v1\n<networkId>\n<publicKey>\n<nonce>"
//   (publicKey lowercase hex, nonce a base-10 integer) must start with
//   `powBits` zero bits. GET /status reports the number as
//   accountRegistration.powBits (protocol default 20, about a million tries).
//
// POST /accounts then answers { accountId, pending: true }; the account exists
// once a block carries it (AlignmentEconomyClient.waitForAccount).

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, deriveAccountId, hexToBytes } from './crypto.js';
import type { AccountType } from './types.js';

export const ACCOUNT_REGISTRATION_SIGNATURE_PREFIX = 'ae-account-register-v1';
export const ACCOUNT_REGISTRATION_POW_PREFIX = 'ae-account-pow-v1';
/** The protocol default difficulty, used when a node does not report one. */
export const DEFAULT_REGISTRATION_POW_BITS = 20;

/** Exactly what POST /accounts takes for a new account (plus accountId, which the node re-derives). */
export interface AccountRegistration {
  accountId: string;
  publicKey: string;
  type: AccountType;
  nonce: number;
  signature: string;
}

export interface RegistrationProgress {
  /** Hashes tried so far. */
  tries: number;
  /** Rough share of the expected work done, 0 to 99. */
  percent: number;
}

export function accountRegistrationSigningString(input: { networkId: string; accountId: string; type: AccountType }): string {
  return [ACCOUNT_REGISTRATION_SIGNATURE_PREFIX, input.networkId, input.accountId, input.type].join('\n');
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

/** The zero bits `nonce` earns for this key on this network. */
export function registrationPowZeroBits(networkId: string, publicKey: string, nonce: number): number {
  const text = `${ACCOUNT_REGISTRATION_POW_PREFIX}\n${networkId}\n${publicKey.toLowerCase()}\n${nonce}`;
  return leadingZeroBits(sha256(new TextEncoder().encode(text)));
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The first nonce (counting up from 0) whose hash has `bits` leading zero
 * bits. Runs in slices of about `sliceMs` and yields between them, so a UI
 * stays responsive and a server keeps serving.
 */
export async function findRegistrationNonce(
  networkId: string,
  publicKey: string,
  bits: number,
  opts: { onProgress?: (p: RegistrationProgress) => void; signal?: AbortSignal; sliceMs?: number } = {},
): Promise<number> {
  const encoder = new TextEncoder();
  // Hash the fixed prefix once; each try only adds the nonce digits.
  const base = sha256.create().update(encoder.encode(`${ACCOUNT_REGISTRATION_POW_PREFIX}\n${networkId}\n${publicKey.toLowerCase()}\n`));
  const work = sha256.create();
  const digest = new Uint8Array(32);
  const expected = 2 ** bits;
  const sliceMs = opts.sliceMs ?? 30;
  let nonce = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('Account registration was cancelled');
    const sliceEnd = Date.now() + sliceMs;
    do {
      for (let i = 0; i < 2048; i++, nonce++) {
        base._cloneInto(work);
        work.update(encoder.encode(String(nonce)));
        work.digestInto(digest);
        if (leadingZeroBits(digest) >= bits) return nonce;
      }
    } while (Date.now() < sliceEnd);
    opts.onProgress?.({ tries: nonce, percent: Math.min(99, Math.floor(100 * (1 - Math.exp(-nonce / expected)))) });
    await yieldToEventLoop();
  }
}

/** Sign a registration with the account's own key and do its proof of work. */
export async function signAccountRegistration(args: {
  networkId: string;
  publicKey: string;
  privateKey: string;
  type?: AccountType;
  powBits: number;
  onProgress?: (p: RegistrationProgress) => void;
  signal?: AbortSignal;
}): Promise<AccountRegistration> {
  const publicKey = args.publicKey.toLowerCase();
  const type = args.type ?? 'individual';
  const accountId = deriveAccountId(publicKey);
  const message = new TextEncoder().encode(accountRegistrationSigningString({ networkId: args.networkId, accountId, type }));
  const signature = bytesToHex(ml_dsa65.sign(message, hexToBytes(args.privateKey)));
  const nonce = await findRegistrationNonce(args.networkId, publicKey, args.powBits, {
    onProgress: args.onProgress,
    signal: args.signal,
  });
  return { accountId, publicKey, type, nonce, signature };
}
