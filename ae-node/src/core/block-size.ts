// How big a block may be, and how big a message between nodes may be.
//
// Every block has to cross the network in one message: as a candidate
// (new_block) and again in catch-up sync replies. Peers drop any message over
// MAX_MESSAGE_BYTES (and the socket with it), so a block that does not fit
// cannot reach anyone, and a node that needs it to catch up never can.
// Nothing used to bound a block (pending payments are drained all at once,
// each carrying a post-quantum signature of several kilobytes), while inbound
// sockets dropped anything over 8 MiB and outbound ones allowed 100 MiB.
//
// Three numbers, each with room under the next:
//
//   BLOCK_BUILD_BUDGET_BYTES  6 MiB   what a proposer fills a block to.
//   MAX_BLOCK_BYTES           8 MiB   consensus rule: validators vote NIL on a
//                                     bigger block (checkBlockContentIntegrity).
//                                     The 2 MiB gap absorbs differences in how
//                                     a block is measured on different paths.
//   MAX_MESSAGE_BYTES        16 MiB   every socket, both directions. A block at
//                                     the limit plus its parent certificate,
//                                     the parent validator snapshot and its own
//                                     certificate (a sync reply carries all
//                                     three) fits with room for thousands of
//                                     validators.

/** Largest WebSocket message any node sends or accepts, on inbound and outbound sockets alike. */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Largest valid block, measured by blockContentBytes. A consensus rule. */
export const MAX_BLOCK_BYTES = 8 * 1024 * 1024;

/** What a proposer fills a block to (BftBlockProducer). Below MAX_BLOCK_BYTES on purpose. */
export const BLOCK_BUILD_BUDGET_BYTES = 6 * 1024 * 1024;

/**
 * Fields a gossiped or synced block carries that are proofs about other
 * blocks, or gossip bookkeeping, not part of the block: the parent's commit
 * certificate and validator snapshot, the block's own certificate (sync), the
 * proposal round tag, and the per-table state digests (diagnostics). They
 * scale with the validator set, not with what the block holds, and the
 * message limit leaves room for them separately.
 */
const NOT_BLOCK_CONTENT = new Set([
  'parentCertificate',
  'parentValidatorSnapshot',
  'commitCertificate',
  'proposalRound',
  'parentStateTables',
]);

const replacer = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);

/** UTF-8 bytes of `v` as JSON (bigints as strings, as they travel). */
export function jsonBytes(v: unknown): number {
  const s = JSON.stringify(v, replacer);
  return s === undefined ? 0 : Buffer.byteLength(s, 'utf8');
}

/**
 * The size of a block for MAX_BLOCK_BYTES: its JSON without the fields in
 * NOT_BLOCK_CONTENT. Key order does not change it, so every node measuring
 * the same copy gets the same number.
 */
export function blockContentBytes(payload: unknown): number {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return jsonBytes(payload);
  return jsonBytes(payload) - excludedBytes(payload as Record<string, unknown>);
}

function excludedBytes(p: Record<string, unknown>): number {
  let n = 0;
  for (const k of NOT_BLOCK_CONTENT) {
    if (p[k] === undefined) continue;
    // "key":value plus the comma that separated it.
    n += jsonBytes(k) + 1 + jsonBytes(p[k]) + 1;
  }
  return n;
}

/**
 * A running byte allowance for building one block. Each lane takes the
 * longest prefix of its queue that fits; what does not fit stays queued for a
 * later block (every lane's queue is read, not emptied, when a block is
 * built). A prefix keeps every lane's ordering rules: payments are chosen so
 * each applies after the ones before it.
 */
export class BlockByteBudget {
  private left: number;

  constructor(bytes: number) {
    this.left = bytes;
  }

  remaining(): number {
    return this.left;
  }

  /**
   * The longest prefix of `items` that fits, leaving `reserve` bytes for
   * lanes taken later. `cost` is an item's share of the block (default: its
   * JSON plus a separator).
   */
  fit<T>(items: T[], opts: { reserve?: number; cost?: (item: T) => number } = {}): T[] {
    const cost = opts.cost ?? ((item: T) => jsonBytes(item) + 1);
    const allowance = this.left - (opts.reserve ?? 0);
    let used = 0;
    let n = 0;
    for (const item of items) {
      const c = cost(item);
      if (used + c > allowance) break;
      used += c;
      n++;
    }
    this.left -= used;
    return n === items.length ? items : items.slice(0, n);
  }
}
