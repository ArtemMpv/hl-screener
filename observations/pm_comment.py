#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""pm_comment.py — zapisuje komentarz PM do obserwacji (Bill uzywa z czatu).

DECYZJA PM (25.11.2026): PM NIE chce guzikow w UI. Komentarz PM mowi Billowi
w czacie, a Bill zapisuje go tutaj — skrypt jest tym "co trzeba".

  - komentarz NIE zmienia poziomow (tylko etykieta + licznik) — jak w API
  - zapis idzie przez API (POST /observations/{id}/comments), nie przez surowy
    SQL — dzieki temu licznik i status aktualizuje backend, a nie skrypt
  - etykiety sa walidowane (backend odrzuca nieznane)

Uzycie:
  # 1) znalezc id obserwacji (kandydaci)
  python3 pm_comment.py --list --token BTC --tf 1d

  # 2) zapisac komentarz do konkretnego id
  python3 pm_comment.py --id 33 --tags zgadzam_sie \
      --body "biorę, trigger 64 575 a SL 65 493"

  # 3) jedna etykieta, bez tekstu
  python3 pm_comment.py --id 33 --tags za_plytko

  # 4) tekst z czatu (heredoc / pipe)
  cat <<'EOF' | python3 pm_comment.py --id 33 --tags do_obserwacji --stdin
  short 1h przy byczej dywergencji RSI 3h — samobójstwo, nie brałbym
  EOF

  # 5) tryb JSON (dla agentow / do parsowania)
  python3 pm_comment.py --list --token BTC --json

Bezpieczenstwo: jesli `--token/--tf/--dir` pasuje do WIELU obserwacji,
skrypt NIE zapisze automatycznie — wypisze kandydatow i wymusi `--id`
(chyba ze podano `--newest`). Zapis do "najnowszej" bez jednoznacznego id
to najczestsza przyczyna skomentowania zlego setupa.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request

DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
API = os.environ.get("OBS_API", "http://127.0.0.1:54450/api")

ALLOWED_TAGS = {
    "zgadzam_sie", "nie_zgadzam_sie", "za_plytko", "za_pozno",
    "inny_kierunek", "czekam_na_sweep", "czekam_na_close",
    "zamknij", "do_obserwacji",
}


# ------------------------------------------------------------------ pomocnicze
def _connect():
    con = sqlite3.connect("file:%s?mode=ro" % DB, uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    return con


def find_obs(token=None, tf=None, direction=None, plan_state=None,
             since_hours=None, limit=10):
    """Kandydaci na komentarz — najnowszy pierwszy."""
    where, args = [], []
    if token:
        where.append("UPPER(token) = UPPER(?)")
        args.append(token.strip())
    if tf:
        where.append("tf = ?")
        args.append(tf.strip())
    if direction:
        where.append("UPPER(direction) = ?")
        args.append(direction.strip().upper())
    if plan_state:
        where.append("json_extract(context_json,'$.plan_state') = ?")
        args.append(plan_state.strip().upper())
    if since_hours:
        where.append("ts >= ?")
        args.append(int((time.time() - since_hours * 3600) * 1000))
    sql = """
        SELECT id, ts, token, tf, direction, stage, score_q, comment_count,
               json_extract(context_json,'$.plan_state')    AS plan_state,
               COALESCE(json_extract(context_json,'$.score_final'), score_q) AS score_final,
               json_extract(context_json,'$.entry_trigger') AS entry_trigger,
               json_extract(context_json,'$.rr_at_trigger') AS rr_at_trigger
        FROM observations
        %s
        ORDER BY ts DESC
        LIMIT ?
    """ % ("WHERE " + " AND ".join(where) if where else "")
    with _connect() as con:
        return [dict(r) for r in con.execute(sql, args + [int(limit)])]


def post_comment(obs_id, body, tags, author="pm"):
    payload = json.dumps({"author": author, "body": body or "", "tags": tags}).encode()
    req = urllib.request.Request(
        "%s/observations/%d/comments" % (API, obs_id),
        data=payload, method="POST",
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return True, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read().decode() or "{}")
        except Exception:
            detail = {}
        return False, "HTTP %s %s" % (e.code, detail.get("error", ""))
    except Exception as e:
        return False, str(e)


def _fmt_ts(ms):
    if not ms:
        return "-"
    return time.strftime("%d.%m %H:%M", time.gmtime(ms / 1000.0))


def _fmt_price(x):
    if x is None:
        return "-"
    try:
        n = float(x)
    except (TypeError, ValueError):
        return "-"
    return "{:,.6g}".format(n)


# ------------------------------------------------------------------ wypisz
def print_candidates(rows):
    print("%-6s %-14s %-9s %-5s %-6s %-4s %-7s %-9s %s" % (
        "id", "ts", "token", "tf", "dir", "st", "score", "plan", "trigger"))
    for r in rows:
        print("%-6s %-14s %-9s %-5s %-6s %-4s %-7s %-9s %s" % (
            r["id"], _fmt_ts(r["ts"]), r["token"], r["tf"], r["direction"],
            r["stage"] if r["stage"] is not None else "-",
            r["score_final"] if r["score_final"] is not None else "-",
            r["plan_state"] or "-", _fmt_price(r["entry_trigger"])))


# ------------------------------------------------------------------ main
def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Zapisz komentarz PM do obserwacji (przez API).")
    ap.add_argument("--id", type=int, help="id obserwacji (najbezpieczniej)")
    ap.add_argument("--token", help="filtr: symbol (INJ, BTC, ...)")
    ap.add_argument("--tf", help="filtr: interwał (15m, 1h, 1d, ...)")
    ap.add_argument("--dir", dest="direction", help="filtr: LONG / SHORT")
    ap.add_argument("--plan-state", help="filtr: GOTOWE / CZEKA / NIEAKTUALNE")
    ap.add_argument("--since-hours", type=float, help="filtr: ostatnie N godzin")
    ap.add_argument("--body", default="", help="tresc komentarza")
    ap.add_argument("--comment", dest="body2", help="alias --body")
    ap.add_argument("--stdin", action="store_true", help="tresc z stdin")
    ap.add_argument("--tags", default="", help="etykiety po przecinku")
    ap.add_argument("--author", default="pm")
    ap.add_argument("--list", action="store_true", help="tylko pokaz kandydatow")
    ap.add_argument("--newest", action="store_true",
                    help="przy wielu kandydatach wybierz najnowszego")
    ap.add_argument("--limit", type=int, default=10)
    ap.add_argument("--json", action="store_true", help="wyjscie JSON")
    ap.add_argument("--dry-run", action="store_true", help="nie zapisuj")
    args = ap.parse_args(argv)

    if args.body2:
        args.body = args.body2
    if args.stdin:
        args.body = sys.stdin.read().strip()

    tags = [t.strip() for t in args.tags.split(",") if t.strip()]
    bad = [t for t in tags if t not in ALLOWED_TAGS]
    if bad:
        print("BLAD: niedozwolone etykiety: %s" % bad)
        print("dozwolone: %s" % ", ".join(sorted(ALLOWED_TAGS)))
        return 2

    has_filter = any([args.token, args.tf, args.direction, args.plan_state,
                      args.since_hours])

    # --- tryb listowania / szukania kandydatów ---
    if args.list or (args.id is None and has_filter):
        rows = find_obs(args.token, args.tf, args.direction, args.plan_state,
                         args.since_hours, args.limit)
        if args.json:
            print(json.dumps(rows, ensure_ascii=False, indent=2))
        else:
            if not rows:
                print("BRAK obserwacji dla token=%s tf=%s dir=%s plan=%s" % (
                    args.token, args.tf, args.direction, args.plan_state))
            else:
                print_candidates(rows)
        if args.list:
            return 0
        if args.id is None:
            if len(rows) == 1:
                args.id = rows[0]["id"]
            elif rows and args.newest:
                args.id = rows[0]["id"]
                if not args.json:
                    print("Wybrano najnowsza: id=%d" % args.id)
            else:
                if not args.json:
                    print("\n%d kandydatow — podaj --id (lub --newest dla najnowszego)."
                          % len(rows))
                return 1

    if args.id is None:
        print("BLAD: brak --id i brak filtrow (token/tf/dir/plan-state).")
        print("Uzyj --list --token BTC, zeby zobaczyc kandydatow.")
        return 2

    if not args.body.strip() and not tags:
        print("BLAD: podaj --body i/lub --tags")
        return 2

    if args.dry_run:
        print("DRY-RUN: id=%d tags=%s body=%r (nic nie zapisano)" % (
            args.id, tags or "-", args.body.strip()[:120]))
        return 0

    ok, res = post_comment(args.id, args.body.strip(), tags, args.author)
    if not ok:
        print("BLAD zapisu: %s" % res)
        return 1
    if not isinstance(res, dict):
        res = {}

    if args.json:
        print(json.dumps({"ok": True, "obs_id": args.id,
                          "comment_id": res.get("id"), "tags": res.get("tags", tags)},
                         ensure_ascii=False))
    else:
        print("OK: komentarz zapisany do obs id=%d (comment_id=%s) | tags=%s" % (
            args.id, res.get("id"), ",".join(tags) if tags else "-"))
        if args.body.strip():
            print("    body: %s" % args.body.strip()[:160])
    return 0


if __name__ == "__main__":
    sys.exit(main())
