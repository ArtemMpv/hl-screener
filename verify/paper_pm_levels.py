#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify/paper_pm_levels.py — DOD karty t_5e1d1455 na ZYWYM API.

Sprawdza to, co widzi czlowiek/konsument, a nie kod:

  C1  `/api/v1/paper/stats` ma sekcje `correction_value` (tor `pm_levels`,
      `notional_virtual=true`, `in_portfolio=false`, ostrzezenie o portfelu),
  C2  `tracks` zawiera `pm_levels` z `notional_virtual=true` i
      `in_portfolio=false` (osobny tor pomiarowy, nie handlowy),
  C3  PnL portfela NIE zawiera lustra: `pnl_sum_pct` == suma `pnl_pct` wierszy
      `auto + artem_reviewed` (tolerancja 1e-4) i `live_track_pnl_pct` takze,
  C4  `?track=pm_levels` zwraca WYLACZNIE wiersze lustra (albo zero wierszy),
  C5  `/paper/stats?track=pm_levels` oznacza odpowiedz jako wirtualna
      (`track_notional_virtual=true`) — konsument nie pomiesza jej z portfelem,
  C6  licznik `corr_idle` jest spojny z baza: skorygowane `obs_id` bez pozycji
      `auto` (wymaga --db; bez tego check jest pomijany),
  C7  budzet ryzyka: `pm_levels` nie jest liczone do otwartych pozycji portfela
      (`open` w `tracks` = otwarte wiersze auto + artem_reviewed).

Uruchomienie:
  python3 verify/paper_pm_levels.py http://127.0.0.1:3000
  python3 verify/paper_pm_levels.py http://127.0.0.1:54450 --db <OBS_DIR>/obs.sqlite

Exit 0 = PASS (wszystkie sprawdzenia), 1 = FAIL.
"""
import json
import sqlite3
import sys
import urllib.request

FAILS = []
CHECKS = 0


def check(name, cond, detail=""):
    global CHECKS
    CHECKS += 1
    if cond:
        print("PASS  %s%s" % (name, ("  [%s]" % detail) if detail else ""))
    else:
        print("FAIL  %s%s" % (name, ("  [%s]" % detail) if detail else ""))
        FAILS.append(name)


def get(base, path):
    with urllib.request.urlopen(base.rstrip("/") + path, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    base = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3000"
    db_path = None
    if "--db" in sys.argv:
        db_path = sys.argv[sys.argv.index("--db") + 1]

    stats = get(base, "/api/v1/paper/stats")
    cv = stats.get("correction_value") or {}

    # C1 -------------------------------------------------------------- sekcja
    check("C1 stats ma sekcje correction_value", bool(cv), sorted(cv)[:6])
    check("C1 tor pomiarowy oznaczony jako wirtualny",
          cv.get("track") == "pm_levels" and cv.get("notional_virtual") is True
          and cv.get("in_portfolio") is False,
          "track=%s nv=%s in_portfolio=%s" % (cv.get("track"),
                                              cv.get("notional_virtual"),
                                              cv.get("in_portfolio")))
    check("C1 sekcja niesie ostrzezenie o portfelu",
          "NIE wchodzi do PnL portfela" in str(cv.get("warning") or ""),
          str(cv.get("warning"))[:60])
    for k in ("corr_value_R", "corr_value_R_ci95", "corr_hit_rate",
              "corr_direction", "corr_idle"):
        check("C1 sekcja ma pole %s" % k, k in cv, cv.get(k))

    # C2 --------------------------------------------------------------- tracks
    tracks = {t.get("track"): t for t in (stats.get("tracks") or [])}
    pm = tracks.get("pm_levels") or {}
    check("C2 tracks zawiera pm_levels z notional_virtual",
          pm.get("notional_virtual") is True and pm.get("in_portfolio") is False,
          "nv=%s in_portfolio=%s" % (pm.get("notional_virtual"),
                                     pm.get("in_portfolio")))
    check("C2 sciezki portfela NIE sa oznaczone jako wirtualne",
          all(not t.get("notional_virtual") for k, t in tracks.items()
              if k in ("auto", "artem_reviewed")),
          [k for k, t in tracks.items() if t.get("notional_virtual")])

    # C3 ------------------------------------------------- PnL portfela bez lustra
    rows = get(base, "/api/v1/paper/positions?status=closed&limit=1000")
    closed = rows.get("rows") or []
    by_track = {}
    for r in closed:
        by_track.setdefault(r.get("track") or "auto", []).append(
            float(r.get("pnl_pct") or 0.0))
    port = sum(sum(v) for k, v in by_track.items()
               if k in ("auto", "artem_reviewed"))
    pm_sum = sum(by_track.get("pm_levels") or [])
    check("C3 pnl_sum_pct == suma wierszy portfela (bez pm_levels)",
          abs(float(stats.get("pnl_sum_pct") or 0.0) - port) < 1e-4,
          "api=%s rows=%s" % (stats.get("pnl_sum_pct"), round(port, 4)))
    check("C3 live_track_pnl_pct == suma wierszy portfela",
          abs(float(stats.get("live_track_pnl_pct") or 0.0) - port) < 1e-4,
          "live=%s rows=%s" % (stats.get("live_track_pnl_pct"), round(port, 4)))
    if pm_sum:
        check("C3 lustro MA wlasny wynik (nie w portfelu)",
              abs(float(stats.get("pnl_sum_pct") or 0.0) - (port + pm_sum)) > 1e-9,
              "pm=%s" % round(pm_sum, 4))

    # C4 ------------------------------------------------- filtr ?track=pm_levels
    pm_rows = get(base, "/api/v1/paper/positions?track=pm_levels&limit=1000")
    lst = pm_rows.get("rows") or []
    check("C4 ?track=pm_levels zwraca tylko lustra",
          all((r.get("track") == "pm_levels") for r in lst),
          "%d wierszy" % len(lst))

    # C5 ------------------------------------------------------------ stats filtra
    pm_stats = get(base, "/api/v1/paper/stats?track=pm_levels")
    check("C5 stats?track=pm_levels oznacza liczby jako wirtualne",
          pm_stats.get("track_notional_virtual") is True,
          pm_stats.get("track_notional_virtual"))
    check("C5 pnl z filtra pm_levels == suma wierszy lustra",
          abs(float(pm_stats.get("pnl_sum_pct") or 0.0) - pm_sum) < 1e-4,
          "api=%s rows=%s" % (pm_stats.get("pnl_sum_pct"), round(pm_sum, 4)))

    # C7 ------------------------------------------------------- budzet ryzyka
    open_rows = (get(base, "/api/v1/paper/positions?status=open&limit=1000")
                 .get("rows") or [])
    open_port = len([r for r in open_rows
                     if (r.get("track") or "auto") in ("auto", "artem_reviewed")])
    check("C7 `open` w stats liczy tylko pozycje portfela",
          int(stats.get("open") or 0) == open_port,
          "api=%s portfel=%s (wszystkich otwartych=%d)"
          % (stats.get("open"), open_port, len(open_rows)))

    # C6 --------------------------------------------------------- corr_idle vs DB
    if db_path:
        con = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
        try:
            ovr = [int(r[0]) for r in con.execute(
                "SELECT DISTINCT obs_id FROM obs_level_overrides")]
            auto = {int(r[0]) for r in con.execute(
                "SELECT DISTINCT obs_id FROM paper_positions"
                " WHERE COALESCE(track,'auto')='auto'")}
        finally:
            con.close()
        idle = len([o for o in ovr if o not in auto])
        check("C6 corr_idle == skorygowane obs bez pozycji auto",
              int(cv.get("corr_idle") or 0) == idle,
              "api=%s db=%s (korekt=%d)" % (cv.get("corr_idle"), idle,
                                            len(ovr)))
        check("C6 corrections == liczba skorygowanych obs_id",
              int(cv.get("corrections") or 0) == len(ovr),
              "api=%s db=%s" % (cv.get("corrections"), len(ovr)))
    else:
        print("SKIP  C6 (podaj --db <sciezka obs.sqlite>)")

    print("\n%d sprawdzen, %d bledow" % (CHECKS, len(FAILS)))
    if FAILS:
        print("FAILED: " + "; ".join(FAILS))
        return 1
    print("VERIFY OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
