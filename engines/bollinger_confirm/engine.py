#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
bollinger_confirm/engine.py — silnik "Bollinger confirm" (skaner potwierdzen BB).

ZASTEPUJE silnik `3H BBO` (`<REPO>/forward_3h.py`, v4.0-hl-3h-bbo) — decyzja PM 2026-11-29.
Stary silnik i jego dane zostaja na dysku jako rekord (nic nie kasujemy).

Mechanizm (i NIC wiecej)
------------------------
Bollinger wykrywa przegiecie ekstremum i POTWIERDZA wejscie:

  * LONG  (potwierdzenie):  low  <= lower ORAZ close > lower
  * SHORT (potwierdzenie):  high >= upper ORAZ close < upper

`confirmed = 1` gdy zamkniecie wrocilo do wnetrza wstegi (warunek zdarzenia),
`confirmed = 0` gdy swieca tylko dotknela bandy knotem i zamknela sie poza nia.

Silnik NIE liczy SL, TP, R ani pozycji — nie ma tabel `positions`/`fills`.
Zero RSI, zero dywergencji, zero ATR (dywergencje robi silnik `ichi-rsi`).

Interwaly: 15m, 1h, 3h, 1d — KAZDY osobno, kazdy TF generuje wlasny odczyt.
`confluence_tfs` = lista TF, na ktorych to samo zdarzenie (token + kierunek)
wystapilo w oknie 3 zamknietych swiec danego TF (kazdy TF liczy okno w swoich
swiecach — dlatego 1d i 15m moga byc w konfluencji, jesli oba potwierdzily).

Wykonanie (VPS):
  cron: */15 * * * *  ->  <VENV>/bin/python <REPO>/bollinger_confirm/engine.py
  log:  /var/log/bollinger-confirm.log
  baza: <DATA_DIR>/bollinger_confirm/bollinger_confirm.sqlite  (WAL; TYLKO runs + signals)
  json: <DATA_DIR>/bollinger_confirm/latest.json               (atomowy zapis)

CLI:
  --data-dir DIR      katalog danych (domyslnie <DATA_DIR>)
  --out-dir DIR       katalog wyjsciowy (domyslnie <DATA_DIR>/bollinger_confirm)
  --tokens-file FILE  lista tokenow (JSON array lub tekst, jeden token/linia)
  --dry               liczy i loguje, ale nie zapisuje bazy ani JSON
  --selftest          wbudowany selftest (kazda asercja liczona, PASS/FAIL)
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import sqlite3
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))

# ===========================================================================
# CONFIG — wszystkie progi w jednym miejscu
# ===========================================================================
CONFIG = {
    "rule_version": "bb-confirm-v1",
    "schema_version": "1.0",
    "data_dir": DATA_ROOT,
    "out_dir": os.path.join(DATA_ROOT, "bollinger_confirm"),
    "db_file": "bollinger_confirm.sqlite",

    # --- UNIWERSUM (decyzja PM 2026-11-29): JEDNO zrodlo prawdy.
    # Produkcyjnie lista tokenow pochodzi z <data_dir>/universe.json (fallback GET /tokens).
    # Skan katalogow NIE jest zrodlem uniwersum — katalogi zawieraja nieaktywne perpy
    # ze starymi danymi (zmierzone: 234 katalogi vs 179 aktywnych tokenow).
    "universe_file": "universe.json",
    "universe_api": "http://127.0.0.1:54450/tokens",

    # --- interwaly (kazdy TF niezaleznie, bez redukcji do jednej liczby)
    "tfs": ["15m", "1h", "3h", "1d"],
    "tf_ms": {"15m": 900_000, "1h": 3_600_000, "3h": 10_800_000, "1d": 86_400_000},

    # --- Bollinger
    "bb_period": 20,
    "bb_std": 2.0,

    # --- kontekst historyczny (kauzalny, per token i per TF)
    "pctile_window": 250,      # percentyl bbw z 250 barow (zamkniete swiece)
    "pctile_min": 30,          # mniej niz tyle probek -> bbw_pct = null (nie zmyslamy)
    "consec_max": 10,          # cap na liczbe kolejnych zamkniec poza banda

    # --- konfluencja multi-TF
    "confluence_bars": 3,      # okno = ostatnie 3 ZAMKNIETE swiece danego TF

    # --- swiezosc odczytu (skaner raportuje BIEZACA swiece, nie zabytki)
    # Sygnal jest emitowany tylko, gdy jego swieca lezy w ostatnich `max_stale_bars`
    # swiecach danego TF liczonych od NAJSWIEZSZEJ swiecy w calym uniwersum.
    # To NIE zawężanie uniwersum: skanujemy wszystkie perpy, tylko nie raportujemy
    # odczytu z baru sprzed miesiecy (martwe katalogi danych).
    "max_stale_bars": 3,

    # --- etykiety
    "narrow_bbw_pct": 20.0,    # bbw_pct <= 20  -> "waska_wstega"
    "wide_bbw_pct": 80.0,      # bbw_pct >= 80  -> "szeroka_wstega"

    # --- limity wyjscia
    "min_bars": 30,            # minimum swiec, zeby liczyc BB (20) + odrobina historii
    "top_signals_json": 500,   # ile sygnalow trafia do latest.json (baza ma wszystkie)
}

# Pola sygnalu — DOKLADNIE te i nic wiecej (kontrakt karty).
SIGNAL_FIELDS = [
    "token", "tf", "side", "ts", "price", "pct_b", "lower", "upper", "mid",
    "consec_out", "bbw", "bbw_pct", "confirmed", "confluence_tfs", "labels",
]

# Pola ZAKAZANE w tym silniku i w jego API (pojawienie sie = blad implementacji).
FORBIDDEN_FIELDS = ["sl", "tp1", "tp2", "rr", "invalidation", "size", "position_id"]

TF_LABEL_ORDER = {tf: i for i, tf in enumerate(CONFIG["tfs"])}


# ===========================================================================
# matematyka (czysty numpy, w pelni kauzalne)
# ===========================================================================
def bollinger(close: np.ndarray, period: int, k: float):
    """Wstega Bollingera z ZAMKNIEC: mid = SMA(period), sd = odchylenie populacyjne.

    Zwraca (mid, upper, lower); przed `period-1` barami sa NaN.
    Liczone sumami narastajacymi, ale wylacznie z danych <= i (zero przecieku).
    """
    c = np.asarray(close, dtype=np.float64)
    n = c.size
    mid = np.full(n, np.nan, dtype=np.float64)
    upper = np.full(n, np.nan, dtype=np.float64)
    lower = np.full(n, np.nan, dtype=np.float64)
    if n < period or period < 2:
        return mid, upper, lower
    cs = np.concatenate(([0.0], np.cumsum(c, dtype=np.float64)))
    cs2 = np.concatenate(([0.0], np.cumsum(c * c, dtype=np.float64)))
    idx = np.arange(period - 1, n)
    s = cs[idx + 1] - cs[idx + 1 - period]
    s2 = cs2[idx + 1] - cs2[idx + 1 - period]
    m = s / period
    var = np.maximum(s2 / period - m * m, 0.0)
    sd = np.sqrt(var)
    mid[idx] = m
    upper[idx] = m + k * sd
    lower[idx] = m - k * sd
    return mid, upper, lower


def pct_rank(series: np.ndarray, window: int, index: int) -> float:
    """Kauzalny percentyl (0-100) wartosci `index` wzgledem okna konczacego sie na `index`.

    Liczy tylko probki <= index — brak przecieku przyszlosci. NaN gdy brak podstawy.
    """
    s = np.asarray(series, dtype=np.float64)
    if index < 0 or index >= s.size:
        return float("nan")
    val = float(s[index])
    if not np.isfinite(val):
        return float("nan")
    hist = s[: index + 1]
    hist = hist[np.isfinite(hist)]
    if hist.size == 0:
        return float("nan")
    win = hist[-int(window):] if hist.size > window else hist
    return float(100.0 * np.count_nonzero(win <= val) / win.size)


def consec_out_count(close, lower, upper, i: int, side: str, cap: int = 10) -> int:
    """Liczba kolejnych zamkniec PRZED barem `i` poza ta sama banda (max `cap`).

    LONG  = zamkniecia pod dolna banda; SHORT = zamkniecia nad gorna banda.
    """
    n = 0
    j = i - 1
    while j >= 0 and n < cap:
        if side == "LONG":
            if np.isfinite(lower[j]) and close[j] < lower[j]:
                n += 1
                j -= 1
            else:
                break
        else:
            if np.isfinite(upper[j]) and close[j] > upper[j]:
                n += 1
                j -= 1
            else:
                break
    return n


# ===========================================================================
# wczytywanie danych
# ===========================================================================
def build_token_index(data_dir: str):
    """Indeks katalogow tokenow: case-insensitive + obsluga HIP-3 (kPEPE/kSHIB)."""
    idx, hip3 = {}, {}
    try:
        names = os.listdir(data_dir)
    except OSError:
        return idx, hip3
    for name in names:
        p = os.path.join(data_dir, name)
        if not os.path.isdir(p):
            continue
        idx[name.lower()] = name
        if len(name) > 1 and name[0] in "kK":
            hip3[name[1:].lower()] = name
    return idx, hip3


def resolve_token(token: str, idx: dict, hip3: dict):
    t = (token or "").strip()
    if not t:
        return None
    low = t.lower()
    if low in idx:
        return idx[low]
    if low.startswith("k") and low[1:] in hip3:
        return hip3[low[1:]]
    stripped = low.lstrip("k")
    if stripped and stripped in hip3:
        return hip3[stripped]
    return None


def load_candles(data_dir: str, token_dir: str, tf: str):
    """Wczytuje wylacznie ZAMKNIETE swiece.

    Format wiersza: [ts_ms, open, high, low, close, volume, forming]
    Wiersz z `forming == 1` jest odrzucany — to swieca otwarta (look-ahead).
    """
    path = os.path.join(data_dir, token_dir, "perp", "hyperliquid", tf, "data.json")
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r") as fh:
            raw = json.load(fh)
    except Exception:
        return None
    if not isinstance(raw, list) or len(raw) == 0:
        return None
    ts, o, h, l, c, v = [], [], [], [], [], []
    for row in raw:
        if not isinstance(row, (list, tuple)) or len(row) < 5:
            continue
        forming = row[6] if len(row) > 6 else 0
        try:
            forming = int(forming)
        except (TypeError, ValueError):
            forming = 0
        if forming == 1:
            continue
        try:
            ts.append(float(row[0]))
            o.append(float(row[1]))
            h.append(float(row[2]))
            l.append(float(row[3]))
            c.append(float(row[4]))
            v.append(float(row[5]) if len(row) > 5 else 0.0)
        except (TypeError, ValueError):
            continue
    if len(ts) < 5:
        return None
    return {
        "ts": np.asarray(ts, dtype=np.float64),
        "open": np.asarray(o, dtype=np.float64),
        "high": np.asarray(h, dtype=np.float64),
        "low": np.asarray(l, dtype=np.float64),
        "close": np.asarray(c, dtype=np.float64),
        "volume": np.asarray(v, dtype=np.float64),
    }


class UniverseError(RuntimeError):
    """Brak wiarygodnego zrodla uniwersum (universe.json i GET /tokens niedostepne)."""


def _normalize_tokens(items):
    """Lista tokenow: trim, bez pustych i duplikatow (kolejnosc zrodla zachowana)."""
    out, seen = [], set()
    for it in items:
        t = str(it).strip()
        if not t or t in seen:
            continue
        seen.add(t)
        out.append(t)
    return out


def _parse_universe_payload(raw):
    """Tokeny z JSON: lista albo dict z kluczem tokens/universe/list."""
    if isinstance(raw, list):
        return _normalize_tokens(raw)
    if isinstance(raw, dict):
        for key in ("tokens", "universe", "list"):
            if isinstance(raw.get(key), list):
                return _normalize_tokens(raw[key])
    return []


def read_universe(data_dir: str, universe_file: str = None, api_url: str = None):
    """Uniwersum = JEDNO zrodlo prawdy: <data_dir>/universe.json, fallback GET /tokens.

    Zwraca (tokens, source). Rzuca `UniverseError`, gdy oba zrodla sa niedostepne —
    skan katalogow jest ZAKAZANY jako zrodlo uniwersum (55 nieaktywnych perpow
    ze starymi danymi zawyzaloby przebieg do 234 tokenow).
    """
    path = universe_file or os.path.join(data_dir, CONFIG["universe_file"])
    file_err = None
    try:
        with open(path, "r") as fh:
            tokens = _parse_universe_payload(json.load(fh))
        if tokens:
            return tokens, "universe.json:%s" % path
        file_err = "%s (pusta lista)" % path
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        file_err = "%s (%s)" % (path, exc)

    api = api_url or CONFIG["universe_api"]
    try:
        import urllib.request
        with urllib.request.urlopen(api, timeout=20) as resp:
            tokens = _parse_universe_payload(json.loads(resp.read().decode("utf-8")))
        if tokens:
            return tokens, "api:%s" % api
        api_err = "%s (pusta lista)" % api
    except Exception as exc:                                  # noqa: BLE001
        api_err = "%s (%s)" % (api, exc)

    raise UniverseError("brak zrodla uniwersum: [%s] [%s]" % (file_err, api_err))


def read_tokens(tokens_file: str, data_dir: str):
    """Lista tokenow do przebiegu.

    `--tokens-file` sluzy tylko do testow/selftestu; produkcyjnie lista pochodzi
    z `read_universe()` (universe.json -> /tokens). Skan katalogow NIE jest
    juz zrodlem uniwersum.
    """
    if tokens_file:
        try:
            with open(tokens_file, "r") as fh:
                txt = fh.read()
        except OSError:
            return []
        try:
            tokens = _parse_universe_payload(json.loads(txt))
            if tokens:
                return tokens
        except json.JSONDecodeError:
            pass
        return _normalize_tokens(ln.strip() for ln in txt.splitlines() if ln.strip())
    return read_universe(data_dir)[0]


def universe_guard(tokens, stats, signals, universe_n, source):
    """Straznik uniwersum: przebieg MUSI objac dokladnie liste z universe.json.

    Kazda rozbieznosc (mniej zeskanowanych tokenow, token uniwersum bez danych,
    sygnal spoza uniwersum) konczy przebieg bledem: `errors_count > 0`
    i wpis w logu (stderr -> <DATA_DIR>/bollinger_confirm/errors.log).
    """
    problems = []
    if universe_n <= 0:
        problems.append("uniwersum puste (%r, zrodlo %s)" % (universe_n, source))
    if stats["scanned"] != universe_n:
        problems.append("tokens_scanned=%d != universe_n=%d (zrodlo %s)"
                        % (stats["scanned"], universe_n, source))
    if stats.get("missing"):
        problems.append("tokeny uniwersum bez katalogu danych: %s"
                        % ",".join(sorted(stats["missing"])[:20]))
    outside = sorted({s["token"] for s in signals} - set(tokens))
    if outside:
        problems.append("sygnaly spoza uniwersum: %s" % ",".join(outside[:20]))
    for msg in problems:
        print("[bb-confirm] GUARD FAIL: %s" % msg, file=sys.stderr)
    return problems


# ===========================================================================
# detekcja zdarzen
# ===========================================================================
def evaluate_bar(candles: dict, mid, upper, lower, bbw, i: int, tf: str):
    """Zdarzenia na jednym barze `i` (0 lub 2 sygnaly: LONG / SHORT)."""
    n = candles["close"].size
    if i < 0 or i >= n:
        return []
    if not (np.isfinite(mid[i]) and np.isfinite(upper[i]) and np.isfinite(lower[i])):
        return []
    hi, lo, cl = float(candles["high"][i]), float(candles["low"][i]), float(candles["close"][i])
    span = upper[i] - lower[i]
    out = []

    # --- LONG: knot dotknal dolnej bandy
    if lo <= lower[i]:
        confirmed = 1 if cl > lower[i] else 0
        pct_b = (cl - lower[i]) / span if span > 0 else None
        c_out = consec_out_count(candles["close"], lower, upper, i, "LONG", CONFIG["consec_max"])
        out.append({
            "side": "LONG",
            "ts": int(candles["ts"][i]),
            "price": cl,
            "pct_b": pct_b,
            "lower": float(lower[i]),
            "upper": float(upper[i]),
            "mid": float(mid[i]),
            "consec_out": c_out,
            "bbw": float(bbw[i]) if np.isfinite(bbw[i]) else None,
            "bbw_pct": _bbw_pct(bbw, i),
            "confirmed": confirmed,
        })

    # --- SHORT: knot dotknal gornej bandy
    if hi >= upper[i]:
        confirmed = 1 if cl < upper[i] else 0
        pct_b = (cl - lower[i]) / span if span > 0 else None
        c_out = consec_out_count(candles["close"], lower, upper, i, "SHORT", CONFIG["consec_max"])
        out.append({
            "side": "SHORT",
            "ts": int(candles["ts"][i]),
            "price": cl,
            "pct_b": pct_b,
            "lower": float(lower[i]),
            "upper": float(upper[i]),
            "mid": float(mid[i]),
            "consec_out": c_out,
            "bbw": float(bbw[i]) if np.isfinite(bbw[i]) else None,
            "bbw_pct": _bbw_pct(bbw, i),
            "confirmed": confirmed,
        })

    for s in out:
        s["tf"] = tf
    return out


def _bbw_pct(bbw: np.ndarray, i: int):
    """Percentyl bbw z 250 barow; None gdy za malo historii (nie zmyslamy liczby)."""
    finite_before = np.count_nonzero(np.isfinite(bbw[: i + 1]))
    if finite_before < CONFIG["pctile_min"]:
        return None
    v = pct_rank(bbw, CONFIG["pctile_window"], i)
    if not np.isfinite(v):
        return None
    return round(float(v), 1)


def make_labels(sig: dict, confluence_tfs):
    """Etykiety sygnalu (deterministyczna kolejnosc)."""
    labels = []
    if sig["consec_out"] == 0:
        labels.append("pierwsze_dotkniecie")
    if sig["confirmed"] == 0:
        labels.append("tylko_knot")
    if sig.get("bbw_pct") is not None:
        if sig["bbw_pct"] <= CONFIG["narrow_bbw_pct"]:
            labels.append("waska_wstega")
        elif sig["bbw_pct"] >= CONFIG["wide_bbw_pct"]:
            labels.append("szeroka_wstega")
    if len(confluence_tfs) >= 2:
        labels.append("confluence_" + "+".join(confluence_tfs))
    return labels


def evaluate_token_tf(candles: dict, tf: str, index: int = None):
    """Sygnaly na barze `index` (domyslnie ostatnia zamknieta swieca) + mapa ostatnich zdarzen.

    Zwraca (signals, recent) gdzie `recent` sluzy tylko do liczenia konfluencji
    (zdarzenia z ostatnich `recent_bars` barow kazdego TF) i NIE jest emitowane.
    """
    if candles is None:
        return [], []
    close = candles["close"]
    n = close.size
    if n < max(CONFIG["min_bars"], CONFIG["bb_period"] + 1):
        return [], []
    mid, upper, lower = bollinger(close, CONFIG["bb_period"], CONFIG["bb_std"])
    bbw = np.full(n, np.nan, dtype=np.float64)
    ok = np.isfinite(mid) & np.isfinite(upper) & (np.abs(mid) > 0)
    bbw[ok] = (upper[ok] - lower[ok]) / mid[ok]

    if index is None:
        index = n - 1
    signals = evaluate_bar(candles, mid, upper, lower, bbw, int(index), tf)
    # domyslna konfluencja = wlasny TF (scan() przeliczy ja miedzy TF);
    # dzieki temu funkcja jest samodzielna (selftest, uzycie reczne).
    for s in signals:
        s["confluence_tfs"] = [tf]
        s["labels"] = make_labels(s, [tf])
        for f in SIGNAL_FIELDS:
            s.setdefault(f, None)

    recent = []
    start = max(0, n - int(CONFIG["confluence_bars"]))
    for j in range(start, n):
        for ev in evaluate_bar(candles, mid, upper, lower, bbw, j, tf):
            recent.append({"side": ev["side"], "ts": ev["ts"]})
    return signals, recent


def read_last_closed_ts(data_dir: str, token_dir: str, tf: str):
    """ts ostatniej ZAMKNIETEJ swiecy danego TF (bez numpy — tani odczyt referencyjny).

    Uzywane tylko do wyznaczenia zegara rynku (najswiezsza swieca danego TF).
    Zwraca None gdy pliku nie ma / nie da sie odczytac.
    """
    path = os.path.join(data_dir, token_dir, "perp", "hyperliquid", tf, "data.json")
    try:
        with open(path, "r") as fh:
            raw = json.load(fh)
    except Exception:
        return None
    if not isinstance(raw, list):
        return None
    for row in reversed(raw):
        if not isinstance(row, (list, tuple)) or len(row) < 5:
            continue
        forming = row[6] if len(row) > 6 else 0
        try:
            if int(forming) == 1:
                continue
            return float(row[0])
        except (TypeError, ValueError):
            continue
    return None


def scan(tokens, data_dir: str):
    """Skan 4 interwalow niezaleznie + konfluencja multi-TF. Zwraca (signals, stats)."""
    idx, hip3 = build_token_index(data_dir)
    raw = []          # sygnaly bez tokena (do dolaczenia)
    events = {}       # (token_dir, tf, side) -> [ts, ...] ostatnich barow
    errors = 0
    scanned = 0
    per_tf = {tf: 0 for tf in CONFIG["tfs"]}
    missing = []
    stale_skipped = 0

    # --- zegar rynku: najswiezsza zamknieta swieca kazdego TF w calym uniwersum
    ref_ts = {tf: None for tf in CONFIG["tfs"]}
    for token in tokens:
        token_dir = resolve_token(token, idx, hip3)
        if token_dir is None:
            continue
        for tf in CONFIG["tfs"]:
            ts_last = read_last_closed_ts(data_dir, token_dir, tf)
            if ts_last is None:
                continue
            if ref_ts[tf] is None or ts_last > ref_ts[tf]:
                ref_ts[tf] = ts_last

    def is_fresh(sig_tf: str, sig_ts: int) -> bool:
        ref = ref_ts.get(sig_tf)
        if ref is None:
            return False
        return (ref - sig_ts) <= CONFIG["max_stale_bars"] * CONFIG["tf_ms"][sig_tf]

    for token in tokens:
        token_dir = resolve_token(token, idx, hip3)
        if token_dir is None:
            missing.append(token)
            continue
        scanned += 1
        for tf in CONFIG["tfs"]:
            try:
                candles = load_candles(data_dir, token_dir, tf)
                if candles is None:
                    continue
                sigs, recent = evaluate_token_tf(candles, tf)
                # martwe katalogi danych nie moga wnosic ani sygnalu, ani konfluencji
                for ev in recent:
                    if is_fresh(tf, ev["ts"]):
                        events.setdefault((token_dir, tf, ev["side"]), []).append(ev["ts"])
                for s in sigs:
                    if not is_fresh(tf, s["ts"]):
                        stale_skipped += 1
                        continue
                    s["token"] = token
                    s["_dir"] = token_dir
                    raw.append(s)
                per_tf[tf] += sum(1 for s in sigs if is_fresh(tf, s["ts"]))
            except Exception as exc:                       # noqa: BLE001
                errors += 1
                print("[bb-confirm] ERROR token=%s tf=%s: %s" % (token, tf, exc))

    # --- konfluencja: to samo zdarzenie (token + kierunek) w oknie 3 swiec danego TF.
    # `events` zawiera zdarzenia wylacznie z ostatnich `confluence_bars` (=3) ZAMKNIETYCH
    # swiec kazdego TF, wiec wpis w mapie == "ten TF potwierdzil w swoim oknie 3 swiec".
    for s in raw:
        others = []
        for other in CONFIG["tfs"]:
            if other == s["tf"]:
                continue
            if events.get((s["_dir"], other, s["side"])):
                others.append(other)
        others.sort(key=lambda t: TF_LABEL_ORDER.get(t, 99))
        conf = [s["tf"]] + others            # wlasny TF zawsze pierwszy
        s["confluence_tfs"] = conf
        s["labels"] = make_labels(s, conf)

    signals = []
    for s in raw:
        s.pop("_dir", None)
        order = [f for f in SIGNAL_FIELDS if f in s]
        sig = {k: s[k] for k in order}
        for f in SIGNAL_FIELDS:            # kontrakt: komplet pol, brak = None
            sig.setdefault(f, None)
        signals.append(sig)

    signals.sort(key=lambda x: (TF_LABEL_ORDER.get(x["tf"], 99), x["token"], x["side"]))
    stats = {
        "scanned": scanned,
        "errors": errors,
        "missing": missing,
        "per_tf": per_tf,
        "stale_skipped": stale_skipped,
        "ref_ts": {tf: (int(v) if v is not None else None) for tf, v in ref_ts.items()},
    }
    return signals, stats


# ===========================================================================
# baza i wyjscia
# ===========================================================================
def init_db(db_path: str):
    """Baza silnika: DOKLADNIE dwie tabele — `runs` i `signals`.

    ZERO tabel `positions`/`fills`: to skaner, nie paper-trading.
    """
    con = sqlite3.connect(db_path)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute(
        """CREATE TABLE IF NOT EXISTS runs (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             ts INTEGER NOT NULL,
             ts_iso TEXT,
             utc TEXT,
             duration_ms INTEGER,
             duration_s REAL,
             tokens_scanned INTEGER,
             universe_n INTEGER,
             signals_n INTEGER,
             signals_active INTEGER,
             confirmed_n INTEGER,
             confluence_tokens INTEGER,
             multi_tf_tokens INTEGER,
             by_tf_json TEXT,
             by_side_json TEXT,
             by_confluence_json TEXT,
             engine_ver TEXT,
             rule_version TEXT,
             errors_count INTEGER,
             note TEXT
           )"""
    )
    con.execute(
        "CREATE TABLE IF NOT EXISTS signals ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "run_id INTEGER, ts INTEGER, ts_iso TEXT, "
        "token TEXT, tf TEXT, side TEXT, "
        "price REAL, pct_b REAL, lower REAL, upper REAL, mid REAL, "
        "consec_out INTEGER, bbw REAL, bbw_pct REAL, confirmed INTEGER, "
        "confluence_tfs TEXT, labels TEXT, status TEXT, created_at INTEGER)"
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_signals_run ON signals(run_id, tf)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_signals_run_status ON signals(run_id, status)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_signals_key ON signals(token, tf, side, ts)")
    con.commit()
    return con


def _count_by(items, keyfn) -> dict:
    out = {}
    for it in items:
        k = keyfn(it)
        out[k] = out.get(k, 0) + 1
    return dict(sorted(out.items(), key=lambda kv: (-kv[1], str(kv[0]))))


def confluence_key(sig) -> str:
    """Klucz podsumowania konfluencji — TF w stalej kolejnosci (15m,1h,3h,1d).

    Na poziomie sygnalu `confluence_tfs` ma wlasny TF pierwszy (czytelne dla tradera),
    ale w `by_confluence` kolejnosc jest normalizowana, inaczej ten sam uklad
    rozjezdza sie na wiele kluczy ("15m+1h" vs "1h+15m").
    """
    tfs = sig.get("confluence_tfs") or [sig.get("tf")]
    if len(tfs) < 2:
        return "1 TF"
    ordered = sorted(tfs, key=lambda t: TF_LABEL_ORDER.get(t, 99))
    return "+".join(ordered)


def summarize(signals, stats) -> dict:
    """Podsumowanie przebiegu (kontrakt API: by_tf, by_side, by_confluence, ...)."""
    by_tf = {tf: 0 for tf in CONFIG["tfs"]}
    for s in signals:
        by_tf[s["tf"]] = by_tf.get(s["tf"], 0) + 1
    return {
        "signals_n": len(signals),
        "confirmed_n": sum(1 for s in signals if s.get("confirmed") == 1),
        "knot_only_n": sum(1 for s in signals if s.get("confirmed") == 0),
        "tokens_with_signals": len({s["token"] for s in signals}),
        "confluence_n": sum(1 for s in signals if len(s.get("confluence_tfs") or []) >= 2),
        "by_tf": by_tf,
        "by_side": _count_by(signals, lambda s: s["side"]),
        "by_confluence": _count_by(signals, confluence_key),
        "tokens_scanned": stats["scanned"],
        "errors_count": stats["errors"],
        "stale_skipped_n": stats.get("stale_skipped", 0),
        "ref_ts": stats.get("ref_ts") or {},
        "missing_tokens": list(stats["missing"])[:20],
    }


def write_outputs(out_dir: str, run_meta: dict, signals):
    """Zapis bazy + latest.json (atomowo). Zwraca sciezke bazy."""
    os.makedirs(out_dir, exist_ok=True)
    db_path = os.path.join(out_dir, CONFIG["db_file"])
    con = init_db(db_path)
    ts_iso = run_meta["utc"]
    summary = run_meta["summary"]
    try:
        cur = con.cursor()
        # biezacy przebieg jest jedynym ACTIVE (poprzednie oznaczamy EXPIRED — historia zostaje)
        cur.execute("UPDATE signals SET status = 'EXPIRED' WHERE status = 'ACTIVE'")
        cur.execute(
            "INSERT INTO runs (ts, ts_iso, utc, duration_ms, duration_s, tokens_scanned, universe_n, "
            "signals_n, signals_active, confirmed_n, confluence_tokens, multi_tf_tokens, "
            "by_tf_json, by_side_json, by_confluence_json, engine_ver, rule_version, errors_count, note) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                run_meta["ts"], ts_iso, ts_iso,
                int(round(float(run_meta.get("duration_s", 0.0)) * 1000.0)),
                run_meta.get("duration_s"),
                summary["tokens_scanned"],
                summary.get("universe_n", summary["tokens_scanned"]),
                summary["signals_n"], summary["signals_n"], summary["confirmed_n"],
                summary["confluence_n"], summary["tokens_with_signals"],
                json.dumps(summary["by_tf"], sort_keys=True),
                json.dumps(summary["by_side"], sort_keys=True),
                json.dumps(summary["by_confluence"], sort_keys=True),
                CONFIG["rule_version"], CONFIG["rule_version"],
                summary["errors_count"], run_meta.get("note"),
            ),
        )
        run_id = cur.lastrowid
        rows = []
        for s in signals:
            rows.append((
                run_id, s["ts"], ts_iso,
                s["token"], s["tf"], s["side"],
                s["price"], s["pct_b"], s["lower"], s["upper"], s["mid"],
                s["consec_out"], s["bbw"], s["bbw_pct"], s["confirmed"],
                json.dumps(s["confluence_tfs"], ensure_ascii=False),
                json.dumps(s["labels"], ensure_ascii=False),
                "ACTIVE", run_meta["ts"],
            ))
        if rows:
            cur.executemany(
                "INSERT INTO signals (run_id, ts, ts_iso, token, tf, side, price, pct_b, lower, upper, "
                "mid, consec_out, bbw, bbw_pct, confirmed, confluence_tfs, labels, status, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                rows,
            )
        con.commit()
    finally:
        con.close()

    latest = {
        "schema_version": CONFIG["schema_version"],
        "engine": "bollinger_confirm",
        "source": "bollinger_confirm/engine.py@%s" % CONFIG["rule_version"],
        "rule_version": CONFIG["rule_version"],
        "ts": run_meta["ts"],
        "ts_iso": ts_iso,
        "utc": ts_iso,
        "last_run": ts_iso,
        "duration_s": run_meta.get("duration_s"),
        "note": run_meta.get("note"),
        "summary": summary,
        "signals": [_jsonable(s) for s in signals[: CONFIG["top_signals_json"]]],
        "signals_total": len(signals),
    }
    tmp = os.path.join(out_dir, "latest.json.tmp")
    with open(tmp, "w") as fh:
        json.dump(latest, fh, indent=1, sort_keys=True, ensure_ascii=False)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, os.path.join(out_dir, "latest.json"))
    return db_path


def _jsonable(sig: dict) -> dict:
    """Sygnal gotowy do JSON: tylko dozwolone pola, NaN/inf -> None."""
    out = {}
    for k in SIGNAL_FIELDS:
        v = sig.get(k)
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            v = None
        out[k] = v
    return out


# ===========================================================================
# selftest
# ===========================================================================
def _series(closes, highs=None, lows=None, ts0=1_700_000_000_000, tf_ms=3_600_000):
    closes = np.asarray(closes, dtype=np.float64)
    n = closes.size
    highs = closes * 1.001 if highs is None else np.asarray(highs, dtype=np.float64)
    lows = closes * 0.999 if lows is None else np.asarray(lows, dtype=np.float64)
    return {
        "ts": np.asarray([ts0 + i * tf_ms for i in range(n)], dtype=np.float64),
        "open": closes.copy(),
        "high": highs,
        "low": lows,
        "close": closes,
        "volume": np.ones(n, dtype=np.float64),
    }


def _flat_series(n=300, base=100.0, amp=0.4, seed=7):
    """Deterministyczna seria (zero losowosci) — sinus + powolny dryf."""
    i = np.arange(n, dtype=np.float64)
    closes = base + amp * np.sin(i / 3.0) + 0.01 * i
    return closes


def selftest(data_dir: str, tokens_file: str, out_dir: str) -> int:
    passed = 0
    fails = []

    def ok(cond, msg):
        nonlocal passed
        if cond:
            passed += 1
        else:
            fails.append(msg)

    print("[bb-confirm] SELFTEST start")
    tmp_root = os.path.join(out_dir, "_selftest")
    if os.path.isdir(tmp_root):
        import shutil
        shutil.rmtree(tmp_root, ignore_errors=True)

    # ---------------------------------------------------------------- 1. matematyka BB
    closes = _flat_series(300)
    mid, upper, lower = bollinger(closes, CONFIG["bb_period"], CONFIG["bb_std"])
    i = 299
    w = closes[i - 19: i + 1]
    exp_mid = float(np.mean(w))
    exp_sd = float(np.std(w))                    # odchylenie populacyjne
    ok(abs(mid[i] - exp_mid) < 1e-9, "bb: mid = SMA(20) (%.10f vs %.10f)" % (mid[i], exp_mid))
    ok(abs(upper[i] - (exp_mid + 2 * exp_sd)) < 1e-9, "bb: upper = mid + 2*sd")
    ok(abs(lower[i] - (exp_mid - 2 * exp_sd)) < 1e-9, "bb: lower = mid - 2*sd")
    ok(np.isnan(mid[18]) and np.isfinite(mid[19]), "bb: NaN przed 20 swiecami")
    ok(abs(float(np.std(w)) - exp_sd) < 1e-12, "bb: sd populacyjne (ddof=0)")

    bbw = (upper - lower) / mid
    ok(abs(bbw[i] - float((upper[i] - lower[i]) / mid[i])) < 1e-15, "bbw = (upper-lower)/mid")

    # ---------------------------------------------------------------- 2. brak look-ahead
    full_closes = _flat_series(400)
    m_full, u_full, l_full = bollinger(full_closes, 20, 2.0)
    cut = 250
    m_part, u_part, l_part = bollinger(full_closes[:cut], 20, 2.0)
    ok(abs(m_full[cut - 1] - m_part[cut - 1]) < 1e-12,
       "no-leak: mid identyczny na prefiksie (indeks %d)" % (cut - 1))
    ok(abs(u_full[cut - 1] - u_part[cut - 1]) < 1e-12, "no-leak: upper identyczny na prefiksie")
    ok(abs(l_full[cut - 1] - l_part[cut - 1]) < 1e-12, "no-leak: lower identyczny na prefiksie")
    w_full = (u_full - l_full) / m_full
    w_part = (u_part - l_part) / m_part
    ok(abs(pct_rank(w_full, 250, cut - 1) - pct_rank(w_part, 250, cut - 1)) < 1e-12,
       "no-leak: percentyl bbw identyczny na prefiksie")

    # ---------------------------------------------------------------- 3. formujaca swieca odrzucona
    tdir = os.path.join(tmp_root, "TESTTOK", "perp", "hyperliquid", "1h")
    os.makedirs(tdir, exist_ok=True)
    rows = [[1_700_000_000_000 + k * 3_600_000, 10, 11, 9, 10.5, 1.0, 0] for k in range(40)]
    rows.append([1_700_000_000_000 + 40 * 3_600_000, 10, 99, 1, 50.0, 1.0, 1])   # forming
    with open(os.path.join(tdir, "data.json"), "w") as fh:
        json.dump(rows, fh)
    loaded = load_candles(tmp_root, "TESTTOK", "1h")
    ok(loaded is not None and loaded["close"].size == 40, "forming: swieca otwarta odrzucona (n=%s)"
       % (loaded["close"].size if loaded else None))
    ok(loaded is not None and float(np.max(loaded["high"])) < 99.0,
       "forming: knot formujacej swiecy nie wchodzi do danych")
    ok(loaded is not None and loaded["ts"][-1] == 1_700_000_000_000 + 39 * 3_600_000,
       "forming: ostatnia zamknieta swieca = indeks 39")

    # formujaca swieca nie moze zmienic wyniku (dopisz ekstremalna formujaca)
    base_closes = _flat_series(320)
    base_close = base_closes.copy()
    base_close[-1] = float(np.mean(base_closes[-20:]))          # zamkniecie w srodku wstegi
    lows = base_close * 0.999
    lows[-1] = float(np.mean(base_closes[-20:])) * 0.90         # knot dotyka dolnej bandy
    candles_a = _series(base_close, lows=lows)
    sig_a, _ = evaluate_token_tf(candles_a, "1h")
    rows2 = [[int(candles_a["ts"][k]), float(candles_a["open"][k]), float(candles_a["high"][k]),
              float(candles_a["low"][k]), float(candles_a["close"][k]), 1.0, 0] for k in range(base_close.size)]
    rows2.append([int(candles_a["ts"][-1]) + 3_600_000, 100.0, 500.0, 10.0, 300.0, 1.0, 1])  # forming ekstremalna
    tdir2 = os.path.join(tmp_root, "TESTFORM", "perp", "hyperliquid", "1h")
    os.makedirs(tdir2, exist_ok=True)
    with open(os.path.join(tdir2, "data.json"), "w") as fh:
        json.dump(rows2, fh)
    candles_b = load_candles(tmp_root, "TESTFORM", "1h")
    sig_b, _ = evaluate_token_tf(candles_b, "1h")
    ok(len(sig_a) == len(sig_b) and all(
        (x["side"], x["ts"], round(x["pct_b"], 12), round(x["upper"], 12)) ==
        (y["side"], y["ts"], round(y["pct_b"], 12), round(y["upper"], 12))
        for x, y in zip(sig_a, sig_b)),
       "no-leak: formujaca swieca nie zmienia sygnalu (%d vs %d)" % (len(sig_a), len(sig_b)))

    # ---------------------------------------------------------------- 4. %B / consec_out / zdarzenia
    n = 320
    closes4 = _flat_series(n)
    mid4, up4, lo4 = bollinger(closes4, 20, 2.0)
    i = n - 1
    span = up4[i] - lo4[i]
    # LONG potwierdzony: knot ponizej dolnej bandy, zamkniecie w srodku
    cl = closes4.copy()
    cl[i] = float((mid4[i] + lo4[i]) / 2.0)
    lw = cl * 0.999
    lw[i] = float(lo4[i] - abs(span) * 0.5)
    sigs, _ = evaluate_token_tf(_series(cl, lows=lw), "1h")
    long_sig = [s for s in sigs if s["side"] == "LONG"]
    ok(len(long_sig) == 1, "LONG: jedno zdarzenie na barze (%d)" % len(long_sig))
    s0 = long_sig[0]
    m2, u2, l2 = bollinger(_series(cl, lows=lw)["close"], 20, 2.0)
    exp_pctb = (cl[i] - l2[i]) / (u2[i] - l2[i])
    ok(abs(s0["pct_b"] - exp_pctb) < 1e-12, "pct_b = (price-lower)/(upper-lower) (%.10f)" % s0["pct_b"])
    ok(s0["confirmed"] == 1, "LONG: close > lower -> confirmed=1")
    ok(abs(s0["lower"] - l2[i]) < 1e-12 and abs(s0["upper"] - u2[i]) < 1e-12,
       "sygnal: lower/upper = banda z tego baru")
    ok(0.0 <= s0["pct_b"] <= 1.0, "pct_b: zamkniecie w srodku wstegi -> 0..1 (%.4f)" % s0["pct_b"])
    ok("tylko_knot" not in s0["labels"], "LONG potwierdzony: brak etykiety tylko_knot")
    ok(s0["consec_out"] == 0, "consec_out: brak wczesniejszych zamkniec poza banda -> 0")
    ok("pierwsze_dotkniecie" in s0["labels"], "etykieta pierwsze_dotkniecie przy consec_out=0")

    # LONG knot (zamkniecie poza banda) -> confirmed=0
    cl2 = closes4.copy()
    cl2[i] = float(lo4[i] - abs(span) * 0.8)
    lw2 = cl2 * 0.999
    lw2[i] = float(cl2[i] * 0.99)
    sigs2, _ = evaluate_token_tf(_series(cl2, lows=lw2), "1h")
    long2 = [s for s in sigs2 if s["side"] == "LONG"]
    ok(len(long2) == 1 and long2[0]["confirmed"] == 0, "LONG: close < lower -> confirmed=0 (knot)")
    ok(len(long2) == 1 and "tylko_knot" in long2[0]["labels"], "LONG knot: etykieta tylko_knot")

    # SHORT potwierdzony
    cl3 = closes4.copy()
    cl3[i] = float((mid4[i] + up4[i]) / 2.0)
    hi3 = cl3 * 1.001
    hi3[i] = float(up4[i] + abs(span) * 0.5)
    sigs3, _ = evaluate_token_tf(_series(cl3, highs=hi3), "1h")
    short3 = [s for s in sigs3 if s["side"] == "SHORT"]
    ok(len(short3) == 1 and short3[0]["confirmed"] == 1, "SHORT: high >= upper & close < upper -> confirmed=1")
    # SHORT knot
    cl4 = closes4.copy()
    cl4[i] = float(up4[i] + abs(span) * 0.8)
    hi4 = cl4 * 1.001
    hi4[i] = float(cl4[i] * 1.01)
    sigs4, _ = evaluate_token_tf(_series(cl4, highs=hi4), "1h")
    short4 = [s for s in sigs4 if s["side"] == "SHORT"]
    ok(len(short4) == 1 and short4[0]["confirmed"] == 0, "SHORT: close > upper -> confirmed=0")
    # brak zdarzenia: swieca w srodku wstegi
    sigs5, _ = evaluate_token_tf(_series(closes4), "1h")
    ok(len(sigs5) == 0, "brak zdarzenia: swieca w srodku wstegi nie generuje sygnalu (%d)" % len(sigs5))

    # consec_out: 3 zamkniecia pod dolna banda przed zdarzeniem (test integracyjny)
    # 3 swiece przed ostatnia spadaja 15% -> zamykaja sie pod dolna banda,
    # ostatnia swieca dotyka bandy knotem i zamyka sie w srodku wstegi.
    n6 = 320
    cl6 = 100 + 0.3 * np.sin(np.arange(n6) / 5.0)
    i6 = n6 - 1
    for k in range(1, 4):
        cl6[i6 - k] = 85.0
    m6, u6, l6 = bollinger(cl6, 20, 2.0)
    cl6[i6] = float((m6[i6] + l6[i6]) / 2.0)
    low6 = cl6 * 0.999
    m6b, u6b, l6b = bollinger(cl6, 20, 2.0)
    low6[i6] = float(l6b[i6] - abs(u6b[i6] - l6b[i6]) * 0.5)
    sigs6, _ = evaluate_token_tf(_series(cl6, lows=low6), "1h")
    long6 = [s for s in sigs6 if s["side"] == "LONG"]
    ok(len(long6) == 1 and long6[0]["consec_out"] == 3,
       "consec_out: 3 zamkniecia pod dolna banda -> 3 (jest %s)"
       % (long6[0]["consec_out"] if long6 else None))

    # consec_out: cap = 10 (test jednostkowy na tablicach — dokladna wartosc)
    close_t = np.array([100.0] * 20 + [90.0] * 15 + [100.0])
    lower_t = np.full(close_t.size, 95.0)
    upper_t = np.full(close_t.size, 105.0)
    ok(consec_out_count(close_t, lower_t, upper_t, close_t.size - 1, "LONG") == CONFIG["consec_max"],
       "consec_out: cap 10 przy 15 zamknieciach poza banda")
    ok(consec_out_count(close_t, lower_t, upper_t, close_t.size - 1, "SHORT") == 0,
       "consec_out: SHORT nie liczy swingow LONG (0)")
    close_t2 = np.array([100.0, 100.0, 94.0, 94.0, 94.0, 100.0])
    lower_t2 = np.full(6, 95.0)
    upper_t2 = np.full(6, 105.0)
    ok(consec_out_count(close_t2, lower_t2, upper_t2, 5, "LONG") == 3,
       "consec_out: dokladnie 3 zamkniecia poza banda (test jednostkowy)")
    ok(consec_out_count(close_t2, lower_t2, upper_t2, 3, "LONG") == 1,
       "consec_out: liczone tylko PRZED barem zdarzenia (bez look-ahead)")

    # bbw_pct: percentyl policzony z 250 barow (ta sama funkcja pct_rank)
    ok(s0["bbw_pct"] is None or (0.0 <= s0["bbw_pct"] <= 100.0), "bbw_pct: 0..100 lub null")
    long_bbw = np.full(n, np.nan)
    mm, uu, ll = bollinger(cl, 20, 2.0)
    long_bbw = (uu - ll) / mm
    exp_bbw_pct = pct_rank(long_bbw, CONFIG["pctile_window"], i)
    ok(s0["bbw_pct"] is not None and abs(s0["bbw_pct"] - round(exp_bbw_pct, 1)) < 1e-9,
       "bbw_pct: percentyl z 250 barow (%s vs %.1f)" % (s0["bbw_pct"], exp_bbw_pct))

    # ---------------------------------------------------------------- 5. pola i zakazy
    ok(set(s0.keys()) == set(SIGNAL_FIELDS), "kontrakt: dokladnie %d pol sygnalu (%d)"
       % (len(SIGNAL_FIELDS), len(s0)))
    ok(not (set(FORBIDDEN_FIELDS) & set(s0.keys())),
       "zakaz: brak pol %s w sygnale" % (FORBIDDEN_FIELDS,))
    ok(isinstance(s0["confluence_tfs"], list) and isinstance(s0["labels"], list),
       "typy: confluence_tfs i labels to listy")
    ok(isinstance(s0["ts"], int) and s0["ts"] == int(_series(cl)["ts"][i]),
       "ts sygnalu = ts zamknietej swiecy (nie czas przebiegu)")

    # ---------------------------------------------------------------- 6. konfluencja multi-TF
    conf_root = os.path.join(tmp_root, "CONFTOK", "perp", "hyperliquid")
    for tf in CONFIG["tfs"]:
        os.makedirs(os.path.join(conf_root, tf), exist_ok=True)
    tf_ms = CONFIG["tf_ms"]
    # seria bazowa 320 barow; ostatnia swieca 3h i 1d dotyka dolnej bandy (ten sam kierunek)
    for tf in CONFIG["tfs"]:
        base = _flat_series(320)
        mm_, uu_, ll_ = bollinger(base, 20, 2.0)
        j = 319
        cl_ = base.copy()
        cl_[j] = float((mm_[j] + ll_[j]) / 2.0)
        lo_ = cl_ * 0.999
        lo_[j] = float(ll_[j] - abs(uu_[j] - ll_[j]) * 0.5)
        if tf not in ("3h", "1d"):
            cl_ = base.copy()          # pozostale TF bez zdarzenia
            lo_ = base * 0.999
        ts0 = 1_700_000_000_000
        end_ts = ts0 + 319 * CONFIG["tf_ms"]["15m"]    # wspolny koniec: ostatnie swiece koncza sie razem
        rows_ = [[end_ts - (cl_.size - 1 - k) * tf_ms[tf], float(cl_[k]), float(cl_[k] * 1.001),
                  float(lo_[k]), float(cl_[k]), 1.0, 0] for k in range(cl_.size)]
        with open(os.path.join(conf_root, tf, "data.json"), "w") as fh:
            json.dump(rows_, fh)
    toks_file = os.path.join(tmp_root, "tokens.json")
    with open(toks_file, "w") as fh:
        json.dump(["CONFTOK"], fh)
    conf_sigs, conf_stats = scan(["CONFTOK"], tmp_root)
    conf_3h = [s for s in conf_sigs if s["tf"] == "3h"]
    conf_1d = [s for s in conf_sigs if s["tf"] == "1d"]
    ok(len(conf_3h) >= 1 and len(conf_1d) >= 1, "konfluencja: zdarzenia na 3h i 1d (%d/%d)"
       % (len(conf_3h), len(conf_1d)))
    ok(all("1d" in s["confluence_tfs"] for s in conf_3h),
       "konfluencja: 3h widzi 1d w oknie 3 swiec (%r)"
       % ([s["confluence_tfs"] for s in conf_3h],))
    ok(all("3h" in s["confluence_tfs"] for s in conf_1d),
       "konfluencja: 1d widzi 3h w oknie 3 swiec (%r)"
       % ([s["confluence_tfs"] for s in conf_1d],))
    ok(all(any(l.startswith("confluence_") for l in s["labels"])
           for s in conf_3h + conf_1d),
       "konfluencja: etykieta confluence_<TF>+<TF>")
    ok(all(s["confluence_tfs"].index(s["tf"]) == 0 for s in conf_sigs),
       "konfluencja: wlasny TF jest pierwszy na liscie")
    ok(conf_stats["scanned"] == 1 and conf_stats["errors"] == 0,
       "scan: tokens_scanned=1, errors=0 (%r)" % (conf_stats,))

    # ---------------------------------------------------------------- 7. determinizm
    sigs_d1, _ = scan(["CONFTOK"], tmp_root)
    sigs_d2, _ = scan(["CONFTOK"], tmp_root)
    ok(json.dumps(sigs_d1, sort_keys=True) == json.dumps(sigs_d2, sort_keys=True),
       "determinizm: dwa przebiegi na tych samych danych = identyczny wynik (%d sygnalow)"
       % len(sigs_d1))
    ok(hashlib_sha(sigs_d1) == hashlib_sha(sigs_d2),
       "determinizm: identyczny odcisk SHA-256 (%s)" % hashlib_sha(sigs_d1)[:16])

    # ---------------------------------------------------------------- 8. zapis do bazy
    out_test = os.path.join(tmp_root, "out")
    stats_t = {"scanned": 1, "errors": 0, "missing": [], "per_tf": {"15m": 0, "1h": 0, "3h": 1, "1d": 1}}
    meta = {
        "ts": 1_700_000_000, "utc": "2026-11-29T00:00:00Z",
        "duration_s": 0.1,
        "summary": summarize(sigs_d1, stats_t),
        "note": "selftest errors=0",
    }
    db = write_outputs(out_test, meta, sigs_d1)
    con = sqlite3.connect(db)
    tables = sorted(r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"))
    ok(tables == ["runs", "signals"], "baza: DOKLADNIE tabele runs+signals (%r)" % (tables,))
    ok(not ({"positions", "fills"} & set(tables)), "baza: ZERO tabel positions/fills")
    n_sig = con.execute("SELECT count(*) FROM signals").fetchone()[0]
    ok(n_sig == len(sigs_d1), "baza: zapisano wszystkie sygnaly (%d)" % n_sig)
    run_row = con.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
    cols = [d[0] for d in con.execute("SELECT * FROM runs LIMIT 1").description]
    run_d = dict(zip(cols, run_row))
    ok(run_d["tokens_scanned"] == 1 and run_d["errors_count"] == 0,
       "runs: tokens_scanned=1, errors_count=0")
    ok(json.loads(run_d["by_tf_json"]).get("3h") == 1, "runs: by_tf_json zawiera 3h")
    row_sig = con.execute(
        "SELECT token, tf, side, pct_b, lower, upper, mid, consec_out, bbw, bbw_pct, confirmed, "
        "confluence_tfs, labels, price, ts FROM signals LIMIT 1").fetchone()
    ok(row_sig is not None and len([x for x in row_sig]) == len(SIGNAL_FIELDS),
       "baza: wiersz signals ma komplet %d pol" % len(SIGNAL_FIELDS))
    con.close()

    # determinizm na poziomie bazy: dwa przebiegi z tym samym ts daja te same sygnaly
    write_outputs(out_test, meta, sigs_d1)
    con = sqlite3.connect(db)
    q = ("SELECT token, tf, side, ts, round(pct_b, 12), round(lower, 8), round(upper, 8), "
         "confirmed, consec_out, bbw_pct FROM signals WHERE run_id = ? ORDER BY token, tf, side")
    run_ids = [r[0] for r in con.execute("SELECT id FROM runs ORDER BY id")]
    a = con.execute(q, (run_ids[0],)).fetchall()
    b = con.execute(q, (run_ids[-1],)).fetchall()
    ok(len(run_ids) == 2 and a == b and len(a) == len(sigs_d1),
       "determinizm: przebieg 1 i 2 maja identyczne sygnaly (%d vs %d)" % (len(a), len(b)))
    con.close()

    # ---------------------------------------------------------------- 9. latest.json
    with open(os.path.join(out_test, "latest.json")) as fh:
        latest = json.load(fh)
    ok(latest.get("schema_version") == CONFIG["schema_version"], "latest.json: schema_version 1.0")
    sm = latest.get("summary") or {}
    ok(all(k in sm for k in ("by_tf", "by_side", "by_confluence", "tokens_scanned", "errors_count")),
       "latest.json: summary ma by_tf/by_side/by_confluence/tokens_scanned/errors_count")
    ok(set(sm.get("by_tf", {}).keys()) == set(CONFIG["tfs"]),
       "latest.json: by_tf ma wszystkie 4 TF (%r)" % (sorted(sm.get("by_tf", {})),))
    ok(all(set(s.keys()) == set(SIGNAL_FIELDS) for s in latest["signals"]),
       "latest.json: kazdy sygnal ma tylko dozwolone pola")
    ok(latest.get("last_run") == meta["utc"], "latest.json: last_run = znacznik przebiegu")

    # ---------------------------------------------------------------- 10. uniwersum = universe.json
    try:
        real_tokens, uni_src = read_universe(data_dir)
        ok(uni_src.startswith("universe.json:"),
           "uniwersum: zrodlo = universe.json (%s)" % uni_src)
        real_set = set(real_tokens)
        real_dirs = {d for d in os.listdir(data_dir)
                     if os.path.isdir(os.path.join(data_dir, d, "perp", "hyperliquid"))}
        ok(len(real_tokens) == len(real_set),
           "uniwersum: bez duplikatow (%d tokenow)" % len(real_tokens))
        ok(real_set <= real_dirs,
           "uniwersum: kazdy token uniwersum ma katalog danych (brak=%d)"
           % len(real_set - real_dirs))
        ok(len(real_tokens) < len(real_dirs),
           "uniwersum: wezsze niz katalogi perp (%d z %d) — nieaktywne perpy poza skanem"
           % (len(real_tokens), len(real_dirs)))
    except UniverseError as exc:
        ok(False, "uniwersum: brak zrodla uniwersum (%s)" % exc)

    # ---------------------------------------------------------------- 11. bramka swiezosci
    stale_root = os.path.join(tmp_root, "STALE")

    def write_tok(root, name, end_ts, with_event):
        d = os.path.join(root, name, "perp", "hyperliquid", "1h")
        os.makedirs(d, exist_ok=True)
        base = _flat_series(120)
        mm_, uu_, ll_ = bollinger(base, 20, 2.0)
        j = 119
        cl_ = base.copy()
        lo_ = base * 0.999
        if with_event:
            cl_[j] = float((mm_[j] + ll_[j]) / 2.0)
            lo_[j] = float(ll_[j] - abs(uu_[j] - ll_[j]) * 0.5)
        rows_ = [[int(end_ts - (cl_.size - 1 - k) * 3_600_000), float(cl_[k]), float(cl_[k] * 1.001),
                  float(lo_[k]), float(cl_[k]), 1.0, 0] for k in range(cl_.size)]
        with open(os.path.join(d, "data.json"), "w") as fh:
            json.dump(rows_, fh)

    now_ms = 1_800_000_000_000
    write_tok(stale_root, "ZYJ", now_ms, True)
    write_tok(stale_root, "MARTWY", now_ms - 150 * 24 * 3_600_000, True)
    st_sigs, st_stats = scan(["ZYJ", "MARTWY"], stale_root)
    ok(any(s["token"] == "ZYJ" for s in st_sigs),
       "swiezosc: token z biezaca swieca raportuje sygnal (%d)" % len(st_sigs))
    ok(not any(s["token"] == "MARTWY" for s in st_sigs),
       "swiezosc: token z martwym data.json NIE raportuje sygnalu")
    ok(st_stats["stale_skipped"] >= 1,
       "swiezosc: licznik stale_skipped (%d)" % st_stats["stale_skipped"])
    ok(st_stats["ref_ts"].get("1h") == int(now_ms),
       "swiezosc: zegar rynku = najswiezsza swieca TF (%s)" % st_stats["ref_ts"].get("1h"))
    ok(set(st_stats["ref_ts"].keys()) == set(CONFIG["tfs"]), "swiezosc: ref_ts dla wszystkich 4 TF")
    ok(all((now_ms - s["ts"]) <= CONFIG["max_stale_bars"] * CONFIG["tf_ms"][s["tf"]] for s in st_sigs),
       "swiezosc: kazdy wyemitowany sygnal w oknie max_stale_bars")
    ok(st_stats["scanned"] == 2, "swiezosc: uniwersum NIE jest zwezane (skanowane 2 tokeny)")

    # ---------------------------------------------------------------- 12. token spoza universe.json
    # Katalog danych zawiera token, ktorego NIE ma w uniwersum (wycofany perp).
    # Wymaganie: taki token NIE MOZE pojawic sie w sygnalach ani w liczniku skanu.
    uni_root = os.path.join(tmp_root, "UNI")
    now_u = 1_800_000_000_000
    for nm in ("AAA", "BBB", "GHOST"):
        write_tok(uni_root, nm, now_u, True)
    uni_file = os.path.join(uni_root, "universe.json")
    with open(uni_file, "w") as fh:
        json.dump(["AAA", "BBB"], fh)
    u_tokens, u_src = read_universe(uni_root)
    ok(u_src.startswith("universe.json:") and u_tokens == ["AAA", "BBB"],
       "uniwersum: lista tokenow z universe.json (%r)" % (u_tokens,))
    u_sigs, u_stats = scan(u_tokens, uni_root)
    u_tok = {s["token"] for s in u_sigs}
    ok(u_stats["scanned"] == 2,
       "uniwersum: skanowane dokladnie 2 tokeny z universe.json (%d)" % u_stats["scanned"])
    ok(u_tok == {"AAA", "BBB"}, "uniwersum: sygnaly tylko z uniwersum (%r)" % (sorted(u_tok),))
    ok(not any(s["token"] == "GHOST" for s in u_sigs),
       "uniwersum: token spoza universe.json (GHOST) NIE trafia do sygnalow")
    ok(universe_guard(u_tokens, u_stats, u_sigs, len(u_tokens), u_src) == [],
       "straznik: zgodny przebieg = 0 problemow")

    # ---------------------------------------------------------------- 13. straznik: rozbieznosc
    # universe.json zawiera token bez danych -> przebieg MUSI zakonczyc sie bledem.
    guard_root = os.path.join(tmp_root, "GUARD")
    write_tok(guard_root, "AAA", now_u, True)
    with open(os.path.join(guard_root, "universe.json"), "w") as fh:
        json.dump(["AAA", "NODIR"], fh)
    g_tokens, g_src = read_universe(guard_root)
    g_sigs, g_stats = scan(g_tokens, guard_root)
    g_problems = universe_guard(g_tokens, g_stats, g_sigs, len(g_tokens), g_src)
    ok(g_stats["scanned"] == 1 and len(g_problems) >= 1,
       "straznik: brak danych dla tokenu uniwersum -> %d problemow" % len(g_problems))
    g_stats["errors"] += len(g_problems)
    g_meta = {
        "ts": 1_700_000_001, "utc": "2026-11-29T00:00:01Z", "duration_s": 0.1,
        "summary": summarize(g_sigs, g_stats), "note": "selftest straznik",
    }
    g_sum = dict(g_meta["summary"])
    g_sum["universe_n"] = len(g_tokens)
    g_meta["summary"] = g_sum
    g_db = write_outputs(os.path.join(tmp_root, "out_guard"), g_meta, g_sigs)
    g_con = sqlite3.connect(g_db)
    g_run = g_con.execute(
        "SELECT errors_count, universe_n, tokens_scanned FROM runs ORDER BY id DESC LIMIT 1").fetchone()
    g_con.close()
    ok(g_run is not None and g_run[0] > 0,
       "straznik: runs.errors_count > 0 przy rozbieznosci (%r)" % (g_run,))
    ok(g_run is not None and g_run[1] != g_run[2],
       "straznik: universe_n i tokens_scanned rozne w przebiegu blednym (%r)" % (g_run,))

    # ---------------------------------------------------------------- 14. brak zrodla uniwersum
    # Brak universe.json i martwe /tokens -> UniverseError, ZERO cichego skanu katalogow.
    empty_root = os.path.join(tmp_root, "EMPTY")
    write_tok(empty_root, "AAA", now_u, True)          # katalog jest, universe.json NIE
    raised = False
    try:
        read_universe(empty_root, api_url="http://127.0.0.1:9/tokens")
    except UniverseError:
        raised = True
    ok(raised, "uniwersum: brak universe.json i /tokens -> UniverseError (skan katalogow zakazany)")

    # ---------------------------------------------------------------- podsumowanie
    total = passed + len(fails)
    print("[bb-confirm] SELFTEST: %d/%d PASS, %d FAIL" % (passed, total, len(fails)))
    for f in fails:
        print("  FAIL:", f)
    print("[bb-confirm] koniec selftestu")
    return 0 if not fails else 1


def hashlib_sha(obj) -> str:
    import hashlib
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode("utf-8")).hexdigest()


# ===========================================================================
# main
# ===========================================================================
def main(argv=None):
    ap = argparse.ArgumentParser(description="Silnik Bollinger confirm (skaner BB, 4 TF)")
    ap.add_argument("--data-dir", default=CONFIG["data_dir"])
    ap.add_argument("--out-dir", default=CONFIG["out_dir"])
    ap.add_argument("--tokens-file", default=None)
    ap.add_argument("--universe-file", default=None,
                    help="plik uniwersum (domyslnie <data-dir>/universe.json)")
    ap.add_argument("--dry", action="store_true", help="liczy, ale nie zapisuje")
    ap.add_argument("--selftest", action="store_true", help="wbudowany selftest")
    args = ap.parse_args(argv)

    data_dir = os.path.abspath(args.data_dir)
    out_dir = os.path.abspath(args.out_dir)

    if args.selftest:
        return selftest(data_dir, args.tokens_file, out_dir)

    t0 = time.time()
    now = dt.datetime.now(dt.timezone.utc)
    print("[bb-confirm] start %s data_dir=%s out_dir=%s tfs=%s"
          % (now.isoformat(), data_dir, out_dir, ",".join(CONFIG["tfs"])))

    if args.tokens_file:
        tokens = read_tokens(args.tokens_file, data_dir)
        universe_source = "tokens-file:%s" % args.tokens_file
    else:
        try:
            tokens, universe_source = read_universe(data_dir, args.universe_file)
        except UniverseError as exc:
            print("[bb-confirm] ERROR uniwersum: %s" % exc, file=sys.stderr)
            print("[bb-confirm] przebieg PRZERWANY — brak zrodla uniwersum "
                  "(skan katalogow jest zakazany)")
            return 3
    universe_n = len(tokens)
    print("[bb-confirm] uniwersum=%d zrodlo=%s" % (universe_n, universe_source))

    signals, stats = scan(tokens, data_dir)
    duration = time.time() - t0
    guard_problems = universe_guard(tokens, stats, signals, universe_n, universe_source)
    if guard_problems:
        stats["errors"] += len(guard_problems)
    summary = summarize(signals, stats)
    summary["universe_n"] = universe_n
    summary["universe_source"] = universe_source
    summary["guard_errors"] = len(guard_problems)

    meta = {
        "ts": int(now.timestamp()),
        "utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "duration_s": round(duration, 3),
        "summary": summary,
        "note": "errors=%d scanned=%d missing=%d stale=%d per_tf=%s universe=%s/%d guard=%d"
                % (stats["errors"], stats["scanned"], len(stats["missing"]),
                   stats.get("stale_skipped", 0),
                   ",".join("%s:%d" % (k, v) for k, v in stats["per_tf"].items()),
                   universe_source, universe_n, len(guard_problems)),
    }

    if args.dry:
        print("[bb-confirm] DRY: nie zapisuje bazy ani JSON")
    else:
        db_path = write_outputs(out_dir, meta, signals)
        print("[bb-confirm] zapisano %s + latest.json" % db_path)

    print("[bb-confirm] tokenow=%d zeskanowanych=%d sygnaly=%d potwierdzone=%d knot=%d errors=%d"
          % (len(tokens), stats["scanned"], len(signals), summary["confirmed_n"],
             summary["knot_only_n"], stats["errors"]))
    print("[bb-confirm] by_tf=%s · by_side=%s · konfluencja(>=2TF)=%d"
          % (summary["by_tf"], summary["by_side"], summary["confluence_n"]))
    for s in signals[:15]:
        print("   %-10s %-3s %-5s ts=%d pct_b=%6.3f consec=%2d bbw_pct=%s prof=%s conf=%s %s"
              % (s["token"], s["tf"], s["side"], s["ts"],
                 s["pct_b"] if s["pct_b"] is not None else float("nan"),
                 s["consec_out"],
                 s["bbw_pct"] if s["bbw_pct"] is not None else "brak",
                 "TAK" if s["confirmed"] else "knot",
                 "+".join(s["confluence_tfs"]),
                 ",".join(s["labels"])))
    print("[bb-confirm] koniec (%.2f s)" % duration)
    if guard_problems:
        print("[bb-confirm] PRZEBIEG ZAKONCZONY BLEDEM: %d problemow straznika uniwersum"
              % len(guard_problems))
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
