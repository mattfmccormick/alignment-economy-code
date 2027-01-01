# Relaunch for the add chain (ae-family-2 to a new network)

The add chain (chain rules `2027-01-01.1`, schema 39, `docs/add-chain-plan.md`)
cannot replay the old network's blocks, so it needs a new network: new
genesis, new databases, new accounts, nothing carried over. Matt does the
reset himself.

**Done January 1, 2027:** `ae-family-2` stopped on both servers; `ae-family-3`
started on Matt's computer with `scripts/ops/new-network.mjs` (it replaces
step 3 below and writes the computer's settings). Both servers joined the same
day with `scripts/ops/server-account.mjs` (a new account from an invite, words
shown in a window on Matt's screen) and `scripts/ops/server-join.sh`. Still to
do: steps 4 to 7 for the laptops.

A node on the new code refuses an old database that has data in it, with a
plain message, so an old database is never opened by mistake.

## Before

| Step | Who | What |
|---|---|---|
| 1 | Matt | Pick the new network name, for example `ae-family-3`. |
| 2 | Matt | Decide the founders. Every account in the genesis file is a founder: at the top of the add chain, nobody above it, and the last step of every flag under it. One founder (Matt) means every flag ends with Matt. |
| 3 | Everyone | A new network starts everyone at zero, with new accounts: each person makes a new account with an invite code (Create Account), and writes down its new 12 words. |

## The day

| Step | Where | What |
|---|---|---|
| 1 | Every computer | Stop the node (Ctrl+C in its window; servers: `sudo systemctl stop` the node service). The old database stays where it is, untouched. |
| 2 | Every computer | `git pull` in `alignment-economy-code` (servers: their own copy). |
| 3 | Matt's computer | Make the genesis file for the new name (`docs/start-a-network.md`, terminal path `npm run genesis:init`, or the wallet's network setup). Founders only. |
| 4 | Every computer | Put the new `genesis.json` in Downloads and double-click `start-home-network.cmd`. It sees the newer network, asks to change to it, and starts a new database named after it. Servers: copy `genesis.json` and point their config at a new database path, then start. |
| 5 | Matt | Sign in to the wallet, open People, press **Add a person** once for each family member. Each code works once and lasts 7 days. |
| 6 | Each family member | Create Account with the code (the invite link fills it in). Then Become a miner, so their computer keeps the record. |
| 7 | Matt | `GET /api/v1/status`: every computer on duty. `GET /api/v1/people/status`: everyone in good standing. |

## What is different for people

| Before | Now |
|---|---|
| Anyone could make an account | Someone already on it adds you with a code |
| % human, reviews, flags with re-checks, the court | Gone. Being added is the proof. A flag goes up the add chain, 7 days a step |
| Miners split the block fees | 144 earned points a day for signing 99% of blocks on time, plus a daily drawing; 20% of fees fund bounties for finding fakes |
| Prove Human page | People page: add a person, your invites, people you added, add someone back, flags |

## What to watch the first week

- A computer that signs late, or whose vote a block leaves out, can miss the
  99% for the day (a known limit, `docs/add-chain-plan.md`).
- The drawing and the node bonus pay when the day rolls over (4:00 AM EST).
- Settings are in the genesis file and listed at `GET /api/v1/people/status`.
  Changing one later takes the usual settings vote.
