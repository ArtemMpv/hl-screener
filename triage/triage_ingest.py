#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""triage_ingest.py — tryb INGEST triage jako SELEKTOR (adaptery zrodlow).

Triage przestaje byc detektorem: czyta gotowe sygnaly silnikow produkcyjnych
(ichimoku_rsi plan_log, bollinger_confirm latest.json, forward_lilben lb.sqlite)
i buduje ranking kandydatow. TEN MODUL CZYTA WYLACZNIE — zero zapisow do baz
silnikow, zero wlasnego liczenia RSI/ATR.

Kandydat = jeden setup (token, tf, side) zlozony z jednego lub wielu zrodel.
Wiek zrodla liczony w minutach vs interwal zrodla (is_stale) i zapisywany
w `stale_sources`; kandydat ze starym zrodlem dostaje tier STALE / score None.

SEMANTYKA `ts` W ZRODLACH (rozne dla kazdego silnika!):
  * ichimoku_rsi plan_log : ts = czas PRZEBIEGU silnika (wiek zrodla).
  * bollinger_confirm    : ts = czas ZAMKNIETEJ SWIECY TF (wiek sygnalu).
                            Swiezosc oceniamy tak jak silnik: max_stale_bars
                            bary danego TF (odczyt z engine.py).
  * forward_lilben       : plans.ts = czas ARM planu (ms, moment ustawienia limitu),
                            signals.ts = czas przebiegu silnika.
                            Od 2026-11-30 (karta t_64b47017) silnik NIE otwiera
                            wlasnych pozycji — tabela `positions` jest zamrozona
                            historia, a kandydaci pochodza z tabeli `plans`
                            (kandydat kind='plan', engine='forward_lilben').
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
from concurrent import futures

import triage_data as TD

ICHIMOKU_DB = os.environ.get("TRIAGE_ICHIMOKU_DB",
                             os.path.join(DATA_ROOT, "ichimoku_rsi", "ichimoku_rsi.sqlite"))
BB_PATH = os.environ.get("TRIAGE_BB_PATH",
                         os.path.join(DATA_ROOT, "bollinger_confirm", "latest.json"))
BB_ENGINE = os.environ.get("TRIAGE_BB_ENGINE", os.path.join(ROOT_DIR, "bollinger_confirm", "engine.py"))
LILBEN_DB = os.environ.get("TRIAGE_LILBEN_DB",
                           os.path.join(DATA_ROOT, "forward_lilben", "lb.sqlite"))
# time_levels = JEDYNY wlasciciel poziomow/pivotow (D3, karta t_41159f34).
# Triage tego pliku NIE liczy — tylko czyta i przenosi dalej.
LEVELS_PATH = os.environ.get("TRIAGE_LEVELS_PATH",
                             os.path.join(DATA_ROOT, "levels", "levels.json"))

# ─── D5 (karta t_cc7911e0): OI / funding / rotacja NIE sa liczone w triage ───
# Te liczby maja jednego wlasciciela i triage je tylko CZYTA (raz na przebieg):
#   * rotacja sektorow  -> GET /api/v1/rotation   (sector_z, sector_flow,
#                          rs_vs_core_7d, risk_on_score),
#   * delta OI 24h      -> GET /api/v1/oi/summary (d24h_pct, NIE z `oi_history`),
#   * funding per token -> GET /hl-funding        (stawka godzinowa).
# Mapa TOKEN -> SEKTOR pochodzi z `sectors.json` — tej samej taksonomii, z ktorej
# liczy sie /api/v1/rotation (endpoint nie publikuje mapy per token).
SECTORS_PATH = os.environ.get("TRIAGE_SECTORS_PATH", os.path.join(DATA_ROOT, "sectors.json"))
ROTATION_PATH = "/api/v1/rotation"
OI_SUMMARY_PATH = "/api/v1/oi/summary"
FUNDING_PATH = "/hl-funding"
SOURCE_TIMEOUT_S = float(os.environ.get("TRIAGE_SOURCE_TIMEOUT", "5"))
# /hl-funding czeka na zimny cache Hyperliquid (serwer: TTL 5 min, do ~6 s),
# a funding NIE wchodzi do score_from_sources — dlatego krotszy timeout, zeby
# zimny cache nie zjadal calego budzetu przebiegu. Brak = None + stale_sources.
FUNDING_TIMEOUT_S = float(os.environ.get("TRIAGE_FUNDING_TIMEOUT", "2"))

# interwal (min) na TF — do oceny starosci zrodla
TF_INTERVAL_MIN = {
    "15m": 15, "30m": 30, "1h": 60, "2h": 120, "3h": 180, "4h": 240,
    "6h": 360, "12h": 720, "1d": 1440, "1w": 10080,
}
PLAN_ENGINE_INTERVAL_MIN = 60   # ichimoku_rsi cron 10 * * * * (co godzine)
# Okno waznosci planu w barach TF — TA SAMA wartosc co `plan_core.TTL_BARS`
# (silnik: plan zyje 40 barow od plan_ts). To nie jest prog silnika, tylko
# dlugosc zycia planu; triage liczy z niej `plan_expires_ts` przekazywany dalej.
PLAN_TTL_BARS = 40
BB_ENGINE_INTERVAL_MIN = 15     # bollinger_confirm cron */15
LILBEN_ENGINE_INTERVAL_MIN = 60  # forward_lilben cron 7 * * * * (co godzine)
LILBEN_WINDOW_H = 48
LILBEN_PLAN_STAGE_OPEN = 3      # plans.stage: plan czeka na trigger (KANDYDAT)
BB_MAX_STALE_BARS_DEFAULT = 3   # fallback; czytany z engine.py

# ─── CONFLUENCE (karta t_cdce25d6): etykieta "ekstremum na poziomie" ─────────
# ETYKIETA, NIE WAGA. Te pola jada WYLACZNIE do `candidates.context`:
#   * `score_from_sources` ich nie czyta (dowod: test rownowaznosci w
#     docs/CONFLUENCE-ETYKIETA-2026-11-30.md),
#   * `assign_tiers` patrzy tylko na `score_q`.
# Waga wchodzi osobno, po pomiarze (decyzja PM 30.11).
LEVEL_AT_LEVEL_ATR = 0.3     # |price - level| <= 0.3 ATR -> AT_LEVEL
LEVEL_NEAR_ATR = 1.0         # <= 1.0 ATR -> NEAR, dalej -> VOID
LEVEL_N_WITHIN_ATR = 0.5     # ile poziomow miesci sie w pasie +-0.5 ATR
LEVEL_PIVOT_MIN_TOUCHES = 3  # pivot jest poziomem dopiero od 3 dotkniec
# Zbior poziomow-odniesien dla etykiety (przelacznik, zeby nie zmieniac kodu):
#   wmqy        (DOMYSLNY) - openy W/M/Q/Y, odleglosc w ATR14(1d).
#                 Decyzja PM 30.11 nazywa wprost dist_w/m/q_pct w ATR; pivoty
#                 z levels.json sa wybierane jako "12 najblizszych cenie",
#                 wiec ich obecnosc czyni etykiete trywialna (100% AT_LEVEL
#                 przy kazdym kandydacie - pomiar w docs).
#   wmqy+pivots            - + pivoty 1d z touches >= LEVEL_PIVOT_MIN_TOUCHES.
#   spec                   - openy D/W/M/Q/Y + wszystkie pivoty 1d i 3h
#                             (literalnie jak w karcie; dawalo 457/457 AT_LEVEL).
LEVEL_BASIS = os.environ.get("TRIAGE_LEVELS_BASIS", "wmqy").strip().lower()
LEVEL_BASIS_SETS = {
    "wmqy": (("W", "M", "Q", "Y"), ()),
    "wmqy+pivots": (("W", "M", "Q", "Y"), ("1d",)),
    "spec": (("D", "W", "M", "Q", "Y"), ("1d", "3h")),
}
# BB confluence = "ekstremum na poziomie": potwierdzony BB w oknie +-3 SWIEC
# na TF kandydata albo o JEDEN stopien wyzej, TA SAMA strona (SHORT BB przy
# kandydacie LONG to sprzecznosc, nie zbieznosc).
BB_CONFLUENCE_BARS = 3
BB_CONFLUENCE_SAME_SIDE = True
TF_LADDER = ("15m", "30m", "1h", "2h", "3h", "4h", "6h", "12h", "1d", "1w")
# Osie stanu (trend/flow/extremity) maja jednego wlasciciela: /api/v1/score/batch.
# Triage ich NIE liczy (amendament PM 30.11 do tej karty) - tylko czyta.
SCORE_AXES_PATH = "/api/v1/score/batch"
SCORE_AXES_CHUNK = 60


# ------------------------------------------------------------------- adaptery
def read_ichimoku_plans(db=ICHIMOKU_DB):
    """Aktywne plany ichi-rsi z NAJNOWSZEGO przebiegu (run_id = MAX)."""
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    con.row_factory = sqlite3.Row
    run = con.execute("SELECT MAX(run_id) FROM plan_log").fetchone()[0]
    rows = [dict(r) for r in con.execute(
        "SELECT * FROM plan_log WHERE run_id=? AND "
        "(plan_up_state='WAIT' OR plan_dn_state='WAIT')", (run,))]
    con.close()
    return rows, run


def read_ichimoku_divergence(db=ICHIMOKU_DB):
    """Dywergencja RSI z `ichimoku_rsi` — JEDYNE zrodlo (D1, t_41159f34).

    Czyta `plan_log.rsi_div_kind` z najnowszego przebiegu silnika (typ:
    regular_div / hidden_div / rsi_turn) + `near_side` (kierunek planu:
    UP=LONG, DN=SHORT), bo w `plan_log` kind jest BEZKIERUNKOWY. Gdy wiersz
    `plan_log` nie ma kind, dokladamy kierunek z `signals.rsi_div_kind`
    (tam kind jest pelny: regular_bullish itd.).

    Zwraca dict: {(TOKEN, tf): {"bycza": bool, "niedzwiedzia": bool,
                                "kind": str|None, "tf": tf,
                                "source": "ichimoku_rsi"}}

    Mapowanie: dla KANDYDATA LONG interesuje dywergencja BYCZA (spadek traci
    impet), dla SHORT — NIEDZWIEDZIA. `rsi_turn` NIE jest dywergencja
    (to tylko zwrot RSI) — nie ustawia zadnej flagi.
    """
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        run = con.execute("SELECT MAX(run_id) FROM plan_log").fetchone()[0]
        plans = [dict(r) for r in con.execute(
            "SELECT token, tf, near_side, rsi_div_kind FROM plan_log"
            " WHERE run_id=?", (run,))]
        # kierunkowe kind z signals (najnowszy przebieg signals)
        srun = con.execute("SELECT MAX(run_id) FROM signals").fetchone()[0]
        sigs = [dict(r) for r in con.execute(
            "SELECT token, tf, rsi_div_kind FROM signals"
            " WHERE run_id=? AND rsi_div_kind IS NOT NULL AND rsi_div_kind<>'rsi_turn'",
            (srun,))] if srun is not None else []
    finally:
        con.close()

    # (TOKEN, tf) -> kierunek dywergencji z signals (pelny kind)
    dir_kind = {}
    for s in sigs:
        k = str(s.get("rsi_div_kind") or "")
        tok = str(s.get("token") or "").upper()
        if not tok or not s.get("tf"):
            continue
        if "bullish" in k:
            dir_kind[(tok, s["tf"])] = ("bycza", k)
        elif "bearish" in k:
            dir_kind[(tok, s["tf"])] = ("niedzwiedzia", k)

    out = {}
    for p in plans:
        tok = str(p.get("token") or "").upper()
        tf = p.get("tf")
        if not tok or not tf:
            continue
        kind = p.get("rsi_div_kind")
        res = {"bycza": False, "niedzwiedzia": False,
               "kind": kind, "tf": tf, "source": "ichimoku_rsi"}
        if kind in ("regular_div", "hidden_div"):
            # kierunek z near_side (UP=LONG -> bycza, DN=SHORT -> niedzwiedzia)
            ns = str(p.get("near_side") or "").upper()
            if ns == "UP":
                res["bycza"] = True
            elif ns == "DN":
                res["niedzwiedzia"] = True
        dk = dir_kind.get((tok, tf))
        if dk:
            res[dk[0]] = True
            if kind in (None, "rsi_turn"):
                res["kind"] = dk[1]
        out[(tok, tf)] = res
    return out


def read_ichimoku_rsi_pctile(db=ICHIMOKU_DB):
    """Percentyl RSI per (TOKEN, tf) z `ichimoku_rsi` (D1, t_41159f34).

    Jedyne zrodlo RSI takze dla sciezki legacy triage. Silnik publikuje
    `rsi_pctile` tylko dla wierszy-sygnalow, wiec mapa jest czesciowa;
    brak = brak danych (nie liczymy wlasnego RSI — to byl duplikat D1).
    """
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        run = con.execute("SELECT MAX(run_id) FROM signals").fetchone()[0]
        if run is None:
            return {}
        rows = [dict(r) for r in con.execute(
            "SELECT token, tf, rsi_pctile FROM signals"
            " WHERE run_id=? AND rsi_pctile IS NOT NULL", (run,))]
    finally:
        con.close()
    out = {}
    for r in rows:
        tok = str(r.get("token") or "").upper()
        tf = r.get("tf")
        if tok and tf and (tok, tf) not in out:
            out[(tok, tf)] = float(r["rsi_pctile"])
    return out


def read_ichimoku_rsi_1d(db=ICHIMOKU_DB):
    """RSI(1d) per token z `ichimoku_rsi` — JEDYNE zrodlo (D1, t_41159f34).

    Silnik publikuje `rsi_val` tylko dla wierszy, ktore sa SYGNALAMI
    (tabela `signals`), a nie dla calej listy planow. Dlatego mapa jest
    czesciowa: {TOKEN: rsi}. Brak tokenu = brak danych (NIE zmyślamy RSI
    z samych swiec — to bylo zrodlo duplikatu D1).
    """
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        run = con.execute("SELECT MAX(run_id) FROM signals").fetchone()[0]
        if run is None:
            return {}
        rows = [dict(r) for r in con.execute(
            "SELECT token, rsi_val FROM signals"
            " WHERE run_id=? AND tf='1d' AND rsi_val IS NOT NULL", (run,))]
    finally:
        con.close()
    out = {}
    for r in rows:
        tok = str(r.get("token") or "").upper()
        if tok and tok not in out:
            out[tok] = float(r["rsi_val"])
    return out


def read_time_levels(tokens, path=LEVELS_PATH, max_pivots_per_tf=6):
    """Poziomy/pivoty z `time_levels` (levels.json) — JEDYNY wlasciciel (D3).

    Zero liczenia: czytamy plik i przenosimy do `candidates.context.levels`
    to, co potrzebne obserwacjom (D/W/M/Q/Y + pivoty 3h/1d).
    Zwraca {TOKEN: {...}}; brak pliku/tokenu = brak wpisu (nie zmyślamy).

    Payload jest SLIM (karta t_41159f34): poziomy sa warstwa OPISOWA, wiec
    nie wozi calego pliku do kazdego kandydata/obserwacji. Zostawiamy
    najblizsze cenie `max_pivots_per_tf` poziomow per TF i tylko pola
    potrzebne do prezentacji (pelne dane zostaja w levels.json).
    """
    if not tokens or not os.path.exists(path):
        return {}
    try:
        with open(path) as f:
            doc = json.load(f)
    except (ValueError, OSError):
        return {}
    want = {str(t).upper() for t in tokens}
    out = {}
    for row in (doc.get("tokens") or []):
        tok = str(row.get("token") or "").upper()
        if not tok or tok not in want:
            continue
        slim = {
            "token": tok,
            "price": row.get("price"),
            "as_of": row.get("as_of"),
            "atr14_1d": row.get("atr14_1d"),
            "source": "time_levels",
        }
        for k in ("D", "W", "M", "Q", "Y"):
            b = row.get(k)
            if isinstance(b, dict):
                slim[k] = {kk: b.get(kk) for kk in
                           ("open", "high", "low", "close", "pos_in_range",
                            "dist_open_atr", "bucket_start")}
        pv = row.get("pivots")
        if isinstance(pv, dict):
            slim_pv = {}
            for tf_x, items in pv.items():
                if not isinstance(items, list):
                    continue
                slim_pv[tf_x] = [
                    {kk: it.get(kk) for kk in
                     ("kind", "price", "dist_atr_tf", "touches", "age_bars")}
                    for it in items[:max_pivots_per_tf] if isinstance(it, dict)]
            slim["pivots"] = slim_pv
        out[tok] = slim
    return out


def read_bollinger_signals(path=BB_PATH):
    """Potwierdzone flagi BB (confirmed truthy)."""
    try:
        with open(path) as f:
            d = json.load(f)
    except Exception:
        return []
    out = []
    for s in d.get("signals", []) or []:
        if not s.get("confirmed"):
            continue
        s = dict(s)
        s["confirmed"] = bool(s.get("confirmed"))
        out.append(s)
    return out


def read_bollinger_run(path=BB_PATH):
    """Metadane ostatniego przebiegu BB (ts = emisja, nie swieca)."""
    try:
        with open(path) as f:
            d = json.load(f)
    except Exception:
        return {}
    return {"ts": d.get("ts"), "last_run": d.get("last_run"),
            "note": d.get("note"), "rule_version": d.get("rule_version")}


# ------------------------------------------------- CONFLUENCE: poziomy (levels)
_LEVELS_CACHE = {}


def read_levels(path=LEVELS_PATH):
    """{TOKEN: obj} z `levels.json` — poziomy wykresu (wlasciciel: time_levels).

    Format produkcyjny (sprawdzony na VPS 30.11): top-level dict, a `tokens`
    to LISTA 179 obiektow `{token, price, as_of, atr14_1d, D/W/M/Q/Y, pivots}`.
    Tolerujemy tez `{token: {...}}` i `{"levels": {token: {...}}}`, zeby adapter
    nie padl, gdyby wlasciciel zmienil kontener.

    Cache per (sciezka, mtime, rozmiar): plik ma ~1,8 MB i jest czytany przez
    kilka adapterow w jednym przebiegu.
    """
    try:
        st = os.stat(path)
    except OSError:
        return {}
    key = (path, st.st_mtime, st.st_size)
    hit = _LEVELS_CACHE.get(key)
    if hit is not None:
        return hit
    try:
        with open(path) as f:
            doc = json.load(f)
    except (ValueError, OSError):
        return {}
    rows = doc
    if isinstance(doc, dict):
        if isinstance(doc.get("tokens"), list):
            rows = doc["tokens"]
        elif isinstance(doc.get("levels"), dict):
            rows = [dict(v, token=k) if isinstance(v, dict) else {}
                    for k, v in doc["levels"].items()]
        else:
            rows = [dict(v, token=k) if isinstance(v, dict) else {}
                    for k, v in doc.items()]
    out = {}
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        tok = str(row.get("token") or "").upper()
        if tok:
            out[tok] = row
    _LEVELS_CACHE.clear()
    _LEVELS_CACHE[key] = out
    return out


def _pivot_items(lv, tf):
    """Pivoty tokenu dla jednego TF; `pivots` bywa dict {tf: []} albo lista."""
    piv = (lv or {}).get("pivots")
    if isinstance(piv, dict):
        items = piv.get(tf) or []
    elif isinstance(piv, list):
        items = [p for p in piv if str((p or {}).get("tf") or "").lower() == tf]
    else:
        items = []
    return [p for p in items if isinstance(p, dict) and p.get("price") is not None]


def _atr_for_tf(lv, tf=None, atr=None):
    """(ATR w jednostkach ceny, zrodlo ATR) dla TF kandydata.

    Kolejnosc: ATR podany przez wolajacego -> ATR14(TF) z levels.json (plik
    publikuje go per TF w pivotach) -> ATR14(1d) tokenu. Triage NIE liczy ATR
    sam (D1/D3: jedno zrodlo prawdy).
    """
    if atr:
        return float(atr), ("atr14_%s" % str(tf).lower() if tf else "param")
    tf = str(tf or "").lower()
    if tf:
        for it in _pivot_items(lv, tf):
            if it.get("atr14_tf"):
                return float(it["atr14_tf"]), "atr14_%s" % tf
    a1 = (lv or {}).get("atr14_1d")
    if a1:
        return float(a1), "atr14_1d"
    return None, None


def level_candidates(lv, basis=None):
    """Lista poziomow-odniesien tokenu: [{type, price, tf, (touches)}].

    Zbior zalezy od `LEVEL_BASIS` (patrz komentarz przy stalych). Zero liczenia
    poziomow — tylko odczyt z levels.json.
    """
    basis = (basis or LEVEL_BASIS)
    opens, pivot_tfs = LEVEL_BASIS_SETS.get(basis, LEVEL_BASIS_SETS["wmqy"])
    out = []
    for p in opens:
        blk = (lv or {}).get(p) or {}
        op = blk.get("open") if isinstance(blk, dict) else None
        if op:
            out.append({"type": p + "_OPEN", "price": float(op), "tf": "1d",
                        "bucket_start": blk.get("bucket_start")})
    for tf_x in pivot_tfs:
        for it in _pivot_items(lv, tf_x):
            touches = it.get("touches")
            if basis != "spec" and touches is not None and \
                    touches < LEVEL_PIVOT_MIN_TOUCHES:
                continue
            out.append({"type": "PIVOT_%s_%s" % (str(it.get("kind") or "?").upper(), tf_x),
                        "price": float(it["price"]), "tf": tf_x, "touches": touches})
    return out


def level_proximity(levels, token, price=None, atr=None, tf=None, basis=None):
    """Odleglosc ceny od poziomow w jednostkach ATR — ETYKIETA (zero wplywu na score).

    Zwraca:
      {"nearest": {...}|None, "n_within_0_5atr": int,
       "label": "AT_LEVEL"|"NEAR"|"VOID",
       "basis", "atr", "atr_tf", "price", "n_levels", (reason)}

    `price` = None -> bierzemy `price` z levels.json (close ostatniej zamknietej
    swiecy 1d, ta sama baza, na ktorej liczone sa dist_open_atr/dist_open_pct).
    """
    tok = str(token or "").upper()
    lv = (levels or {}).get(tok) or {}
    basis = basis or LEVEL_BASIS
    cands = level_candidates(lv, basis)
    px = price if price else lv.get("price")
    a, a_tf = _atr_for_tf(lv, tf, atr)
    meta = {"basis": basis, "atr": a, "atr_tf": a_tf, "price": px,
            "n_levels": len(cands)}
    if not cands or not a or not px:
        meta["reason"] = ("brak poziomow dla tokenu" if not cands else
                          ("brak ATR dla tokenu" if not a else "brak ceny"))
        out = {"nearest": None, "n_within_0_5atr": 0, "label": "VOID"}
        out.update(meta)
        return out
    scored = []
    for c in cands:
        item = dict(c)
        item["dist_atr"] = round(abs(float(px) - float(c["price"])) / a, 4)
        scored.append(item)
    scored.sort(key=lambda c: c["dist_atr"])
    best = scored[0]
    n = sum(1 for c in scored if c["dist_atr"] <= LEVEL_N_WITHIN_ATR)
    label = ("AT_LEVEL" if best["dist_atr"] <= LEVEL_AT_LEVEL_ATR
             else ("NEAR" if best["dist_atr"] <= LEVEL_NEAR_ATR else "VOID"))
    out = {"nearest": best, "n_within_0_5atr": n, "label": label}
    out.update(meta)
    return out


# --------------------------------------------- CONFLUENCE: BB confirmed w oknie
def bb_confluence(signals, token, tf, side, ts, window_bars=BB_CONFLUENCE_BARS):
    """Zbieznosc "ekstremum na poziomie": BB confirmed w oknie +-N swiec.

    Okno liczone w barach TF SYGNALU (bb.ts = czas otwarcia zamknietej swiecy).
    Dopuszczamy TF kandydata albo JEDEN stopien wyzej (TF_LADDER); przy tej
    samej stronie, gdy BB_CONFLUENCE_SAME_SIDE. Zwraca dict albo None.
    """
    tok = str(token or "").upper()
    tf = str(tf or "").lower()
    side = str(side or "").upper()
    if not tok or not ts:
        return None
    allowed = [tf]
    if tf in TF_LADDER:
        i = TF_LADDER.index(tf)
        if i + 1 < len(TF_LADDER):
            allowed.append(TF_LADDER[i + 1])
    best = None
    for s in signals or []:
        if str(s.get("token") or "").upper() != tok:
            continue
        s_tf = str(s.get("tf") or "").lower()
        if s_tf not in allowed:
            continue
        if BB_CONFLUENCE_SAME_SIDE and str(s.get("side") or "").upper() != side:
            continue
        step_min = TF_INTERVAL_MIN.get(s_tf)
        if not step_min:
            continue
        d_bars = (float(ts) - float(s.get("ts") or 0) / 1000.0) / (step_min * 60.0)
        if abs(d_bars) > window_bars:
            continue
        item = {"tf": s_tf, "side": s.get("side"), "ts": int(s.get("ts") or 0),
                "pct_b": s.get("pct_b"), "consec_out": s.get("consec_out"),
                "labels": s.get("labels"), "delta_bars": round(d_bars, 2),
                "same_tf": s_tf == tf}
        if best is None:
            best = item
            continue
        if (item["same_tf"], -abs(item["delta_bars"])) > \
                (best["same_tf"], -abs(best["delta_bars"])):
            best = item
    return best


def read_score_axes(tokens, path=SCORE_AXES_PATH, chunk=SCORE_AXES_CHUNK, timeout=None):
    """Osie stanu z /api/v1/score/batch: {TOKEN: {trend, flow, extremity, axes{TF}}}.

    Jedno zrodlo prawdy dla osi (DEDUP, amendament PM): triage NIE liczy
    trendu/flow/extremity. Endpoint niedostepny -> {} (pola kandydata = None,
    zero zmyslonych wartosci i zero wplywu na score).
    """
    toks = sorted({str(t).upper() for t in (tokens or []) if t})
    out = {}
    for i in range(0, len(toks), chunk):
        part = toks[i:i + chunk]
        try:
            d = _api_json("%s?tokens=%s" % (path, ",".join(part)), timeout)
        except Exception:
            continue
        rows = (d or {}).get("rows") or {}
        if not isinstance(rows, dict):
            continue
        for tok, row in rows.items():
            if isinstance(row, dict):
                out[str(tok).upper()] = row
    return out


def read_lilben_plans(db=LILBEN_DB, hours=LILBEN_WINDOW_H):
    """ZYWE PLANY Lil Bena z ostatnich `hours` godzin (tabela `plans`).

    Silnik od 2026-11-30 (karta t_64b47017, LB_MODE=plans) NIE otwiera wlasnych
    pozycji — raportuje plany. `plans.ts` = czas ARM w ms (moment ustawienia
    limitu), `stage`:
      3 = plan czeka na trigger (KANDYDAT),
      4 = trigger dotkniety (plan zrealizowany w symulacji silnika),
      5 = plan wygasl (okno TTL minelo), 0 = limit anulowany regula P1c.

    Triage czyta WYLACZNIE stage=3: pozostale etapy nie sa setupem do otwarcia.
    `context_json` jest parsowany do klucza `ctx` (score, rr_ok, expires_ms, ...).
    """
    try:
        con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    except Exception:
        return []
    con.row_factory = sqlite3.Row
    cutoff = int(time.time() * 1000) - hours * 3600 * 1000
    try:
        rows = [dict(r) for r in con.execute(
            "SELECT * FROM plans WHERE ts >= ? AND stage=? ORDER BY ts DESC",
            (cutoff, LILBEN_PLAN_STAGE_OPEN))]
    except Exception:
        # brak tabeli `plans` = silnik jeszcze w trybie LB_MODE=positions (rollback)
        rows = []
    con.close()
    for r in rows:
        try:
            r["ctx"] = json.loads(r.get("context_json") or "{}")
        except Exception:                                            # noqa: BLE001
            r["ctx"] = {}
    return rows


def read_lilben_positions(db=LILBEN_DB, hours=LILBEN_WINDOW_H):
    """NAZWA HISTORYCZNA (adapter): dzis czyta PLANY, nie pozycje.

    Karta t_64b47017 §4: `read_lilben_positions` -> tabela `plans`. Pozycje
    silnika sa zamrozona historia (silnik ich nie otwiera), wiec czytanie
    `positions` dawaloby kandydatow z przeszlosci.
    """
    return read_lilben_plans(db, hours)


def lilben_plan_geometry(p):
    """Plan Lil Bena -> kontrakt `context.plan` (ten sam co dla ichi-rsi).

    Klucze `entry/sl/tp1/rr/state/entry_trigger` czyta
    `observations.run_observations.build_context` (poziomy dla paper executora).
    `distal` = poziom AKTYWACJI (trigger), `proximal` = limit wejscia — mapowanie
    takie jak w `plan_core.build_plan` (distal=trigger, proximal=entry_limit).
    Konwencja czasu: `plan_ts` i `plan_expires_ts` w MS (jak `plan_geometry`).
    """
    ctx = p.get("ctx") or {}
    exp_ms = ctx.get("expires_ms")
    return {
        "entry": _num(p.get("entry")),
        "entry_trigger": _num(p.get("entry_trigger")),
        "sl": _num(p.get("sl")),
        "tp1": _num(p.get("tp1")),
        "tp2": _num(p.get("tp2")),
        "rr": _num(p.get("rr")),
        "rr_ok": ctx.get("rr_ok"),
        "variant": "lilben_limit",
        "state": "WAIT",
        "engine": "forward_lilben",
        "detector": p.get("detector"),
        "plan_ts": int(p["ts"]) if p.get("ts") else None,
        "plan_expires_ts": int(exp_ms) if exp_ms else None,
        "tf": p.get("tf"),
        "plan_score": _num(ctx.get("score")),
        "stage": p.get("stage"),
        "risk_pct": ctx.get("risk_pct"),
        "direction": str(p.get("side") or "").upper(),
        "distal": _num(p.get("entry_trigger")),
        "proximal": _num(p.get("entry")),
    }


# ─── BRAMKA SWIEZOSCI PLANU (karta t_e86bd958) ───────────────────────────────
# POWOD (zmierzone 30.11.2026): triage buduje kandydata z wiersza `plan_log`
# z przebiegu N, a silnik w przebiegu N+1 ten sam setup ODRZUCA. MON 1h SHORT
# byl T2 (score_q 64) o 19:25, a plan_log 20:10 mial `plan_dn_state='NO_PLAN'`
# (`rr_v2 1.39 < 1.5`) — Pulpit pokazywal setup, ktorego system nie zagra.
#
# REGULA (JEDNO miejsce w systemie — ten plik jest wlascicielem):
# kandydat jest swiezy tylko wtedy, gdy NAJNOWSZY przebieg zrodla nadal trzyma
# plan w stanie WAIT po stronie kandydata:
#   * ichimoku_rsi : `plan_log` o run_id = MAX(run_id) — kolumna
#                    plan_up_state (LONG) / plan_dn_state (SHORT) == 'WAIT',
#   * forward_lilben: `plans` — stage=3 (plan czeka na trigger) ORAZ
#                    `context_json.expires_ms` > teraz.
#     UWAGA: w `lb.sqlite` NIE ma kolumny `cancelled_pen` — anulowanie limitu
#     regula P1c to `stage=0` (patrz `read_lilben_plans`), wiec `stage != 3`
#     pokrywa anulowanie (0), realizacje (4) i wygasniecie (5) naraz.
#
# Bramka NIE zmienia progow (rr_min 1.5 zostaje). Nie zmienia tez score_q —
# kandydat z martwym planem dostaje tier STALE, ale zachowuje punktacje, zeby
# bylo widac, CO setup byl wart (Artem ma zobaczyc powod, nie brak sladu).
PLAN_STATE_WAIT = "WAIT"
PLAN_INVALID_TIER = "STALE"
PLAN_INVALID_SOURCE = "plan_freshness"
PLAN_INVALID_PREFIX = "plan_unieważniony"


def read_plan_states(db=ICHIMOKU_DB):
    """(run_id, {(token, tf): stan}) z NAJNOWSZEGO przebiegu `plan_log`.

    `stan` = {up, dn, up_reason, dn_reason}. Czytamy WSZYSTKIE wiersze (nie
    tylko WAIT), bo powodem odrzucenia kandydata jest wlasnie NO_PLAN + reason.
    Zwraca (None, {}) gdy bazy/plan_log brak — wywolujacy robi fail-open.
    """
    try:
        con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    except Exception:                                                # noqa: BLE001
        return None, {}
    con.row_factory = sqlite3.Row
    try:
        row = con.execute("SELECT MAX(run_id) FROM plan_log").fetchone()
        run = row[0] if row else None
        if run is None:
            return None, {}
        states = {}
        for r in con.execute(
                "SELECT token, tf, plan_up_state, plan_dn_state,"
                " plan_up_reason, plan_dn_reason"
                " FROM plan_log WHERE run_id=?", (run,)):
            key = (r["token"], r["tf"])
            st = {"up": r["plan_up_state"], "dn": r["plan_dn_state"],
                  "up_reason": r["plan_up_reason"],
                  "dn_reason": r["plan_dn_reason"]}
            old = states.get(key)
            # Kilka wierszy na (token, tf) w jednym przebiegu: wygrywa ten,
            # ktory ma WAIT po dowolnej stronie (reszta to duplikaty przebiegu).
            if old is None or (PLAN_STATE_WAIT in (st["up"], st["dn"])
                               and PLAN_STATE_WAIT not in (old["up"], old["dn"])):
                states[key] = st
        return run, states
    except Exception:                                                # noqa: BLE001
        return None, {}
    finally:
        con.close()


def read_lilben_live(db=LILBEN_DB, now_ms=None):
    """{(token, tf, SIDE): {"live": bool, "why": str|None}} z tabeli `plans`.

    None = nie da sie ocenic (brak pliku/tabeli) -> bramka robi fail-open.
    """
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    try:
        con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    except Exception:                                                # noqa: BLE001
        return None
    con.row_factory = sqlite3.Row
    try:
        rows = list(con.execute(
            "SELECT token, tf, side, stage, context_json FROM plans"))
    except Exception:                                                # noqa: BLE001
        return None            # brak tabeli `plans` = silnik w trybie positions
    finally:
        con.close()
    out = {}
    for r in rows:
        key = (r["token"], r["tf"], str(r["side"] or "").upper())
        stage = r["stage"]
        exp = None
        try:
            exp = (json.loads(r["context_json"] or "{}") or {}).get("expires_ms")
        except Exception:                                            # noqa: BLE001
            exp = None
        if stage != LILBEN_PLAN_STAGE_OPEN:
            verdict = {"live": False,
                       "why": "plan Lil Bena stage=%s (nie czeka na trigger)" % stage}
        elif exp is not None and int(exp) <= now_ms:
            verdict = {"live": False,
                       "why": "plan Lil Bena wygasl %.0f min temu (expires_ms)"
                              % ((now_ms - int(exp)) / 60000.0)}
        else:
            verdict = {"live": True, "why": None}
        old = out.get(key)
        if old is None or (verdict["live"] and not old["live"]):
            out[key] = verdict
    return out


def _ichimoku_plan_verdict(states, c, plan_run):
    """Czy plan ichi-rsi kandydata jest nadal WAIT w najnowszym przebiegu."""
    st = states.get((c.get("token"), c.get("tf")))
    if st is None:
        return {"live": False,
                "why": "brak wiersza %s/%s w plan_log run %s"
                       % (c.get("token"), c.get("tf"), plan_run)}
    side = str(c.get("side") or "").upper()
    state = st["up"] if side == "LONG" else st["dn"]
    if state == PLAN_STATE_WAIT:
        return {"live": True, "why": None}
    reason = st["up_reason"] if side == "LONG" else st["dn_reason"]
    return {"live": False,
            "why": "%s %s %s: %s" % (c.get("tf"), side, state,
                                     reason or "bez powodu")}


def _lilben_plan_verdict(live, c):
    """Czy plan Lil Bena kandydata jest nadal zywy (stage=3, nie wygasl)."""
    if live is None:
        return {"live": True, "why": None}          # fail-open: brak danych
    v = live.get((c.get("token"), c.get("tf"), str(c.get("side") or "").upper()))
    if v is None:
        return {"live": False,
                "why": "brak planu Lil Bena %s/%s/%s w lb.sqlite"
                       % (c.get("token"), c.get("tf"), c.get("side"))}
    return v


def plan_freshness_gate(cands, now_ts=None, states=None, plan_run=None,
                        lilben=None):
    """Oznacz kandydatow, ktorych plan NIE jest juz WAIT w najnowszym przebiegu.

    Ustawia `c['plan_invalid']`, `c['plan_invalid_reason']` i
    `c['context']['plan_freshness']`. Tiery przypisuje `apply_plan_freshness`
    (po `assign_tiers`, bo ranking nadpisuje `tier`).

    Kandydat z wieloma zrodlami planow (ichimoku + lilben) jest martwy tylko
    wtedy, gdy MARTWE sa wszystkie zrodla planu. Zrodlo nieczytelne = fail-open
    (nie uniewazniamy kandydata na podstawie braku danych).
    """
    now_ts = now_ts or int(time.time())
    if states is None:
        plan_run, states = read_plan_states()
    if lilben is None:
        lilben = read_lilben_live(now_ms=now_ts * 1000)
    stats = {"invalid": 0, "reasons": {}, "plan_run": plan_run,
             "checked": 0, "skipped": None}
    if not states and not lilben:
        stats["skipped"] = "brak zrodel planu do sprawdzenia (fail-open)"
        return stats
    for c in cands:
        engines = [e.strip() for e in str(c.get("engine") or "").split(",")
                   if e.strip()]
        verdicts = []
        if "ichimoku_rsi" in engines and states:
            verdicts.append(_ichimoku_plan_verdict(states, c, plan_run))
        if "forward_lilben" in engines and lilben is not None:
            verdicts.append(_lilben_plan_verdict(lilben, c))
        if not verdicts:
            continue                      # kandydat bez planu (samo BB) — nie dotyczy
        stats["checked"] += 1
        if any(v["live"] for v in verdicts):
            continue                      # co najmniej jedno zrodlo planu zywe
        reason = "; ".join(v["why"] for v in verdicts if v.get("why"))
        c["plan_invalid"] = True
        c["plan_invalid_reason"] = reason
        c.setdefault("context", {})["plan_freshness"] = {
            "state": "INVALID", "reason": reason, "plan_run": plan_run}
        stats["invalid"] += 1
        stats["reasons"][reason] = stats["reasons"].get(reason, 0) + 1
    return stats


def apply_plan_freshness(cands, stats=None):
    """Po `assign_tiers`: kandydat z martwym planem -> tier STALE + powód.

    `score_q`/`components` zostaja CELOWO — PM ma widziec, ze setup mial np.
    64/100 i T2, a zginal bo silnik odrzucil plan (a nie ze zniknal bez sladu).
    """
    n = 0
    for c in cands:
        reason = c.get("plan_invalid_reason")
        if not reason:
            continue
        c["tier"] = PLAN_INVALID_TIER
        c["tier_reason"] = "%s: %s" % (PLAN_INVALID_PREFIX, reason)
        c["stale_sources"] = sorted(
            set((c.get("stale_sources") or []) + [PLAN_INVALID_SOURCE]))
        (c.setdefault("context", {}))["stale_sources"] = list(c["stale_sources"])
        n += 1
    if isinstance(stats, dict):
        stats["plan_invalid_applied"] = n
    return n


def read_lilben_positions_legacy(db=LILBEN_DB, hours=LILBEN_WINDOW_H):
    """STARY adapter (otwarte pozycje) — tylko do audytu/porownan, nieuzywany.

    Zamkniete pozycje (status='closed') to historia; zostawione dla zgodnosci
    nazw i mozliwosci porownania przed/po rollbacku (LB_MODE=positions).
    """
    try:
        con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    except Exception:
        return []
    con.row_factory = sqlite3.Row
    cutoff = int(time.time() * 1000) - hours * 3600 * 1000
    try:
        rows = [dict(r) for r in con.execute(
            "SELECT * FROM positions WHERE entry_ms >= ? AND status='open'",
            (cutoff,))]
    except Exception:
        rows = []
    con.close()
    return rows


def read_lilben_setups(db=LILBEN_DB, hours=LILBEN_WINDOW_H):
    """Aktywne (niewygasle) ARMED setupy Lil Bena — kandydaci do wejscia.

    ARMED = silnik znalazl setup i czeka na trigger; `armed_expiry_ms`
    mowi do kiedy setup jest zywy.
    """
    try:
        con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    except Exception:
        return []
    con.row_factory = sqlite3.Row
    now_ms = int(time.time() * 1000)
    cutoff = now_ms - hours * 3600 * 1000
    try:
        rows = [dict(r) for r in con.execute(
            "SELECT * FROM signals WHERE ts >= ? AND action='ARMED' "
            "AND (armed_expiry_ms IS NULL OR armed_expiry_ms > ?)",
            (cutoff, now_ms))]
    except Exception:
        rows = []
    con.close()
    return rows


def read_lilben_run(db=LILBEN_DB):
    """Ostatni przebieg silnika lilben (ts przebiegu)."""
    try:
        con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    except Exception:
        return None
    try:
        row = con.execute("SELECT ts FROM runs ORDER BY id DESC LIMIT 1").fetchone()
    except Exception:
        row = None
    con.close()
    return row[0] if row else None


def bb_max_stale_bars(engine_path=BB_ENGINE):
    """max_stale_bars z konfiguracji silnika BB (parzystosc z produkcja)."""
    try:
        with open(engine_path) as f:
            src = f.read()
    except Exception:
        return BB_MAX_STALE_BARS_DEFAULT
    m = re.search(r'"max_stale_bars"\s*:\s*(\d+)', src)
    if m:
        try:
            return int(m.group(1))
        except Exception:
            pass
    return BB_MAX_STALE_BARS_DEFAULT


def is_stale(age_min, interval_min):
    """Zrodlo nieaktualne: wiek wiekszy od interwalu zrodla.

    UWAGA (rozbieznosc z karty t_4302e73f): pseudokod w karcie mowil
    `age_min > 2 * interval_min`, ale wymagany test DoD brzmi
    `is_stale(70, 60) is True` i `is_stale(30, 60) is False` — to jest
    progiem 1 x interwal, nie 2 x. Realizujemy kontrakt DoD (testy sa
    jedynym weryfikowalnym kryterium); interwal zrodla jest dobrany
    tak, by odzwierciedlac realna tolerancje danego silnika
    (np. BB: max_stale_bars bary danego TF).
    """
    return age_min is not None and interval_min is not None \
        and age_min > interval_min


def _age_min(ts, now_ts, ms=False):
    if ts is None:
        return None
    try:
        ts = float(ts)
    except Exception:
        return None
    t = ts / 1000.0 if ms else ts
    return max(0.0, (now_ts - t) / 60.0)


def _tf_interval(tf, default=60):
    return TF_INTERVAL_MIN.get(str(tf).lower(), default)


# -------------------------------------------------------------------- kontekst
def _returns_24h(tokens):
    """Zmiana 1d w % dla tokenu (surowe swiece, zero RSI/ATR)."""
    out = {}
    for t in tokens:
        a = TD.load_candles(t, "1d")
        if a is None or len(a) < 2:
            continue
        prev, cur = float(a[-2, 4]), float(a[-1, 4])
        if prev <= 0:
            continue
        out[t] = (cur - prev) / prev * 100.0
    return out


def _api_json(path, timeout=None):
    """GET lokalnego API triage/screener -> JSON. Rzuca przy bledzie/timeoucie."""
    url = TD.API_BASE + path
    with urllib.request.urlopen(url, timeout=timeout or SOURCE_TIMEOUT_S) as r:
        return json.loads(r.read().decode())


def read_sector_map(path=None):
    """{TOKEN: KLUCZ_SEKTORA} z `sectors.json`.

    To ta sama taksonomia, na ktorej liczy sie /api/v1/rotation (v1: 12 sektorow,
    kazdy token w dokladnie jednym). Endpoint rotacji nie publikuje mapy per
    token, wiec bierzemy ja z pliku zrodlowego — zero wlasnej logiki sektorow.
    """
    path = path or SECTORS_PATH
    try:
        with open(path) as f:
            d = json.load(f)
    except Exception as e:
        print("[triage] sectors.json niedostepne: %s" % e, file=sys.stderr)
        return {}
    out = {}
    for key, defn in (d or {}).items():
        for t in ((defn or {}).get("tokens") or []):
            out[str(t).upper()] = key
    return out


def read_rotation(timeout=None):
    """Migawka rotacji z /api/v1/rotation: {'sectors': {KEY: {...}}, 'summary': {...}}.

    Zrodlo pol kandydata: sector_z (flow_z_1d), sector_flow (label), flow_z_7d,
    rs_vs_core_7d, rotation_state, risk_on_score. Zwraca None, gdy endpoint
    nie odpowiada — wywolujacy wpisuje wtedy 'rotation' do `stale_sources`.
    """
    try:
        d = _api_json(ROTATION_PATH, timeout)
    except Exception as e:
        print("[triage] /api/v1/rotation niedostepne: %s" % e, file=sys.stderr)
        return None
    sectors = {}
    for s in (d.get("sectors") or []):
        if s.get("key"):
            sectors[s["key"]] = s
    return {"sectors": sectors, "summary": d.get("summary") or {},
            "ts": d.get("ts") or d.get("built_at")}


def read_oi_summary(timeout=None):
    """{TOKEN: d24h_pct} z /api/v1/oi/summary — JEDYNE zrodlo delty OI 24h.

    Triage NIE liczy juz delty z `oi_history` (D5): migawka OI jest utrzymywana
    przez serwer (cache 60 s) i to ona jest wlascicielem tej liczby.
    Zwraca None, gdy endpoint nie odpowiada (kandydaci dostaja oi_delta_24h=None).
    """
    try:
        d = _api_json(OI_SUMMARY_PATH, timeout)
    except Exception as e:
        print("[triage] /api/v1/oi/summary niedostepne: %s" % e, file=sys.stderr)
        return None
    out = {}
    for t in (d.get("tokens") or []):
        tok = str(t.get("token") or "").upper()
        v = t.get("d24h_pct")
        if tok and isinstance(v, (int, float)):
            out[tok] = float(v)
    return out


def read_funding(timeout=None):
    """{TOKEN: stawka godzinowa} z /hl-funding.

    D5: z-score fundingu NIE jest liczony lokalnie (brak historycznego zrodla
    z-score) — triage przenosi tylko surowa stawke, a `funding_z` zostaje None.
    Zwraca None, gdy endpoint nie odpowiada (np. zimny cache Hyperliquid > 5 s).
    """
    try:
        d = _api_json(FUNDING_PATH, timeout)
    except Exception as e:
        print("[triage] /hl-funding niedostepne: %s" % e, file=sys.stderr)
        return None
    if not isinstance(d, dict):
        return None
    out = {}
    for k, v in d.items():
        if isinstance(v, (int, float)):
            out[str(k).upper()] = float(v)
    return out


def _fetch_sources():
    """Rownolegle pobranie trzech zrodel kontekstu (jedno na przebieg).

    Rownolegle, bo /hl-funding potrafi czekac na zimny cache Hyperliquid
    (TTL 5 min w serwerze) — sekwencyjnie dokladal pelny timeout do przebiegu
    (obserwowane 5,7 s zamiast 0,6 s). Kazdy reader lapie wlasne wyjatki
    i zwraca None, wiec .result() nie rzuca.

    Zwraca (rotation, oi_summary, funding).
    """
    with futures.ThreadPoolExecutor(max_workers=3) as ex:
        f_rot = ex.submit(read_rotation, SOURCE_TIMEOUT_S)
        f_oi = ex.submit(read_oi_summary, SOURCE_TIMEOUT_S)
        f_fun = ex.submit(read_funding, FUNDING_TIMEOUT_S)
        return f_rot.result(), f_oi.result(), f_fun.result()


def build_context(tokens, now_ts=None):
    """Kontekst rynkowy dla score_from_sources (D5, karta t_cc7911e0).

    Jedno pobranie na PRZEBIEG (nie per token) trzech zrodel:
      * /api/v1/rotation   -> sector_z, sector_flow, flow_z_7d, rs_vs_core_7d,
                              rotation_state, risk_on_score,
      * /api/v1/oi/summary -> oi_delta_24h (d24h_pct),
      * /hl-funding        -> funding (surowa stawka, bez z-score).

    Triage NIE liczy wlasnego z-score sektorow ani delty OI z `oi_history`.
    `ret24h` zostaje lokalne (surowe swiece 1d) — potrzebne do `oi_aligned`
    i `ret24h_pct`; to nie jest duplikat OI/fundingu.

    Niedostepne zrodlo nie wywala przebiegu: jego pola sa None, a nazwa zrodla
    trafia do `stale_sources` (kandydat dostaje je w `context.stale_sources`).
    """
    now_ts = now_ts or int(time.time())
    stale = []

    ret_map = _returns_24h(tokens)
    sector_of = read_sector_map()
    rot, oi_map, fund_map = _fetch_sources()

    z_map, flow_map, fz7_map, rs7_map, st_map = {}, {}, {}, {}, {}
    risk_on = None
    if rot is None:
        stale.append("rotation")
        rot = {"sectors": {}, "summary": {}, "ts": None}
    risk_on = (rot.get("summary") or {}).get("risk_on_score")
    for t in tokens:
        sec = sector_of.get(str(t).upper())
        if not sec:
            continue
        s = (rot.get("sectors") or {}).get(sec) or {}
        z_map[t] = s.get("flow_z_1d")
        flow_map[t] = s.get("label")
        fz7_map[t] = s.get("flow_z_7d")
        rs7_map[t] = s.get("rs_vs_core_7d")
        st_map[t] = s.get("state")

    if oi_map is None:
        stale.append("oi_summary")
        oi_map = {}
    elif not oi_map:
        # endpoint odpowiedzial, ale bez zadnej delty OI (pusta migawka) —
        # to takze "zrodlo niedostepne" i musi byc widoczne w stale_sources
        stale.append("oi_summary")
    if fund_map is None:
        stale.append("funding")
        fund_map = {}
    elif not fund_map:
        # /hl-funding potrafi zwrocic {} przy pustym cache (zimny Hyperliquid)
        stale.append("funding")

    return {"ret24h": ret_map, "sector_z": z_map, "sector_flow": flow_map,
            "flow_z_7d": fz7_map, "rs_vs_core_7d": rs7_map,
            "rotation_state": st_map, "risk_on_score": risk_on,
            "sectors": sector_of, "oi_delta": oi_map, "funding": fund_map,
            "funding_z": {t: None for t in tokens},
            "score_axes": read_score_axes(tokens),
            "rotation_ts": rot.get("ts"), "stale_sources": stale,
            "now_ts": now_ts}


# ------------------------------------------------------------------ kandydaci
def _oi_aligned(side, ret, d_oi):
    """OI rosnie wraz z trendem = nowe pozycje w strone trendu."""
    if d_oi is None or ret is None:
        return False
    if str(side).upper() == "LONG":
        return ret > 0 and d_oi > 0
    return ret < 0 and d_oi > 0


def _num(v):
    """Liczba albo None (json z plan_log bywa null)."""
    return float(v) if isinstance(v, (int, float)) and v else None


def _counter(values):
    """{wartosc: ile} — bez `collections` (modul trzyma minimalny import)."""
    out = {}
    for v in values:
        out[v] = out.get(v, 0) + 1
    return out


def plan_geometry(p, side):
    """Geometria planu z wiersza `plan_log` dla strony kandydata (READ-ONLY).

    Kontrakt (karta t_9ca05076 §A):
      * strona kandydata = strona planu: LONG -> *_up, SHORT -> *_dn,
      * wariant = ten, ktorego `plan_v1_*_state` / `plan_v2_*_state` == 'WAIT';
        przy remisie wyzej `rr_v*`. Dziś V2 (retrace/tenkan) w 16/16 planow T2,
        bo V1 (breakout) jest odrzucany przez prog rr_min silnika,
      * `entry` = poziom WYBRANEGO wariantu (V2 = tenkan), `entry_trigger` =
        poziom V1 (trigger aktywacji: LONG kijun / SHORT min(low,9)),
      * `sl`/`tp1`/`tp2` = poziomy tej samej strony,
      * `plan_expires_ts` = `plan_ts` + 40 barow TF (okno zycia planu).

    Zero zapisow do `ichimoku_rsi.sqlite` — to odczyt wiersza, ktory juz mamy.
    """
    up = str(side).upper() == "LONG"
    s = "up" if up else "dn"
    state = p.get("plan_%s_state" % s)
    cand = []
    if str(p.get("plan_v2_%s_state" % s)) == "WAIT":
        cand.append(("v2", _num(p.get("rr_v2_%s" % s)),
                     _num(p.get("entry_v2_%s" % s))))
    if str(p.get("plan_v1_%s_state" % s)) == "WAIT":
        cand.append(("v1", _num(p.get("rr_v1_%s" % s)),
                     _num(p.get("entry_v1_%s" % s))))
    if cand:
        variant, rr, entry = max(cand, key=lambda x: (x[1] or 0.0))
    else:
        # brak zaakceptowanego wariantu (np. NO_PLAN) — zostawiamy surowa
        # geometrie strony, zeby obserwacja miala komplet pol i jawny stan
        variant = None
        rr = _num(p.get("rr_%s" % s))
        entry = _num(p.get("entry_v2_%s" % s)) or _num(p.get("entry_v1_%s" % s))
    ts = p.get("ts")
    tf = p.get("tf")
    # `plan_log.ts` jest w SEKUNDACH, a `context_json` obserwacji liczy czas
    # w milisekundach (jak `observations.ts`) — normalizujemy tutaj, zeby
    # paper nie musial zgadywac jednostki.
    plan_ts = int(ts) * 1000 if ts else None
    expires = None
    if plan_ts and tf:
        step_min = TF_INTERVAL_MIN.get(str(tf).lower())
        if step_min:
            expires = plan_ts + PLAN_TTL_BARS * step_min * 60 * 1000
    return {
        "entry": entry,
        "entry_trigger": _num(p.get("trigger_%s" % s)),
        "sl": _num(p.get("invalidation_%s" % s)),
        "tp1": _num(p.get("tp1_%s" % s)),
        "tp2": _num(p.get("tp2_%s" % s)),
        "entry_v1": _num(p.get("entry_v1_%s" % s)),
        "entry_v2": _num(p.get("entry_v2_%s" % s)),
        "variant": variant,
        "rr": rr,
        "rr_v1": _num(p.get("rr_v1_%s" % s)),
        "rr_v2": _num(p.get("rr_v2_%s" % s)),
        "state": state,
        "plan_run_id": p.get("run_id"),
        "plan_ts": plan_ts,
        "plan_expires_ts": expires,
        "tf": tf,
        "price": _num(p.get("price")),
        "plan_score": _num(p.get("plan_score")),
    }


def has_geometry(plan):
    """Czy plan ma komplet poziomow wymagany przez paper (entry/SL/TP1)."""
    if not isinstance(plan, dict):
        return False
    return (plan.get("entry") is not None and plan.get("sl") is not None
            and plan.get("tp1") is not None)


def build_candidates(now_ts=None, ctx=None):
    """Zbuduj kandydatów (token, tf, side) ze wszystkich zrodel.

    Zwraca (cands, stats). Kazdy kandydat:
      token, tf, side, engine, kind, plan_score, price, ts, stale,
      stale_sources, missing, rank_reason, context
    """
    now_ts = now_ts or int(time.time())
    plans, plan_run = read_ichimoku_plans()
    bb = read_bollinger_signals()
    bb_meta = read_bollinger_run()
    lb_plans = read_lilben_plans()
    lb_pos = lb_plans          # alias: "pozycje" Lil Bena = jego PLANY (karta t_64b47017)
    lb_setups = read_lilben_setups()
    lb_run_ts = read_lilben_run()
    bb_bars = bb_max_stale_bars()
    # D1: dywergencja RSI — JEDNO zrodlo (ichimoku_rsi plan_log/signals)
    div_by_tf = read_ichimoku_divergence()
    # D1: RSI(1d) — JEDNO zrodlo (ichimoku_rsi signals), regula M5
    rsi_1d = read_ichimoku_rsi_1d()

    tokens = sorted({p.get("token") for p in plans if p.get("token")}
                    | {s.get("token") for s in bb if s.get("token")}
                    | {p.get("token") for p in lb_pos if p.get("token")}
                    | {p.get("token") for p in lb_setups if p.get("token")})
    if ctx is None:
        ctx = build_context(tokens, now_ts)
    z_map = ctx.get("sector_z") or {}
    ret_map = ctx.get("ret24h") or {}
    oi_map = ctx.get("oi_delta") or {}
    # D5: rotacja/funding przychodza z jednego pobrania na przebieg
    flow_map = ctx.get("sector_flow") or {}
    fz7_map = ctx.get("flow_z_7d") or {}
    rs7_map = ctx.get("rs_vs_core_7d") or {}
    st_map = ctx.get("rotation_state") or {}
    fund_map = ctx.get("funding") or {}
    sector_of = ctx.get("sectors") or {}
    risk_on_score = ctx.get("risk_on_score")
    src_stale = list(ctx.get("stale_sources") or [])

    # globalny rezim: z planow (kolumna regime w plan_log)
    regimes = [p.get("regime") for p in plans if p.get("regime")]
    global_regime = max(set(regimes), key=regimes.count) if regimes else None

    cands = {}
    order = []

    def _slot(token, tf, side):
        key = (token, tf, str(side).upper())
        if key not in cands:
            cands[key] = {
                "token": token, "tf": tf, "side": key[2],
                "engine": [], "kind": [], "plan_score": 0, "price": None,
                "ts": None, "stale": False, "stale_sources": [],
                "missing": [], "rank_reason": None,
                "context": {"regime": None, "sector_z": None, "oi_aligned": False,
                            "bb_confirmed": False, "lilben_open": False},
                "source_ages": {},
            }
            order.append(key)
        return cands[key]

    def _mark_stale(c, source, age_min, interval_min):
        """Zapisz wiek zrodla i wyznacz staleness per zrodlo.

        Kandydat jest STALE wtedy i tylko wtedy, gdy WSZYSTKIE jego zrodla
        sa nieaktualne (zero swiezego sygnalu). Czesc zrodel nieaktualnych
        (np. stary BB przy swiezym planie) trafia do `stale_sources`
        i obniza skladek freshness, ale nie kasuje kandydata.
        """
        c["source_ages"][source] = round(age_min, 1) if age_min is not None else None
        stale = is_stale(age_min, interval_min)
        c["stale_sources"] = c["stale_sources"] + ([source] if stale else [])
        c.setdefault("_stale_map", {})[source] = stale
        return stale

    # --- 1) plany ichi-rsi -------------------------------------------------
    for p in plans:
        tok, tf = p.get("token"), p.get("tf")
        age = _age_min(p.get("ts"), now_ts)
        sides = []
        if p.get("plan_up_state") == "WAIT":
            sides.append("LONG")
        if p.get("plan_dn_state") == "WAIT":
            sides.append("SHORT")
        for side in sides:
            c = _slot(tok, tf, side)
            c["engine"] = c["engine"] + ["ichimoku_rsi"]
            c["kind"] = c["kind"] + ["plan"]
            c["plan_score"] = max(c["plan_score"] or 0, p.get("plan_score") or 0)
            c["price"] = c["price"] or p.get("price")
            c["ts"] = max(c["ts"] or 0, p.get("ts") or 0)
            c["context"]["regime"] = p.get("regime") or global_regime
            c["rank_reason"] = p.get("rank_reason")
            # Geometria planu (karta t_9ca05076 §A): poziomy z `plan_log`
            # jada do `candidates.context.plan` — observations NIE czytaja
            # `ichimoku_rsi.sqlite` bezposrednio (DoD jednego wejscia).
            c["context"]["plan"] = plan_geometry(p, side)
            # ts plan_log = czas przebiegu silnika -> interwal silnika
            _mark_stale(c, "ichimoku_rsi", age, PLAN_ENGINE_INTERVAL_MIN)

    # --- 2) flagi bollinger_confirm ---------------------------------------
    for s in bb:
        tok, tf, side = s.get("token"), s.get("tf"), s.get("side")
        age = _age_min(s.get("ts"), now_ts, ms=True)
        c = _slot(tok, tf, side)
        c["engine"] = c["engine"] + ["bollinger_confirm"]
        c["kind"] = c["kind"] + ["bb"]
        c["price"] = c["price"] or s.get("price")
        c["ts"] = max(c["ts"] or 0, (s.get("ts") or 0) // 1000)
        c["context"]["bb_confirmed"] = True
        c["context"]["bb_labels"] = s.get("labels")
        c["context"]["bb_confluence_tfs"] = s.get("confluence_tfs")
        if not c.get("rank_reason"):
            c["rank_reason"] = "BB confirmed (%s)" % ",".join(
                s.get("labels") or [])
        # ts BB = czas zamknietej swiecy -> tolerancja jak w silniku (bary TF)
        interval = bb_bars * _tf_interval(tf, BB_ENGINE_INTERVAL_MIN)
        _mark_stale(c, "bollinger_confirm", age, interval)

    # --- 3a) PLANY Lil Bena (tabela `plans`, stage=3) ----------------------
    # Aktualnosc zrodla lilben = wiek ostatniego przebiegu silnika
    # (baza jest uaktualniana co godzine). Wiek planu (ts = czas ARM) mowi,
    # jak dlugo setup czeka na trigger — nie o aktualnosci danych.
    lb_src_age = _age_min(lb_run_ts, now_ts, ms=True)
    for p in lb_plans:
        tok, tf, side = p.get("token"), p.get("tf"), p.get("side")
        age = _age_min(p.get("ts"), now_ts, ms=True)
        pctx = p.get("ctx") or {}
        c = _slot(tok, tf, side)
        c["engine"] = c["engine"] + ["forward_lilben"]
        # karta t_64b47017: kandydat z planu Lil Bena = kind 'plan'
        c["kind"] = c["kind"] + ["plan"]
        # score silnika 0-100 -> plan_score (ranking: plan_quality 30 pkt)
        c["plan_score"] = max(c["plan_score"] or 0, pctx.get("score") or 0)
        # ts planu = czas ARM w ms -> sekundy (konwencja candidates.ts)
        c["ts"] = max(c["ts"] or 0, (p.get("ts") or 0) // 1000)
        c["context"]["lilben_open"] = False
        c["context"]["lilben_plan"] = True
        c["context"]["lilben_state"] = "plan"
        c["context"]["lilben_stage"] = p.get("stage")
        c["context"]["lilben_score"] = pctx.get("score")
        c["context"]["lilben_rr"] = p.get("rr")
        c["context"]["lilben_rr_ok"] = pctx.get("rr_ok")
        c["context"]["lilben_detector"] = p.get("detector")
        c["context"]["lilben_age_min"] = round(age, 1) if age is not None else None
        c["context"]["lilben_expiry_ms"] = pctx.get("expires_ms")
        # Poziomy planu jada do `context.plan` — observations biora z nich
        # `levels` (paper executor nie czyta lb.sqlite bezposrednio).
        c["context"]["plan"] = lilben_plan_geometry(p)
        if not c.get("rank_reason"):
            c["rank_reason"] = "plan Lil Bena (%s, RR %s, score %s)" % (
                p.get("side"), p.get("rr"), pctx.get("score"))
        _mark_stale(c, "forward_lilben", lb_src_age, LILBEN_ENGINE_INTERVAL_MIN)

    # --- 3b) setupy ARMED Lil Bena — FALLBACK ------------------------------
    # Normalnie plany (3a) sa jedynym zrodlem lilbena. `signals` czytamy tylko
    # wtedy, gdy tabela `plans` jest pusta (silnik w trybie LB_MODE=positions
    # czyli po rollbacku) — inaczej ten sam setup liczylby sie dwa razy
    # i mieszal `kind` (lilben+plan).
    lb_setups_used = [] if lb_plans else lb_setups
    for s in lb_setups_used:
        tok, tf, side = s.get("token"), s.get("tf"), s.get("side")
        age = _age_min(s.get("ts"), now_ts, ms=True)
        c = _slot(tok, tf, side)
        c["engine"] = c["engine"] + ["forward_lilben"]
        c["kind"] = c["kind"] + ["lilben"]
        c["price"] = c["price"] or s.get("proximal")
        c["ts"] = max(c["ts"] or 0, (s.get("ts") or 0) // 1000)
        c["context"]["lilben_armed"] = True
        c["context"]["lilben_state"] = "armed"
        c["context"]["lilben_score"] = s.get("score")
        c["context"]["lilben_reason"] = s.get("reason")
        c["context"]["lilben_expiry_ms"] = s.get("armed_expiry_ms")
        c["context"]["lilben_age_min"] = round(age, 1) if age is not None else None
        if not c.get("rank_reason"):
            c["rank_reason"] = "setup Lil Bena ARMED (%s, score %s)" % (
                s.get("reason") or "?", s.get("score"))
        # zywy setup (read_lilben_setups filtruje wygasle); aktualnosc
        # zrodla = wiek ostatniego przebiegu silnika lilben
        _mark_stale(c, "forward_lilben", lb_src_age, LILBEN_ENGINE_INTERVAL_MIN)

    # --- kontekst per kandydat + braki -------------------------------------
    # D3: poziomy z time_levels (levels.json) — triage czyta, nie liczy.
    tl_levels = read_time_levels(list({c.get("token") for c in cands.values()
                                       if c.get("token")}))
    # CONFLUENCE (karta t_cdce25d6): poziomy-odniesienia w pelni (D/W/M/Q/Y +
    # pivoty) czytamy raz na przebieg — `read_time_levels` daje payload SLIM
    # dla obserwacji, a do etykiety potrzebujemy `atr14_1d`/`open`/`pivots`.
    levels_doc = read_levels()
    axes_map = ctx.get("score_axes")
    if axes_map is None:
        axes_map = read_score_axes(list({c.get("token") for c in cands.values()
                                        if c.get("token")}))
    out = []
    for key in order:
        c = cands[key]
        tok = c["token"]
        c["engine"] = ",".join(sorted(set(c["engine"])))
        c["kind"] = "+".join(sorted(set(c["kind"])))
        c["context"]["regime"] = c["context"].get("regime") or global_regime
        z = z_map.get(tok)
        c["context"]["sector_z"] = z
        if z is None:
            c["missing"].append("sector_z")
        ret = ret_map.get(tok)
        d_oi = oi_map.get(tok)
        c["context"]["oi_aligned"] = _oi_aligned(c["side"], ret, d_oi)
        c["context"]["ret24h_pct"] = ret
        c["context"]["oi_delta_24h"] = d_oi
        if d_oi is None:
            c["missing"].append("oi_delta_24h")
        # --- D5: rotacja sektorowa (zrodlo: /api/v1/rotation, jedno pobranie)
        # `sector_flow` / `rotation_label` w tej samej konwencji co odczyt
        # /api/v1/triage (backend/triageRoutes.js), wiec UI i paper czytaja
        # te sama etykiete niezaleznie od tego, czy przyszla z API czy z bazy.
        sec = sector_of.get(str(tok).upper())
        c["context"]["sector"] = sec
        c["context"]["sector_flow"] = flow_map.get(tok)
        c["context"]["rotation_label"] = flow_map.get(tok)
        c["context"]["flow_z_7d"] = fz7_map.get(tok)
        c["context"]["rs_vs_core_7d"] = rs7_map.get(tok)
        c["context"]["rotation_state"] = st_map.get(tok)
        c["context"]["risk_on_score"] = risk_on_score
        if c["context"]["sector_flow"] is None:
            c["missing"].append("sector_flow")
        # --- D5: funding per token (zrodlo: /hl-funding); bez z-score lokalnie
        c["context"]["funding"] = fund_map.get(tok)
        c["context"]["funding_z"] = None
        if c["context"]["funding"] is None:
            c["missing"].append("funding")
        # zrodla niedostepne w tym przebiegu (rotation/oi_summary/funding)
        # trafiaja do stale_sources kandydata — przebieg konczy sie sukcesem
        if src_stale:
            c["stale_sources"] = c["stale_sources"] + src_stale
        c["context"]["source_ages"] = c["source_ages"]
        smap = c.get("_stale_map") or {}
        c["stale"] = bool(smap) and all(smap.values())
        c["stale_sources"] = sorted(set(c["stale_sources"]))
        c["context"]["stale_sources"] = list(c["stale_sources"])
        c["context"]["fresh_sources"] = sorted(
            [s for s, v in smap.items() if not v])
        c.pop("_stale_map", None)
        # --- D1: dywergencja RSI z ichi-rsi (jedyne zrodlo, t_41159f34)
        # Kandydat dostaje divergence z wlasnego (token, tf) silnika.
        # Brak wiersza = divergence=False + jawny marker w `missing`.
        dv = div_by_tf.get((str(tok).upper(), c["tf"]))
        if dv is None:
            c["context"]["divergence"] = {
                "bycza": False, "niedzwiedzia": False, "kind": None,
                "tf": c["tf"], "source": "brak z ichi-rsi"}
            c["missing"].append("divergence")
        else:
            c["context"]["divergence"] = dv
        # M1 potrzebuje dywergencji na TF WYZSZYM niz TF setupu — dlatego
        # przenosimy CALA mape per-TF dla tokenu (jedno zrodlo: ichi-rsi).
        c["context"]["divergence_by_tf"] = {
            tf_x: d for (tok_x, tf_x), d in div_by_tf.items()
            if tok_x == str(tok).upper()}
        # --- D3: poziomy z time_levels (jedyne zrodlo, t_41159f34)
        # Payload SLIM (dla obserwacji) + ETYKIETA CONFLUENCE (karta t_cdce25d6):
        # `label`/`nearest`/`n_within_0_5atr` dokladamy do TEGO SAMEGO dict-a,
        # wiec obserwacje czytajace `context.levels` nic nie traca.
        lv = tl_levels.get(str(tok).upper())
        if lv is None:
            lv = {"token": str(tok).upper(), "source": "time_levels"}
            c["missing"].append("levels")
        prox = level_proximity(levels_doc, tok, tf=c["tf"])
        lv.update(prox)
        c["context"]["levels"] = lv
        # --- CONFLUENCE: "ekstremum na poziomie" = BB confirmed w oknie +-3 swiec
        # (ten sam TF albo jeden stopien wyzej). Etykieta — zero wplywu na score.
        confl = bb_confluence(bb, tok, c["tf"], c["side"], c["ts"])
        c["context"]["bb_confluence"] = confl
        # --- Osie stanu z /api/v1/score/batch (amendament PM 30.11).
        # trend i flow sa unikalne -> zawsze w kontekscie. extremity zawiera
        # 0.6*%B, ktore mierzy TEZ BB: gdy kandydat ma bb_confluence, extremity
        # nie jest drugim dowodem -> `extremity_redundant`.
        ax = axes_map.get(str(tok).upper()) or {}
        ax_tf = ((ax.get("axes") or {}).get(c["tf"])) or {}
        c["context"]["trend"] = ax_tf.get("trend", ax.get("trend"))
        c["context"]["flow"] = ax_tf.get("flow", ax.get("flow"))
        c["context"]["extremity"] = ax_tf.get("extremity", ax.get("extremity"))
        c["context"]["extremity_tf"] = c["tf"] if ax_tf else None
        c["context"]["axes_source"] = "score/batch" if ax else None
        c["context"]["extremity_redundant"] = bool(confl)
        if not ax:
            c["missing"].append("score_axes")
        # --- D1: RSI(1d) z ichi-rsi (jedyne zrodlo) — wejscie reguly M5.
        # Silnik publikuje rsi_val tylko dla sygnalow, wiec mapa jest czesciowa;
        # brak = M5 nie ma czego oceniac (jawny marker, zero zmyslonych wartosci).
        r1d = rsi_1d.get(str(tok).upper())
        c["context"]["rsi_1d"] = r1d
        if r1d is None:
            c["missing"].append("rsi_1d")
        # divergence trafia tez na wierzch kandydata (informacyjnie) —
        # `score_from_sources` go NIE czyta, wiec nie zmienia score.
        c["divergence"] = bool(dv and (dv.get("bycza") or dv.get("niedzwiedzia")))
        out.append(c)

    stats = {
        "plans": len(plans), "bb": len(bb), "lilben": len(lb_plans),
        "lilben_armed": len(lb_setups_used), "plan_run": plan_run,
        "regime": global_regime, "bb_bars": bb_bars,
        "bb_run_ts": bb_meta.get("ts"), "lilben_run_ts": lb_run_ts,
        "now_ts": now_ts,
        # CONFLUENCE (karta t_cdce25d6) — tylko diagnostyka, zero wplywu na score
        "levels_basis": LEVEL_BASIS,
        "levels_labels": _counter(
            ((c.get("context") or {}).get("levels") or {}).get("label") for c in out),
        "bb_confluence": sum(1 for c in out
                             if (c.get("context") or {}).get("bb_confluence")),
        "extremity_redundant": sum(
            1 for c in out if (c.get("context") or {}).get("extremity_redundant")),
        "plans_with_geometry": sum(
            1 for c in out if has_geometry((c.get("context") or {}).get("plan"))),
    }
    # BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): PO zbudowaniu kandydatow
    # sprawdzamy NAJNOWSZY przebieg zrodla (plan_log MAX(run_id) / plany
    # Lil Bena) — triage mogl wziac wiersz z przebiegu N, ktory silnik w N+1
    # juz odrzucil. Tiery ustawia `apply_plan_freshness` po `assign_tiers`.
    stats["plan_freshness"] = plan_freshness_gate(out, now_ts=now_ts)
    return out, stats
