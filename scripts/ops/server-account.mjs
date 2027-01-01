// Make the 12-word account a server works for, on a network with the add chain.
// Run it on the server over `ssh -t`, in a window on the owner's screen:
//
//   node ~/alignment-economy-code/scripts/ops/server-account.mjs <folder> "<label>"
//
// It asks for an invite code (made with Add a person in the wallet), then shows
// the new account's 12 words in this window only: never written to disk, never
// logged. Two of them are asked back before anything is saved. It writes, in
// <folder> (mode 0600, never overwriting):
//   keystore.json   this computer's node and VRF keys and the account's keys,
//                   which the node and `npm run validator:register` read
//   invite-code     the code, for validator:register (--invite-file); delete it
//                   once the account is on the network
//   invite-id       the invite's public id, to check it is open (not secret)
//
// Needs sdk/dist and ae-node/dist.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [folderArg, label = 'this server'] = process.argv.slice(2);
if (!folderArg) {
  console.log('Usage: node scripts/ops/server-account.mjs <folder> "<label>"');
  process.exit(1);
}
const folder = resolve(folderArg);
const keystorePath = join(folder, 'keystore.json');
if (existsSync(keystorePath)) {
  console.log(`The account for ${label} was already made (${keystorePath}). Nothing changed.`);
  process.exit(1);
}

const load = (p) => import(pathToFileURL(join(root, p)).href);
const sdk = await load('sdk/dist/crypto.js');
const nodeCrypto = await load('ae-node/dist/core/crypto.js');
const invites = await load('ae-node/dist/people/invites.js');
const { generateNodeIdentity } = await load('ae-node/dist/network/node-identity.js');
const { Ed25519VrfProvider } = await load('ae-node/dist/core/consensus/Ed25519VrfProvider.js');

const rl = createInterface({ input: process.stdin, output: process.stdout });
const clear = () => process.stdout.write('\x1b[2J\x1b[3J\x1b[H');

clear();
console.log(`\n  NEW ACCOUNT FOR ${label.toUpperCase()}\n`);
console.log('  In your wallet, open People and press "Add a person". Copy the code it shows.\n');
let code = null;
while (!code) {
  code = invites.normalizeInviteCode(await rl.question('  Paste the invite code here and press Enter: '));
  if (!code) console.log('  That is not an invite code (20 letters and numbers, like XXXXX-XXXXX-XXXXX-XXXXX). Try again.\n');
}
const inviteId = invites.inviteIdOf(invites.inviteKeyOf(code));

const words = sdk.newMnemonic();
const list = words.trim().split(/\s+/);
if (list.length !== 12 || !sdk.isValidMnemonic(words)) throw new Error('the word list came out wrong; nothing was saved');
const { publicKey, privateKey } = sdk.mnemonicToKeypair(words);
const accountId = sdk.deriveAccountId(publicKey);
if (nodeCrypto.deriveAccountId(publicKey) !== accountId) throw new Error('the account number check failed; nothing was saved');

const show = () => {
  clear();
  console.log(`\n  NEW ACCOUNT FOR ${label.toUpperCase()}\n`);
  console.log(`  Account number: ${accountId}\n`);
  console.log('  The 12 words. Write them on paper, in this order (1 to 4 down the first');
  console.log('  column, 5 to 8 the second, 9 to 12 the third):\n');
  for (let r = 0; r < 4; r++) {
    console.log('  ' + [0, 4, 8].map((c) => `${String(r + c + 1).padStart(2)}. ${list[r + c].padEnd(12)}`).join('   '));
  }
  console.log('\n  Give the paper to the person this server works for. Anyone with these words');
  console.log('  controls the account. Type them only into the Alignment Economy wallet.\n');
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
  console.log('\n  Quick check from the paper.\n');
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

const node = generateNodeIdentity();
const vrf = Ed25519VrfProvider.generateKeyPair();
mkdirSync(folder, { recursive: true, mode: 0o700 });
const keystore = { publicKey: node.publicKey, secretKey: node.secretKey, name: label, accountId, account: { publicKey, privateKey }, vrf, createdAt: new Date().toISOString() };
writeFileSync(join(folder, 'invite-code'), code + '\n', { mode: 0o600, flag: 'wx' });
writeFileSync(join(folder, 'invite-id'), inviteId + '\n', { mode: 0o644, flag: 'wx' });
writeFileSync(keystorePath, JSON.stringify(keystore, null, 2), { mode: 0o600, flag: 'wx' });

console.log(`\n  Done. The words are off the screen.\n`);
console.log(`  ${label}: account ${accountId}\n`);
console.log('  The server now starts, joins the network with your invite and becomes a miner.');
console.log('  You can close this window.\n');
