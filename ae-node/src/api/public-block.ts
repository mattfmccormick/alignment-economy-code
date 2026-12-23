// What the public API (and the WebSocket block event) may show about a block.
//
// Blocks carry signed operation lanes, and one of them, tagging, says which
// products and spaces a person used on a day and for how many minutes: where
// they were. Every node needs those entries to compute point flows, so they
// stay in the block (see the privacy note in tagging/tagging-operation.ts), but
// the public endpoints do not hand them out. Raw block rows lose every lane
// column and get per-lane counts instead; the readable contents view lists the
// non-tag operations by type and signer and reduces tags to counts.
//
// Honest limit: peer sync still ships full blocks, so anyone who runs a node
// can read every tag. This stops the one-call public lookup, not a node
// operator. Full privacy needs the planned privacy layer.

/** The JSON lane columns of a blocks row, and the payload field each mirrors. */
const LANE_COLUMNS = [
  ['account_registrations', 'accountRegistrations'],
  ['validator_changes', 'validatorChanges'],
  ['vouch_operations', 'vouchOperations'],
  ['miner_operations', 'minerOperations'],
  ['panel_operations', 'panelOperations'],
  ['tagging_operations', 'taggingOperations'],
  ['court_operations', 'courtOperations'],
  ['standing_operations', 'standingOperations'],
  ['human_operations', 'humanOperations'],
] as const;

type LaneColumn = (typeof LANE_COLUMNS)[number][0];

function parseList(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (typeof json !== 'string' || json === '') return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Per-lane operation counts for a raw blocks row. */
export function operationCounts(row: Record<string, unknown>): Record<LaneColumn, number> {
  const out = {} as Record<LaneColumn, number>;
  for (const [col] of LANE_COLUMNS) out[col] = parseList(row[col]).length;
  return out;
}

/**
 * A blocks row as the public may see it: every header field, no lane
 * contents, plus `operation_counts`. Used by GET /network/blocks and
 * GET /network/blocks/:number.
 */
export function publicBlockRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const [col] of LANE_COLUMNS) delete out[col];
  out.operation_counts = operationCounts(row);
  return out;
}

/** How many of each tagging operation a lane carried. Entries are never shown. */
export interface TagActivityCounts {
  productRegistrations: number;
  spaceRegistrations: number;
  supportiveSubmissions: number;
  ambientSubmissions: number;
}

export function tagActivityCounts(json: unknown): TagActivityCounts {
  const counts: TagActivityCounts = {
    productRegistrations: 0,
    spaceRegistrations: 0,
    supportiveSubmissions: 0,
    ambientSubmissions: 0,
  };
  for (const raw of parseList(json)) {
    const type = (raw as { type?: unknown } | null)?.type;
    if (type === 'product_register') counts.productRegistrations++;
    else if (type === 'space_register') counts.spaceRegistrations++;
    else if (type === 'supportive_tag_submit') counts.supportiveSubmissions++;
    else if (type === 'ambient_tag_submit') counts.ambientSubmissions++;
  }
  return counts;
}

/**
 * The WebSocket `block:new` event, which goes to every connected client, signed
 * in or not. The commit path emits the full block (and the gossip path the full
 * payload, transactions and tag entries included); this keeps only the header
 * and the counts.
 */
export function publicBlockEvent(data: unknown): Record<string, unknown> {
  const b = (data ?? {}) as Record<string, unknown>;
  const pick = (k: string) => (b[k] === undefined ? null : b[k]);
  const counts: Record<string, number> = {};
  for (const [col, field] of LANE_COLUMNS) {
    counts[col] = parseList(b[field] ?? b[col]).length;
  }
  return {
    number: pick('number'),
    day: pick('day'),
    timestamp: pick('timestamp'),
    hash: pick('hash'),
    previousHash: b.previousHash ?? b.previous_hash ?? null,
    transactionCount: b.transactionCount ?? b.transaction_count ?? null,
    operationCounts: counts,
  };
}
