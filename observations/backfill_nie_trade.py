#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_nie_trade.py — karta t_3433f064 (follow-up t_548383e4 pkt 2).

Triage ma OCENIAC sygnal (tier/waga/percentyl), a nie byc rozliczany jak
pozycja. Wiersze poza T2 trzymaly pelna geometrie planu w `context_json`
(`plan.entry/sl/tp1/tp2`), wiec ocena wygladala jak trade.

Ten przebieg przenosi geometrie do `ctx["eval_geom"]` (kalibracja/resolve
dalej ja widzi) i stawia `nie_trade: true`. Wiersze T2 (jedyne handlowe)
zostaja nietkniete — ich geometria jest potrzebna `paper_open()`.

Idempotentny: drugie przebiegnięcie = 0 zmian. Zmienia WYŁACZNIE
`context_json` (nie rusza tier/score_q/kind/outcome/paper_positions).

  python3 backfill_nie_trade.py <db> [--dry]
"""
import json
import sqlite3
import sys

# Ten sam zestaw kluczy co TRADE_GEOM_KEYS w run_observations.py (karta
# t_548383e4). Musi byc identyczny, zeby stary wiersz i nowy wiersz z
# ingestu wygladaly tak samo dla resolve()/kalibracji.
GEOM_KEYS = ("entry", "sl", "tp1", "tp2", "tp", "entry_trigger", "rr")
PAPER_TIER = "T2"


def main():
    db = sys.argv[1]
    dry = "--dry" in sys.argv
    con = sqlite3.connect(db)
    con.row_factory = sqlite3.Row
    rows = con.execute(
        "SELECT id, context_json FROM observations"
        " WHERE json_extract(context_json,'$.plan.sl') IS NOT NULL"
        "   AND COALESCE(json_extract(context_json,'$.tier'),'') <> ?",
        (PAPER_TIER,)).fetchall()
    touched, skipped_t2, unchanged = 0, 0, 0
    for r in rows:
        try:
            ctx = json.loads(r["context_json"] or "{}")
        except Exception:                                      # noqa: BLE001
            continue
        if not isinstance(ctx, dict):
            continue
        tier = str(ctx.get("tier") or "").strip().upper()
        if tier == PAPER_TIER:
            skipped_t2 += 1
            continue
        plan = ctx.get("plan")
        if not isinstance(plan, dict):
            plan = {}
        keys = [k for k in GEOM_KEYS if isinstance(plan.get(k), (int, float))]
        if not keys and ctx.get("nie_trade"):
            unchanged += 1
            continue
        ev = ctx.get("eval_geom")
        if not isinstance(ev, dict):
            ev = {}
        for k in keys:
            ev[k] = plan.pop(k)
        if keys:
            ctx["plan"] = plan
            ctx["eval_geom"] = ev
        ctx["nie_trade"] = True
        if not dry:
            con.execute("UPDATE observations SET context_json=? WHERE id=?",
                        (json.dumps(ctx, ensure_ascii=False, sort_keys=True),
                         r["id"]))
        touched += 1
    if not dry:
        con.commit()
    print("backfill_nie_trade: kandydaci=%d zmieniono=%d T2_nietkniete=%d"
          " juz_ok=%d dry=%s" % (len(rows), touched, skipped_t2, unchanged, dry))
    for t, n, p in con.execute(
            "SELECT COALESCE(json_extract(context_json,'$.tier'),'brak') t,"
            " COUNT(*), SUM(CASE WHEN json_extract(context_json,'$.plan.sl')"
            " IS NOT NULL THEN 1 ELSE 0 END)"
            "  FROM observations GROUP BY 1 ORDER BY 2 DESC"):
        print("  tier=%-6s wiersze=%-6d plan.sl=%d" % (t, n, p or 0))


if __name__ == "__main__":
    main()
