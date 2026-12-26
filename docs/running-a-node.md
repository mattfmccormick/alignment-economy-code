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

> **Every miner's computer helps keep the record.** Someone who chooses Become a
> miner in the wallet (in More, or the sidebar) and then opens Mining signs up the
> computer the wallet runs on, and from then on that computer checks and signs
> blocks whenever it is on, and hands over when it is shut down. No points are
> staked and no command is typed. With three or more computers on, any one of
> them can be switched off, the first one included. See
> [Who keeps the record](#who-keeps-the-record).

> **Every chain needs a fresh database and a new genesis after a chain-rules
> change.** A node refuses to start on a database whose blocks were built
> under older rules (`CHAIN_RULES_VERSION` in `ae-node/src/core/network-id.ts`,
> currently `2026-12-14.1`).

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

**3. Network file.** `genesis.json`, from whoever started the network. It is public and
the same on every machine:

```
ae-node\testnet\genesis.json
```

The one who started the network also has a private keystore
(`ae-node\testnet\keys\<account id>.json`). Nobody else needs one: your node makes its
own key file the first time it starts.

```powershell
New-Item -ItemType Directory -Force $HOME\alignment-economy-code\ae-node\testnet
```

**4. Config file.** Copy the example and put in the address of a node
that is on the network.

```powershell
cd $HOME\alignment-economy-code\ae-node
Copy-Item ..\docs\node-config.example.json .\node-config.json
notepad .\node-config.json
```

- `nodeKeyPath`: leave it, unless you started the network. Then it is the path to your
  keystore. Never run one key file on two computers.
- `seedNodes`: the IP and port of a node already on the network. Leave `[]` if
  you are the first. One is enough: your node learns the others from it,
  connects to them directly and remembers them (see [How nodes find each
  other](#how-nodes-find-each-other)).
- `apiHost`: already `"0.0.0.0"` in the example, so that other
  operators can check snapshots against you. See "Who can reach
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

The wallet, in its own window (mining is part of it: Become a miner, then Mining):

```powershell
cd $HOME\alignment-economy-code\ae-app;   npm run dev   # localhost:5173
```

### When a new version comes out

Stop the node with Ctrl+C, copy the database somewhere safe, `git pull`, build
and start again. The network keeps going while computers update one at a time.

A version that changes how blocks apply does not switch on the moment you
update. It switches on at a block, the same block on every computer, once every
computer on duty runs it (or, after 12 hours, once the updated ones could make
blocks without the rest). Until then everything works as before.
`GET /api/v1/status` shows where things stand under `rules`: `chain` is the
rules the chain has switched to, and `upgrade.state` is `waiting` while
computers on duty still run the old version (`upgrade.outdated` says how many).

A computer still on the old version when the switch happens stops at that
block. Nothing is lost: update it and it catches up. Keep the copy of the
database, because a node that has run a newer version will not start on an
older one.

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
router needs port 9000 forwarded to it before machines outside can dial it. It
can also be running code from before December 20, 2026: with the default
`p2pHost` a node did not tell the others its port, so every machine was connected
to the seed only.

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
default list is the wallet's and the explorer's dev servers
(`http://localhost:5173` and `5175`, and the same on `127.0.0.1`), plus `5174`,
where the separate miner app ran before it became part of the wallet. The
desktop app adds its own entry for the node it starts. If you serve the wallet
from anywhere else, add its origin:

```
AE_CORS_ORIGINS=https://wallet.example.org
```

(or `"corsOrigins": [...]` in `node-config.json`). A page from any other origin
gets `403 CORS_ORIGIN_DENIED`. Scripts, curl and other nodes send no Origin and
are not affected. `*` allows every origin; do not use it on a node whose API
other people can reach.

**Behind a reverse proxy or a tunnel.** Make it send an `X-Forwarded-For` header, or
have it refuse `/api/v1/node/seat/consent` and `/api/v1/founder`. Those answer only to
programs on this computer, and without that header everyone who comes through the proxy
looks like one: a stranger could sign your computer up for their own account.

Every signed request covers the path it was sent
to. If a proxy serves the API under an extra path, for example the public
`https://example.org/ae/api/v1/...` forwarded to this node as `/api/v1/...`,
a client that signs the address it calls (the SDK, scripts) signs
`/ae/api/v1/...`, the node sees `/api/v1/...`, and every signed request fails
with `401 AUTH_INVALID`. Tell the node the part in front of `/api/v1`:

```
AE_API_PUBLIC_PATH_PREFIX=/ae
```

(or `"apiPublicPathPrefix": "/ae"` in `node-config.json`). A signature may then
cover either the public path or the path the node sees, so the wallet (which
always signs from `/api/v1` on) keeps working too. Leave it unset when the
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
in. Two different votes for the same round is double-signing, and it keeps that
account's computer off duty for `consensus.jail_blocks` blocks (259,200, about 30
days at 10-second blocks).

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
and is not punished, but the node may then vote for a different block in a
later round of that height.

- **Never restore the record from a backup.** Back up the keystore, not the
  record. An old record lets the key sign again in a round it already signed
  in, which takes it off duty for about 30 days. One copy restored from a backup is covered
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

**`EADDRINUSE`**: another node is still running. If you closed it a moment ago, give it
up to half a minute: it hands over to the other computers before it stops. Otherwise
find its window and press Ctrl+C there. If there is no window left, stop it by force:

```powershell
Get-NetTCPConnection -LocalPort 3000 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess }
```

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

**Block height not moving**: a block takes the votes of most of the computers
keeping the record (the table under [Who keeps the record](#who-keeps-the-record)).
With fewer, the network is paused: the wallet shows a banner (and, for miners, the light at the top of its sidebar and on the Mining dashboard turns amber), the log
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

**On Windows, without typing commands:** clone the project, put the network's
`genesis.json` in Downloads, and double-click `start-home-network.cmd`. It asks for the
address of a computer that is already on, installs, builds, and opens the node and the
wallet. Use it every time you start. After a `git pull` it builds
again by itself, and when Downloads holds the genesis file of a newer network it offers
to change to that one (`scripts/home-network.ps1`). Its windows say in plain English
what happens; `start-home-network.cmd -Technical` shows the technical log. The rest of this section is the same
by hand.

**A computer that only follows** can sync and serve reads: clone, build, copy
`genesis.json`, leave `nodeKeyPath` unset (the node makes its own key file the
first time), and point `seedNodes` at an existing node. Use snapshot sync above
rather than waiting out a full replay. Every node starts like this.

**To have it help keep the record**, open the wallet on that same computer, signed in
with the account you already have (its 12 words): one person has one account, and the
computer counts only once that account is verified. Choose **Become a miner** (in More,
or in the sidebar on a computer), and once a block carries it (about 10 seconds) open
**Mining**. That is all. The Mining dashboard signs the computer up, says what it is
doing, and the computer goes on duty by itself once its owner's
percent-human score is 90 or more (`consensus.validator_min_percent_human`). After
that it takes 50: somebody taking back a vouch does not put your computer off duty.

Without the wallet, on a computer with no screen (the second command with the node
running, in another window):

```powershell
cd $HOME\alignment-economy-code\ae-node
npm run validator:setup -- --network-id <network> --output $HOME\ae-validator
npm run validator:register -- --keystore $HOME\ae-validator\keystore.json --node http://127.0.0.1:3000
```

The first writes a key file and a config for a new account and says how to start the
node with them. The second registers the account, makes it a miner and signs the
computer up. Like everyone else, its owner then has to be verified as human.

---

## Who keeps the record

The rules are in `ae-node/src/core/consensus/seats.ts`; the white paper asks for
them (validators are chosen by accuracy and taking part, not by capital; Tier 1 is
anyone running a node).

**One person, one computer.** Each miner can have one computer signed up. Signing
up another one replaces it. It costs nothing.

**On and off duty.** A node that is running and caught up says it is there, and
the next block takes it on. A node that is shut down (Ctrl+C in its window, or quitting
the desktop app) says so first and waits, up to 30 seconds, until the others have taken
over. Closing the window works too, but Windows gives it only about four seconds. **Do
this before you turn the computer off**: shutting Windows down, sleep and a closed
laptop lid give a program no chance to say anything. One that vanishes without a word is taken off
after about 30 blocks it did not sign (five minutes), and comes back by itself.

**How many have to agree:**

| Computers keeping the record | Votes a block takes | Can vanish at once, without a word |
|---|---|---|
| 1 | 1 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 |
| 5 | 4 | 1 |
| 6 | 4 | 2 |
| 7 | 5 | 2 |
| 10 | 7 | 3 |

A computer that is shut down properly does not count as vanished: the others carry
on however many leave that way, down to the last one.

**With exactly two on, one keeps the record and the other stands by**: it checks
every block and takes over when the first is shut down. Two that both had to sign
would stop whenever either is off. What it cannot do is take over from one that just
vanished, because nobody could tell a computer that is off from one that cannot be
reached, and both would go on with a record of their own. So:

- If the one keeping the record loses power, goes to sleep or is turned off by
  Windows itself (which gives programs no warning), the network pauses until it is
  back. The Mining dashboard shows which one it is.
- If everything is off, the last one that was on has to come back first.
- Three computers have neither problem, short of two of them vanishing at once.

**The network is only as safe as its quietest hour.** When everyone shuts down for the
night and one computer is left, that one alone writes the record until the others are
back, and nothing but its owner's honesty makes it let them back in. A computer that has
asked for 30 blocks and is not let in says so on the Mining dashboard in the wallet. If that ever happens on
purpose, the others can carry on without it from the last block they agree on: see
[Recover a stopped chain](recover-a-stopped-chain.md). The more computers stay on, the
better; from four on at all times, no single owner can do this.

**What three cannot do** is hold up against one of the three cheating on purpose
while the other two cannot reach each other. From four on, one cheater changes
nothing.

**At most `consensus.max_active_validators` (100) computers vote.** Others wait for
a place.

**Nobody has to be removed by hand.** A machine that dies for good is simply off. Its
owner signs up another one: open Mining in the wallet on the new computer.

**Giving your computer to somebody else?** Sign up your new one first. Below 90% human you
can come back on duty for 30 days after you were last on, and the computer takes that
memory along when it changes hands. Without it you need 90% again.

**When the chain has stopped for good** (so many gone at once, and for good, that the
rest are too few), see [Recover a stopped chain](recover-a-stopped-chain.md).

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
| `bftLocalAccountId` | `AE_BFT_LOCAL_ACCOUNT_ID` | none | Optional, and only checked: the account whose computer this is. The node warns when the chain has another computer for it. Which computer votes is decided on the chain. |
| `nodeId` | `AE_NODE_ID` | the account id, else random | Name on the P2P network. |
| `apiPort` | `AE_API_PORT` | `3000` | HTTP API port. |
| `apiHost` | `AE_API_HOST` | `127.0.0.1` | Interface the API listens on. `0.0.0.0` opens it to other machines. |
| `p2pPort` | `AE_P2P_PORT` | `9000` | Peer-to-peer port. |
| `p2pHost` | `AE_P2P_HOST` | `0.0.0.0` | Interface the P2P port listens on. |
| `seedNodes` | `AE_SEED_NODES` (`host:port,host:port`) | none | Peers to dial at start. |
| `soloNetwork` | none (config file only) | `true` on the node's own chain and `dev:solo`, else off | This chain runs on this one computer and never will anywhere else. Only changes what the node says and does about a signing record ahead of a reset database (see [The signing record](#the-signing-record)). Counts only with no `seedNodes` and on a network id only a private chain gets (`ae-solo-...`, `ae-devnet-solo`); anywhere else the node logs that it ignores it. Never set it for a chain other computers hold. |
| `maxPeers` | `AE_MAX_PEERS` | `20` | Most peer connections. |
| `corsOrigins` | `AE_CORS_ORIGINS` (comma-separated; replaces the default) | the wallet and explorer dev servers on ports 5173 and 5175, plus 5174 (where the separate miner app ran) | Browser pages allowed to call the API. `*` allows every origin. |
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
| `AE_LOG_STYLE` | unset (one JSON object per line) | `plain` shows everyday words instead, one line per block, and the block number in the window's title. `start-home-network.cmd` sets it; `start-home-network.cmd -Technical` does not. |
| `AE_ADMIN_SECRET` | unset (admin routes answer `403 ADMIN_DISABLED`) | Turns on `POST /api/v1/admin/*` behind an `X-Admin-Secret` header. `advance-day` works only on a private chain where this node is the one validator and nobody is connected. Use a long random value. |
| `AE_FOUNDER_ROUTES_REMOTE` | unset | Set to `1` to let other machines call the founder routes (`/founder/validator-keys`, `/founder/generate-genesis`). Unset, only this computer can, with no proxy in between. |
| `AE_VALIDATOR_KEY_DIR` | `validator-keys` next to the database | Where `POST /founder/validator-keys` writes the key files it makes. It returns only public keys. |
| `AE_DESKTOP_ORIGIN_TOKEN` | set by the desktop app | A per-launch token the desktop wallet hands the node it starts, so its own window (origin `null` / `file://`) is let in and no web page is. Do not set it yourself. |
| `AE_SEED_DATA_DIR` | `./data` | Only for `npm run seed:test`: the folder it seeds. |
| `AE_CONSENSUS_MODE`, `AE_EXECUTION_MODE` | unset | Retired. Any value other than `bft` / `commit` stops the node with a message; the single-authority and receipt modes were removed in December 2026. |

The custody service (`platform-server`) has its own `AE_PLATFORM_*` settings:
see [Deploy the platform server](deploy-platform-server.md). The apps read
`VITE_*` settings at build time (`README.md`, "Configuration").
