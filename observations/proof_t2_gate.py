#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""proof_t2_gate.py — karta t_548383e4, dowody pkt 1 i 4 (na KOPII bazy).

Nie dotyka produkcji: robi kopie `obs.sqlite` do /tmp, dokłada JEDNA
obserwacje `kind='alert'` z tier='T1' i pelna geometria planu, po czym
puszcza `paper_open()` w dry-run. Oczekiwane: otwarto 0, pominieto >=1
(T1 odrzucony po tierze, nie po geometrii).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sqlite3
import sys

sys.path.insert(0, OBS_ROOT)
os.chdir(OBS_ROOT)

import run_observations as RO
import observations_db as ODB

LIVE = os.path.join(DATA_ROOT, "observations", "obs.sqlite")
COPY = "/tmp/t548383e4_proof.sqlite"

src = sqlite3.connect(LIVE)
dst = sqlite3.connect(COPY)
with dst:
    src.backup(dst)
dst.close()
src.close()

con = sqlite3.connect(COPY)
con.row_factory = sqlite3.Row
now_ms = int(__import__("time").time() * 1000)
plan = {"entry": 100.0, "sl": 97.0, "tp1": 106.0, "tp2": 110.0,
        "entry_trigger": 101.0, "plan_ts": now_ms - 3600 * 1000,
        "state": "WAIT"}
ctx = {"tier": "T1", "plan_state": "CZEKA", "plan": plan, "engine": "engine"}
before = con.execute("SELECT COUNT(*) FROM paper_positions").fetchone()[0]
oid = ODB.insert_observation(con, dict(
    ts=now_ms, kind="alert", source="engine", token="PROOF_T1", tf="1h",
    direction="LONG", stage=6, score_q=70.0, context=ctx))
print("seed PROOF_T1 obs_id=%s tier=T1 geom=kompletna" % oid)
out = RO.paper_open(con, now_ms, dry_run=True, bars_fn=lambda *a: [])
print("WYNIK:", json.dumps({k: out.get(k) for k in
                            ("opened", "skipped", "reasons", "t2_candidates")},
                           ensure_ascii=False))
pos = con.execute("SELECT COUNT(*) FROM paper_positions WHERE token='PROOF_T1'"
                  ).fetchone()[0]
print("pozycje PROOF_T1 =", pos, "| pozycji przed =", before,
      "| po =", con.execute("SELECT COUNT(*) FROM paper_positions").fetchone()[0])
con.close()
