#!/usr/bin/env python3
"""Patch <REPO>/server.js: rejestracja tras SPOT (backend/spotRoutes.js).

Zasady z karty t_b0d08565:
  - edycja tylko na wolnym pliku (mtime >= 15 min),
  - brak zmian w logice silnikow, zero zmian w cronach,
  - idempotentny: drugi przebieg nic nie zmienia.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib
import os
import re
import sys
import time

SERVER = os.path.join(ROOT_DIR, 'server.js')
EXPECTED_MD5 = '63075b04d4cbd4e9da446ae4e9b250f5'
FREE_MIN = 15

IMPORT_ANCHOR = "import { setupOiSummaryRoutes } from './backend/oiSummaryRoutes.js'"
IMPORT_LINE = "import { setupSpotRoutes } from './backend/spotRoutes.js'  // SPOT: osobny wszechswiat (karta t_b0d08565)"
SETUP_ANCHOR = 'setupOiSummaryRoutes(app, { dataDir: DATA_DIR })'
SETUP_LINE = "setupSpotRoutes(app)  // SPOT: /api/v1/spot/* — osobne API, osobne bazy (spot_screener/*.sqlite)"


def md5(b):
    return hashlib.md5(b).hexdigest()


def main():
    st = os.stat(SERVER)
    age_min = (time.time() - st.st_mtime) / 60.0
    print(f'server.js: mtime_age={age_min:.1f} min size={st.st_size} md5={md5(open(SERVER,"rb").read())}')
    if age_min < FREE_MIN:
        print(f'ABORT: server.js edytowany {age_min:.1f} min temu (< {FREE_MIN}) — kolizja z innym lancuchem')
        return 2
    raw = open(SERVER, 'rb').read()
    cur = md5(raw)
    if cur != EXPECTED_MD5:
        print(f'ABORT: md5 {cur} != oczekiwany {EXPECTED_MD5} (plik zmieniony przez inna karte?)')
        return 3
    src = raw.decode('utf-8')
    if 'setupSpotRoutes' in src:
        print('SKIP: setupSpotRoutes juz zarejestrowany (idempotencja)')
        return 0
    if IMPORT_ANCHOR not in src:
        print('ABORT: brak kotwicy importu')
        return 4
    if SETUP_ANCHOR not in src:
        print('ABORT: brak kotwicy setupOiSummaryRoutes')
        return 5

    src = src.replace(IMPORT_ANCHOR, IMPORT_ANCHOR + '\n' + IMPORT_LINE, 1)
    src = src.replace(SETUP_ANCHOR, SETUP_ANCHOR + '\n' + SETUP_LINE, 1)

    # kontrola: dokladnie 2 nowe wystapienia (import + wywolanie) i nic wiecej
    n = len(re.findall(r'setupSpotRoutes', src))
    assert n == 2, f'oczekiwano 2 wystapien setupSpotRoutes, jest {n}'

    tmp = SERVER + '.spot-tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(src)
    os.replace(tmp, SERVER)  # atomowo
    after = open(SERVER, 'rb').read()
    print(f'PATCHED: size {len(raw)} -> {len(after)}, md5 {md5(after)}')
    print('grep setupSpotRoutes:', len(re.findall(r'setupSpotRoutes', after.decode('utf-8'))))
    return 0


if __name__ == '__main__':
    sys.exit(main())
