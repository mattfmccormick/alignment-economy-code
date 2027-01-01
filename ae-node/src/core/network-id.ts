// Which network this database belongs to (the genesis spec's `networkId`).
//
// Signed messages fold this in so a signature made for one network cannot be
// replayed on another: a testnet payment must not be valid on mainnet just
// because the same key signed it. Every signer (wallet, miner, scripts) reads
// the id from GET /api/v1/status and every verifier reads it from here.
//
// Verifiers read it from memory (per database handle, set at boot). A running
// node also writes it into the database the first time it starts
// (bindNetworkId), so a later restart without the genesis spec cannot quietly
// verify against a different id and fail every signature. A database that was
// never told its network (unit tests, hand-built apps) reports
// DEFAULT_NETWORK_ID.

import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_NETWORK_ID = 'ae-local';

// Same rule as genesis-config.ts NETWORK_ID_REGEX (kept local to avoid an
// import cycle through the genesis loader).
const NETWORK_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

const ids = new WeakMap<DatabaseSync, string>();

export function setNetworkId(db: DatabaseSync, networkId: string): void {
  if (typeof networkId !== 'string' || !NETWORK_ID_RE.test(networkId)) {
    throw new Error(`Invalid networkId ${JSON.stringify(networkId)}`);
  }
  ids.set(db, networkId);
}

export function getNetworkId(db: DatabaseSync): string {
  return ids.get(db) ?? DEFAULT_NETWORK_ID;
}

/** The network id this database was bound to on an earlier boot, if any. */
export function readStoredNetworkId(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT value FROM chain_meta WHERE key = 'network_id'").get() as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

/**
 * Bind this database to a network for good, then use that id for verifying.
 *
 * Refuses to start (throws, with what to do) when:
 *   - the database was bound to a different network on an earlier boot; or
 *   - it was never bound but already holds blocks after genesis. It was made by
 *     an older version: its payments use the signature format from before
 *     payment signatures named their network, and its history was built under
 *     older consensus rules (block hashes, validator rules) that this version
 *     would replay differently. The only fix is a fresh database (and, for a
 *     multi-computer network, a fresh genesis); or
 *   - it holds only block 0, but an older version set it up (it stamped
 *     older rules, or a network id with no rules). That version wrote the
 *     genesis state its own way, and the first block would split it from the
 *     network. Fix: a fresh database from the same genesis file.
 * Refusing at boot, with a plain message, beats a node that starts and then
 * fails on the first old block it has to check.
 */
export function bindNetworkId(db: DatabaseSync, networkId: string): void {
  if (typeof networkId !== 'string' || !NETWORK_ID_RE.test(networkId)) {
    throw new Error(`Invalid networkId ${JSON.stringify(networkId)}`);
  }
  const stored = readStoredNetworkId(db);
  if (stored !== null && stored !== networkId) {
    throw new Error(
      `This database belongs to network "${stored}", but the node was started for network ` +
        `"${networkId}". Point the node at the right genesis file, or use a different database.`,
    );
  }
  const storedRules = (
    db.prepare("SELECT value FROM chain_meta WHERE key = 'chain_rules'").get() as { value: string } | undefined
  )?.value;
  if (!carriesOn(storedRules)) {
    const history = db.prepare('SELECT 1 AS x FROM blocks WHERE number > 0 LIMIT 1').get();
    if (history) {
      throw new Error(
        'This database was made by an older version of the node: its blocks follow older ' +
          'consensus rules (and, before December 2026, an older payment signature format), so ' +
          'this version would replay them differently. This chain cannot be synced or continued. ' +
          'Stop the node, delete the database file (and its -wal/-shm files) and start fresh. ' +
          'For a multi-computer network, every node needs a fresh database and a new genesis.',
      );
    }
    // Only block 0, but set up by an older version: one that booted on it
    // stamped its own rules (or, before rules were stamped, the network id).
    // Its genesis state was written by that version's code (before December
    // 2026, object-valued settings were stored as uncanonical JSON), so its
    // state fingerprint would differ from every up-to-date node's at block 1
    // and it would split from them. Stamping it as current hid that. A genesis
    // this version has just written has neither stamp yet.
    const genesisOnly = db.prepare('SELECT 1 AS x FROM blocks WHERE number = 0').get();
    if (genesisOnly && (storedRules !== undefined || stored !== null)) {
      throw new Error(
        `This database was set up by an older version of the node (chain rules ${storedRules ?? 'unrecorded'}; ` +
          `this version uses ${CHAIN_RULES_VERSION}). Its starting state was written the old way, so its first ` +
          'block would not match the rest of the network. It has no blocks yet, so nothing is lost: stop the node, ' +
          'delete the database file (and its -wal/-shm files) and start again from your network\'s genesis file. ' +
          'Every node of the network needs this version; if this version refuses the genesis file, the network ' +
          'needs a fresh genesis.',
      );
    }
  }
  if (storedRules !== CHAIN_RULES_VERSION) {
    db.prepare(
      `INSERT INTO chain_meta (key, value) VALUES ('chain_rules', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(CHAIN_RULES_VERSION);
  }
  if (stored === null) {
    db.prepare("INSERT INTO chain_meta (key, value) VALUES ('network_id', ?)").run(networkId);
  }
  setNetworkId(db, networkId);
}

/**
 * Which consensus rules this database's blocks were built under. Bump it in
 * any change that makes an existing chain replay differently (block hash
 * contents, what applies or skips), so an old database is refused at boot
 * instead of failing in confusing ways later. Refused only when the database
 * already has blocks past genesis; an empty one is simply stamped.
 */
// 2026-12-09.2: miner tiers dropped the uptime rule (a day boundary now promotes
// miners an older node would have left at Tier 1, which changes the fee split).
// 2026-12-09.3: accounts exist only from committed blocks. A registration now
// carries proof of work and the account key's signature (new block-hash bytes),
// a block holds at most accounts.max_registrations_per_block, and joinedDay
// comes from the chain instead of the submitter.
// Also 2026-12-09.3 (merged, a chain never ran the parts apart): panel_create commits to evidence (file hashes + host URL, new
// signed bytes), panel_withdraw exists, no score counts after a panel's deadline
// and expired panels close; panel and tagging ops with unsigned extra fields are
// refused in block validation.
// Also 2026-12-09.3 (merged): protocol params come from genesis and change only through an
// approved block lane; double-sign evidence rides blocks and slashes, removes
// and jails the signer; offline removal jails too. Both new lanes are folded
// into the block hash, and the genesis block now commits to the genesis file.
// 2026-12-09.4 (governance and punishment fixes): a departed validator's stake
// stays locked and slashable for the evidence window (validator_unbonding) and
// evidence slashes it; param approvals sign the genesis hash, the previous value
// and an expiry height (new block-hash bytes), and need more than 2/3 by count
// AND by stake of the parent block's validator set; every governable param has
// bounds or a shape check; validators need consensus.validator_min_percent_human;
// a genesis file carries and hashes the full param map.
// 2026-12-09.5: every vouch, miner, panel and tagging op, and every account
// registration, is signed over the network id AND the genesis hash
// (core/chain-domain.ts), and the ids derived from them fold in both. The
// registration proof of work covers the signature and rises in a busy hour.
// Panel ops meet the full lane rules at apply (individuals only, one open
// review, a day's validity, no file from another account's completed review,
// at most 10 new requests a block), so an older node would apply blocks
// differently.
// 2026-12-09.6: the state root is enforced. Each block carries the root of the
// state after its parent (new block-hash bytes), covering every consensus table
// (core/state-root.ts v3); validators vote NIL and syncing nodes refuse a block
// whose root differs from their own. Genesis stamps the cycle phase with the
// genesis timestamp instead of the local clock.
// 2026-12-09.7: consensus signatures name their chain. Votes and proposals sign
// over the network id and the genesis block hash (new signed bytes), commit
// certificates hash canonically (typed JSON, strict shape: new
// prevCommitCertHash bytes), and votes, proposals and certificates with loose
// field types are refused.
// 2026-12-09.8: the court runs on chain. Court operations ride a new block lane
// (folded into the block hash after the state root, tagged "|co:", signed over
// the chain domain of core/chain-domain.ts, with a day's validity), deadlines
// run from block timestamps, juries are drawn from a later block's hash, votes
// are sealed then revealed, and one settlement moves every point of a case. A
// defendant's savings are frozen from the filing block on. The court tables
// join the state root (core/state-root.ts).
// 2026-12-09.9 (lanes, second pass): a validator seat records the height it was
// bonded at (validators.bonded_height, carried into validator_unbonding), and
// double-sign evidence slashes only stake whose seat covered the offense height,
// so stake bonded after the offense is safe; a seat slashed once (the last
// validator, who keeps its seat) is never slashed again, and its stake unbonds
// as 'slashed'. Both columns join the state root. A panel whose scores reach a
// median above zero but names a file another account's completed panel already
// used closes as 'refused' and leaves percentHuman alone. A panel_create from
// an account that withdrew a review in the last hour (block time) is skipped.
// Slash records log as 'slash_to_fee_pool' instead of 'court_burn'.
// 2026-12-09.10 (recovery review): payments (ae-tx-v3) and validator intents
// carried in blocks sign the genesis block hash as well as the network id (new
// signed bytes), and so do signed API requests and subscribes. Every signature
// and public key is accepted only as lower-case hex of exactly its length
// (core/hex.ts), so a block carrying a respelled copy is refused. Protocol
// params are stored as canonical JSON (object keys sorted), which changes the
// stored text, and so the state root, of object-valued params such as the
// verification policy. A continuation genesis starts with an empty list of
// punished double-signs (applied_evidence).
// 2026-12-09.11 (court, second pass): a post's files are stored canonically
// and the state root hashes a digest of each post (court_arguments.content_hash)
// instead of its text; posts of cases closed 90 days ago leave state. A court
// lane over 2,000,000 bytes, control characters in court text, and one op twice
// under two signature spellings are refused. A filing needs 3 possible jurors
// and the counterpart of a duplicate case must have joined before the
// defendant; jury conflicts are the vouches active at filing
// (court_case_conflicts); the pool is fixed when a case moves to trial
// (court_jury_pool) and the seed adds the seed block's sealed certificate, drawn
// at seed + 2, at most 10 draws a block. A dismissal costs the challenger the
// minimum stake and starts the refile cooldown; protection after an innocent
// verdict is court.protection_window_days against the same challenger and
// court.protection_window_others_days against others. A frozen challenger
// cannot withdraw, and payouts from their stakes wait in court_deferred_payouts.
// A guilty last validator keeps its bonded stake. A party may post 50,000
// characters per case. Four unread court settings are gone.
// 2026-12-09.12: blocks have a size limit. Validators vote NIL on a block over
// MAX_BLOCK_BYTES (core/block-size.ts), so every block fits in one message on
// every socket; proposers fill blocks to a smaller budget, lane by lane.
// 2026-12-09.14 (wave 5 leftovers; .13 is the court re-fix): Ed25519 votes,
// proposals, certificates, VRF proofs and node messages verify under strict
// RFC 8032 rules (core/ed25519-strict.ts: no non-canonical encodings, no
// small-order keys), where @noble's default (ZIP-215) accepted some forgeries
// for a crafted key. A block whose parentStateTables are not exactly the
// per-table digests behind its parentStateRoot is refused. A gossiped proposal
// or vote with a field of the wrong type, upper-case hex, or a field nobody
// signs is refused before its signature is checked, and verifyProposal refuses
// a malformed proposal outright. Validator registration (API,
// on-chain lane, genesis) and a continuation's validator list take only
// lower-case hex keys.
// 2026-12-09.15 (court, third pass; planned as .13, numbered after .14 so the
// newest is the highest): every block after genesis names its
// proposer and carries its ECVRF proof (RFC 9381, edwards25519-SHA512-TAI) over
// the parent's seed, both folded into the block hash (schema v34 columns
// blocks.proposer_id and vrf_proof). Validators vote NIL on a block without a
// proof that verifies against the proposer's registered VRF key, or naming a
// proposer not scheduled for the current round or an earlier one; catch-up
// sync (and a continuation's block H) refuses one. VRF public keys must be
// valid, torsion-free, non-small-order points at registration, genesis and
// continuation. The proof's output is the block's seed: proposers are drawn
// from the parent's seed instead of its hash, out of a roster fixed per
// 16-block epoch from the set two epochs back (proposer_rosters, consensus
// state; a drawn validator no longer active means an immediate NIL round; from
// round 8 of a height the draw is from the live active set), and the miner
// lottery is seeded by the parent's seed too. The jury seed hashes the outputs
// of the 16 blocks after the move (ae.court.jury.v4), drawn the block after
// them. Court: only vouches FOR a party, and the reviewers of the panel that
// set the defendant's score, exclude jurors, both recorded at filing; a
// frozen account cannot open a review panel and its open panel takes no more
// scores; each miner has one juror escrow (court_juror_escrow), locked when it
// first enters a pool and shared by all its pools and seats, a seat it does not
// cover sits short (no share; losing, it forfeits from escrow then earned);
// frozen miners stay in pools and what a frozen juror forfeits goes to the fee
// pool; a
// guilty verdict zeroes the defendant's stakes in its other open cases, no
// court take reaches below the bond of a convicted validator waiting for
// removal, and a closed account cannot vote; dismissal and withdrawal fees go
// to the fee pool; held payouts are rebased and paid to their recipient
// before a guilty holder's stake is taken; a convicted validator leaves
// (stake taken) once at least three others remain and the others still make
// a quorum (court_validator_removals), and cannot deregister first. Pool ops
// are capped at 20 a block, trial moves at 10; post lengths are stored
// (court_arguments.text_chars).
// 2026-12-09.16 (court and proposers, fourth pass): a roster entry records
// its seat's VRF and node keys, and a seat whose live keys differ (it left and
// came back with new ones) has no proposer from that roster: re-keying in
// block h-1 cannot change who can prove block h. A block carries the round it
// was first proposed in (blocks.proposer_round, in the hash) and must name the
// proposer scheduled for exactly that round, no later than the current one;
// only a block first proposed in round 0 leaves its VRF output as seed, any
// later round leaves sha256('ae-block-seed-neutral-v1|h|seed(h-1)') and
// carries that parent seed (blocks.parent_seed, in the hash). Proposer weights
// read jury accuracy only (miner_jury_service), never the legacy
// miner_verification_assignments table, which the state root leaves out.
// Court: every open seat needs a juror stake behind it, locked from earned at
// the draw as far as earned goes; a losing seat's forfeit not covered by
// escrow and earned becomes a debt (court_juror_escrow.owed), paid into the
// fee pool first out of anything the miner receives, and while seats lack
// backing or a debt is owed the miner's savings cannot leave it; a vouch
// withdrawal that lowers a miner's score while a case is open is remembered
// (court_score_drops), and pools of cases filed before it count the old score.
// Schema v34 also drops v33's court_jury_pool.stake. (Never shipped: .17
// replaces its debt, savings hold and score drops.)
// 2026-12-09.17 (court and proposers, fifth pass): the block VRF input names
// the round the block was first proposed in (ae-block-vrf-v2|domain|h|round|
// seed(h-1)), so a proof made for a later round cannot back a round-0 claim.
// Court: no juror debt and no savings hold for juror seats. Each seat records
// its own backing as its stake (court_jurors.stake): what of the escrow the
// miner's other open seats do not hold, topped up from earned at the draw as
// far as earned goes, at most one juror stake; a seat backed by less sits
// short and, losing, forfeits exactly its backing (court_juror_escrow has no
// owed column, and no block sweeps shortfalls). A case's pool counts a miner
// whose score was at the minimum at the filing: every score change on chain
// (vouch withdrawal, review panel verdict) while a case is open records the
// score before the account's first change in that block
// (court_score_history, replacing court_score_drops).
// 2026-12-09.18 (court, final pass): whenever a seat closes or a pool
// membership ends, a juror escrow gives back what it holds beyond the backing
// of the miner's open seats (or one juror stake while it is in a pending
// pool), not only once the miner needs nothing.
// 2026-12-14.1 (every miner's computer keeps the record): validators are the
// computers of miners, without stake (core/consensus/seats.ts). The
// validatorChanges lane carries enroll (the account's and the computer's
// signatures), on and off (the computer's, naming a recent block) in place of
// register and deregister. Last of a block's operations, settleSeats decides who
// votes: all that are on duty from three up, one of two (the other stands by),
// and the last one never leaves; who signed nothing for max(30, 10 x voters)
// blocks is off. It takes 90% human to come on duty the first time and 50% to
// stay, or to come back within 259,200 blocks. At most 10 enrollments a block,
// by miners only. Vouching takes a percent-human score of 50. A block takes floor((n + floor((n-1)/3))/2) + 1 votes of n
// (was floor(2n/3) + 1). No validator stake, unbonding, offline removal or
// slashing of points: signing twice keeps the account off duty for
// consensus.jail_blocks (259,200). Founders are miners from block 1. A proposer
// weighs its jury accuracy only, and rounds after round 0 draw from the live set
// (was: from round 8). Settings change with more than two thirds, by head, of
// the people on duty in the last 259,200 blocks. Convicted validators have no
// lane of their own any more: a closed account's computer is unfit for duty. A
// jury waits for 16 blocks first proposed in round 0 (160 blocks at most): the
// seeds other blocks leave can be computed by anyone.
// 2026-12-20.1 (standing orders): a new lane and a new table, both in the hashes
// only once used (core/standing-order.ts). Every chain of 2026-12-14.1 replays
// exactly as it was, so such a database carries on and no network starts over.
// 2026-12-21.1 (rule changes on a running chain, jurors who still take part): a
// block may carry the marker rulesUpgrade (core/rules-upgrade.ts), in its hash
// only when present, and from the block after the first one carrying
// '2026-12-21.1' a jury is drawn only from miners who did mining work in the
// last 30 days (the court, since closed). Table chain_upgrades is in the state root once
// it holds a row. Chains of 2026-12-14.1 and 2026-12-20.1 replay exactly as
// they were until their marker block.
// 2026-12-21.2 (fees to computers on duty): from the block after the first one
// carrying a marker of '2026-12-21.2' or later, a block's fees go only to
// miners whose computer is on duty (mining/rewards.ts). The white paper pays
// miners for running a node; until then any registered miner, with a computer
// or not, and even at 0% human (the first miners' start-up exemption), took a
// share. Chains of 2026-12-21.1 and older replay exactly as they were until
// that block; no new table or field.
// 2027-01-01.1 (the add chain, docs/add-chain-plan.md): a new network. Every
// account after the founders is added by an existing one through an invite;
// % human, reviews, vouches, the old court and the December 23 flags are gone;
// a flag goes up the chain to an established account; the adder of a fake pays
// in daily points, the finder is paid from a finder pot; computers that sign
// 99% of a day's blocks earn a node bonus and the drawing's tickets. Nothing
// older replays: a database from an older network is refused (db/schema.ts).
export const CHAIN_RULES_VERSION = '2027-01-01.1';

/** Older rules whose blocks this version replays to the last bit as they did. None: the add chain is a new network. */
const REPLAYED_UNCHANGED: readonly string[] = [];

/** Can this version carry on a chain built under `rules`? */
export function carriesOn(rules: string | undefined): boolean {
  return rules === CHAIN_RULES_VERSION || (rules !== undefined && REPLAYED_UNCHANGED.includes(rules));
}

/**
 * What this node tells others in its handshake, so that they know which rules
 * it follows (network/peer.ts). Versions before standing orders say '0.1.0'.
 */
export const NODE_VERSION = `0.2.0+rules.${CHAIN_RULES_VERSION}`;

/** Is a node that gave this version too old to follow a block that carries standing orders? */
export function isOutdatedVersion(version: string): boolean {
  const rules = /\+rules\.(\d{4}-\d\d-\d\d)\.(\d{1,4})$/.exec(version);
  if (!rules) return true;
  return rules[1] < '2026-12-20';
}
