#!/usr/bin/env python3
"""patch_server_updateall.py — usuwa in-process setInterval AUTO-UPDATE-ALL z <REPO>/server.js.

Karta t_878fa573. Idempotentny: drugie uruchomienie nic nie zmienia (exit 0 z komunikatem).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import sys

PATH = os.path.join(ROOT_DIR, 'server.js')

OLD = """setInterval(cleanupCache, 600000)

// Auto-Update-All co 60 minut (zast\u0119puje wszystkie snapshoty)
setInterval(() => {
  if (!updateAllRunning) {
    console.log('[AUTO-UPDATE-ALL] Starting...')
    runUpdateAllWorker()
  } else {
    console.log('[AUTO-UPDATE-ALL] Already running, skipping...')
  }
}, 60 * 60 * 1000) // 60 minut
"""

NEW = """setInterval(cleanupCache, 600000)

// Auto-Update-All WYDZIELONE DO CRONA (karta t_878fa573, 2026-11-30).
// Przyczyna: in-process setInterval(60 min) zerowal sie przy kazdym restarcie
// `hl-server` (zmierzone 12 restartow w 9 h), wiec pelna synchronizacja historii
// (179 tokenow, ~520 s) prawie nigdy sie nie wykonywala — ostatni `last_ok`
// pochodzil sprzed restarted. Wlascicielem harmonogramu jest teraz cron:
//   43 * * * * cd <REPO> && timeout 900 /usr/bin/node <REPO>/tools/run_update_all.mjs >> /var/log/update_all.log 2>&1
// Runner wola POST /update-all i czeka na /update-all-status. Worker ponizej
// (runUpdateAllWorker + runPostProcessing) zostaje bez zmian.
"""

src = open(PATH, encoding='utf-8').read()

if 'Auto-Update-All WYDZIELONE DO CRONA' in src:
    print('SKIP: patch juz zastosowany')
    sys.exit(0)

n = src.count(OLD)
if n != 1:
    print('FAIL: kotwica wystepuje %d raz(y) — oczekiwano 1' % n)
    sys.exit(2)

out = src.replace(OLD, NEW, 1)

# sanity: zostaja DOKLADNIE 2 odwolania — deklaracja funkcji + trasa POST /update-all
assert out.count('runUpdateAllWorker()') == 2, out.count('runUpdateAllWorker()')
assert "AUTO-UPDATE-ALL] Starting" not in out
assert "setInterval(() => {\n  if (!updateAllRunning)" not in out

tmp = PATH + '.tmp'
with open(tmp, 'w', encoding='utf-8') as f:
    f.write(out)
import os
os.replace(tmp, PATH)
print('OK: usunieto setInterval, plik zapisany (%d -> %d bajtow)' % (len(src), len(out)))
