#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_plan.py — D2/B2: przeliczenie planu dla WSZYSTKICH obserwacji.

Przelicza plan_state / entry_trigger / entry_limit / invalidation /
rr_at_trigger / dist_to_trigger_pct / targets dla kazdej obserwacji
w obs.sqlite i zapisuje do context_json.

Uzycie (VPS):
    cd <OBS_DIR> && python3 backfill_plan.py            # podglad
    cd <OBS_DIR> && python3 backfill_plan.py --apply    # zapis

NIGDY nie zmienia logiki silnikow — zapisuje wylacznie context_json
obserwacji (warstwa prezentacji/planu).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import json
import os
import sqlite3
import sys
import time
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import plan_apply as PA  # noqa: E402

DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true",
                    help="zapis do obs.sqlite (domyslnie tylko raport)")
    ap.add_argument("--db", default=DB)
    ap.add_argument("--limit", type=int, default=0)
    args = ap.parse_args()

    t0 = time.time()
    con = sqlite3.connect(args.db, timeout=30)
    con.row_factory = sqlite3.Row
    rows = con.execute(
        "select id, token, tf, direction, stage, ts, context_json"
        " from observations order by id").fetchall()
    if args.limit:
        rows = rows[:args.limit]

    states = Counter()
    by_stage = Counter()
    ready = []
    no_plan = []
    changed_state = 0
    rr_changed = 0
    rr_ge = Counter()
    updates = []
    plans = {}

    for r in rows:
        obs = dict(r)
        ctx = PA._ctx_of(obs)
        old_state = ctx.get("plan_state")
        old_rr = ctx.get("rr_at_trigger")
        plan, state, reason = PA.compute_plan(obs, ctx)
        if plan is None:
            states["BRAK_PLANU"] += 1
            no_plan.append((obs["id"], obs["token"], obs["tf"], reason))
            continue
        states[state] += 1
        by_stage[(plan.get("plan_stage"), state)] += 1
        rr = plan.get("rr_at_trigger")
        if rr is not None:
            rr_ge[">=2.5" if rr >= 2.5 else "<2.5"] += 1
        if old_state != state:
            changed_state += 1
        if old_rr != rr:
            rr_changed += 1
        if state == "GOTOWE":
            ready.append((obs["id"], obs["token"], obs["tf"],
                          obs["direction"], plan.get("entry_trigger"), rr))
        newctx = dict(ctx)
        newctx.update(plan)
        newctx["plan_state"] = state
        newctx["plan_reason"] = reason
        plans[obs["id"]] = newctx
        updates.append((json.dumps(newctx, ensure_ascii=False,
                                   sort_keys=True), obs["id"]))

    if args.apply and updates:
        con.executemany("update observations set context_json = ? where id = ?",
                         updates)
        con.commit()

    print("=" * 62)
    print("BACKFILL PLANU (D2/B2)  baza=%s  obserwacji=%d  tryb=%s"
          % (args.db, len(rows), "APPLY" if args.apply else "DRY-RUN"))
    print("=" * 62)
    print("plan_state: " + ", ".join("%s=%d" % (k, v)
                                     for k, v in states.most_common()))
    print("zmienilo stan: %d / %d" % (changed_state, len(rows)))
    print("zmienilo rr_at_trigger: %d" % rr_changed)
    print("rr_at_trigger: " + ", ".join("%s=%d" % (k, v)
                                        for k, v in rr_ge.most_common()))
    print("--- stan wg etapu ---")
    for (st, state), n in sorted(by_stage.items(),
                                 key=lambda x: (str(x[0][0]), x[0][1])):
        print("  etap %-4s %-12s %d" % (st, state, n))
    print("--- GOTOWE (%d) ---" % len(ready))
    for row in ready[:40]:
        print("  id=%-5s %-8s %-4s %-5s trigger=%s rr=%s"
              % (row[0], row[1], row[2], row[3], row[4], row[5]))
    if len(ready) > 40:
        print("  ... +%d" % (len(ready) - 40))
    print("--- BRAK PLANU (%d) ---" % len(no_plan))
    for row in no_plan[:20]:
        print("  id=%-5s %-8s %-4s %s" % (row[0], row[1], row[2], row[3]))
    print("czas: %.1fs" % (time.time() - t0))

    # dump do pliku (raport do zalaczenia)
    out = os.path.join(HERE, "backfill_plan_report.json")
    try:
        with open(out, "w") as f:
            json.dump({
                "total": len(rows),
                "states": dict(states),
                "changed_state": changed_state,
                "rr_changed": rr_changed,
                "ready": ready,
                "no_plan": no_plan,
                "by_stage": {"%s|%s" % k: v for k, v in by_stage.items()},
            }, f, ensure_ascii=False, indent=1)
        print("raport: %s" % out)
    except Exception as e:
        print("raport nie zapisany: %s" % e)

    con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
