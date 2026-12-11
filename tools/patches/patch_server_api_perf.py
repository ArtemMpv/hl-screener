#!/usr/bin/env python3
"""Patch <REPO>/server.js — API perf (30.11.2026).
Idempotentny: każdy anchor musi wystąpić DOKŁADNIE raz, inaczej exit 1 bez zapisu.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import sys, re, shutil, os, time

SRC = os.path.join(ROOT_DIR, 'server.js')

HUNKS = []

# 1) import compression
HUNKS.append((
    "import cors from 'cors'\n",
    "import cors from 'cors'\nimport compression from 'compression'\n"
))

# 2) import modułu OI summary
HUNKS.append((
    "import { setupSnapshotRoutes, readUpdateStatus, recordUpdateAllStart, recordUpdateAllEnd, runSource, snapshotFunding, snapshotMarketCapBulk } from './backend/snapshotRoutes.js'\n",
    "import { setupSnapshotRoutes, readUpdateStatus, recordUpdateAllStart, recordUpdateAllEnd, runSource, snapshotFunding, snapshotMarketCapBulk } from './backend/snapshotRoutes.js'\n"
    "import { setupOiSummaryRoutes } from './backend/oiSummaryRoutes.js'\n"
))

# 3) middleware gzip PRZED trasami
HUNKS.append((
    "app.use(cors())\n",
    "app.use(cors())\n"
    "// gzip (perf 30.11.2026): wcześniej serwer nie kompresował w ogóle\n"
    "app.use(compression({ threshold: 1024 }))\n"
))

# 4) rejestracja trasy OI summary + helper migawek
HUNKS.append((
    "const PORT = process.env.PORT || 54450\nconst DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data')\n",
    "const PORT = process.env.PORT || 54450\nconst DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data')\n"
    "\n"
    "// ─── OI SUMMARY (perf 30.11.2026) ──────────────────────────────────────────\n"
    "// /oi-all: 95,8 MB / ~13 s  →  /api/v1/oi/summary ~20 KB / <300 ms (cache 60 s)\n"
    "const oiSummary = setupOiSummaryRoutes(app, { dataDir: DATA_DIR })\n"
    "\n"
    "// ─── MIGAWKI precompute (cron */5): /money-flow i /metrics-bulk ────────────\n"
    "const SNAP_DIR = path.join(DATA_DIR, 'cache')\n"
    "const SNAP_FRESH_MS = 10 * 60 * 1000\n"
    "function readSnapshot(name) {\n"
    "  try {\n"
    "    const f = path.join(SNAP_DIR, name)\n"
    "    const st = fs.statSync(f)\n"
    "    if (Date.now() - st.mtimeMs > SNAP_FRESH_MS) return null\n"
    "    return JSON.parse(fs.readFileSync(f, 'utf-8'))\n"
    "  } catch { return null }\n"
    "}\n"
))

# 5) /oi-all — Deprecation + domyślnie summary
HUNKS.append((
    "app.get('/oi-all', async (req, res) => {\n  try {\n",
    "app.get('/oi-all', async (req, res) => {\n"
    "  // DEPRECATED (30.11.2026): surowe serie OI = 95,8 MB / ~13 s. Domyślnie summary\n"
    "  // per token (~20 KB). Surowa seria nadal dostępna pod /oi-all?full=1\n"
    "  res.set('Deprecation', 'true')\n"
    "  res.set('Link', '</api/v1/oi/summary>; rel=\"successor-version\"')\n"
    "  if (String(req.query.full) !== '1') {\n"
    "    res.set('Warning', '299 - \"GET /oi-all jest przestarzale: tryb summary. Uzyj /api/v1/oi/summary (surowe serie: /oi-all?full=1)\"')\n"
    "    try {\n"
    "      const s = await oiSummary.getOiSummary({ ttl: 60000 })\n"
    "      return res.json(s.byToken)\n"
    "    } catch (e) {\n"
    "      return res.status(500).json({ error: e.message })\n"
    "    }\n"
    "  }\n"
    "  try {\n"
))

# 6) /money-flow — migawka z precompute
HUNKS.append((
    "app.get('/money-flow', async (req, res) => {\n  try {\n",
    "app.get('/money-flow', async (req, res) => {\n"
    "  try {\n"
    "    // migawka precompute (cron */5): zimny start ~16 s → ~5 ms\n"
    "    if (String(req.query.refresh) !== '1') {\n"
    "      const snap = readSnapshot('money_flow.json')\n"
    "      if (snap) return res.json(snap)\n"
    "    }\n"
))

# 7) /metrics-bulk — migawka z precompute
HUNKS.append((
    "app.get('/metrics-bulk', async (req, res) => {\n  try {\n",
    "app.get('/metrics-bulk', async (req, res) => {\n"
    "  try {\n"
    "    // migawka precompute (cron */5): ~7 s → ~5 ms\n"
    "    if (String(req.query.refresh) !== '1') {\n"
    "      const snap = readSnapshot('metrics_bulk.json')\n"
    "      if (snap) return res.json(snap)\n"
    "    }\n"
))


def main():
    src = open(SRC, encoding='utf-8').read()
    out = src
    for i, (old, new) in enumerate(HUNKS, 1):
        n = out.count(old)
        if n != 1:
            print(f'FAIL hunk {i}: anchor występuje {n}× (wymagane 1): {old.splitlines()[0][:70]}')
            sys.exit(1)
        out = out.replace(old, new, 1)
        print(f'  hunk {i}: OK')
    if out == src:
        print('brak zmian (już zapatczowane?)'); sys.exit(1)

    ts = time.strftime('%Y%m%d-%H%M%S')
    bakdir = fos.path.join(ROOT_DIR, 'backups', 'server-api-perf-{ts}')
    os.makedirs(bakdir, exist_ok=True)
    shutil.copy2(SRC, os.path.join(bakdir, 'server.js'))
    print(f'backup: {bakdir}/server.js')

    tmp = SRC + '.patching'
    open(tmp, 'w', encoding='utf-8').write(out)
    os.replace(tmp, SRC)
    print('zapisano <REPO>/server.js')

main()
