#!/usr/bin/env python3
"""migrate_obs_plan_state.py — JEDNORAZOWA retroakcja dla karty t_d18c64a4.

Cel: obserwacje `kind='alert'` w stanie `status='nowa'`, ktorych plan silnik
odrzucil (w `plan_log` MAX(run_id) stan kierunkowy != 'WAIT'), oznaczamy jako
`obs_status='anulowana'` + `outcome='plan_uniewazniony'` i dopisujemy powod
do `obs_outcome_log` (method='plan_state_check').

Zasady (karta t_d18c64a4):
  * NIE ruszamy `status`, `comment_count`, `context_json` — historia zostaje.
  * NIE ruszamy `kind='plan'` (zwierciadlo TOP 10), `struktura`, `propozycja`.
  * TF-y poza silnikiem (brak wiersza w plan_log) zostaja nietkniete.
  * Skrypt jest IDEMPOTENTNY: drugie uruchomienie = 0 zmian.
  * NIE jest w cronie — narzedzie reczne (`--apply`).

Uzycie:
    python3 migrate_obs_plan_state.py            # DRY-RUN (nic nie zapisuje)
    python3 migrate_obs_plan_state.py --apply    # zapis + backup + md5
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import time

OBS_DB = os.path.join(DATA_ROOT, "observations", "obs.sqlite")
PLAN_DB = os.path.join(DATA_ROOT, "ichimoku_rsi", "ichimoku_rsi.sqlite")
RESOLVED_BY = "plan_state_check"
METHOD = "plan_state_check"
OUTCOME = "plan_uniewazniony"
NEW_STATUS = "anulowana"

# ---------------------------------------------------------------- ZAKRES
# Karta t_d18c64a4: zakres jest ZMIERZONY i ZAMROZONY — dokladnie te 8 wierszy
# przy plan_log MAX(run_id)=47 (2026-11-30T22:10:03Z, decyzja PM z 30.11).
# Nie przeliczamy zakresu na nowo przy kazdym uruchomieniu: plan_log zyje
# co godzine, wiec stan planu potrafi wrocic do WAIT (dryf — patrz MON 1h:
# run 47 = NO_PLAN, run 48 = WAIT). Retroakcja dotyczy stanu z chwili decyzji.
SCOPE_RUN_ID = 47
SCOPE_IDS = [2736, 2954, 3100, 3268, 3435, 3627, 3694, 3899]


def md5_file(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def backup_db(db_path, now):
    """Kopia spójna (API sqlite3 backup), nie `cp` w trakcie WAL."""
    stamp = time.strftime("%Y%m%d-%H%M", time.localtime(now / 1000.0))
    dst = "%s.bak-planstate-%s" % (db_path, stamp)
    if os.path.exists(dst):
        return dst, False
    src = sqlite3.connect(db_path)
    try:
        out = sqlite3.connect(dst)
        try:
            src.backup(out)
        finally:
            out.close()
    finally:
        src.close()
    return dst, True


def plan_log_max_run(plan_path):
    p = sqlite3.connect("file:%s?mode=ro" % plan_path, uri=True)
    try:
        return p.execute("SELECT MAX(run_id) FROM plan_log").fetchone()[0]
    finally:
        p.close()


CAND_SQL = """
SELECT o.id                AS id,
       o.token             AS token,
       o.tf                AS tf,
       o.direction         AS direction,
       o.stage             AS stage,
       o.obs_status        AS obs_status,
       o.status            AS status_pm,
       o.kind              AS kind,
       o.comment_count     AS comment_count,
       o.outcome           AS outcome,
       pl.plan_up_state    AS plan_up_state,
       pl.plan_dn_state    AS plan_dn_state,
       pl.plan_up_reason   AS plan_up_reason,
       pl.plan_dn_reason   AS plan_dn_reason,
       (SELECT plan_up_state FROM pl.plan_log x WHERE x.token=o.token AND x.tf=o.tf
          AND x.run_id=(SELECT MAX(run_id) FROM pl.plan_log)) AS cur_up_state,
       (SELECT plan_dn_state FROM pl.plan_log x WHERE x.token=o.token AND x.tf=o.tf
          AND x.run_id=(SELECT MAX(run_id) FROM pl.plan_log)) AS cur_dn_state,
       (SELECT MAX(run_id) FROM pl.plan_log) AS cur_run_id
  FROM observations o
  JOIN pl.plan_log pl
    ON pl.token = o.token AND pl.tf = o.tf AND pl.run_id = ?
 WHERE o.id IN ({ids})
 ORDER BY o.id
"""


def cand_sql(ids):
    return CAND_SQL.format(ids=",".join("?" * len(ids)))

COUNTER_SQL = """
SELECT
  (SELECT COUNT(*) FROM observations WHERE obs_status='anulowana')          n_anulowana,
  (SELECT COUNT(*) FROM observations WHERE obs_status='do_rozliczenia')     n_do_rozliczenia,
  (SELECT COUNT(*) FROM observations WHERE outcome IS NULL)                 n_brak_outcome,
  (SELECT COUNT(*) FROM observations)                                       n_all,
  (SELECT COUNT(*) FROM observations WHERE kind='plan')                     n_kind_plan,
  (SELECT COUNT(*) FROM observations WHERE kind='struktura')                n_kind_struktura,
  (SELECT COUNT(*) FROM observations WHERE kind='propozycja')               n_kind_propozycja,
  (SELECT COUNT(*) FROM observations WHERE kind='plan' AND obs_status='podglad') n_plan_podglad
"""


def counters(conn):
    r = conn.execute(COUNTER_SQL).fetchone()
    keys = ["n_anulowana", "n_do_rozliczenia", "n_brak_outcome", "n_all",
            "n_kind_plan", "n_kind_struktura", "n_kind_propozycja",
            "n_plan_podglad"]
    return {k: int(r[k] or 0) for k in keys}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true",
                    help="wykonaj migracje (bez flagi = dry-run)")
    ap.add_argument("--db", default=OBS_DB)
    ap.add_argument("--plan-db", default=PLAN_DB)
    ap.add_argument("--run-id", type=int, default=SCOPE_RUN_ID,
                    help="run_id plan_log, z ktorego bierzemy powod (default 47)")
    ap.add_argument("--ids", default=",".join(str(i) for i in SCOPE_IDS),
                    help="lista obs_id zamrozonego zakresu (default 8 z karty)")
    ap.add_argument("--no-backup", action="store_true",
                    help="pomin backup (NIE zalecane)")
    args = ap.parse_args()

    scope_ids = [int(x) for x in str(args.ids).split(",") if x.strip()]

    now = int(time.time() * 1000)
    report = {"mode": "apply" if args.apply else "dry-run", "db": args.db,
              "plan_db": args.plan_db, "now_ms": now,
              "scope_run_id": args.run_id, "scope_ids": scope_ids}

    rid = args.run_id
    report["plan_log_max_run_id_now"] = plan_log_max_run(args.plan_db)
    report["plan_log_max_run_id"] = rid

    md5_before = md5_file(args.db)
    report["md5_before"] = md5_before

    if args.apply and not args.no_backup:
        path, created = backup_db(args.db, now)
        report["backup"] = path
        report["backup_created"] = created
        report["backup_md5_consistent_note"] = "kopia przez sqlite3 backup API (WAL-safe)"
    else:
        report["backup"] = None

    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("ATTACH DATABASE ? AS pl", (args.plan_db,))
        cnt_before = counters(conn)
        raw = [dict(r) for r in conn.execute(cand_sql(scope_ids),
                                            (rid, *scope_ids))]
        found = {r["id"] for r in raw}
        skipped = []
        for oid in scope_ids:
            if oid not in found:
                skipped.append({"id": oid, "why": "brak wiersza w plan_log dla (token,tf) w scope run — poza silnikiem"})
        cand = []
        for c in raw:
            if c["direction"] == "LONG":
                c["state"] = c["plan_up_state"]
                c["reason"] = c["plan_up_reason"]
                c["cur_state"] = c["cur_up_state"]
            else:
                c["state"] = c["plan_dn_state"]
                c["reason"] = c["plan_dn_reason"]
                c["cur_state"] = c["cur_dn_state"]
            c["drifted"] = (c["cur_state"] or "") == "WAIT" and (c["state"] or "") != "WAIT"
            why = None
            if c["kind"] != "alert":
                why = "kind != alert (%s)" % c["kind"]
            elif c["status_pm"] != "nowa":
                why = "status != nowa (%s)" % c["status_pm"]
            elif c["outcome"] is not None:
                why = "outcome juz ustawiony (%s) — historia" % c["outcome"]
            elif (c["obs_status"] or "") == NEW_STATUS:
                why = "juz anulowana (idempotencja)"
            elif (c["state"] or "") == "WAIT":
                why = "stan kierunkowy == WAIT w scope run — plan nieodrzucony"
            if why:
                skipped.append({"id": c["id"], "why": why})
            else:
                cand.append(c)
        report["candidates"] = cand
        report["n_candidates"] = len(cand)
        report["skipped"] = skipped
        report["n_skipped"] = len(skipped)

        changed = []
        if args.apply and cand:
            conn.execute("BEGIN IMMEDIATE")
            try:
                for c in cand:
                    cur = conn.execute(
                        "UPDATE observations SET obs_status=?, outcome=?, outcome_ts=?"
                        " WHERE id=? AND COALESCE(obs_status,'')<>'anulowana'"
                        "   AND outcome IS NULL AND kind='alert' AND status='nowa'",
                        (NEW_STATUS, OUTCOME, now, int(c["id"])))
                    if cur.rowcount != 1:
                        continue
                    conn.execute(
                        "INSERT INTO obs_outcome_log"
                        " (obs_id, resolved_by, method, bar_ts, note, ts)"
                        " VALUES (?,?,?,?,?,?)",
                        (int(c["id"]), RESOLVED_BY, METHOD, None, c["reason"], now))
                    changed.append(c["id"])
                conn.commit()
            except Exception:
                conn.rollback()
                raise
        report["changed_ids"] = changed
        report["n_changed"] = len(changed)

        cnt_after = counters(conn)
        report["counters_before"] = cnt_before
        report["counters_after"] = cnt_after

        # Wiersze poza zakresem wymienione w karcie — potwierdzenie stanu.
        out_of_scope = {}
        for oid in (2723, 3773):
            r = conn.execute("SELECT id, token, tf, direction, obs_status, status,"
                             " outcome FROM observations WHERE id=?", (oid,)).fetchone()
            out_of_scope[str(oid)] = dict(r) if r else None
        report["out_of_scope_rows"] = out_of_scope

        # Kontrola: czy ktoras z 8 ma otwarta pozycje paper?
        # paper_positions: OPEN <=> closed_ts IS NULL (nie ma kolumny status).
        try:
            cols = {c[1] for c in conn.execute("PRAGMA table_info(paper_positions)")}
            if cols:
                if "closed_ts" in cols:
                    open_toks = {r[0] for r in conn.execute(
                        "SELECT token FROM paper_positions WHERE closed_ts IS NULL")}
                else:
                    open_toks = set()
                report["paper_open_tokens"] = sorted(open_toks)
                report["candidates_with_paper"] = [
                    c["id"] for c in cand if c["token"] in open_toks]
        except sqlite3.Error as e:
            report["paper_check_error"] = str(e)

        if args.apply:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        conn.close()

    report["md5_after"] = md5_file(args.db)
    report["idempotent"] = (report["n_changed"] == 0)
    report["ts"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
