#!/usr/bin/env python3
"""Patch /root/server.js: atomowy zapis w runPostProcessing (karta t_5887397e).

Zmienia JEDNO miejsce: fs.writeFileSync(filePath, JSON.stringify(cleaned))
wewnatrz runPostProcessing na tmp+rename. Nie dotyka dedupe/OHLC/agregacji 3h
ani zasiegu `postUpdateReport`.

Idempotentny: jesli tmp+rename juz jest, konczy z kodem 0 i komunikatem.
"""
import sys

PATH = '/root/server.js'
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
