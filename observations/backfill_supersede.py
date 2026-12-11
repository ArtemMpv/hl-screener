#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_supersede.py — C1 backfill: porzadkuje ISTNIEJACE duplikaty.

Dla kazdej trojki (token, tf, direction) zostawiamy JEDNA aktywna
obserwacje (nierozliczona, bez SUPERSEDED), reszte nierozliczonych
oznaczamy plan_state=SUPERSEDED + superseded_by=<id aktywnej>.

Czego NIE robi:
  * nie usuwa zadnego wiersza (historia zostaje),
  * nie rusza wierszy ROZLICZONYCH (C2: plan zamrozony),
  * nie rusza obs_outcome_log,
  * nie zmienia poziomow ani score.

Ktory wiersz zostaje aktywny: najnowszy NIEROZLICZONY danej trojki
(ts, potem id). To on jest "setupem obowiazujacym" w UI.

Uzycie:
  python3 backfill_supersede.py --dry-run     # raport bez zapisu
  python3 backfill_supersede.py               # zapis
"""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_db as ODB  # noqa: E402


def groups(con):
    """[(token, tf, direction, [wiersze nierozliczone nowsze->starsze])]"""
    rows = [dict(r) for r in con.execute(
        "SELECT id, token, tf, direction, ts, stage, context_json"
        " FROM observations WHERE outcome IS NULL"
        " ORDER BY token, tf, direction, ts DESC, id DESC").fetchall()]
    out, cur, key = [], [], None
    for r in rows:
        k = (str(r["token"]).upper(), r["tf"], str(r["direction"]).upper())
        if k != key:
            if cur:
                out.append((key, cur))
            cur, key = [], k
        cur.append(r)
    if cur:
        out.append((key, cur))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    con = ODB.open_db()
    marked = 0
    multi = 0
    for (tok, tf, direction), rows in groups(con):
        if len(rows) < 2:
            continue
        multi += 1
        keep = rows[0]
        if args.dry_run:
            print("%-10s %-3s %-5s: aktywny #%s (etap %s), do SUPERSEDED: %s"
                  % (tok, tf, direction, keep["id"], keep["stage"],
                     ", ".join("#%s" % r["id"] for r in rows[1:])))
            marked += len(rows) - 1
            continue
        marked += ODB.supersede_older(con, tok, tf, direction, keep["id"])
    if not args.dry_run:
        con.commit()
    con.close()
    print("grup z duplikatami: %d | wierszy oznaczonych SUPERSEDED: %d%s"
          % (multi, marked, " (DRY-RUN, nic nie zapisano)" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
