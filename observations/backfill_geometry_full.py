#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_geometry_full.py — karta t_75f566f6 (pelny zakres).

Przepuszcza obserwacje przez TEN SAM modul co engine (`geometry_sanity.py`):
  * sanity TP/SL (limit ATR, limit RR, SL za szeroki) -> TP przyciete + RR po sanity
  * walidacja STRONY triggera wobec ceny rynkowej (dowod ZEC) -> flaga + tier T0

Tryb domyslny: RAPORT (read-only). `--apply` zapisuje poprawiony
`context_json` (tier siedzi w context_json, nie w kolumnie).

Uzycie:
  <VENV>/bin/python backfill_geometry_full.py \\
      --db <OBS_DIR>/obs.sqlite --hours 0        # raport, 0 = cala baza
  ... --apply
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

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import geometry_sanity as GS   # noqa: E402


def _num(x):
    try:
        if x is None:
            return None
        f = float(x)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def _plan_of(ctx):
    p = ctx.get("plan")
    return p if isinstance(p, dict) else {}


def _geom(ctx):
    """Geometria wiersza z context_json: (entry, sl, tp1, tp2, atr)."""
    plan = _plan_of(ctx)
    entry = _num(plan.get("entry"))
    if entry is None:
        entry = _num(ctx.get("entry"))
    sl = _num(plan.get("sl"))
    if sl is None:
        sl = _num(ctx.get("sl"))
    if sl is None:
        sl = _num(ctx.get("invalidation"))
    tp1 = _num(plan.get("tp1"))
    if tp1 is None:
        tp1 = _num(ctx.get("tp1"))
    if tp1 is None:
        tp1 = _num(ctx.get("tp"))
    tp2 = _num(plan.get("tp2"))
    if tp2 is None:
        tp2 = _num(ctx.get("tp2"))
    atr = _num(plan.get("atr"))
    if atr is None:
        atr = _num(ctx.get("atr"))
    return entry, sl, tp1, tp2, atr


def _rr(entry, sl, tp):
    e, s, t = _num(entry), _num(sl), _num(tp)
    if e is None or s is None or t is None:
        return None
    risk = abs(e - s)
    if risk <= 0:
        return None
    return abs(t - e) / risk


def _price(ctx):
    """Cena rynkowa chwili emisji: plan.price > levels.price."""
    plan = _plan_of(ctx)
    p = _num(plan.get("price"))
    if p is None:
        p = _num(ctx.get("price"))
    if p is None:
        lv = ctx.get("levels")
        if isinstance(lv, dict):
            p = _num(lv.get("price"))
    return p


def _trigger(ctx):
    plan = _plan_of(ctx)
    t = _num(plan.get("entry_trigger"))
    if t is None:
        t = _num(ctx.get("entry_trigger"))
    if t is None:
        t = _num(plan.get("trigger"))
    return t


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
    ap.add_argument("--hours", type=float, default=0.0,
                    help="okno w godzinach; 0 = cala baza")
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    if not os.path.exists(args.db):
        print("BRAK BAZY: %s" % args.db)
        return 2
    con = sqlite3.connect(args.db)
    con.row_factory = sqlite3.Row

    if args.hours and args.hours > 0:
        since = int((time.time() - args.hours * 3600) * 1000)
        rows = con.execute(
            "SELECT id, token, tf, direction, kind, context_json "
            "FROM observations WHERE ts >= ? ORDER BY id", (since,)).fetchall()
    else:
        rows = con.execute(
            "SELECT id, token, tf, direction, kind, context_json "
            "FROM observations ORDER BY id").fetchall()

    cfg = GS.load_config()
    b_rr20 = b_tp100 = b_side = 0
    a_rr20 = a_tp100 = a_side = 0
    clipped = wide = weak = 0
    rr_none = 0
    rows_changed = []
    for r in rows:
        try:
            ctx = json.loads(r["context_json"] or "{}")
        except (ValueError, TypeError):
            continue
        if not isinstance(ctx, dict):
            continue
        e, s, t1, t2, atr = _geom(ctx)
        rr_before = _rr(e, s, t1)
        if rr_before is not None and rr_before > 20:
            b_rr20 += 1
        if e and t1 is not None and abs(t1 - e) / e > 1.0:
            b_tp100 += 1
        trig = _trigger(ctx)
        px = _price(ctx)
        side_before = GS.check_trigger_side(r["direction"], trig, px, cfg=cfg)
        if side_before.get("checked") and not side_before.get("ok"):
            b_side += 1

        before = json.dumps(ctx, ensure_ascii=False, sort_keys=True)
        GS.apply_to_observation_context(
            ctx, {"tf": r["tf"], "direction": r["direction"]}, cfg=cfg)
        after = json.dumps(ctx, ensure_ascii=False, sort_keys=True)

        # RR bierzemy z MODULU (on liczy po sanity i zeruje RR dla
        # `degenerate`). Recompute na surowych danych dawal fałszywe
        # "RR>20" dla wierszy z ryzykiem ~0 (risk 1,7e-5 -> RR 11648).
        rr_after = ctx.get("rr")
        if rr_after is None and not ctx.get("geom_weak"):
            rr_after = _rr(e, s, ctx.get("tp1"))
        if rr_after is not None and rr_after > 20:
            a_rr20 += 1
        if e and ctx.get("tp1") is not None and abs(ctx["tp1"] - e) / e > 1.0:
            a_tp100 += 1
        if ctx.get("geom_trigger_side_invalid"):
            a_side += 1
        w = ctx.get("geom_warnings") or []
        if GS.WARN_TP_CLIPPED in w:
            clipped += 1
        if GS.WARN_SL_WIDE in w:
            wide += 1
        if ctx.get("geom_weak"):
            weak += 1
        if ctx.get("rr") is None and (e is not None):
            rr_none += 1
        if before != after:
            rows_changed.append((r["id"], ctx))

    print("backfill_geometry_full: baza=%s okno=%s wierszy=%d tryb=%s"
          % (args.db, ("%.1fh" % args.hours) if args.hours else "CALA BAZA",
             len(rows), "APPLY" if args.apply else "raport"))
    print("  PRZED: RR>20 = %d | TP > 100%% ceny = %d | trigger zla strona = %d"
          % (b_rr20, b_tp100, b_side))
    print("  PO   : RR>20 = %d | TP > 100%% ceny = %d | trigger zla strona = %d"
          % (a_rr20, a_tp100, a_side))
    print("  TP przyciete = %d | SL za szeroki = %d | slaba geometria = %d | "
          "RR=None (degenerat/zero) = %d | wierszy do zmiany = %d"
          % (clipped, wide, weak, rr_none, len(rows_changed)))

    if args.apply and rows_changed:
        con.execute("BEGIN IMMEDIATE")
        for rid, ctx in rows_changed:
            con.execute("UPDATE observations SET context_json=? WHERE id=?",
                        (json.dumps(ctx, ensure_ascii=False, sort_keys=True),
                         rid))
        con.commit()
        print("  ZAPISANO %d wierszy" % len(rows_changed))
    elif args.apply:
        print("  brak zmian")
    return 0


if __name__ == "__main__":
    sys.exit(main())
