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
}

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

  // Representative read endpoints (no request body). Reads marked auth are
  // owner-only signed GETs: the envelope travels in X-AE-* headers.
  { method: 'get', path: '/health', summary: 'Liveness check', auth: false },
  { method: 'get', path: '/status', summary: 'Node status, including the networkId clients sign with', auth: false },
  { method: 'get', path: '/contacts/{ownerId}', summary: 'List my contacts (owner only)', auth: true },
  { method: 'get', path: '/recurring/{accountId}', summary: 'List my recurring transfers (owner only)', auth: true },
  { method: 'get', path: '/miners/vouch-requests/{accountId}', summary: 'List my vouch requests (owner only)', auth: true },
  { method: 'get', path: '/tags/supportive/{owner}/{day}', summary: 'List my supportive tags for a day (owner only)', auth: true },
  { method: 'get', path: '/tags/ambient/{owner}/{day}', summary: 'List my ambient tags for a day (owner only)', auth: true },
  { method: 'get', path: '/accounts/{id}', summary: 'Get an account', auth: false },
  { method: 'get', path: '/accounts/{id}/ledger', summary: 'Get an account audit trail', auth: false },
  { method: 'get', path: '/court/cases/{id}', summary: 'Get a court case', auth: false },
  { method: 'get', path: '/evidence/uploads/mine', summary: 'List my verification photos and video on this node (owner only)', auth: true },
  { method: 'get', path: '/evidence/panels/{panelId}/files/{hash}', summary: 'Fetch one evidence file of an open review (applicant or active miner)', auth: true },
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
