#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_tier.py — jednorazowy backfill pol triage w `context_json`.

Karta t_2b8f0392 §3. Dla obserwacji z ostatnich N godzin (domyslnie 48 h),
ktore NIE maja `$.tier` w kontekscie, dopisujemy `tier` i `score_q`
z tabeli `candidates` (triage.sqlite). Matching:

1) `observations.source` = "triage_cand:<candidates.id>" -> dokladne
   dopasowanie po (token, tf, side, run_id) kandydata o tym id.
2) brak/niezgodny `source` -> dopasowanie po (token, tf, side) w tabeli
   `candidates`, przyjmowane TYLKO gdy zbior roznych (run_id, tier, score_q)
   ma dokladnie jeden element. Dwuznaczne dopasowanie = zostawiamy NULL.

Skrypt NIE tworzy obserwacji (to poprawka pol, nie ingest), nie rusza
`server.js`, silnikow ani triage. Backup bazy robi operator przed
uruchomieniem: `sqlite3 src.backup(dst)` do <REPO>/backups/.

Uzycie:
    <VENV>/bin/python <OBS_DIR>/backfill_tier.py --dry-run
    <VENV>/bin/python <OBS_DIR>/backfill_tier.py --hours 48
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import json
import os
import sqlite3
import time

OBS_DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
TRIAGE_DB = os.environ.get("HL_TRIAGE_DB", os.path.join(DATA_ROOT, "triage", "triage.sqlite"))


def _candidate_index(path):
    """(by_id, by_key) z tabeli `candidates` triage."""
    by_id = {}
    by_key = {}
    con = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    try:
        rows = con.execute(
            "SELECT id, run_id, token, tf, side, tier, score_q FROM candidates"
        ).fetchall()
    finally:
        con.close()
    for cid, run_id, token, tf, side, tier, score_q in rows:
        tier = str(tier or "").strip() or None
        rec = {"id": int(cid), "run_id": run_id,
               "token": str(token or "").strip(),
               "tf": tf, "side": str(side or "").strip().upper(),
               "tier": tier, "score_q": score_q}
        by_id[int(cid)] = rec
        k = (rec["token"], rec["tf"], rec["side"])
        by_key.setdefault(k, set()).add(
            (str(run_id), str(tier), "" if score_q is None else str(score_q)))
    return by_id, by_key


def _match(row, by_id, by_key):
    """Kandydat dla obserwacji albo None (brak jednoznacznego dopasowania)."""
    tok = str(row["token"] or "").strip()
    tf = row["tf"]
    side = str(row["direction"] or "").strip().upper()
    src = str(row["source"] or "")
    if src.startswith("triage_cand:"):
        try:
            cid = int(src.split(":", 1)[1])
        except ValueError:
            cid = None
        cand = by_id.get(cid) if cid is not None else None
        if cand and (cand["token"], cand["tf"], cand["side"]) == (tok, tf, side):
            return cand
    keys = by_key.get((tok, tf, side)) or set()
    if len(keys) == 1:
        run_id, tier, score_q = next(iter(keys))
        return {"run_id": run_id, "tier": tier or None,
                "score_q": None if score_q == "" else int(float(score_q))}
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=int, default=48,
                    help="okno obserwacji wstecz (domyslnie 48 h)")
    ap.add_argument("--db", default=OBS_DB, help="baza obserwacji (obs.sqlite)")
    ap.add_argument("--triage-db", default=TRIAGE_DB)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    now_ms = int(time.time() * 1000)
    cutoff = now_ms - args.hours * 3600_000
    by_id, by_key = _candidate_index(args.triage_db)

    con = sqlite3.connect(args.db)
    con.row_factory = sqlite3.Row
    rows = con.execute(
        "SELECT id, ts, token, tf, direction, kind, score_q, source,"
        "       context_json"
        "  FROM observations"
        " WHERE ts > ?"
        "   AND json_extract(context_json,'$.tier') IS NULL",
        (cutoff,)).fetchall()

    scanned = len(rows)
    filled = unmatched = ambiguous = 0
    for row in rows:
        cand = _match(row, by_id, by_key)
        if cand is None:
            unmatched += 1
            continue
        tier = cand.get("tier")
        score_q = cand.get("score_q")
        if tier is None:
            unmatched += 1
            continue
        try:
            ctx = json.loads(row["context_json"] or "{}")
        except (ValueError, TypeError):
            ctx = {}
        if not isinstance(ctx, dict):
            ctx = {}
        ctx["tier"] = tier
        if score_q is not None:
            ctx["score_q"] = score_q
        if not args.dry_run:
            con.execute(
                "UPDATE observations SET context_json=?,"
                " score_q=COALESCE(score_q, ?) WHERE id=?",
                (json.dumps(ctx, ensure_ascii=False, sort_keys=True),
                 score_q, int(row["id"])))
        filled += 1
    if not args.dry_run:
        con.commit()

    left = con.execute(
        "SELECT COUNT(*) FROM observations"
        " WHERE ts > ? AND json_extract(context_json,'$.tier') IS NULL",
        (cutoff,)).fetchone()[0]
    con.close()
    print("backfill_tier: okno=%dh scanned=%d dopisano=%d bez_dopasowania=%d"
          " pozostalo_bez_tier=%d dry_run=%s"
          % (args.hours, scanned, filled, unmatched + ambiguous, int(left),
             args.dry_run))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
