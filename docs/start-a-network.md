# Start an Alignment Economy network

Walks one founder through standing up a fresh AE network and inviting a small group. About 10 minutes if everyone is in the same room or chat.

## What you're doing

Generating a **genesis ceremony**: a public network spec everyone shares, plus one private keystore per validator. The spec defines who the founding validators are, their starting balances, and the network ID. Each keystore holds one validator's secret keys.

The founder runs the ceremony, distributes keystores privately to invitees, and shares the spec publicly. Each invitee installs the wallet, joins the network with their keystore, and starts validating.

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
> one keystore per validator under `keys/`, and prints the spec hash.

## Network settings

A network's settings (panel size, jury size, fee splits, slashing and so on)
are part of its genesis file, so every node starts with the same values and
the spec hash covers them. A handful of people should add `--small-network`
to `genesis:init` (a verification panel of 1, a jury of 1), or set any single
setting with `--param key=value`. A genesis file may start a setting below
its normal floor; the floor only limits later changes.

To change a setting later, validators holding more than two thirds of the
stake each sign the same change, and anyone submits the bundle to a node:

```
npm run param:approve -- --keystore <keystore> --genesis genesis.json --key mining.panel_size --value 5 --out a1.json
# each other validator: same command plus --proposal-id <id printed above>
npm run param:bundle -- --submit http://127.0.0.1:3000 a1.json a2.json a3.json
```

The change rides the next block and applies on every node. Current values and
the change history are at `GET /api/v1/governance/params`. (The white paper's
citizen referendum is not built yet; for now validators decide.)

## What you need

- The Alignment Economy Wallet installed on each machine (download links in the project README).
- A way to send each invitee a small file privately (DM, encrypted email, signal message). Don't put keystores in a public channel.
- A network ID to identify your network. Lowercase, 3 to 32 characters, letters/numbers/hyphens. Examples: `ae-friends-2026`, `ae-mom-house`.
- A list of who's joining. The founder counts as one validator.

## How many validators

**Run at least 4.** Every block needs votes from validators holding more than
two thirds of the stake. With equal stakes:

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

1. **Open the wallet's network setup screen.** It is not on the welcome screen (that one is only Create Account and Sign In). Go to `#/onboarding?setup=network` on the wallet's address, for example `http://localhost:5173/#/onboarding?setup=network` in a browser build. The desktop app has no address bar, so from the desktop app use the CLI path above.
2. On the network choice screen, pick **"Start a new network."**
3. Fill in the form:
   - **Network ID** as above.
   - **Number of validators**: how many people will be in this network including you. Minimum 1, but 4 or more is what keeps the chain running when someone drops out (see "How many validators" above). Practical max for a friend group: under 10.
   - **Names**: short labels per validator. The first name is yours; the rest label each invitee's keystore so you don't mix them up. Names like `matt`, `kira`, `josh` work.
4. Click **"Generate genesis."**
5. The result screen shows a **spec hash** (a 64-character fingerprint), an **invite link**, a **Download genesis.json** button, and one keystore download per validator.

## Distributing the keystores

> **Each keystore is a private secret. Anyone who has it can validate as that person and sign their transactions. Treat it like a password file.**

For each invitee:
- Download their keystore (the one labeled with their name).
- Send it to them through a private channel: DM, signal, encrypted email, or a USB stick if they're nearby.
- Send them the invite link in the same message. The link contains the public spec; it doesn't need to be private.

Don't email keystores. Don't post them in a group chat. One keystore per recipient.

## Confirming everyone got the same spec

After invitees paste the invite link in their wallets, ask them to read the spec hash off their result screen and compare it with yours. If the hashes match, you're all on the same network. If they don't match, somebody got the wrong file.

## Continuing as the founder

After downloading everything, click **"I've saved everything, continue."** The wallet saves your keystore as your validator identity, then shows a "Network saved" screen. Click **"Apply now (restart app)"**. The app relaunches and your node boots in BFT mode for the new network.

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

The keystore IS the recovery file for a validator account. Lose it, lose the account. There's no mnemonic backup for founder/joiner identities yet. Keep the keystore somewhere safe.

If the chain itself has stopped because too many validators are gone for good, see [Recover a stopped chain](recover-a-stopped-chain.md).

## Where things live (Windows)

- Wallet config + DB: `%AppData%\Alignment Economy Wallet\`
- Network config (spec + keystore): `%AppData%\Alignment Economy Wallet\ae-network\`
- Logs: ae-node prints to the wallet's stdout. Run the wallet from a terminal to see them.
