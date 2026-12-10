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
//
// A candidate block (new_block) has its own, lower cap,
// MAX_NEW_BLOCK_MESSAGE_BYTES (9 MiB): besides the block it carries only the
// parent certificate.

/** Largest WebSocket message any node sends or accepts, on inbound and outbound sockets alike. */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Largest valid block, measured by blockContentBytes. A consensus rule. */
export const MAX_BLOCK_BYTES = 8 * 1024 * 1024;

/** What a proposer fills a block to (BftBlockProducer). Below MAX_BLOCK_BYTES on purpose. */
export const BLOCK_BUILD_BUDGET_BYTES = 6 * 1024 * 1024;

/**
 * Largest candidate-block message (new_block) a node accepts or passes on:
 * the block's content (MAX_BLOCK_BYTES) plus 1 MiB for what rides outside it.
 * That is the parent certificate (at most MAX_CERT_PRECOMMITS precommits,
 * about 530 KB at the limit with the longest account ids), the per-table
 * state digests (a few KB), the round tag and the message envelope;
 * tests/block-gossip-padding.test.ts measures the worst case. A candidate
 * carries nothing else: the parent validator snapshot and the block's own
 * certificate are for catch-up sync, and gossip strips them
 * (withoutUnreadBlockFields below).
 *
 * Before this cap a candidate could be as large as MAX_MESSAGE_BYTES, and the
 * fields outside MAX_BLOCK_BYTES were not checked, so anyone could pad a real
 * block (same hash, valid contents) to 16 MiB. The padded copy had a
 * different content digest; a node that saw it first kept it (first copy
 * wins) and passed the padded copy on.
 */
export const MAX_NEW_BLOCK_MESSAGE_BYTES = MAX_BLOCK_BYTES + 1024 * 1024;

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

// How each of those is kept from padding a gossiped copy of a real block: the
// parent certificate must be the one sealed into the hash
// (checkParentCertificateSeal); the per-table digests must hash to the
// parentStateRoot the hash commits to (checkBlockContentIntegrity); the other
// three are dropped from gossip (withoutUnreadBlockFields); and the whole
// message is capped (MAX_NEW_BLOCK_MESSAGE_BYTES).

/**
 * A gossiped candidate block without the fields no receiver reads on the
 * live path: the parent validator snapshot (never trusted: the parent
 * certificate is checked against this node's own snapshot) and the block's
 * own commit certificate (catch-up sync only). A round tag that is not a
 * whole number is dropped too (blockDedupKey ignores one anyway). These
 * fields ride outside the block hash and outside MAX_BLOCK_BYTES and nothing
 * checked them, so anyone could pad a real block with them; the padded copy
 * had its own content digest and was kept and passed on by every node that
 * saw it first. peer.ts applies this before it digests, hands on or relays a
 * candidate. Returns `data` itself when there is nothing to drop.
 */
export function withoutUnreadBlockFields(data: unknown): unknown {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const d = data as Record<string, unknown>;
  const r = d.proposalRound;
  const badRound = r !== undefined && !(typeof r === 'number' && Number.isSafeInteger(r) && r >= 0);
  if (d.parentValidatorSnapshot === undefined && d.commitCertificate === undefined && !badRound) return data;
  const copy: Record<string, unknown> = { ...d };
  delete copy.parentValidatorSnapshot;
  delete copy.commitCertificate;
  if (badRound) delete copy.proposalRound;
  return copy;
}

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
