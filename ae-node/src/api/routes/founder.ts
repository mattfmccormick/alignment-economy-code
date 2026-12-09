// Founder routes. Let the desktop wallet run a genesis ceremony without the
// `npm run genesis:init` CLI, without any private key leaving the program that
// will use it.
//
// Who makes which key:
//   - account key (ML-DSA-65): each validator's own wallet, from its 12 words.
//     Only the public key is ever sent anywhere.
//   - node identity key and VRF key (Ed25519): each validator's own node, via
//     POST /founder/validator-keys below. The node writes them to a key file in
//     its own data folder and returns only the public keys. The desktop app
//     later starts that node with AE_NODE_KEY_PATH pointing at the file.
//   - the genesis spec: built here from everyone's public keys. It is public.
//
// This route used to generate every validator's keys on the server and hand
// all of them, private halves included, back over HTTP for the founder to
// email to each invitee. It no longer generates account keys at all, and it
// refuses any request that carries a private key or asks for keys to be made.
//
// POST /api/v1/founder/validator-keys
//
//   body: {} (nothing)
//   response: { success: true, data: { nodePublicKey, vrfPublicKey } }
//
//   Writes <keyDir>/<nodePublicKey>.json (mode 0600): the node identity
//   (top-level publicKey / secretKey) and the VRF keys. keyDir is
//   `validator-keys` next to this node's database unless the operator set
//   validatorKeyDir. Each call makes a new key file and never overwrites one.
//
// POST /api/v1/founder/generate-genesis
//
//   body: {
//     networkId: string,                 // required, NETWORK_ID_REGEX
//     validators: [{                     // 1 to 50, public keys only
//       name, accountPublicKey, nodePublicKey, vrfPublicKey
//     }],
//     initialEarnedDisplay?: number,
//     stakeDisplay?: number,
//     genesisTimestamp?: number,
//   }
//   response: { success: true, data: {
//     spec: GenesisSpec,                 // public, send to every operator
//     specHash: string,                  // operators compare out-of-band
//   }}
//
//   A pure computation: it writes nothing and changes no chain state.
//
// No auth on either: neither touches chain state. The API listens on
// 127.0.0.1 by default, the app-wide rate limiter applies, and the key-file
// count is capped.

import { Router } from 'express';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildGenesisSpecFromPublicKeys,
  createLocalValidatorKeys,
  TooManyKeyFilesError,
  type GenesisValidatorPublicKeys,
} from '../../node/genesis-init.js';
import { genesisSpecHash, NETWORK_ID_REGEX } from '../../node/genesis-config.js';

const MAX_VALIDATORS = 50;

export interface FounderRouteOptions {
  /**
   * Folder this node keeps the validator key files it makes in. Defaults to
   * `validator-keys` next to the node's database file. A node on an
   * in-memory database (tests, scratch apps) has no default and refuses
   * POST /validator-keys unless this is set.
   */
  validatorKeyDir?: string;
}

/** `validator-keys` next to the database file, or null for an in-memory database. */
export function defaultValidatorKeyDir(db: DatabaseSync): string | null {
  const rows = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
  const main = rows.find((r) => r.name === 'main');
  return main && main.file ? join(dirname(main.file), 'validator-keys') : null;
}

/**
 * Does this value carry anything that looks like a private key? Checked on the
 * whole request body, so a client that still sends old keystores (or pastes
 * one into a field) is told to stop instead of having its secret processed.
 */
function findPrivateKeyField(value: unknown, path = 'body'): string | null {
  if (value === null || typeof value !== 'object') return null;
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    const here = `${path}.${key}`;
    if (/private|secret/i.test(key)) return here;
    const nested = findPrivateKeyField(inner, here);
    if (nested) return nested;
  }
  return null;
}

function refuse(res: import('express').Response, status: number, code: string, message: string) {
  return res.status(status).json({ success: false, error: { code, message } });
}

export function founderRoutes(db: DatabaseSync, opts: FounderRouteOptions = {}): Router {
  const router = Router();

  router.post('/validator-keys', (_req, res) => {
    const keyDir = opts.validatorKeyDir ?? defaultValidatorKeyDir(db);
    if (!keyDir) {
      return refuse(
        res,
        503,
        'NO_KEY_FOLDER',
        'This node has no data folder to keep validator keys in (it runs on an in-memory database).',
      );
    }
    try {
      const keys = createLocalValidatorKeys(keyDir);
      return res.json({ success: true, data: keys });
    } catch (e) {
      if (e instanceof TooManyKeyFilesError) return refuse(res, 409, 'TOO_MANY_KEY_FILES', e.message);
      return refuse(res, 500, 'KEY_FILE_FAILED', e instanceof Error ? e.message : 'Could not write the key file');
    }
  });

  router.post('/generate-genesis', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    const leaked = findPrivateKeyField(body);
    if (leaked) {
      return refuse(
        res,
        400,
        'PRIVATE_KEY_REFUSED',
        `Never send a private key to a node (found ${leaked}). Send only public keys: each validator's ` +
          'account public key from their wallet, and the node and VRF public keys from their own node.',
      );
    }

    if (typeof body.networkId !== 'string' || !NETWORK_ID_REGEX.test(body.networkId)) {
      return refuse(
        res,
        400,
        'INVALID_NETWORK_ID',
        'networkId must be lowercase alphanumeric or hyphen, 3-32 chars (matches NETWORK_ID_REGEX).',
      );
    }

    // The old request shape asked this node to MAKE keys for N validators and
    // return them, private halves included. That is exactly what must not
    // happen, so it gets a clear refusal rather than a quiet 200.
    if (body.validators === undefined && (body.validatorCount !== undefined || body.names !== undefined)) {
      return refuse(
        res,
        400,
        'KEYS_STAY_WITH_THEIR_OWNERS',
        'This node no longer makes validator keys for anyone. Each validator makes their own: the account ' +
          'key in their wallet, the node and VRF keys on their own node (POST /api/v1/founder/validator-keys). ' +
          'Send their public keys here as validators: [{ name, accountPublicKey, nodePublicKey, vrfPublicKey }].',
      );
    }

    if (!Array.isArray(body.validators) || body.validators.length === 0) {
      return refuse(
        res,
        400,
        'INVALID_VALIDATORS',
        'validators must be a non-empty array of { name, accountPublicKey, nodePublicKey, vrfPublicKey }',
      );
    }
    if (body.validators.length > MAX_VALIDATORS) {
      return refuse(res, 400, 'VALIDATOR_COUNT_TOO_LARGE', `At most ${MAX_VALIDATORS} validators`);
    }
    const validators: GenesisValidatorPublicKeys[] = [];
    for (const [i, raw] of (body.validators as unknown[]).entries()) {
      const v = (raw ?? {}) as Record<string, unknown>;
      const name = typeof v.name === 'string' ? v.name.trim() : '';
      if (!name) {
        return refuse(res, 400, 'INVALID_VALIDATORS', `validators[${i}].name must be a non-empty string`);
      }
      validators.push({
        name,
        accountPublicKey: String(v.accountPublicKey ?? '').toLowerCase(),
        nodePublicKey: String(v.nodePublicKey ?? '').toLowerCase(),
        vrfPublicKey: String(v.vrfPublicKey ?? '').toLowerCase(),
      });
    }

    const num = (x: unknown) => (typeof x === 'number' ? x : undefined);
    try {
      const spec = buildGenesisSpecFromPublicKeys({
        networkId: body.networkId,
        validators,
        initialEarnedDisplay: num(body.initialEarnedDisplay),
        stakeDisplay: num(body.stakeDisplay),
        genesisTimestamp: num(body.genesisTimestamp),
      });
      return res.json({ success: true, data: { spec, specHash: genesisSpecHash(spec) } });
    } catch (e) {
      return refuse(res, 400, 'GENESIS_BUILD_FAILED', e instanceof Error ? e.message : 'Failed to build the genesis spec');
    }
  });

  return router;
}
