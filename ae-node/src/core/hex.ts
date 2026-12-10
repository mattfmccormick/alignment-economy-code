// Hex with exactly one spelling, for signatures and public keys.
//
// Buffer.from(hex, 'hex') is lenient: it ignores a trailing odd character,
// stops at the first non-hex character, and reads upper and lower case alike.
// So "signature" and "signature + one more character" decoded to the same bytes
// and both verified. Every id or digest built from the signature TEXT (op ids,
// transaction ids, queue keys, gossip dedupe) then differed between the copies,
// and anyone holding one signed operation could make sixteen more that verify,
// each looking new: replays that fill per-account limits or re-file an
// operation without its signer.
//
// The rule: a signature or public key is accepted only as lower-case hex of
// exactly the expected length, which is the one string its bytes encode back
// to. Every verifier decodes through here, so the rule holds at the API, in
// gossip, in block validation and at apply alike.

const LOWER_HEX = /^[0-9a-f]*$/;

/**
 * The bytes of `hex` when it is lower-case hex of exactly `byteLength` bytes
 * (so it re-encodes to the same string), else null.
 */
export function canonicalHexToBytes(hex: unknown, byteLength: number): Uint8Array | null {
  if (typeof hex !== 'string' || hex.length !== byteLength * 2 || !LOWER_HEX.test(hex)) return null;
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}
