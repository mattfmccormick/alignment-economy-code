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

// What the routes that check their own body read. Documentation only: the
// route's own checks (named in each summary's file) are the rule.
const docPayloads = {
  evidenceUpload: z.object({
    mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm']).describe(
      'What the file is. The node checks the bytes themselves and refuses a mismatch.',
    ),
    data: z.string().describe('The file as base64: at most 5 MB decoded, 10 files and 20 MB per review request'),
  }),
  empty: z.object({}),
  panelOp: z.object({
    op: z.record(z.string(), z.unknown()).describe(
      'A panel operation signed by the account over the chain domain (verification/panel-operation.ts)',
    ),
  }),
};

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

const HUMAN_OPERATION_BODY: Record<string, unknown> = {
  type: 'object',
  description:
    'One proof-of-human operation (rules 2026-12-23.1, human/operations.ts). Every signature is ML-DSA-65 over ' +
    '"ae-chain-op-v1\\n<networkId>\\n<genesisHash>\\n<humanCanonical(op)>", the same bytes for each co-signer. ' +
    'The node checks the shape (no extra fields), the signatures and the rules, then queues it (202); a block applies it. ' +
    'Refused: 400 HUMAN_OPERATION_REFUSED with the reason. Good for 24 hours after its timestamp, and up to 5 minutes ahead.',
  required: ['op'],
  properties: {
    op: {
      type: 'object',
      required: ['type', 'accountId', 'timestamp', 'signature'],
      properties: {
        type: {
          type: 'string',
          enum: ['flag_open', 'flag_withdraw', 'recheck_request', 'meeting_attest', 'pair_verdict', 'canary_commit', 'canary_reveal', 'same_owner_proof'],
        },
        accountId: { type: 'string', description: 'The account that sends and signs it (40 hex)' },
        timestamp: { type: 'integer', description: 'Unix seconds' },
        signature: { type: 'string', description: 'By accountId, lower-case hex' },
        targetId: { type: 'string', description: 'flag_open: the account flagged' },
        otherId: { type: ['string', 'null'], description: 'flag_open: the second account of a same-person flag, else null. canary_reveal: the second account of a pair test case' },
        evidenceHash: { type: 'string', description: 'flag_open: sha256 of what the flagger saw (64 hex); the evidence itself stays off chain' },
        flagId: { type: 'string', description: 'flag_withdraw (by the flagger) and recheck_request (by a flagged account)' },
        subject: { type: 'string', description: 'meeting_attest: the review or pair check the miner was drawn for. pair_verdict: the pair check' },
        personId: { type: 'string', description: 'meeting_attest: the person the drawn miner met (on a pair check, either account the flag names)' },
        verdict: { type: 'string', enum: ['one', 'two'], description: 'pair_verdict: one person or two, after meeting both accounts' },
        personSignature: { type: 'string', description: 'meeting_attest: by personId over the same bytes' },
        commitHash: { type: 'string', description: 'canary_commit: sha256 of the test case, sealed until it is revealed' },
        canaryId: { type: 'string', description: 'canary_reveal' },
        kind: { type: 'string', enum: ['fake', 'real', 'pair'], description: 'canary_reveal' },
        subjectId: { type: 'string', description: 'canary_reveal' },
        salt: { type: 'string', description: 'canary_reveal' },
        subjectSignature: { type: 'string', description: 'canary_reveal: by subjectId' },
        otherSignature: { type: ['string', 'null'], description: 'canary_reveal: by otherId for a pair' },
        olderId: { type: 'string', description: 'same_owner_proof: the account that stays' },
        newerId: { type: 'string', description: 'same_owner_proof: the account created later, which closes for good' },
        olderSignature: { type: 'string', description: 'same_owner_proof: by olderId' },
        newerSignature: { type: 'string', description: 'same_owner_proof: by newerId' },
      },
    },
  },
};

// Write endpoints validated by validateBody(). The payload here is exactly the
// schema enforced at runtime.
const ENDPOINTS: Endpoint[] = [
  { method: 'post', path: '/accounts', summary: 'Register an account (needs proof of work and a signature by the new key; answers 202 pending until a block carries it)', auth: false, payload: schemas.createAccount },
  { method: 'post', path: '/transactions', summary: 'Submit a signed transaction', auth: false, payload: schemas.createTransaction },
  { method: 'post', path: '/court/operations', summary: 'Submit a signed court operation (file, argue, withdraw, demand trial, vote commit, vote reveal, appeal); it takes effect when a block carries it', auth: true, payload: schemas.courtOperation },
  { method: 'post', path: '/court/challenges', summary: 'File a challenge: a signed court_file operation (active miners only)', auth: true, payload: schemas.courtOperation },
  { method: 'post', path: '/court/cases/{id}/arguments', summary: 'Add to a case: a signed court_argue operation (parties only)', auth: true, payload: schemas.courtOperation },
  { method: 'post', path: '/court/cases/{id}/vote-commit', summary: 'Seal a juror vote: a signed court_vote_commit operation', auth: true, payload: schemas.courtOperation },
  { method: 'post', path: '/court/cases/{id}/vote-reveal', summary: 'Reveal a sealed juror vote: a signed court_vote_reveal operation', auth: true, payload: schemas.courtOperation },
  { method: 'post', path: '/tags/products', summary: 'Register a durable good', auth: true, payload: schemas.registerProduct },
  { method: 'post', path: '/tags/spaces', summary: 'Register a space', auth: true, payload: schemas.registerSpace },
  { method: 'post', path: '/tags/supportive', summary: 'Submit supportive tags', auth: true, payload: schemas.submitTags },
  { method: 'post', path: '/tags/ambient', summary: 'Submit ambient tags', auth: true, payload: schemas.submitTags },
  { method: 'post', path: '/verification/evidence', summary: 'Submit verification evidence', auth: true, payload: schemas.submitEvidence },
  { method: 'post', path: '/verification/panels/{id}/score', summary: 'Score a verification panel (miner only)', auth: true, payload: schemas.scorePanel },
  { method: 'post', path: '/verification/panels/{id}/call-messages', summary: 'Send an applicant a live-call note (miner only)', auth: true, payload: schemas.sendCallMessage },
  { method: 'post', path: '/miners/evidence', summary: 'Submit miner identity evidence', auth: true, payload: schemas.submitEvidence },
  { method: 'post', path: '/miners/vouches', summary: 'Vouch for another account', auth: true, payload: schemas.createVouch },
  { method: 'post', path: '/miners/vouch-requests', summary: 'Request a vouch', auth: true, payload: schemas.createVouchRequest },
  { method: 'put', path: '/miners/vouch-requests/{id}', summary: 'Respond to a vouch request', auth: true, payload: schemas.respondVouchRequest },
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
  { method: 'get', path: '/miners/vouch-requests/{accountId}', summary: 'List my vouch requests (owner only)', auth: true },
  { method: 'get', path: '/tags/supportive/{owner}/{day}', summary: 'List my supportive tags for a day (owner only)', auth: true },
  { method: 'get', path: '/tags/ambient/{owner}/{day}', summary: 'List my ambient tags for a day (owner only)', auth: true },
  { method: 'get', path: '/accounts', summary: 'List every account, a page at a time (query: sort joined|human|earned, order asc|desc, filter all|verified|partly|unverified|miners|closed, q = start of an account ID, page, limit up to 100)', auth: false },
  { method: 'get', path: '/accounts/{id}', summary: 'Get an account', auth: false },
  { method: 'get', path: '/accounts/{id}/ledger', summary: 'Get an account audit trail', auth: false },
  { method: 'get', path: '/court/cases', summary: 'Every court case, a page at a time (query: status all|open|closed, page, limit up to 200). data is the list; meta has total, page, limit and counts per status', auth: false },
  { method: 'get', path: '/court/cases/{id}', summary: 'Get a court case', auth: false },
  { method: 'get', path: '/insights/accounts/{id}', summary: 'Life-fingerprint report of one account over the last 30, 90 or 180 days (query: days, default 90), computed from the chain as of the newest block. Read only; a reason to look, never a judgment', auth: false },
  { method: 'get', path: '/insights/pairs/{a}/{b}', summary: 'Everything two accounts have in common over the window (query: days 30|90|180): money between them, shared recipients and reviewers, timing, seen apart and seen together', auth: false },
  { method: 'get', path: '/insights/rings/{id}', summary: 'The accounts that send most of their daily points to this one (feeders) over the window (query: days 30|90|180)', auth: false },
  { method: 'get', path: '/insights/leads', summary: 'Pairs and rings worth a look, ranked by how many signals they trip, each signal with its number (query: days 30|90|180). A lead never changes a score or pauses an account', auth: false },
  { method: 'get', path: '/insights/leak', summary: 'Proven second accounts (two-key proofs), a month at a time: how many, how each was found, which reviewers had passed them, and how old they were', auth: false },
  { method: 'get', path: '/human/status', summary: 'Whether the network has switched to the proof-of-human rules (active, since) and their settings: flag deposit (base units), days to respond, re-check wait, pass mark, seconds a pair check\'s two meetings may be apart, seat hours, hold days, fade, finder share, lottery tickets, test-case window and pass rate', auth: false },
  { method: 'get', path: '/human/accounts/{id}', summary: 'One account under the proof-of-human rules: the flag pausing it (or null), its flags, when its score holds until (renewBy) and fades next, and for a miner its seats now, test-case record, tier and lottery tickets; plus its operations waiting for a block', auth: false },
  { method: 'get', path: '/human/flags', summary: 'Flags, newest first (query: status open|passed|failed|cleared|withdrawn, account = flagger, flagged or second account)', auth: false },
  { method: 'get', path: '/human/flags/{id}', summary: 'One flag and each of its checks (re-checks and pair-check sides): the draw, the drawn miners\' seats and the meetings', auth: false },
  { method: 'get', path: '/human/checks/{subject}', summary: 'One check (a review, a re-check, or pair:<check id>:<account>): the draw, its seats and its meetings', auth: false },
  { method: 'get', path: '/human/canaries', summary: 'Test cases: sealed, then revealed with how many miners graded each and how many got it right', auth: false },
  { method: 'post', path: '/human/operations', summary: 'Submit a signed proof-of-human operation: flag an account, take a flag back, ask for a re-check, a meeting, a test case, or a two-key proof (answers 202 pending until a block carries it)', auth: false, body: HUMAN_OPERATION_BODY },
  { method: 'get', path: '/evidence/uploads/mine', summary: 'List my verification photos and video on this node (owner only)', auth: true },
  { method: 'get', path: '/evidence/panels/{panelId}/files/{hash}', summary: 'Fetch one evidence file of an open review (applicant or active miner)', auth: true },

  // Verification evidence files kept on this node, never on chain (routes/evidence.ts,
  // routes/verification.ts). Each route checks its own body (docPayloads above).
  { method: 'post', path: '/evidence/uploads', summary: 'Add one photo or short video to your next review request (kept on this node as a draft; refused past the node\'s storage quota)', auth: true, payload: docPayloads.evidenceUpload },
  { method: 'get', path: '/evidence/uploads/mine/{hash}', summary: 'Fetch one of your own files on this node, for a preview (owner only)', auth: true },
  { method: 'delete', path: '/evidence/uploads/{hash}', summary: 'Remove a file that is not yet part of a review (owner only)', auth: true, payload: docPayloads.empty },
  { method: 'get', path: '/evidence/panels/{panelId}', summary: 'Which of a review\'s committed files this node holds (applicant or active miner)', auth: true },
  { method: 'post', path: '/verification/panels', summary: 'Ask for a verification review: a signed panel_create operation that commits to your files on this node by hash; it takes effect when a block carries it', auth: true, payload: docPayloads.panelOp },
  { method: 'post', path: '/verification/panels/{id}/withdraw', summary: 'Withdraw your open review: a signed panel_withdraw operation; it takes effect when a block carries it', auth: true, payload: docPayloads.panelOp },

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
