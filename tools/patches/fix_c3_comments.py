#!/usr/bin/env python3
# ACCEPT-C3 krok 2: usuniecie literalnych identyfikatorow scalpScore/swingScore z komentarzy (DoD: grep = 0)
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib, json, os, subprocess, sys

def md5(p):
    h = hashlib.md5()
    with open(p, "rb") as f:
        for c in iter(lambda: f.read(1 << 20), b""):
            h.update(c)
    return h.hexdigest()

def atomic_write(path, text):
    tmp = path + ".c3fix.mjs"
    open(tmp, "w", encoding="utf-8").write(text)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)

REPL = [
    ("Legacy scoring SMA98 (scalpScore/swingScore) USUNIETY.",
     "Legacy scoring SMA98 (pola scalp/swing) USUNIETY."),
    ("wylosowane wartosci (Math.random) jako scalpScore/swingScore — nie moze byc zrodlem prawdy.",
     "wylosowane wartosci (Math.random) jako pola scalp/swing — nie moze byc zrodlem prawdy."),
]

report = {}
for path in (os.path.join(ROOT_DIR, "server.js"), os.path.join(ROOT_DIR, "backend", "scoringRoutes.js")):
    src = open(path, encoding="utf-8").read()
    hits = []
    for a, b in REPL:
        if a in src:
            src = src.replace(a, b)
            hits.append(a[:40])
    if hits:
        atomic_write(path, src)
    n = src.count("scalpScore") + src.count("swingScore")
    lines = sum(1 for ln in src.splitlines() if "scalpScore" in ln or "swingScore" in ln)
    r = subprocess.run(["node", "--check", path], capture_output=True, text=True)
    report[path] = {"replaced": hits, "grep_substr": n, "grep_lines": lines,
                    "md5": md5(path), "node_check_rc": r.returncode, "err": r.stderr.strip()[:200]}

print(json.dumps(report, indent=2, ensure_ascii=False))
if any(v["grep_substr"] or v["node_check_rc"] for v in report.values()):
    sys.exit("FAIL: zostaly trafienia lub blad skladni")
