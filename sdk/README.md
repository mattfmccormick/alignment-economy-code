# @alignmenteconomy/sdk

TypeScript SDK for the [Alignment Economy](https://github.com/mattfmccormick/alignment-economy-code). Wraps the `ae-node` HTTP API and gives you typed access to accounts, payments, blocks, the on-chain court, miners and vouches, products and spaces, the founder/genesis ceremony, and the email-and-password custody service, plus client-side crypto so private keys never leave the user's device.

> Status: v0.6.0. The protocol runs on private test networks only, and each
> release of the node can change what it signs (see Changes below). Build the
> SDK from the same commit as the nodes you talk to.

## Install

```bash
npm install @alignmenteconomy/sdk
```

## Quick start

```ts
import {
  AlignmentEconomyClient,
  mnemonicToKeypair,
  signTransaction,
  newMnemonic,
} from '@alignmenteconomy/sdk';

const client = new AlignmentEconomyClient({
  baseUrl: 'http://localhost:3000/api/v1',
});

// Health check.
const h = await client.getHealth();
console.log(h.status); // "ok"

// New wallet (client custody: the private key never reaches the server).
// createAccount signs the registration and does a short proof of work here
// (about a second), sends only public data, and the node answers "pending".
// A block adds the account a moment later; waitForAccount waits for it.
const phrase = newMnemonic();
const { publicKey, privateKey } = mnemonicToKeypair(phrase);
const { accountId } = await client.createAccount('individual', publicKey, privateKey);
const me = await client.waitForAccount(accountId);
// Or both in one call, which also makes a fresh registration if the node
// drops the first or no block takes it for a minute:
// const me = await client.registerAccount('individual', publicKey, privateKey);

// Send a transaction. The signature names the node's chain (ae-tx-v3: network
// id and genesis hash), so read them first; the client caches them.
const { timestamp, signature } = signTransaction({
  from: me.id,
  to: '<recipient-account-id>',
  amountBaseUnits: 100_00000000n, // 100.00 points; PRECISION = 10^8
  pointType: 'earned',
  privateKey,
  domain: await client.getChainDomain(),
});
const submitted = await client.submitTransaction({
  accountId: me.id,
  timestamp,
  signature,
  payload: {
    to: '<recipient-account-id>',
    amount: '10000000000', // base units, as a string, the same value signed above
    pointType: 'earned',
    isInPerson: false,
    recipientIsHuman: false,
    memo: '',
  },
});
console.log('committed', submitted.transaction.id);
```

## What's included (v0.6)

- `AlignmentEconomyClient`, a typed wrapper around the public `/api/v1/*` endpoints
  - Node: `getHealth`, `getStatus`, `getNetworkId`, `getChainDomain` (network id plus genesis hash, cached)
  - Accounts: `createAccount` / `waitForAccount` / `registerAccount` / `submitAccountRegistration`, `getAccount`
  - Payments: `submitTransaction`, `getTransactions`, `getTransaction`
  - Chain: `getNetworkStatus`, `getBlocks`, `getBlock`
  - Court (reads): `getCases`, `getCase` (posts, juries, held stakes, juror results), `getJuryDuty`, `getMyCases`
  - Miners and vouches: `getMinerStatus`, `getVouches`, `submitVouch` (a signed `vouch_create` operation)
  - Tags (reads): `getProducts`, `getSpaces`, `getCurrentDay`
  - Founder ceremony: `createValidatorKeys`, `generateGenesis` (public keys only)
  - `signedRequest(method, path, { accountId, privateKey }, payload)` for any authenticated route the client has no helper for
- `PlatformClient` for the email-and-password custody service (`platform-server`): `signup`, `signin`, `signout`, `me`, `recoverStart` / `recoverVerify` / `recoverComplete`, `getRecoveryPublicKey`
- Crypto primitives (re-exported from `@noble/post-quantum` + `@scure/bip39`):
  - `generateKeyPair`, `deriveAccountId`
  - `signRequest` / `requestSigningString` (ae-request-v3, for authenticated API calls; `client.signedRequest` does this for you)
  - `signSubscribe` (ae-ws-subscribe-v3, for the WebSocket subscribe handshake)
  - `signTransactionPayload` / `verifyTransactionPayload` (ae-tx-v3 payments)
  - `signAccountRegistration` / `findRegistrationNonce` (ae-account-register-v2 signature and ae-account-pow-v2 proof of work)
  - `chainOpSigningString` / `canonicalJson` (ae-chain-op-v1, the prefix every chain operation signs under: vouches, miner sign-ups, verification reviews, tags, court actions, validator changes) and `signVouchCreate`
  - `signPayload`, `verifyPayload` (old untagged format; not accepted for payments or API requests)
  - `newMnemonic`, `isValidMnemonic`, `mnemonicToKeypair`
  - `hexToBytes`, `bytesToHex`
- A `signTransaction` convenience that builds the canonical signing payload
- Full TypeScript types for `Account`, `Transaction`, `Block`, `NetworkStatus`, etc.

## What's not in the SDK yet

- Court actions. The court runs on chain: filing, arguing, sealed votes, reveals
  and appeals are signed court operations posted to `POST /court/operations`
  (or the matching per-case route).
  The SDK reads cases but has no helper that builds those operations; the
  wallet and miner app build them in `src/lib/court-ops.ts`, and
  `signedRequest` plus `chainOpSigningString` cover the rest.
- Helpers for miner sign-up, verification reviews (requests, evidence uploads,
  scores), vouch withdrawal, tag submissions, validator registration and
  setting changes. The routes exist (`docs/openapi.json`); call them with
  `signedRequest`. Validator registration and setting changes have their own
  command-line tools in `ae-node` (`validator:register`, `param:approve`,
  `param:bundle`).
- WebSocket subscription helpers. `signSubscribe` builds the handshake; the
  connection is up to you.
- In-person payments. Submitting works, but getting the receiver's
  countersignature is up to the caller.
- A browser bundle. The SDK targets Node 20+; the wallet uses its own bundler.

## Signatures

Every signature the node checks starts with a tag naming what it is for and
includes the node's network id and genesis block hash (`client.getChainDomain()`,
read from `GET /api/v1/status`). A signature made for one purpose or one chain
is rejected everywhere else, including a chain that reuses the network id.

Authenticated API calls (ae-request-v3) sign these lines, joined with `\n`:

```
ae-request-v3
<networkId>
<genesisHash>
<METHOD>
<path as the node sees it, e.g. /api/v1/miners/vouches>
<accountId>
<unix timestamp, seconds>
<nonce: 32+ lowercase hex chars, never reused>
<sha256 hex of the payload as sorted-key JSON>
```

GETs send the signature in `X-AE-Account`, `X-AE-Timestamp`, `X-AE-Nonce`
and `X-AE-Signature` headers over an empty payload. Other methods send
`{ accountId, timestamp, nonce, signature, payload }` as the JSON body.
`client.signedRequest(method, path, { accountId, privateKey }, payload)`
builds either one.

## API conventions

- All API methods return the unwrapped `data` field from ae-node's `{success, data, error}` envelope. Failures throw `SDKError` with `.code` and `.httpStatus`.
- Bigints (balances, amounts, fees) round-trip as base-10 strings to survive JSON. Display amounts (what your UI shows) are smaller numbers; multiply by `10^8` to get base units before signing.
- Timestamps are unix seconds, integer.

## Changes

### 0.6.0

Breaking for anything that signs by hand.

- Account registrations sign ae-account-register-v2, which adds the genesis
  hash after the network id, and the proof of work (ae-account-pow-v2) covers
  the signature's hash.
- Court reads match the on-chain court: `getCase` returns the case, its
  posts, every round's jury, held voucher stakes and juror results;
  `getJuryDuty` lists seats with whether the vote is sealed and revealed.

- Requests, WebSocket subscribes and payments now name the chain, not just the
  network: ae-request-v3, ae-ws-subscribe-v3 and ae-tx-v3 add the genesis hash
  (`GET /status` genesisHash) on the line after the network id. A node refuses
  the v2 formats.
- `signTransaction` takes `domain` (`await client.getChainDomain()`) in place of
  `networkId`; `signTransactionPayload`, `verifyTransactionPayload` and
  `transactionSigningString` take a `ChainDomain` in place of the network id.
  `RequestSigningInput` and `SubscribeSigningInput` gain `genesisHash`.
  `client.signedRequest` does all of this for you.
- New `registerAccount(type, publicKey, privateKey, opts)`: createAccount
  plus waitForAccount, making a fresh registration (up to 3 in all) when the
  node drops one or it sits pending longer than `repostAfterMs` (default 60
  seconds).
- `waitForAccount` throws `REGISTRATION_DROPPED` as soon as the node says it
  let the registration go (it waited an hour, or a busy hour raised the proof
  of work), and `REGISTRATION_STALE` after `repostAfterMs` when that is given.
  Before, both ended in `REGISTRATION_TIMEOUT`.
- `SDKError.error` carries the node's whole error object (for example
  `pending` and `dropped` on GET /accounts/:id).
- A refused signature drops the cached network id and chain, so a node
  restarted on a fresh chain is picked up on the next call.

### 0.5.0

Breaking for `createAccount`.

- An account now exists only once a block carries its registration. A
  registration needs a signature by the account's own key over
  `ae-account-register-v1\n<networkId>\n<accountId>\n<type>` and a proof of
  work: sha256 of `ae-account-pow-v1\n<networkId>\n<publicKey>\n<nonce>` must
  start with `accountRegistration.powBits` zero bits (from `GET /status`,
  default 20).
- `createAccount(type, publicKey, privateKey, { onProgress })` builds both
  locally (the private key never leaves your process) and returns
  `{ accountId, pending: true }`, or `{ pending: false, alreadyRegistered: true, account }`
  for a key that is already on chain. It no longer returns the account for a
  new key.
- New `waitForAccount(accountId, { timeoutMs })`, polling until the block
  lands (throws `REGISTRATION_TIMEOUT`), and `submitAccountRegistration(reg)`
  for a registration built with `signAccountRegistration`.

### 0.4.0

Breaking. Update code that calls the node directly or uses the founder calls.

- Authenticated API calls use ae-request-v2 signatures (see Signatures above):
  tagged, bound to the network id, with a nonce and a payload hash.
  `client.signedRequest` builds them. A nonce is accepted once; the node keeps
  used nonces on disk, so a replay also fails after a node restart.
- Payments use ae-tx-v2 (`signTransactionPayload`); `signTransaction` takes the
  network id. The old untagged `signPayload` format is refused for payments and
  API calls.
- `createAccount` requires a public key. `submitVouch` sends a signed
  `vouch_create` op. Error bodies keep the node's error code.
- Founder ceremony: `generateGenesis` now takes
  `{ networkId, validators: [{ name, accountPublicKey, nodePublicKey, vrfPublicKey }] }`
  and returns `{ spec, specHash }`. It no longer takes `validatorCount` / `names`
  and no longer returns keystores: the node refuses to make keys for anyone, and
  refuses any request that carries a private key. Each validator makes their
  own account key in their wallet and asks their own node for its node and VRF
  keys with the new `createValidatorKeys`, which keeps the private halves in a
  key file on that node and returns only the public keys.
- Behind a reverse proxy that adds a path prefix (for example
  `https://example.org/ae/api/v1`), the SDK signs the path in its `baseUrl`.
  The node accepts that when its operator sets `AE_API_PUBLIC_PATH_PREFIX`
  (see docs/running-a-node.md).

## License

The same license the parent project ships under.
