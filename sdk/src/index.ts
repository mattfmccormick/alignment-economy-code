// @alignmenteconomy/sdk public surface.
//
// Two layers consumers usually want:
//   - `AlignmentEconomyClient` for HTTP calls against ae-node
//   - `mnemonicToKeypair` / `signTransaction` / `signRequest` for client-side
//     custody so the private key never touches a server
//
// Example:
//
//   import { AlignmentEconomyClient, mnemonicToKeypair, signTransaction } from '@alignmenteconomy/sdk';
//
//   const client = new AlignmentEconomyClient({ baseUrl: 'http://localhost:3000/api/v1' });
//   const { publicKey, privateKey } = mnemonicToKeypair('twelve word recovery phrase ...');
//   const me = await client.getAccount('<accountId>');
//
//   const { timestamp, signature } = signTransaction({
//     from: me.id,
//     to: '<recipient-id>',
//     amountBaseUnits: 100_00000000n, // 100.00 points (PRECISION = 10^8)
//     pointType: 'earned',
//     privateKey,
//     networkId: await client.getNetworkId(),
//   });
//   await client.submitTransaction({
//     accountId: me.id,
//     timestamp,
//     signature,
//     payload: { to: '<recipient-id>', amount: '10000000000', pointType: 'earned',
//                isInPerson: false, recipientIsHuman: false, memo: '' },
//   });

export { AlignmentEconomyClient, SDKError, signTransaction } from './client.js';
export type { ClientOptions } from './client.js';

export { PlatformClient, PlatformError } from './platform.js';
export type { PlatformClientOptions, PlatformSession, SignupArgs } from './platform.js';

export {
  generateKeyPair,
  deriveAccountId,
  signPayload,
  verifyPayload,
  newMnemonic,
  isValidMnemonic,
  mnemonicToKeypair,
  hexToBytes,
  bytesToHex,
} from './crypto.js';
export type { KeyPair } from './crypto.js';

export {
  REQUEST_SIGNATURE_PREFIX,
  SUBSCRIBE_SIGNATURE_PREFIX,
  TRANSACTION_SIGNATURE_PREFIX,
  canonicalJson,
  randomNonce,
  requestSigningString,
  signRequest,
  subscribeSigningString,
  signSubscribe,
  transactionSigningString,
  signTransactionPayload,
  verifyTransactionPayload,
  signVouchCreate,
} from './signing.js';
export type {
  RequestSigningInput,
  SubscribeSigningInput,
  TransactionSigningPayload,
  VouchCreateOperation,
} from './signing.js';

export type {
  Account,
  AccountType,
  ApiResponse,
  Block,
  CaseLevel,
  CaseStatus,
  CaseType,
  CourtCase,
  MinerStatus,
  NetworkStatus,
  PointType,
  Product,
  Space,
  Transaction,
  TransactionPayload,
  Verdict,
  Vouch,
  VouchesForAccount,
} from './types.js';
