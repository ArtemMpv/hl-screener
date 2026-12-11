#!/usr/bin/env python3
"""Patch 2: mirror nagłówków gzip dla HEAD (perf 30.11.2026).
`curl -sI` (HEAD) nie przechodzi przez compression, bo nie ma ciała — a HEAD powinien
opisywać to, co zwróci GET (a GET jest gzipowany). Idempotentny.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import sys, shutil, os, time

SRC = os.path.join(ROOT_DIR, 'server.js')
OLD = "app.use(compression({ threshold: 1024 }))\n"
NEW = (
    "app.use(compression({ threshold: 1024 }))\n"
    "// HEAD nie ma ciała, więc `compression` nie ustawia Content-Encoding — a HEAD ma\n"
    "// opisywać odpowiedź GET (która jest gzipowana). Lustro nagłówków dla HEAD:\n"
    "app.use((req, res, next) => {\n"
    "  if (req.method !== 'HEAD') return next()\n"
    "  if (!/\\bgzip\\b/.test(String(req.headers['accept-encoding'] || ''))) return next()\n"
    "  const _writeHead = res.writeHead.bind(res)\n"
    "  res.writeHead = function (status, ...rest) {\n"
    "    try {\n"
    "      const ct = String(res.getHeader('Content-Type') || '')\n"
    "      const cl = Number(res.getHeader('Content-Length') || 0)\n"
    "      if (!res.getHeader('Content-Encoding') && cl > 1024 && /json|text|javascript|xml|svg/.test(ct)) {\n"
    "        res.setHeader('Content-Encoding', 'gzip')\n"
    "        res.setHeader('Vary', 'Accept-Encoding')\n"
    "        res.removeHeader('Content-Length') // długość po gzipie nieznana bez liczenia ciała\n"
    "      }\n"
    "    } catch { /* nagłówki już wysłane */ }\n"
    "    return _writeHead(status, ...rest)\n"
    "  }\n"
    "  next()\n"
    "})\n"
)


def main():
    src = open(SRC, encoding='utf-8').read()
    if NEW in src:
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
