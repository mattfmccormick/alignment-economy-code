# The add chain (January 2027)

Replaces proof of human as drawn reviewers, % human scores, flags with re-checks,
pair checks, test cases and the old court (`docs/proof-of-human-plan.md`, kept as
history). Matt's decisions of January 1, 2027. It needs a new network: the rules
start at the first block, and a node refuses a database from an older network.

## The idea

Nobody signs up alone. An existing account adds every new one, and the chain
records who. Every account traces back to a founder account (an account in the
genesis file). If an account turns out fake, the account that added it pays, the
person who found it is paid, and the real people it added are paused until
someone vouches for them by adding them again.

## Parts

| Part | Rule | Code |
|---|---|---|
| Joining | An account adds someone by making an **invite** (`invite_create`): a random code only the two of them know. The new person's sign-up (an account registration) carries proof of the code. One use, 7 days. A registration without an invite is refused (genesis accounts are the roots). Any open, unpaused person can add, from day one, with no cap. A business account is added the same way and cannot add anyone. | `people/invites.ts`, `core/account-registration.ts` |
| Who added whom | `adds`: each account's current adder and since when, its founder and its depth (steps below the founder), kept current on every add and re-add; `add_history`: every add and re-add. | `people/adds.ts` |
| % human | Gone. A person is 100% from the moment they are added (the column stays, always 100 for people, 0 for businesses). No reviews, scores, fades, vouches or test cases. | |
| Node bonus | At the end of each day (3:59 AM EST), every person whose computer signed at least 99% of the day's blocks on time (its vote is in the next block's commit certificate) gets 144 Earned points, before the rebase. One per person: a seat belongs to one account. Not for a paused or closed account or a business. | `people/node-bonus.ts`, `core/consensus/seats.ts` |
| Fees | Every block: 20% of the fees into the **finder pot**, the rest into the **miner pot**. Once a day, at the end of the day, after the node bonus: 60% of the miner pot to one winner drawn by tickets, 40% split evenly among the day's node-bonus earners. Nobody earned it: the pot waits. The 20% Tier 1 share and the per-block split are gone. | `people/pots.ts`, `mining/rewards.ts` |
| Tickets | One per day a person earned the node bonus, counted over the last 30 days. | `people/node-bonus.ts` |
| Flag | Any open, unpaused person may flag an account (not a founder, not themselves) with a 1,440-point deposit from savings. One open flag per flagger per account, at most 20 open per flagger; several people may flag the same account. A decision is about the account, not one flag: "real" settles every open flag on it that this decider holds; "fake" settles all of them, and any decided real before. | `people/cases.ts` |
| Who decides | The case goes up the chain. The **direct adder** is asked and may answer (shown to the decider) but never decides. The decider is the first of the nearest 64 accounts above the adder that is **established** (90+ days old), open, unpaused, a person and not the flagger. It has 7 days; silence passes the case one step up. With nobody eligible there, the founder at the top decides and has no deadline; if that founder flagged the account or added it, another founder in good standing decides when there is one. | `people/cases.ts` |
| Real | The deposit goes to the flagged account. | |
| Fake | The account closes and its savings burn. Every deposit goes back to its flagger, including one an earlier "real" decision gave the fake (out of the fake's savings, as far as they go, before they burn). **Penalty:** the direct adder loses 360 daily points per day the fake was active (days since the adder added it, rounded up, at least 1), taken from its next daily points until paid, never from savings; half when the adder's flag is the first of the open ones; nothing when the adder is already closed. **Bounty:** the first open flag's flagger that is neither the adder nor the decider is owed 1,440 from the finder pot, never more than the penalty; none when the adder flagged first or when no penalty was charged. A flag decided real earlier gets its deposit back but no bounty. It is paid only as the adder's penalty is actually taken from its daily points (usually within a day); if the adder closes first, the unpaid part goes. An empty pot pays claims in order as fees come in. The fake's direct adds pause. | `people/cases.ts`, `people/pots.ts` |
| Paused | No daily, supportive or ambient points; savings untouched and spendable; cannot add, flag or earn the node bonus. An established account may add them again (`readd`) until the 4 months run out, and is responsible only from that day; not their flagger, and not anyone below them in the chain. A flag still open on them stays open with its decider, and the new adder is asked from then on; if the new adder was the one deciding it, it goes up the new adder's chain. 4 months with nobody: the account closes as fake (savings burn) and its own direct adds pause, each with its own 4 months (at most 100 such closes a block; the rest in the next blocks). | `people/adds.ts` |
| Withdraw | The flagger may take a flag back before a decision; the deposit goes to the flagged account. | |
| Leads | Accounts that added more than 3 people in the last 30 days are listed for hunters to look at. Not a rule: a data point. | API only |

## Settings (changeable by a vote, `config/defaults.ts`, `config/governance.ts`)

| Setting | Start |
|---|---|
| `people.finder_share` | 0.20 |
| `people.drawing_share` | 0.60 |
| `people.penalty_per_day` | 360 |
| `people.self_report_discount` | 0.50 |
| `people.bounty_points` | 1440 |
| `flag.deposit_points` | 1440 |
| `people.established_days` | 90 |
| `people.readd_window_days` | 120 |
| `people.step_days` | 7 |
| `people.node_bonus_points` | 144 |
| `people.node_bonus_uptime` | 0.99 |
| `people.ticket_window_days` | 30 |
| `people.invite_days` | 7 |
| `people.fast_adder_count` | 3 (leads only) |

## Operations (the `humanOperations` lane, signed by `accountId`)

| Type | Fields | Who |
|---|---|---|
| `invite_create` | `inviteKey` (Ed25519 public key from the code), `inviteProof`, `timestamp` | an open, unpaused person; at most 20 open invites |
| `invite_cancel` | `inviteId` | the inviter |
| `flag_open` | `targetId`, `noteHash` | see Flag |
| `flag_withdraw` | `caseId` | the flagger, while open |
| `case_answer` | `caseId`, `answer` (`real` or `fake`) | the direct adder (recorded) or the current decider (decides) |
| `readd` | `targetId` | an established, open, unpaused person; the target is paused |

An invite's id is `sha256("ae-invite-id\n" + inviteKey)`, first 40 hex. The code
is 20 Crockford base-32 characters (100 bits); its key is the Ed25519 key whose
seed is `sha256("ae-invite-code-v1\n" + code)`. A registration using it carries
`inviteId` and `inviteSignature`: that key's signature over the lines
`ae-invite-use-v1`, network id, genesis hash, the new account id and its type. A
copier who sees the registration in flight cannot reuse the code for another key.
`invite_create` carries `inviteProof`: the code's key signing the lines
`ae-invite-create-v1`, network id, genesis hash and the inviter's account id, so
someone who sees the operation in flight cannot put the same key on chain as
their own invite.

## Review fixes (January 1, 2027)

An adversarial review of the first version found these; each has a test in
`ae-node/tests/people-review-fixes.test.ts`.

| Found | Fixed |
|---|---|
| A flag walked the whole chain (seconds at depth 10,000, on every node), and past 10,000 steps found no founder | Each row stores its founder and depth; the decider search reads only the nearest 64 accounts, in one query |
| A bounty could be paid when the adder was already closed, or closed before paying | A bounty is paid only as the adder's penalty is collected; none without a penalty |
| Anyone who saw an `invite_create` could claim the invite first | `inviteProof` |
| A closing account paused only its first 1,000 adds | All of them, in one statement |
| A decider could add back a paused account it was deciding, then decide on its own add | A re-added account's open flags go up the new adder's chain, so the new adder never decides them (first fixed by refusing the re-add, which the second review showed could close a real person) |
| A friend holding the only flag on a fake blocked honest flags | One open flag per flagger, not per account |
| A founder could decide its own flag for a bounty, or its own add | No bounty for deciding your own flag; another founder decides when there is one |

A second review (same day) checked those fixes (including a random test of
founder and depth over thousands of joins, closes and re-adds) and found:

| Found | Fixed |
|---|---|
| With several flags on one account, the decider chose which flagger won: it could decide a friend's later flag fake (bounty to the friend), let the adder's late self-report halve its penalty, or decide an honest flag "real" and a friend's "fake" (the honest deposit burned with the fake) | One decision settles every flag on the account; the bounty goes to the first flagger that is neither adder nor decider; the half-off needs the adder to flag first; a deposit given to a fake comes back when it is found fake |
| A flag on a paused account blocked its re-add, and a founder has no deadline, so a real person could close at the end of 4 months while the flagger got the deposit back | A paused account can be added back while a flag is open; the flag moves up the new chain |
| A paused account could be added back in the block after its 4 months ran out | Refused once the time has run out |
| With two founders, the adder founder decided a flag on its own add | The flagging founder decides (it gets no bounty) |
| `GET /people/bounties` failed once a bounty existed | Fixed |
| Paying bounties read every waiting bounty every block (368 ms at 20,000) | Reads only ones with something to pay |

A third review checked the second pass: no halts, no divergence, no points
created. It found:

| Found | Fixed |
|---|---|
| A group could flag and close a fake's adder, re-add the fake under its own chain, and so move the fake's case from an honest decider to a friendly one, all in one block | A re-add moves a case only if the new adder was deciding it; every other case keeps its decider and deadline |
| A flag decided "real" by a friendly decider held first place for the bounty, and an adder's own "real"-decided flag gave it the half-off later | Only open flags count for the bounty and the half-off; a "real" one only gets its deposit back |
| Deposits of "real" cases on closed accounts were rescaled every day forever | Only while the account is not closed |

## Known limits

- **Uptime is read from commit certificates,** which need only a quorum of
  votes. A proposer can leave a valid vote out, and a slow computer's late vote
  may miss the certificate; either costs that block toward the 99%.
- **The drawing's seed** comes from the block that ends the day. Its proposer
  already knows the seed and the tickets, and by choosing its block's time (or
  withholding the block) it can pick between this seed and the next one: 1 bit
  of choice, like Open decisions 12 in CLAUDE.md.
- **A re-add moves a whole branch** (its founder and depth) in one statement:
  about 160 ms for 100,000 accounts below it. A group with 90-day-old accounts
  can make paused accounts to re-add when it wants (flag, decide fake, re-add),
  so a block could carry many; each costs it a fake's penalty.
- **A founder has no deadline,** so a case that reaches one waits until it
  decides. A sole founder decides on its own adds and re-adds; another founder
  does when there is one.
- **Flags in the same block** are ordered by case id, a hash the flagger can
  influence, so two flaggers in one block cannot be sure who is first.
- **A deposit given to a fake by a wrong "real" decision** comes back only out
  of the fake's savings; points it sent away meanwhile are gone.
- **The finder pot only fills.** It takes 20% of fees and pays out only bounties,
  which are capped by penalties actually collected, so most of it stays put.
  What to do with the rest is an open decision.

## Old lanes

Vouches, verification panels, the court and the December 23 proof of human are
gone. Their code was deleted on January 1, 2027, after ae-family-3 started. A
block still has a place for vouch, panel and court operations: block checks stay
exactly as before (core/consensus/closed-lanes.ts) and apply skips them, so a
node with the old code and one with the new agree on every block. Nothing sends
them any more: the wallet, the API and the node's peers have no way to. Their
tables stay, empty. The lanes and tables can go at the next new network, since
taking them out changes the block format and the state fingerprint.
