#!/usr/bin/env python3
"""
patch_levels_server.py — rejestracja trasy POZIOMY w <REPO>/server.js (karta t_9d29ffc9)

Wstawia DOKŁADNIE dwie linie:
  1) import { setupLevelsRoutes } from './backend/levelsRoutes.js'
  2) setupLevelsRoutes(app)     // POZIOMY: /api/v1/levels — warstwa opisowa

Bramki (jak w tools/patches/patch_triage_server.py):
  - oczekiwany md5 pliku podany argumentem (rozjazd = exit 2, plik nietknięty),
  - mtime starszy niż 15 min (cudzy deploy w toku = exit 3),
  - idempotencja: jeśli `setupLevelsRoutes` już jest → exit 0 bez zmian,
  - backup do <REPO>/backups/server-levelsui-<TS>/server.js,
  - zapis atomowy przez plik tymczasowy z rozszerzeniem .mjs + os.replace,
  - `node --check` po zapisie; błąd składni = przywrócenie backupu.

Użycie:  python3 patch_levels_server.py <oczekiwany_md5> [--dry]
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib
import os
import shutil
import subprocess
import sys
import time

SERVER = os.path.join(ROOT_DIR, 'server.js')
BACKUPS = os.path.join(ROOT_DIR, 'backups')
IMPORT_ANCHOR = "import { setupTriageRoutes } from './backend/triageRoutes.js'"
IMPORT_LINE = "import { setupLevelsRoutes } from './backend/levelsRoutes.js'  // POZIOMY: warstwa opisowa (karta t_9d29ffc9)"
CALL_ANCHOR = 'setupTriageRoutes(app)'
CALL_LINE = 'setupLevelsRoutes(app)  // POZIOMY: /api/v1/levels — tylko odczyt levels.json (D/W/M/Q/Y + pivoty)'


def md5(p):
    h = hashlib.md5()
    with open(p, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    dry = '--dry' in sys.argv
    expect = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith('--') else None

    if not os.path.exists(SERVER):
        print(f'FAIL: brak {SERVER}')
        return 1

    cur = md5(SERVER)
    age_min = (time.time() - os.path.getmtime(SERVER)) / 60.0
    print(f'md5 {cur}  mtime {time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(SERVER)))}  wiek {age_min:.1f} min')

    if expect and cur != expect:
        print(f'FAIL: oczekiwano md5 {expect}, jest {cur} — plik zmieniony przez inną kartę, STOP')
        return 2
    if age_min > 15:
        print(f'FAIL: mtime starszy niż 15 min ({age_min:.1f}) — cudzy deploy w toku? STOP')
        return 3

    src = open(SERVER, encoding='utf-8').read()

    if 'setupLevelsRoutes' in src:
        n = src.count('setupLevelsRoutes')
        print(f'OK (idempotentnie): setupLevelsRoutes już w pliku ({n} trafienia) — bez zmian')
        return 0

    if IMPORT_ANCHOR not in src:
        print(f'FAIL: brak kotwicy importu: {IMPORT_ANCHOR!r}')
        return 4
    if src.count(CALL_ANCHOR) < 1:
        print(f'FAIL: brak kotwicy wywołania: {CALL_ANCHOR!r}')
        return 4

    out_lines = []
    imp_done = call_done = False
    for line in src.split('\n'):
        out_lines.append(line)
        if not imp_done and line.startswith(IMPORT_ANCHOR):
            out_lines.append(IMPORT_LINE)
            imp_done = True
        if not call_done and line.strip().startswith(CALL_ANCHOR):
            out_lines.append(CALL_LINE)
            call_done = True

    if not (imp_done and call_done):
        print(f'FAIL: import={imp_done} call={call_done} — nie wstawiono obu linii, STOP')
        return 5

    new = '\n'.join(out_lines)
    print(f'zmiana: +2 linie (import={imp_done}, call={call_done})  {len(src)} -> {len(new)} B')

    if dry:
        print('DRY: nic nie zapisano')
        return 0

    ts = time.strftime('%Y%m%d-%H%M%S')
    bdir = os.path.join(BACKUPS, f'server-levelsui-{ts}')
    os.makedirs(bdir, exist_ok=True)
    shutil.copy2(SERVER, os.path.join(bdir, 'server.js'))
    print(f'backup: {bdir}/server.js')

    tmp = SERVER + '.patch.mjs'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(new)
    os.replace(tmp, SERVER)

    new_md5 = md5(SERVER)
    print(f'nowy md5 {new_md5}')

    chk = subprocess.run(['/usr/bin/node', '--check', SERVER], capture_output=True, text=True)
    if chk.returncode != 0:
        print(f'FAIL node --check: {chk.stderr.strip()[:800]}')
        shutil.copy2(os.path.join(bdir, 'server.js'), SERVER)
        print(f'PRZYWRÓCONO backup, md5 {md5(SERVER)}')
        return 6
    print('node --check OK')
    print(f'grep: {sum(1 for l in open(SERVER, encoding="utf-8") if "setupLevelsRoutes" in l)} linii setupLevelsRoutes')
    return 0


if __name__ == '__main__':
    sys.exit(main())
