#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_plan_state.py — Z4: WAIT -> CZEKA w GORNYM `plan_state`.

Decyzja PAPER-T2 (karta t_b9c6f8ec, wdrozenie t_fa2250f4):
sprzed wdrozenia `build_context()` przepisywal do gornego
`context_json.plan_state` surowy stan SILNIKA ('WAIT' z `plan_log`
ichimoku_rsi / planow Lil Bena), ktory nie nalezy do slownika
`plan_core.PLAN_STATES = (CZEKA, GOTOWE, NIEAKTUALNE, SUPERSEDED)`.
API/UI wystawia to pole (`observationsRoutes.js`), wiec 60 wierszy na
produkcji pokazywalo stan spoza slownika.

Skrypt mapuje WYLACZNIE gorne `plan_state` (przez
`plan_core.normalize_state`) i dopisuje `plan.engine_state` z surowego
`plan.state` do audytu. NIE rusza:
  * `plan.state` (tej sciezki uzywa selekcja paper: '$.plan.state'='WAIT'),
  * poziomow (entry/sl/tp1/tp2), `tier`, `kind`, `outcome`, innych pol,
  * wierszy SUPERSEDED i wartosci juz ze slownika (idempotencja).

Uzycie:
  python3 backfill_plan_state.py --db <OBS_DIR>/obs.sqlite
  python3 backfill_plan_state.py --db ... --dry-run     # tylko raport
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_db as ODB  # noqa: E402
import plan_core as PC  # noqa: E402


def _ctx_of(raw):
    if isinstance(raw, dict):
        return raw
    try:
        v = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return v if isinstance(v, dict) else {}


def backfill(con, dry_run=False, log=print):
    """Mapuje gorne `plan_state` na slownik planu. Zwraca (zmienione, mapa)."""
    rows = con.execute(
        "SELECT id, context_json FROM observations"
        " WHERE COALESCE(json_extract(context_json,'$.plan_state'),'')"
        "       NOT IN ('', 'CZEKA', 'GOTOWE', 'NIEAKTUALNE', 'SUPERSEDED')"
    ).fetchall()
    changed = 0
    seen = {}
    upd = []
    for r in rows:
        ctx = _ctx_of(r["context_json"])
        old = ctx.get("plan_state")
        new = PC.normalize_state(old)
        if new is None or new == old:
            # nieznana wartosc albo 'None' — nie zgadujemy, zostawiamy jak jest
            if old is not None:
                seen[str(old)] = seen.get(str(old), 0) + 1
            continue
        ctx["plan_state"] = new
        plan = ctx.get("plan")
        if isinstance(plan, dict) and plan and "engine_state" not in plan:
            # audyt: skad wzieta wartosc (stan silnika zostaje w plan.state)
            plan = dict(plan)
            plan["engine_state"] = plan.get("state")
            ctx["plan"] = plan
        seen["%s->%s" % (old, new)] = seen.get("%s->%s" % (old, new), 0) + 1
        upd.append((json.dumps(ctx, ensure_ascii=False, sort_keys=True),
                    int(r["id"])))
        changed += 1
    if upd and not dry_run:
        con.executemany(
            "UPDATE observations SET context_json=? WHERE id=?", upd)
        con.commit()
    log("[plan_state] %s: zmieniono %d wierszy %s"
        % ("DRY-RUN" if dry_run else "OK", changed, seen or "{}"))
    return changed, seen


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=ODB.OBS_DB)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)
    con = ODB.open_db(args.db)
    try:
        backfill(con, dry_run=args.dry_run)
        left = con.execute(
            "SELECT COUNT(*) FROM observations"
            " WHERE COALESCE(json_extract(context_json,'$.plan_state'),'')"
            "       NOT IN ('', 'CZEKA', 'GOTOWE', 'NIEAKTUALNE',"
            "               'SUPERSEDED')").fetchone()[0]
        print("[plan_state] poza slownikiem pozostalo: %d" % int(left))
    finally:
        con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
