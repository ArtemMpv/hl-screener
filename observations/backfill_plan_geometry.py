#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_plan_geometry.py — dosztukowanie geometrii planu do obserwacji T2.

Karta t_9ca05076. Geometria planu wchodzi do obserwacji JEDNYM wejsciem:
wierszem kandydata triage (`candidates.context.plan`). Obserwacje T2
utworzone PRZED wdrozeniem tej karty nie maja tych pol (powstaly, gdy triage
nie przenosil `plan_log`), a dedupe `should_create_setup` nie pozwala
utworzyc nowego wiersza tej samej trojki (token, tf, kierunek) — bez
backfillu paper nie widzi ani jednej geometrii do wygasniecia starych
wierszy (TTL `alert` = 48 h).

Skrypt NIE czyta `ichimoku_rsi.sqlite` (DoD jednego wejscia) — bierze gotowe
`plan` z ostatniego przebiegu triage i wpisuje je do `context_json`
obserwacji. Zero zmian w silnikach, zero handlu, zero nowych progow.

Uruchomienie:
  python3 backfill_plan_geometry.py --dry      # tylko raport
  python3 backfill_plan_geometry.py            # zapis
"""
import argparse
import json
import os
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_db as ODB          # noqa: E402
import observations_sources as SRC     # noqa: E402

# pola planu przenoszone do context_json obserwacji (jak w build_context)
PLAN_FIELDS = ("entry", "sl", "tp1", "tp2", "entry_trigger")


def read_candidates_plans(path=None):
    """{(TOKEN, tf, SIDE): plan} z ostatniego przebiegu triage (read-only).

    Wiersz niejednoznaczny (ta sama trojka, rozne plany) jest pomijany —
    backfill nie zgaduje geometrii.
    """
    path = path or SRC.TRIAGE_DB
    if not os.path.exists(path):
        return {}, 0
    con = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=5.0)
    con.row_factory = sqlite3.Row
    run = con.execute("SELECT MAX(run_id) FROM candidates").fetchone()[0]
    out, dup = {}, set()
    for r in con.execute(
            "SELECT token, tf, side, context FROM candidates WHERE run_id=?",
            (run,)):
        try:
            ctx = json.loads(r["context"] or "{}")
        except (ValueError, TypeError):
            continue
        plan = (ctx or {}).get("plan")
        if not isinstance(plan, dict) or not plan.get("state"):
            continue
        if plan.get("entry") is None or plan.get("sl") is None:
            continue
        key = (str(r["token"] or "").upper(), str(r["tf"] or "").upper(),
               str(r["side"] or "").upper())
        prev = out.get(key)
        if prev is not None and (prev.get("plan_ts"), prev.get("entry")) != \
                (plan.get("plan_ts"), plan.get("entry")):
            dup.add(key)
            continue
        out[key] = plan
    con.close()
    for k in dup:
        out.pop(k, None)
    return out, run


def plan_context(ctx, plan):
    """Nowy context_json obserwacji z geometria planu (te same pola co ingest)."""
    new = dict(ctx or {})
    new["plan"] = plan
    new["entry"] = plan.get("entry")
    new["sl"] = plan.get("sl")
    new["tp"] = plan.get("tp1")
    new["tp1"] = plan.get("tp1")
    new["tp2"] = plan.get("tp2")
    new["entry_trigger"] = plan.get("entry_trigger")
    new["plan_state"] = plan.get("state")
    new["plan_variant"] = plan.get("variant")
    new["plan_ts"] = plan.get("plan_ts")
    new["plan_expires_ts"] = plan.get("plan_expires_ts")
    new["plan_rr"] = plan.get("rr")
    new["plan_run_id"] = plan.get("plan_run_id")
    new["plan_backfill"] = 1
    return new


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true", help="bez zapisu")
    ap.add_argument("--limit", type=int, default=None)
    args = ap.parse_args()

    plans, run = read_candidates_plans()
    print("[backfill] plan_run=%s · trojek z geometria w triage: %d"
          % (run, len(plans)))

    con = ODB.open_db()
    rows = con.execute(
        "SELECT id, token, tf, direction, context_json FROM observations"
        " WHERE json_extract(context_json,'$.tier')='T2'"
        "   AND outcome IS NULL"
        "   AND json_extract(context_json,'$.plan') IS NULL"
        "   AND COALESCE(json_extract(context_json,'$.plan_state'),'')"
        "       <> 'SUPERSEDED'"
        " ORDER BY ts ASC").fetchall()
    if args.limit:
        rows = rows[:args.limit]
    upd, missing = [], {}
    for r in rows:
        r = dict(r)
        key = (str(r["token"] or "").upper(), str(r["tf"] or "").upper(),
               str(r["direction"] or "").upper())
        plan = plans.get(key)
        if plan is None:
            missing[r["token"]] = missing.get(r["token"], 0) + 1
            continue
        try:
            ctx = json.loads(r["context_json"] or "{}")
        except (ValueError, TypeError):
            ctx = {}
        upd.append((json.dumps(plan_context(ctx, plan), ensure_ascii=False,
                               sort_keys=True), r["id"]))
        print("[backfill] #%s %s %s %s -> entry=%s trigger=%s sl=%s tp1=%s (%s)"
              % (r["id"], r["token"], r["tf"], r["direction"],
                 plan.get("entry"), plan.get("entry_trigger"), plan.get("sl"),
                 plan.get("tp1"), plan.get("variant")))
    if upd and not args.dry:
        con.executemany("UPDATE observations SET context_json=? WHERE id=?",
                        upd)
        con.commit()
    con.close()
    print("[backfill] T2 bez planu: %d · uzupelniono: %d%s · bez geometrii w "
          "triage: %d %s"
          % (len(rows), len(upd), " (dry-run)" if args.dry else "",
             len(rows) - len(upd), missing or ""))
    return 0

if __name__ == "__main__":
    sys.exit(main())
