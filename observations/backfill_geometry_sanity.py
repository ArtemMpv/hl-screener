#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_geometry_sanity.py — karta t_75f566f6.

Przepuszcza istniejace obserwacje (obs.sqlite) przez sanity geometrii TP/SL
(ten sam modul co w `run_observations.py` -> `geometry_sanity.py`) i raportuje
przed/po: ile wierszy mialo RR > 20 oraz TP > 100 % ceny.

Uzycie (VPS):
  <VENV>/bin/python <OBS_DIR>/backfill_geometry_sanity.py \
      --db <OBS_DIR>/obs.sqlite --hours 72            # raport
  ... --apply                                                   # zapis

Tryb domyslny to raport (read-only, nic nie zapisuje). `--apply` zapisuje
poprawiony `context_json` (zachowujac klucze planu) i zaznacza
`context_json.geom_warnings` / `geom_weak` / `geom_label`.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import json
import os
import shutil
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


def _rr(entry, sl, tp):
    e, s, t = _num(entry), _num(sl), _num(tp)
    if e is None or s is None or t is None:
        return None
    risk = abs(e - s)
    if risk <= 0:
        return None
    return abs(t - e) / risk


def _geom(ctx):
    """Geometria wiersza: (entry, sl, tp1, tp2, atr)."""
    plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
    plan = plan or {}
    entry = _num(plan.get("entry"))
    if entry is None:
        entry = _num(ctx.get("entry"))
    sl = _num(plan.get("sl"))
    if sl is None:
        sl = _num(plan.get("invalidation"))
    if sl is None:
        sl = _num(ctx.get("sl"))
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


def _atr_from_candles(token, tf, cache):
    """ATR14 z swiec (fallback, gdy wiersz nie ma `atr` w context_json).

    Zrodlo: `observations_sources.load_candles` + `rsidiv.atr14` — te same
    swiece, ktore widzi silnik. Zwraca None gdy brak danych.
    """
    key = (str(token).upper(), str(tf))
    if key in cache:
        return cache[key]
    val = None
    try:
        import observations_sources as SRC
        import rsidiv as R
        a = SRC.load_candles(token, tf)
        if a is not None and len(a) > 15:
            import numpy as np
            arr = np.array(a, dtype=np.float64)
            at = R.atr14(arr[:, 2], arr[:, 3], arr[:, 4])
            if len(at):
                v = float(np.nanmedian(at[-100:]))
                if v == v and v > 0:
                    val = v
    except Exception:
        val = None
    cache[key] = val
    return val


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
    ap.add_argument("--hours", type=float, default=72.0)
    ap.add_argument("--all", action="store_true",
                    help="cala baza, bez limitu okna czasowego")
    ap.add_argument("--apply", action="store_true",
                    help="zapis poprawionego context_json (domyslnie raport)")
    ap.add_argument("--backup", action="store_true",
                    help="kopia bazy przed --apply")
    args = ap.parse_args()

    con = sqlite3.connect(args.db)
    con.row_factory = sqlite3.Row
    since = int((time.time() - args.hours * 3600) * 1000)
    if args.all:
        rows = con.execute(
            "SELECT id, ts, token, tf, direction, context_json FROM observations "
            "ORDER BY id").fetchall()
    else:
        rows = con.execute(
            "SELECT id, ts, token, tf, direction, context_json FROM observations "
            "WHERE ts >= ? ORDER BY id", (since,)).fetchall()

    before_rr20 = before_tp100 = 0
    after_rr20 = after_tp100 = 0
    before_stored_rr20 = after_stored_rr20 = 0
    clipped = wide_sl = weak = changed = 0
    worst = []
    atr_cache = {}
    atr_fallback = 0

    for r in rows:
        try:
            ctx = json.loads(r["context_json"] or "{}")
        except (ValueError, TypeError):
            continue
        if not isinstance(ctx, dict):
            continue
        entry, sl, tp1, tp2, atr = _geom(ctx)
        if entry is None:
            continue
        rr_before = _rr(entry, sl, tp1)
        if rr_before is not None and rr_before > 20.0:
            before_rr20 += 1
        # RR ZAPISANY w kontekście (to widzi UI i ranking) — liczony osobno:
        # glodowa wartosc (np. 7,8e13) tez jest "RR > 20".
        stored_rr = _num(ctx.get("rr"))
        if stored_rr is not None and stored_rr > 20.0:
            before_stored_rr20 += 1
        price = _num(ctx.get("price")) or entry
        if tp1 is not None and price and abs(tp1 - price) / price > 1.0:
            before_tp100 += 1

        res = GS.sanitize_geometry(r["tf"], r["direction"], entry, sl, tp1,
                                   tp2, atr)
        if atr is None or atr <= 0:
            atr2 = _atr_from_candles(r["token"], r["tf"], atr_cache)
            if atr2 is not None:
                atr_fallback += 1
                res = GS.sanitize_geometry(r["tf"], r["direction"], entry, sl,
                                           tp1, tp2, atr2)
                res["atr"] = atr2
        rr_after = res["rr_tp1"]
        if rr_after is not None and rr_after > 20.0:
            after_rr20 += 1
        p2 = _num(ctx.get("price")) or entry
        if res["tp1"] is not None and p2 and abs(res["tp1"] - p2) / p2 > 1.0:
            after_tp100 += 1
        if res["clipped_tp"]:
            clipped += 1
        if GS.WARN_SL_WIDE in res["warnings"]:
            wide_sl += 1
        if res["weak"]:
            weak += 1
        if rr_before is not None and rr_before > 20.0:
            worst.append((round(rr_before, 1), r["token"], r["tf"],
                          r["direction"], rr_after))

        if args.apply:
            new_ctx = dict(ctx)
            if res.get("atr") and not _num(ctx.get("atr")):
                new_ctx["atr"] = res["atr"]
            GS.apply_to_observation_context(
                new_ctx, {"tf": r["tf"], "direction": r["direction"]})
            new_stored_rr = _num(new_ctx.get("rr"))
            if new_stored_rr is not None and new_stored_rr > 20.0:
                after_stored_rr20 += 1
            if json.dumps(new_ctx, sort_keys=True) != \
                    json.dumps(ctx, sort_keys=True):
                con.execute("UPDATE observations SET context_json=? WHERE id=?",
                            (json.dumps(new_ctx, ensure_ascii=False,
                                        sort_keys=True), int(r["id"])))
                changed += 1
        else:
            # tryb raport: liczymy RR, jakie byloby PO sanity
            probe = dict(ctx)
            GS.apply_to_observation_context(
                probe, {"tf": r["tf"], "direction": r["direction"]})
            probe_rr = _num(probe.get("rr"))
            if probe_rr is not None and probe_rr > 20.0:
                after_stored_rr20 += 1

    if args.apply:
        if args.backup:
            dst = "%s.bak-geom-%s" % (args.db, time.strftime("%Y%m%d-%H%M%S"))
            shutil.copy2(args.db, dst)
            print("backfill: kopia bazy -> %s" % dst)
        con.commit()
    con.close()

    worst.sort(reverse=True)
    print("backfill_geometry_sanity: baza=%s okno=%sh wierszy=%d tryb=%s"
          % (args.db, args.hours, len(rows), "apply" if args.apply else "raport"))
    print("  PRZED: RR>20 = %d | TP > 100%% ceny = %d" % (before_rr20,
                                                          before_tp100))
    print("  PO:    RR>20 = %d | TP > 100%% ceny = %d" % (after_rr20,
                                                          after_tp100))
    print("  RR zapisany w kontekście > 20: PRZED = %d | PO = %d"
          % (before_stored_rr20, after_stored_rr20))
    print("  TP przyciete = %d | SL za szeroki = %d | slaba geometria = %d"
          % (clipped, wide_sl, weak))
    print("  ATR z fallbacku (swiece) = %d" % atr_fallback)
    if args.apply:
        print("  zapisanych wierszy = %d" % changed)
    if worst:
        print("  najgorsze RR przed -> po (top 10):")
        for w in worst[:10]:
            print("    RR %s -> %s | %s %s %s" % (w[0], w[4], w[1], w[2], w[3]))


if __name__ == "__main__":
    sys.exit(main())
