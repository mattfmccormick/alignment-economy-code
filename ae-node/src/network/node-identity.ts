// Node identity — the long-lived Ed25519 keypair that identifies this AE
// node on the P2P network. Distinct from:
//   - Account keys (ML-DSA-65, used to sign transactions)
//   - VRF keys (Ed25519 used by miners for the lottery)
//   - Node ID (a friendly string identifier — the node's PUBLIC KEY proves
//     who actually owns that string at the network level)
//
// Persisted at <dataDir>/node-key.json. Generated on first boot, loaded on
// every subsequent boot. Without this, a node's identity would change on
// every restart and ban-listing wouldn't survive a restart.

import { randomBytes } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { verifyEd25519 } from '../core/ed25519-strict.js';
import { canonicalHexToBytes } from '../core/hex.js';
import { ecvrfPublicKey } from '../core/consensus/ecvrf.js';
import { logger } from '../node/logger.js';

export interface NodeIdentity {
  /** Hex-encoded Ed25519 public key. 32 bytes. Acts as the node's network identity. */
  publicKey: string;
  /** Hex-encoded Ed25519 secret key. 32 bytes. Never sent over the wire. */
  secretKey: string;
  /**
   * The computer's VRF key pair, in the same file. Its secret proves every block
   * this node proposes (core/consensus/block-vrf.ts); its public key is enrolled
   * along with the node key. Every node has one, since every miner's computer
   * may keep the record; only a pair that is damaged in the file is left out.
   */
  vrf?: { publicKey: string; secretKey: string };
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) out[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateNodeIdentity(): NodeIdentity {
  const secretKey = ed25519.utils.randomSecretKey();
  const publicKey = ed25519.getPublicKey(secretKey);
  return { publicKey: bytesToHex(publicKey), secretKey: bytesToHex(secretKey) };
}

/** A fresh VRF key pair, as it goes into the key file. */
export function generateVrfKeyPair(): { publicKey: string; secretKey: string } {
  const secret = randomBytes(32);
  return { publicKey: bytesToHex(ecvrfPublicKey(secret)), secretKey: bytesToHex(secret) };
}

/**
 * Load the node's identity from disk, generating + persisting a fresh one if
 * the file doesn't exist. The file is created with chmod 600 (owner-only)
 * because it contains the secret keys. A file from before every node had a VRF
 * key pair gets one.
 */
export function loadOrCreateNodeIdentity(path: string): NodeIdentity {
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as NodeIdentity;
    if (!parsed.publicKey || !parsed.secretKey) {
      throw new Error(`Node identity at ${path} is malformed`);
    }
    // One spelling per key (core/hex.ts). Peers and the validator set compare
    // this key as lower-case text, so a hand-edited file with upper-case hex
    // made a node whose every handshake and vote was refused. And the public
    // key must be the one the secret key makes, or nothing it signs verifies.
    const secret = canonicalHexToBytes(parsed.secretKey, 32);
    if (canonicalHexToBytes(parsed.publicKey, 32) === null || secret === null) {
      throw new Error(
        `Node identity at ${path} is malformed: publicKey and secretKey must each be 64 lower-case hex characters`,
      );
    }
    if (bytesToHex(ed25519.getPublicKey(secret)) !== parsed.publicKey) {
      throw new Error(`Node identity at ${path} is malformed: its publicKey is not the key its secretKey makes`);
    }
    // The VRF key pair, when present, is checked too: a secret that is not 64
    // lower-case hex characters, or a public key it does not make, could never
    // prove a block. It is dropped (with an error in the log) rather than
    // replaced: somebody edited the file, and the right pair may still be
    // around. The computer then does not go on duty (node/seat-duty.ts). One
    // that is on duty already is handled where the node starts consensus
    // (BftBlockProducer: it votes but never proposes, and as a network's sole
    // validator stops consensus once it has caught up with the network).
    if (parsed.vrf !== undefined) {
      const problem = vrfPairProblem(parsed.vrf);
      if (problem) {
        logger.error('node', `Node identity at ${path}: ${problem}. The VRF key pair is ignored; this node cannot propose blocks as a validator until it is fixed.`);
        delete parsed.vrf;
      }
      return parsed;
    }
    parsed.vrf = generateVrfKeyPair();
    // Written beside it and moved into place: a crash here must not cost the
    // computer the key it has. Only the one field is new.
    writeFileSync(`${path}.new`, JSON.stringify({ ...(JSON.parse(raw) as object), vrf: parsed.vrf }, null, 2), { mode: 0o600 });
    renameSync(`${path}.new`, path);
    logger.info('node', `Added a VRF key pair to ${path}, so that this computer can keep the record`);
    return parsed;
  }

  mkdirSync(dirname(path), { recursive: true });
  const id: NodeIdentity = { ...generateNodeIdentity(), vrf: generateVrfKeyPair() };
  writeFileSync(path, JSON.stringify(id, null, 2), { mode: 0o600 });
  return id;
}

/** What is wrong with a key file's VRF pair, or null when it is usable. */
function vrfPairProblem(vrf: unknown): string | null {
  const v = vrf as { publicKey?: unknown; secretKey?: unknown } | null;
  const secret = v && typeof v.secretKey === 'string' ? canonicalHexToBytes(v.secretKey, 32) : null;
  if (!v || typeof v.publicKey !== 'string' || canonicalHexToBytes(v.publicKey, 32) === null || secret === null) {
    return 'vrf.publicKey and vrf.secretKey must each be 64 lower-case hex characters';
  }
  if (bytesToHex(ecvrfPublicKey(secret)) !== v.publicKey) return 'its vrf.publicKey is not the key its vrf.secretKey makes';
  return null;
}

/** Sign a payload with the node's secret key. Used for handshake + every gossip msg. */
export function signNodeMessage(secretKeyHex: string, payload: string): string {
  const sk = hexToBytes(secretKeyHex);
  const msg = new TextEncoder().encode(payload);
  return bytesToHex(ed25519.sign(msg, sk));
}

/** Verify a signature against a peer's advertised public key. */
export function verifyNodeMessage(
  publicKeyHex: string,
  payload: string,
  signatureHex: string,
): boolean {
  try {
    // One accepted spelling per key and signature (core/hex.ts).
    const pk = canonicalHexToBytes(publicKeyHex, 32);
    const sig = canonicalHexToBytes(signatureHex, 64);
    if (!pk || !sig) return false;
    const msg = new TextEncoder().encode(payload);
    return verifyEd25519(sig, msg, pk);
  } catch {
    return false;
  }
}
