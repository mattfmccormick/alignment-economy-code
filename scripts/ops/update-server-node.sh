#!/bin/bash
# Update a cloud server's node (ae-server-1, ae-server-2) to the code just
# pushed into its ~/alignment-economy-code. Copies the database first (checked),
# stops the service (systemd sends SIGINT: the node signs off properly),
# builds the SDK and the node, starts it again and waits until it is running and
# back on duty. No new packages are installed: if package-lock.json changed, run
# `npm ci` in sdk and ae-node first.
#
# From Matt's computer, for server N at HOST (the login is ubuntu on both):
#   GIT_SSH_COMMAND="ssh -i ~/.ssh/ae_server_N -o BatchMode=yes" \
#     git push ssh://ubuntu@HOST/home/ubuntu/alignment-economy-code main
#   ssh -i ~/.ssh/ae_server_N ubuntu@HOST \
#     'bash ~/alignment-economy-code/scripts/ops/update-server-node.sh <what-changed>'
# Run the server's own copy, which the push just updated. A copy sent from
# Windows (scp) has Windows line endings, and bash stops at the first line.
set -euo pipefail
label=$1
cd ~/alignment-economy-code
echo "code: $(git log --oneline -1)"
B=~/ae-backups/before-$label-$(date -u +%Y%m%d-%H%M%S).db
sqlite3 ~/ae-validator/data/ae-family-2.db ".backup $B"
sqlite3 "$B" "PRAGMA quick_check" | grep -qx ok
echo "database copied to $B ($(du -k "$B" | cut -f1) KB, checked ok)"
sudo systemctl stop ae-node
echo "node stopped"
(cd sdk && npm run -s build) && (cd ae-node && npm run -s build)
echo "built"
sudo systemctl start ae-node
for i in $(seq 1 90); do
  sleep 5
  s=$(curl -s --max-time 3 http://127.0.0.1:3000/api/v1/status || true)
  seat=$(curl -s --max-time 3 http://127.0.0.1:3000/api/v1/node/seat || true)
  if echo "$s" | grep -q '"state":"running"' && echo "$seat" | grep -q '"activity":"\(voting\|standby\)"'; then break; fi
done
echo "$s" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const s=JSON.parse(d);console.log(JSON.stringify({height:s.chain.blockHeight,state:s.chain.state,peers:s.network.peers,rules:s.rules}))})'
echo "$seat" | grep -o '"activity":"[a-z-]*"\|"onDuty":{[^}]*}' | tr '\n' ' '; echo
