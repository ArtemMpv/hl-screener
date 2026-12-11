#!/usr/bin/env python3
"""Patch <REPO>/server.js: atomowy zapis w runPostProcessing (karta t_5887397e).

Zmienia JEDNO miejsce: fs.writeFileSync(filePath, JSON.stringify(cleaned))
wewnatrz runPostProcessing na tmp+rename. Nie dotyka dedupe/OHLC/agregacji 3h
ani zasiegu `postUpdateReport`.

Idempotentny: jesli tmp+rename juz jest, konczy z kodem 0 i komunikatem.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import sys

PATH = os.path.join(ROOT_DIR, 'server.js')
OLD = """      if (changed) {
        fs.writeFileSync(filePath, JSON.stringify(cleaned))
      }
"""
NEW = """      if (changed) {
        // Zapis atomowy (karta t_5887397e): tmp + rename. Przerwany zapis nie
        // zostawia nieczytelnego data.json, ktory rownolegle czyta kolektor.
        const tmpPath = filePath + '.tmp'
        fs.writeFileSync(tmpPath, JSON.stringify(cleaned))
        fs.renameSync(tmpPath, filePath)
      }
"""

src = open(PATH, encoding='utf-8').read()

if 'const tmpPath = filePath + \'.tmp\'' in src:
    print('ALREADY PATCHED — brak zmian')
    sys.exit(0)

n = src.count(OLD)
if n != 1:
    print(f'BLAD: oczekiwano 1 wystapienia wzorca, jest {n} — przerywam')
    sys.exit(2)

open(PATH, 'w', encoding='utf-8').write(src.replace(OLD, NEW, 1))
print('OK: runPostProcessing zapisuje atomowo (tmp + rename)')
