#!/bin/bash
# Bring a cloud server (ae-server-1, ae-server-2) onto a network with the add chain,
# once its account exists. Run from Matt's computer, with the seed being the OTHER server:
#
#   ssh -i ~/.ssh/ae_server_N ubuntu@HOST 'bash ~/alignment-economy-code/scripts/ops/server-join.sh <other-server-ip>'
#
# Before: the code is pushed and built on the server, ~/ae-validator holds the
# network's genesis.json and an empty data folder, and the service is stopped.
# It waits (up to 6 hours) for scripts/ops/server-account.mjs, run in a window on
# Matt's screen, to write ~/ae-validator/keystore.json and invite-code. Then it
# writes the node config, starts the service, waits until caught up, runs
# validator:register with the invite (account, miner, enroll), deletes the code
# and turns the daily backup on. Database name: ae-family-3.
set -u
SEED=$1
V=/home/ubuntu/ae-validator; KS=$V/keystore.json; API=http://127.0.0.1:3000/api/v1
log() { echo "$(hostname) $(date -u +%H:%M:%S) $*"; }
end=$(( $(date +%s) + 6*3600 ))
while [ ! -f $KS ]; do [ $(date +%s) -gt $end ] && { log "no account was made"; exit 1; }; sleep 3; done
sleep 2
A=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).accountId)' $KS)
log "account $A, invite $(cat $V/invite-id)"
node -e '
const fs = require("fs"), [file, a, seed] = process.argv.slice(1);
const c = { nodeId: a, bftLocalAccountId: a, apiPort: 3000, p2pPort: 9000, apiHost: "127.0.0.1", p2pHost: "0.0.0.0",
  dbPath: "/home/ubuntu/ae-validator/data/ae-family-3.db", nodeKeyPath: "/home/ubuntu/ae-validator/keystore.json",
  genesisConfigPath: "/home/ubuntu/ae-validator/genesis.json", seedNodes: [{ host: seed, port: 9000 }],
  maxPeers: 20, blockIntervalMs: 10000, logLevel: "info" };
fs.writeFileSync(file, JSON.stringify(c, null, 2), { mode: 0o600 });' $V/node-config.json $A $SEED
sudo sed -i 's/(ae-family-2)/(ae-family-3)/' /etc/systemd/system/ae-node.service
sudo systemctl daemon-reload && sudo systemctl enable --now ae-node 2>&1 | grep -v Created
log "node started"
while :; do
  s=$(curl -s --max-time 3 $API/status || true)
  st=$(echo "$s" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const s=JSON.parse(d);console.log(`${s.chain.state} ${s.network.peers} ${s.chain.blockHeight}`)}catch{console.log("down 0 0")}})')
  set -- $st
  [ "$1" = running ] && [ "$2" -ge 1 ] && [ "$3" -gt 10 ] && break
  [ $(date +%s) -gt $end ] && { log "never caught up ($st)"; exit 1; }
  sleep 5
done
log "caught up: $st"
sleep 15
cd /home/ubuntu/alignment-economy-code/ae-node
for try in 1 2 3; do
  npm run -s validator:register -- --keystore $KS --invite-file $V/invite-code 2>&1 | grep -v -i "ExperimentalWarning\|trace-warnings" && \
    [ "$(curl -s $API/node/seat | grep -o '"accountId":"[0-9a-f]*"' | cut -d'"' -f4)" = "$A" ] && break
  log "try $try did not finish; again in 30 s"; sleep 30
done
seat=$(curl -s $API/node/seat | grep -o '"accountId":"[0-9a-f]*"' | cut -d'"' -f4)
[ "$seat" = "$A" ] || { log "not enrolled (seat: $seat)"; exit 1; }
rm -f $V/invite-code
log "enrolled; invite code file removed"
sed -i 's/ae-family-2/ae-family-3/g' /home/ubuntu/ae-backup.sh
sudo systemctl enable --now ae-backup.timer 2>&1 | grep -v Created
log "daily backups on: $(grep -o 'ae-family-3.db' /home/ubuntu/ae-backup.sh | head -1)"
