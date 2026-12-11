#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_obs.py — jednorazowy backfill cyklu zycia obserwacji (P2).

Robi 3 rzeczy (wszystkie idempotentne, mozna w razie potrzeby odpalic
wielokrotnie):

  1. REKONSTRUKCJA LOGU: obserwacje, ktore maja prawdziwy wynik w kolumnie
     `outcome`, ale w `obs_outcome_log` maja tylko slabszy wpis (np.
     `nierozstrzygnieta` zamiast prawdziwego `tp`) — dostaja wpis w logu
     zgodny z kolumna. Log jest jednym zrodlem prawdy, wiec MUSI zawierac
     to, co kolumna twierdzi.
  2. BACKFILL KOLUMNY: `observations.outcome` przeliczane z logu
     (kanoniczny wpis: tp/sl > invalidacja > wygasla_ttl > nierozstrzygnieta,
     przy remisie najnowszy).
  3. STATUSY ZYCIA: `obs_status` = rozliczona / do_rozliczenia / wygasla.

Uzycie:
    python3 backfill_obs.py --db <OBS_DIR>/obs.sqlite [--dry-run]
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import observations_db as ODB  # noqa: E402


def rebuild_log(conn, dry_run=False):
    """Wpisuje do logu brakujace wpisy odpowiadajace kolumnie outcome.

    Log jest append-only — NIGDY nie usuwamy i nie zmieniamy istniejacych
    wpisow. Dodajemy tylko brakujacy wpis, gdy kolumna twierdzi wynik
    "mocniejszy" niz wszystkie wpisy w logu.
    """
    added = 0
    details = []
    for r in conn.execute("SELECT id, outcome, outcome_ts, outcome_price,"
                          " outcome_r FROM observations"
                          " WHERE outcome IS NOT NULL").fetchall():
        obs_id = int(r["id"])
        cur = r["outcome"]
        rank_cur = ODB._OUTCOME_RANK.get(cur, 0)
        if rank_cur <= 0:
            continue
        cand = ODB.outcome_from_log(conn, obs_id)
        rank_log = ODB._OUTCOME_RANK.get(cand["method"], 0) if cand else 0
        if rank_cur > rank_log:
            if not dry_run:
                conn.execute(
                    "INSERT INTO obs_outcome_log (obs_id, resolved_by, method,"
                    " bar_ts, note, ts) VALUES (?,?,?,?,?,?)",
                    (obs_id, "backfill", cur, r["outcome_ts"],
                     "rekonstrukcja: kolumna outcome (prawdziwy wynik) vs"
                     " log=%s" % (cand["method"] if cand else "brak"),
                     int(r["outcome_ts"] or 0)))
            added += 1
            details.append({"obs_id": obs_id, "kolumna": cur,
                            "log": cand["method"] if cand else None})
    return added, details


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=ODB.OBS_DB)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    con = ODB.open_db(args.db)
    print("baza: %s (dry_run=%s)" % (args.db, args.dry_run))

    added, details = rebuild_log(con, dry_run=args.dry_run)
    print("1) log: dodanych wpisow = %d" % added)
    for d in details[:40]:
        print("   obs %s: kolumna=%s log=%s" % (d["obs_id"], d["kolumna"],
                                                 d["log"]))

    if args.dry_run:
        # dry-run NIE MOZE zapisowac — liczymy bez zmian w bazie
        fixed, before, no_log = ODB.backfill_outcome_from_log(con, dry_run=True)
        cnt = ODB.sync_lifecycle_status(con, dry_run=True)
    else:
        fixed, before, no_log = ODB.backfill_outcome_from_log(con)
        cnt = ODB.sync_lifecycle_status(con)
    print("3) obs_status: %s" % json.dumps(cnt, ensure_ascii=False))

    # weryfikacja końcowa
    rows = con.execute(
        "SELECT COUNT(*) n_all,"
        " SUM(CASE WHEN outcome IS NOT NULL THEN 1 ELSE 0 END) n_outcome,"
        " SUM(CASE WHEN obs_status='rozliczona' THEN 1 ELSE 0 END) n_rozl,"
        " SUM(CASE WHEN obs_status='do_rozliczenia' THEN 1 ELSE 0 END) n_oczek,"
        " SUM(CASE WHEN obs_status='wygasla' THEN 1 ELSE 0 END) n_wyg,"
        " SUM(CASE WHEN status='nowa' THEN 1 ELSE 0 END) n_status_nowa"
        " FROM observations").fetchone()
    print("4) po backfillu: %s" % dict(rows))
    con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
