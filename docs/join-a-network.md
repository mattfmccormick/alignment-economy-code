# Join an Alignment Economy network

Walks one invitee through joining a network the founder already created. About 5 minutes.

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

## Which of these are you?

**Everyone's computer can help keep the record.** Join as a member, then register as a
miner in the miner app on the same computer. Once you are verified as human (90% or
more), it checks and signs blocks by itself whenever it is on. See
[Who keeps the record](running-a-node.md#who-keeps-the-record).

> **This works when you run from source** (the wallet and the miner app in the browser,
> both talking to the one node on your computer). The packaged desktop apps are not there
> yet: the miner app starts a node of its own on a private chain and has no screen to pick
> another network, and the wallet's "Create wallet & join" does not move its node to the
> new network either. Whoever packages the apps has to connect those two.

The kinds of people who join:

- **A member** needs only the **invite link** (or a `genesis.json` file) from the founder. Either contains the public network spec. The link looks like `https://invite.alignmenteconomy.org/v1#...` and is long.
- **A founding validator** makes a **validator card** first, sends it to the founder before they generate the network, then joins with the invite link once it arrives. No private file ever travels.
- **A validator whose founder used the command-line tool** gets a private **keystore** (a `.json` file) from the founder instead of making a card.

If you also got a **spec hash** (a 64-char fingerprint), keep it handy. You'll compare yours against the founder's at the end as a sanity check.

## Joining

1. **Open the wallet's network setup screen.** It is not on the welcome screen (that one is only Create Account and Sign In). Go to `#/onboarding?setup=network` on the wallet's address, for example `http://localhost:5173/#/onboarding?setup=network` in a browser build.
2. On the network choice screen, pick **"Join an existing network."**
3. **Founding validator, before the network exists:** press **"Make my validator card."** Your app makes your node keys on this computer and uses your wallet's account (a new wallet shows its 12 words first). Copy or download the card and send it to the founder any way you like; it holds only public keys. Then wait for the invite link.
4. Paste the **invite link** into the textarea at the top, or upload the `genesis.json` file. Either works.
5. Then one of:
   - **Member:** press **"Create wallet & join."**
   - **Founding validator:** the screen says **"This network lists you as a validator."** If it says the network does not list you, the founder used an old card: send them your latest one.
   - **Keystore from the founder:** upload it. A green **"Match confirmed"** banner means it is one of the validators in the spec. A red **"Keystore not in this network"** warning means the keystore and spec don't go together; check that both came from the same founder for the same network.
6. Click **"Join network."**

## Confirming you're on the same network

The wallet's "Network saved" screen shows the network ID and your accountId. Compare the **spec hash** with the founder's. If they match, you're on the right network.

Click **"Apply now (restart app)"**. The app relaunches and your node starts on the founder's network.

## After the restart

You can:
- See the chain advancing as other computers (including the founder's) make blocks.
- Send and receive points with everyone else on the network.
- Vouch for other people on the network to raise their percent-human scores.
- Register as a miner in the miner app, which also puts this computer to work (when you
  run from source; see the box above for the packaged apps). Sign in
  there with your wallet's Account ID and 12 words instead of creating another account.

If your node never sees other computers (no blocks advance, peer count stays at 0), the founder's node is unreachable from yours. Possible reasons:
- The founder isn't running their wallet right now. Ask them to open it.
- You're on different home networks and NAT is blocking peering. For now you'll need to be on the same LAN, both on Tailscale (or similar), or have one of you port-forward.
- The founder's node has a different `genesis.json` than yours. Re-check the spec hash with them.

Peering uses the P2P port (9000 for the wallet, 9001 for the miner). The app's API port (3000 / 3001) only listens on your own computer, so other people cannot read or call your node's API, and you never need to open it in a firewall to join. If you run a node from source and others need to reach its API, see "Who can reach the API" in [running-a-node.md](running-a-node.md). Every node setting is listed there under [Every setting](running-a-node.md#every-setting).

## Recovery

Your account comes back from your wallet's 12 words. A validator made with a card also has a node key file on this computer (`%AppData%\Alignment Economy Wallet\ae-node-data\validator-keys\<node public key>.json`) with its signing record next to it (`.last-signed` and `.last-signed.b`). Back up the key file and its record together, and never run the same key file on two machines at once: see [The signing record](running-a-node.md#the-signing-record).

A keystore from the founder holds all your keys: lose it, lose the account. Keep it somewhere safe (password manager, backup drive). If you reinstall the wallet, rejoin by repeating the flow above with the same invite link and keystore.

## Where things live (Windows)

- Wallet config + DB: `%AppData%\Alignment Economy Wallet\`
- Network config (spec + your validator identity): `%AppData%\Alignment Economy Wallet\ae-network\`
- Validator key files and their signing records: `%AppData%\Alignment Economy Wallet\ae-node-data\validator-keys\`
