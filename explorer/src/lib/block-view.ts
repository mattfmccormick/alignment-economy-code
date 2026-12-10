// What the explorer shows about a block beyond its header: who signed it and
// what else it carried. Kept apart from the page so it has no runtime imports.

import type { Block } from '@alignmenteconomy/sdk';

/**
 * The block row as GET /network/blocks/:number returns it (ae-node
 * src/api/public-block.ts). The signed operation lanes come as per-lane counts
 * in `operation_counts`, never as contents: the tagging lane says where people
 * were. The double-sign evidence and setting-change lanes are not in those
 * counts; they come as their raw JSON columns. Older nodes omit
 * `operation_counts`.
 */
export type PublicBlock = Block & {
  operation_counts?: Record<string, number>;
  evidence?: string | null;
  param_changes?: string | null;
};

/**
 * Every lane a block can carry besides payments, in the order a block applies
 * them (ae-node BftBlockProducer and core/consensus/apply-operations.ts; new
 * accounts apply before the payments, setting changes last).
 */
const LANES: Array<{ key: string; label: string; from: 'counts' | 'column' }> = [
  { key: 'account_registrations', label: 'New accounts', from: 'counts' },
  { key: 'evidence', label: 'Double-sign evidence', from: 'column' },
  { key: 'court_operations', label: 'Court actions', from: 'counts' },
  { key: 'validator_changes', label: 'Validator changes', from: 'counts' },
  { key: 'vouch_operations', label: 'Vouches', from: 'counts' },
  { key: 'miner_operations', label: 'Miner sign-ups and exits', from: 'counts' },
  { key: 'panel_operations', label: 'Verification requests and scores', from: 'counts' },
  { key: 'tagging_operations', label: 'Tag updates (count only, entries are private)', from: 'counts' },
  { key: 'param_changes', label: 'Network setting changes', from: 'column' },
];

/**
 * How many validators signed this block, read from the commit certificate the
 * node stores with it. Every block after genesis has one, block 1 included.
 * A node first stores the copy it built from the votes it received; the next
 * block seals the agreed copy into its own hash, and the node then keeps that
 * one. So the newest block's count can still change by a signer or two.
 */
export function signers(block: Pick<Block, 'number' | 'commit_certificate'>, head: number | null): string {
  if (block.number === 0) return 'Nobody: the genesis block comes from the genesis file every node starts from';
  const cert = block.commit_certificate;
  if (!cert) return 'No certificate stored on this node';
  try {
    const parsed = JSON.parse(cert) as { precommits?: Array<{ validatorAccountId?: string }> };
    const n = parsed.precommits?.length ?? 0;
    const count = `${n} validator${n === 1 ? '' : 's'}`;
    return head !== null && block.number >= head ? `${count} (this node's copy until the next block seals the final list)` : count;
  } catch {
    return 'Unreadable certificate';
  }
}

/** Items in a JSON list column, 0 when empty or unreadable. */
function listLength(json: string | null | undefined): number {
  if (!json) return 0;
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.length : 0;
  } catch {
    return 0;
  }
}

/** Count per lane, or null when this node does not report lane counts (an older node). */
export function laneCounts(block: PublicBlock): Array<{ label: string; count: number | null }> {
  const counts = block.operation_counts;
  return LANES.map(({ key, label, from }) => {
    if (from === 'column') return { label, count: listLength(block[key as 'evidence' | 'param_changes']) };
    return { label, count: counts ? (counts[key] ?? 0) : null };
  });
}
