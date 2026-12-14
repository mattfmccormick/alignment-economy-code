# Running a node

Every machine runs the **same command**. What differs between machines lives in
a config file, not in the command you type.

```
npm run dev -- --config=./node-config.json
```

That replaces the twelve-environment-variable line that setup used to require.
That line was the single biggest source of setup failures: it is PowerShell-only
syntax, it embeds the keystore filename and a peer's IP address, and both of
those differ per machine and change over time. Every setting, its environment
variable and its default is in [Every setting](#every-setting) below.

> **Run at least 4 validators.** A block needs `floor(2n/3) + 1` validators
> (by count, not by stake). With 2 or 3 that is all of them, so one machine
> going down stops the chain, and a stopped chain cannot remove the dead
> validator (removal needs blocks). Four is the first size that survives one
> machine going down. See "How many validators you actually need" below.

> **Every chain needs a fresh database and a new genesis after a chain-rules
> change.** A node refuses to start on a database whose blocks were built
> under older rules (`CHAIN_RULES_VERSION` in `ae-node/src/core/network-id.ts`,
> currently `2026-12-09.18`).

---

## First time on a machine

**1. Prerequisites**: Node.js 22+ and Git.

```powershell
node --version; git --version
```

**2. Clone and build.** SDK first: the apps import it and fail to resolve
otherwise.

```powershell
cd $HOME
git clone https://github.com/mattfmccormick/alignment-economy-code.git
cd $HOME\alignment-economy-code\sdk;     npm install; npm run build
cd $HOME\alignment-economy-code\ae-node; npm install; npm run build
```

**3. Network files.** Two files, from an operator who already has them:

```
ae-node\testnet\genesis.json                    <- public, same on every machine
ae-node\testnet\keys\<your-account-id>.json     <- private, unique to you
```

Do not rename either. The node matches the keystore by exact filename.

```powershell
New-Item -ItemType Directory -Force $HOME\alignment-economy-code\ae-node\testnet\keys
```

**4. Config file.** Copy the example and edit the four marked fields.

```powershell
cd $HOME\alignment-economy-code\ae-node
Copy-Item ..\docs\node-config.example.json .\node-config.json
notepad .\node-config.json
```

- `nodeKeyPath`: path to YOUR keystore
- `bftLocalAccountId` and `nodeId`: your account id (the keystore filename
  without `.json`)
- `seedNodes`: the IP and port of a node already on the network. Leave `[]` if
  you are the first. One is enough: your node learns the others from it,
  connects to them directly and remembers them (see [How nodes find each
  other](#how-nodes-find-each-other)).
- `apiHost`: already `"0.0.0.0"` in the example, because other operators
  call a validator's API (registration, snapshot checks). See "Who can reach
  the API" below before you leave it that way.

**5. Start.**

```powershell
npm run dev -- --config=./node-config.json
```

Wait for `Node fully started`. Leave the window alone: that window *is* the
node.

---

## Every time after that

```powershell
cd $HOME\alignment-economy-code\ae-node
npm run dev -- --config=./node-config.json
```

That is the whole thing, on every machine, forever.

Wallet and miner, each in their own window:

```powershell
cd $HOME\alignment-economy-code\ae-app;   npm run dev   # localhost:5173
cd $HOME\alignment-economy-code\ae-miner; npm run dev   # localhost:5174
```

---

## Before you debug anything, check these four

Every multi-machine failure so far has been one of them. None were consensus
bugs, and all four are silent.

**1. Same commit on every machine.** Mismatched code computes different block
hashes, so peers reject each other's blocks and ban them.

```powershell
git log --oneline -1     # must match on all machines
```

**2. Network profile is Private, not Public.** Windows blocks inbound
connections on Public networks, and a firewall rule scoped to Private silently
does not apply. The node looks perfectly healthy and no peer ever connects.

```powershell
Get-NetConnectionProfile | Select-Object Name,NetworkCategory
```

Fix in Settings > Network & internet > Wi-Fi > (your network) > Private.

**3. Port 9000 allowed inbound**, on **every** machine, not only the one the
others have as their seed. Two machines that both refuse incoming connections
cannot reach each other, and then the network depends on the machine in the
middle:

```powershell
New-NetFirewallRule -DisplayName "AE Node P2P 9000" -Direction Inbound `
  -Protocol TCP -LocalPort 9000 -Action Allow -Profile Private
```

Administrator PowerShell. Once per machine.

**4. Seed IPs still correct.** LAN addresses change when you move network or the
router reassigns them. Nothing logs "the address you were told to dial no longer
exists"; the node just never peers.

```powershell
ipconfig | Select-String 'IPv4'
```

Set a DHCP reservation for each node in your router and this stops happening.

---

## How nodes find each other

You give a new node one address (`seedNodes`). From then on it looks after
itself:

- Every node tells the nodes it connects to which port it listens on, and
  passes on the addresses of the nodes it is connected to. Each node looks for
  8 connections, so on a network of up to nine machines every machine is
  connected to every other one, and any of them can go down without cutting
  the rest off from each other.
- Addresses that worked are kept in `<database>.known-peers`, next to the
  database, and tried again after a restart, also when the seed is off. It is
  a plain list; deleting it is harmless as long as `seedNodes` is right.
- A node that stops answering for half a minute is dropped and dialed again
  until it is back. The addresses in `seedNodes` are always dialed again,
  however many other connections there are.
- While no blocks come in, a node also tries the other addresses it knows, one
  at a time. Two halves of a network that lost each other find each other
  again that way.
- Nodes that are not validators and connected on their own can take at most 12
  of a node's 20 places. The rest are kept for validators and for nodes this
  one dialed itself, so a crowd of strangers cannot shut the network out.
- A home address (`192.168…`, `10…`) is only passed on to machines that are on
  a home network too. Elsewhere it means nothing.

`GET /api/v1/status` shows how many nodes yours is connected to
(`network.peers`). On a small network that should be every other machine. If it
is fewer, one of the machines is not reachable on its port 9000 (see the
firewall step above), or it is on another network: a machine behind a home
router needs port 9000 forwarded to it before machines outside can dial it.

Two or more nodes behind the same router need a different port each
(`p2pPort`), each forwarded to its own machine: from outside they share one
address. Between themselves, list them in `seedNodes` by their home address
(`192.168…`), because many routers do not let a machine reach its neighbor
through the outside address.

Machines on different versions of this can talk to each other, but only an
updated one tells the others where it listens. Update all of them.

---

## Who can reach the API

The API (port 3000 by default) listens on **127.0.0.1 only** unless you say
otherwise. That means only programs on the same computer can call it. The P2P
port (9000) is separate and is what peers use to sync blocks, so a node with a
private API still takes part in the network normally.

Open the API to other machines only when something needs it:

- other operators will run `validator:register --node http://<this machine>:3000`
  against you (you are an active validator they register through), or
- other operators will check snapshots against you
  (`snapshot.mjs verify --peer http://<this machine>:3000`) or curl your
  state root.

To open it, set `"apiHost": "0.0.0.0"` in `node-config.json` (or
`AE_API_HOST=0.0.0.0`), and allow the port inbound, Private profile only:

```powershell
New-NetFirewallRule -DisplayName "AE Node API 3000" -Direction Inbound `
  -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
```

Do not open it on a network you do not control. Every write is signed, and
private reads (contacts, scheduled transfers, vouch requests, tags) need the
owner's signature, but the public ledger, court records and network state are
readable by anyone who can reach the port.

**Browser pages.** The node only answers browser pages on its allow-list. The
default list is the wallet and miner dev servers (`http://localhost:5173`,
`5174`, `5175` and the same on `127.0.0.1`). The desktop apps add their own
entries for the node they start. If you serve the wallet from anywhere else,
add its origin:

```
AE_CORS_ORIGINS=https://wallet.example.org,https://miner.example.org
```

(or `"corsOrigins": [...]` in `node-config.json`). A page from any other origin
gets `403 CORS_ORIGIN_DENIED`. Scripts, curl and other nodes send no Origin and
are not affected. `*` allows every origin; do not use it on a node whose API
other people can reach.

**Behind a reverse proxy.** Every signed request covers the path it was sent
to. If a proxy serves the API under an extra path, for example the public
`https://example.org/ae/api/v1/...` forwarded to this node as `/api/v1/...`,
a client that signs the address it calls (the SDK, scripts) signs
`/ae/api/v1/...`, the node sees `/api/v1/...`, and every signed request fails
with `401 AUTH_INVALID`. Tell the node the part in front of `/api/v1`:

```
AE_API_PUBLIC_PATH_PREFIX=/ae
```

(or `"apiPublicPathPrefix": "/ae"` in `node-config.json`). A signature may then
cover either the public path or the path the node sees, so the wallet and miner
(which always sign from `/api/v1` on) keep working too. Leave it unset when the
proxy forwards paths unchanged. The value must start with `/`, may not start
with `/api/v1`, and is checked at startup; a bad one stops the node with a
message saying why.

**Verification photos and video.** When someone asks for a verification
review, the photos and short video they add stay on the node they uploaded
them to. Only each file's fingerprint (sha256) goes on chain, together with
this node's address, so miners on other nodes know where to fetch the files.
On a network with more than one validator, set the address other computers
use to reach this node's API, the part in front of `/api/v1`:

```
AE_API_PUBLIC_URL=https://node.example.org
```

(or `"apiPublicUrl": "https://node.example.org"` in `node-config.json`).
Until it is set, the node refuses evidence uploads with
`409 EVIDENCE_HOST_NOT_CONFIGURED`, because miners elsewhere could not reach
the files. A one-validator test network uses the local address instead. The
value must be a plain `http` or `https` address with no `/api/v1`, query
or `#`, and is checked at startup.

The files live in a database of their own next to the node's database
(`data/ae-node-evidence.db` for `data/ae-node.db`; move it with
`evidenceDbPath` / `AE_EVIDENCE_DB_PATH`). It is never part of consensus: not
in a block, not in the state root, not in peer sync, not in a snapshot. A full
evidence disk refuses uploads with a plain message and never stops the node
applying blocks. The node stores at most `evidenceQuotaMb` megabytes (default
2,048); each account holds at most 10 drafts and 20 MB, drafts nobody turned
into a review are deleted after two hours, and uploads from one internet
address share a cap. Back it up or not as you like: losing it only closes the
reviews whose files were on it.

What this does and does not protect: the node hands a file only to the person
who uploaded it, or to a miner the chain allows to score the review while it is
open, and deletes it when the review finishes, is withdrawn, or runs out of
time. It is access control on this one node, not end-to-end encryption:
whoever runs the node can read the files. If the node is offline, miners cannot
review the request and it closes at its deadline. Snapshot exports
(`npm run snapshot`) leave the files out.

---

## The signing record

A validator keeps a record of the last consensus message it signed, next to
its keystore: `<keystore>.last-signed` and a second copy,
`<keystore>.last-signed.b`. Before every proposal and vote the node checks the
record and writes the new slot to both files (flushed to disk) before the
message leaves the machine. That is what stops a validator that crashed and
restarted from signing a second, different vote in a round it already voted
in. Two different votes for the same round is double-signing, and it costs the
validator's whole stake (`consensus.double_sign_slash_percent`, 100), moved to
the fee pool.

The record belongs to the key, not to the database, and it is never part of
consensus. It is bound to the chain (network id and genesis hash) and to the
key, so a record for another chain is ignored. Entries whose block hash starts
with `none:` are placeholders: nothing was signed there, they only mark rounds
the key will never sign in.

Every vote is saved exactly one step past the save before it, so the save
after any copy, if it was a vote, was at most one round past that copy. A copy
can silently go back to its previous contents (a drive that acknowledged a
write and lost it, a sync tool or "previous versions" putting an old file
back), and the two copies then look like an ordinary record one save behind.
So on **every start** the node moves its record one round past its newest
good copy and rewrites it before it signs anything. A restart between heights
costs nothing; a restart in the middle of a height costs one round there. The
node logs it (info) each time.

Recovery keeps the lock in the good copy. If the vote that was lost was a
precommit for a block, the node forgets that lock: that is not a double sign
and cannot be slashed, but the node may then vote for a different block in a
later round of that height.

- **Never restore the record from a backup.** Back up the keystore, not the
  record. An old record lets the key sign again in a round it already signed
  in, which costs its whole stake. One copy restored from a backup is covered
  (every start moves past the newest good copy, and the node reports the copy
  out of step), but both copies restored together from one backup look like
  an ordinary record, and nothing can tell. Moving a validator
  to a new disk: stop it, then move the record as it is. If the record is
  lost with the disk, restore only the keystore and follow the steps in "If
  the record cannot be read" below.
- **Never copy the keystore and its record to a second machine and run both.**
  Two machines with one key will double-sign sooner or later, and the record
  cannot help: each machine only sees its own copy.
- **After you delete or reset the database, leave the record alone.** On a
  network the node follows the chain, syncs past the height in the record, and
  then signs again; until then it logs that signing is paused.
- **A private one-validator chain you reset on purpose** refuses to start while
  the record says it signed higher than the new database reaches (no one else
  can make those blocks), and says deleting the record is safe. That only
  happens on a chain marked private: the node's own chain with no genesis file,
  or `npm run dev:solo`. A config with `"soloNetwork": true` counts only with
  no `seedNodes` and on one of those chains (network id `ae-solo-...` or
  `ae-devnet-solo`); on any other network the node logs that it ignores the
  setting. `npm run dev:solo -- --reset` deletes the dev chain's record
  with its database. Anywhere else the node only warns and does not sign: a
  reset database may not know every validator, so it cannot tell whether
  other computers run the chain. Delete the record only if no other computer
  has ever run this chain with this key.
- **If one copy of the record is damaged, cut short, unreadable, missing, or
  out of step with the other** (restored from a backup, or replaced by hand),
  the start is the same: the node may have lost its newest vote, and moving
  one round past the good copy covers it. It never waits for the other
  validators, does not depend on what the database holds, and uses nothing
  from the copy that failed. It logs a warning (cut off by a crash, missing)
  or an error (damaged, unreadable, out of step); if it happens again, check
  the disk. A copy that cannot be read is retried briefly first (an antivirus
  or sync tool may be holding it).
  - If the rewrite at start-up fails (a full disk, permissions, a program
    holding the file), the node does not start until it can write the record.
    Fix the disk and start again; do not delete the record, the good copy is
    what keeps the next start safe.
  - A copy written by a newer version of the node (its checksum checks out,
    but this version does not know its format) stops the node: run the newer
    version. Older versions refuse to read a record this version wrote, so do
    not downgrade a validator.
- **A record an older version of the node wrote** (before this release) is set
  aside when it names another chain, which it should: this release needs every
  network to start from a new genesis. One that names this same chain means
  the old genesis was reused. The old format did not save every vote one step
  past the last, so a lost vote cannot be bounded, and the node refuses to
  start: start the network from a new genesis, or, only if the chain must be
  kept, stop the node, wait until the chain is past the height the message
  names (other validators have to make those blocks), then delete both files.
- **If the record cannot be read** (torn, edited, wrong format), the node
  stops rather than sign without it. If what is left shows it was cut off the
  very first time it was written, the message says deleting it is safe.
  Otherwise starting without it is only safe if this node has not voted in the last few minutes
  of the chain: stop it, wait until the chain has moved on by a block, delete
  both files, start again.

The file names do not end in `.json` on purpose: tools scan key folders for
`*.json` key files.

**The kept block.** Next to the record are `<keystore>.locked-block` and
`<keystore>.locked-block.b`: the block this validator last voted to commit, and
the votes that made it do so. After a crash it can vote for nothing else at that
height until it learns that the others settled on another one, so it has to be
able to show them that block. Leave the files alone. Losing them is never unsafe, but if every machine
lost power in the same instant it can leave the network waiting for a block
nobody has.

---

## When something is actually wrong

**`EADDRINUSE`**: an old node is still running.

```powershell
Get-Process node -ErrorAction SilentlyContinue | Stop-Process -Force
```

Careful: that kills every Node process on the machine, including the wallet and
miner dev servers.

**`Genesis mismatch`**: the database was built under a different
`genesis.json`. They are a matched pair. Delete the database and restart; it
re-syncs.

```powershell
Remove-Item .\data\ae-node.db* -Force
```

Leave the signing record next to the keystore alone when you do this (see
[The signing record](#the-signing-record)): on a network the node syncs back
up past it and signs again.

**`reason=banned`**: a peer rejected one of your blocks and banned you. The ban
is in memory only, so restarting the *banning* node clears it. Almost always
caused by check 1 above.

**Block height not moving**: a block needs `floor(2n/3) + 1` of the `n`
active validators, counted by head, not by stake. With two or three validators
that means all of them; with four, any three. With fewer, the network is
paused: the miner app's light turns amber, the wallet shows a banner, the log
says `PAUSED ... 2 of 4 validators are taking part and 3 are needed` once a
minute, and `GET /api/v1/status` gives the reason in `chain.state`:

| `chain.state` | Meaning |
|---|---|
| `running` | Blocks are being made. |
| `starting` | A new chain before its first block. |
| `catching-up` | This node just started or is fetching blocks it missed. |
| `paused` | No block for a minute. `validatorsPresent` and `validatorsNeeded` say how many are missing. |
| `cut-off` | The same, and this node is connected to no other. Check its internet connection. |
| `halted` | This node stopped following the chain (next entry). |

Bring the missing machines back, in any order. Nothing has to be restarted or
lined up: the network goes on by itself, normally within half a minute of
enough validators being there. Payments made meanwhile settle then, except
ones that waited more than an hour, which are cancelled and never leave the
sender's account. If a validator is gone for good and the rest cannot reach the
number needed, the chain will not restart on its own: see [Recover a stopped
chain](recover-a-stopped-chain.md).

**`State fingerprint mismatch` or `CONSENSUS HALTED`**: this node's state is
not the state the rest of the network built on, so it stopped rather than carry
on with it. Every block carries the state fingerprint (state root) of the state
it builds on, and the message names the block height and the first table that
differs. The usual cause is a direct edit to this node's database: a dev script
such as `scripts/dev-bump-ph.mjs` run on this node only, a seed script, an
admin day advance, or a hand-set setting. Rebuild the node from a healthy
node's snapshot (below), or delete its database and let it resync from genesis.

**Never delete a database to "start fresh" on a node that has state you care
about.** It holds the chain.

---

## Joining a chain that already has history

A new node replays every block from genesis. That is correct and fully
trustless, and it is O(chain length): at a 10-second block interval the chain
grows by 8,640 blocks a day, so the wait grows without bound. Bringing a machine
online at five thousand blocks already took hours.

**Snapshot sync skips the replay.** An existing operator exports their database,
you check it against the network, you import it, and the node syncs forward only
from that height.

**On a machine that is already on the network:**

```powershell
cd $HOME\alignment-economy-code\ae-node
node scripts/snapshot.mjs export
```

Safe while the node is running. It prints the file path, its height, and its
state root. Send the file across (USB, LAN share, whatever; it is not secret,
it is public chain state).

**On the joining machine, verify BEFORE importing:**

```powershell
node scripts/snapshot.mjs verify <file> --peer http://<a-node>:3000
```

Two different checks happen here, and the difference matters:

- Without `--peer`, all it proves is that the file is internally consistent:
  not truncated, not a torn copy. Anyone who can hand you a file can hand you a
  consistent fake.
- With `--peer`, it asks that node for the state root it recorded at the
  snapshot's height and requires them to match. **That** is the check with teeth.
  Repeat `--peer` for each independent node you want to ask. Trust the snapshot
  as far as you trust the peers you checked it against; asking one node run by
  the person who gave you the file proves nothing.

**Then import and start:**

```powershell
node scripts/snapshot.mjs import <file>
npm run dev -- --config=./node-config.json
```

Import keeps a timestamped backup of any existing database, and refuses to run
while a node is using it. Your keystore is a separate file and is not touched,
so the machine keeps its own identity.

This is operator-assisted, the same model as Bitcoin's `assumeutxo` and
Solana's snapshot download, not trustless peer-to-peer state sync. Since chain
rules 2026-12-09.6 every block carries the state root of the state it builds
on, so a node started from a snapshot that differs from the network stops at
the first block it tries to sync, naming the table. Cross-checking peers is
still worth doing: it catches a bad file before you start instead of after.

**Comparing two machines** without moving anything:

```powershell
curl http://<node-a>:3000/api/v1/network/state-root?height=5000
curl http://<node-b>:3000/api/v1/network/state-root?height=5000
```

Same 64 hex characters means the two nodes hold identical consensus state at
that height. Leave `?height=` off to get the live root plus a `tables` list
of per-table fingerprints, which shows which part differs. A node whose state
drifts (usually a direct SQL write such as `scripts/dev-bump-ph.mjs` run on
some nodes and not others) stops itself at the next block and says so.

---

## Adding another node

**A machine that is not a validator** can sync and serve reads: clone, build,
copy `genesis.json`, leave `nodeKeyPath` unset, point `seedNodes` at an existing
node. Use snapshot sync above rather than waiting out a full replay.

**A new validator** takes three steps.

**1. Generate an identity** on the new machine:

```powershell
cd $HOME\alignment-economy-code\ae-node
npm run validator:setup -- --network-id <network> --output $HOME\ae-validator
```

This writes a keystore and a config. Copy `genesis.json` in beside them, then
start the node so it syncs.

**2. Fund the account.** Registration stakes *earned* points, so the account has
to exist on-chain and hold them. Daily active, supportive and ambient points
expire nightly and cannot be staked.

**3. Register on-chain:**

```powershell
npm run validator:register -- --keystore $HOME\ae-validator\keystore.json --node http://<existing-validator>:3000 --stake <points>
```

**`--node` must be a node that is ALREADY an active validator, and it is
usually not your own.** A validator change is not gossiped like a transaction:
it goes into a local queue on the node that received it, and that queue is
drained in exactly one place: when *that* node proposes a block. A candidate
node is not in the set yet, so it never proposes, so the change would sit in its
queue forever. The POST returns 200 and nothing anywhere reports an error. The
CLI checks the target's `/status` and refuses rather than let that happen.

If you are scripting this by hand rather than using the CLI, POST to
`/api/v1/validators/propose-register`. The old direct
`/api/v1/validators/register` and `/deregister` routes answer
`410 USE_PROPOSE_ROUTE` on every node: a validator change only counts when
it rides a block.

Confirm it landed:

```powershell
curl http://<existing-validator>:3000/api/v1/validators
```

Look for your account id with `isActive` true, then restart the new node.

**How many validators you actually need for fault tolerance.** BFT quorum is
`floor(2n/3) + 1`, and the chain only makes progress when that many validators
are up and agreeing. Work it out:

| Validators | Quorum | Can lose |
|---|---|---|
| 2 | 2 | 0 |
| 3 | 3 | 0 |
| 4 | 3 | 1 |
| 5 | 4 | 1 |

So **three validators does not tolerate a failure**: quorum is 3 of 3, and any
one machine stopping halts the chain, exactly like two. **Four is the first size
that survives one machine going down.** Three is still worth running for the
extra proposer, but do not treat it as redundancy: it is not.

**A validator whose machine dies for good.** With four or more validators the
rest keep making blocks, and once the missing one has signed nothing for long
enough (24 hours and about 20 of its proposing turns) it is taken out of the
set automatically, never below 3 active (`core/consensus/validator-liveness.ts`).
Nothing is slashed for being offline. It may not register again for
`consensus.jail_blocks` blocks (8,640 by default, a day at 10-second blocks),
and its stake stays locked for `consensus.evidence_max_age_blocks` (17,280,
two days) in case double-sign evidence still lands, then returns to its earned
balance (`core/consensus/jail.ts`, `core/consensus/unbonding.ts`). With two or three, blocks stop, so
that removal can never happen: the chain has to be restarted from its last
state with the missing validator dropped. See
[Recover a stopped chain](recover-a-stopped-chain.md). Either way, keep each
validator's keystore backed up so a dead machine can be rebuilt rather than
abandoned.

---

## Every setting

A setting can come from three places. An environment variable wins over the
config file, and the config file wins over the default. Name the config file
with `--config=<path>` or `AE_CONFIG_FILE`. The source of truth is
`ae-node/src/node/config.ts`; the example file is
[`node-config.example.json`](node-config.example.json).

**Node settings** (config file key, or environment variable):

| Config key | Environment variable | Default | What it does |
|---|---|---|---|
| (the file itself) | `AE_CONFIG_FILE` | none | Path to the config file, when `--config=` is not given. |
| `genesisConfigPath` | `AE_GENESIS_CONFIG_PATH` | none | The network's `genesis.json`. Unset: the node creates (first start) and runs its own private one-validator chain in `data/solo/`. |
| `dbPath` | `AE_DB_PATH` | `./data/ae-node.db` (`./data/solo/ae-node.db` with no genesis file) | The chain database. |
| `nodeKeyPath` | `AE_NODE_KEY_PATH` | `node-key.json` next to the database | This node's keystore (node identity key; a validator's keystore). The signing record sits next to it. |
| `bftLocalAccountId` | `AE_BFT_LOCAL_ACCOUNT_ID` | none | The account this node validates as. Unset: an observer that follows and serves the chain and never votes. |
| `nodeId` | `AE_NODE_ID` | the account id, else random | Name on the P2P network. |
| `apiPort` | `AE_API_PORT` | `3000` | HTTP API port. |
| `apiHost` | `AE_API_HOST` | `127.0.0.1` | Interface the API listens on. `0.0.0.0` opens it to other machines. |
| `p2pPort` | `AE_P2P_PORT` | `9000` | Peer-to-peer port. |
| `p2pHost` | `AE_P2P_HOST` | `0.0.0.0` | Interface the P2P port listens on. |
| `seedNodes` | `AE_SEED_NODES` (`host:port,host:port`) | none | Peers to dial at start. |
| `soloNetwork` | none (config file only) | `true` on the node's own chain and `dev:solo`, else off | This chain runs on this one computer and never will anywhere else. Only changes what the node says and does about a signing record ahead of a reset database (see [The signing record](#the-signing-record)). Counts only with no `seedNodes` and on a network id only a private chain gets (`ae-solo-...`, `ae-devnet-solo`); anywhere else the node logs that it ignores it. Never set it for a chain other computers hold. |
| `maxPeers` | `AE_MAX_PEERS` | `20` | Most peer connections. |
| `corsOrigins` | `AE_CORS_ORIGINS` (comma-separated; replaces the default) | the wallet, miner and explorer dev servers on ports 5173, 5174, 5175 | Browser pages allowed to call the API. `*` allows every origin. |
| `apiPublicUrl` | `AE_API_PUBLIC_URL` | none | The address other computers reach this API at, in front of `/api/v1`. Required on a multi-validator network before the node takes verification files. Checked at startup. |
| `apiPublicPathPrefix` | `AE_API_PUBLIC_PATH_PREFIX` | none | The path a reverse proxy serves the API under, for example `/ae`. Checked at startup. |
| `trustProxy` | `AE_TRUST_PROXY` | none (trust no forwarding header) | Behind a reverse proxy: `true`, a hop count, `loopback`, or proxy addresses. Without it every client shares the proxy's address for rate limits and evidence quotas. |
| `evidenceDbPath` | `AE_EVIDENCE_DB_PATH` | `<database name>-evidence.db` next to the database | Where verification photos and video live. Never part of consensus. |
| `evidenceQuotaMb` | `AE_EVIDENCE_QUOTA_MB` | `2048` | Most megabytes of verification files stored. |
| `blockIntervalMs` | `AE_BLOCK_INTERVAL_MS` | `10000` | Minimum gap between blocks. Every validator on a network must use the same value. |
| `bftStartupDelayMs` | `AE_BFT_STARTUP_DELAY_MS` | `3000` | Wait after startup before the first round, so peers can connect. |
| `previousChainDbPath` | `AE_PREVIOUS_CHAIN_DB_PATH` | none | Only for a genesis that continues a stopped chain: your database of that chain, checked read-only on first start. See [Recover a stopped chain](recover-a-stopped-chain.md). |
| `trustContinuationFile` | `AE_TRUST_CONTINUATION_FILE` (`1`, `true` or `yes`) | off | Only for a continuation genesis on a node that never had the stopped chain: start from the file without checking it. |
| `logLevel` | `AE_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |

**Environment only:**

| Variable | Default | What it does |
|---|---|---|
| `AE_ADMIN_SECRET` | unset (admin routes answer `403 ADMIN_DISABLED`) | Turns on `POST /api/v1/admin/*` behind an `X-Admin-Secret` header. `advance-day` works only on a private chain where this node is the one validator and nobody is connected. Use a long random value. |
| `AE_FOUNDER_ROUTES_REMOTE` | unset | Set to `1` to let other machines call the founder routes (`/founder/validator-keys`, `/founder/generate-genesis`). Unset, only this computer can, with no proxy in between. |
| `AE_VALIDATOR_KEY_DIR` | `validator-keys` next to the database | Where `POST /founder/validator-keys` writes the key files it makes. It returns only public keys. |
| `AE_DESKTOP_ORIGIN_TOKEN` | set by the desktop apps | A per-launch token the desktop wallet and miner hand the node they start, so their own window (origin `null` / `file://`) is let in and no web page is. Do not set it yourself. |
| `AE_SEED_DATA_DIR` | `./data` | Only for `npm run seed:test`: the folder it seeds. |
| `AE_CONSENSUS_MODE`, `AE_EXECUTION_MODE` | unset | Retired. Any value other than `bft` / `commit` stops the node with a message; the single-authority and receipt modes were removed in December 2026. |

The custody service (`platform-server`) has its own `AE_PLATFORM_*` settings:
see [Deploy the platform server](deploy-platform-server.md). The apps read
`VITE_*` settings at build time (`README.md`, "Configuration").
