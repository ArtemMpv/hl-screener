#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""observations_db.py — warstwa I/O SQLite dla sekcji OBSERWACJE.

Osobna baza: <OBS_DIR>/obs.sqlite (WAL + busy_timeout=5000),
zeby Python (job ingest/resolve) i Node (API :54450) mogly pisac i czytac
jednoczesnie bez zaklockowania.

Trzy tabele wg SPEC-OBSERWACJE-FEED §1:
  observations     — jeden wpis = jedna obserwacja
  obs_comments    — watok pod obserwacja (append-only + `edited`)
  obs_outcome_log — jak liczono wynik (audit)

Ten modul zawiera TYLKO I/O. Logika jest w observations_core.py (zero I/O).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sqlite3
import time

OBS_DIR = os.environ.get("OBS_DATA_DIR", os.path.join(DATA_ROOT, "observations"))
OBS_DB = os.environ.get("OBS_DB", os.path.join(OBS_DIR, "obs.sqlite"))

VALID_STATUS = ("nowa", "obejrzana", "skomentowana", "zaakceptowana",
                "odrzucona", "wygasla", "rozliczona", "do_rozliczenia")
VALID_KIND = ("struktura", "propozycja", "alert", "kontekst", "notatka_pm", "plan")
VALID_OUTCOME = ("tp", "sl", "invalidacja", "wygasla_ttl", "nierozstrzygnieta",
                 # karta t_d18c64a4: plan odrzucony przez silnik (plan_state_check)
                 # — outcome terminalny, ale NIE jest wynikiem cenowym.
                 "plan_uniewazniony",
                 # karta t_0773d98e: wiersz bez kompletnej/spojnej geometrii
                 # (entry/sl/tp) — terminalny, ale NIE wynik cenowy. Dawniej
                 # takie wiersze wpadaly w `invalidacja` i liczyly sie jak
                 # przegrane (543 rozliczone, 4 TP).
                 "brak_geometrii")
VALID_SOURCE = ("engine", "bill", "pm")

# ---------------------------------------------------------------- cykl zycia
# Statusy LIFECYCLE (obok statusow decyzyjnych PM: obejrzana/zaakceptowana/
# odrzucona/skomentowana):
#   do_rozliczenia - obserwacja czeka na rozliczenie (kolumna outcome IS NULL)
#   rozliczona     - obserwacja ma wynik (wpis w obs_outcome_log)
#   wygasla        - nie rozliczona w terminie (>EXPIRE_BARS barow od wpisu)
EXPIRE_BARS = 60          # po tylu barach bez rozstrzygniecia -> wygasla

TF_MS = {"15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000,
         "3h": 10_800_000, "4h": 14_400_000, "8h": 28_800_000,
         # karta t_e0044da5: 1w to TF silnika ichimoku_rsi (CONFIG tfs) — bez
         # wpisu `bars_since` zwracal None dla 1w i cykl zycia liczyl wiek
         # wiersza jak dla TF nieznanego.
         "1d": 86_400_000, "1w": 604_800_000}

# Statusy ZYCIA OBSERWACJI (osobna kolumna `obs_status`):
#   do_rozliczenia - czeka na rozliczenie
#   rozliczona     - ma wynik (tp/sl/invalidacja) zapisany w obs_outcome_log
#   wygasla        - nie rozliczona w terminie (>EXPIRE_BARS barow od wpisu)
#   podglad        - kind='plan' (zwierciadlo TOP 10 z plan_log): wiersz NIE jest
#                    rozliczany (plan to podglad, trigger moze nie wystapic);
#                    po TTL_PLAN_H -> 'wygasla', outcome zostaje NULL.
# Kolumna `status` zostaje kolumna DECYZYJNA PM (nowa/obejrzana/
# skomentowana/zaakceptowana/odrzucona) — nie niszczymy decyzji PM.
LIFECYCLE_STATUS = ("do_rozliczenia", "rozliczona", "wygasla", "podglad",
                    # karta t_d18c64a4: plan odrzucony przez silnik — obserwacja
                    # zdjeta z listy aktywnych, widoczna w sekcji "anulowane".
                    "anulowana")
# TTL wiersza podgladowego w GODZINACH — musi byc identyczne z
# observations_core.TTL_HOURS["plan"] (modul core jest czysta logika, db nie
# importuje go, zeby nie robic cyklu).
TTL_PLAN_H = 24.0
RESOLVED_OUTCOMES = ("tp", "sl", "invalidacja", "wygasla_ttl")

# Ktory wynik jest "mocniejszy" niz inny (gdy w logu sa dwa rozstrzygniecia
# po roznych przebiegach silnika). tp/sl > invalidacja > wygasla_ttl >
# nierozstrzygnieta — wynik z cena i R jest informacyjniejszy niz brak wyniku.
# `brak_geometrii` (karta t_0773d98e) ma ten sam priorytet co `invalidacja`:
# to klasyfikacja BRAKU poziomow, a nie wynik cenowy. Przy remisie wygrywa
# wpis nowszy (ts, id), wiec korekta `invalidacja -> brak_geometrii` jest
# widoczna w kanonicznym wyniku z logu.
_OUTCOME_RANK = {"tp": 4, "sl": 4, "invalidacja": 3, "brak_geometrii": 3,
                 "wygasla_ttl": 2, "nierozstrzygnieta": 1}
FINAL_OUTCOMES = ("tp", "sl", "invalidacja", "wygasla_ttl", "brak_geometrii")

SCHEMA = """
CREATE TABLE IF NOT EXISTS observations (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    ts           INTEGER NOT NULL,
    kind         TEXT    NOT NULL,
    source       TEXT    NOT NULL DEFAULT 'engine',
    token        TEXT    NOT NULL,
    tf           TEXT    NOT NULL,
    direction    TEXT    NOT NULL,
    stage        INTEGER NOT NULL DEFAULT 0,
    score_q      INTEGER,
    context_json TEXT    NOT NULL DEFAULT '{}',
    status       TEXT    NOT NULL DEFAULT 'nowa',
    obs_status   TEXT    NOT NULL DEFAULT 'do_rozliczenia',
    outcome      TEXT,
    outcome_ts   INTEGER,
    outcome_price REAL,
    outcome_r    REAL,
    comment_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS obs_comments (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    obs_id  INTEGER NOT NULL REFERENCES observations(id),
    author  TEXT    NOT NULL,
    ts      INTEGER NOT NULL,
    body    TEXT    NOT NULL DEFAULT '',
    tags    TEXT    NOT NULL DEFAULT '[]',
    edited  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS obs_outcome_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    obs_id      INTEGER NOT NULL REFERENCES observations(id),
    resolved_by TEXT    NOT NULL,
    method      TEXT    NOT NULL,
    bar_ts      INTEGER,
    note        TEXT,
    ts          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS obs_cursor (
    source   TEXT PRIMARY KEY,
    last_id  INTEGER NOT NULL DEFAULT 0,
    updated  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ix_obs_key   ON observations(token, tf, direction, stage);
CREATE INDEX IF NOT EXISTS ix_obs_ts    ON observations(ts DESC);
CREATE INDEX IF NOT EXISTS ix_obs_open  ON observations(outcome, ts DESC);
CREATE INDEX IF NOT EXISTS ix_cm_obs    ON obs_comments(obs_id, ts);
CREATE INDEX IF NOT EXISTS ix_log_obs   ON obs_outcome_log(obs_id, ts);

-- Ochrona historii: obserwacji z wpisem w obs_outcome_log nie wolno
-- wyzerowac (outcome=NULL) ani usunac. Rebuild/reingest tego nie robi.
CREATE TRIGGER IF NOT EXISTS trg_obs_no_zero_outcome
BEFORE UPDATE ON observations
WHEN NEW.outcome IS NULL AND OLD.outcome IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'obserwacja ma historie rozliczenia - nie mozna wyzerowac outcome');
END;

CREATE TRIGGER IF NOT EXISTS trg_obs_no_delete_with_history
BEFORE DELETE ON observations
WHEN EXISTS (SELECT 1 FROM obs_outcome_log WHERE obs_id = OLD.id)
BEGIN
    SELECT RAISE(ABORT, 'obserwacja ma historie rozliczenia - nie mozna usunac');
END;
"""


def _migrate(conn):
    """Migracje schematu dla juz istniejacych baz (bez ruszania danych)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(observations)")}
    if "obs_status" not in cols:
        conn.execute("ALTER TABLE observations ADD COLUMN obs_status TEXT"
                     " NOT NULL DEFAULT 'do_rozliczenia'")
    conn.executescript(SCHEMA)   # tworzy indeksy + triggery (IF NOT EXISTS)
    return conn


# ------------------------------------------------------------------- connect
def connect(path=None, timeout=5.0):
    """Polaczenie z WAL + busy_timeout=5000 (rownolegle Node + Python)."""
    path = path or OBS_DB
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    conn = sqlite3.connect(path, timeout=timeout, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_schema(conn):
    conn.executescript(SCHEMA)
    return conn


def open_db(path=None, timeout=5.0):
    conn = connect(path, timeout)
    init_schema(conn)
    _migrate(conn)
    return conn


# ------------------------------------------------------------------- helpers
def _row_to_obs(r):
    if r is None:
        return None
    d = dict(r)
    ctx = d.get("context_json")
    if isinstance(ctx, str):
        try:
            ctx = json.loads(ctx)
        except Exception:
            ctx = {}
    d["context_json"] = ctx or {}
    d["comment_count"] = int(d.get("comment_count") or 0)
    return d


def _tags_json(tags):
    if isinstance(tags, str):
        try:
            tags = json.loads(tags)
        except Exception:
            tags = [t.strip() for t in tags.split(",") if t.strip()]
    return json.dumps(list(tags or []), ensure_ascii=False)


# ------------------------------------------------------------------ writes
def insert_observation(conn, obs):
    """obs: dict z ts, kind, source, token, tf, direction, stage, score_q,
    context (dict) -> zwraca id nowego wiersza.

    Token jest zapisywany W TAKIEJ SAMEJ formie jak w silniku (HIP-3 perpy
    HL maja ticker z prefiksem 'k' malej litery: kSHIB, kPEPE). Uppercasing
    niszczy sciezke do danych na dysku.
    """
    ctx = obs.get("context")
    if not isinstance(ctx, str):
        ctx = json.dumps(ctx or {}, ensure_ascii=False, sort_keys=True)
    cur = conn.execute(
        "INSERT INTO observations (ts, kind, source, token, tf, direction, stage,"
        " score_q, context_json, status, obs_status) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (int(obs["ts"]), obs["kind"], obs.get("source") or "engine",
         str(obs["token"]).strip(), obs["tf"],
         str(obs.get("direction") or "").upper(), int(obs.get("stage") or 0),
         obs.get("score_q"), ctx, obs.get("status") or "nowa",
         obs.get("obs_status") or "do_rozliczenia"))
    return int(cur.lastrowid)


def set_status(conn, obs_id, status):
    if status not in VALID_STATUS:
        return False
    conn.execute("UPDATE observations SET status=? WHERE id=?", (status, obs_id))
    return True


def add_comment(conn, obs_id, author, body, tags=None):
    """Komentarz append-only. Pierwszy komentarz przesuwa status nowa->skomentowana
    (nie zmienia ZADNYCH poziomow — tylko status)."""
    ts = int(time.time() * 1000)
    cur = conn.execute(
        "INSERT INTO obs_comments (obs_id, author, ts, body, tags) VALUES (?,?,?,?,?)",
        (int(obs_id), author, ts, body or "", _tags_json(tags)))
    conn.execute(
        "UPDATE observations SET comment_count = comment_count + 1,"
        " status = CASE WHEN status='nowa' THEN 'skomentowana' ELSE status END"
        " WHERE id=?", (int(obs_id),))
    return int(cur.lastrowid)


def edit_comment(conn, comment_id, author, body=None, tags=None):
    """Edycja WLASNEGO komentarza -> flaga edited=1. Cudzy komentarz: False."""
    row = conn.execute("SELECT * FROM obs_comments WHERE id=?",
                       (int(comment_id),)).fetchone()
    if row is None:
        return False
    if row["author"] != author:
        return False
    conn.execute(
        "UPDATE obs_comments SET body=?, tags=?, edited=1 WHERE id=?",
        (body if body is not None else row["body"],
         _tags_json(tags) if tags is not None else row["tags"],
         int(comment_id)))
    return True


def resolve(conn, obs_id, outcome, outcome_ts=None, outcome_price=None,
            outcome_r=None, method=None, bar_ts=None, note=None,
            resolved_by="engine"):
    """Zapisuje rozliczenie + slad w obs_outcome_log (czym rozliczono).

    ZASADY (naprawa cyklu zycia, P2):
      * obserwacja z JUZ zapisanym wynikiem nie jest rozliczana ponownie
        (brak podwojnego rozliczenia) — chyba ze nowy wynik jest "mocniejszy"
        (tp/sl > invalidacja > wygasla_ttl > nierozstrzygnieta);
      * po wpisie do obs_outcome_log obs_status := 'rozliczona';
      * obs_status 'wygasla' nie jest nadpisywany przez 'rozliczona'
        (PM widzi stan zycia, silnik tylko wypelnia brakujace).
    Zwraca True gdy zapisano, False gdy odpuszczono (podwojne rozliczenie).
    """
    row = conn.execute("SELECT outcome, obs_status FROM observations WHERE id=?",
                       (int(obs_id),)).fetchone()
    if row is None:
        return False
    cur = row["outcome"]
    if cur:
        # juz rozliczona — nowy wynik musi byc MOCNIEJSZY (rank wyzszy),
        # inaczej odpuszczamy (brak podwojnego rozliczenia i brak cofania
        # mocniejszego wyniku na slabszy).
        if _OUTCOME_RANK.get(outcome, 0) <= _OUTCOME_RANK.get(cur, 0):
            return False
    conn.execute(
        "UPDATE observations SET outcome=?, outcome_ts=?, outcome_price=?,"
        " outcome_r=?, obs_status='rozliczona' WHERE id=?",
        (outcome, outcome_ts, outcome_price,
         outcome_r, int(obs_id)))
    conn.execute(
        "INSERT INTO obs_outcome_log (obs_id, resolved_by, method, bar_ts, note, ts)"
        " VALUES (?,?,?,?,?,?)",
        (int(obs_id), resolved_by, method or outcome, bar_ts, note,
         int(time.time() * 1000)))
    return True


# --------------------------------------------------------- zycie obserwacji
def outcome_from_log(conn, obs_id):
    """Kanoniczny wynik obserwacji z obs_outcome_log (JEDNO zrodlo prawdy).

    Wybiera wpis o najwyzszym priorytecie (tp/sl > invalidacja > wygasla_ttl >
    nierozstrzygnieta); przy remisie — najnowszy (ts, id). Zwraca
    (method, ts, bar_ts, id) albo None gdy brak historii.
    """
    best = None
    for r in conn.execute(
            "SELECT id, method, ts, bar_ts FROM obs_outcome_log"
            " WHERE obs_id=? ORDER BY ts ASC, id ASC", (int(obs_id),)):
        m = r["method"]
        rank = _OUTCOME_RANK.get(m, 0)
        if rank <= 0:
            continue
        key = (rank, r["ts"] or 0, r["id"])
        if best is None or key > best[0]:
            best = (key, m, r["ts"], r["bar_ts"], r["id"])
    if best is None:
        return None
    return {"method": best[1], "ts": best[2], "bar_ts": best[3], "id": best[4]}


def backfill_outcome_from_log(conn, dry_run=False):
    """Przelicza observations.outcome z obs_outcome_log (zrodlo prawdy).

    Obserwacje BEZ historii w logu nie sa ruszane (outcome zostaje taki jak
    jest — np. zapisany przez proces, ktory nie logowal). Obserwacje z
    historia: kolumna outcome jest nadpisywana kanonicznym wynikiem z logu.
    dry_run=True — liczy, ale NIC NIE ZAPISUJE.
    Zwraca (poprawione, niespojne_przed, bez_logu).
    """
    fixed = 0
    before = 0
    no_log = 0
    for r in conn.execute("SELECT id, outcome FROM observations"
                          " WHERE outcome IS NOT NULL OR id IN"
                          " (SELECT obs_id FROM obs_outcome_log)").fetchall():
        cand = outcome_from_log(conn, r["id"])
        if cand is None:
            if r["outcome"] is not None:
                no_log += 1
            continue
        if r["outcome"] != cand["method"]:
            before += 1
            if not dry_run:
                conn.execute(
                    "UPDATE observations SET outcome=?, outcome_ts=?,"
                    " obs_status='rozliczona' WHERE id=?",
                    (cand["method"], cand["bar_ts"] or cand["ts"], int(r["id"])))
            fixed += 1
        elif not dry_run:
            conn.execute("UPDATE observations SET obs_status='rozliczona'"
                         " WHERE id=? AND obs_status<>'rozliczona'",
                         (int(r["id"]),))
    return fixed, before, no_log


def bars_since(ts, now_ms, tf):
    """Ile barow minelo od ts (tf w minutach)."""
    if tf not in TF_MS or not ts:
        return None
    return max(0, int((now_ms - int(ts)) // TF_MS[tf]))


def _plan_mark_expired(conn, obs_id):
    """kind='plan': po TTL plan jest nieaktualny — plan_state='NIEAKTUALNE'.

    Nie ruszamy wierszy oznaczonych SUPERSEDED (maja wlasny powod) ani tych
    z decyzja PM (status zaakceptowana/odrzucona lub komentarz) — decyzja PM
    jest wazniejsza niz zegar.
    """
    row = conn.execute("SELECT context_json, status, comment_count"
                       " FROM observations WHERE id=?", (int(obs_id),)).fetchone()
    if row is None:
        return False
    try:
        ctx = json.loads(row["context_json"] or "{}")
    except (ValueError, TypeError):
        return False
    if not isinstance(ctx, dict):
        return False
    if str(ctx.get("plan_state") or "").upper() == "SUPERSEDED":
        return False
    if str(ctx.get("plan_state") or "").upper() == "NIEAKTUALNE":
        return False
    if str(row["status"] or "") in ("zaakceptowana", "odrzucona") \
            or int(row["comment_count"] or 0) > 0:
        return False
    ctx["plan_state"] = "NIEAKTUALNE"
    ctx["plan_reason"] = ("TTL planu %gh przekroczony — plan nieaktualny "
                          "(bez rozliczania)" % TTL_PLAN_H)
    conn.execute("UPDATE observations SET context_json=? WHERE id=?",
                 (json.dumps(ctx, ensure_ascii=False, sort_keys=True),
                  int(obs_id)))
    return True


def sync_lifecycle_status(conn, now_ms=None, expire_bars=EXPIRE_BARS,
                          dry_run=False):
    """Ustawia obs_status zgodnie z cyklem zycia:
         outcome tp/sl/invalidacja   -> 'rozliczona'
         brak rozstrzygniecia, <=N barow -> 'do_rozliczenia'
         brak rozstrzygniecia, >N barow  -> 'wygasla'
         kind='plan' (podglad planu)     -> 'podglad', po TTL_PLAN_H -> 'wygasla'
    'nierozstrzygnieta' to BRAK rozstrzygniecia (nie sukces) — po 60 barach
    od wpisu obserwacja wygasa. 'wygasla_ttl' od razu wygasa.
    Kolumna `status` (decyzja PM) jest nietknieta, poza promote 'nowa' ->
    'rozliczona' dla obserwacji z wynikiem (PM nie interweniowal jeszcze).
    Zwraca licznik {'rozliczona':x,'do_rozliczenia':y,'wygasla':z,'podglad':w}.
    """
    now_ms = int(now_ms or time.time() * 1000)
    cnt = {"rozliczona": 0, "do_rozliczenia": 0, "wygasla": 0, "podglad": 0,
           "anulowana": 0}
    for r in conn.execute("SELECT id, ts, tf, kind, outcome, obs_status, status"
                          " FROM observations").fetchall():
        oc = r["outcome"]
        # Karta t_d18c64a4: 'anulowana' jest stanem TERMINALNYM — plan zostal
        # odrzucony przez silnik (outcome='plan_uniewazniony'). Bez tego guardu
        # kazdy przebieg cofalby ja do 'do_rozliczenia' i zmienial `status`
        # na 'rozliczona' (a `status` = decyzja PM, nietknieta).
        if oc == "plan_uniewazniony" or str(r["obs_status"] or "") == "anulowana":
            cnt["anulowana"] += 1
            continue
        # Karta t_57cc50d2: wiersz podgladowy planu NIE jest rozliczany.
        # Do TTL jest 'podglad'; po TTL_PLAN_H — 'wygasla' z plan_state
        # 'NIEAKTUALNE' (outcome zostaje NULL). Decyzji PM nie ruszamy.
        if str(r["kind"] or "") == "plan":
            try:
                age_h = (now_ms - int(r["ts"] or 0)) / 3600000.0
            except (TypeError, ValueError):
                age_h = 0.0
            new = "wygasla" if age_h > TTL_PLAN_H else "podglad"
            cnt[new] += 1
            if dry_run:
                continue
            if r["obs_status"] != new:
                conn.execute("UPDATE observations SET obs_status=? WHERE id=?",
                             (new, int(r["id"])))
            if new == "wygasla":
                _plan_mark_expired(conn, int(r["id"]))
            continue
        if oc in ("tp", "sl", "invalidacja"):
            new = "rozliczona"
        elif oc == "brak_geometrii":
            # Karta t_0773d98e: wiersz zamkniety bez wyniku (brak poziomow).
            # NIE jest 'rozliczona' (to nie wynik), NIE jest 'do_rozliczenia'
            # (nie da sie go rozliczyc) — jest zamkniety jak wygasly, a POWOD
            # niesie kolumna outcome.
            new = "wygasla"
        elif oc == "wygasla_ttl":
            new = "wygasla"
        else:
            # outcome IS NULL albo 'nierozstrzygnieta' — liczymy bary od wpisu
            nb = bars_since(r["ts"], now_ms, r["tf"])
            new = "wygasla" if (nb is not None and nb > expire_bars) \
                else "do_rozliczenia"
        cnt[new] += 1
        if dry_run:
            continue
        if r["obs_status"] != new:
            conn.execute("UPDATE observations SET obs_status=? WHERE id=?",
                         (new, int(r["id"])))
        # doslowne spelnienie: obserwacja z wynikiem i bez decyzji PM
        # przestaje byc 'nowa'. Dotyczy TAKZE 'wygasla_ttl' — inaczej wiersze
        # z TTL wisialy jako 'nowa' tygodniami (karta t_b9bdc077 §3).
        if oc is not None and r["status"] == "nowa":
            conn.execute("UPDATE observations SET status='rozliczona'"
                         " WHERE id=?", (int(r["id"]),))
    return cnt


# -------------------------------------------------------------------- reads
def get_observation(conn, obs_id):
    return _row_to_obs(conn.execute(
        "SELECT * FROM observations WHERE id=?", (int(obs_id),)).fetchone())


def list_observations(conn, kind=None, direction=None, tf=None, stage=None,
                      status=None, score_q=None, tylko_skomentowane=False,
                      sort="nowe", limit=200, offset=0, source=None):
    """Filtry wg SPEC §6. `sort`: nowe | score_q | blisko_wjjscia."""
    where, args = [], []
    if kind:
        kinds = [k for k in str(kind).split(",") if k]
        if kinds:
            where.append("kind IN (%s)" % ",".join("?" * len(kinds)))
            args += kinds
    if direction:
        dirs = [d for d in str(direction).split(",") if d]
        if dirs:
            where.append("direction IN (%s)" % ",".join("?" * len(dirs)))
            args += dirs
    if tf:
        tfs = [t for t in str(tf).split(",") if t]
        if tfs:
            where.append("tf IN (%s)" % ",".join("?" * len(tfs)))
            args += tfs
    if stage not in (None, ""):
        where.append("stage=?")
        args.append(int(stage))
    if status:
        sts = [s for s in str(status).split(",") if s]
        if sts:
            where.append("status IN (%s)" % ",".join("?" * len(sts)))
            args += sts
    if score_q not in (None, ""):
        where.append("score_q >= ?")
        args.append(int(score_q))
    if tylko_skomentowane:
        where.append("comment_count > 0")
    if source:
        where.append("source = ?")
        args.append(str(source))
    sql = "SELECT * FROM observations"
    if where:
        sql += " WHERE " + " AND ".join(where)
    if sort == "score_q":
        sql += " ORDER BY COALESCE(score_q,0) DESC, ts DESC"
    elif sort == "blisko_wjjscia":
        sql += " ORDER BY stage DESC, ts DESC"
    else:
        sql += " ORDER BY ts DESC, id DESC"
    sql += " LIMIT ? OFFSET ?"
    args += [int(limit), int(offset)]
    return [_row_to_obs(r) for r in conn.execute(sql, args).fetchall()]


def counts(conn):
    row = conn.execute(
        "SELECT COUNT(*) n_all,"
        " SUM(CASE WHEN status='nowa' THEN 1 ELSE 0 END) n_nowe,"
        " SUM(CASE WHEN comment_count>0 THEN 1 ELSE 0 END) n_skomentowane,"
        " SUM(CASE WHEN outcome IS NULL THEN 1 ELSE 0 END) n_do_rozliczenia,"
        " SUM(CASE WHEN status='nowa' AND comment_count=0 THEN 1 ELSE 0 END) n_swieze,"
        " SUM(CASE WHEN obs_status='anulowana' THEN 1 ELSE 0 END) n_anulowana"
        " FROM observations").fetchone()
    return {
        "all": int(row["n_all"] or 0),
        "total": int(row["n_all"] or 0),
        "nowe": int(row["n_nowe"] or 0),
        "skomentowane": int(row["n_skomentowane"] or 0),
        "do_rozliczenia": int(row["n_do_rozliczenia"] or 0),
        "nowe_nieskomentowane": int(row["n_swieze"] or 0),
        # karta t_d18c64a4: plan odrzucony przez silnik (widoczne w sekcji
        # "anulowane"), nie licza sie do "do rozliczenia" (maja outcome).
        "anulowana": int(row["n_anulowana"] or 0),
    }


def comments(conn, obs_id):
    out = []
    for r in conn.execute(
            "SELECT * FROM obs_comments WHERE obs_id=? ORDER BY ts ASC, id ASC",
            (int(obs_id),)).fetchall():
        d = dict(r)
        try:
            d["tags"] = json.loads(d.get("tags") or "[]")
        except Exception:
            d["tags"] = []
        d["edited"] = bool(d.get("edited"))
        out.append(d)
    return out


def outcome_log(conn, obs_id):
    return [dict(r) for r in conn.execute(
        "SELECT * FROM obs_outcome_log WHERE obs_id=? ORDER BY ts ASC, id ASC",
        (int(obs_id),)).fetchall()]


def unresolved(conn, limit=1000):
    """Nierozliczone obserwacje — do kroku resolve."""
    return [_row_to_obs(r) for r in conn.execute(
        "SELECT * FROM observations WHERE outcome IS NULL"
        " ORDER BY ts ASC LIMIT ?", (int(limit),)).fetchall()]


def same_key(conn, token, tf, direction, stage):
    """Wiersze o tym samym kluczu deduplikacji — nowesze pierwsze.

    Token porownujemy bez wrazliwosci na wielkosc liter (kSHIB == KSHIB —
    ten sam perp HIP-3, tylko inna ortografia tickera).
    """
    return [_row_to_obs(r) for r in conn.execute(
        "SELECT * FROM observations WHERE token = ? COLLATE NOCASE AND tf=?"
        " AND direction=? AND stage=? ORDER BY ts DESC",
        (str(token).strip(), tf, str(direction).upper(), int(stage))).fetchall()]


def same_setup(conn, token, tf, direction):
    """C1: wiersze tej samej TROJKI (token, tf, direction) — BEZ stage.

    Klucz deduplikacji setupu to trojka, nie czworka z etapem: zmiana
    etapu (3 -> 4 -> 5) to ten sam setup w trakcie, a nie nowy wpis.
    Nowesze pierwsze.
    """
    return [_row_to_obs(r) for r in conn.execute(
        "SELECT * FROM observations WHERE token = ? COLLATE NOCASE AND tf=?"
        " AND direction=? ORDER BY ts DESC, id DESC",
        (str(token).strip(), tf, str(direction).upper())).fetchall()]


def supersede_older(conn, token, tf, direction, keep_id, reason=None,
                    protect_pm=False, kind_only=None):
    """C1: starsze NIEROZLICZONE wiersze trojki -> plan_state=SUPERSEDED.

    Wiersz zostaje w bazie (historia nietknieta, outcome_log nietkniety);
    dostaje tylko znacznik w context_json: plan_state=SUPERSEDED,
    superseded_by=<id nowszej>. Rozliczonych NIE ruszamy (C2: zamrozone).

    protect_pm=True (karta t_57cc50d2): NIE ukrywamy wierszy z decyzja PM
    (status zaakceptowana/odrzucona albo komentarz PM) — ranking nie jest
    wazniejszy od decyzji czlowieka; takie wiersze dogasi TTL.

    kind_only='plan': ruszamy TYLKO wiersze tego rodzaju — zwierciadlo TOP 10
    planow nie moze ukryc `alert` (T2) tej samej trojki: alert ma paper
    i rozliczanie, wiec SUPERSEDED zabilby mu pozycje w kolejce.

    Zwraca liczbe oznaczonych wierszy.
    """
    keep_id = int(keep_id)
    now_ms = int(time.time() * 1000)
    sql = ("SELECT id, context_json, status, comment_count FROM observations"
           " WHERE token = ? COLLATE NOCASE"
           " AND tf=? AND direction=? AND id<>? AND outcome IS NULL")
    args = [str(token).strip(), tf, str(direction).upper(), keep_id]
    if kind_only:
        sql += " AND kind = ?"
        args.append(str(kind_only))
    rows = conn.execute(sql, args).fetchall()
    n = 0
    for r in rows:
        if protect_pm and (str(r["status"] or "") in ("zaakceptowana", "odrzucona")
                           or int(r["comment_count"] or 0) > 0):
            continue
        try:
            ctx = json.loads(r["context_json"] or "{}")
        except (ValueError, TypeError):
            ctx = {}
        if not isinstance(ctx, dict):
            ctx = {}
        if ctx.get("plan_state") == "SUPERSEDED" \
                and int(ctx.get("superseded_by") or 0) == keep_id:
            continue                       # juz oznaczony przez ten wiersz
        ctx["plan_state"] = "SUPERSEDED"
        ctx["superseded_by"] = keep_id
        ctx["plan_reason"] = reason or (
            "zastapiona nowsza obserwacja #%d tej samej trojki" % keep_id)
        ctx["superseded_ts"] = now_ms
        conn.execute("UPDATE observations SET context_json=? WHERE id=?",
                     (json.dumps(ctx, ensure_ascii=False, sort_keys=True),
                      int(r["id"])))
        n += 1
    return n


# aliasy uzywane przez job
existing_for_key = same_key
open_observations = unresolved


def get_cursor(conn, source):
    row = conn.execute("SELECT last_id FROM obs_cursor WHERE source=?",
                       (source,)).fetchone()
    return int(row["last_id"]) if row else 0


def set_cursor(conn, source, last_id):
    conn.execute(
        "INSERT INTO obs_cursor (source, last_id, updated) VALUES (?,?,?)"
        " ON CONFLICT(source) DO UPDATE SET last_id=excluded.last_id,"
        " updated=excluded.updated",
        (source, int(last_id), int(time.time() * 1000)))
    return True


def report_inputs(conn):
    """Dane do raportu kalibracyjnego (aggregate_report w rdzeniu)."""
    obs = [_row_to_obs(r) for r in conn.execute(
        "SELECT * FROM observations ORDER BY ts ASC").fetchall()]
    cms = [dict(r) for r in conn.execute(
        "SELECT id, obs_id, tags FROM obs_comments ORDER BY ts ASC").fetchall()]
    return obs, cms
