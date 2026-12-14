# Recover a stopped chain

What to do when the chain has stopped for good because too many validators are
gone, or because the only computer left on does not let the others back in. About 30 minutes with everyone in the same chat.

## What happened

A block takes the votes of two of three computers keeping the record, three of
four, four of six (`core/consensus/quorum.ts`). Computers that are shut down
properly hand over first and are no trouble. But if too many vanish at the same moment, and for good (a fire, a power cut that
kills two old laptops), no block can get enough votes. That includes the one block that could remove them, so the
chain cannot fix itself.

Nothing is lost. Nothing forks. The chain just stops at its last block, and
every surviving node still holds the state as of that block.

| Keeping the record | Can vanish at once and the chain keeps going |
|---|---|
| 1 (two on: one votes, one stands by) | 0 |
| 3, 4 or 5 | 1 |
| 6, 7 or 8 | 2 |

**This is not the doc for a validator that is just offline** (a reboot, a
trip, a flat battery). Bring it back and the chain carries on by itself. Use
this doc only when the missing validators are not coming back.

## How recovery works

One surviving operator exports the state at the last block into a new genesis
file. Everyone who is staying starts a fresh node from that same file. The new
chain starts exactly where the old one stopped: the same balances, verification
scores, vouches, miners and settings. You choose which of the computers signed up on
the old chain start the new one. It gets a new network id.

Every node checks the file when it starts, against its own database of the
old chain: the old chain's last block, its recorded state fingerprint (the
state root), and every row the file carries must be exactly what that database
holds. The file cannot vouch for itself: anyone can edit it and recompute its
fingerprints, so a file that was changed by accident or on purpose does not
start on a node that still has its old database.

A brand-new operator who never ran the old chain has no old database. Their
node can only check that the file is consistent with itself, so they start it
by saying so on purpose (`trustContinuationFile`), after comparing the spec
hash with the operators who do have one.

## Before you start

- Agree who is staying. Each staying operator needs their own keystore (the
  same file they validated with before). Keep the signing record next to it
  (`<keystore>.last-signed` and `.last-signed.b`); it is bound to the old
  chain, so the new chain starts it clean, and nothing needs deleting. See
  [The signing record](running-a-node.md#the-signing-record).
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
  id. A dropped account keeps its points; only its computer is signed off, and it can come
  back by itself if its owner is at least 90% human (below that, they need a new review first). Leave `--drop`
  out if nobody is being removed (for example when the missing validators will rejoin
  the new chain later).
- `--add` lists account ids whose computer was signed up but off duty when the chain
  stopped, and that should start the new one. You need it when the only computer that was
  on is the one that is gone. The tool prints who is signed up.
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

Each operator who ran the old chain checks it against their own old database:

```
npm run chain:export -- --check ./recovery/genesis.json --db ./data/ae-node.db
```

(`--db` is your database of the old chain. Leave it out and the tool reads
`previousChainDbPath`, or else `dbPath`, from `./node-config.json`.) It prints
`verified against <your database>` and the spec hash. If it refuses, read the
message: anything other than a height problem means the file was edited or
made from another chain.

**If your old database is one block behind the exporter's.** That is normal:
the chain stopped while that last block was still reaching everyone. The file
carries that block and its commit certificate, so your node replays it on a
throwaway copy of your old database (your database itself is never changed)
and checks the file against the result. The block must build on your own
newest block, pass every check catch-up sync makes, and be signed by
enough of the validators your own database holds, so you still vouch with
your own records, not the exporter's word. This needs the same software
version the old chain ran. A file made by an older `chain:export` does not
carry the block; ask for it to be exported again.

**If it is two or more blocks behind**, it cannot vouch for the last block.
Start that old node once next to the exporter's old node so it catches up,
stop it, and check again.

An operator with no old database (a new validator) runs

```
npm run chain:export -- --check ./recovery/genesis.json --trust-file
```

which checks the file only against itself.

Read the list it prints: who starts the new chain, who was added and who was
dropped. Anybody could make a file that lists only their own computer.

Everyone reads out the spec hash. Every hash must match the one the exporter
saw. If one differs, that person has the wrong file.

You may delete a validator from the file's `continuation.validators` list by
hand instead of re-exporting with `--drop`. Nodes refuse a list with a computer that
was not signed up on the old chain, or that could not keep the record there. After a hand edit, everyone runs `--check` again
and compares the new hash.

## Step 5: start fresh nodes from the file

On each staying machine:

1. Keep the old database. Rename it rather than deleting it: it holds the old
   chain's full history, which the new chain does not carry.
2. In `node-config.json`, set `genesisConfigPath` to the new `genesis.json`,
   `dbPath` to a new file (for example `./data/ae-node-r2.db`), and
   `previousChainDbPath` to the old database (for example
   `./data/ae-node.db`). Keep the same `nodeKeyPath`, `bftLocalAccountId` and
   `nodeId`. (Environment variables work too: `AE_PREVIOUS_CHAIN_DB_PATH`.
   Every setting is listed in
   [running-a-node.md](running-a-node.md#every-setting).)
   The node only reads the old database, never changes it.
3. Start the node as usual.

A new validator with no old database sets `"trustContinuationFile": true`
(or `AE_TRUST_CONTINUATION_FILE=1`) instead of `previousChainDbPath`. A node
that sets neither refuses to start from a continuation file and says which to
set.

The log shows `Applied genesis spec` with `continuing <old network> from block H
(state verified against <old database>)`, or `(file trusted, ...)` on a new
validator. A node that says the file "does not continue your database of the
stopped chain" was given an edited file, a file from another chain, or the
wrong old database; get a fresh copy and check the hash again.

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
- whose computer keeps the record (the ones in the file vote from the first block,
  everyone else starts off duty and comes on by itself), penalties for signing
  twice, and the counters that stop old signed requests from being replayed
- the day counter and where the daily cycle was
- the court: every case, post, jury, held stake and deferred payout. Heights
  are renumbered for the new chain. A sealed vote names the old chain and
  could never be revealed, so a case whose jury was voting or revealing gets
  a fresh jury round: that round's jurors get their stakes back in full, and
  earlier rounds stay as they were (`src/court/continuation.ts`)

If the chain was stopped across a daily boundary (08:59 UTC), the new chain's
first block runs the missed cycles (expire, rebase, mint), exactly as a node
does when it comes back after being offline.

## What does not carry over

- Block and transaction history. The old database keeps it; keep a copy.
- Payments that were waiting and never made it into a block. Send them again.
- Things each node keeps for itself: contacts, recurring transfers, vouch
  requests, and uploaded evidence files (a separate file next to the database).
- Double-sign cases about the old chain, and the old chain's list of
  double-signs already punished. The new chain only judges votes signed after
  its own genesis, so nobody can use a validator's old votes against it, and a
  real double-sign on the new chain is never mistaken for an old one that was
  already punished.

## Why the network id has to change

Everything a person signs (payments, signed requests from the wallet and the
miner app, vouches, miner sign-ups, panel scores, tags, account sign-ups and
validator sign-ups) names one chain: its network id and its genesis block. The
new chain has a new genesis, so nothing signed for the old chain is accepted on
the new one, and anything still waiting on the old chain has to be signed
again. A new network id on top of that keeps the two chains apart for people
and tools that only show the id; the tool refuses to reuse the old id, and
nodes refuse a file that tries.

The wallet and the miner app read both values from the node, so reopen them
after the switch.

## Not needing this again

- Have more computers on. With three, any one can vanish; with six, any two at once.
- Shut computers down instead of cutting their power: then they hand over first, and
  the rest carry on however few they are.
