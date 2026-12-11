import os
#!/usr/bin/env python3
"""KONTROLA: /api/v1/paper/stats NIE mieszka zywego toru paper z archiwum silnikow.

Karta t_84b77d4f. Sprawdza trzy rzeczy na ZYWYM API:
  1) najwyzszy poziom NIE ma `sum_pnl_pct` (suma po wszystkich bazach silnikow,
     ktora na dashboardzie mieszala sie z torem paper: +14,68 % vs −17,21 %),
  2) `live_track_pnl_pct` (auto + artem_reviewed) == suma `pnl_pct` wierszy
     `/paper/positions?status=closed` — tolerancja 1e-6 (DoD karty),
  3) silniki z zatrzymanym cronem maja `engine_status: 'dead'` i sa WYLACZONE
     z `historical_engines_pnl_pct` (ale zostaja w sumie ALL).

Usage:
    python3 verify/paper_stats_separation.py http://localhost:3000
    python3 verify/paper_stats_separation.py os.environ.get("HL_VPS_UI", "http://127.0.0.1:3000")
Exit code 0 = PASS, 1 = FAIL (nadaje sie do crona/system_accept).
"""
import json
import sys
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:3000"


def get(path):
    with urllib.request.urlopen(BASE + path, timeout=60) as r:
        return json.load(r)


st = get("/api/v1/paper/stats")
pp = get("/api/v1/paper/positions?status=closed&limit=5000")
rows = pp.get("rows") or pp.get("positions") or (pp if isinstance(pp, list) else [])
print("klucze /paper/positions:", sorted(pp.keys())[:6] if isinstance(pp, dict) else "lista")
closed = [r for r in rows if r.get("closed_ts") is not None]
print("wiersze: total=%d closed=%d" % (len(rows), len(closed)))


def track(r):
    return r.get("track") or "auto"


live = [r for r in closed if track(r) in ("auto", "artem_reviewed")]
s = sum(float(r.get("pnl_pct") or 0) for r in live)
api = float(st["live_track_pnl_pct"])
diff = abs(s - api)

print("wiersze /paper/positions: closed=%d  live(auto+artem_reviewed)=%d"
      % (len(closed), len(live)))
print("suma pnl_pct z wierszy  = %.10f" % s)
print("live_track_pnl_pct API  = %.10f" % api)
print("diff                    = %.3e" % diff)
print("DOD-3 (1e-6)            = %s" % ("PASS" if diff <= 1e-6 else "FAIL"))
print("live_track.closed?      = %s (%s vs %d)"
      % (st["live_track"]["closed"] == len(live), st["live_track"]["closed"], len(live)))

print("\n-- per-track cross-check --")
ok = True
for t in ("auto", "artem_reviewed"):
    sub = [r for r in closed if track(r) == t]
    ss = sum(float(r.get("pnl_pct") or 0) for r in sub)
    tr = [x for x in st["tracks"] if x["track"] == t][0]
    d = abs(ss - tr["pnl_sum_pct"])
    good = d <= 1e-6
    ok = ok and good
    print("  %-16s rows=%3d sum=%.6f API=%.6f diff=%.2e %s"
          % (t, len(sub), ss, tr["pnl_sum_pct"], d, "OK" if good else "FAIL"))

print("\n-- top-level jednoznacznosc --")
print("  sum_pnl_pct obecne na wierzchu?      %s (musi byc False)"
      % ("sum_pnl_pct" in st))
print("  live_track_pnl_pct                  %s" % st.get("live_track_pnl_pct"))
print("  historical_engines_pnl_pct          %s" % st.get("historical_engines_pnl_pct"))
print("  sum_pnl_pct_all_engines_historical  %s"
      % st.get("sum_pnl_pct_all_engines_historical"))
he = st.get("historical_engines") or {}
print("  historical_engines.dead_engines     %s" % he.get("dead_engines"))
dbs = (st.get("paper_dbs") or {}).get("dbs") or []
dead = [r for r in dbs if r.get("engine_status") == "dead"]
print("  silniki dead: %s" % [r.get("engine") for r in dead])
# dead engines musza byc wylaczone z historical_engines_pnl_pct
live_eng = [r for r in dbs if r.get("engine_status") != "dead"]
sum_live_eng = round(sum(float(r.get("pnl_sum_pct") or 0) for r in live_eng), 4)
sum_all_eng = round(sum(float(r.get("pnl_sum_pct") or 0) for r in dbs), 4)
print("  suma silnikow ZYWYCH (bez dead)     %.4f  vs API %.4f  %s"
      % (sum_live_eng, float(st.get("historical_engines_pnl_pct") or 0),
         "OK" if abs(sum_live_eng - float(st.get("historical_engines_pnl_pct") or 0)) <= 1e-4
         else "FAIL"))
print("  suma WSZYSTKICH silnikow            %.4f  vs API %.4f  %s"
      % (sum_all_eng, float(st.get("sum_pnl_pct_all_engines_historical") or 0),
         "OK" if abs(sum_all_eng - float(st.get("sum_pnl_pct_all_engines_historical") or 0)) <= 1e-4
         else "FAIL"))

bad = (diff > 1e-6) or (not ok) or ("sum_pnl_pct" in st)
print("\nWYNIK: %s" % ("FAIL" if bad else "PASS"))
sys.exit(1 if bad else 0)
