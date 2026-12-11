#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify_fill.py — DoD karty t_9ca05076: wymuszone wypełnienie planu V2.

Dziala WYLACZNIE na kopii bazy (<REPO>/obs_paper_test/obs.sqlite, env OBS_DB)
i na SWIECACH SYNTETYCZNYCH — produkcji nie dotyka, zlecen nie sklada.

Bierze REALNA geometrie planu z obserwacji T2 (entry V2 / trigger V1 / SL /
TP1 / TP2) i przewija swiece tak, zeby pokazac cala sciezke:
  aktywacja triggera -> wypełnienie na poziomie V2 -> TP1 (50 %) -> TP2.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sys

sys.path.insert(0, OBS_ROOT)
import observations_db as ODB          # noqa: E402
import run_observations as RO          # noqa: E402


def bars_for(plan, plan_ts_ms):
    """Swiece wymuszajace: aktywacja, wypełnienie V2, TP1, TP2 (SHORT)."""
    entry = float(plan["entry"])
    trig = float(plan["entry_trigger"])
    tp1 = float(plan["tp1"])
    tp2 = float(plan["tp2"])
    h = 3600_000
    t = int(plan_ts_ms)

    def bar(i, o, hi, lo, c):
        return [t + i * h, o, hi, lo, c, 1.0]

    return [
        # b0: low dotyka triggera (aktywacja), high NIE dochodzi do V2
        bar(1, entry, (trig + entry) / 2.0, trig * 0.997, entry * 0.999),
        # b1: high dochodzi do V2 -> WYPELNIENIE (limit), SL nietkniety
        bar(2, entry, entry * 1.005, entry * 0.999, entry),
        # b2: low dochodzi do TP1 (50 % pozycji)
        bar(3, entry, entry * 1.001, tp1 * 0.998, tp1),
        # b3: low dochodzi do TP2 (reszta)
        bar(4, tp1, tp1 * 1.001, tp2 * 0.995, tp2),
    ]


def main():
    con = ODB.open_db()
    row = con.execute(
        "SELECT id, token, tf, direction, ts, context_json FROM observations"
        " WHERE kind='alert'"
        "   AND json_extract(context_json,'$.tier')='T2'"
        "   AND json_extract(context_json,'$.plan.state')='WAIT'"
        "   AND json_extract(context_json,'$.plan.tp2') IS NOT NULL"
        "   AND direction='SHORT'"
        " ORDER BY ts DESC LIMIT 1").fetchone()
    if row is None:
        print("BRAK obserwacji T2 z geometria planu — uruchom backfill")
        return 2
    row = dict(row)
    ctx = json.loads(row["context_json"])
    plan = ctx["plan"]
    # Kopia testowa: tylko ten wiersz zostaje kandydatem paper (reszta T2
    # dostaje plan.state='SKIP'), zeby lejek dotyczyl jednego planu.
    con.execute(
        "UPDATE observations"
        "   SET context_json = json_set(context_json,'$.plan.state','SKIP')"
        " WHERE json_extract(context_json,'$.tier')='T2' AND id <> ?",
        (row["id"],))
    con.commit()
    # swiece musza byc PO chwili, od ktorej plan dziala (plan_ts) i PO
    # obserwacji — inaczej skan aktywacji ich nie widzi (zero look-aheadu)
    base = max(int(plan["plan_ts"]), int(row["ts"]))
    now = base + 10 * 3600_000
    bars = bars_for(plan, base)
    print("[verify] #%s %s %s %s · plan %s entry=%s trigger=%s sl=%s tp1=%s "
          "tp2=%s" % (row["id"], row["token"], row["tf"], row["direction"],
                      plan.get("variant"), plan["entry"],
                      plan["entry_trigger"], plan["sl"], plan["tp1"],
                      plan["tp2"]))
    print("[verify] swiece: %s" % [(b[0], b[2], b[3]) for b in bars])

    def bars_fn(token, tf, since_ms):
        return [b for b in bars if b[0] >= since_ms]

    out = RO.paper_open(con, now, limit=5, bars_fn=bars_fn,
                        funding={row["token"]: 0.0000125})
    print("[verify] paper_open: %s" % out)
    opened = [dict(r) for r in con.execute(
        "SELECT * FROM paper_positions").fetchall()]
    for p in opened:
        print("[verify] OTWARTA: id=%s obs=%s %s %s %s entry=%s sl=%s tp1=%s "
              "tp2=%s size=%s opened_ts=%s (%s) reason=%s"
              % (p["id"], p["obs_id"], p["token"], p["tf"], p["side"],
                 p["entry"], p["sl"], p["tp1"], p["tp2"], p["size_pct"],
                 p["opened_ts"], "bar wypełnienia"
                 if p["opened_ts"] == bars[1][0] else "!! inny bar",
                 p["exit_reason"]))

    mg = RO.paper_manage(con, now, bars_fn=bars_fn,
                         funding={row["token"]: 0.0000125})
    print("[verify] paper_manage: %s" % mg)
    print("[verify] wszystkie wiersze paper_positions:")
    for p in [dict(r) for r in con.execute(
            "SELECT * FROM paper_positions ORDER BY id").fetchall()]:
        print("  id=%s size=%s entry=%s exit=%s closed_ts=%s pnl=%s fees=%s "
              "funding=%s r=%s reason=%s"
              % (p["id"], p["size_pct"], p["entry"], p["exit_price"],
                 p["closed_ts"], p["pnl_pct"], p["fees_pct"],
                 p["funding_pct"], p["r_multiple"], p["exit_reason"]))
    agg = RO.paper_position_pnl(con, row["id"])
    print("[verify] wynik pozycji (wazony rozmiarem): %s" % agg)
    print("[verify] paper_stats: %s" % RO.paper_stats(con))
    con.close()
    return 0


if __name__ == "__main__":
    print("OBS_DB=%s" % os.environ.get("OBS_DB"))
    sys.exit(main())
