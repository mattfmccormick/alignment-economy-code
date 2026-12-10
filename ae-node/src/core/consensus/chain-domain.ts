// The chain a consensus signature belongs to.
//
// Every vote and proposal signature folds in this chain's network id and its
// genesis block hash (canonicalVoteBytes / canonicalProposalBytes), and every
// verifier checks against the same value. A precommit signed on a testnet, or
// on this network before a fresh genesis, therefore never verifies here: it
// cannot be paired with a vote from this chain as double-sign evidence, and it
// cannot be counted in a certificate.
//
// Read from the node's own database, the same place the payment signatures
// get their network id (network-id.ts): the id bound at boot and block 0.

import type { DatabaseSync } from 'node:sqlite';
import { getNetworkId } from '../network-id.js';
import { blockStore } from '../block.js';

const genesisHashes = new WeakMap<DatabaseSync, string>();

/**
 * `<networkId>/<genesis block hash>` for this database. The genesis hash is
 * cached once block 0 exists (it never changes); before that the domain has
 * an empty genesis part, which no real chain's signatures match.
 */
export function chainDomainFor(db: DatabaseSync): string {
  let genesis = genesisHashes.get(db);
  if (genesis === undefined) {
    const block0 = blockStore(db).findByNumber(0);
    if (block0) {
      genesis = block0.hash;
      genesisHashes.set(db, genesis);
    }
  }
  return `${getNetworkId(db)}/${genesis ?? ''}`;
}
