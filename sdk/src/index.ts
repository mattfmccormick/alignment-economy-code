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
//   // A new account: proof of work + signature here, then a block adds it.
//   const { accountId } = await client.createAccount('individual', publicKey, privateKey);
//   const me = await client.waitForAccount(accountId);
//
//   const { timestamp, signature } = signTransaction({
//     from: me.id,
//     to: '<recipient-id>',
//     amountBaseUnits: 100_00000000n, // 100.00 points (PRECISION = 10^8)
//     pointType: 'earned',
//     privateKey,
//     domain: await client.getChainDomain(),
//   });
//   await client.submitTransaction({
//     accountId: me.id,
//     timestamp,
//     signature,
//     payload: { to: '<recipient-id>', amount: '10000000000', pointType: 'earned',
//                isInPerson: false, recipientIsHuman: false, memo: '' },
//   });

export { AlignmentEconomyClient, SDKError, signTransaction, CHAIN_CACHE_MS } from './client.js';
export type { ClientOptions, CreateAccountResult } from './client.js';

export {
  ACCOUNT_REGISTRATION_SIGNATURE_PREFIX,
  ACCOUNT_REGISTRATION_POW_PREFIX,
  DEFAULT_REGISTRATION_POW_BITS,
  accountRegistrationSigningString,
  findRegistrationNonce,
  leadingZeroBits,
  registrationPowZeroBits,
  registrationSignatureHash,
  signAccountRegistration,
} from './registration.js';
export type { AccountRegistration, RegistrationProgress } from './registration.js';
export { normalizeInviteCode, inviteKeyOf, inviteIdOf, inviteIdOfCode, signInviteUse, signInviteCreate } from './invites.js';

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
  CHAIN_OP_SIGNING_PREFIX,
  chainOpSigningString,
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
  ChainDomain,
} from './signing.js';

export type {
  Account,
  AccountType,
  ApiResponse,
  Block,
  CaseStatus,
  CaseType,
  CourtArgument,
  CourtCase,
  CourtCaseDetail,
  CourtJurySeat,
  JuryAssignment,
  MyCourtCase,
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
