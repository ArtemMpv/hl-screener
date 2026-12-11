#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_1w_tf.py — jednorazowy backfill kandydatow TF 1w (karta t_e0044da5).

Powod: do 01.12.2026 `run_observations.TF_MS` nie znal TF `1w`, wiec bramka
`if tf not in TF_MS` w `ingest()` wyrzucala CALY tygodniowy TF (silnik
ichimoku_rsi skanuje 1w/1d/3h/1h). Kursor `triage_cand` przesunal sie juz
za tych kandydatow, wiec sam fix kodu nie odtworzy ich w `observations`.

Skrypt NIE ma wlasnej logiki zapisu: cofa kursor na kopii PRZED pierwszym
kandydatem 1w z ostatniego przebiegu triage i wola produkcyjny
`run_observations.ingest()` (te same bramki, dedup i supersede). Kursor
wraca na MAX(id) po przebiegu, wiec kolejne cykle cron dzialaja normalnie.

Uruchamiac pod tym samym lockiem co cron, zeby nie kolidowac z przebiegiem:
  flock -n /var/lock/obs_run.lock -c \
    os.path.join(ROOT_DIR, 'venv_div', 'bin', 'python ', 'root', 'observations', 'backfill_1w_tf.py')

Idempotentny: drugie uruchomienie nie tworzy duplikatow (dedup setupu).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import os
import sqlite3
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import observations_db as ODB          # noqa: E402
import observations_sources as SRC     # noqa: E402
import run_observations as RO         # noqa: E402


def main():
    con = ODB.connect()
    tri = sqlite3.connect("file:%s?mode=ro" % SRC.TRIAGE_DB, uri=True)
    try:
        run_id = tri.execute("SELECT MAX(run_id) FROM candidates").fetchone()[0]
        ids = [int(r[0]) for r in tri.execute(
            "SELECT id FROM candidates WHERE run_id=? AND tf='1w' ORDER BY id",
            (run_id,))]
    finally:
        tri.close()
    print("run_id=%s kandydatow 1w=%d" % (run_id, len(ids)))
    if not ids:
        print("brak kandydatow 1w — nic do backfillu")
        return 0
    first = min(ids)
    cur = ODB.get_cursor(con, RO.CURSOR_CAND)
    print("kursor triage_cand=%d, pierwszy kandydat 1w id=%d" % (cur, first))
    if first - 1 < cur:
        ODB.set_cursor(con, RO.CURSOR_CAND, first - 1)
        print("kursor cofniety do %d (tylko dla tego przebiegu)" % (first - 1))
    created, skipped = RO.ingest(con, int(time.time() * 1000))
    after = ODB.get_cursor(con, RO.CURSOR_CAND)
    n = con.execute("SELECT COUNT(*) FROM observations WHERE tf='1w'"
                    " AND kind<>'plan'").fetchone()[0]
    print("ingest: utworzono=%d pominieto=%d, kursor=%d, "
          "obserwacje 1w (bez podgladow)=%d" % (created, skipped, after, n))
    return 0


if __name__ == "__main__":
    sys.exit(main())
