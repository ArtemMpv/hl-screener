HOST="${VPS_HOST}"
USER="root"
PASS="$(security find-generic-password -w -s VPS-IONOS -a root)"
SSHPASS="$PASS" sshpass -e ssh \
  -o StrictHostKeyChecking=no \
  -o UserKnownHostsFile=/dev/null \
  -o PreferredAuthentications=password \
  -o PubkeyAuthentication=no \
  $USER@$HOST "curl -s http://127.0.0.1:54450/api/v1/journal | jq .summary && curl -s http://127.0.0.1:54450/api/v1/decisions/anomalies | jq .count"
