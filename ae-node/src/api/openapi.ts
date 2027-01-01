import { z } from 'zod';
import * as schemas from './schemas.js';

// OpenAPI 3.1 spec for the node API, generated from the same zod schemas the
// write routes validate against (api/schemas.ts). Because the request schema
// and the documentation come from one source, they can't drift. Served at
// GET /api/v1/openapi.json and written to docs/openapi.json by
// `npm run gen:openapi`.

const BASE = '/api/v1';

type Method = 'get' | 'post' | 'put' | 'delete';

interface Endpoint {
  method: Method;
  path: string; // relative to BASE; path params as {id}
  summary: string;
  auth: boolean;
  payload?: z.ZodType; // inner payload schema, wrapped in the signed envelope
  body?: Record<string, unknown>; // a whole request body that is not a signed envelope (JSON schema)
}

// A protocol parameter change bundle (core/consensus/param-change.ts ParamChange).
const PARAM_CHANGE_BODY: Record<string, unknown> = {
  type: 'object',
  description:
    'The bundle itself, or { "change": bundle }. Each approval signs ae-param-change-v2 with the network id, ' +
    'genesis hash, proposal id, key, new value, previous value and expiry height (see param-change.ts). ' +
    'It needs approvals from more than 2/3 of the people whose computers keep the record (on duty now or within the last 30 days). ' +
    'Produced by `npm run param:approve` and `npm run param:bundle`.',
  required: ['proposalId', 'key', 'value', 'previousValue', 'expiresAtHeight', 'approvals'],
  properties: {
    proposalId: { type: 'string', description: '32 lower-case hex characters' },
    key: { type: 'string', description: 'The setting, for example mining.panel_size' },
    value: { description: 'The new value' },
    previousValue: { description: 'The value in force when the approvals were made; the change applies only while it still holds' },
    expiresAtHeight: { type: 'integer', description: 'The last block height the change may apply in' },
    approvals: {
      type: 'array',
      maxItems: 256,
      items: {
        type: 'object',
        required: ['validatorAccountId', 'signature'],
        properties: {
          validatorAccountId: { type: 'string' },
          signature: { type: 'string', description: 'ML-DSA-65 signature by the validator account key, lower-case hex' },
        },
      },
    },
  },
};

// A signed standing order operation (core/standing-order.ts StandingOperation).
const STANDING_OPERATION_BODY: Record<string, unknown> = {
  type: 'object',
  description:
    'The account signs the operation over the chain domain (core/standing-order.ts canonicalBytesFor). ' +
    'To stop an order: type standing_order_cancel with accountId, orderId, timestamp and signature only.',
  required: ['op'],
  properties: {
    op: {
      type: 'object',
      required: ['type', 'accountId', 'orderId', 'timestamp', 'signature'],
      properties: {
        type: { type: 'string', enum: ['standing_order_set', 'standing_order_cancel'] },
        accountId: { type: 'string', description: 'The account that pays and signs' },
        orderId: { type: ['string', 'null'], description: 'The order to change or stop; null sets up a new one' },
        to: { type: 'string', description: 'The account that is paid' },
        kind: {
          type: 'string',
          enum: ['amount', 'all', 'rest'],
          description: 'A set amount or all daily points when the day starts (4:00 AM EST), or the daily points left just before they expire (3:59 AM EST)',
        },
        pointType: { type: 'string', enum: ['active', 'earned'], description: 'active for all and rest' },
        amount: { type: ['string', 'null'], description: 'Base units for kind amount, else null' },
        schedule: { type: 'string', description: 'daily, weekly:2 (0 is Sunday), monthly:15 (31 is the last day) or monthly-weekday:1:2 (5 is the last one)' },
        timestamp: { type: 'integer', description: 'Unix seconds, later than the account\'s last change' },
        signature: { type: 'string', description: 'ML-DSA-65 signature by the account key, lower-case hex' },
      },
    },
  },
};

const PEOPLE_OPERATION_BODY: Record<string, unknown> = {
  type: 'object',
  description:
    'One add-chain operation (human/operations.ts). Signed by accountId with ML-DSA-65 over ' +
    '"ae-chain-op-v1\\n<networkId>\\n<genesisHash>\\n<humanCanonical(op)>". ' +
    'The node checks the shape (no extra fields), the signature and the rules, then queues it (202); a block applies it. ' +
    'Refused: 400 OPERATION_REFUSED with the reason.',
  required: ['op'],
  properties: {
    op: {
      type: 'object',
      required: ['type', 'accountId', 'timestamp', 'signature'],
      properties: {
        type: { type: 'string', enum: ['invite_create', 'invite_cancel', 'flag_open', 'flag_withdraw', 'case_answer', 'readd'] },
        accountId: { type: 'string', description: 'The account that sends and signs it (40 hex)' },
        timestamp: { type: 'integer', description: 'Unix seconds' },
        signature: { type: 'string', description: 'By accountId, lower-case hex' },
        inviteKey: { type: 'string', description: 'invite_create: Ed25519 public key of the invite code (64 hex)' },
        inviteProof: { type: 'string', description: "invite_create: the code's key signing the inviter and chain (people/invites.ts)" },
        inviteId: { type: 'string', description: 'invite_cancel: an invite nobody has used' },
        targetId: { type: 'string', description: 'flag_open: the account flagged. readd: the paused account added back' },
        noteHash: { type: 'string', description: "flag_open: sha256 of the flagger's note (64 hex); the note stays off chain" },
        caseId: { type: 'string', description: 'flag_withdraw (by the flagger) and case_answer' },
        answer: { type: 'string', enum: ['real', 'fake'], description: "case_answer: the direct adder's answer or the decider's decision" },
      },
    },
  },
};

// Write endpoints validated by validateBody(). The payload here is exactly the
// schema enforced at runtime.
const ENDPOINTS: Endpoint[] = [
  { method: 'post', path: '/accounts', summary: 'Register an account (needs proof of work and a signature by the new key; answers 202 pending until a block carries it)', auth: false, payload: schemas.createAccount },
  { method: 'post', path: '/transactions', summary: 'Submit a signed transaction', auth: false, payload: schemas.createTransaction },
  { method: 'post', path: '/tags/products', summary: 'Register a durable good', auth: true, payload: schemas.registerProduct },
  { method: 'post', path: '/tags/spaces', summary: 'Register a space', auth: true, payload: schemas.registerSpace },
  { method: 'post', path: '/tags/supportive', summary: 'Submit supportive tags', auth: true, payload: schemas.submitTags },
  { method: 'post', path: '/tags/ambient', summary: 'Submit ambient tags', auth: true, payload: schemas.submitTags },
  { method: 'post', path: '/recurring', summary: 'Create a recurring transfer', auth: true, payload: schemas.createRecurring },
  { method: 'post', path: '/contacts', summary: 'Add a contact', auth: true, payload: schemas.createContact },
  { method: 'post', path: '/standing-orders', summary: 'Set up, change or stop a standing order: a payment the network then makes by itself, from the next block on (answers 202 pending)', auth: false, body: STANDING_OPERATION_BODY },

  // Representative read endpoints (no request body). Reads marked auth are
  // owner-only signed GETs: the envelope travels in X-AE-* headers.
  { method: 'get', path: '/health', summary: 'Liveness check', auth: false },
  { method: 'get', path: '/status', summary: 'Node status, including the networkId clients sign with', auth: false },
  { method: 'get', path: '/contacts/{ownerId}', summary: 'List my contacts (owner only)', auth: true },
  { method: 'get', path: '/recurring/{accountId}', summary: 'List my recurring transfers (owner only)', auth: true },
  { method: 'get', path: '/standing-orders/{accountId}', summary: 'List the standing orders of an account, and what waits for a block', auth: false },
  { method: 'get', path: '/tags/supportive/{owner}/{day}', summary: 'List my supportive tags for a day (owner only)', auth: true },
  { method: 'get', path: '/tags/ambient/{owner}/{day}', summary: 'List my ambient tags for a day (owner only)', auth: true },
  { method: 'get', path: '/accounts', summary: 'List every account, a page at a time (query: sort joined|human|earned, order asc|desc, filter all|verified|partly|unverified|miners|closed, q = start of an account ID, page, limit up to 100)', auth: false },
  { method: 'get', path: '/accounts/{id}', summary: 'Get an account', auth: false },
  { method: 'get', path: '/accounts/{id}/ledger', summary: 'Get an account audit trail', auth: false },
  { method: 'get', path: '/insights/accounts/{id}', summary: 'Life-fingerprint report of one account over the last 30, 90 or 180 days (query: days, default 90), computed from the chain as of the newest block. Read only; a reason to look, never a judgment', auth: false },
  { method: 'get', path: '/insights/pairs/{a}/{b}', summary: 'Everything two accounts have in common over the window (query: days 30|90|180): money between them, shared recipients and reviewers, timing, seen apart and seen together', auth: false },
  { method: 'get', path: '/insights/rings/{id}', summary: 'The accounts that send most of their daily points to this one (feeders) over the window (query: days 30|90|180)', auth: false },
  { method: 'get', path: '/insights/leads', summary: 'Pairs and rings worth a look, ranked by how many signals they trip, each signal with its number (query: days 30|90|180). A lead never changes a score or pauses an account', auth: false },

  // The add chain (routes/people.ts, docs/add-chain-plan.md). Reads are public.
  { method: 'get', path: '/people/status', summary: 'The add chain now: the day, the finder and miner pots, bounties waiting, accounts by status and its settings', auth: false },
  { method: 'get', path: '/people/accounts/{id}', summary: 'One account on the add chain: who added it, its status, its nearest adders above and its open cases', auth: false },
  { method: 'get', path: '/people/accounts/{id}/invites', summary: "An account's invites and whether each was used", auth: false },
  { method: 'get', path: '/people/invites/{id}', summary: 'One invite: who made it and whether it was used', auth: false },
  { method: 'get', path: '/people/cases', summary: 'Flag cases, newest first (query: accountId, status)', auth: false },
  { method: 'get', path: '/people/cases/{id}', summary: 'One flag case and where it is up the chain', auth: false },
  { method: 'get', path: '/people/leads', summary: 'Accounts that added more people in the last 30 days than people.fast_adder_count', auth: false },
  { method: 'get', path: '/people/bounties', summary: 'Finder bounties (query: hunterId, status)', auth: false },
  { method: 'get', path: '/people/drawings', summary: 'The last 60 daily drawings: pot, winner, prize and the even share', auth: false },
  { method: 'post', path: '/people/operations', summary: 'Submit a signed add-chain operation: make or cancel an invite, flag an account or take a flag back, answer a case, add a paused account back (answers 202 pending until a block carries it)', auth: false, body: PEOPLE_OPERATION_BODY },

  // Protocol settings (routes/governance.ts). Reads are public. A change needs
  // no login: its validator approvals are the authorization.
  { method: 'get', path: '/governance/params', summary: 'Every protocol setting in force (value, where it came from, its bounds), the latest changes, and the network id, genesis hash and block height an approval signs', auth: false },
  { method: 'get', path: '/governance/params/history', summary: 'Recorded setting changes, newest first (query: key, limit up to 500)', auth: false },
  { method: 'post', path: '/governance/param-changes', summary: 'Submit an approved setting change; the node checks it, queues it for a block and gossips it, and it applies as the last lane of the block that carries it', auth: false, body: PARAM_CHANGE_BODY },
  { method: 'get', path: '/governance/param-changes/pending', summary: 'Setting changes this node has queued for a block', auth: false },
];

function payloadJsonSchema(payload: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(payload) as Record<string, unknown>;
  delete js.$schema; // noise when embedded as a sub-schema
  return js;
}

const REQUEST_SIGNATURE_DOC =
  'ML-DSA-65 signature, hex, over the ae-request-v3 signing string: nine lines joined by a newline, ' +
  'namely ae-request-v3, the networkId and the genesisHash from GET /api/v1/status, the HTTP method, the request path from ' +
  '/api/v1 on including any query string, the accountId, the timestamp, the nonce, and the sha256 hex ' +
  'of the canonical JSON (keys sorted, no whitespace) of payload. See src/core/request-signing.ts.';

// Signed request envelope (auth routes) or transaction envelope (/transactions,
// which carries its own transaction signature format and no nonce).
function envelope(payload: z.ZodType, signedRequest: boolean): Record<string, unknown> {
  if (!signedRequest) {
    return {
      type: 'object',
      required: ['accountId', 'timestamp', 'signature', 'payload'],
      properties: {
        accountId: { type: 'string' },
        timestamp: { type: 'number', description: 'Unix seconds' },
        signature: { type: 'string', description: 'Transaction signature (see the transaction signing docs)' },
        payload: payloadJsonSchema(payload),
      },
    };
  }
  return {
    type: 'object',
    required: ['accountId', 'timestamp', 'nonce', 'signature', 'payload'],
    properties: {
      accountId: { type: 'string' },
      timestamp: { type: 'integer', description: 'Unix seconds; must be within 5 minutes of server time' },
      nonce: { type: 'string', description: '32 to 128 lower-case hex characters, fresh for every request (single use)' },
      signature: { type: 'string', description: REQUEST_SIGNATURE_DOC },
      payload: payloadJsonSchema(payload),
    },
  };
}

// Header parameters for a signed GET (the signed payload is {}).
const SIGNED_GET_HEADERS = [
  { name: 'X-AE-Account', in: 'header', required: true, schema: { type: 'string' } },
  { name: 'X-AE-Timestamp', in: 'header', required: true, schema: { type: 'string' }, description: 'Unix seconds' },
  { name: 'X-AE-Nonce', in: 'header', required: true, schema: { type: 'string' }, description: 'Single-use hex nonce' },
  { name: 'X-AE-Signature', in: 'header', required: true, schema: { type: 'string' }, description: REQUEST_SIGNATURE_DOC },
];

const errorResponse = {
  description: 'Error',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          success: { type: 'boolean', enum: [false] },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              requestId: { type: 'string' },
            },
          },
        },
      },
    },
  },
};

export function buildOpenApiSpec(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const ep of ENDPOINTS) {
    const full = BASE + ep.path;
    paths[full] ??= {};

    const op: Record<string, unknown> = {
      summary: ep.summary,
      responses: {
        '200': { description: 'Success' },
        '400': errorResponse,
        ...(ep.auth ? { '401': errorResponse } : {}),
        '500': errorResponse,
      },
    };

    const params: Array<Record<string, unknown>> = [...ep.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    if (ep.auth && ep.method === 'get') params.push(...SIGNED_GET_HEADERS);
    if (params.length) op.parameters = params;

    if (ep.payload) {
      op.requestBody = {
        required: true,
        content: { 'application/json': { schema: envelope(ep.payload, ep.auth) } },
      };
    } else if (ep.body) {
      op.requestBody = { required: true, content: { 'application/json': { schema: ep.body } } };
    }

    if (ep.auth) op.security = [{ signedEnvelope: [] }];

    paths[full][ep.method] = op;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Alignment Economy Node API',
      version: '0.1.0',
      description:
        'The Alignment Economy protocol node API. Authenticated requests are signed (ae-request-v3): ' +
        'a write sends a { accountId, timestamp, nonce, signature, payload } body, a read sends the same ' +
        'fields as X-AE-Account, X-AE-Timestamp, X-AE-Nonce and X-AE-Signature headers. The signature ' +
        'covers the network id, genesis hash, method, path, account, timestamp, nonce and payload, and each nonce works ' +
        'once. Amounts are base-unit integer strings (10^8 per point).',
    },
    servers: [{ url: 'https://alignmenteconomy.org' }, { url: 'http://localhost:3000' }],
    paths,
    components: {
      securitySchemes: {
        signedEnvelope: {
          type: 'apiKey',
          in: 'header',
          name: 'signature',
          description:
            'Authentication is a per-request ML-DSA-65 signature, not a reusable token: send ' +
            '{ accountId, timestamp, nonce, signature, payload } in the body (or the X-AE-* headers ' +
            'on a GET). ' + REQUEST_SIGNATURE_DOC + ' Documented as apiKey for tooling compatibility.',
        },
      },
    },
  };
}
