#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""report.py — raport kalibracyjny sekcji OBSERWACJE (SPEC-OBSERWACJE-FEED §5,§7).

Generuje raport z REALNYCH danych z obs.sqlite:
  - trafność per etap (3/4/5/6)
  - trafność per wariant (A1/A4/A5, limit_proximal vs post_sweep_reclaim)
  - trafność per kierunek (LONG/SHORT)
  - tabela "co PM uwaza (tags) vs co rynek zrobil (outcome)"

Uzycie:
  python3 report.py            # tekst (czytelne podsumowanie)
  python3 report.py --json     # JSON (dla API /observations/report)
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import observations_core as OC
import observations_db as ODB


def collect():
    con = ODB.open_db()
    obs, cms = ODB.report_inputs(con)
    con.close()
    return obs, cms


def build():
    obs, cms = collect()
    rep = OC.aggregate_report(obs, cms)
    # wariant wejscia (limit_proximal vs post_sweep_reclaim) — osobna tabela
    by_entry_variant = {}
    for o in obs:
        ctx = o.get("context_json") or {}
        if isinstance(ctx, str):
            try:
                ctx = json.loads(ctx)
            except Exception:
                ctx = {}
        key = ctx.get("entry_variant") or "brak"
        b = by_entry_variant.setdefault(key, {"n": 0, "tp": 0, "sl": 0,
                                             "invalidacja": 0, "wygasla_ttl": 0,
                                             "nierozstrzygnieta": 0})
        b["n"] += 1
        if o.get("outcome") in b:
            b[o["outcome"]] += 1
    for b in by_entry_variant.values():
        res = b["tp"] + b["sl"]
        b["wr"] = round(100.0 * b["tp"] / res, 1) if res else None
        b["pf"] = round(b["tp"] / b["sl"], 3) if b["sl"] else None
    rep["by_entry_variant"] = by_entry_variant
    rep["generated_utc"] = __import__("time").strftime("%Y-%m-%dT%H:%M:%SZ",
                                                     __import__("time").gmtime())
    return rep


def fmt(b):
    return ("n=%-4d tp=%-3d sl=%-3d inval=%-3d ttl=%-3d nieroz=%-3d wr=%s pf=%s"
            % (b.get("n", 0), b.get("tp", 0), b.get("sl", 0),
               b.get("invalidacja", 0), b.get("wygasla_ttl", 0),
               b.get("nierozstrzygnieta", 0),
               b.get("wr") if b.get("wr") is not None else "-",
               b.get("pf") if b.get("pf") is not None else "-"))


def text(rep):
    L = []
    L.append("=== RAPORT KALIBRACYJNY — OBSERWACJE ===")
    L.append("wygenerowano: %s | obserwacji: %d | skomentowanych: %d"
             % (rep.get("generated_utc"), rep.get("n_observations", 0),
                rep.get("n_commented", 0)))
    L.append("")
    L.append("-- trafność per etap --")
    for k in sorted(rep.get("by_stage", {}), key=lambda x: (x == "None", x)):
        L.append("  etap %-4s %s" % (k, fmt(rep["by_stage"][k])))
    L.append("")
    L.append("-- trafność per wariant (A1/A4/A5) --")
    for k in sorted(rep.get("by_variant", {})):
        L.append("  %-8s %s" % (k, fmt(rep["by_variant"][k])))
    L.append("")
    L.append("-- wariant wejscia (limit_proximal / post_sweep_reclaim) --")
    for k in sorted(rep.get("by_entry_variant", {})):
        L.append("  %-20s %s" % (k, fmt(rep["by_entry_variant"][k])))
    L.append("")
    L.append("-- trafność per kierunek --")
    for k in sorted(rep.get("by_direction", {})):
        L.append("  %-6s %s" % (k, fmt(rep["by_direction"][k])))
    L.append("")
    L.append("-- co PM uwaza (tags) vs co rynek zrobil (outcome) --")
    tt = rep.get("tags_vs_outcome", [])
    if not tt:
        L.append("  (brak komentarzy z etykietami)")
    else:
        agg = {}
        for row in tt:
            agg.setdefault(row["tag"], []).append("%s:%d" % (row["outcome"], row["n"]))
        for tag in sorted(agg):
            L.append("  %-20s %s" % (tag, "  ".join(agg[tag])))
    L.append("")
    L.append("-- razem --")
    L.append("  " + fmt(rep.get("totals", {})))
    return "\n".join(L)


def main():
    rep = build()
    if "--json" in sys.argv:
        sys.stdout.write(json.dumps(rep, ensure_ascii=False, indent=2))
    else:
        sys.stdout.write(text(rep) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
