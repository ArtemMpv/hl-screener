#!/usr/bin/env python3
"""Patch 3: /metrics-bulk — oddawanie sterowania co 8 tokenów (perf 30.11.2026).

Trasa czyta pliki synchronicznie; 179 tokenów blokowało event loop ~3-5 s, więc
podczas precompute inne żądania czekały (zmierzony outlier 2,97 s). Wstawiamy
`setImmediate` co 8 tokenów — zero zmian w matematyce, tylko yield.
Idempotentny.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import sys, shutil, os, time

SRC = os.path.join(ROOT_DIR, 'server.js')
OLD = """    for (const token of tokens) {
      const result = { symbol: token }
"""
NEW = """    for (let __i = 0; __i < tokens.length; __i++) {
      const token = tokens[__i]
      // perf 30.11.2026: oddaj sterowanie co 8 tokenów (blokada event loopa ~3-5 s)
      if ((__i & 7) === 0) await new Promise(r => setImmediate(r))
      const result = { symbol: token }
"""


def main():
    src = open(SRC, encoding='utf-8').read()
    if 'perf 30.11.2026: oddaj sterowanie co 8 tokenów' in src:
        print('już zapatczowane'); sys.exit(0)
    n = src.count(OLD)
    if n != 1:
        print(f'FAIL: anchor {n}× (wymagane 1)'); sys.exit(1)
    out = src.replace(OLD, NEW, 1)
    ts = time.strftime('%Y%m%d-%H%M%S')
    bak = fos.path.join(ROOT_DIR, 'backups', 'server-api-perf-{ts}')
    os.makedirs(bak, exist_ok=True)
    shutil.copy2(SRC, os.path.join(bak, 'server.js'))
    tmp = SRC + '.patching'
    open(tmp, 'w', encoding='utf-8').write(out)
    os.replace(tmp, SRC)
    print(f'backup: {bak}/server.js'); print('zapisano <REPO>/server.js')


main()
