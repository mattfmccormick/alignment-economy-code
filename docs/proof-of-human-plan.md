# Proof of human: what we are building (December 23, 2026)

Matt approved this on December 23: the build spec below, with the six changes and
the decisions in "What changed from the spec". Where the two disagree, the changes win.

> **Since then (December 26):** the miner app became part of the wallet. Where this
> plan says "the miner app", read the wallet's Mining pages (`/mining/...`, reached
> from Become a miner, then Mining). Flags are one page, `/flags`, for everyone.

## What changed from the spec (Matt approved, December 23)

1. **A two-key proof takes back what the second account sent.** `same_owner_proof`
   closes the newer account and takes out of the older account's earned points what
   the newer account paid it, less what the older paid the newer (never below zero,
   never more than the older account holds). Those points burn, so the next rebase
   spreads them over everyone. The finder share stays, capped well below what a
   proof takes back, so turning yourself in never pays. Flags (judgment calls) still
   never touch savings.
2. **Recurring transfers are not timing evidence.** Payments made by standing orders
   (memo `Recurring transfer`, rows in `standing_payments`) are left out of
   `hourOfWeek`, `sendTimeSpreadMinutes`, `shareWithin10MinOfMint` and
   `nearSimultaneous`. They still count as money flows (recipients, shares, rings).
3. **"Seen apart" needs two places.** It counts only two in-person payments, by A and by
   B within 10 minutes, whose receivers' registered places (`spaces.entity_id`) are
   known and different. Same place or unknown place counts for nothing.
4. **A same-minute clearance expires.** A pair cleared as two people can't be flagged
   as a pair again for `flag.pair_clear_days` (180), not forever.
5. **No reward for flagging a quiet account.** If a flagged account never answers and
   spent no daily points in the 30 days before the flag, the flagger gets the deposit
   back and no finder share.
6. **Re-checks are quick.** Drawn reviewers on a re-check have
   `mining.recheck_deadline_hours` (24) before an alternate takes their seat, so a
   person wrongly flagged is usually back within a day or two. Spending resumes the
   moment the re-check passes.

## Decisions taken (section 7 of the spec)

1. Sign-on data: **not collected**. Package 3 is not built.
2. Starting values: section 6, plus `flag.pair_clear_days` 180 and
   `mining.recheck_deadline_hours` 24.
3. Fade: a fresh check renews the score. In-person payments do not slow the fade yet
   (the white paper says five a month would; listed for the paper edit).
4. Test-case (canary) makers: a governance setting, `canary.makers`, empty at launch.
   With no makers there are no test cases, and every miner counts as passing.
5. Pass mark: 50.
6. The three court cases due December 28 finish under the old rules.
7. A same-person flag pauses the newer account first. (Changed December 24: the
   pause can move to whichever account stays away from the drawn miners. See below.)
8. Finder share: yes, with changes 1 and 5.

## What the reviews changed (December 24)

Twelve rounds of adversarial review (looking for ways to stall the chain or cheat)
changed these. Where they disagree with the spec below, they win.

1. **Pair checks: drawn miners meet both accounts (Matt chose this, December 24).**
   The spec's same-moment meetings could always be spoiled by whoever held one of
   the two accounts. Now a pair check (asked for by either account) draws
   `mining.panel_size` miners plus two alternates, never the flagger or either
   account. Each drawn miner meets both accounts, one at a time, any time within
   `flag.pair_check_hours` (72), then signs `pair_verdict`: one person or two.
   - A majority saying "two" clears the pair (for `flag.pair_clear_days`).
   - A majority saying "one" fails the flag: the newer account stays paused, the
     older is free, the flagger gets the finder share. This is the only way a
     same-person flag pays a finder share; its deadline never does.
   - No majority: of the miners who met anyone, if most met only one of the two,
     the account that stayed away is paused and the one that came is free.
     Otherwise nothing changes. The flag runs to its deadline.
   - Only the account the flag pauses can ask for a pair check, so the free one
     can't pick the 72-hour windows the paused one must come in.
   - A seat that met one account or neither ends with no alternate, so staying
     away can't skip honest miners to reach friendlier ones. A seat whose miner
     closed its account passes to an alternate at once.
   - Waits count each flag's own checks, and on a pair only the checks the
     paused account asked for itself (7, 14, then 28 days at most). One that
     keeps asking to catch the other out waits longer each time. A stranger's
     flags can't lengthen an account's waits.
   - A flag can't be taken back once a check of it has been asked for, so
     nobody sees who was drawn and starts over. It ends by the check, or at its
     deadline.
   - Known limits, a trade-off the 28-day cap sets: the paused account picks
     when its check happens, so the other must be ready to meet the drawn
     miners within 72 hours whenever that is. An honest newer account caught
     out by a griefer who owns the older one waits its own wait (up to 28
     days) before its own check, since it had to ask first; the griefer pays
     nothing but its own account's pauses. And one person with two accounts who
     moves the pause back and forth gets about two draws every 28 days to
     find friendly miners.
   - A flag that a check upheld can't be taken back, so a friend can't collect the
     finder share and then free one person's two accounts.
   - `flag.same_moment_seconds` is gone.
   - **Known limit:** the chain can't tell a miner who refused to meet someone
     from a person who stayed away. So an attacker who owns an older account with
     a passing score, plus one friendly drawn miner out of three, can split a
     check and keep an honest newer account paused until its next check (7 days,
     then 14, 28...). The attacker gains nothing (no finder share) and, without
     the friendly miner, pauses their own account or loses the deposit (half to the
     paused account, half burned). The reverse rule (a split frees both) would let one
     person with two accounts and one friendly miner get both accounts back.
2. **Reviewers need 50% human**, a fixed bar, not the votable pass mark.
3. **The pool is frozen when a check is asked for**: the miners who can be drawn
   are written down then, so nobody can join or leave to steer the draw.
4. **Taking a review back** is refused once its draw has started, and starts the
   same 7-day wait as a finished review.
5. **Waits between checks of one flag grow**: 7 days, then 14, 28, 56, at most 112
   (on a same-person flag at most 28, see 1).
   Checks nobody could be drawn for start no wait.
6. **Lottery tickets** count checks finished two blocks back, so the block maker
   can't steer which miner wins.
7. **Grace**: a score, meeting or answer signed by its deadline may land up to 10
   minutes after it, so a block stamped a few minutes ahead can't shut it out.
   The signer picks the signed time, so in effect every seat lasts 10 minutes
   longer than its deadline.
8. **Test cases** grade only checks opened after the test was sealed.
9. **The fade floor** (a miner's score holds at 50) applies only to miners whose
   computer was on duty lately.
10. **Each draw, seat, pair check and flag deadline is fenced off**: if one fails,
    only that one is undone (the draw or check closes, the deadline moves a
    day), never the whole block.
11. **Any closed account's flags end**, however it closed (also by a court's
    guilty verdict on a case filed before the switch), so a same-person flag
    can't hold the other account paused with no check left to ask for.
12. **Flagging a test case pays nothing** once the test is revealed.
13. **Protection after a check:**
    - A flagger whose flag named an account (either account of a pair) and
      passed, cleared or ended early waits before naming it again in any flag
      (180 days after a pass, 30 after an early end).
    - A passed re-check protects its account from everyone's new single flags
      for 30 days, but not from same-person flags: a person check says nothing
      about a second account, so a staged flag can't shield one.
    - A cleared pair protects only that pair (for `flag.pair_clear_days`).
14. **A same-person flag's deposit: half goes to the paused account and half
    burns** when the pair passes or the flag is taken back. Whichever of the two
    accounts is a friend's, the flagger loses at least half each time. (A single
    flag's deposit still goes all to the account.) The two-key take-back counts
    what each account got like a payment.
15. **A court's guilty verdict pays no new finder share**: flags exist only after
    the switch and court cases only before it, so any flag still open was opened
    during the case and would be paid for the court's work. A share a check
    already earned keeps paying, on every way an account closes.
16. **At a single flag's deadline the finder share depends on the checks:**
    - No check asked, or each taken back before its draw: as if the account
      never answered. A busy account earns its flagger a share; a quiet one
      doesn't.
    - A drawn check: paid when most of its seats already scored below the pass
      mark; not paid when it got too few scores (miners who let their seats run
      out instead of scoring a no-show low).
    - A draw that found nobody to seat: not paid. Only possible when every
      miner is ruled out (the flagger, the account, accounts it names), so on a
      network that small a busy fake account escapes the share by asking.
17. **A failed flag can't be taken back.** Otherwise a friend could collect the
    finder share on one person's two accounts and then free them. The paused
    account clears it by passing a later check. Known limit: a flagger who made
    an honest mistake can't undo it, and in a network too small to draw anyone
    for a check the account stays paused.

---

# The build spec (as written December 23, against commit 86cb06e)

## What Matt decided

- Keep the white paper's stance. Miners decide what proof counts, nothing about the method is hardcoded, and the goal is "a second account isn't worth it," not "a second account is impossible."
- Proof of human will mostly come from miners meeting people in person.
- "Only one account" will mostly come from life-fingerprint data that miners can see and compare.
- The court is replaced by a flag and re-check loop.
- Miners are paid for checking, never for the outcome. They are graded on known-answer cases (canaries), never on each other.
- A flag stops daily points and never touches savings. Spent points stay spent.

These rules depart from the white paper's court sections. The paper needs a matching edit, which is Matt's call (package 9).

## 1. What the code does today (paths under ae-node/src/)

- Fee: 0.5% of every payment (50 basis points, charged on the amount after the percent-human discount) goes into the fee pool. `core/constants.ts`, `core/transaction.ts` (`calculateFee`), `core/fee-pool.ts`.
- Miner pay: each block the pool pays out 20% split evenly among Tier 1 miners, 80% to Tier 2 (60% of that to one lottery winner, 40% split evenly). Only miners whose computer is on duty are paid. Nothing pays for doing a check. `mining/rewards.ts`.
- Lottery: one equal chance per Tier 2 miner. The lowest `sha256(seed|accountId)` wins; the seed is the parent block's VRF output. `mining/rewards.ts`, `core/consensus/block-vrf.ts`.
- Tier 2 test: composite accuracy of at least 80% (average of verification accuracy and jury accuracy), 100% jury attendance, no unfinished assignment. Verification accuracy is never really recorded. `mining/tiers.ts`, `mining/accuracy.ts`.
- Reviews: `panel_create`, `panel_score`, `panel_withdraw` ride the chain. Any active miner except the applicant may score. The panel completes at `min(panel_size, active miners)` scores; the median becomes percent human. No random assignment on chain. `verification/panel-operation.ts`.
- Evidence: files off chain on a host node, hashes on chain, deleted when the panel closes. A file that already verified someone else refuses the panel. `verification/evidence-files.ts`, `verification/evidence-host.ts`, table `used_evidence_hashes`.
- Court: 3,050 lines. Jurors stake 5% (at least 1,440 points); jurors against the final verdict forfeit to those with it. A case freezes the defendant's earned points and leaves daily points spendable. `court/`.
- Fade: the function exists, nothing calls it, and it reads the computer's clock. `verification/decay.ts`.
- Canaries: none. Life fingerprint: none.
- In-person payments: the node accepts `isInPerson` with the receiver's countersignature. The wallet always sends `isInPerson: false`. `api/routes/transactions.ts`, `ae-app/src/pages/Send.tsx`.
- Human tags: recorded per payment in `human_tags`. Only the fade code reads them, and it doesn't run.
- Places: `spaces` (room up to nation, with an owner, no coordinates) and `ambient_tags` (account, day, space, minutes). `tagging/spaces.ts`, `tagging/ambient.ts`.
- Sign-on data: none stored.
- Privacy: no privacy layer. Payments, balances, vouches and tags are plain text on chain.
- Live network ae-family-2: 5 computers, 10 accounts, 3 open court cases that go to trial December 28.

## 2. Target behaviour

Joining: a person offers any proof they choose (an in-person meeting with a miner, files, vouches; later a passport tap and a phone lock). Three miners picked at random by the chain score them 0 to 100%. The median is their percent human. Miners decide what proof counts.

Staying in: the score holds for a set time, then fades each month until the person renews with a fresh check.

Flags: anyone can flag an account by locking a deposit and committing to evidence. A flag pauses the account's daily-point spending; earned points are never frozen. Miners picked at random re-check the account. Pass: spending resumes and the account receives the deposit. Fail or no answer: it stays paused, the flagger gets the deposit back plus a small reward, and the account can try again after a wait.

Miners: pay comes from the fee pool and depends on checks done, never on the outcome. Grading comes from canaries. A miner who fails too many canaries drops out of Tier 2 until their record recovers.

Second accounts: no single check proves "only one." Miners use life-fingerprint reports to find likely pairs. Two accounts flagged as one person each meet a different miner inside the same minute. Anyone can prove two accounts share an owner by signing one message with both keys; that is the only fully objective evidence, and it is how the leak is measured.

## 3. Where the money comes from

- One source: the 0.5% fee. No new points for miners, flaggers or testers.
- Every payment is a share of the pool, never a fixed number of points.
- Pay per check: Tier 2 lottery tickets become one ticket per check completed in the last 30 days, in place of one ticket per miner. No checks, no tickets.
- Rewards for flags and second-account proofs: a "finder" share off the top of each block's fees, split among findings settled in the last 30 days, capped per finding. Unclaimed goes to the lottery. Nothing piles up in a pot; nobody holds a key.
- The flag deposit is locked from the flagger's earned points. It goes to the flagged account if that account passes.

## 4. The data miners need (life fingerprint)

Three reports and a leads list: account report (one account's pattern of life), pair report (everything two accounts have in common), ring report (accounts that feed one collecting account), leads (pairs and rings worth a look, ranked by how many signals they trip; no hidden score). Windows: 30, 90 and 180 days by block timestamp.

Account report fields: ageDays, activeDays, lastActivityAt (accounts, transactions); uniqueRecipients, uniqueSenders; top1RecipientShare, top5RecipientShare (share of daily-point spending to biggest recipients); reciprocalShare (share of recipients who also paid it); daysAllDailyToOne, topRecipientId (days 90%+ of daily points went to one account); standingOrders; inPersonCount, inPersonCounterparties; humanTagsReceived, uniqueTaggers, humanTagsGiven (human_tags); hourOfWeek[168] (UTC); sendTimeSpreadMinutes, shareWithin10MinOfMint (script-like sending); unusedDailyShare (minted daily points that expired unspent; transaction_log mint, burn_expire); distinctSpaces, topSpaceShare, cities (ambient_tags, spaces); panels, reviewers (verification_panels, panel_reviews); vouchesReceived, vouchesGiven; flags (court_cases, later flags).

Pair report (A, B): aToB, bToA, shareOfOutflow; sharedRecipients, sharedSenders (count, overlap ratio, top 10); sharedReviewers, sharedVouchers, vouchEachOther; sharedEvidenceFile (used_evidence_hashes); sharedSpaces, sameSpaceSameDay (ambient_tags); createdGapSeconds; hourOfWeekCorrelation; nearSimultaneous vs expectedNearSimultaneous (both sent within 60 s, against what two independent accounts this busy would); seenApart (see change 3); seenTogether (in-person payments by both with the same person within 10 minutes).

Ring report (collecting account C): feeders (accounts whose biggest recipient is C, 50%+ of their daily-point spending), each with age, number of recipients, percent human and reviewers; feederCount, feederShareOfInflow; feedersShareReviewer, feedersCreatedWithinHours.

Leads: pairs with any direct transfer plus one more signal, or an overlap ratio of 0.5+ across at least 5 shared recipients, or shared reviewers with creation inside 24 hours. Rings: any account with 5+ feeders. Build candidate pairs from shared recipients, direct transfers and shared reviewers; never compare every pair.

Limits to state in the miner app: a lead is a reason to open a flag, never changes a score or pauses an account by itself. Families share recipients, places, networks and devices, so false leads are normal; the same-minute check separates two real people. A careful person can keep two accounts apart on every signal: this raises the cost of a second account, it doesn't make one impossible. The chain is public, so a cheater can read the same reports.

## 5. Work packages, in build order

Packages 1 and 2 need no chain-rule change. Packages 4 to 8 change how blocks apply, so each goes behind `upgradeActive`.

1. Life-fingerprint reports (no chain change): `ae-node/src/insights/` with accountReport, pairReport, ringReport, leads, read-only. Routes `GET /api/v1/insights/accounts/:id`, `/insights/pairs/:a/:b`, `/insights/rings/:id`, `/insights/leads`, public and rate limited. Indexes on transactions("from", timestamp) and ("to", timestamp). Miner app: a Report page opened from a row in `Accounts.tsx`, a Compare page, a Leads page. Tests: a normal account, a funnel ring, a same-person pair. Computing on demand is fine to about 10,000 people.
2. In-person payments in the wallet (no chain change): a "Pay in person" flow; the receiver's phone countersigns; submit with `isInPerson: true` and the receiver's signature. Let the payer mark the receiver as human (`recipientIsHuman`). Reports take the place of an in-person payment from the receiver's registered spaces. No coordinates.
3. Sign-on data: not built (decision 1).
4. Reviewers picked at random: at `panel_create`, draw `mining.panel_size` reviewers plus two alternates from eligible miners with the parent block's VRF seed, as `court/jury.ts` draws juries. Leave out the applicant, anyone who vouches for them or is vouched for by them, and on a re-check the miners who scored them before. Store the draw in a consensus table. Only drawn miners' scores apply. After the deadline an alternate replaces a miner who didn't score, and the miss is recorded. If fewer are eligible than the panel size, seat everyone eligible. Optional "met in person" mark on a score, countersigned by the applicant: evidence, not a score rule.
5. Pay per check, canaries, new Tier 2: one lottery ticket per applied score in the last `mining.lottery_ticket_window_days`, capped per day; winner is the lowest `sha256(seed|accountId|ticketIndex)`; no tickets anywhere means the lottery share joins the even split. Canaries: `canary_commit` (a maker in `canary.makers` puts a hash on chain), `canary_reveal` (reveals subject and expected answer; the chain checks the hash and marks every score given to that subject after the commit passed or failed). Kinds: a test applicant who should fail, a real person who should pass, a same-person pair (reveal carries both accounts' signatures). A revealed test account closes. Tier 2: canary pass rate over the last `canary.window` graded checks replaces composite accuracy and jury attendance; fewer graded checks than that counts as passing. Income page shows tickets and the canary record.
6. Flags and re-checks, court retired: `flag_open` (locks the deposit from the flagger's earned points, commits to an evidence hash, pauses the target's daily-point spending: daily, supportive and ambient), `flag_withdraw`, `recheck_request`. One open flag per account; reuse the refile cooldown and protection-window settings. A re-check opens a review as in package 4; its median becomes percent human; at or above `flag.pass_mark` the account passes. Pass: spending resumes, the deposit goes to the account, the protection window starts. Fail or no answer by `flag.respond_days`: stays paused, the flagger gets the deposit back plus a finder share, the account may ask again after `flag.retry_wait_days`. Same-person flags name a second account; only the newer account is paused; each account meets a different drawn miner, and both countersigned attestations must be signed by their miners within `flag.same_moment_seconds` of each other (the signed time counts, not the block: the person could otherwise hold one back); if they do, the pair is recorded as two people. Court: after the upgrade block refuse new filings, let open cases finish under the old rules, keep court code and tables so old blocks replay. Replace the Court pages in both apps with Flags pages.
7. Hold and fade: record the day percent human was last set by a review. At the day boundary in `core/day-cycle.ts`, by block timestamp: after `decay.hold_days`, lower percent human by `decay.monthly_decay_percent` every 30 days until a new review completes. Remove the clock read in `verification/decay.ts`. Wallet: renew-by date and a Renew button.
8. Second-account proof and the leak count: `same_owner_proof` (one message signed by both accounts) closes the newer account for good (plus change 1). Finder share if the newer account held a passing score for at least `leak.bounty_min_days`. Record each proof with the account's age, reviewers and kinds of evidence. `GET /api/v1/insights/leak` reports proofs per month by kind of evidence and by reviewer.
9. Documents: update CLAUDE.md, docs/ARCHITECTURE.md, docs/openapi.json; list for Matt the white paper passages that no longer match (score decay, miner pay and tiers, the court).

## 6. New settings and starting values

| Setting | Start | Range |
|---|---|---|
| mining.lottery_ticket_window_days | 30 | 7 to 90 |
| mining.lottery_ticket_cap_per_day | 5 | 1 to 20 |
| mining.finder_fee_share | 0.10 | 0 to 0.20 |
| canary.makers | empty at launch | |
| canary.window | 20 | 10 to 50 |
| mining.tier2_canary_pass_rate | 0.85 | 0.80 to 0.90 |
| flag.deposit_points | 4,320 | 1,440 to 7,200 |
| flag.respond_days | 30 | 14 to 30 |
| flag.retry_wait_days | 14 | 7 to 30 |
| flag.pass_mark | 50 | 50 to 90 |
| flag.pair_check_hours | 72 | 24 to 168 (replaces flag.same_moment_seconds) |
| flag.pair_clear_days | 180 | 90 to 365 |
| mining.recheck_deadline_hours | 24 | 12 to 72 |
| decay.hold_days | 180 | 180 to 365 |
| decay.monthly_decay_percent | 10 | 5 to 15 (exists today) |
| leak.bounty_min_days | 90 | 30 to 180 |

## 8. Guardrails

- Follow "Updating the network" in CLAUDE.md: work in the work copy, add the rule change to `RULES_UPGRADES`, gate with `upgradeActive`, bump `CHAIN_RULES_VERSION`, schema changes additive. Old blocks must replay unchanged.
- Every new consensus table is registered in `core/state-root.ts` and taken along by a running network. Every node-local table goes in `EXCLUDED_TABLES` with a reason.
- Nothing that applies a block may read the computer's clock or node-local tables.
- Never touch the live database, config or keys.
- Each feature needs a happy-path test and a test of its main failure.
- No raw addresses, device ids, photos or other personal data on chain.
- A report or a lead never changes a balance, a score or a pause. Only signed operations do.
- App wording: "Daily" not "Active", "Prove Human", full account numbers, no em dashes.
