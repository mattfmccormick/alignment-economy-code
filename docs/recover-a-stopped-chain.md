# Recover a stopped chain

What to do when the chain has stopped for good because too many validators are
gone. About 30 minutes with everyone in the same chat.

## What happened

Every block needs votes from validators holding more than two thirds of the
stake. If validators holding a third or more of the stake are gone for good (a
lost laptop, an operator who left, a keystore nobody can find), no block can
get enough votes. That includes the one block that could remove them, so the
chain cannot fix itself.

Nothing is lost. Nothing forks. The chain just stops at its last block, and
every surviving node still holds the state as of that block.

With equal stakes:

| Validators | Can be gone and the chain keeps going |
|---|---|
| 1, 2 or 3 | none: every block needs all of them |
| 4, 5 or 6 | 1 |
| 7, 8 or 9 | 2 |

**This is not the doc for a validator that is just offline** (a reboot, a
trip, a flat battery). Bring it back and the chain carries on by itself. Use
this doc only when the missing validators are not coming back.

## How recovery works

One surviving operator exports the state at the last block into a new genesis
file. Everyone who is staying starts a fresh node from that same file. The new
chain starts exactly where the old one stopped: the same balances, verification
scores, vouches, miners, settings and validators, minus the validators that
left. It gets a new network id.

Every node checks the file when it starts: it recomputes the state fingerprint
(the state root) of everything in the file and refuses to start unless it is
exactly the fingerprint the old chain recorded at that block. A file that was
changed by accident or on purpose does not start.

## Before you start

- Agree who is staying. Each staying operator needs their own keystore (the
  same file they validated with before).
- If you can, plan for at least 4 validators on the new chain. New validators
  join the new chain the normal way once it is running.

## Step 1: find the survivor with the highest block

Each surviving operator asks their own node:

```
curl http://127.0.0.1:3000/api/v1/network/state-root
```

It answers with `height` (the node's newest block) and `stateRoot`. The node
with the highest `height` is the one to export from. Two nodes at the same
height must show the same `stateRoot`. If they do not, stop here: one of the
databases was changed by hand, and the `tables` list in the same answer shows
which part differs.

## Step 2: everyone stops their old node

Every surviving operator stops their node now (close its window, or Ctrl+C),
before the file is made, and does not start the old one again. The new chain
only accepts double-sign evidence about votes signed after its own genesis
time, which is the moment of the export; an old node left running keeps
signing votes for the old chain after that.

## Step 3: export

From `ae-node/` on that machine:

```
npm run chain:export -- --height <H> --out ./recovery/genesis.json --drop <account id>,<account id>
```

- `--height` is that node's newest block, from step 1. The tool refuses any
  other height, because a node only keeps its current state.
- `--drop` lists the account ids of the validators that are not coming back,
  separated by commas. `GET /api/v1/validators` lists every validator's account
  id. A dropped validator gets its stake back as ordinary points, with no
  penalty. Leave `--drop` out if nobody is being removed (for example when the
  missing validators will rejoin the new chain later).
- The new network id defaults to the old one with `-r2` on the end (`-r3` the
  time after that). Choose your own with `--network-id <id>`.
- The tool reads the database named in `./node-config.json`. Point it
  somewhere else with `--config <file>` or `--db <database file>`.

Before it writes anything, the tool checks that the node's state still matches
the fingerprint it recorded for that block, and it test-starts a throwaway node
from the file. It prints the old chain's last block, the new network id, the
validators that will run the new chain, and a **spec hash**.

## Step 4: send everyone the same file

Send `genesis.json` to every staying operator. It holds no private keys (only
public keys and balances), so a group chat is fine.

Each operator checks it:

```
npm run chain:export -- --check ./recovery/genesis.json
```

and reads out the spec hash. Every hash must match the one the exporter saw.
If one differs, that person has the wrong file.

You may delete a validator from the file's `continuation.validators` list by
hand instead of re-exporting with `--drop`. You cannot add one or change one;
nodes refuse a file that does. After a hand edit, everyone runs `--check` again
and compares the new hash.

## Step 5: start fresh nodes from the file

On each staying machine:

1. Keep the old database. Rename it rather than deleting it: it holds the old
   chain's full history, which the new chain does not carry.
2. In `node-config.json`, set `genesisConfigPath` to the new `genesis.json` and
   `dbPath` to a new file (for example `./data/ae-node-r2.db`). Keep the same
   `nodeKeyPath`, `bftLocalAccountId` and `nodeId`.
3. Start the node as usual.

The log shows `Applied genesis spec` with `continuing <old network> from block H
(state verified)`. A node that says the file "does not hold the state it claims"
has a damaged or edited file; get a fresh copy and check the hash again.

## Step 6: check

- New blocks appear within a minute of the validators finding each other.
- `curl http://127.0.0.1:3000/api/v1/network/state-root?height=5` gives the same
  answer on every node once they pass block 5.
- Wallets and the miner dashboard point at the new network the same way they
  joined the old one: give them the new `genesis.json`.

## What carries over

Everything in the state fingerprint:

- every account and its balances (earned, locked, and today's daily points)
- verification scores, vouches and their stakes, verification panels
- miners and their tiers
- registered products and spaces, and today's open tags
- protocol settings and their change history
- validators, jail terms, stake still unbonding after a validator left, and
  the counters that stop old signed requests from being replayed
- the day counter and where the daily cycle was

If the chain was stopped across a daily boundary (08:59 UTC), the new chain's
first block runs the missed cycles (expire, rebase, mint), exactly as a node
does when it comes back after being offline.

## What does not carry over

- Block and transaction history. The old database keeps it; keep a copy.
- Payments that were waiting and never made it into a block. Send them again.
- Things each node keeps for itself: contacts, recurring transfers, vouch
  requests, uploaded evidence files (a separate file next to the database), and court cases (the court runs on each
  node for now, not on the chain).
- Double-sign cases about the old chain. The new chain only judges votes signed
  after its own genesis, so nobody can use a validator's old votes against it.

## Why the network id has to change

Payments are signed for one network id. The old chain's history does not come
along, so on the same id an old signed payment could be played again. The tool
refuses to reuse the old id, and nodes refuse a file that tries.

Vouches, miner sign-ups, panel scores, tags and account sign-ups are signed for
the network id and the genesis block too. The new chain has a new genesis, so
anything of that kind still waiting on the old chain has to be signed again.
The wallet and the miner app read both values from the node, so reopen them
after the switch.

## Not needing this again

- Run at least 4 validators, so one can be gone without the chain stopping.
- When someone is leaving, remove their validator while the chain is still
  running (the normal deregister), instead of letting it disappear.
