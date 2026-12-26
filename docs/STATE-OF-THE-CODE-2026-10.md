# State of the code, October 12, 2026

## December 2026 update (December 10, extended December 11)

Everything below this section is the October review, kept as it was. Where it
disagrees with this section, this section and the code win. Each line here was
checked against the code on December 10, 2026 (chain rules `2026-12-09.12`,
schema 32).

**Every chain needs a fresh database and a new genesis.** A node refuses a
database whose blocks were built under older chain rules
(`CHAIN_RULES_VERSION` in `ae-node/src/core/network-id.ts`).

### December 11 additions (chain rules `2026-12-09.18`, schema 34)

Built December 10 and 11. Each change was adversarially reviewed, the
findings fixed, and the fixes reviewed again (the last small court pass was
checked by hand, not by a separate review). All tests green on `main`
(1,653 unit, all 28 e2e files one at a time, wallet, miner, SDK, custody
server).

- **Proposers are drawn by a verifiable random function.** Each block carries
  an ECVRF proof (RFC 9381, `core/consensus/ecvrf.ts`, `block-vrf.ts`) over
  the network, height, round and the previous seed. Proposers come from a
  roster fixed per 16-block epoch from state at least 17 blocks old, with the
  VRF and node keys stored in the roster (`proposer-roster.ts`); a seat whose
  live keys no longer match gets no proposer. From round 1 the draw uses the
  live validator set, so a stale roster cannot stall the chain. Only a block
  first proposed in round 0 leaves its VRF output as the next seed; any other
  block leaves a neutral seed. Juries are seeded from 16 VRF
  outputs (`JURY_SEED_BLOCKS`); blocks that leave a neutral seed do not count, and
  the draw waits up to 160 blocks for enough of the others.
- **A validator that cannot propose says so.** `/status` and the metrics show
  `canPropose`. A sole validator with no usable VRF key stops consensus only
  at the network head (never while catching up), and resumes on its own once
  a synced block clears the problem. A fail-stop (a certified block that will
  not apply, or a state-root mismatch) stays final.
- **Ed25519 verification is strict everywhere** (`core/ed25519-strict.ts`):
  canonical encodings only, small-order keys refused. Closes the "accepts
  non-canonical encodings" item below.
- **Signing record format 3** (`core/consensus/signer-state.ts`). Every vote
  is saved exactly one step past the last before it leaves the machine, and
  every start moves one round past the newest good copy, so a damaged,
  deleted, rolled-back or restored copy cannot cause a second vote.
- **Gossip is shape-checked before signature checks**; blocks are capped at
  8 MiB (6 MiB build budget) and every socket at 16 MiB
  (`core/block-size.ts`).
- **Court juror stakes.** One shared escrow per miner; each seat records its
  own backing at the draw, topped up from earned up to one juror stake. A seat
  backed below a full stake is "short": no share if it wins, and a loss
  forfeits only its backing. Whatever the escrow holds beyond what open seats
  and pending pools need goes back to earned whenever a seat closes or a pool
  membership ends. There is no juror debt and no savings freeze for jurors.
- **Court eligibility counts scores as they stood at filing**
  (`court_score_history`), so a score raised after a filing cannot be used to
  get onto that case's jury.
- **Convicted validators** are removed on chain once at least 3 active
  validators would remain and the parent block's signers still make a quorum
  (`court_validator_removals`); their bonded stake is protected from other
  court takes until then. Frozen forfeits go to the fee pool.

The open founder decisions, consolidated, are in `CLAUDE.md` under "Open
decisions". The list below ("Decisions for Matt, new since October") is kept for
history.

### What changed since October

Of the October cleanup list (section 3): items 1 to 14 and 16 are done; item
15 is done for the day boundary (no wipe-and-resync test was checked); item
17 is done for the evidence itself; items 18 and 19 are partly done; items 20
to 22 are still open.

- **One way to run a node.** The single-authority producer is gone (item 1).
  Every node runs BFT. A node with no genesis file makes and runs its own
  private one-validator chain (`node/solo-network.ts`); `npm run dev:solo`
  does the same with its own config and database. A config that asks for
  `authority` or `receipt` mode stops the node with a message.
- **Operation lanes never halt** (item 2). An operation that cannot apply is
  skipped the same way on every node (`core/consensus/apply-operations.ts`).
- **Accounts exist only on chain** (item 3). A new account is a signed
  registration (`ae-account-register-v2`, naming the network and genesis
  hash) with proof of work (`ae-account-pow-v2`, 20 bits by default, up to 8
  more in a busy hour), and the row appears when the block carrying it
  commits (`core/account-registration.ts`). Mint, rebase and tags only see
  committed accounts.
- **Tag payouts conserve points** (item 4).
- **Miner tiers come from the chain** (item 5). Heartbeats are gone. Tiers are
  set at the day boundary from block time (`mining/tiers.ts`).
- **Every signature names one chain** (items 6 and 9). Payments
  (`ae-tx-v3`), signed requests (`ae-request-v3`), the WebSocket subscribe
  (`ae-ws-subscribe-v3`), every chain operation (`ae-chain-op-v1`),
  registrations and inheritance claims (`ae-inheritance-claim-v2`) cover the
  network id and the genesis hash. Request nonces are stored in the node's
  database (`request_nonces`), so a restart no longer forgets them. Payments
  expire an hour after signing. The wallet and miner sign the WebSocket
  subscribe, and account events go only to a verified subscriber.
- **Sync trusts certificates, not peers** (item 7). Every synced block needs a
  commit certificate checked against the validators of its own height, so a
  new computer can join after every genesis validator has left
  (`tests/sync-after-genesis-left.e2e.ts`).
- **API exposure closed** (item 8). Local-only by default, CORS allow-list,
  owner-only private reads, no server-made private keys.
- **Every miner's computer keeps the record** (December 14, built to the white
  paper: validators by accuracy and taking part, not by capital; Tier 1 is anyone
  running a node). Registering as a miner signs up the computer it happens on. It
  goes on duty by itself when it is caught up and its owner is at least 90 percent
  human (50 to stay), and signs off when it is shut down. Vouching takes 50 percent
  too (the paper: "other verified humans"); before, a throwaway account could. No stake, no unbonding, no removal of
  offline validators: a silent computer is simply off duty after about 30 blocks and
  comes back by itself. A block takes `floor((n + floor((n-1)/3))/2) + 1` votes of
  `n`, so three computers survive losing any one. With exactly two on, one votes and
  the other stands by. Signing twice keeps a computer off duty for
  `consensus.jail_blocks` (about 30 days) and costs no points. Rules:
  `core/consensus/seats.ts`, `quorum.ts`, `validator-change.ts`; the node's part:
  `node/seat-duty.ts`. Limits: [running-a-node.md](running-a-node.md#who-keeps-the-record).
- **The state root covers every consensus table and is enforced** (item 11).
  Each block carries the root of the state it builds on, in its hash. A
  validator votes NIL on a block whose parent state it does not share; a node
  whose state differs from a committed block stops (fail-stop) and names the
  first table that differs. A chain that lost its quorum restarts from its
  last state with `npm run chain:export` (`docs/recover-a-stopped-chain.md`).
- **Settings live in the genesis file and change only on chain** (item 12).
  A change needs more than two thirds, by head, of the people whose computers
  kept the record in the last 30 days (`core/consensus/param-change.ts`), within
  bounds, and applies on every node at the same block.
- **Tests** (items 13 to 16). Receipt mode is gone, so every API test runs
  the production execution model. `npm test` runs the unit suite plus two
  multi-node smoke chains (`smoke-multiblock`, and `day-boundary`: two
  validators cross 08:59 UTC and a third node syncs across it). The
  12-minute simulation file is gone.
- **Verification reviewers see the evidence** (item 17). Applicants upload
  photos and video to their node; only fingerprints go on chain; miners the
  chain picks for the panel fetch the files while it is open. The files live
  in a separate evidence database with quotas, never in consensus
  (`verification/evidence-files.ts`). Not end-to-end encrypted: the node
  operator can read them.
- **Dead code** (items 18 and 19). `life-fingerprint/`, `smart-contracts.ts`,
  `mining/vrf.ts`, the mempool, the legacy panel create and score, and the
  duplicate schema initializers are deleted; the smart-contract tables are no
  longer created. The wallet's 12 locale files remain.
- **The court runs on chain** (section 4). Signed court operations ride their
  own block lane; juries are drawn from a later block's hash, one seat per
  verified human; votes are sealed, then revealed; one settlement after the
  appeal window. Court burns are true burns, logged `court_burn`. Open cases
  carry across a chain restart.
- **Signer guard.** A validator records what it last signed next to its key,
  on disk, before each vote leaves the machine, so a crash and restart cannot
  make it double-sign (`core/consensus/signer-state.ts`).
- **A paused network starts again by itself** (December 12). In a dry run a
  network of four that lost two machines for a minute never made another
  block, also not after all four were restarted: each machine ran voting
  rounds on its own clock and dropped every message for another round. Now
  machines wait for each other, join the round the others are in, keep early
  and late votes, and keep the block they are bound to across a crash
  (`bft-driver.ts`, `consensus-log.ts`, `locked-block-store.ts`). Tested on a
  simulated clock in `tests/outage-recovery.test.ts`, with thousands of random
  outages (`AE_OUTAGE_RUNS`).
- **No machine in the middle** (December 12). Nodes tell each other where they
  listen, connect directly and remember it (`network/address-book.ts`,
  `discovery.ts`). Before, machines seeded to one hub were connected only
  through it, and losing it stopped the chain. Needs port 9000 open on every
  machine.
- **One bad message cannot stop a node** (December 12). A malformed WebSocket
  frame on the apps' live-updates port (`/ws`), or on the peer port while 64
  connections were waiting, ended the process. Also, connections that never
  introduce themselves no longer keep others out (`tests/bad-frames.test.ts`).
- **The apps say when the network is paused** (December 12): amber light in the
  miner app, banner and "Pending" labels in the wallet, `chain.state` in
  `GET /status` and `ae_chain_paused` in `/metrics`. (Since December 26 the miner
  app is part of the wallet: miners see the light at the top of the sidebar and on
  the Mining dashboard.)
- **Founder ceremony moves no private keys.** Each founding validator makes
  its own keys and sends a validator card of public keys.
- **Consensus gossip is checked before it is passed on.** Proposals and votes
  are relayed only when signed by a validator of that height, fresh, and near
  the current height (`core/consensus/gossip-gate.ts`). Blocks have a size
  limit (`core/block-size.ts`).

### Still open

- **Two voting machines: one that cheated can hold up the other** (December
  14). On a network of exactly two voters, a machine that signed many votes for
  far-off rounds while it was faulty, dated ahead, leaves those votes behind. An
  outsider who has them can show them one at a time and hold up the chain, about
  11 minutes per vote, even after the machine behaves. No block can be changed
  by it, and three or more voters recover in about a minute. A fix was tried
  and looks safe: in `consensus-log.ts` `add()`, count a signing time as no
  later than the moment it arrived.
- ~~**Ed25519 accepts non-canonical encodings.**~~ Fixed December 11:
  every verifier goes through `core/ed25519-strict.ts` (strict RFC 8032).
- **Rebase dust is mostly handled.** A dust pass gives each lost unit back to
  an account that holds earned points, so supply is exact. Only when no
  account holds earned points is the dust dropped.
- **SQLite only.** No Postgres yet (Phase 2), and much raw SQL still sits
  outside `core/stores` (item 20).
- **No privacy layer.** Balances, payments, vouches, tags (where and how long
  someone was somewhere) and court posts are public chain data.
- **Inheritance has no route or chain lane.** `core/inheritance.ts` signs and
  checks claims (v2), but nothing in the API or the block lanes calls it.
- **Verification accuracy is never recorded.** Nothing writes verification
  assignments since panels moved on chain, so Tier 2 and proposer weight rest
  on the jury record alone (comment in `mining/tiers.ts`).
- **A chain whose validators are gone for good cannot heal itself.** Recovery
  is a coordinated restart (`chain:export`). Run at least 4 validators. (One
  whose validators were only off for a while goes on by itself since December
  12, see "A paused network" above.)
- **Consensus keys are Ed25519, not post-quantum, and no key can be rotated**
  (item 21). Pruning exists (`pruneChain`) and nothing calls it (item 22).
- **Rate limits are in memory** and reset on restart.
- **The custody service** (`platform-server`) is code complete and has no host
  yet. The marketing website lives in the separate `alignment-economy-website`
  repo and was not checked here.

### Decisions for Matt (new since October)

1. Court burns are true burns while slashing feeds the fee pool. Keep the
   difference, or route court burns to the fee pool too?
2. Jurors are paid from losers' stakes and votes are sealed. Is that enough
   against bribery, given juror identities are public from seating?
3. A guilty verdict removes a validator from the set, down to one. Should the
   court be able to change who runs consensus?
4. Juror seats are drafted, not volunteered. Keep the draft, or let verified
   humans opt in?
5. A frozen defendant still gets daily points. Keep that?
6. Account proof of work is cheap for a GPU farm and slow on a phone. Is
   20 bits the right base?
7. The rebase target counts every active person the same, whatever their
   percent human. Weight it by percent human?
8. Validators (two thirds by head and stake) change settings in place of the
   white paper's citizen referendum. Is that acceptable until a referendum
   exists?

---

A fresh read of the whole codebase, written for two readers: Matt, and the
professional team this gets handed to. Three independent reviewers read the
backend (one on everything except the court, two on the court: implementation
and mechanism design). Their findings were then checked against the code before
anything was acted on.

How to read the labels:

- **FIXED** means changed in this pass, with tests, and pushed.
- **CONFIRMED** means I read the code path myself and it is as described.
- **REPORTED** means a reviewer traced it and I have not re-verified it. Treat
  it as probably true and write a failing test before relying on it.

Nothing below was found by running an attack against a live network. Where a
fix landed, there is a test that fails on the old code and passes on the new.

---

## The short version

The core is real. The consensus engine, the money math, the "signed operation
rides a block" pattern and the day-cycle arithmetic are well built and well
tested. A three-validator network runs, agrees on state, and survives the
changes in this pass.

Around that core, four things were wrong that tests and docs both missed:

1. **The default way to run a node did not work.** Plain `npm run dev` and the
   desktop app's "Solo" mode accept payments and never settle them, and accept
   miner signups, vouches, panels and tags and never apply them.
2. **A one-validator network could not produce a block at all**, and a slow
   validator on a small network could stall everyone. FIXED.
3. **A peer could steal, mint, and replay payments** through the
   node-to-node path, which skipped checks the HTTP path enforced. FIXED.
4. **The court could be turned on any honest account** in several different
   ways. The plain defects are FIXED. The design problems are not, and the
   court should not carry real value until it is rebuilt on-chain.

The docs claim that every piece of consensus state is "a pure function of the
applied chain". That is not true yet. The list is in section 3.

---

## 1. What is solid

- **Money math.** All bigint on every commit path. One spend formula
  (`deriveSpendValue`) shared by the origin and every replaying node.
- **Rebase.** Conserves supply exactly, with a deterministic dust pass.
- **Block apply.** One SQL transaction per block, fail-stop on error. No
  half-applied blocks.
- **Pre-vote rehearsal.** Validators dry-run a block's transactions and roll
  back before voting. The proposer filters conflicting spends.
- **The operation-lane pattern.** Signed op, id derived from the signature,
  block timestamp, hash folded into the block hash, applied at commit on every
  node. Vouch, miner, panel and tag lanes all follow it.
- **Commit certificates.** Membership, key binding, duplicates and quorum are
  all checked, and each cert is sealed into the next block.
- **P2P hardening.** Signed envelopes and handshakes, expiring bans, handshake
  deadlines, frame caps, and a catch-all so a malformed message cannot kill the
  process.
- **Startup guards.** Atomic schema init, refusal to guess on a versionless
  database, loud genesis-mismatch error.
- **A real multi-node test.** `scripts/test-lan-multi-validator.mjs` boots
  three nodes and requires matching state roots. It passes.

Test counts after this pass: 861 backend unit tests, 59 wallet, 36 miner, all
green. Lint passes in all three (it was failing on `main` in two of them).

---

## 2. What was fixed in this pass

| What | Why it mattered |
|---|---|
| Validator acts on a quorum its own vote completes | A solo chain never committed. On small networks the slowest validator stalled the round. 9 tests. |
| Driver no longer recurses when a round finishes inside its own start | Needed once a solo validator commits instantly. |
| Peer-supplied transfers obey HTTP's rules: amount > 0, no self-transfer, id derived from signature | Theft (negative amount), minting (self-transfer), replay (fresh id). 8 tests, 7 fail on old code. |
| BFT validators no longer also run the day cycle off their wall clock | Two drivers, different order, possible skipped day on one node. |
| Day-cycle failures are logged instead of discarded | A node could silently stop minting. |
| Court: 9 defects (section 4) | 15 tests. |
| `npm run dev:solo` | One command for a local chain where every button works. |
| Miner and wallet UX pass | Matt's Oct 12 review notes. |
| Lint errors on `main`; two stale end-to-end tests | CI lint was red; two multi-runner canaries had been failing since an API change. |

---

## 3. What is still wrong: backend cleanup list

Ordered by what I would do first. Sizes: S (hours), M (a day or two), L (a
week or more).

### Must be done before real users

1. **Retire authority mode.** [M] CONFIRMED. `runner.ts` `startBlockProduction`
   has two paths. The authority timer builds a block only when a payment is
   waiting, does not apply it under the default `executionMode: 'commit'`, and
   never drains the operation queues. Solo mode in the desktop app, plain
   `npm run dev` and `docker-compose.yml` all use it. Now that single-validator
   BFT commits, point all three at it and delete the authority producer. One
   consensus path is the right number for a protocol meant to last.

2. **Make every operation lane impossible to halt.** [M] REPORTED, and it
   matches the pattern the tags review already found. Apply loops have no
   try/catch, the pre-vote dry run covers transactions only, and block
   validation checks operation signatures only. A validly signed operation
   that fails at apply rolls the block back on every node, the operation stays
   queued, and the halt repeats. Reported triggers:
   - `POST /validators/propose-register` needs no login and checks only
     signature and minimum stake. A zero-balance account can submit one.
   - A new user tapping "become a miner" after the bootstrap window with
     under 50% human.
   - Re-registering a deactivated miner or validator.
   - A vouch with zero balance, below the minimum, or from an escrowed account.
   Fix: copy the tags lane. Never throw at apply; turn every non-applicable
   case into a deterministic skip. Add one test per failing precondition, fed
   through a block.

   **Fixed (December 2026).** Every operation applies in its own savepoint;
   one that cannot apply is skipped identically on every node and the rest of
   the block applies (`core/consensus/apply-operations.ts`). Local machine
   failures still halt. Malformed lanes and registrations are refused at
   validation. The legacy direct validator routes answer 410 on BFT chains.
   `tests/op-lanes-never-halt.test.ts`.

3. **Account creation is free, unauthenticated, and moves everyone's money.**
   [L] CONFIRMED in part. `POST /accounts` and the gossip path insert an
   account row immediately. Mint pays every active individual row and the
   rebase target is a fixed amount times the active individual count. So a
   node that has not yet heard about a new account at the day boundary
   computes a different rebase multiplier, and anyone can move the multiplier
   and bloat the table by creating accounts in a loop. Mint, rebase and tag
   finalization should see only accounts whose registration has committed,
   and registration needs a cost or a rate.

4. **Tag payouts can create points.** [S] CONFIRMED and FIXED (branch
   `fix/tag-payouts`). Ambient hierarchy paid the leaf in full and each ancestor
   on top (more than 100%), with no depth cap, and the tagger's debit was
   clamped at zero. Supportive tags paid the maker without checking the tagger
   still held the points, so sending supportive or ambient points in a
   transaction and then tagging spent them twice. Now: each ancestor's cut
   comes out of the level below it, the walk stops after
   `MAX_SPACE_HIERARCHY_ANCESTORS` (8) levels or on a loop, and every payout is
   capped at the tagger's real balance (`tagging/payout-cap.ts`, proportional
   scale-down). Proven by `tests/tag-payout-conservation.test.ts`.

5. **Miner tiers do not work, and they decide who sits on juries.** [M]
   CONFIRMED. No client ever calls `POST /miners/heartbeat`, so uptime is 0%
   for everyone and Tier 2 is unreachable honestly. It is reachable
   dishonestly: the heartbeat is self-reported with no once-per-interval rule,
   so a script reaches Tier 2 in hours. Tier decides the fee split and the
   jury pool. Heartbeats are also a node-local table, so tiers would differ
   per node the moment they were used. Either put liveness on-chain (a
   validator's signed votes already prove it) or drop the uptime rule.

6. **Legacy validator routes and unbound signatures.** [M] REPORTED.
   `POST /validators/register` and `/deregister` still write one node's
   validator table directly. Signed requests cover payload plus timestamp
   only: no method, path, account, network id or nonce, with a 5-minute
   window. A captured signature for one action can authorize another. Bind
   them, in the node and both apps together.

   **Signatures: fixed (December 2026, branch fix/api-auth).** Request auth is
   now ae-request-v2: the signed bytes are a tag, the network id, the method,
   the path with query, the account, the timestamp, a single-use nonce and a
   hash of the payload (`ae-node/src/core/request-signing.ts`). The v1 format
   is gone. Nonces are remembered per node, in memory, until the timestamp
   window closes. The WebSocket subscribe has its own tag
   (ae-ws-subscribe-v2), the network id and a nonce. Both apps, the SDK and
   the LAN script sign the new way. Still open: the legacy direct
   `/validators/register` and `/deregister` routes (gone since December 14: the one
   route left is `/validators/enroll`, on chain), and the nonce cache does not
   survive a restart or span nodes.

7. **Sync trusts whoever answers.** [M] REPORTED. A joining node verifies the
   parent certificate against a validator snapshot the same peer supplies, and
   the tip block of a batch has no certificate check. One dishonest validator
   can feed a joiner an invented chain.

   **Fixed (December 2026).** The parent certificate is checked against this
   node's own validator snapshot, every synced block including the tip needs
   a commit certificate, and the vote gate requires the parent certificate
   after block 1. Block hashes now commit to every operation's signature and
   apply order. Still open: a fresh node cannot sync once every genesis
   validator has left (the first check wants the peer in the receiver's
   current, genesis-era set), and a block naming an account that only
   travelled by gossip cannot be synced (item 3).

8. **API exposure.** [S] REPORTED. The API listens on every interface (the
   host setting is parsed and ignored), CORS is `*`, and several reads leak
   private data with no login: contact lists, recurring transfers,
   vouch-request messages, and where and how long someone was in a space.
   `POST /accounts` with no public key generates the private key on the
   server and returns it over HTTP.

   **Fixed (December 2026, branch fix/api-auth).** The API binds to
   127.0.0.1 unless `apiHost` / `AE_API_HOST` says otherwise (docker-compose
   and validator configs set 0.0.0.0 on purpose). CORS is an allow-list
   (`corsOrigins` / `AE_CORS_ORIGINS`; default the local dev servers), a
   disallowed browser origin gets 403 on HTTP and is refused on the
   WebSocket. Contacts, recurring transfers, vouch requests and supportive /
   ambient tag reads need the owner's signature (signed GET headers).
   `POST /accounts` requires a public key and never returns a private key.
   Still open: tag operations remain readable in public block contents, and
   `/founder/generate-genesis` still generates validator keys on the server.

9. **Pending transactions never expire.** [S] REPORTED. A pending transaction
   that can never apply is re-checked every round and counted against the
   sender's spendable balance forever. Transactions carry no expiry or network
   id, so a testnet signature is valid on mainnet for the same key.

   **Fixed (December 2026).** Payment signatures are `ae-tx-v2` plus the
   network id, and each database is bound to one network. A payment must
   reach a block within an hour of signing; validators refuse blocks carrying
   stale ones and a sweep frees the held funds (`core/tx-expiry.ts`).

10. **Validator admission.** [S] CONFIRMED in docs. Minimum validator stake is
    0.0001 points, quorum is by count, there is no downtime detection and
    `slashValidator` has no caller. A dead validator cannot be removed without
    its own key.

    **Fixed (December 2026), except slashing.** Minimum stake is 100 points.
    A validator absent from every commit certificate for 24 hours and for
    about 20 of its expected proposing turns (500 to 50,000 blocks) is removed
    on chain, never below 3 active (`core/consensus/validator-liveness.ts`).
    Signed validator and miner changes cannot be replayed. Still open:
    slashing has no caller or jail, and a chain that has lost quorum cannot
    remove anyone (removal needs blocks), so 3 validators means one dead
    machine stops the chain. Run at least 4.

### Should

11. **Widen the state root, then enforce it.** [M] It covers accounts and the
    fee pool only. Miners, tiers, validators, vouches, panels, tags, cycle
    state and params can drift unseen.
12. **Protocol parameters are node-local rows.** [M] No on-chain change path,
    not in the genesis spec, and `npm run seed:test` rewrites them. Governance
    classes exist with no engine behind them.
13. **Run API tests in commit mode.** [M] `createApp` defaults to the legacy
    receipt mode, so no HTTP-level test exercises the production execution
    model. This is how item 1 went unnoticed.
14. **Put at least one multi-runner test in `npm test`.** [S] The 861 figure
    contains no full-node coverage. Every such test is `*.e2e.ts` and
    non-blocking. Two of 21 were failing on `main` and nobody saw
    (`phase15` ban test and `phase32` still are).
15. **No end-to-end test crosses a day boundary.** [M] Add a two-node test
    across 08:59 UTC with a transaction in the boundary block, and a
    wipe-and-resync test.
16. **The 14-minute test suite.** [S] One simulation file
    (`life-fingerprint-simulation`) is 12 of them, and nothing imports the
    module it tests.
17. **The verification panel has nothing to verify.** [L] Already documented:
    miners score a hash, never the evidence. Proof of human is the product.

### Nice

18. **Delete dead code.** [M] `life-fingerprint/` (about 1,000 lines, no
    importer), `smart-contracts.ts`, `mining/vrf.ts`, legacy `panel.ts`
    create/score, `validateBlock`/`validateChain`, three stale
    `initialize*Schema` duplicates, `Mempool` in BFT mode, unused config
    fields, the i18n scaffolding (12 locale files, zero translated strings).
19. **Decide decay, inheritance and smart contracts.** [M] Wire them or remove
    their params, routes and doc claims. The docs list them as done.
20. **Finish the store extraction.** [L] About 168 raw SQL call sites outside
    `core/stores`, despite the docs saying the stores own all state access.
21. **Crypto agility.** [L] No algorithm or version tag in any signed format,
    and no key-rotation operation. A new key means a new account without the
    balance or score. Consensus keys are Ed25519, so votes are not
    post-quantum while accounts are. Add a scheme byte and a rotation
    operation before mainnet.
22. **Pruning.** [M] Unwired. If run, that node can no longer serve a sync
    from genesis.

### Doc claims the code contradicts

- "Every writer of consensus-relevant state is a pure function of the applied
  chain." Not yet: account rows, the court, miner tiers, the legacy validator
  routes, and (until this pass) the wall-clock day cycle.
- "Slashing: double-sign and downtime detection wired to the validator set."
  `slashValidator` has no caller.
- "Proposer selection ... via the IVrfProvider interface." It is a plain hash
  of height, round and parent hash, weighted by miner accuracy. The VRF
  provider is used for key generation only.
- "The I*Store interfaces now own all state access." See item 20.
- "Milestone 2: Whitepaper completeness 6/6 done." Inheritance and the smart
  contract DSL are unwired.
- "831 tests green" as the health signal. See items 13 and 14.

---

## 4. The court

> **Update, October 16, 2026.** Matt answered the court decisions (miner vs
> person, jury size, filing cost, withdrawal, escalation, no-shows, the freeze
> after a verdict, what a guilty verdict takes, appeals) and the rules are now
> in `src/court/court.ts`. Of the design problems listed below, these are
> addressed in the node-local court: the filer no longer picks the jury (no
> challenger escalate; juries drawn at the day-cycle sweep), punishment no
> longer lands before the appeal (`verdict_pending`, then one settlement), and
> freezing someone now costs a 1,440-point floor that goes to them on
> withdrawal. Juror seats are one per verified human (90%+) instead of Tier 2,
> and no-shows forfeit. Still open: the court is node-local (new cases are now
> refused on multi-validator networks), votes are a plaintext column, and
> juror identities are public. The repo CLAUDE.md has the full list.

### What was wrong, and is now fixed

1. **Jury packing.** Any miner with any transaction to or from a party was
   excluded from the jury, and sending someone points needs no consent. One
   base unit to each honest juror removed them all. Now only what the JUROR
   did counts: paid a party, vouched for one, or scored the defendant's panel.
2. **One vote convicted.** A verdict was a majority of votes cast, with no
   quorum. Now it needs a majority of the jurors seated. Otherwise the case is
   dismissed.
3. **Stranded juror stakes.** Non-voters and dismissed cases left 5% of each
   juror's balance locked for good. Now released.
4. **Zombie cases.** A dismissed case could be escalated, voted on, resolved,
   or seated twice. All refused now.
5. **One bad case froze the node's day.** The deadline sweep had no isolation
   and its errors were discarded, so one settlement that threw stopped expiry,
   rebase and mint on that node every day, silently.
6. **A bystander paid.** A duplicate-account verdict burned the savings of
   whoever the challenger named as the "counterpart", who was never notified
   and could not respond or appeal. **The counterpart penalty is switched off.
   This departs from white paper section 9.3 on purpose.** Restoring it needs
   the counterpart to be a real party. Matt's call.
7. **Wrong defendants.** A company could be convicted of being "not human".
   An account under challenge could file its own challenge to move its balance
   out of reach.
8. **Appeals.** The appeal window was never enforced, an appeal with no jury
   blocked the defendant forever, and reversing an innocent verdict threw.
9. **Jury ordering** used locale-dependent string comparison.

### What is still wrong and needs the rebuild

These are design problems. Patching them into the node-local court would be
wasted work, because the court has to move onto the chain anyway.

- **The court is node-local.** A case filed on one node does not exist on any
  other. On a real network it forks state the moment it is used. Every other
  subsystem has been moved onto the chain; the court has not.
- **The filer picks the jury.** The seed is the latest block hash at the
  moment the challenger chooses to escalate. They can wait for a block that
  seats their friends.
- **Juror seats are free.** Tier 2 can be reached by a heartbeat script (item
  5), and three colluding miners can verify unlimited new accounts.
- **Punishment lands before the appeal.** Guilty burns 80% and pays the
  bounty immediately. Win on appeal and the balance stays zero, the vouchers
  stay burned, and the challenger keeps the bounty.
- **Freezing someone is free and repeatable.** File with a dust stake, never
  escalate, get refunded in full at day 7, file again.
- **Votes are not sealed.** They are a plaintext column behind an API mask,
  juror identities are public from seating, and jurors have only downside, so
  bribery is cheap and herding is rational.
- **The court feeds the scores that pick the court.** One guilty verdict
  drops each of the defendant's verifiers to 0% accuracy and out of Tier 2.
  The same number weights block proposers.

### The rebuild, in five rules

1. **A jury draw the parties cannot touch.** Automatic at filing height plus a
   fixed delay, seeded by that future block. Conflicts limited to what a party
   cannot manufacture (done). Fewer than the minimum eligible means no trial.
2. **Nothing irreversible until the appeal window closes.** Funds stay
   escrowed, then everything settles once against the final verdict. Appeals
   need a bond, a deadline (done) and a larger jury.
3. **Filing costs something real.** An absolute minimum bond on top of the
   percentage. Not escalating counts as losing. The defendant can demand
   trial. Immunity only from a full-jury verdict.
4. **A juror seat costs something real.** An absolute miner bond, slashable
   on final verdicts. Reviewers and jurors drawn on-chain, not first come.
5. **Sealed votes.** Commit, then reveal, as on-chain operations. Juror
   identities hidden until reveal. Jurors who match the final verdict are paid
   from the loser's stake.

The court then becomes a sixth operation lane (file, argue, commit, reveal,
appeal), settled deterministically by the day cycle, using
`verification/panel-operation.ts` as the template.

### What the current design gets right and should keep

Skin in the game for challenger, juror and voucher. Tie goes to the defendant.
True burns, so miner-jurors do not profit from convicting. Escrow freezes
savings only, so an accused person can still live on daily points. One appeal,
loser only, prior jurors excluded. One case at a time plus a protection window.

---

## 5. Decisions for Matt

1. **Is a miner a person or a business?** The code says both. Registration
   requires an individual account at 50% human, the August design note says
   "a miner is a business, not a person", and the daily-mint exclusion for
   miners was removed for a determinism reason that no longer applies, so a
   miner account currently draws a full daily allocation. Recommendation: a
   miner is a business operated by exactly one verified human. The human's
   account sponsors it, the miner account gets no daily mint and cannot vouch,
   one miner per human, and the owner must stay verified. That is what keeps
   one person from running a thousand miners and owning every jury.
2. **The duplicate-account penalty** (court item 6): keep it off until the
   counterpart is a party, or drop it.
3. **Minimum jury size.** The code seats as few as 3. Governance says 7 to 25.
   A 3-person jury deciding an 80% burn is thin. Raising the floor means a
   young network has no court at all for a while, which may be the honest
   answer.
4. **The email and password account option** is now hidden unless a hosted
   service is configured. Ship it later as a real hosted service, or remove it.
5. ~~**Raise the minimum validator stake**~~ Gone. Since December 14, 2026 nobody
   stakes points to keep the record (the white paper never asked for it).
