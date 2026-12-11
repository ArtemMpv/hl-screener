#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""lb_plan_geometry_migrate.py — bramka geometrii planow forward_lilben (v2).

Historia:
  v1 (karta t_de821803, 2026-12-01): aktywny plan z UJEMNYM RR (BIGTIME SHORT,
     rr = -0,0565) — tp2 wypadl po tej samej stronie co entry. Wprowadzono
     `plan_geometry_ok` + triggery `plans_guard_geometry_ins/upd`.
  v2 (karta t_8a34afa1, 2026-12-01): plan z ODWROCONA DRABINKA (TP2 blizej niz TP1,
     |tp2-entry| <= |tp1-entry|). TP1 = 1,5R (stala silnika), wiec 13/223 planow
     (5,8%) mialo TP2 przed TP1, w tym zywy id=122 MOVE SHORT (R_tp2 = 1,0205).
     Nowa niezmienna (zawsze wlaczona, NIE prog rr): LONG `tp1 < tp2`,
     SHORT `tp2 < tp1`. Triggers dostaja ten warunek.

Ten skrypt (jak v1):
  --check            (domyslnie, READ-ONLY) liczy naruszenia w `plans` — osobno
                     "zepsuta geometria" (rr<=0 / zla strona) i "odwrocona drabinka",
                     oraz raportuje, ktore wiersze sa nie-terminalne (stage 3/4).
  --apply            backup bazy (sqlite backup API) + DROP/CREATE triggerow
                     `plans_guard_geometry_ins/upd` + uniewaznienie wierszy
                     z ZEPSUTA GEOMETRIA (rr<=0 / zla strona, stage 3/4).
                     Wierszy z odwrocona drabinka NIE rusza (decyzja PM).
  --invalidate-id=ID[,ID...]
                     uniewaznia DOKLADNIE wskazane wiersze `plans` (stage 0 +
                     context_json.invalid_geometry + wpis w rejected_plans.log).
                     Uzywane swiadomie, po decyzji PM — nie jest automatem.
                     Z --apply: robi tez backup + triggery.
                     Bez --apply: tylko raport (dry-run).

Regula geometrii (identyczna jak `plan_geometry_ok` w forward_lilben.py):
  LONG : sl < entry < tp1 < tp2
  SHORT: tp2 < tp1 < entry < sl
  rr > 0
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib
import json
import os
import sqlite3
import sys
import time

DB = os.environ.get("LB_DB", os.path.join(DATA_ROOT, "forward_lilben", "lb.sqlite"))
BASE = os.environ.get("LB_HOME", os.path.join(DATA_ROOT, "forward_lilben"))
REJECT_LOG = os.environ.get("LB_REJECT_LOG") or os.path.join(BASE, "rejected_plans.log")
BACKUP_DIR = os.environ.get("LB_BACKUP_DIR", os.path.join(ROOT_DIR, "backups"))
STAGE_CANCELLED = 0
STAGE_OPEN = 3
STAGE_TOUCHED = 4

# v1: geometria niemozliwa do handlu (rr<=0 albo poziom po zlej stronie wejscia)
BAD_WHERE = """(entry IS NULL OR sl IS NULL OR tp1 IS NULL OR tp2 IS NULL OR rr IS NULL
   OR rr <= 0
   OR (UPPER(side) = 'LONG'  AND NOT (sl < entry AND entry < tp1 AND entry < tp2))
   OR (UPPER(side) = 'SHORT' AND NOT (tp1 < entry AND entry < sl AND tp2 < entry))
   OR UPPER(side) NOT IN ('LONG','SHORT'))"""

# v2: drabinka odwrocona — TP2 nie jest dalej niz TP1 (plan niewykonalny)
INVERTED_WHERE = """(UPPER(side) IN ('LONG','SHORT') AND entry IS NOT NULL AND tp1 IS NOT NULL
   AND tp2 IS NOT NULL
   AND ((UPPER(side) = 'LONG'  AND (tp2 - entry) <= (tp1 - entry))
     OR (UPPER(side) = 'SHORT' AND (entry - tp2) <= (entry - tp1))))"""

TRIGGERS = """
DROP TRIGGER IF EXISTS plans_guard_geometry_ins;
DROP TRIGGER IF EXISTS plans_guard_geometry_upd;
CREATE TRIGGER plans_guard_geometry_ins
BEFORE INSERT ON plans
WHEN NEW.stage = 3 AND (
  NEW.entry IS NULL OR NEW.sl IS NULL OR NEW.tp1 IS NULL OR NEW.tp2 IS NULL
  OR NEW.rr IS NULL OR NOT (NEW.rr > 0)
  OR NOT (
    (UPPER(NEW.side) = 'LONG'  AND NEW.sl < NEW.entry AND NEW.entry < NEW.tp1
                               AND NEW.tp1 < NEW.tp2)
    OR
    (UPPER(NEW.side) = 'SHORT' AND NEW.tp2 < NEW.tp1 AND NEW.tp1 < NEW.entry
                               AND NEW.entry < NEW.sl)
  ))
BEGIN
  SELECT RAISE(ABORT, 'plans: geometria planu zlamana (rr<=0, SL/TP po zlej stronie albo TP2 przed TP1)');
END;
CREATE TRIGGER plans_guard_geometry_upd
BEFORE UPDATE OF stage ON plans
WHEN NEW.stage = 3 AND (
  NEW.entry IS NULL OR NEW.sl IS NULL OR NEW.tp1 IS NULL OR NEW.tp2 IS NULL
  OR NEW.rr IS NULL OR NOT (NEW.rr > 0)
  OR NOT (
    (UPPER(NEW.side) = 'LONG'  AND NEW.sl < NEW.entry AND NEW.entry < NEW.tp1
                               AND NEW.tp1 < NEW.tp2)
    OR
    (UPPER(NEW.side) = 'SHORT' AND NEW.tp2 < NEW.tp1 AND NEW.tp1 < NEW.entry
                               AND NEW.entry < NEW.sl)
  ))
BEGIN
  SELECT RAISE(ABORT, 'plans: geometria planu zlamana (rr<=0, SL/TP po zlej stronie albo TP2 przed TP1)');
END;
"""


def ro():
    con = sqlite3.connect("file:%s?mode=ro" % DB, uri=True, timeout=30)
    con.row_factory = sqlite3.Row
    return con


def r_mults(r):
    """R_tp1 / R_tp2 z poziomow (strona-aware). None gdy risk == 0."""
    try:
        entry = float(r["entry"]); sl = float(r["sl"])
        tp1 = float(r["tp1"]); tp2 = float(r["tp2"])
    except (TypeError, ValueError):
        return None, None
    risk = abs(entry - sl)
    if risk <= 0:
        return None, None
    d = 1.0 if str(r["side"] or "").upper() == "LONG" else -1.0
    return ((tp1 - entry) * d) / risk, ((tp2 - entry) * d) / risk


def fmt_inv(r):
    t1, t2 = r_mults(r)
    return ("id=%s %-8s %-5s stage=%s entry=%s sl=%s tp1=%s tp2=%s rr=%s R_tp1=%s R_tp2=%s"
            % (r["id"], r["token"], r["side"], r["stage"], r["entry"], r["sl"], r["tp1"],
               r["tp2"], r["rr"],
               "?" if t1 is None else "%.4f" % t1, "?" if t2 is None else "%.4f" % t2))


def report(con):
    q_active = ("SELECT id, token, tf, side, entry, sl, tp1, tp2, rr, stage, ts"
                " FROM plans WHERE stage=? AND " + BAD_WHERE + " ORDER BY id")
    q_any = ("SELECT id, token, tf, side, entry, sl, tp1, tp2, rr, stage, ts"
             " FROM plans WHERE " + BAD_WHERE + " ORDER BY id")
    active = [dict(r) for r in con.execute(q_active, (STAGE_OPEN,))]
    print("AKTYWNE (stage=3) naruszajace geometrie: %d" % len(active))
    for r in active:
        print("  %s" % r)
    nonterm = [dict(r) for r in con.execute(q_any) if int(dict(r)["stage"] or -1) in (3, 4)]
    print("NIE-TERMINALNE (stage 3/4) naruszajace geometrie: %d" % len(nonterm))
    for r in nonterm:
        print("  %s" % r)

    inv = [dict(r) for r in con.execute(
        "SELECT id, token, tf, side, entry, sl, tp1, tp2, rr, stage, ts"
        " FROM plans WHERE " + INVERTED_WHERE + " ORDER BY stage, id")]
    inv_nonterm = [r for r in inv if int(r["stage"] or -1) in (STAGE_OPEN, STAGE_TOUCHED)]
    print("\nODWROCONA DRABINKA (TP2 <= TP1, |tp2-entry| <= |tp1-entry|): razem=%d,"
          " nie-terminalne=%d" % (len(inv), len(inv_nonterm)))
    for r in inv:
        print("  %s" % fmt_inv(r))

    cnt_all = con.execute("SELECT COUNT(*) FROM plans").fetchone()[0]
    by_stage = {dict(r)["stage"]: dict(r)["n"] for r in
                con.execute("SELECT stage, COUNT(*) n FROM plans GROUP BY stage")}
    print("\nplans: razem=%d, wg etapu=%s" % (cnt_all, by_stage))
    return active, nonterm, inv_nonterm


def backup():
    os.makedirs(BACKUP_DIR, exist_ok=True)
    stamp = time.strftime("%Y%m%d_%H%M%S", time.gmtime())
    dst_path = os.path.join(BACKUP_DIR, "lb-sqlite-plan-geometry-%s.sqlite" % stamp)
    src = sqlite3.connect("file:%s?mode=ro" % DB, uri=True, timeout=30)
    dst = sqlite3.connect(dst_path)
    with dst:
        src.backup(dst)
    src.close()
    dst.close()
    n = sqlite3.connect(dst_path).execute("SELECT COUNT(*) FROM plans").fetchone()[0]
    print("BACKUP: %s (plans=%d, %d B)" % (dst_path, n, os.path.getsize(dst_path)))
    return dst_path


def _reason_for(r):
    """Powod uniewaznienia + geometria do context_json."""
    t1, t2 = r_mults(r)
    rr = r["rr"]
    if (t1 is not None and t2 is not None and t2 <= t1):
        return "tp2_przed_tp1", t1, t2
    if rr is None or float(rr) <= 0:
        return "rr<=0", t1, t2
    return "geometria_sl_tp", t1, t2


def invalidate(con, rows, source):
    """Uniewaznia podane wiersze (stage=0 + ctx.invalid_geometry + log)."""
    if not rows:
        print("APLIKACJA: brak wierszy do uniewaznienia")
        return 0
    os.makedirs(os.path.dirname(REJECT_LOG) or ".", exist_ok=True)
    now = int(time.time() * 1000)
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())
    n = 0
    for r in rows:
        try:
            ctx = json.loads(r.get("context_json") or "{}")
        except Exception:                                            # noqa: BLE001
            ctx = {}
        reason, t1, t2 = _reason_for(r)
        inv_geo = dict(reason=reason, side=str(r["side"] or "").upper(),
                       entry=r["entry"], sl=r["sl"], tp1=r["tp1"], tp2=r["tp2"],
                       rr=r["rr"], previous_stage=r["stage"], source=source)
        if t2 is not None:
            inv_geo["r_tp2"] = round(t2, 6)
            inv_geo["r_tp1"] = round(t1, 6)
        ctx.update({
            "invalid_geometry": inv_geo,
            "stage_note": ("plan uniewazniony: %s — drabinka TP1/TP2 niewykonalna "
                           "(TP2 nie jest dalej niz TP1)" if reason == "tp2_przed_tp1"
                           else "plan uniewazniony: %s — zepsuta geometria (rr<=0 albo "
                                "SL/TP po zlej stronie wejscia)") % reason,
            "stage_ts": now, "stage_iso": stamp,
        })
        con.execute("UPDATE plans SET stage=?, context_json=? WHERE id=?",
                    (STAGE_CANCELLED, json.dumps(ctx, sort_keys=True), r["id"]))
        line = ("%s REJECT symbol=%s side=%s entry=%s sl=%s tp1=%s tp2=%s rr=%s reason=%s "
                "stage=%s mode=migrate" %
                (stamp, r["token"], str(r["side"] or "").upper(), r["entry"], r["sl"],
                 r["tp1"], r["tp2"], r["rr"], reason, r["stage"]))
        with open(REJECT_LOG, "a") as fh:
            fh.write(line + "\n")
        print("UNIEWAZNIONY: id=%s %s %s rr=%s -> stage=0 (%s)" %
              (r["id"], r["token"], r["side"], r["rr"], reason))
        n += 1
    return n


def load_by_ids(con_ro, ids):
    ph = ",".join("?" * len(ids))
    rows = con_ro.execute("SELECT id, token, side, entry, sl, tp1, tp2, rr, stage, context_json"
                          " FROM plans WHERE id IN (%s) ORDER BY id" % ph, ids).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        if int(d["stage"] or -1) not in (STAGE_OPEN, STAGE_TOUCHED):
            print("POMINIETY: id=%s %s stage=%s (nie jest nie-terminalny — bez zmian)"
                  % (d["id"], d["token"], d["stage"]))
            continue
        out.append(d)
    missing = sorted(set(ids) - {d["id"] for d in out})
    for m in missing:
        print("BRAK/TERMINALNY: id=%s" % m)
    return out


def main():
    args = sys.argv[1:]
    apply_mode = "--apply" in args
    ids = []
    for a in args:
        if a.startswith("--invalidate-id="):
            ids = [int(x) for x in a.split("=", 1)[1].replace(" ", "").split(",") if x]
    if not os.path.exists(DB):
        print("BRAK BAZY: %s" % DB)
        return 2
    print("DB: %s (md5 %s)" % (DB, hashlib.md5(open(DB, "rb").read()).hexdigest()))
    con = ro()
    active, nonterm, inv_nonterm = report(con)
    con.close()

    if ids:
        con = ro()
        targets = load_by_ids(con, ids)
        con.close()
        print("\nDO UNIEWAZNIENIA (--invalidate-id): %d wierszy" % len(targets))
        for r in targets:
            print("  %s" % fmt_inv(r))
        if not apply_mode:
            print("DRY-RUN: bez --apply nic nie zmieniono.")
            return 0

    if not apply_mode:
        ok = (len(active) == 0)
        print("\nWYNIK CHECK: %s (aktywne naruszenia=%d, nie-terminalne=%d,"
              " odwrocona drabinka nie-terminalna=%d)"
              % ("PASS" if ok else "FAIL", len(active), len(nonterm), len(inv_nonterm)))
        return 0 if ok else 1

    b = backup()
    con = sqlite3.connect(DB, timeout=30)
    con.row_factory = sqlite3.Row
    con.executescript(TRIGGERS)
    con.commit()
    print("TRIGGERY: plans_guard_geometry_ins/upd zalozone (DROP+CREATE, wersja z monotonicznoscia drabinki)")
    n_bad = invalidate(con, nonterm, source="lb_plan_geometry_migrate.py v2 t_de821803")
    n_ids = 0
    if ids:
        con_ro = ro()
        targets = load_by_ids(con_ro, ids)
        con_ro.close()
        n_ids = invalidate(con, targets, source="lb_plan_geometry_migrate.py v2 t_8a34afa1")
    con.commit()
    con.close()
    print("APLIKACJA: uniewazniono %d wierszy z zepsuta geometria + %d wskazanych (backup: %s)"
          % (n_bad, n_ids, b))
    con = ro()
    active2, nonterm2, inv2 = report(con)
    badges = [dict(r)["name"] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'plans_guard%'")]
    con.close()
    print("\nTRIGGERY w bazie: %s" % badges)
    ok = (len(active2) == 0 and len(badges) == 2)
    print("WYNIK APPLY: %s (aktywne naruszenia=%d, nie-terminalne=%d,"
          " odwrocona drabinka nie-terminalna=%d — te zostaja do decyzji PM)"
          % ("PASS" if ok else "FAIL", len(active2), len(nonterm2), len(inv2)))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
