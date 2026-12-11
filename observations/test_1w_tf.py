#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Test karty t_e0044da5: 1w przechodzi triage -> observations.

Uruchamiany w <REPO>/_t_e0044da5_check (sandbox; PROD nietkniety poza
read-only odczytem triage.sqlite i kopii obs.sqlite).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import importlib.util
import json
import os
import shutil
import sqlite3
import sys
import time

HERE = os.path.join(ROOT_DIR, "_t_e0044da5_check")
sys.path.insert(0, HERE)
sys.path.append(OBS_ROOT)   # reszta modulow (plan_core, soft_rules...) z PROD

NEW = {}
for m in ("observations_core", "observations_db", "observations_sources"):
    NEW[m] = __import__(m)
import run_observations as RO

OC, ODB, SRC = NEW["observations_core"], NEW["observations_db"], NEW["observations_sources"]

# stara wersja sources (PROD) do parity pozostalych TF
spec = importlib.util.spec_from_file_location("src_old", os.path.join(OBS_ROOT, "observations_sources.py"))
OLD = importlib.util.module_from_spec(spec)
spec.loader.exec_module(OLD)

fails = []


def chk(name, cond, info=""):
    print(("OK   " if cond else "FAIL ") + name + (" :: " + str(info) if info else ""))
    if not cond:
        fails.append(name)


now_ms = int(time.time() * 1000)
WEEK = SRC.WEEK_MS
MON = SRC.MONDAY_ANCHOR_MS

# ---------------------------------------------------------------- 1) TF_MS
chk("TF_MS[1w] w run_observations", RO.TF_MS.get("1w") == 604800000, RO.TF_MS.get("1w"))
chk("TF_MS[1w] w observations_db", ODB.TF_MS.get("1w") == 604800000, ODB.TF_MS.get("1w"))

# ------------------------------------------------- 2) swiece 1w z dysku (1d)
wk = SRC.load_candles("BTC", "1w")
chk("load_candles(BTC,1w) != None", wk is not None and len(wk) > 8,
    None if wk is None else len(wk))
if wk is not None:
    starts = [int(r[0]) for r in wk]
    chk("1w: wszystkie ts = poniedzialek 00:00 UTC",
        all(s % WEEK == MON % WEEK for s in starts),
        sorted({(s % WEEK) for s in starts}))
    chk("1w: ts rosnace i bez duplikatow",
        starts == sorted(set(starts)))
    chk("1w: ostatni tydzien ZAMKNIETY (start+7d <= now)",
        starts[-1] + WEEK <= now_ms,
        (starts[-1] + WEEK - now_ms) / 3600000.0)
    # OHLC musi zgadzac sie z 1d z tego samego tygodnia
    d = SRC.load_candles("BTC", "1d")
    w0 = wk[-1]
    lo = int(w0[0])
    inside = [r for r in d if lo <= int(r[0]) < lo + WEEK]
    chk("1w OHLC = agregat 1d z tego tygodnia",
        len(inside) == 7
        and abs(float(max(r[2] for r in inside)) - float(w0[2])) < 1e-9
        and abs(float(min(r[3] for r in inside)) - float(w0[3])) < 1e-9
        and abs(float(inside[0][1]) - float(w0[1])) < 1e-9
        and abs(float(inside[-1][4]) - float(w0[4])) < 1e-9,
        "dni=%d" % len(inside))

# ------------------------------------------- 3) parity pozostalych TF (1:1)
for tf in ("1h", "3h", "15m", "2h", "4h", "1d"):
    a = SRC.load_candles("BTC", tf)
    b = OLD.load_candles("BTC", tf)
    same = (a is None and b is None) or (
        a is not None and b is not None and a.shape == b.shape and (a == b).all())
    chk("parity load_candles(BTC,%s) stara==nowa" % tf, same,
        None if a is None else a.shape)

# ------------------------------------------------------------- 4) TTL per TF
chk("TTL alert 1w = 336 h", OC.ttl_hours("alert", "1w") == 336.0,
    OC.ttl_hours("alert", "1w"))
chk("TTL alert 1d bez zmian = 48 h", OC.ttl_hours("alert", "1d") == 48.0,
    OC.ttl_hours("alert", "1d"))
chk("TTL alert bez tf = 48 h (zgodnosc wstecz)", OC.ttl_hours("alert") == 48.0)
chk("TTL plan 1w = 24 h (podglad ma wlasny zegar)",
    OC.ttl_hours("plan", "1w") == 24.0, OC.ttl_hours("plan", "1w"))
chk("1w alert po 100 h NIE wygasl", not OC.ttl_expired("alert", now_ms - 100 * 3600000, now_ms, "1w"))
chk("1w alert po 180 h NIE wygasl (swieca 168 h)", not OC.ttl_expired("alert", now_ms - 180 * 3600000, now_ms, "1w"))
chk("1w alert po 400 h wygasl", OC.ttl_expired("alert", now_ms - 400 * 3600000, now_ms, "1w"))
chk("1d alert po 100 h wygasl (bez zmian)", OC.ttl_expired("alert", now_ms - 100 * 3600000, now_ms, "1d"))

# ------------------------------------- 5) INGEST na KOPII bazy (nie PROD)
test_db = os.path.join(HERE, "obs_test.sqlite")
for suffix in ("", "-wal", "-shm"):
    p = test_db + suffix
    if os.path.exists(p):
        os.remove(p)
src = sqlite3.connect("file:<OBS_DIR>/obs.sqlite?mode=ro", uri=True)
dst = sqlite3.connect(test_db)
with dst:
    src.backup(dst)
src.close()
dst.close()

os.environ["OBS_DB"] = test_db
ODB.OBS_DB = test_db                      # modul juz zaimportowany
con = ODB.open_db(test_db)

tri = sqlite3.connect("file:<DATA_DIR>/triage/triage.sqlite?mode=ro", uri=True)
tri.row_factory = sqlite3.Row
run_id = tri.execute("SELECT MAX(run_id) FROM candidates").fetchone()[0]
ids = [r[0] for r in tri.execute(
    "SELECT id FROM candidates WHERE run_id=? AND tf='1w' ORDER BY id", (run_id,))]
chk("triage: kandydaci 1w w runie %s" % run_id, len(ids) > 0, len(ids))
first = min(ids)
tri.close()
# kursor na kopii cofamy PRZED pierwszego kandydata 1w
con.execute("UPDATE obs_cursor SET last_id=? WHERE source='triage_cand'", (first - 1,))
before = con.execute("SELECT COUNT(*) FROM observations WHERE tf='1w'").fetchone()[0]
created, skipped = RO.ingest(con, now_ms)
after = con.execute("SELECT COUNT(*) FROM observations WHERE tf='1w'").fetchone()[0]
chk("ingest: wiersze 1w PO > PRZED", after > before, "%d -> %d" % (before, after))
chk("ingest: utworzono > 0", created > 0, created)
rows = con.execute(
    "SELECT id, token, direction, kind, stage, obs_status FROM observations"
    " WHERE tf='1w' AND outcome IS NULL ORDER BY id DESC LIMIT 5").fetchall()
print("    nowe 1w:", [dict(r) for r in rows])
chk("ingest: 1w nie sa pomijane na bramce TF",
    con.execute("SELECT COUNT(*) FROM observations WHERE tf='1w' AND ts > ?",
                (now_ms - 2 * 3600 * 1000,)).fetchone()[0] > 0)
# kind 1w: T2 -> alert (paper), reszta -> propozycja (stage 5), nigdy 'struktura'
kinds = {r[0] for r in con.execute(
    "SELECT DISTINCT kind FROM observations WHERE tf='1w' AND ts > ?",
    (now_ms - 3 * 3600 * 1000,))}
chk("ingest: nowe rodzaje 1w = alert/propozycja (nie 'struktura')",
    kinds <= {"alert", "propozycja"} and kinds, kinds)
chk("ingest: ALERT 1w (T2) nie jest zjadany przez podglad planu",
    con.execute("SELECT COUNT(*) FROM observations WHERE tf='1w' AND kind='alert'").fetchone()[0] > 0)

# ------------------------------------ 6) rozliczenie 1w na swiecach tygodniowych
r = con.execute("SELECT * FROM observations WHERE tf='1w' AND kind='alert'"
                " ORDER BY id DESC LIMIT 1").fetchone()
if r is not None:
    ctx = json.loads(r["context_json"] or "{}")
    wk_tok = SRC.load_candles(r["token"], "1w")
    bars_now = SRC.bars_from_ts(wk_tok, int(r["ts"]))
    chk("1w: brak zamknietego tygodnia po wpisie -> obserwacja czeka",
        len(bars_now) == 0, len(bars_now))
    chk("1w: swiece do rozliczenia tylko ZAMKNIETE tygodnie",
        all(int(b[0]) + WEEK <= now_ms
            for b in SRC.bars_from_ts(wk_tok, now_ms - 300 * 86400000)))
    old_ts = int(r["ts"]) - 21 * 86400000
    bars_old = SRC.bars_from_ts(wk_tok, old_ts)
    res = OC.resolve_outcome(direction=r["direction"], entry=ctx.get("entry"),
                             sl=ctx.get("sl"), tp=ctx.get("tp"),
                             zone_low=ctx.get("zone_low"), zone_high=ctx.get("zone_high"),
                             obs_ts=old_ts, bars=bars_old, ttl_bars=OC.TTL_BARS,
                             levels_active=True, entry_trigger=True)
    chk("resolve 1w: rozliczanie na swiecach tygodniowych (%s)" % r["token"],
        bool(res) and res.get("method") != "brak_danych" and res.get("n_bars", 0) >= 2,
        res and (res.get("method"), res.get("outcome"), res.get("n_bars")))
    chk("resolve 1w: wynik terminalny",
        bool(res) and res.get("outcome") in ("tp", "sl", "invalidacja",
                                            "wygasla_ttl", "nierozstrzygnieta"),
        res and res.get("outcome"))
    chk("1w: alert 40 h po wpisie nie jest po TTL",
        not OC.ttl_expired("alert", int(r["ts"]), int(r["ts"]) + 40 * 3600000, "1w"))
else:
    chk("resolve 1w: brak alertu 1w do testu", False)

con.close()
print("\nWYNIK: %d fail" % len(fails))
if fails:
    print("FAILED:", fails)
sys.exit(1 if fails else 0)
