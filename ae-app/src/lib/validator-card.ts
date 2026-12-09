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
// can travel by any channel. A card swapped on the way shows up later: the
// real validator's app will not find itself in genesis.json
// (specListsOwnValidator) and refuses to join.

import { deriveAccountId } from './crypto';

export const VALIDATOR_CARD_TYPE = 'ae-validator-card';

export interface ValidatorCard {
  type: typeof VALIDATOR_CARD_TYPE;
  version: 1;
  name: string;
  accountId: string;
  accountPublicKey: string;
  nodePublicKey: string;
  vrfPublicKey: string;
}

/** The public keys a validator's genesis entry needs, as the node's route takes them. */
export interface GenesisValidatorKeys {
  name: string;
  accountPublicKey: string;
  nodePublicKey: string;
  vrfPublicKey: string;
}

const ML_DSA_65_PUBLIC_KEY_HEX = /^[0-9a-f]{3904}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

export function makeValidatorCard(keys: GenesisValidatorKeys): ValidatorCard {
  return {
    type: VALIDATOR_CARD_TYPE,
    version: 1,
    name: keys.name.trim(),
    accountId: deriveAccountId(keys.accountPublicKey),
    accountPublicKey: keys.accountPublicKey,
    nodePublicKey: keys.nodePublicKey,
    vrfPublicKey: keys.vrfPublicKey,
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
  if (c.type !== VALIDATOR_CARD_TYPE || c.version !== 1) {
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
  return { type: VALIDATOR_CARD_TYPE, version: 1, name, accountId, accountPublicKey, nodePublicKey, vrfPublicKey };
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
