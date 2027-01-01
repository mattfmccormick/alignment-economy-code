// Start a new network on this computer, with you as its only founder.
//
//   node scripts/ops/new-network.mjs <network-id> [--seeds host,host] [--test <dir>]
//
// It makes, in this order:
//   1. Your 12 words, shown in this window only: never written to disk, never
//      logged. They are your account on the new network; sign in to the wallet
//      with them. Two of them are asked back before anything is saved.
//   2. This computer's node and VRF keys, in ae-node/testnet/family/keys/ (no
//      account key: that stays with your 12 words).
//   3. The genesis file, ae-node/testnet/family/genesis.json, with a copy in
//      Downloads to send to the other computers. Nothing in it is secret.
//   4. This computer's settings, ae-node/node-config.family.json, with a new
//      database named after the network.
//
// It refuses to run while an old network's genesis file or settings are still
// there: move them aside first, so nothing of the old network is overwritten.
// --test <dir> writes everything under <dir> and neither shows nor asks the words.
//
// The settings are this build's defaults, all written into the genesis file.
// Needs sdk/dist and ae-node/dist (start-home-network.cmd builds them).

import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const networkId = args.find((a, i) => !a.startsWith('--') && !['--seeds', '--test'].includes(args[i - 1]));
const testDir = flag('--test');
const seeds = (flag('--seeds') ?? '')
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean)
  .map((host) => ({ host, port: 9000 }));

if (!networkId || !/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(networkId)) {
  console.log('Usage: node scripts/ops/new-network.mjs <network-id> [--seeds host,host]');
  console.log('The network id is 3 to 32 lower-case letters, numbers and hyphens, for example ae-family-3.');
  process.exit(1);
}

const nodeDir = testDir ? resolve(testDir) : join(root, 'ae-node');
const familyDir = join(nodeDir, 'testnet', 'family');
const keyDir = join(familyDir, 'keys');
const genesisPath = join(familyDir, 'genesis.json');
const configPath = join(nodeDir, 'node-config.family.json');
for (const p of [genesisPath, configPath]) {
  if (existsSync(p)) {
    console.log(`${p} is still there, from the old network. Move it aside first; nothing was changed.`);
    process.exit(1);
  }
}

const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load('sdk/dist/crypto.js');
const nodeCrypto = await load('ae-node/dist/core/crypto.js');
const genesisInit = await load('ae-node/dist/node/genesis-init.js');
const governance = await load('ae-node/dist/config/governance.js');
const defaults = await load('ae-node/dist/config/defaults.js');
// Settings added by later chain rules (the add chain's people.* and the flag
// deposit, for example) are left out of a genesis file unless named, and then
// read as this build's defaults. Name them all, so every computer runs the
// values in the file.
const lateSettings = Object.fromEntries(
  governance.registeredParamKeys().filter((k) => governance.paramSince(k) !== null).map((k) => [k, defaults.DEFAULT_PARAMS[k]]),
);

const words = sdk.newMnemonic();
const list = words.trim().split(/\s+/);
if (list.length !== 12 || !sdk.isValidMnemonic(words)) throw new Error('the word list came out wrong; nothing was saved');
const { publicKey } = sdk.mnemonicToKeypair(words);
const accountId = sdk.deriveAccountId(publicKey);
if (nodeCrypto.deriveAccountId(publicKey) !== accountId) throw new Error('the account number check failed; nothing was saved');
// The same words must give the same account every time (the wallet derives it again at sign-in).
if (sdk.mnemonicToKeypair(words).publicKey !== publicKey) throw new Error('the words do not give one account; nothing was saved');

if (!testDir) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const clear = () => process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
  const show = () => {
    clear();
    console.log(`\n  YOUR ACCOUNT ON THE NEW NETWORK ${networkId.toUpperCase()}\n`);
    console.log(`  Account number: ${accountId}\n`);
    console.log('  Your 12 words. Write them on paper, in this order:\n');
    for (let r = 0; r < 4; r++) {
      console.log('  ' + [0, 4, 8].map((c) => `${String(r + c + 1).padStart(2)}. ${list[r + c].padEnd(12)}`).join('   '));
    }
    console.log('\n  Anyone with these words controls this account. Keep the paper somewhere safe.');
    console.log('  Never type them anywhere except the Alignment Economy wallet.\n');
  };
  for (;;) {
    show();
    await rl.question('  Press Enter once they are written down... ');
    clear();
    const picks = [];
    while (picks.length < 2) {
      const n = Math.floor(Math.random() * 12);
      if (!picks.includes(n)) picks.push(n);
    }
    picks.sort((a, b) => a - b);
    console.log('\n  Quick check from your paper.\n');
    let ok = true;
    for (const n of picks) {
      const answer = (await rl.question(`  Word number ${n + 1}: `)).trim().toLowerCase();
      if (answer !== list[n]) ok = false;
    }
    if (ok) break;
    await rl.question('\n  That does not match. Press Enter to see the words again... ');
  }
  clear();
  rl.close();
}

const { nodePublicKey, vrfPublicKey } = genesisInit.createLocalValidatorKeys(keyDir);
const spec = genesisInit.buildGenesisSpecFromPublicKeys({
  networkId,
  validators: [{ name: 'founder', accountPublicKey: publicKey, nodePublicKey, vrfPublicKey }],
  protocolParams: lateSettings,
});
mkdirSync(familyDir, { recursive: true });
writeFileSync(genesisPath, JSON.stringify(spec, null, 2), { flag: 'wx' });
const settings = {
  genesisConfigPath: './testnet/family/genesis.json',
  nodeKeyPath: `./testnet/family/keys/${nodePublicKey}.json`,
  dbPath: `./data/${networkId}.db`,
  seedNodes: seeds,
  blockIntervalMs: 10000,
};
writeFileSync(configPath, JSON.stringify(settings, null, 2), { flag: 'wx' });
let shared = '';
if (!testDir) {
  shared = join(homedir(), 'Downloads', `genesis-${networkId}.json`);
  copyFileSync(genesisPath, shared);
}

console.log('\n  Done. The words are off the screen.\n');
console.log(`  Network:        ${networkId}`);
console.log(`  Your account:   ${accountId}`);
console.log(`  Genesis file:   ${genesisPath}`);
if (shared) console.log(`  Copy to share:  ${shared}`);
console.log('\n  Next: start this computer (start-home-network.cmd), then sign in to the');
console.log('  wallet with your 12 words. You can close this window.\n');
