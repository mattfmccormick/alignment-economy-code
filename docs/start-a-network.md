# Start an Alignment Economy network

Walks one founder through standing up a fresh AE network and inviting a small group. About 10 minutes if everyone is in the same room or chat.

## What you're doing

Running a **genesis ceremony**: a public network spec everyone shares. The spec defines who the founding validators are, their starting balances, the network ID and every network setting.

No private key travels. Each founding validator makes their own keys in their own app and sends the founder a **validator card**, which holds only public keys. The founder adds the cards, generates the spec and shares it. Each validator loads the spec in their app, the app checks they are in it, and they start validating.

> **Running from source instead of the packaged app?** Build the SDK before
> either app: `cd sdk && npm install && npm run build`. `ae-app` and `ae-miner`
> both depend on it via `file:../sdk`, and its `dist/` is gitignored, so a fresh
> clone does not have it. Skip this and both apps serve a blank page with the
> only error in the vite terminal, never in the browser.
>
> On Windows use PowerShell, and set environment variables with
> `$env:VAR="value"`. The `set VAR=value` form is Command Prompt syntax; in
> PowerShell `set` is an alias for `Set-Variable`, so it silently fails to set
> anything and the node boots with no BFT config at all.
>
> The genesis ceremony is also available from the terminal without the desktop
> app: `npm run genesis:init -- --output ./testnet --network-id <id>
> --validators <n> --names <a,b>` from `ae-node/`. It writes `genesis.json` plus
> one keystore per validator under `keys/`, and prints the spec hash. That
> path makes every validator's private keys on one machine, so each keystore
> then has to reach its owner privately (see "Keystores from the command line"
> below). Node settings for operators who run from source are in
> [running-a-node.md](running-a-node.md#every-setting).

## Network settings

A network's settings (panel size, jury size, fee splits, slashing and so on)
are written into its genesis file, every one of them, so every node runs the
values in the file and the spec hash covers all of them. A node never fills a
gap from its own built-in defaults, so two nodes built from different versions
can't quietly run different rules. A genesis file made by an older version
(one that listed only the settings it changed) is refused with a message
saying so: make a new one. That means a fresh network and fresh databases.

A handful of people should add `--small-network` to `genesis:init` (a
verification panel of 1, a jury of 1), or set any single setting with
`--param key=value`. A genesis file may start a few settings below their
normal floor (a panel of 1, for example); the floor only limits later changes.
Every setting has limits, and a value outside them is refused when the file is
made.

To change a setting later, more than two thirds of the validators, also
holding more than two thirds of the stake, each sign the same change. Both
counts matter: stake alone would let one rich account decide. The first
validator starts the change, pointing at a running node so the approval
records the setting's current value and the current block height:

```
npm run param:approve -- --keystore <keystore> --genesis genesis.json --key mining.panel_size --value 5 --node http://127.0.0.1:3000 --out a1.json
# each other validator signs exactly the same change:
npm run param:approve -- --keystore <their keystore> --genesis genesis.json --from a1.json --out a2.json
npm run param:bundle -- --submit http://127.0.0.1:3000 a1.json a2.json a3.json
```

An approval only works on the network (and the exact genesis file) it was
signed for, only while the setting still has the value it had when the
approval was signed, and only until its expiry block (about a week by
default, at most about 30 days). So an old approval can't be dug up later to
undo a newer decision. If a bundle sits too long, collect fresh approvals.

The change rides the next block and applies on every node. Only validators in
the set that signed that block count, so someone who joins as a validator in
the same block can't vote on it. Current values, the change history, and the
network id, genesis hash and block height an approval needs are at
`GET /api/v1/governance/params`. (The white paper's citizen referendum is not
built yet; for now validators decide.)

## Validators

- **Verified humans only.** An account needs a percent-human score of at least
  `consensus.validator_min_percent_human` (90 by default) to become a
  validator. Founding validators in a genesis file start at 100. This does not
  stop one person with several verified accounts from running several
  validators; nothing on the chain ties two accounts to one person yet.
- **Leaving doesn't return your stake right away.** When a validator leaves
  (on its own, or because it was offline for a day and 500 blocks), its stake
  stays locked for `consensus.evidence_max_age_blocks` blocks (17,280 by
  default, about two days at 10 seconds a block), then comes back by itself.
  That's how long proof of double-signing can still arrive, so a validator
  can't cheat and then leave to keep its stake. `GET
  /api/v1/validators/<account id>` shows what's still locked and the block it
  comes back at.
- **Double-signing is punished once.** Signing two conflicting votes costs
  `consensus.double_sign_slash_percent` of the stake (100% by default), goes to
  the fee pool, and removes and jails the validator. If a network lowers that
  share, what's left stays locked for the evidence window but isn't slashed
  again for more conflicting votes from the same seat.

## What you need

- The Alignment Economy Wallet installed on each machine (download links in the project README).
- A way to send each invitee a small file privately (DM, encrypted email, signal message). Don't put keystores in a public channel.
- A network ID to identify your network. Lowercase, 3 to 32 characters, letters/numbers/hyphens. Examples: `ae-friends-2026`, `ae-mom-house`.
- A list of who's joining. The founder counts as one validator.

## How many validators

**Run at least 4.** Every block needs votes from `floor(2n/3) + 1` of the `n`
validators, counted by head, not by stake:

| Validators | Can be offline and the chain keeps going |
|---|---|
| 1 | none, and everything rests on one machine |
| 2 or 3 | none: every block needs all of them |
| 4, 5 or 6 | 1 |
| 7, 8 or 9 | 2 |

With 2 or 3 validators, one machine off (a reboot, a trip, a flat battery)
pauses the chain until it comes back. That is annoying but harmless. One
validator gone for good is worse: the chain cannot continue on its own,
because the block that would remove the missing validator needs that
validator's vote too. Getting out of that takes a restart from the last state
(see [Recover a stopped chain](recover-a-stopped-chain.md)). With 4 or more,
the rest simply carry on and remove the missing one.

When someone is leaving, remove their validator while the chain is still
running instead of letting it disappear.

## Founder flow

To open network setup in a browser build, go to `#/onboarding?setup=network` on the wallet's address, for example `http://localhost:5173/#/onboarding?setup=network`. It is not on the welcome screen (that one is only Create Account and Sign In). The desktop app has no address bar, so from the desktop app use the CLI path above.

**1. Every other founding validator makes a validator card.** In their own app: network setup, **"Join an existing network,"** then **"Make my validator card."** Their app makes their node and VRF keys on their computer and uses their wallet's account key (or a new wallet, which goes through the 12-word backup first). The card holds only public keys, so they can send it any way: chat, email, a file.

**2. The founder generates the spec.**

1. Open network setup and pick **"Start a new network."**
2. Fill in the form:
   - **Network ID** as above.
   - **Your validator name**: a short label the others will see, different from theirs (`alice`, `bob`).
   - **Other validators**: paste or load each card and press **Add card**. Running alone? Leave it empty. Four or more validators in total is what keeps the chain running when someone drops out (see "How many validators" above).
3. Click **"Generate genesis."**
4. The result screen shows a **spec hash** (a 64-character fingerprint), an **invite link**, a **Download genesis.json** button, and the validators in the network. Nothing on it is secret.

**3. Share the spec.** Send everyone the invite link or `genesis.json`. Each validator opens network setup, picks **"Join an existing network,"** loads it and presses **Join network**; the app checks that their keys are in the spec.

### Keystores from the command line

`npm run genesis:init` makes one private keystore per validator on the founder's machine.

> **Each keystore is a private secret. Anyone who has it can validate as that person and sign their transactions. Treat it like a password file.**

Send each one to its owner through a private channel (DM, Signal, encrypted email, a USB stick), with the invite link or `genesis.json` in the same message. Don't post keystores in a group chat. One keystore per recipient. The app still accepts a keystore on the join screen.

## Confirming everyone got the same spec

After invitees paste the invite link in their wallets, ask them to read the spec hash off their result screen and compare it with yours. If the hashes match, you're all on the same network. If they don't match, somebody got the wrong file.

## Continuing as the founder

Click **"Continue"** on the result screen (a new wallet first shows its 12-word recovery phrase). The wallet saves the network and your validator identity, then shows a "Network saved" screen. Click **"Apply now (restart app)"**. The app relaunches and your node boots for the new network.

Until at least one other validator is online, your node holds the chain alone. Once invitees are running, the validators peer up and produce blocks together.

## Network state at this point

You and your invitees can:
- See the chain growing block by block.
- Send each other points (subject to verification status).
- Vouch for each other to raise percent-human scores.
- File court cases.

What you can't do yet:
- Reach validators on different home networks without help. NAT traversal (over the internet) is the next milestone. For now this works on a shared LAN, on Tailscale, or with port forwarding to a server.

## Recovery

A validator made in the app has two parts. The account comes back from the wallet's 12 words. The node and VRF keys live in a key file on that computer (`%AppData%\Alignment Economy Wallet\ae-node-data\validator-keys\<node public key>.json`), with the signing record next to it (`.last-signed` and `.last-signed.b`). Back up the key file and its record together, and never run the same key file on two machines at once: see [The signing record](running-a-node.md#the-signing-record). A keystore from the command line holds all three keys: lose it, lose the validator.

If the chain itself has stopped because too many validators are gone for good, see [Recover a stopped chain](recover-a-stopped-chain.md).

## Where things live (Windows)

- Wallet config + DB: `%AppData%\Alignment Economy Wallet\`
- Network config (spec + validator identity): `%AppData%\Alignment Economy Wallet\ae-network\`
- Validator key files and their signing records: `%AppData%\Alignment Economy Wallet\ae-node-data\validator-keys\`
- Logs: ae-node prints to the wallet's stdout. Run the wallet from a terminal to see them.
