#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Weryfikacja DoD karty t_758c3505 na KOPII bazy PROD (prod = read-only).

Uruchomienie (na VPS, kod produkcyjny, baza produkcyjna tylko do odczytu):

    scp verify/paper_review_ttl_48h.py root@127.0.0.1:<REPO>/verify_review_ttl_t758c3505/
    ssh root@127.0.0.1 'cd <OBS_DIR> && <VENV>/bin/python \
        <REPO>/verify_review_ttl_t758c3505/paper_review_ttl_48h.py'

Skrypt robi kopie `<OBS_DIR>/obs.sqlite` (backup API sqlite3,
WAL-safe) do `<REPO>/verify_review_ttl_t758c3505/obs_copy.sqlite` i cala zabawa
dzieje sie na kopii — PROD nie jest dotykany ani jednym INSERT-em.

Metoda: bierzemy trzy ISTNIEJACE wiersze `pending_review` z kopii bazy i
przestawiamy im zegar (`created_ts`) tak, jak wymaga scenariusz. Reszta wiersza
(token, obs, plan, geometria) zostaje nietknieta, wiec test idzie przez te sama
sciezke co PROD.

  D1  created_ts = teraz - 49 h -> 'expired' / review_timeout_48h
  D2  created_ts = teraz - 47 h -> ZOSTAJE 'pending_review' (granica 48 h)
  D3  expires_ts w przeszlosci (plan martwy, zegar kolejki jeszcze zywy)
      -> 'expired' / plan_window_expired
  D4  po przebiegu: ZERO pending_review starszych niz 48 h i zero z martwym planem
  D5  paper_positions bez zmian (przed/po) - kolejka nie dotyka pozycji
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sqlite3
import sys
import time

sys.path.insert(0, OBS_ROOT)
import run_observations as RO   # noqa: E402

SRC = os.path.join(DATA_ROOT, "observations", "obs.sqlite")
D = os.path.join(ROOT_DIR, "verify_review_ttl_t758c3505")
DST = os.path.join(D, "obs_copy.sqlite")
H = 3600_000

os.makedirs(D, exist_ok=True)
for suf in ("", "-wal", "-shm"):
    if os.path.exists(DST + suf):
        os.remove(DST + suf)

src = sqlite3.connect("file:%s?mode=ro" % SRC, uri=True)
dst = sqlite3.connect(DST)
src.backup(dst)
src.close()
con = dst
con.row_factory = sqlite3.Row
now = int(time.time() * 1000)
TTL = int(RO.REVIEW_TTL_MS)


def counts():
    return {r[0]: r[1] for r in con.execute(
        "SELECT status, COUNT(*) FROM paper_orders GROUP BY status")}


def positions():
    return {
        "rows": con.execute("SELECT COUNT(*) FROM paper_positions").fetchone()[0],
        "open": con.execute(
            "SELECT COUNT(*) FROM paper_positions WHERE closed_ts IS NULL"
        ).fetchone()[0],
        "by_track": {r[0]: r[1] for r in con.execute(
            "SELECT COALESCE(track,'auto') t, COUNT(*) FROM paper_positions"
            " GROUP BY 1")},
    }


before_c, before_p = counts(), positions()

ids = [r[0] for r in con.execute(
    "SELECT id FROM paper_orders WHERE status='pending_review'"
    " ORDER BY created_ts DESC LIMIT 5")]
id49, id47, idplan = ids[0], ids[1], ids[2]


def settime(oid, created_ts, expires_ts):
    con.execute(
        "UPDATE paper_orders SET created_ts=?, review_deadline_ts=?, expires_ts=?"
        " WHERE id=?", (created_ts, created_ts + TTL, expires_ts, oid))


settime(id49, now - 49 * H, now + 40 * H)     # zegar KOLEJKI przekroczony
settime(id47, now - 47 * H, now + 40 * H)     # jeszcze w kolejce (kontrola)
settime(idplan, now - 5 * H, now - 3 * H)     # plan juz martwy
con.commit()

mid_c = counts()
res = RO.paper_review_expire(con, now)
after_c, after_p = counts(), positions()


def row(oid):
    r = con.execute(
        "SELECT id, token, tf, status, expired_reason, reason, expired_ts,"
        " created_ts, review_deadline_ts, expires_ts FROM paper_orders"
        " WHERE id=?", (oid,)).fetchone()
    return dict(r) if r else None


out = {
    "now_iso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now / 1000)),
    "review_ttl_h": RO.REVIEW_QUEUE_TTL_H,
    "expire_result": res,
    "counts_before": before_c,
    "counts_after_seed": mid_c,
    "counts_after_expire": after_c,
    "positions_before": before_p,
    "positions_after": after_p,
    "positions_unchanged": before_p == after_p,
    "D1_49h": row(id49),
    "D2_47h": row(id47),
    "D3_plan_past": row(idplan),
    "leftovers_older_than_48h": con.execute(
        "SELECT COUNT(*) FROM paper_orders WHERE status='pending_review'"
        " AND COALESCE(review_deadline_ts, created_ts + ?) < ?",
        (TTL, now)).fetchone()[0],
    "leftovers_dead_plan": con.execute(
        "SELECT COUNT(*) FROM paper_orders WHERE status='pending_review'"
        " AND expires_ts IS NOT NULL AND expires_ts < ?",
        (now,)).fetchone()[0],
}
con.commit()
con.close()
print(json.dumps(out, indent=2, ensure_ascii=False))
