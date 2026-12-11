#!/usr/bin/env python3
# ACCEPT-C3: usuwa legacy scalpScore/swingScore z <REPO>/server.js i <REPO>/backend/scoringRoutes.js
# Bramki: md5 pliku zrodlowego, mtime >= 15 min, idempotencja, atomowy zapis, backup.
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib, json, os, shutil, subprocess, sys, time

TS = time.strftime("%Y%m%d-%H%M%S")
BK = os.path.join(ROOT_DIR, "backups", "accept-c3-%s") % TS
MARK = "ACCEPT-C3 2026-11-30"

def md5(p):
    h = hashlib.md5()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def atomic_write(path, text):
    tmp = path + ".c3tmp.mjs"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)

def backup(path, name):
    os.makedirs(BK, exist_ok=True)
    dst = os.path.join(BK, name)
    shutil.copy2(path, dst)
    return dst

report = {"ts": TS, "backup_dir": BK, "changes": []}

# ---------------------------------------------------------------- server.js
SRV = os.path.join(ROOT_DIR, "server.js")
EXP_SRV = "5b377a8ca19cac65f8cf2e27a90a374b"

src = open(SRV, "r", encoding="utf-8").read()
cur = md5(SRV)
age_min = (time.time() - os.path.getmtime(SRV)) / 60.0
report["server_md5_before"] = cur
report["server_mtime_age_min"] = round(age_min, 1)

if MARK in src:
    report["changes"].append("server.js: juz zpatchowany (idempotencja) - pominiety")
else:
    if cur != EXP_SRV:
        sys.exit("GATE FAIL: md5 <REPO>/server.js = %s, oczekiwane %s" % (cur, EXP_SRV))
    if age_min < 15:
        sys.exit("GATE FAIL: mtime <REPO>/server.js ma %.1f min (<15 min) - inna karta pisze" % age_min)
    a = "// SMA Scores - wszystkie tokeny z sma_config.json (?limit=N, ?symbols=A,B)"
    b = "// Metrics bulk - zwraca spot + perp + vsBTC dla WSZYSTKICH tokenów"
    if src.count(a) != 1 or src.count(b) != 1:
        sys.exit("GATE FAIL: kotwice server.js nieunikalne (%d / %d)" % (src.count(a), src.count(b)))
    i, j = src.index(a), src.index(b)
    if not (3871 - 5 < src[:i].count("\n") + 1 < 3871 + 5):
        sys.exit("GATE FAIL: kotwica nie w oczekiwanym miejscu: linia %d" % (src[:i].count("\n") + 1))
    new_block = """// [%(mark)s] Legacy scoring SMA98 (scalpScore/swingScore) USUNIETY.
// Zrodlo prawdy: GET /api/v1/score/batch -> osie {trend, extremity, flow} w -100..+100.
// Trasy zostaja jako 410 Gone, zeby stare wywolania dostawaly jawny komunikat (nie 500/cisze).
const smaScoresGone = (res, what) => res.status(410).json({
  ok: false,
  error: 'gone',
  deprecated: what,
  message: 'Scoring 9 wskaznikow (scalp/swing) usuniety — zastapiony przez /api/v1/score/batch (osie trend/extremity/flow).',
  replaced_by: '/api/v1/score/batch',
})
app.get('/sma-scores/all', (req, res) => smaScoresGone(res, '/sma-scores/all'))
app.get('/sma-scores/:symbol', (req, res) => smaScoresGone(res, '/sma-scores/:symbol'))

""" % {"mark": MARK}
    out = src[:i] + new_block + src[j:]
    backup(SRV, "server.js")
    atomic_write(SRV, out)
    report["changes"].append("server.js: blok /sma-scores/all + /sma-scores/:symbol -> 410 Gone")

# ------------------------------------------------------ backend/scoringRoutes.js
SCR = os.path.join(ROOT_DIR, "backend", "scoringRoutes.js")
EXP_SCR = "86ef8ea4b13496bc5d3d3da131b53bfe"

src2 = open(SCR, "r", encoding="utf-8").read()
if MARK in src2:
    report["changes"].append("scoringRoutes.js: juz zpatchowany (idempotencja) - pominiety")
else:
    cur2 = md5(SCR)
    report["scoringRoutes_md5_before"] = cur2
    if cur2 != EXP_SCR:
        sys.exit("GATE FAIL: md5 scoringRoutes.js = %s, oczekiwane %s" % (cur2, EXP_SCR))
    a2 = "  // 3. Ewaluacja scoringowa tokenów na żądanie (dla Agenta Billa / Hermesa)"
    b2 = "  // 4. Backtest wag na historii świec"
    if src2.count(a2) != 1 or src2.count(b2) != 1:
        sys.exit("GATE FAIL: kotwice scoringRoutes.js nieunikalne (%d / %d)" % (src2.count(a2), src2.count(b2)))
    i2, j2 = src2.index(a2), src2.index(b2)
    new2 = """  // 3. [%(mark)s] Ewaluacja legacy scoringu 9 wskaznikow USUNIETA.
  // Zwracala wylosowane wartosci (Math.random) jako scalpScore/swingScore — nie moze byc zrodlem prawdy.
  // Zrodlo prawdy: GET /api/v1/score/batch -> osie {trend, extremity, flow} w -100..+100.
  app.post('/api/scoring/evaluate', expressJsonParser, (req, res) => {
    res.status(410).json({
      ok: false,
      error: 'gone',
      deprecated: '/api/scoring/evaluate',
      message: 'Scoring 9 wskaznikow (scalp/swing) usuniety — zastapiony przez /api/v1/score/batch (osie trend/extremity/flow).',
      replaced_by: '/api/v1/score/batch',
    })
  })

""" % {"mark": MARK}
    out2 = src2[:i2] + new2 + src2[j2:]
    backup(SCR, "scoringRoutes.js")
    atomic_write(SCR, out2)
    report["changes"].append("scoringRoutes.js: /api/scoring/evaluate -> 410 Gone (config GET/POST i /api/backtest/run nietkniete)")

report["server_md5_after"] = md5(SRV)
report["scoringRoutes_md5_after"] = md5(SCR)
report["grep"] = {
    "server.js": sum(open(SRV, encoding="utf-8").read().count(k) for k in ("scalpScore", "swingScore")),
    "scoringRoutes.js": sum(open(SCR, encoding="utf-8").read().count(k) for k in ("scalpScore", "swingScore")),
}
for f in (os.path.join(ROOT_DIR, "server.js"), os.path.join(ROOT_DIR, "backend", "scoringRoutes.js")):
    r = subprocess.run(["node", "--check", f], capture_output=True, text=True)
    report.setdefault("node_check", {})[f] = {"rc": r.returncode, "err": r.stderr.strip()[:300]}
    if r.returncode != 0:
        print(json.dumps(report, indent=2, ensure_ascii=False))
        sys.exit("NODE CHECK FAIL: %s -> %s" % (f, r.stderr.strip()[:300]))

print(json.dumps(report, indent=2, ensure_ascii=False))
