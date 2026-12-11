#!/usr/bin/env python3
"""Patch <REPO>/server.js: warstwa rotacji sektorów (karta t_5858fe89).

Wstawia (idempotentnie, z bramkami md5 + mtime 15 min + backupem):
  1. blok funkcji mfBuildRotation / mfFlowZ / mfRotState / mfRotLabel (przed mfCompute)
  2. wywołanie mfBuildRotation(categories) po pętli share
  3. `summary: mfRot.summary` w obiekcie odpowiedzi mfCompute
  4. `rotation_model` w method
  5. trasę GET /api/v1/rotation
Zero zmian w mfDelta / mfNearest / mfLoadSeries / mfVolumeWindow.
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
from datetime import datetime

SRV = os.path.join(ROOT_DIR, 'server.js')
HERE = os.path.dirname(os.path.abspath(__file__))
EXPECT_MD5 = sys.argv[1] if len(sys.argv) > 1 else ''


def md5_of(b):
    return hashlib.md5(b).hexdigest()


raw = open(SRV, 'rb').read()
src = raw.decode('utf-8')
cur = md5_of(raw)
print(f'[patch] {SRV} md5={cur} size={len(raw)}')

if 'mfBuildRotation' in src:
    print('[patch] JUZ WDROZONE (mfBuildRotation w pliku) — nic nie robię')
    sys.exit(0)

age_min = (time.time() - os.path.getmtime(SRV)) / 60.0
print(f'[patch] mtime_age_min={age_min:.1f}')
if age_min < 15:
    print('[patch] ODMOWA: server.js zmieniony < 15 min temu (równoległa karta?)')
    sys.exit(3)
if EXPECT_MD5 and cur != EXPECT_MD5:
    print(f'[patch] ODMOWA: md5 {cur} != oczekiwany {EXPECT_MD5}')
    sys.exit(2)

block = open(os.path.join(HERE, 'rot_block.js'), encoding='utf-8').read().rstrip('\n')
route = open(os.path.join(HERE, 'rot_route.js'), encoding='utf-8').read().rstrip('\n')

ins = []


def insert_before(anchor, text, label):
    global src
    n = src.count(anchor)
    if n != 1:
        print(f'[patch] ODMOWA: kotwica "{label}" występuje {n}× (oczekiwane 1)')
        sys.exit(4)
    src = src.replace(anchor, text + '\n' + anchor, 1)
    ins.append(label)


def insert_after(anchor, text, label):
    global src
    n = src.count(anchor)
    if n != 1:
        print(f'[patch] ODMOWA: kotwica "{label}" występuje {n}× (oczekiwane 1)')
        sys.exit(4)
    src = src.replace(anchor, anchor + text, 1)
    ins.append(label)


# 1) blok funkcji rotacji tuż przed mfCompute
insert_before('async function mfCompute() {', block, 'mfBuildRotation-block')

# 2) wywołanie po policzeniu udziałów OI
insert_after(
    "  for (const g of Object.keys(categories)) {\n"
    "    categories[g].share = totalOi > 0 ? Math.round(oiNotional[g] / totalOi * 1000) / 10 : 0\n"
    "  }\n",
    "\n  // rotacja sektorów (karta t_5858fe89) — czysto odczytowo, po policzeniu 1d/7d/30d\n"
    "  const mfRot = mfBuildRotation(categories)\n",
    'mfBuildRotation-call')

# 3) summary w odpowiedzi /money-flow
insert_after('    errors: MF_SECTOR_ERRORS,\n', '    summary: mfRot.summary,\n', 'summary-field')

# 4) opis modelu rotacji w method
insert_after(
    "      funding_source: '/funding (Hyperliquid), średnia ważona OI×cena',\n",
    "      rotation_model: 'flow_z = (zOi+zPrice)/2 · label ±1σ (7d) · rs_vs_core = priceChange − CORE · risk_on_score = ważona flow_z_7d × 25 (clip ±100)',\n",
    'method-rotation_model')

# 5) trasa /api/v1/rotation przed blokiem legacy C3
insert_before('// [ACCEPT-C3 2026-11-30] Legacy scoring SMA98', route, 'route-/api/v1/rotation')

# backup + zapis atomowy
ts = datetime.now().strftime('%Y%m%d-%H%M%S')
bdir = fos.path.join(ROOT_DIR, 'backups', 'server-rotation-{ts}')
os.makedirs(bdir, exist_ok=True)
shutil.copy2(SRV, os.path.join(bdir, 'server.js'))
print(f'[patch] backup: {bdir}/server.js')

tmp = os.path.join(ROOT_DIR, 'server.js.tmp.mjs')
with open(tmp, 'w', encoding='utf-8') as f:
    f.write(src)
chk = subprocess.run(['node', '--check', tmp], capture_output=True, text=True)
if chk.returncode != 0:
    print('[patch] node --check FAIL:\n' + (chk.stderr or chk.stdout))
    os.unlink(tmp)
    sys.exit(5)
print('[patch] node --check OK')
os.replace(tmp, SRV)

newb = open(SRV, 'rb').read()
print(f'[patch] WDROZONE: {", ".join(ins)}')
print(f'[patch] nowy md5={md5_of(newb)} size={len(newb)} delta={len(newb) - len(raw)}')
