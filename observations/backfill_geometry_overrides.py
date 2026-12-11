#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_geometry_overrides.py — sanity geometrii na `obs_level_overrides`.

Karta t_75f566f6: po korekcie PM poziomy trafiaja do `obs_level_overrides`
i paper liczy na nich fill/R. Jesli poziomy maja absurdalna geometrie
(RR 101, 70), zanieczyszczaja statystyki paper.

Skrypt:
  * czyta kazdy override, bierze ATR/tf/direction z parent observation
  * sanity geometrii (ten sam modul co observations/geometry_sanity.py)
  * TP przyciete, RR przeliczone PO sanity
  * weak (RR < 1.0) -> rr_tp1 = NULL + note 'slaba geometria' (paper tego
    wiersza nie otwiera)

Domyslnie RAPORT (read-only). Zapis tylko z --apply.
Uzycie: python3 backfill_geometry_overrides.py --db ... [--apply]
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

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import geometry_sanity as GS   # noqa: E402

DB = os.path.join(DATA_ROOT, "observations", "obs.sqlite")


def num(x):
    try:
        if x is None:
            return None
        f = float(x)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=DB)
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    con = sqlite3.connect(args.db)
    con.row_factory = sqlite3.Row
    rows = con.execute(
        "SELECT o.id, o.obs_id, o.entry, o.sl, o.tp1, o.tp2, o.rr_tp1, "
        "o.rr_tp2, o.direction, o.source, o.note, "
        "b.tf, b.direction AS b_direction, b.context_json "
        "FROM obs_level_overrides o "
        "LEFT JOIN observations b ON b.id = o.obs_id "
        "ORDER BY o.id").fetchall()

    changed = clipped = weak = before_rr20 = after_rr20 = 0
    worst = []
    for r in rows:
        e, s = num(r["entry"]), num(r["sl"])
        t1, t2 = num(r["tp1"]), num(r["tp2"])
        if e is None or s is None or t1 is None:
            continue
        risk = abs(e - s)
        rr_before = (abs(t1 - e) / risk) if risk > 0 else None
        if rr_before is not None and rr_before > 20.0:
            before_rr20 += 1

        atr = tf = None
        direction = r["direction"] or r["b_direction"] or "LONG"
        try:
            ctx = json.loads(r["context_json"] or "{}")
            if isinstance(ctx, dict):
                atr = num(ctx.get("atr"))
                tf = ctx.get("tf") or r["tf"]
        except (ValueError, TypeError):
            pass
        if atr is None:
            try:
                ctx = json.loads(r["context_json"] or "{}")
                p = ctx.get("plan") if isinstance(ctx, dict) else None
                if isinstance(p, dict):
                    atr = num(p.get("atr"))
            except (ValueError, TypeError):
                pass

        res = GS.sanitize_geometry(tf, direction, e, s, t1, t2, atr)
        if res["clipped_tp"]:
            clipped += 1
        if res["weak"]:
            weak += 1
        rr_after = res["rr_tp1"]
        if rr_after is not None and rr_after > 20.0:
            after_rr20 += 1
        if rr_before is not None and rr_before > 20.0:
            worst.append((round(rr_before, 1), r["obs_id"], r["id"],
                          rr_after))

        if not args.apply:
            continue
        new_note = r["note"]
        if res["weak"]:
            new_note = "slaba geometria"
        if (res["tp1"] != t1 or res["tp2"] != t2 or res["rr_tp1"] != rr_before
                or new_note != r["note"]):
            con.execute(
                "UPDATE obs_level_overrides SET tp1=?, tp2=?, rr_tp1=?, "
                "rr_tp2=?, note=? WHERE id=?",
                (res["tp1"], res["tp2"],
                 res["rr_tp1"] if not res["weak"] else None,
                 res["rr_tp2"] if not res["weak"] else None,
                 new_note, int(r["id"])))
            changed += 1

    if args.apply:
        con.commit()
    con.close()
    worst.sort(reverse=True)
    print("backfill_geometry_overrides: db=%s wierszy=%d tryb=%s"
          % (args.db, len(rows), "apply" if args.apply else "raport"))
    print("  PRZED: override RR>20 = %d | PO: %d" % (before_rr20, after_rr20))
    print("  TP przyciete = %d | slaba geometria = %d | zapisanych = %d"
          % (clipped, weak, changed))
    for w in worst[:10]:
        print("    RR %s -> %s | obs %s override %s" % (w[0], w[3], w[1], w[2]))


if __name__ == "__main__":
    main()
