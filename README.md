# Alignment Economy: Apps + Protocol

A new economic system designed to replace the broken incentive structures
of fiat money and cryptocurrency. Developed as a 501(c)(3) nonprofit.

This repo (`alignment-economy-code`) holds the protocol node and the two
apps that talk to it. The marketing site is in a separate repo,
`alignment-economy-website`.

## Structure

```
ae-node/      Backend protocol engine (TypeScript, Express, WebSocket P2P,
              SQLite, Tendermint-style BFT consensus). Listens on :3000.

ae-app/       Participant wallet (React + Vite + Tailwind, Electron desktop
              build). Connects to ae-node. Listens on :5173 in dev.

ae-miner/     Verifier / juror dashboard (React + Vite + Tailwind, Electron
              desktop build). Connects to ae-node. Listens on :5174 in dev.

platform-server/  Optional custodial backend (email/password signup,
              encrypted vault, recovery, 2FA). Separate service from ae-node.
sdk/          @alignmenteconomy/sdk: typed client for third-party integration.
explorer/     Read-only block explorer (React + Vite). Listens on :5175 in dev.

scripts/      Workspace-level scripts (SSL setup, LAN multi-validator test).
docs/         Operator + handoff docs. Start with docs/ARCHITECTURE.md.
docker-compose.yml  Multi-service local orchestration.
CLAUDE.md     Authoritative project notes - status, build plan, known issues,
              development principles. Read this first.
docs/ARCHITECTURE.md  Architecture + handoff map: how the pieces fit, the
              seams (DB / transport / host), where to start reading.
AE_PROJECT_BRIEF.md  Original project brief.
```

## Running a node

**[docs/running-a-node.md](docs/running-a-node.md)** — one command, same on
every machine:

```bash
npm run dev -- --config=./node-config.json
```

Per-machine settings (which keystore, which peers) live in that config file
rather than in a long environment-variable line. Includes the four checks that
account for every multi-machine failure so far, none of which were consensus
bugs.

## Joining a chain that already has history

Replaying from genesis is O(chain length) and gets strictly worse with time — at
a 10-second block interval the chain grows 8,640 blocks a day. Snapshot sync
skips the replay:

```bash
node scripts/snapshot.mjs export
```

```bash
node scripts/snapshot.mjs verify <file> --peer http://<a-node>:3000
```

```bash
node scripts/snapshot.mjs import <file>
```

Run all three from `ae-node/`. **The `--peer` flag is the check that matters.**
Without it, verify only proves the file is internally consistent — anyone who can
hand you a file can hand you a consistent fake. With it, independent nodes have
to agree on the state root at that height. This is operator-assisted snapshot
sync, the same model as Bitcoin's `assumeutxo`, not trustless P2P state sync.

Full procedure, including adding a third validator, in
[docs/running-a-node.md](docs/running-a-node.md).

## Quick start (dev)

Run each project from its own directory:

**Build the SDK first.** `ae-app` and `ae-miner` both depend on
`@alignmenteconomy/sdk` via `file:../sdk`, and its `package.json` points
`main` at `dist/index.js`. `dist/` is gitignored, so a fresh clone does not
have it. Skip this step and both apps serve a blank page: vite fails with
`Failed to resolve import "@alignmenteconomy/sdk"` and returns 500 for every
module. The error appears only in the terminal running vite, never in the
browser, which makes it very easy to misdiagnose.

```bash
cd sdk && npm install && npm run build        # REQUIRED before ae-app / ae-miner
cd ae-node && npm install && npm run dev:solo # protocol on :3000 (one-validator chain)
cd ae-app && npm install && npm run dev       # wallet on :5173
cd ae-miner && npm install && npm run dev     # miner dashboard on :5174
```

`npm run dev:solo` creates (first run) and starts a one-validator BFT chain:
the same block producer and apply path as a real network, with a quorum of
one, in its own files (`testnet/solo-dev/`, `data/solo-dev.db`, P2P port 9100).
Plain `npm run dev` with no `--config` does the same thing in
`data/solo/` (the node makes a private chain whenever no genesis file is set).
Every node runs BFT consensus; the old single-authority mode was removed in
December 2026, and a node refuses `consensusMode: "authority"`.

To start the solo chain over from block 0, stop the node and run
`npm run dev:solo -- --reset`. That deletes the chain database and the
validator's signing record next to its key (`*.last-signed`), which says how far
the key has already signed; a one-validator chain restarted with that record
kept would never sign again, so the node refuses to start that way and says
what to delete. Deleting `data/solo-dev.db*` by hand works too. Never delete a
signing record on a network with other validators: it is what stops the key
signing two different votes for one round.

Re-run `npm run build` in `sdk/` after any change to `sdk/src/` — the apps
consume the built `dist/`, not the TypeScript source, so edits are invisible
until you rebuild.

`platform-server` is a separate workspace with its own dependencies, and
nothing above installs it. You only need it if you are exercising the hosted
(email + password) account track or running the SDK's platform tests — the
self-custody track needs only `ae-node`:

```bash
cd platform-server && npm install && npm run dev   # optional, :3500
```

Without it, `cd sdk && npm test` fails six tests at startup. That is a missing
install, not a broken build.

`explorer` is likewise not installed by the steps above:

```bash
cd explorer && npm install && npm run dev          # optional, :5175
```

So of the six packages, the quick start covers four. `platform-server` and
`explorer` are opt-in.

For a real network across several computers see `docs/running-a-node.md`, and `CLAUDE.md` ("Right now" and "Updating the network") for the one running today.

### Dev shortcut: bump every account to 100% verified

Local testing constantly hits the percent-human gate (new accounts at 0%
can mint but spend 0). To skip past it on a dev DB, run the bump script
from `ae-node/`:

```bash
node scripts/dev-bump-ph.mjs            # uses ./data/ae-node.db
node scripts/dev-bump-ph.mjs path.db    # explicit DB path
node scripts/dev-bump-ph.mjs --check    # print the state root, change nothing
```

Requires `npm run build` first — the script reuses the node's own state-root
code so the cross-machine comparison below is meaningful.

It opens the DB in WAL mode, sets every individual account's `percentHuman`
to 100, and sets each earned balance to 5,000 points so you have something
to spend. Safe to run while the node is running, and safe to re-run (it is
idempotent, so it doubles as a top-up when you spend a test account dry).

Run it from `ae-node/` or pass an explicit path. It refuses to run against a
missing DB rather than silently creating an empty one.

**On a multi-node network, follow the procedure below.** This writes account
state directly to one node's SQLite file, outside consensus, and nothing
replicates it. There are two ways to fork state with it: run it on one node
only, or run it on every node but at different moments (it only touches
accounts that exist locally at that instant, so if one node has not yet learned
about an account the other has, the two bump different sets). Either way the
first block touching a divergent account cannot be applied by somebody and
consensus fail-stops.

Safe procedure:

1. Stop every node.
2. Run the script on every node.
3. Compare the `STATE ROOT` each run prints. Identical means the nodes agree.
   Different means **do not start the chain** — fix the account sets first.
4. Restart every node.

To compare two machines without changing anything:

```bash
node scripts/dev-bump-ph.mjs --check          # prints STATE ROOT only
```

Or, without stopping either node, ask both for the root they recorded at the
same height:

```bash
curl http://<node>:3000/api/v1/network/state-root?height=5000
```

The state root is computed by the node's own `computeStateRoot`, not a copy, so
a match is meaningful rather than cosmetic.

The miner dashboard picks up the change within 30 seconds (it polls). The
wallet does not poll and a raw SQL write emits no `balance:updated` event, so
switch tabs or reload to see new numbers there.

### LAN multi-validator test

Want to confirm 3-validator BFT works end-to-end on this machine?

```bash
node scripts/test-lan-multi-validator.mjs
```

Spawns three ae-node subprocesses with a shared genesis spec, peers
them up over WebSocket, runs BFT consensus, and asserts they all
converge on the same chain head with matching block hashes. ~80s.
Pass criterion: "PASS: 3-validator BFT chain advanced past min height
with matching hashes." Set `LAN_TEST_VERBOSE=1` to see all node logs.

## Configuration

### Environment variables

Every node setting (config key, `AE_` environment variable, default) is in
[docs/running-a-node.md, "Every setting"](docs/running-a-node.md#every-setting).
The custody service's `AE_PLATFORM_*` settings are in
[docs/deploy-platform-server.md](docs/deploy-platform-server.md#every-setting).
The most common ones:

| Variable | Where | Required? | Effect |
|---|---|---|---|
| `AE_ADMIN_SECRET` | `ae-node` | Optional | If set, exposes `POST /admin/*` endpoints (e.g. `advance-day` for testing) gated behind an `X-Admin-Secret` header that must match this value. If unset, all admin endpoints return `403 ADMIN_DISABLED`. `advance-day` works only on a private chain where this node is the one validator and nobody is connected. Use a long random value (`openssl rand -hex 32`). |
| `VITE_WS_URL` | `ae-app`, `ae-miner` | Optional | Override the WebSocket URL the client connects to. Defaults to `ws://localhost:3000/ws` for Electron / `file://` builds, otherwise the same host as the page. |
| `AE_GENESIS_CONFIG_PATH` | `ae-node` | Optional | The network's `genesis.json`. Unset: the node creates (first start) and runs its own private one-validator chain next to its database. |

### Execution mode

A transaction's balance effect applies when the block carrying it commits, on
every node, in the order consensus fixed. The legacy `receipt` mode (apply the
moment the API or gossip accepts it) was removed in December 2026, and a node
refuses `AE_EXECUTION_MODE=receipt`.

`receipt` had a double-spend vector. Submit two conflicting spends to two
different validators at the same moment and each accepts the one it saw first,
because each is individually valid against the state that node holds. The two
nodes then disagree about the sender's balance, and the first block containing
both is unappliable on both of them. State ends up a function of message
arrival order rather than of the chain.


### Admin endpoint usage

```bash
# Start the node with admin enabled
AE_ADMIN_SECRET="$(openssl rand -hex 32)" npm run dev --prefix ae-node

# Advance the day cycle (requires the same secret)
curl -X POST http://localhost:3000/api/v1/admin/advance-day \
  -H "X-Admin-Secret: <the secret you set>"
```

Without the env var, the endpoint returns 403 with `ADMIN_DISABLED`. With
the env var but a missing or wrong header, it returns 401 with
`ADMIN_AUTH_FAILED` (constant-time comparison, no timing side channel).

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every push and PR. The
blocking `ae-node` gate is `npm test`: the unit suite (1,425 tests on
December 10) plus two real multi-node chains (`smoke-multiblock` and
`day-boundary`). `npm run test:e2e` (every `*.e2e.ts`, one at a time) runs
non-blocking, because several multi-runner tests are timing-flaky on shared
runners. The wallet and miner jobs run lint, tests and a build. Locally:
`npm run test:unit`, `npm run test:smoke`, `npm run test:e2e`,
`npm run test:all`. Never add `--test-force-exit` on Windows.
