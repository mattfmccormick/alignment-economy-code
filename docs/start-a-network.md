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

A network's settings (panel size, jury size, fee splits and so on)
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

To change a setting later, more than two thirds of the people whose computers kept
the record in the last 30 days each sign the same change, one person one voice. The
first one starts the change, pointing at a running node so the approval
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

The change rides the next block and applies on every node. Only people whose computer
was on duty before that block count, so someone who joins in the same block can't
vote on it. Current values, the change history, and the
network id, genesis hash and block height an approval needs are at
`GET /api/v1/governance/params`. (The white paper's citizen referendum is not
built yet; for now validators decide.)

## Who keeps the record

The founders' computers do from the first block, and after that every miner's computer
does: someone registers as a miner in the miner app and their computer joins by itself.
No points are staked. The whole story is in
[Who keeps the record](running-a-node.md#who-keeps-the-record). Three things to know here:

- **Verified humans only.** An account needs a percent-human score of at least
  `consensus.validator_min_percent_human` (90 by default). Founders in a genesis file
  start at 100. This does not stop one person with several verified accounts from
  running several computers; nothing on the chain ties two accounts to one person yet.
- **Founders are miners from the start**, so they also review people and sit on juries.
  Each one uses one of the network's start-up places for miners who are not verified yet
  (`mining.bootstrap_miner_count`).
- **Signing two different blocks is punished**: that person's computer stays off duty for
  about 30 days (`consensus.jail_blocks`). It costs no points.

## What you need

- The Alignment Economy Wallet installed on each machine (download links in the project README).
- A way to send each invitee a small file privately (DM, encrypted email, signal message). Don't put keystores in a public channel.
- A network ID to identify your network. Lowercase, 3 to 32 characters, letters/numbers/hyphens. Examples: `ae-friends-2026`, `ae-mom-house`.
- A list of who's founding it with you, if anyone. One founder is enough: everyone else can join later as a miner.

## How many computers

**Three that are usually on is the size to aim for.** Then any one of them, yours
included, can be switched off or lose power, and the others carry on. With two, the one
keeping the record has to be shut down properly, so that it hands over. With one, the
network pauses while it is off. They do not have to be founders.

## Founder flow

To open network setup in a browser build, go to `#/onboarding?setup=network` on the wallet's address, for example `http://localhost:5173/#/onboarding?setup=network`. It is not on the welcome screen (that one is only Create Account and Sign In). The desktop app has no address bar, so from the desktop app use the CLI path above.

**1. Every other founding validator makes a validator card.** In their own app: network setup, **"Join an existing network,"** then **"Make my validator card."** Their app makes their node and VRF keys on their computer and uses their wallet's account key (or a new wallet, which goes through the 12-word backup first). The card holds only public keys, so they can send it any way: chat, email, a file.

**2. The founder generates the spec.**

1. Open network setup and pick **"Start a new network."**
2. Fill in the form:
   - **Network ID** as above.
   - **Your validator name**: a short label the others will see, different from theirs (`alice`, `bob`).
   - **Other validators**: paste or load each card and press **Add card**. Founding it alone? Leave it empty; other people's computers join when they register as miners.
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

Until someone else's computer is on duty, yours keeps the record alone and the network pauses while it is off. Once others have registered as miners (and are verified), they keep it together.

## Network state at this point

You and your invitees can:
- See the chain growing block by block.
- Send each other points (subject to verification status).
- Vouch for each other to raise percent-human scores.
- File court cases.

What you can't do yet:
- Reach validators on different home networks without help. NAT traversal (over the internet) is the next milestone. For now this works on a shared LAN, on Tailscale, or with port forwarding to a server.

## Recovery

A validator made in the app has two parts. The account comes back from the wallet's 12 words. The node and VRF keys live in a key file on that computer (`%AppData%\Alignment Economy Wallet\ae-node-data\validator-keys\<node public key>.json`), with the signing record next to it (`.last-signed` and `.last-signed.b`). Back up the key file and its record together, and never run the same key file on two machines at once: see [The signing record](running-a-node.md#the-signing-record). A keystore from the command line holds all three keys: lose it, lose the account.

If the chain itself has stopped because too many computers are gone for good at once, see [Recover a stopped chain](recover-a-stopped-chain.md).

## Where things live (Windows)

- Wallet config + DB: `%AppData%\Alignment Economy Wallet\`
- Network config (spec + validator identity): `%AppData%\Alignment Economy Wallet\ae-network\`
- Validator key files and their signing records: `%AppData%\Alignment Economy Wallet\ae-node-data\validator-keys\`
- Logs: ae-node prints to the wallet's stdout. Run the wallet from a terminal to see them.
