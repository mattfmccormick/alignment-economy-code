// Validator cards: how a founding validator joins a new network's genesis
// without any private key leaving their computer.
//
// Each validator, on their own computer:
//   1. makes a wallet (12 words, the account key stays in this wallet);
//   2. asks their own node for a node key and a VRF key
//      (POST /founder/validator-keys). The node keeps the private halves in a
//      key file in its data folder and returns only the public keys;
//   3. sends the founder a card with the three public keys and a name.
//
// The founder collects the cards, builds the genesis spec from them, and sends
// everyone genesis.json (or an invite link). Nothing on a card is secret, so it
// can travel by any channel. The account key signs the card, so someone who
// swaps the node or VRF key on the way (keeping the victim's account key, to
// take that validator's voting power) is caught when the founder reads the
// card. As a second check, the real validator's app will not find itself in
// genesis.json (specListsOwnValidator) and refuses to join.

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { deriveAccountId } from './crypto';

export const VALIDATOR_CARD_TYPE = 'ae-validator-card';

export interface ValidatorCard {
  type: typeof VALIDATOR_CARD_TYPE;
  version: 2;
  name: string;
  accountId: string;
  accountPublicKey: string;
  nodePublicKey: string;
  vrfPublicKey: string;
  /** ML-DSA-65 signature by the account key over cardSigningBytes. */
  signature: string;
}

/** The public keys a validator's genesis entry needs, as the node's route takes them. */
export interface GenesisValidatorKeys {
  name: string;
  accountPublicKey: string;
  nodePublicKey: string;
  vrfPublicKey: string;
}

const ML_DSA_65_PUBLIC_KEY_HEX = /^[0-9a-f]{3904}$/;
const ML_DSA_65_SIGNATURE_HEX = /^[0-9a-f]{6618}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** What the account key signs: every field the founder copies into genesis. */
export function cardSigningBytes(card: { name: string; accountId: string; nodePublicKey: string; vrfPublicKey: string }): Uint8Array {
  return new TextEncoder().encode(
    `ae-validator-card:v2|${card.name}|${card.accountId}|${card.nodePublicKey}|${card.vrfPublicKey}`,
  );
}

/** Make a card, signed by the account's private key (which never leaves this wallet). */
export function makeValidatorCard(keys: GenesisValidatorKeys, accountPrivateKey: string): ValidatorCard {
  const unsigned = {
    name: keys.name.trim(),
    accountId: deriveAccountId(keys.accountPublicKey),
    nodePublicKey: keys.nodePublicKey,
    vrfPublicKey: keys.vrfPublicKey,
  };
  const signature = bytesToHex(ml_dsa65.sign(cardSigningBytes(unsigned), hexToBytes(accountPrivateKey)));
  return {
    type: VALIDATOR_CARD_TYPE,
    version: 2,
    ...unsigned,
    accountPublicKey: keys.accountPublicKey,
    signature,
  };
}

function hasPrivateKeyField(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value as Record<string, unknown>).some(
    ([k, v]) => /private|secret|mnemonic/i.test(k) || hasPrivateKeyField(v),
  );
}

/**
 * Read a card someone pasted or uploaded. Throws with a plain-language reason
 * if it is not a card, is damaged, or carries anything private (a keystore
 * pasted by mistake is refused rather than used).
 */
export function parseValidatorCard(text: string): ValidatorCard {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("That isn't a validator card. Paste the whole card, starting with { and ending with }.");
  }
  if (hasPrivateKeyField(parsed)) {
    throw new Error(
      'This file holds private keys, so it is not a validator card. Do not send or paste it anywhere. ' +
        'Ask the validator to make a card in their own app instead.',
    );
  }
  const c = (parsed ?? {}) as Record<string, unknown>;
  if (c.type !== VALIDATOR_CARD_TYPE) {
    throw new Error("That isn't a validator card. Ask the validator to make one in their own app.");
  }
  if (c.version === 1) {
    throw new Error(
      'This card was made by an older version of the app and is not signed. Ask the validator to update the app and make a fresh card.',
    );
  }
  if (c.version !== 2) {
    throw new Error("That isn't a validator card. Ask the validator to make one in their own app.");
  }
  const name = typeof c.name === 'string' ? c.name.trim() : '';
  if (!name) throw new Error('This card has no name.');
  const accountPublicKey = String(c.accountPublicKey ?? '');
  const nodePublicKey = String(c.nodePublicKey ?? '');
  const vrfPublicKey = String(c.vrfPublicKey ?? '');
  if (!ML_DSA_65_PUBLIC_KEY_HEX.test(accountPublicKey) || !HEX_64.test(nodePublicKey) || !HEX_64.test(vrfPublicKey)) {
    throw new Error(`The card for ${name} is damaged: one of its keys is the wrong length. Ask for a fresh copy.`);
  }
  const accountId = deriveAccountId(accountPublicKey);
  if (c.accountId !== accountId) {
    throw new Error(`The card for ${name} is damaged: its account ID does not match its key. Ask for a fresh copy.`);
  }
  const signature = String(c.signature ?? '');
  let signed = false;
  if (ML_DSA_65_SIGNATURE_HEX.test(signature)) {
    try {
      signed = ml_dsa65.verify(
        hexToBytes(signature),
        cardSigningBytes({ name, accountId, nodePublicKey, vrfPublicKey }),
        hexToBytes(accountPublicKey),
      );
    } catch {
      signed = false;
    }
  }
  if (!signed) {
    throw new Error(
      `The card for ${name} was changed after it was made, or is damaged. Do not use it. Ask ${name} for a fresh card, ideally over a different channel.`,
    );
  }
  return { type: VALIDATOR_CARD_TYPE, version: 2, name, accountId, accountPublicKey, nodePublicKey, vrfPublicKey, signature };
}

/** Just what the genesis route takes. */
export function cardToGenesisKeys(card: ValidatorCard): GenesisValidatorKeys {
  return {
    name: card.name,
    accountPublicKey: card.accountPublicKey,
    nodePublicKey: card.nodePublicKey,
    vrfPublicKey: card.vrfPublicKey,
  };
}

// ── This computer's own validator keys (public halves only) ──────────────
//
// The node keeps the private halves in its key file. The wallet remembers the
// public ones so that, once genesis.json arrives, it can find its own entry and
// tell the desktop app which key file to start the node with.

const OWN_VALIDATOR_KEY = 'ae_own_validator';

export interface OwnValidatorKeys {
  accountId: string;
  nodePublicKey: string;
  vrfPublicKey: string;
}

export function saveOwnValidatorKeys(keys: OwnValidatorKeys): void {
  localStorage.setItem(OWN_VALIDATOR_KEY, JSON.stringify(keys));
}

export function loadOwnValidatorKeys(): OwnValidatorKeys | null {
  try {
    const raw = localStorage.getItem(OWN_VALIDATOR_KEY);
    if (!raw) return null;
    const k = JSON.parse(raw) as Partial<OwnValidatorKeys>;
    if (typeof k.accountId === 'string' && typeof k.nodePublicKey === 'string' && typeof k.vrfPublicKey === 'string') {
      return { accountId: k.accountId, nodePublicKey: k.nodePublicKey, vrfPublicKey: k.vrfPublicKey };
    }
  } catch {
    // unreadable: treat as not set up
  }
  return null;
}

interface SpecLike {
  accounts?: Array<{ publicKey?: string; validator?: { nodePublicKey?: string; vrfPublicKey?: string } | null }>;
}

/**
 * Is this computer one of the network's validators? True only when the spec
 * lists this wallet's account key together with this node's node and VRF keys.
 */
export function specListsOwnValidator(spec: unknown, accountPublicKey: string, own: OwnValidatorKeys): boolean {
  const accounts = (spec as SpecLike | null)?.accounts;
  if (!Array.isArray(accounts)) return false;
  return accounts.some(
    (a) =>
      a?.publicKey === accountPublicKey &&
      a.validator?.nodePublicKey === own.nodePublicKey &&
      a.validator?.vrfPublicKey === own.vrfPublicKey,
  );
}
