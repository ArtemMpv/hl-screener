#!/bin/bash
# Test locka dwukierunkowego (karta t_5887397e). Symulacja świeżych locków
# na PRODUKCYJNYCH ścieżkach: każdy test tworzy lock, uruchamia runner,
# sprawdza kod wyjścia i sprząta lock. Zero triggera = brak nowych wpisów
# w /update-all-status (running=false) i brak "START trigger" w logu.
set -u
SYNC=/root/data/.sync.lock
COL=/root/data/.collect_incremental.lock
RUNNER=/root/tools/run_update_all.mjs
P=$(pgrep -f 'node /root/server.js' | head -1)
NOW=$(date +%s%3N)
echo "hl-server pid=$P now_ms=$NOW"

echo "=== TEST A: świeży lock owner=collect_incremental (pid żywy) ==="
printf '{"owner":"collect_incremental","pid":%s,"started":%s}' "$P" "$NOW" > "$SYNC"
node "$RUNNER" 2>&1 | grep -E "POMINIETO|START trigger|exit="
echo "A_exit=${PIPESTATUS[0]}"
rm -f "$SYNC"

echo "=== TEST B: stary jednokierunkowy .collect_incremental.lock (pid żywy) ==="
printf '{"pid":%s,"started":%s}' "$P" "$NOW" > "$COL"
node "$RUNNER" 2>&1 | grep -E "POMINIETO|START trigger|exit="
echo "B_exit=${PIPESTATUS[0]}"
rm -f "$COL"

echo "=== TEST C: świeży lock owner=update_all (pid żywy) ==="
printf '{"owner":"update_all","pid":%s,"started":%s}' "$P" "$NOW" > "$SYNC"
node "$RUNNER" 2>&1 | grep -E "POMINIETO|START trigger|exit="
echo "C_exit=${PIPESTATUS[0]}"
rm -f "$SYNC"

echo "=== TEST D: kolektor przy świeżym locku owner=update_all (ma pominąć przebieg) ==="
printf '{"owner":"update_all","pid":%s,"started":%s}' "$P" "$NOW" > "$SYNC"
cd /root && timeout 60 node collect_incremental.mjs 2>&1 | head -20
echo "D_exit=${PIPESTATUS[0]}"
rm -f "$SYNC"

echo "=== po testach: locki nie istnieją, status przebiegu ==="
ls -la "$SYNC" "$COL" 2>&1 | head -2
curl -s http://127.0.0.1:54450/update-all-status | head -c 300; echo
