# Alignment Economy (AE) Platform

> Last updated January 1, 2027 (ae-family-3 running on 3 computers; the old court, review and proof-of-human code removed). Keep the "Right now" and "Recent changes"
> sections current: after anything ships, add a line, and fix whatever here is
> no longer true. The long history (audits July to December 2026, every fix
> with its reasoning, the old roadmap) is in `docs/history/CLAUDE-2026-history.md`.

## The goal

The most complete, correct, well-documented full-network codebase we can produce, ready to hand to a professional engineer or team who will harden it and deploy it to real miners and users.

Optimize for, in order:
1. **Correctness** (tests green, no known economic or consensus bugs)
2. **Completeness** (no half-built flows, no stub screens, every button does something real)
3. **Clean seams** (a pro can swap the database, the network transport or the host without rewriting the economics)
4. **Handoff docs** (someone new can clone it, run it, read it and find the edges in an afternoon)

Meanwhile a real network runs on it (below). Its job is to find what breaks with real people, real computers and real outages. Deployment work at scale (NAT traversal, public bootstrap nodes, code signing, external audits) is the professional team's job; we make the code ready for it.

**The white paper was the spec** (the clean June 29, 2026 version). Since December 27, 2026 Matt says it is out of date for proof of human and the court: for those, go by the code and `docs/add-chain-plan.md`. Elsewhere, when the code departs from it, say so plainly. Known departures are listed under "Open decisions".

## Right now: the new network `ae-family-3` (since January 1, 2027)

On January 1, 2027, 12:32 PM ET, Matt started **`ae-family-3`** on his main computer: the **add chain** (below, "Recent changes"; chain rules `2027-01-01.1`, schema 39). New accounts, nothing carried over from `ae-family-2`.

| Computer | State |
|---|---|
| Matt's main computer | Runs `ae-family-3` from the live copy (`fa28fa8`), voting. Founder account **0d42ba8a210bf314fb24b623d61e915e478cf1fb** (Matt's new 12 words, made by `scripts/ops/new-network.mjs` in a window on his screen); node key `testnet/family/keys/7bf065d7…json`; database `ae-node/data/ae-family-3.db`; seeds both servers |
| ae-server-1 (Amazon, Ohio) | On `ae-family-3` since January 1, 1:36 PM ET (`b76db30`), voting. Account **883f51bbfa27470b858fbcd582448b3211d8d3e5**, added by Matt's invite |
| ae-server-2 (DigitalOcean, San Francisco) | On `ae-family-3` since January 1, 2:01 PM ET (`b76db30`), voting. Account **734d1b64f0ba0704e98a81c7302e0ce0dd5a2cd1**, added by Matt's invite |
| Both servers | One account is Matt's wife's, the other his son's (their 12 words were shown only in a window on Matt's screen; Matt has which is whose on paper). `~/ae-validator/` holds the new genesis, keystore, config and `data/ae-family-3.db`; the daily backup (`~/ae-backup.sh`, timer on) copies `ae-family-3.db`. The old network's files (`ae-family-2` folder, databases and backups, old scripts) were deleted on January 1 |
| Two laptops | Still on the old code; `ae-family-2` cannot make blocks without the servers, so it is paused there |

- **Genesis file to share:** `Downloads\genesis-ae-family-3.json` on Matt's computer (nothing in it is secret). One founder (Matt), every setting written in (86, including the add chain's).
- **Voting:** 3 computers, 2 needed, so any one can be off without a pause. With the laptops: 5 voting, 4 needed.
- **Next: the laptops.** `git pull`, put the genesis file in Downloads, double-click `start-home-network.cmd` (it asks to change to the newer network), then Create Account with an invite code from Add a person, then Become a miner.
- **How the servers joined:** `scripts/ops/server-account.mjs` in a window on Matt's screen (over `ssh -t`): paste an invite code, write down the 12 words and account number, two words asked back; it writes `~/ae-validator/keystore.json` and `invite-code`. `scripts/ops/server-join.sh` then wrote the config, started the service, waited until caught up and ran `validator:register --invite-file` (account, miner, enroll). Each invite code works once: the same code pasted into both windows made the second server's registration fail until it got a new one.
- The old network's files on this computer are kept, renamed: `ae-node/testnet/family-ae-family-2/` (genesis, node key and signing record) and `ae-node/node-config.family-ae-family-2.json`; `ae-node/data/ae-family-2.db` is untouched. The last `ae-family-2` code is tagged `ae-family-2-final` (`9702c0e`).
- Practice network for the add chain: `ae-node/node-config.practice.json` in the work copy (git-ignored, ports 3300/9300, `corsOrigins` for the app on 5373) with a throwaway founder in `ae-node/testnet/practice-people/`; the app runs with `AE_NODE_PORT=3300 npx vite --port 5373` (`vite.config.ts` reads `AE_NODE_PORT`).

## The old network `ae-family-2` (stopped January 1, 2027)

Ran from December 14, 2026 to January 1, 2027 on five computers (chain rules `2026-12-23.1`, proof of human). Stopped for the add chain; its files are deleted on Matt's computer and both servers (the laptops still have theirs). What it looked like on December 26 is in `docs/history/CLAUDE-2026-history.md`.

### Folders on Matt's computer

- `C:\Users\Mattf\alignment-economy-code` is the **live** copy: the network runs from it (config `ae-node/node-config.family.json`, database `ae-node/data/ae-family-3.db`, genesis and node key in `ae-node/testnet/family/`).
- `C:\Users\Mattf\alignment-economy-fix` is the **work** copy: change, build and test here, never in the live one.
- `OneDrive\Documents\Code\alignment-economy-code` stopped on September 4, 2026, and `OneDrive\Documents\Idea\AE Code` is older still. Don't work in either.
- GitHub: `mattfmccormick/alignment-economy-code` (private). The website is the separate `alignment-economy-website` repo (deploys by hand with `vercel --prod`).

### Never, while the network runs

- Touch `ae-node/data/ae-family-3.db`, `node-config.family.json`, `ae-node/testnet/family/` or the `keys` folder (reading and copying the database is fine; use SQLite's backup, it is safe while the node runs).
- Run anything on ports 3000, 9000, 5173 or 5174 (the live node, P2P, wallet, and the old miner app's window on computers not yet updated), including `npm run dev` or `npm run dev:solo`. Practice nodes go on other ports (3300/9300) with their own config.
- Rebuild `dist` in the live copy. `start-home-network.cmd` builds it when the code is newer.
- Copy or print private keys or the 12 words. New accounts' words are shown only in a window on the owner's screen.

## Updating the network

One computer at a time, checking before each that all computers on duty are signing (`GET /api/v1/node/seat`: `onDuty.voting` minus one must still be at least `onDuty.needed`).

1. **Change and test in the work copy.** `npm test` in `ae-node`; `npm run test:e2e` for consensus or sync changes; `npx vitest run` in `ae-app`. Consensus changes get an adversarial review, and so does each fix pass.
2. **Push to `main`** on GitHub (no branches or PRs for this project).
3. **Servers:** `scripts/ops/update-server-node.sh` (database copy, stop, build, start, wait until on duty). The header has the push and ssh commands.
4. **Matt's computer:** `scripts/ops/update-this-computer.ps1` (Ctrl+C sign-off, database copy, git pull, restart from the desktop, wait until voting).
5. **A change to the wallet only** (nothing in `ae-node` or `sdk`, no new packages): `git pull` in the live copy is enough. The wallet runs from source and picks it up in the browser; the node keeps running.
6. **Laptops:** their owner presses Ctrl+C in the node window, closes the wallet window (and the old miner app window, if one is still open), runs `git pull` in `alignment-economy-code`, and double-clicks `start-home-network.cmd`.

**A change to how blocks apply (chain rules) needs no reset.** Old blocks must still replay exactly as before.
- Add the new version to `RULES_UPGRADES` (`core/rules-upgrade.ts`).
- Put the new behaviour behind `upgradeActive(db, version)`.
- Bump `CHAIN_RULES_VERSION` and add the old one to `REPLAYED_UNCHANGED`.
- Keep schema migrations additive.

How the switch happens:
- The new rules switch on at one block, the same on every computer, once every computer on duty runs them, or 12 hours after the updated ones alone could make blocks. `GET /api/v1/status` shows it under `rules`: `upgrade.state` is blocked, waiting, open or done.
- A computer still on the old version stops at the switch block until updated, then catches up.
- A computer that has run the new version won't start the old code on that database, so rolling one back needs its backup.

A change that cannot replay old blocks unchanged needs a new genesis (a new network): warn Matt first.

## Recent changes (December 14, 2026 to January 1, 2027)

- January 1, 2027, **old code removed** (no new network, no chain rules change; each computer picks it up at its next update): the court, vouches, verification reviews and evidence files, the December 23 proof of human, inheritance, the old miner tiers and queue. Node: `src/court/`, `src/verification/`, most of `src/human/` and their API routes are gone; a block still has a place for vouch, panel and court operations, checked exactly as before and then skipped (`core/consensus/closed-lanes.ts`), and their tables stay, empty (`db/court-tables.ts`, `human/tables.ts`). Checked: a node with the new code rebuilt all 711 blocks of `ae-family-3` from the servers with the same state fingerprint as Matt's node, and four day changes on a copy of the database came out the same under old and new code. App: the old court, review, evidence and vouch calls and screens' leftovers are gone; balance history and block pages name the add chain's entries, and a block page shows account numbers in full; a paused recurring transfer says why. SDK 0.7.0 drops the court and vouch calls. API list (`docs/openapi.json`) now has the `/people` routes. Old network files deleted on this computer and both servers, and the old `ae-miner` build folders.
- January 1, 2027, **both servers on `ae-family-3`**, voting (3 computers, 2 needed): a new account each (Matt's wife's and son's, added by Matt's invites), made with `scripts/ops/server-account.mjs` and joined with `scripts/ops/server-join.sh`; `validator:register` takes `--invite-file`. `update-server-node.sh` and `update-this-computer.ps1` now copy `ae-family-3.db`.
- January 1, 2027, **`ae-family-3` started** on Matt's computer (see "Right now"): `ae-family-2` stopped on both servers (services off, final database copies kept); `scripts/ops/new-network.mjs` made Matt's new 12 words in a window on his screen, this computer's node keys, the genesis file (one founder, every setting written in, since newer settings otherwise read as the build's defaults) and the settings.
- January 1, 2027, **the add chain** (needs a new network; plan, rules and settings in `docs/add-chain-plan.md`, relaunch steps in `docs/relaunch-add-chain.md`). Matt's design of the same day:
  - **Joining:** every new account is added by an existing one with a one-use invite code (7 days). The chain records who added whom, back to a founder (an account in the genesis file). No wait, no cap; fast adders show under Leads as a data point. A business account can be added but adds nobody and gets no daily points.
  - **% human is gone.** A person is 100% from the moment they are added, a business 0. No reviews, vouches, test cases, re-checks or court.
  - **Node bonus:** 144 earned points a day to each person whose computer signed 99% of the day's blocks on time (its vote in the next block's certificate). One per person.
  - **Fees:** 20% to a finder pot, 80% to a miner pot. Once a day 60% of the miner pot goes to one winner drawn by tickets (one per node-bonus day in the last 30), 40% evenly to that day's node-bonus earners.
  - **Flags:** a 1,440-point deposit from savings. The case goes up the add chain: the adder is asked but never decides; the first established account (90+ days) above it decides, 7 days a step; with nobody eligible, the founder. Real: the deposit goes to the flagged person. Fake: the account closes and its savings burn, the deposit comes back, the adder loses 360 daily points per day the fake was active (half if the adder flagged it), taken from future daily points only, and the flagger is owed a 1,440 bounty from the finder pot (capped at the penalty, none for flagging your own add, queued when the pot is empty).
  - **Paused:** the people a fake added are paused (no daily points, savings untouched, can't add or flag) until an established account adds them back, which makes it responsible from that day. Not re-added in 120 days: closed as fake, and their own adds pause in turn.
  - **Node:** `ae-node/src/people/` (tables, invites, adds, cases, pots, node bonus, pause and close), `human/operations.ts` and `apply.ts` (the six operations), `api/routes/people.ts` (`/api/v1/people/...`). Old vouch, panel, court and December 23 operations are refused (their code and routes were removed the same day, see above). Tests: `people-add-chain`, `people-pay`, `people-api`.
  - **App:** People page (add a person, your invites, people you added, add someone back, how you joined, flags), a case page, Flag an account, Create Account asks "Who is adding you?" (the invite link fills the code in), wallet notices when paused or points are held back. Mining: Dashboard shows blocks signed today and tickets, Income the pots and drawings, Leads fast adders, the account report who added it and whom it added. Prove Human, Court, Reviews, Checks and Compare are gone.
  - **SDK:** `sdk/src/invites.ts`; `registerAccount` and `createAccount` take `inviteCode`.
  - **Review fixes** (same day, after an adversarial review; table in `docs/add-chain-plan.md`, tests in `people-review-fixes.test.ts`): each account stores its founder and depth, so a flag never walks a long chain; a bounty is paid only as the adder's penalty is actually collected; an invite carries proof of its code (`inviteProof`); a closing account pauses all its adds; one open flag per flagger instead of per account; another founder decides a founder's own add, and nobody gets a bounty for deciding their own flag.
  - **Second and third review fixes** (same day): one decision settles every flag on an account, so a decider cannot pick which flagger wins; the bounty goes to the first open flag's flagger that is neither the adder nor the decider; the self-report half-off needs the adder's flag to be the first open one; a deposit a fake was given by a wrong "real" decision comes back when it is found fake; a paused account can be added back while a flag is open, but not after its 4 months run out, and a re-add never moves a case away from its decider (only off the new adder, if it was deciding); `GET /people/bounties` fixed; paying bounties reads only the ones with something to pay. The third review found no halts, divergence or points created.
  - Checked on a practice network (January 1): invite, join with the code, used code refused, flag by the adder, found fake, 180 daily points held back, no bounty; after the fixes, an invite with its proof.

- `d35c692` Every miner's computer keeps the record (no stake, no commands; on duty at 90% human, stays down to 50%).
- `81b8389` The network recovers by itself after an outage and the apps say when it is paused.
- `8a00d91` Every computer connects to every other one, not only to the first.
- `79b4baa` The three windows (node, wallet, miner app) say in plain English what is happening.
- `df8365a`, `b5a7b46` Recurring transfers: pick how often (daily, a weekday, a date, the 1st Tuesday), pay once, choose earned or daily points.
- `6524de0` Standing orders: recurring transfers the network pays by itself, wallet off (chain rules 2026-12-20.1, no reset).
- `a74fa23` Miner app: All Accounts page (sort, filter, search, Challenge button).
- `e2a3471`, `33692de` Contacts like a phone's: save an account number under a private name.
- `d7c439d` Both apps list every court case on the network.
- `6722bd6` Juries only from miners who still take part, switched on at block 7,833 with no reset (chain rules 2026-12-21.1, schema 37). Also the general rules-switch tool above.
- `addbbaf` The wallet and miner windows no longer stop when the node says "too many requests".
- `e0ea39c` Fees only to miners whose computer is on duty (voting or standing by), from the block after the switch (chain rules 2026-12-21.2, switched on at block 8,378 with no reset; `mining/rewards.ts`, test `fee-duty.test.ts`). Until then the two 0% miners and 754aa9b7... (no computer) took a share of every fee: about 10% of the 10,329 points paid by block 8,079. With no miner on duty the pool keeps the fees for the next block.
- December 22, wallet: tap the balance to see it for each past day like a bank statement (`/balance`), tap the % for the same (`/share`). Points are always written in full with commas and two decimals (no 1.4M) in both apps, and the Send and recurring amount boxes show commas while typing (`AmountInput.tsx`; the page still gets the plain number). Read-only on the node: `core/balance-history.ts` reads the balance log for `GET /accounts/:id/balance-history` and `/share-history`. Not a chain rule: no switch, no reset, and a computer needs it only for its own wallet.
- December 24: **proof of human replaces new court cases** (chain rules `2026-12-23.1`, schema 38, switch with no reset; plan and every review change in `docs/proof-of-human-plan.md`, code in `ae-node/src/human/`, see `docs/ARCHITECTURE.md`). Nothing changes until the switch (`GET /human/status` says `active`). Then:
  - **Flags:** anyone may flag an account by locking 4,320 earned points; its daily points pause until a re-check by 3 drawn miners (24 hours each) scores it at 50 or more. Fail or no answer in 30 days: the flagger gets the deposit back plus a finder share (none when the account was quiet anyway, or its check got too few scores). Waits between checks grow 7, 14, 28, 56, 112 days (28 at most on same-person flags).
  - **Same-person flags** name two accounts and pause the newer. Its pair check draws 3 miners (plus 2 alternates); each meets both accounts within 72 hours and answers one person or two. Most say two: both free, that pair can't be flagged again for 180 days, and half the deposit goes to the paused account (half burns). Most say one: the newer stays paused. An account that stays away from most of the miners pauses itself; each account's waits count only the checks it asked for. A flag can't be taken back once a check of it is asked for.
  - **Two-key proof:** signing one message with both keys closes the newer account and takes back what it paid the older.
  - **Test cases** (`canary.makers`, empty at launch) grade miners; Tier 2 rests on their pass rate. A lottery ticket per finished check. Scores hold 180 days, then fade 10% a month unless checked again.
  - **Miner app:** My checks, Flags, life-fingerprint reports (Accounts → Report, Compare, Leads), lottery tickets and test cases on Income. **Wallet:** a notice when paused, Flags, Confirm a meeting, Close a second account. Both: Old court cases in place of Court. The shared code is `lib/human-ops.ts`, the same file in both apps (`ae-node/tests/human-app-signing.test.ts` checks it). The miner app now needs `qrcode` (`npm ci` in `ae-miner` after pulling).
  - Court cases filed before the switch finish under the old rules (the three due December 28 included; `court-chain.e2e.ts` files a case on the old rules, switches, then runs its trial and appeal on three computers). Twelve adversarial reviews before the push.
- December 26, **one app** (`e3ccc93`): the miner app is part of the wallet. Mining pages live under `/mining` (Dashboard, My checks, Reviews, All accounts, Leads, Income, Old court cases) and show only for a miner; any other person gets Become a miner, a business nothing. On a computer screen a sidebar lists everything and shows the full account number on one line; phones keep the bottom tabs, with Mining in More. One sign-in: the wallet's (a validator's key file can sign in at `/sign-in/key-file`). Flags is one page (miners also see every flag on the network). The jurors' court stays its own page under Mining. `ae-miner/`, its window (port 5174) and its scripts are gone; `update-this-computer.ps1` closes an old miner window if one is open. The miner app's saved notes, theme and court tab lived under its own address and don't carry over.
- December 26, wallet (no node change, no switch):
  - **The amount typed is what arrives.** Send and recurring transfers add the 0.5% fee on top, and for daily points from an account not fully proven human also the part that burns (`lib/fees.ts` mirrors the node's `deriveSpendValue`; the chain still deducts both from what is sent). Send shows They get, Fee, You pay. Existing standing orders keep the amount they were set with, so a 720 order now shows 716.40 arriving.
  - **Send asks only who, how much and which points** (Earned first). The in-person payment screens are gone (the node still accepts one). "This account is a human" has an i that explains it.
  - **Tagging:** a product is a name and its maker's account number; the wallet sends the chain's required category as `product`.
  - **Confirm a meeting** shows on Prove Human while a drawn miner has to review you; **Close a second account** shows on a same-person flag. Neither is in More any more.
  - **Business accounts:** Create Account asks who the account is for. "A business or group" opens a `company` account: it gets and sends earned points, gets no daily, supportive or ambient points and has nothing to prove (white paper section 2).
- December 22, both apps: the white view reads properly on every page. `index.css` (`html.light`) now gives every color name its own white-view value instead of overriding single classes, which missed see-through ones (white text on white, dark grey boxes). `whiteView.test.ts` in each app fails when a page uses a color the white view does not cover or that is too faint. Also: the wallet keeps to a centered column on a big screen, the miner app's menu stays in view, and pages open at their top.

## Open items

Things to fix or watch, roughly in order:
- **Add chain** (January 1, 2027):
  - **Bring the laptops onto `ae-family-3`** (git pull, new genesis, start, join with an invite, Become a miner). The servers are on it. `docs/relaunch-add-chain.md` has the steps.
  - **Known limits** (`docs/add-chain-plan.md`): a proposer can leave a valid vote out of the certificate, and a late vote can miss it, either costing that block toward the 99%; the proposer of the day's last block has 1 bit of choice over the drawing's seed; a re-add moves a whole branch in one statement; a case that reaches a founder has no deadline.
  - **Open decision: the finder pot only fills.** It takes 20% of fees and pays only bounties, which are capped by penalties collected, so most of it will sit unused.
  - **At the next new network:** take out the three closed lanes (vouch, panel, court) from the block format and their empty tables (`db/court-tables.ts`, the December 23 tables in `human/tables.ts`, the vouch and panel tables in `db/schema.ts`). Not before: it changes the block format and the state fingerprint.
  - **A continuation copies the add chain's block heights as they are** (`adds.added_height`, cases' opened and decided heights, `bounties.created_height`) instead of renumbering them, so after a restart from a stopped chain the order of who flagged first can come out wrong. Fix before anyone needs `docs/recover-a-stopped-chain.md`.
  - `sdk/tests/sdk.test.ts` "createAccount end-to-end" fails since the add chain: it needs an invite code.
  - Seats still read the percent-human column (100 for a person, 0 for a business), so a business's computer cannot keep the record.
  - `sdk/tests/platform.test.ts` needs `npm install` in `platform-server` first.
- **One request limit for a whole computer.** The node allows 200 requests a minute per address, and everything on one computer (every wallet and miner tab, the windows) shares it. Many open tabs make the apps show errors for up to a minute. Fix: let the computer's own apps skip the limit (a node change and restart).
- **Email alerts** when a computer stops or the network pauses (Matt asked for them with the first server).
- **GitHub CI:** the "two halves" test in `peer-connections.test.ts` is flaky.
- **The rules switch's 12-hour wait** starts over if an updated computer briefly drops off (it can only delay a switch).
- **A continuation** (`docs/recover-a-stopped-chain.md`) gives no on-duty credit to computers left off its list, by design.
- **Packaged desktop apps** cannot join a shared network yet; run from source.
## Open decisions (judgment calls for Matt, not bugs)

*White paper departures*
1. **Payments by people under 100% human:** the code discounts down (the seller receives `amount × percentHuman`, the rest burns); the paper's bread example grosses up. Matt decided the code is right; the paper needs editing. Earned points are never discounted. Since December 26 the wallet sends enough to cover the burn and the fee, so the amount typed is what arrives (the chain rule is unchanged).
2. **Settings change** by more than two thirds, by head, of the people whose computers kept the record in the last 30 days, in place of the paper's citizen referendum.
3. **Miner pay and uptime:** the paper asks for 90% node uptime. The add chain pays a node bonus for signing 99% of the day's blocks on time, one drawing ticket per bonus day, and bounties.

*Consensus and identity*
4. A proposer can withhold its block to pick between two random seeds (1 bit per height).
5. Account proof of work (20 bits) is cheap for a GPU farm and slow on a phone.
6. The rebase counts every active person equally, whatever their percent human.
7. Proposer weight still reads each miner's old accuracy record, which nothing fills any more, so every proposer weighs the same (100).
8. **Tags last one day:** supportive tags count for the day they are made, so a person re-tags every day or those points lapse. The paper (3.2) has them flow daily to goods in active use until changed. Carrying tags over would be a chain-rule switch.

**Known engineering limits:** no privacy layer (payments, balances and ambient tags, which are places and times, are stored in plain text); rate limits live in memory and reset when a node restarts; sync cannot serve an 8 MiB block once the validator set passes about 5,000; inheritance (`core/inheritance.ts`) is signed and checked but nothing calls it; an outside advisor recommended moving consensus to CometBFT (not started, awaiting Matt). Full detail: `docs/STATE-OF-THE-CODE-2026-10.md` (December update).

## What this project is

The Alignment Economy is a new economic system designed to replace the broken incentive structures of both fiat money and cryptocurrency, developed as a 501(c)(3) nonprofit. This codebase is the working prototype of the full platform.

Human economies have gone through three eras: **Capture** (take by force), **Convince** (take by manipulation) and now **Coordinate** (align incentives so cooperation wins). Every measuring stick humans built could only see lower-order needs; it couldn't see a mother's work, a teacher shaping a mind or a neighbor holding a community together. The AE fixes the measuring stick. The real enemy is entropy, not other humans.

## How the AE works

- **Daily points (1,440/day, "Active" in the code):** every active individual gets them; they expire every 24 hours, so they circulate instead of being hoarded.
- **Supportive points (144/day):** flow to the durable goods a person uses (tagged in the wallet), rewarding durability.
- **Ambient points (14.4/day):** flow to the spaces a person spends time in, presence-based funding in place of taxes.
- **Earned points:** anything received from another person. They can be saved without limit.
- **Paused accounts don't mint.** Every person in good standing gets the full daily mint. A paused account gets none until someone adds it back; an adder who let a fake in has its next daily points held back. (The old rule, a daily-point spend delivering `percentHuman / 100`, still exists in the code but every person is 100.)
- **Daily schedule (fixed EST, UTC-5, no daylight saving):** 3:59 AM expire daily points, then the rebase; 4:00 AM mint. The minute between is a blackout for daily-point payments. Driven by block timestamps, so every node runs it at the same block.
- **Rebase:** a daily adjustment of earned and locked balances that keeps everyone's share of the economy constant as people join (no first-mover advantage, no deflation trap). Target 525,600 points per person (1 minute = 1 point).
- **Proof of human is the add chain:** every account is added by someone already on it, back to a founder. A flag goes up that chain to an established account; a fake costs its adder daily points and pays the finder (`docs/add-chain-plan.md`).
- **Miner pay:** 144 earned points a day for a computer that signs 99% of blocks on time, one ticket a day for the daily drawing of the miner pot, and bounties from the finder pot.

## How the code is built

- **Packages:** `ae-node` (backend and chain), `ae-app` (the app: wallet, and Mining for miners), `sdk`, `explorer`, `platform-server` (custody server). Handoff map: `docs/ARCHITECTURE.md`. Operators: `docs/running-a-node.md` (including "Who keeps the record" and "Every setting").
- **Stack:** TypeScript, Express 5, WebSocket (`ws`); Vite + React + Tailwind; SQLite (`node:sqlite`, WAL) behind store interfaces (`ae-node/src/core/stores/`) so Postgres can replace it.
- **Crypto:** ML-DSA-65 (post-quantum) for accounts; Ed25519 for node identity, consensus votes and VRF keys (`@noble/*`). Consensus votes are not post-quantum.
- **Consensus:** custom Tendermint-style BFT (`BftDriver`, `BftRuntime`, `BftBlockProducer`, `RoundController`). Quorum `floor((n + floor((n-1)/3))/2) + 1` by count: 2 of 3, 3 of 4, 4 of 5, 4 of 6, 5 of 7; with exactly two on, one votes and one stands by. Who is on duty: `core/consensus/seats.ts`; silent computers go off after `max(30, 10 × voters)` blocks. Double signing keeps a computer off duty about 30 days, costing no points.
- **State is a function of the chain:** every consensus table is in the state root, which is in the block hash; a node votes NIL on a mismatch and stops on a committed one, naming the table.
- **Home network on Windows:** `start-home-network.cmd` (`scripts/home-network.ps1`) builds and opens the node, wallet and miner windows; `-Technical` shows the JSON log. Plain-English log lines: `ae-node/src/node/plain-log.ts`; app windows: `scripts/app-window.mjs`.
- **Tests (January 1, 2027, after the old code came out):** 1,713 `ae-node` unit tests plus 2 smoke chains, all green (`closed-lanes.test.ts` checks old-lane operations are still checked, then skipped; the "two halves" test in `peer-connections.test.ts` and a Windows temp-folder lock in `plain-log.test.ts` fail now and then and pass alone); `chain-recovery.e2e` and the three-computer LAN script (`scripts/test-lan-multi-validator.mjs`) pass; the app 298; the SDK 26 (its `createAccount` test needs an invite now, see Open items). From `ae-node`: `npm test` (unit + smoke), `npm run test:unit`, `npm run test:smoke`, `npm run test:e2e` (every `*.e2e.ts`, one at a time). Never add `--test-force-exit` on Windows. Test networking with real LAN addresses (`new RealNet(people, undefined, lanAddress)`), never only 127.0.0.1.
- **Scaling roadmap:** SQLite to ~10,000 people; Postgres and a single-SQL rebase to ~1M; sharded state and a published rebase multiplier to ~100M; a state tree and thousands of validators to 5B. Keep business logic out of storage, the rebase free of cross-account dependencies, and block production separate from consensus.

## Development approach

- Every new feature needs a test of the happy path and one of the main failure.
- Test fixtures use neutral names (`validator-1`, `alice`, `bob`, `candidate`); no real identities in source.
- Add and New buttons show whether a list is empty or full; pickers allow someone not listed.
- Mobile-responsive; make it look real and polished, it gets shown to funders.
- UI copy: spell out "Alignment Economy", "Daily" not "Active", "People" (the old "Prove Human" page is gone), full account numbers, back buttons, no vendor names.

## Matt's preferences

- He is a strategy consultant, not a developer: explain in plain language, and show progress he can see.
- Preserve his voice in any copy; don't make it sound like AI wrote it.
- No em dashes: use commas or parentheses.
- Concise, punchy, no hedging or filler.
- When he asks for an honest assessment, give the honest worst case.
- Small edits go straight to `main` and get pushed.
