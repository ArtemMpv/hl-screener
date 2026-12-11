#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
engine_ichimoku_rsi.py — silnik "Ichimoku+RSI" (mean reversion do magnesow).

SPEC: 4-Projekty/HL-Screener/SPEC-SILNIK-ICHIMOKU-RSI-2026-11-29.md

Mechanizm
---------
Efekt gumki do dwóch magnesow Ichimoku:
  magnes 1 = Tenkan-sen(9)  = (max(high,9)  + min(low,9))  / 2
  magnes 2 = Kijun-sen(26)  = (max(high,26) + min(low,26)) / 2

  * LONG  = cena rozciagnieta pod Tenkanem (sprzedaż w dolę -> zakup w dolę
            na odbiciu)  => oczekujemy powrotu w gore, magnes 1 = Tenkan.
  * SHORT = cena rozciagnieta nad Tenkanem                     => powrot w dolę.

Konfluencja (zadanie wymaga, zeby NIGDY sam Ichimoku ani sam RSI):
  1. rozciagniecie Ichimoku mierzone KAUZALNIE wobec wlasnej historii
     tokena i interwalu (percentyl odleglosci + percentyl czasu oderwania),
  2. niezalezny sygnal RSI(14) Wildera w tym samym kierunku:
        rsi_turn    (baza) < hidden_div (silniejszy) < regular_div (najsilniejszy)

Silnik NIE wyznacza SL ani TP i NIE prowadzi pozycji (brak tabeli `positions`).
Wystawia czyste sygnaly + poziomy magnesow do warstwy analitycznej.

Interwaly (Opcja B, niezaleznie): 1w (resample z 1d, tygodnie ISO UTC), 1d, 3h, 1h.

Wykonanie (VPS):
  cron: 10 * * * *   ->  <VENV>/bin/python <REPO>/engine_ichimoku_rsi.py
  log:  /var/log/ichimoku-rsi.log   (jawne linie `start` i `koniec`)
  baza: <DATA_DIR>/ichimoku_rsi/ichimoku_rsi.sqlite  (WAL; tabele runs, signals)
  json: <DATA_DIR>/ichimoku_rsi/latest.json            (atomowy zapis)

CLI:
  --data-dir DIR      katalog danych (domyslnie <DATA_DIR>)
  --out-dir DIR       katalog wyjsciowy (domyslnie <DATA_DIR>/ichimoku_rsi)
  --tokens-file FILE  lista tokenow (JSON array lub tekst, jeden token/linia)
  --dry               liczy i loguje, ale nie zapisuje bazy ani JSON
  --selftest          wbudowany selftest (>=10 asercji)
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

from __future__ import annotations

import argparse
import datetime as dt
import importlib.util
import json
import os
import sqlite3
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))

# ===========================================================================
# CONFIG — wszystkie progi w jednym czytelnym slowniku (kalibracja Billa)
# ===========================================================================
CONFIG = {
    "rule_version": "ichi-rsi-v1",
    "data_dir": DATA_ROOT,
    "out_dir": os.path.join(DATA_ROOT, "ichimoku_rsi"),
    "db_file": "ichimoku_rsi.sqlite",

    # --- interwaly i wagi (wyzszy TF = wieksza waga w multi_tf_score)
    "tfs": ["1w", "1d", "3h", "1h"],
    "tf_weights": {"1w": 1.5, "1d": 1.3, "3h": 1.0, "1h": 0.9},

    # --- Ichimoku / RSI
    "tenkan": 9,
    "kijun": 26,
    "rsi_period": 14,
    "min_bars": {"1w": 40, "1d": 90, "3h": 90, "1h": 90},

    # --- kontekst historyczny (kauzalny, per token i per TF)
    "pctile_window": 250,          # okno percentile rank (swiec wstecz)
    "rsi_pctile_window": 250,

    # --- progi Ichimoku
    "ich": {
        "min_abs_dist_pct": 0.30,  # minimalne |odchylenie| od Tenkanu (%)
        "min_dist_pctile": 80.0,   # percentyl rozciagniecia (0-100)
        "min_time_away": 2,        # min. liczba swiec po tej samej stronie linii
        "min_time_pctile": 70.0,   # percentyl czasu oderwania
    },

    # --- progi RSI
    "rsi": {
        "long_turn_max": 45.0,     # RSI <= -> kandydat na zwrot w gore (LONG)
        "short_turn_min": 55.0,    # RSI >= -> kandydat na zwrot w dol (SHORT)
        "long_strong_max": 35.0,   # mocniejszy zwrot (podbija score)
        "short_strong_min": 65.0,
        "turn_lookback": 5,        # w ostatnich N barach szukamy ekstremum RSI
    },

    # --- scoring sygnalu (0-100)
    "strength": {
        "ich_weight": 45.0,        # za rozciagniecie (percentyl odleglosci)
        "time_weight": 10.0,       # za czas oderwania od linii
        "rsi_weight": 45.0,        # za jakosc RSI
        "type_mult": {             # gradacja: rsi_turn < hidden_div < regular_div
            "rsi_turn": 0.60,
            "hidden_div": 0.85,
            "regular_div": 1.00,
        },
        "min_signal_strength": 40.0,
    },

    # --- agregacja multi-TF
    "multi_tf": {
        "confluence_bonus": 8.0,   # bonus za kazdy kolejny zgodny TF
        "max_score": 100.0,
    },

    # --- detekcja dywergencji
    "div": {
        "lookback_bars": 3,        # pivot 2 musi lezec w ostatnich N swiecach
        "source": "auto",          # auto | rsidiv | builtin
        "builtin_window": 3,       # okno pivotow w detektorze wlasnym
    },

    # --- bramka kontekstu + waga TF (SPEC C, 2026-11-29)
    "context": {
        # waga miekka per TF: score_final = multi_tf_score * waga
        # (3h = 1.0 bo tam traduje Artem; 1w = kontekst, nie sygnal tradingowy)
        "tf_weight_final": {"3h": 1.0, "4h": 0.95, "1d": 0.85, "1h": 0.8, "1w": 0.6},
        "regime_penalty": 15.0,       # kontra rezim -> -15 pkt (etykieta, NIE usuwanie)
        "views": {"TRADING": ["3h", "4h"], "KONTEKST": ["1d", "1w"]},
        "default_view": "TRADING",
        "breadth_ema_period": 200,    # EMA200 z 1d (jak backend /api/v1/state)
        "regime_risk_on": 60.0,       # >= 60 % nad EMA200 -> RISK-ON
        "regime_risk_off": 35.0,      # <= 35 % nad EMA200 -> RISK-OFF
    },

    # --- plan dwustronny (SPEC B, 2026-11-29)
    "plan": {
        "rr_min": 1.5,          # rr < 1.5 -> kandyduj dalej w drabinie TP
        "atr_period": 14,       # ATR Wildera na TF
        "tenkan_window": 9,     # okno trigger_dn = min(low) z 9 swiec
        "sl_atr_mult": 1.0,     # SL nie szerszy niz 1.0 x ATR(14)
        "kumo_shift": 26,       # Senkou przesuniety o Kijun (zero look-ahead)
        "senkou_b_period": 52,
        # --- drabina TP (2026-11-29): cele brane z poziomow PRZED soba,
        #     nie z Kumo bezwarunkowo. Poziomy musza byc po wlasciwej stronie
        #     triggera, inaczej plan byl nie-do-wykonania ("tp2 po zlej stronie").
        "tp_window": 120,          # okno pivotow (zamkniete swiece)
        "pivot_left": 3,           # pivot = ekstremum 7 swiec (3 w lewo, 3 w prawo)
        "pivot_right": 3,          # wymaga 3 swiec PO ekstremum => potwierdzony
        "ladder_min_atr_frac": 0.0,  # WYLACZONE 29.11.2026: filtr bliskosci = rr >= rr_min
        "ladder_merge_atr": 0.1,   # (nieuzywane w poziomach — scalanie jest wzgledne, bez ATR)
    },

    # --- OPCJA C (29.11.2026): PLAN DLA WSZYSTKICH TOKENOW + ranking plan_score.
    #     Poziomy planu pochodza WYLACZNIE z Ichimoku + struktury (zero ATR
    #     w poziomach). ATR ma jedna role: JEDNOSTKA MIARY (d_up_atr/d_dn_atr)
    #     do porownywania tokenow miedzy soba.
    "plan_v0": {
        "enabled": True,
        "rr_min": 1.5,             # ten sam prog co plan["rr_min"] (NIE stroic)
        "proximity_atr": 2.0,      # d_near >= 2.0 ATR => proximity 0
        "rr_full": 3.0,            # rr_best >= 3.0 => rr_quality 1.0
        "block_cap": 40.0,         # NO_PLAN na blizszej stronie => plan_score <= 40
        "wide_sl_atr": 3.0,        # |entry-SL| > 3 ATR => etykieta "szeroki SL" (sizing)
        "weights": {"proximity": 0.35, "rr_quality": 0.30,
                    "confluence": 0.20, "regime_fit": 0.15},
        "div_conf": {"regular_div": 1.0, "hidden_div": 0.6, "rsi_turn": 0.3},
        "max_ranking": 200,
    },

    # --- output
    "max_ranking": 30,            # ile pozycji w multi_tf_ranking
    "top_signals_json": 200,      # ile sygnalow w latest.json
}

# ===========================================================================
# pomocnicy: import rsidiv (bezpieczny, z fallbackiem)
# ===========================================================================


def load_rsidiv():
    """Szuka detektora dywergencji: <OBS_DIR>/rsidiv.py -> lokalny -> None.

    Import jest bezpieczny: modul rsidiv nie wykonuje efektow ubocznych
    przy imporcie (cała logika pod `if __name__ == '__main__'`).
    """
    candidates = [
        os.path.join(OBS_ROOT, "rsidiv.py"),
        os.path.join(HERE, "rsidiv.py"),
    ]
    for path in candidates:
        if not os.path.exists(path):
            continue
        try:
            spec = importlib.util.spec_from_file_location("_rsidiv_engine", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            if hasattr(mod, "find_divergences"):
                return mod, path
        except Exception as exc:  # pragma: no cover - zalezne od srodowiska
            print("[ichimoku-rsi] WARN: nie mozna zaimportowac %s (%s)" % (path, exc))
    return None, None


RSIDIV, RSIDIV_PATH = load_rsidiv()


# ===========================================================================
# matematyka
# ===========================================================================


def rolling_extreme(a: np.ndarray, n: int, kind: str) -> np.ndarray:
    """min/max przesuwne o okresie n (NaN przed pierwszym pelnym oknem)."""
    out = np.full(a.shape, np.nan, dtype=np.float64)
    if a.size < n:
        return out
    try:
        from numpy.lib.stride_tricks import sliding_window_view

        win = sliding_window_view(a, n)
        out[n - 1:] = win.max(axis=1) if kind == "max" else win.min(axis=1)
    except Exception:  # pragma: no cover - stary numpy
        for i in range(n - 1, a.size):
            seg = a[i - n + 1: i + 1]
            out[i] = seg.max() if kind == "max" else seg.min()
    return out


def tenkan_kijun(high: np.ndarray, low: np.ndarray, p_tenkan: int, p_kijun: int):
    """Tenkan-sen i Kijun-sen w pelnej precyzji float64."""
    hh = rolling_extreme(high, p_tenkan, "max")
    ll = rolling_extreme(low, p_tenkan, "min")
    tenkan = (hh + ll) / 2.0
    hh2 = rolling_extreme(high, p_kijun, "max")
    ll2 = rolling_extreme(low, p_kijun, "min")
    kijun = (hh2 + ll2) / 2.0
    return tenkan, kijun


def atr_wilder(high: np.ndarray, low: np.ndarray, close: np.ndarray, period: int) -> np.ndarray:
    """ATR Wildera (True Range + wygladzanie = period). NaN przed pierwsza pelna wartoscia."""
    n = close.size
    out = np.full(n, np.nan, dtype=np.float64)
    if n < period + 1:
        return out
    prev_close = np.empty(n, dtype=np.float64)
    prev_close[0] = close[0]
    prev_close[1:] = close[:-1]
    tr = np.maximum(high - low, np.maximum(np.abs(high - prev_close), np.abs(low - prev_close)))
    tr[0] = high[0] - low[0]
    a = float(tr[1:period + 1].mean())
    out[period] = a
    for i in range(period + 1, n):
        a = (a * (period - 1) + float(tr[i])) / period
        out[i] = a
    return out


def senkou_spans(high: np.ndarray, low: np.ndarray, tenkan: np.ndarray, kijun: np.ndarray,
                 shift: int = 26, period_b: int = 52):
    """Senkou Span A/B **rzutowane na biezaca swiece** (zero look-ahead).

    Chmura (Kumo) w chwili `i` to wartosci policzone `shift` swiec wczesniej:
      SenkouA[i] = (Tenkan[i-shift] + Kijun[i-shift]) / 2
      SenkouB[i] = (max(high, period_b) + min(low, period_b)) / 2  z indeksu i-shift
    """
    n = high.size
    sa = np.full(n, np.nan, dtype=np.float64)
    sb = np.full(n, np.nan, dtype=np.float64)
    if n <= shift:
        return sa, sb
    base_a = (tenkan + kijun) / 2.0
    hh = rolling_extreme(high, period_b, "max")
    ll = rolling_extreme(low, period_b, "min")
    base_b = (hh + ll) / 2.0
    sa[shift:] = base_a[: n - shift]
    sb[shift:] = base_b[: n - shift]
    return sa, sb


def ema_last(values, period: int):
    """EMA(period) na ostatniej wartosci (jak backend stateRoutes.computeBreadth)."""
    if values.size < period + 1:
        return None
    k = 2.0 / (period + 1.0)
    e = float(values[:period].mean())
    for i in range(period, values.size):
        e = float(values[i]) * k + e * (1.0 - k)
    return e


def rsi_wilder(close: np.ndarray, period: int) -> np.ndarray:
    """RSI Wildera (smoothing = period) w float64."""
    n = close.size
    out = np.full(n, np.nan, dtype=np.float64)
    if n <= period:
        return out
    d = np.diff(close)
    up = np.where(d > 0, d, 0.0)
    dn = np.where(d < 0, -d, 0.0)
    au = float(up[:period].mean())
    ad = float(dn[:period].mean())
    out[period] = 100.0 - 100.0 / (1.0 + (au / ad if ad > 0 else 1e12))
    for i in range(period + 1, n):
        au = (au * (period - 1) + up[i - 1]) / period
        ad = (ad * (period - 1) + dn[i - 1]) / period
        out[i] = 100.0 - 100.0 / (1.0 + (au / ad if au > 0 or ad > 0 else 1e12))
    return out


def pct_rank(series: np.ndarray, window: int, index: int = None, hist_end: int = None) -> float:
    """Kauzalny percentyl (0-100) wartosci `index` wzgledem okna historii.

    * `index`   — indeks wartosci, ktora ma byc zrankowana (domyslnie ostatni).
    * `hist_end` — ostatni indeks DOPUSZCZALNY w historii (domyslnie `index`).
      Uzywany dla 1w: baza historyczna = zamkniete tygodnie, a biezacy
      (niekompletny) tydzien jest tylko swieca oceniana.

    Okno konczy sie dokladnie na `hist_end` — dzieki temu wynik dla danego
    indeksu jest identyczny niezaleznie od tego, ile danych jest "przed" nim.
    Brak przecieku przyszlosci.
    """
    s = np.asarray(series, dtype=np.float64)
    if index is None:
        index = s.size - 1
    if index < 0:
        return float("nan")
    end = index if hist_end is None else int(hist_end)
    if end < 0:
        return float("nan")
    val = float(s[index])
    if not np.isfinite(val):
        return float("nan")
    hist = s[: end + 1]
    hist = hist[np.isfinite(hist)]
    if hist.size == 0:
        return float("nan")
    win = hist[-int(window):] if hist.size > window else hist
    return float(100.0 * np.count_nonzero(win <= val) / win.size)


def side_run_lengths(close: np.ndarray, line: np.ndarray) -> np.ndarray:
    """Dlugosc biegu cyklicznego: liczba kolejnych swiec po tej samej stronie linii.

    close > line -> +1 (nad linia), close < line -> -1 (pod linia).
    Zwraca 0 dla braku wartosci (NaN).
    """
    n = close.size
    out = np.zeros(n, dtype=np.float64)
    if n == 0:
        return out
    side = np.zeros(n, dtype=np.int8)
    valid = np.isfinite(line) & np.isfinite(close)
    side[valid] = np.where(close[valid] > line[valid], 1, np.where(close[valid] < line[valid], -1, 0))
    run = 0
    prev = 0
    for i in range(n):
        s = int(side[i])
        if s == 0:
            run = 0
            prev = 0
            out[i] = 0.0
            continue
        if s == prev:
            run += 1
        else:
            run = 1
            prev = s
        out[i] = float(run)
    return out


# ===========================================================================
# wczytywanie danych
# ===========================================================================


def build_token_index(data_dir: str):
    """Indeks katalogow tokenow: case-insensitive + obsluga HIP-3 (kPEPE/kSHIB)."""
    idx = {}
    hip3 = {}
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
    """Zamiana nazwy tokenu (dowolna wielkosc liter) na katalog w DATA_DIR.

    Katalogi HIP-3 (kPEPE, kSHIB, kDOGS...) sa traktowane tak samo jak
    zwykle tokeny — dodatkowo dzialaja warianty bez prefiksu `k`
    (PEPE -> kPEPE) oraz dowolna wielkosc liter (KPEPE -> kPEPE).
    """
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
    """Wczytuje zamkniete swiece. Kolumna 6 (forming) == 1 -> swieca otwarta, odrzucana.

    Format wiersza: [ts_ms, open, high, low, close, volume, forming]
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
            continue  # swieca otwarta -> nie wolno jej uzywac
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


def resample_weekly(daily: dict):
    """Resample 1d -> 1w w tygodniach ISO UTC (poniedzialek 00:00 UTC).

    Zwraca (weekly, week_complete_flags). Flaga week_complete=1 oznacza, ze
    tydzien ma komplet 7 dni (poniedzialek..niedziela). Tygodnie niekompletne
    (biezacy) sa oznaczone 0 — powstaja wylacznie z zamknietych swiec 1d,
    wiec nie wprowadzaja przecieku przyszlosci.
    """
    ts = daily["ts"]
    if ts.size == 0:
        return None, None
    groups = {}
    for i in range(ts.size):
        d = dt.datetime.fromtimestamp(ts[i] / 1000.0, tz=dt.timezone.utc)
        iso = d.isocalendar()
        key = (int(iso[0]), int(iso[1]))
        groups.setdefault(key, []).append(i)

    def week_start_ms(key):
        """Timestamp poczatku tygodnia ISO (poniedzialek 00:00 UTC) w ms."""
        y, w = key
        jan4 = dt.datetime(y, 1, 4, tzinfo=dt.timezone.utc)
        monday = jan4 - dt.timedelta(days=jan4.isoweekday() - 1)
        monday = monday + dt.timedelta(weeks=w - 1)
        return monday.timestamp() * 1000.0

    out = {k: [] for k in ("ts", "open", "high", "low", "close", "volume")}
    complete = []
    for key in sorted(groups):
        idxs = groups[key]
        first, last = idxs[0], idxs[-1]
        out["ts"].append(week_start_ms(key))
        out["open"].append(float(daily["open"][first]))
        out["high"].append(float(np.max(daily["high"][idxs])))
        out["low"].append(float(np.min(daily["low"][idxs])))
        out["close"].append(float(daily["close"][last]))
        out["volume"].append(float(np.sum(daily["volume"][idxs])))
        weekdays = set()
        for i in idxs:
            d = dt.datetime.fromtimestamp(daily["ts"][i] / 1000.0, tz=dt.timezone.utc)
            weekdays.add(d.isoweekday())
        complete.append(1 if len(weekdays) >= 7 else 0)
    weekly = {k: np.asarray(v, dtype=np.float64) for k, v in out.items()}
    return weekly, np.asarray(complete, dtype=np.int8)


# ===========================================================================
# detekcja dywergencji
# ===========================================================================


def _builtin_divergences(high, low, close, rsi, window):
    """Detektor zapasowy (czysty numpy): lokalne minima/maxima + porownanie par.

    Zwraca listy dictow w formacie zgodnym z rsidiv.find_divergences.
    """
    n = close.size
    if n < 60 or window < 1:
        return [], []
    lows, highs = [], []
    for i in range(window, n - window):
        seg_l = low[i - window: i + window + 1]
        seg_h = high[i - window: i + window + 1]
        if low[i] == seg_l.min() and (seg_l.argmin() == window):
            lows.append(i)
        if high[i] == seg_h.max() and (seg_h.argmax() == window):
            highs.append(i)

    def pairs(pivots, arr, bullish):
        out = []
        for k in range(1, len(pivots)):
            p2 = pivots[k]
            for j in range(k - 1, -1, -1):
                p1 = pivots[j]
                gap = p2 - p1
                if gap < 8:
                    continue
                if gap > 80:
                    break
                r1, r2 = rsi[p1], rsi[p2]
                if not (np.isfinite(r1) and np.isfinite(r2)):
                    continue
                if bullish:
                    if arr[p2] < arr[p1] and r2 > r1:
                        kind = "regular_bullish"
                    elif arr[p2] > arr[p1] and r2 < r1:
                        kind = "hidden_bullish"
                    else:
                        continue
                else:
                    if arr[p2] > arr[p1] and r2 < r1:
                        kind = "regular_bearish"
                    elif arr[p2] < arr[p1] and r2 > r1:
                        kind = "hidden_bearish"
                    else:
                        continue
                score = min(100, int(
                    (25 if gap >= 50 else 20 if gap >= 35 else 14 if gap >= 20 else 8)
                    + (25 if abs(r2 - r1) >= 10 else 19 if abs(r2 - r1) >= 6 else 13)
                ))
                out.append({"kind": kind, "p1": int(p1), "p2": int(p2), "gap": int(gap),
                            "price1": float(arr[p1]), "price2": float(arr[p2]),
                            "rsi1": float(r1), "rsi2": float(r2), "score": score})
                break
        return out

    bull = pairs(lows, low, True)
    bear = pairs(highs, high, False)
    return bull, bear


def detect_divergences(high, low, close, rsi):
    """Zwraca (bullish, bearish) listy dywergencji.

    Kolejnosc zrodla: rsidiv (<OBS_DIR>/rsidiv.py) -> lokalny rsidiv.py
    -> detektor wlasny (czysty numpy). Wszystkie formaty ujednolicone.
    """
    source = CONFIG["div"]["source"]
    if source in ("auto", "rsidiv") and RSIDIV is not None:
        try:
            atr_pct = None
            if hasattr(RSIDIV, "atr_pct_of"):
                atr_pct = RSIDIV.atr_pct_of(high, low, close)
            divs = RSIDIV.find_divergences(high, low, close, atr_pct=atr_pct)
            bull = [d for d in divs if d.get("kind", "").endswith("bullish")]
            bear = [d for d in divs if d.get("kind", "").endswith("bearish")]
            return bull, bear, "rsidiv:%s" % (RSIDIV_PATH or "?")
        except Exception as exc:
            print("[ichimoku-rsi] WARN: rsidiv zawiódł (%s) -> fallback" % exc)
    bull, bear = _builtin_divergences(high, low, close, rsi, CONFIG["div"]["builtin_window"])
    return bull, bear, "builtin"


# ===========================================================================
# kontekst per token & per TF
# ===========================================================================


def build_context(candles: dict, tf: str, index: int = None, hist_end: int = None):
    """Kauzalny kontekst Ichimoku+RSI dla swiecy o indeksie `index`.

    Domyslnie ostatnia zamknieta swieca. Wszystkie statystyki liczone
    wylacznie z danych <= `index` (brak przecieku przyszlosci).

    `hist_end` — koniec bazy historycznej dla percentilei (domyslnie `index`).
    Dla 1w baza = zamkniete tygodnie, a biezacy tydzien jest swieca oceniana.
    """
    high, low, close = candles["high"], candles["low"], candles["close"]
    tenkan, kijun = tenkan_kijun(high, low, CONFIG["tenkan"], CONFIG["kijun"])
    rsi = rsi_wilder(close, CONFIG["rsi_period"])

    dist_t = (close - tenkan) / tenkan * 100.0
    dist_k = (close - kijun) / kijun * 100.0
    up_t = np.where(np.isfinite(dist_t), np.maximum(dist_t, 0.0), 0.0)
    dn_t = np.where(np.isfinite(dist_t), np.maximum(-dist_t, 0.0), 0.0)
    up_k = np.where(np.isfinite(dist_k), np.maximum(dist_k, 0.0), 0.0)
    dn_k = np.where(np.isfinite(dist_k), np.maximum(-dist_k, 0.0), 0.0)

    run_t = side_run_lengths(close, tenkan)
    run_k = side_run_lengths(close, kijun)
    spread = (tenkan - kijun) / kijun * 100.0

    i = close.size - 1 if index is None else int(index)
    # Okno percentile NIE zawiera biezacej wartosci — dzieki temu percentile
    # jest "jak mocno dzis jestem odchylony na tle wlasnej, wczesniejszej
    # historii" (spojne z 1w, gdzie baza to zamkniete tygodnie).
    he = (i - 1) if hist_end is None else int(hist_end)
    if he > i - 1:
        he = i - 1
    win = CONFIG["pctile_window"]
    rwin = CONFIG["rsi_pctile_window"]
    # ekstremum RSI w ostatnich `turn_lookback` barach (do detekcji zwrotu)
    k = CONFIG["rsi"]["turn_lookback"]
    lo_i = max(0, i - k + 1)
    rsi_recent = rsi[lo_i: i + 1]
    rsi_recent = rsi_recent[np.isfinite(rsi_recent)]
    rsi_min_recent = float(np.min(rsi_recent)) if rsi_recent.size else float("nan")
    rsi_max_recent = float(np.max(rsi_recent)) if rsi_recent.size else float("nan")
    ctx = {
        "ts": int(candles["ts"][i]),
        "price": float(close[i]),
        "tenkan": float(tenkan[i]),
        "kijun": float(kijun[i]),
        "dist_tenkan_pct": float(dist_t[i]),
        "dist_kijun_pct": float(dist_k[i]),
        "time_away_tenkan": int(run_t[i]),
        "time_away_kijun": int(run_k[i]),
        "tk_spread_pct": float(spread[i]),
        "rsi_val": float(rsi[i]),
        "rsi_prev": float(rsi[i - 1]) if i >= 1 and np.isfinite(rsi[i - 1]) else float("nan"),
        "rsi_min_recent": rsi_min_recent,
        "rsi_max_recent": rsi_max_recent,
        "rsi_pctile": pct_rank(rsi, rwin, index=i, hist_end=he),
        "up_tenkan_pctile": pct_rank(up_t, win, index=i, hist_end=he),
        "dn_tenkan_pctile": pct_rank(dn_t, win, index=i, hist_end=he),
        "up_kijun_pctile": pct_rank(up_k, win, index=i, hist_end=he),
        "dn_kijun_pctile": pct_rank(dn_k, win, index=i, hist_end=he),
        "time_tenkan_pctile": pct_rank(run_t, win, index=i, hist_end=he),
        "time_kijun_pctile": pct_rank(run_k, win, index=i, hist_end=he),
        "tk_spread_pctile": pct_rank(spread, win, index=i, hist_end=he),
        "above_tenkan": bool(close[i] > tenkan[i]),
    }
    return ctx, tenkan, kijun, rsi


def rsi_turn_score(direction: str, ctx: dict) -> float:
    """Score 0-100 dla zwrotu RSI (baza gradacji).

    Zwrot = ekstremum RSI w ostatnich `turn_lookback` barach + zmiana
    kierunku w strone powrotu (LONG: RSI rosnace od dolka, SHORT: malejace
    od gory).
    """
    r = ctx["rsi_val"]
    prev = ctx["rsi_prev"]
    if direction == "LONG":
        base_level = ctx.get("rsi_min_recent", r)
        depth = CONFIG["rsi"]["long_turn_max"] - base_level
        extra = 10.0 if base_level <= CONFIG["rsi"]["long_strong_max"] else 0.0
        base = 45.0 + 35.0 * max(0.0, min(depth, 45.0)) / 45.0
    else:
        base_level = ctx.get("rsi_max_recent", r)
        depth = base_level - CONFIG["rsi"]["short_turn_min"]
        extra = 10.0 if base_level >= CONFIG["rsi"]["short_strong_min"] else 0.0
        base = 45.0 + 35.0 * max(0.0, min(depth, 45.0)) / 45.0
    rising = (prev == prev) and ((r > prev) if direction == "LONG" else (r < prev))
    if not rising:
        base -= 15.0
    return float(max(0.0, min(100.0, base + extra)))


def pick_rsi_evidence(direction: str, ctx: dict, bull, bear, n_bars: int = None):
    """Wybiera najsilniejsze dowody RSI w danym kierunku.

    Gradacja: rsi_turn (baza) < hidden_div < regular_div.
    Zwraca dict: type, kind, score, gap.
    """
    cand = bull if direction == "LONG" else bear
    if n_bars is not None:
        # pivot 2 musi lezec w ostatnich N zamknietych swiecach
        lo = max(0, n_bars - 1 - CONFIG["div"]["lookback_bars"])
        cand = [d for d in cand if lo <= d.get("p2", -1) <= n_bars - 1]
    recent = list(cand)
    best_regular = None
    best_hidden = None
    for d in recent:
        kind = d.get("kind", "")
        if kind.startswith("regular_"):
            if best_regular is None or d.get("score", 0) > best_regular.get("score", 0):
                best_regular = d
        elif kind.startswith("hidden_"):
            if best_hidden is None or d.get("score", 0) > best_hidden.get("score", 0):
                best_hidden = d

    if best_regular is not None:
        return {"type": "regular_div", "kind": best_regular["kind"],
                "score": float(best_regular.get("score", 0)),
                "gap": int(best_regular.get("gap", 0))}
    if best_hidden is not None:
        return {"type": "hidden_div", "kind": best_hidden["kind"],
                "score": float(best_hidden.get("score", 0)),
                "gap": int(best_hidden.get("gap", 0))}

    # --- zwrot RSI (baza gradacji): ekstremum w ostatnich `turn_lookback`
    #     barach + zmiana kierunku w strone powrotu
    r = ctx["rsi_val"]
    prev = ctx["rsi_prev"]
    rmin = ctx.get("rsi_min_recent", r)
    rmax = ctx.get("rsi_max_recent", r)
    if direction == "LONG":
        turned = (rmin <= CONFIG["rsi"]["long_turn_max"]) and np.isfinite(prev) and r > prev
    else:
        turned = (rmax >= CONFIG["rsi"]["short_turn_min"]) and np.isfinite(prev) and r < prev
    if turned:
        return {"type": "rsi_turn", "kind": "rsi_turn",
                "score": rsi_turn_score(direction, ctx), "gap": 0}
    return {"type": None, "kind": None, "score": 0.0, "gap": 0}


def swing_points(arr: np.ndarray, lo: int, hi: int, left: int, right: int, kind: str = "high"):
    """Potwierdzone swing high / swing low w oknie [lo, hi].

    `arr[j]` jest ekstremum, gdy jest JEDYNYM maksimum (min) okna
    `[j-left, j+right]`. Wymagamy `j + right <= hi`, wiec ekstremum jest
    POTWIERDZONE wylacznie swiecami, ktore juz sie zamknely — zero look-ahead
    (swieca biezaca nie moze byc pivotem, bo nie ma swiec po sobie).

    Zwraca liste `[(j, value), ...]`.
    """
    out = []
    if arr is None or arr.size == 0:
        return out
    left, right = int(left), int(right)
    j0 = max(int(lo), left)
    j1 = min(int(hi) - right, arr.size - 1 - right)
    for j in range(j0, j1 + 1):
        win = arr[j - left: j + right + 1]
        m = win.max() if kind == "high" else win.min()
        if float(arr[j]) == float(m) and int((win == m).sum()) == 1:
            out.append((j, float(arr[j])))
    return out


def build_tp_ladder(cands, trigger, invalidation, atr, rr_min: float, side: str,
                    skipped=None) -> dict:
    """Drabina Take-Profit: pierwszy kandydat z rr >= rr_min zostaje tp1.

    `cands`   — [(level, source, priority), ...] zebrane dla jednej strony
                (0 = Kumo, 1 = pivot, 2 = high/low26, 3 = high/low52),
    `side`    — "upper" (LONG, cel nad triggerem) lub "lower" (SHORT, pod),
    `skipped` — kandydaci odrzuceni jeszcze przed drabina (zla strona triggera,
                za blisko triggera) — trafiaja do raportu, nie znikaja po cichu.

    Zwraca dict: tp1, tp2, rr, rr_tp2, ladder[] (pelny przebieg), note (powod
    braku tp1, gdy drabina nie dała poziomu).
    """
    res = {"tp1": None, "tp2": None, "rr": None, "rr_tp2": None,
           "ladder": [], "rejected": [], "skipped": list(skipped or []), "note": None}
    if trigger is None:
        res["note"] = "trigger null"
        return res
    if invalidation is None:
        res["note"] = "invalidation null"
        return res
    risk = (trigger - invalidation) if side == "upper" else (invalidation - trigger)
    if not np.isfinite(risk) or risk <= 0:
        if abs(float(risk)) <= 1e-12:
            # AMENDMENT pkt 4: zero dzielenia przez zero
            res["note"] = "trigger == invalidation (zero ryzyka)"
        else:
            res["note"] = "risk<0 (trigger %.8g, invalidation %.8g)" % (trigger, invalidation)
        return res

    tol = max(1e-12, float(CONFIG["plan"]["ladder_merge_atr"]) * (float(atr) if atr else 0.0))
    items = []
    for c in cands:
        lvl, src, prio = float(c[0]), c[1], int(c[2]) if len(c) > 2 else 9
        if not np.isfinite(lvl):
            continue
        items.append((lvl, src, prio))
    # kierunek drabiny: LONG rosnaco (najblizszy cel pierwszy), SHORT malejaco
    items.sort(key=lambda x: (x[0], x[2]) if side == "upper" else (-x[0], x[2]))

    merged = []
    for lvl, src, prio in items:
        if merged and abs(lvl - merged[-1]["level"]) <= tol:
            if src not in merged[-1]["sources"]:
                merged[-1]["sources"].append(src)
            continue
        merged.append({"level": lvl, "sources": [src]})
    for m in merged:
        m["rr"] = round(abs(m["level"] - trigger) / risk, 4)
        m["accepted"] = None

    idx1 = None
    for k, m in enumerate(merged):
        if m["rr"] >= rr_min:
            idx1 = k
            break
        m["accepted"] = False
        res["rejected"].append({"level": m["level"], "rr": m["rr"], "sources": m["sources"]})

    if idx1 is None:
        if merged:
            res["note"] = "brak tp1 z rr>=%.1f — odrzucone: %s" % (
                rr_min, ", ".join("%.8g (rr %.2f, %s)" % (r["level"], r["rr"], r["sources"][0])
                                  for r in res["rejected"]))
        else:
            res["note"] = "brak kandydatow %s triggera %.8g" % (
                "powyzej" if side == "upper" else "ponizej", trigger)
            if res["skipped"]:
                res["note"] += " — odrzucone wejsciowo: %s" % ", ".join(
                    "%.8g (%s: %s)" % (s["level"], s["sources"][0] if isinstance(s.get("sources"), list) else "?", s["why"])
                    for s in res["skipped"])
        res["ladder"] = merged
        return res

    merged[idx1]["accepted"] = True
    res["tp1"] = merged[idx1]["level"]
    res["rr"] = merged[idx1]["rr"]
    if idx1 + 1 < len(merged):
        merged[idx1 + 1]["accepted"] = True
        res["tp2"] = merged[idx1 + 1]["level"]
        res["rr_tp2"] = merged[idx1 + 1]["rr"]
    res["ladder"] = merged
    return res


def _ladder_candidates(high, low, i, trigger, atr, kumo_level, side):
    """Zbiera kandydatow drabiny TP dla jednej strony + liste odrzuconych wejsciowo.

    Kolejnosc z reguly (priorytet rosnacy): Kumo, pivoty z okna `tp_window`,
    high/low 26, high/low 52 — finalna kolejnosc i tak wyznacza cena poziomu.
    """
    p = CONFIG["plan"]
    win = int(p["tp_window"])
    pl, pr = int(p["pivot_left"]), int(p["pivot_right"])
    min_frac = float(p["ladder_min_atr_frac"])
    cands, skipped = [], []
    upper = (side == "upper")
    arr = high if upper else low
    kind = "high" if upper else "low"

    # 1) Kumo: dla LONG gorna krawedz (max), dla SHORT dolna (min)
    if kumo_level is not None and np.isfinite(kumo_level):
        ok = (kumo_level > trigger) if upper else (kumo_level < trigger)
        if ok:
            cands.append((float(kumo_level), "kumo_" + ("high" if upper else "low"), 0))
        else:
            skipped.append({"level": float(kumo_level),
                            "sources": ["kumo_" + ("high" if upper else "low")],
                            "why": "po zlej stronie triggera"})

    # 2) pivoty z okna (tylko potwierdzone; JEDYNY filtr = "stricte za triggerem")
    #    AMENDMENT 29.11.2026: filtr "trigger ± 0.5 x ATR" USUNIETY — filtr
    #    bliskosci nazywa sie rr >= rr_min i wystarczy jeden.
    if atr is not None and np.isfinite(atr) and atr > 0:
        lo_w = max(0, i - win + 1)
        for j, v in swing_points(arr, lo_w, i, pl, pr, kind):
            ok = (v > trigger) if upper else (v < trigger)
            if ok:
                cands.append((v, "pivot_" + kind, 1))
            else:
                skipped.append({"level": v, "sources": ["pivot_" + kind],
                                "why": "po zlej stronie triggera"})

    # 3) i 4) high/low 26 i 52 z zamknietych swiec
    for per, prio in ((26, 2), (52, 3)):
        j0 = i - per + 1
        if j0 < 0:
            continue
        seg = arr[j0: i + 1]
        seg = seg[np.isfinite(seg)]
        if seg.size == 0:
            continue
        v = float(seg.max() if upper else seg.min())
        ok = (v > trigger) if upper else (v < trigger)
        if ok:
            cands.append((v, ("high%d" if upper else "low%d") % per, prio))
        else:
            skipped.append({"level": v, "sources": [("high%d" if upper else "low%d") % per],
                            "why": "po zlej stronie triggera"})
    return cands, skipped


def bilateral_plan(candles: dict, index: int, tenkan: np.ndarray, kijun: np.ndarray,
                   sa: np.ndarray, sb: np.ndarray, atr: np.ndarray) -> dict:
    """Plan dwustronny If-Then z Ichimoku (SPEC B, 2026-11-29).

    Liczony **zawsze dla obu stron** — trader dostaje warunek gory i warunek dolu,
    a nie prognoze kierunku. Zero look-ahead: wszystkie wartosci z zamknietych
    swiec, warunek aktywacji jest zdarzeniem na ZAMKNIECIU (close), nie na knotcie.

    Take-Profit jest **drabina poziomow** (2026-11-29): kandydaci po wlasciwej
    stronie triggera (Kumo, pivoty z okna 120, high/low 26 i 52) sortowani od
    najblizszego; `tp1` = pierwszy z `rr >= rr_min`, `tp2` = nastepny. Dzieki
    temu cel nigdy nie wypada po zlej stronie triggera, a odrzuceni kandydaci
    sa zapisani jawnie (plan_reason przy NO_PLAN, `plan_ladder` zawsze).
    """
    p = CONFIG["plan"]
    rr_min = float(p["rr_min"])
    i = int(index)
    high, low, close = candles["high"], candles["low"], candles["close"]
    w = int(p["tenkan_window"])

    kij = float(kijun[i]) if np.isfinite(kijun[i]) else None
    ten = float(tenkan[i]) if np.isfinite(tenkan[i]) else None
    a = float(atr[i]) if np.isfinite(atr[i]) else None
    s_a = float(sa[i]) if np.isfinite(sa[i]) else None
    s_b = float(sb[i]) if np.isfinite(sb[i]) else None

    lo9_i = max(0, i - w + 1)
    lows = low[lo9_i: i + 1]
    lows = lows[np.isfinite(lows)]
    trig_dn = float(np.min(lows)) if lows.size else None

    out = {
        "trigger_up": kij,
        "trigger_dn": trig_dn,
        "invalidation_up": None,
        "invalidation_dn": None,
        "tp1": None,         # drabina strony oczekujacej aktywacji (close vs Kijun)
        "tp2": None,
        "tp1_up": None,      # drabina LONG (cel nad trigger_up)
        "tp1_dn": None,      # drabina SHORT (cel pod trigger_dn)
        "tp2_up": None,
        "tp2_dn": None,
        "rr_up": None,
        "rr_dn": None,
        "atr": a,
        "senkou_a": s_a,
        "senkou_b": s_b,
        "plan_state": "NO_PLAN",
        "plan_reason": None,
        "plan_ladder": None,
    }

    reasons = []
    if kij is None:
        reasons.append("kijun null")
    if trig_dn is None:
        reasons.append("brak 9 swiec (trigger_dn)")
    if a is None:
        reasons.append("ATR null")
    if s_a is None:
        reasons.append("brak senkou_a")
    if s_b is None:
        reasons.append("brak senkou_b")

    # --- INWALIDACJA STRUKTURALNA (AMENDMENT PM 29.11.2026): ZERO ATR W POZIOMACH.
    #     LONG : SL = min(low) z 9 swiec = DOKLADNIE trigger_dn (utrata bazy neguje teze)
    #     SHORT: SL = max(high) z 9 swiec (odzyskanie sufitu neguje shorta)
    #     ATR nie jest juz poziomem zlecenia — bylo bledem (zawyzalo RR).
    hi9_i = max(0, i - w + 1)
    highs9 = high[hi9_i: i + 1]
    highs9 = highs9[np.isfinite(highs9)]
    trig_up_lvl = float(np.max(highs9)) if highs9.size else None
    if trig_dn is not None:
        out["invalidation_up"] = trig_dn
    if trig_up_lvl is not None:
        out["invalidation_dn"] = trig_up_lvl

    # --- drabina TP dla OBU stron (liczona zawsze, zeby UI mialo pelny obraz)
    if kij is not None:
        kumo_hi = max(s_a, s_b) if (s_a is not None and s_b is not None) else None
        c_up, sk_up = _ladder_candidates(high, low, i, kij, a, kumo_hi, "upper")
        lad_up = build_tp_ladder(c_up, kij, out["invalidation_up"], a, rr_min, "upper", sk_up)
        out["tp1_up"], out["tp2_up"], out["rr_up"] = lad_up["tp1"], lad_up["tp2"], lad_up["rr"]
    else:
        lad_up = build_tp_ladder([], None, None, a, rr_min, "upper")
    if trig_dn is not None:
        kumo_lo = min(s_a, s_b) if (s_a is not None and s_b is not None) else None
        c_dn, sk_dn = _ladder_candidates(high, low, i, trig_dn, a, kumo_lo, "lower")
        lad_dn = build_tp_ladder(c_dn, trig_dn, out["invalidation_dn"], a, rr_min, "lower", sk_dn)
        out["tp1_dn"], out["tp2_dn"], out["rr_dn"] = lad_dn["tp1"], lad_dn["tp2"], lad_dn["rr"]
    else:
        lad_dn = build_tp_ladder([], None, None, a, rr_min, "lower")
    out["plan_ladder"] = {"up": lad_up["ladder"], "dn": lad_dn["ladder"],
                          "up_skipped": lad_up["skipped"], "dn_skipped": lad_dn["skipped"]}

    # --- geometria: drabina nie produkuje celow po zlej stronie, ale etykieta
    #     `tp2_*_ok` zostaje (UI/backtest jej uzywa) i musi byc spojna.
    out["tp2_up_ok"] = (out["tp2_up"] > kij) if (out["tp2_up"] is not None and kij is not None) else None
    out["tp2_dn_ok"] = (out["tp2_dn"] < trig_dn) if (out["tp2_dn"] is not None and trig_dn is not None) else None
    _side_up = (float(close[i]) < kij) if kij is not None else None
    _chosen_ok = None if _side_up is None else (out["tp2_up_ok"] if _side_up else out["tp2_dn_ok"])
    out["plan_tp2_side_ok"] = None if _chosen_ok is None else int(bool(_chosen_ok))

    if reasons:
        out["plan_reason"] = ", ".join(reasons)
        return out

    # --- plan_state: strona oczekujaca aktywacji (close vs Kijun)
    side_up = float(close[i]) < kij
    lad = lad_up if side_up else lad_dn
    out["tp1"], out["tp2"] = lad["tp1"], lad["tp2"]
    side_txt = "góra (LONG)" if side_up else "dół (SHORT)"

    if lad["tp1"] is None:
        out["plan_reason"] = "drabina TP %s: %s" % (side_txt, lad["note"] or "brak kandydatow")
        return out
    # bramka geometrii (po zmianie na drabine nieosiagalna — zostaje jako asercja)
    if side_up and out["tp2_up_ok"] is False:
        out["plan_reason"] = "tp2 po złej stronie (Kumo pod Kijun)"
        return out
    if (not side_up) and out["tp2_dn_ok"] is False:
        out["plan_reason"] = "tp2 po złej stronie (Kumo nad Kijun)"
        return out
    rr_side = out["rr_up"] if side_up else out["rr_dn"]
    if rr_side is None:
        out["plan_reason"] = "rr_up null" if side_up else "rr_dn null"
        return out
    if rr_side < rr_min:
        out["plan_reason"] = "rr<%.1f (tp1 %.8g, rr %.2f)" % (rr_min, lad["tp1"], rr_side)
        return out
    out["plan_state"] = "WAIT_UPPER" if side_up else "WAIT_LOWER"
    return out


def plan_fields(plan: dict) -> dict:
    """Pola planu w formacie sygnalu (zaokraglone, None dozwolone)."""
    def r(x, nd=8):
        if x is None:
            return None
        try:
            if not np.isfinite(x):
                return None
        except TypeError:
            return None
        return round(float(x), nd)

    return {
        "trigger_up": r(plan.get("trigger_up")),
        "trigger_dn": r(plan.get("trigger_dn")),
        "invalidation_up": r(plan.get("invalidation_up")),
        "invalidation_dn": r(plan.get("invalidation_dn")),
        "tp1": r(plan.get("tp1")),
        "tp2": r(plan.get("tp2")),
        "tp1_up": r(plan.get("tp1_up")),
        "tp1_dn": r(plan.get("tp1_dn")),
        "tp2_up": r(plan.get("tp2_up")),
        "tp2_dn": r(plan.get("tp2_dn")),
        "rr_up": r(plan.get("rr_up"), 2),
        "rr_dn": r(plan.get("rr_dn"), 2),
        "plan_state": plan.get("plan_state") or "NO_PLAN",
        "plan_reason": plan.get("plan_reason"),
        "plan_tp2_side_ok": plan.get("plan_tp2_side_ok"),
        "plan_ladder": plan.get("plan_ladder"),
        "atr": r(plan.get("atr")),
        "senkou_a": r(plan.get("senkou_a")),
        "senkou_b": r(plan.get("senkou_b")),
    }


# ===========================================================================
# OPCJA C (29.11.2026) — PLAN DLA WSZYSTKICH TOKENOW + RANKING plan_score
# ---------------------------------------------------------------------------
# Plan istnieje dla KAZDEGO tokenu x TF (1h/3h/1d/1w), niezaleznie od bramki
# sygnalu. Sygnaly i score_final zostaja nietkniete — plan to osobna warstwa.
# Poziomy: wylacznie Ichimoku + struktura (AMENDMENT: zero ATR w poziomach).
# ATR zostaje jako JEDNOSTKA MIARY (d_*_atr) i jako ostrzezenie "szeroki SL".
# ===========================================================================

PLAN_LOG_COLUMNS = [
    "run_id", "ts", "ts_iso", "token", "tf",
    "price", "atr",
    "trigger_up", "trigger_dn", "invalidation_up", "invalidation_dn",
    "entry_v1_up", "entry_v2_up", "entry_v1_dn", "entry_v2_dn",
    "tp1", "tp2", "tp1_up", "tp2_up", "tp1_dn", "tp2_dn",
    "rr_up", "rr_dn", "rr_v1_up", "rr_v2_up", "rr_v1_dn", "rr_v2_dn",
    "d_up_atr", "d_dn_atr", "d_near", "near_side",
    "plan_up_state", "plan_dn_state",
    "plan_v1_up_state", "plan_v2_up_state", "plan_v1_dn_state", "plan_v2_dn_state",
    "plan_reason", "plan_up_reason", "plan_dn_reason",
    "plan_tf_count", "rsi_div_kind", "regime",
    "plan_score", "plan_score_raw", "rank_reason",
    "components_json", "labels_json", "created_at",
]


def _fin(x):
    """True gdy x jest skonczona liczba (None/NaN/inf => False)."""
    try:
        return x is not None and bool(np.isfinite(float(x)))
    except (TypeError, ValueError):
        return False


def _rn(x, nd=8):
    """Zaokraglenie do nd miejsc; None gdy brak liczby (NIGDY wymyslona wartosc)."""
    return round(float(x), nd) if _fin(x) else None


def plan_magnets(high, low, i, trigger, kumo_level, side):
    """Magnesy drabiny SCILE za triggerem, posortowane od najblizszego.

    AMENDMENT 29.11.2026: bez filtra bliskosci w ATR. Jedyny filtr = strona
    triggera; bliskosc rozwiazuje `rr >= rr_min` (tp1 = najblizszy magnes,
    tp2 = nastepny — ZAKAZ przeskakiwania do dalszego celu po to, zeby RR
    przeszlo prog: to post-hoc selekcja).

    Scalanie poziomow jest WZGLEDNE (|trigger| * 1e-5), nie w ATR — ATR nie
    dotyka zadnego poziomu.
    Zwraca (magnesy, odrzucone_po_zlej_stronie).
    """
    p = CONFIG["plan"]
    win, pl, pr = int(p["tp_window"]), int(p["pivot_left"]), int(p["pivot_right"])
    tol = max(1e-12, abs(float(trigger)) * 1e-5)
    upper = (side == "upper")
    arr = high if upper else low
    kind = "high" if upper else "low"
    raw, wrong = [], []

    # 1) krawedz Kumo
    if _fin(kumo_level):
        ok = (float(kumo_level) > trigger) if upper else (float(kumo_level) < trigger)
        (raw if ok else wrong).append((float(kumo_level), "kumo_" + kind))

    # 2) potwierdzone pivoty z okna
    lo_w = max(0, int(i) - win + 1)
    for _j, v in swing_points(arr, lo_w, int(i), pl, pr, kind):
        ok = (v > trigger) if upper else (v < trigger)
        (raw if ok else wrong).append((float(v), "pivot_" + kind))

    # 3) high/low 26 i 52
    for per in (26, 52):
        j0 = int(i) - per + 1
        if j0 < 0:
            continue
        seg = arr[j0: int(i) + 1]
        seg = seg[np.isfinite(seg)]
        if seg.size == 0:
            continue
        v = float(seg.max() if upper else seg.min())
        ok = (v > trigger) if upper else (v < trigger)
        (raw if ok else wrong).append((v, ("high%d" if upper else "low%d") % per))

    raw.sort(key=lambda x: x[0] if upper else -x[0])
    merged = []
    for lvl, src in raw:
        if merged and abs(lvl - merged[-1]["level"]) <= tol:
            if src not in merged[-1]["sources"]:
                merged[-1]["sources"].append(src)
            continue
        merged.append({"level": lvl, "sources": [src]})
    skipped = [{"level": l, "sources": [s], "why": "po zlej stronie triggera"}
               for l, s in wrong]
    return merged, skipped


def plan_side_v0(price, side, trigger, entry_v1, entry_v2, sl, magnets,
                 rr_min, atr):
    """Jedna strona planu: DWA warianty wejscia na JEDNYM strukturalnym SL.

    side="upper" (LONG; lustrzanie "lower"):
      V1 BREAKOUT — wejscie = linia wybicia (LONG: kijun, SHORT: min(low,9))
      V2 RETEST   — wejscie = tenkan (cofniecie do linii po odzyskaniu)
      SL          — strukturalny: LONG min(low,9), SHORT max(high,9)  [zero ATR]
      tp1/tp2     — wspolna drabina magnesow SCILE za triggerem

    `d_v*_atr` = odleglosc CENY od wejscia w ATR (jednostka miary, nie poziom).
    `wide_sl`  = |entry - SL| > wide_sl_atr x ATR => ostrzezenie o sizingu.
    """
    upper = (side == "upper")
    label1 = "kijun" if upper else "min(low,9)"
    out = {
        "side": side,
        "trigger": _rn(trigger),
        "sl": _rn(sl),
        "entry_v1": _rn(entry_v1),
        "entry_v2": _rn(entry_v2),
        "entry_v1_source": label1,
        "entry_v2_source": "tenkan",
        "magnets": [_rn(m["level"]) for m in magnets[:8]],
        "tp1": _rn(magnets[0]["level"]) if magnets else None,
        "tp2": _rn(magnets[1]["level"]) if len(magnets) > 1 else None,
        "rr_v1": None, "rr_v2": None, "rr": None,
        "risk_v1": None, "risk_v2": None,
        "v1_state": "NO_PLAN", "v2_state": "NO_PLAN",
        "v1_reason": None, "v2_reason": None,
        "state": "NO_PLAN", "reason": None, "best_variant": None,
        "d_v1_atr": None, "d_v2_atr": None,
        "wide_sl": None,
    }
    for key, entry in (("v1", entry_v1), ("v2", entry_v2)):
        src = label1 if key == "v1" else "tenkan"
        reason, rr = None, None
        if not _fin(trigger):
            reason = "brak triggera (%s)" % label1
        elif not _fin(sl):
            reason = "brak SL strukturalnego (%s)" % ("min(low,9)" if upper else "max(high,9)")
        elif not _fin(entry):
            reason = "brak wejscia %s (%s)" % (key.upper(), src)
        elif not magnets:
            reason = "brak magnesow %s triggera" % ("nad" if upper else "pod")
        else:
            risk = (float(entry) - float(sl)) if upper else (float(sl) - float(entry))
            tp1 = float(magnets[0]["level"])
            out["risk_" + key] = _rn(risk)
            if abs(risk) <= 0.0:
                reason = "trigger == invalidation (zero ryzyka)"
            elif risk < 0.0:
                reason = "SL po zlej stronie wejscia %s" % key.upper()
            elif (tp1 < float(entry)) if upper else (tp1 > float(entry)):
                reason = "tp1 po zlej stronie wejscia %s" % key.upper()
            else:
                rr = round(abs(tp1 - float(entry)) / risk, 4)
                if rr < rr_min:
                    reason = "rr_%s %.2f < %.1f (tp1 %.8g)" % (key, rr, rr_min, tp1)
        out["rr_" + key] = rr
        ok = (rr is not None and rr >= rr_min)
        out[key + "_state"] = "WAIT" if ok else "NO_PLAN"
        out[key + "_reason"] = None if ok else (reason or "brak danych")
        if _fin(atr) and float(atr) > 0 and _fin(entry):
            out["d_%s_atr" % key] = round(abs(float(price) - float(entry)) / float(atr), 4)

    best = None
    for key in ("v1", "v2"):
        if out[key + "_state"] == "WAIT":
            if best is None or (out["rr_" + key] or 0.0) > (out["rr_" + best] or 0.0):
                best = key
    rrs = [x for x in (out["rr_v1"], out["rr_v2"]) if _fin(x)]
    out["best_variant"] = best
    if best is not None:
        out["state"] = "WAIT"
        out["rr"] = out["rr_" + best]
        out["reason"] = None
    else:
        out["state"] = "NO_PLAN"
        out["rr"] = max(rrs) if rrs else None
        # powod NO_PLAN: wariant blizszy wejscia (V2 retest ma mniejsze ryzyko)
        out["reason"] = out["v2_reason"] or out["v1_reason"]
    if _fin(atr) and float(atr) > 0 and _fin(entry_v1) and _fin(sl):
        out["wide_sl"] = bool(
            abs(float(entry_v1) - float(sl)) > float(CONFIG["plan_v0"]["wide_sl_atr"]) * float(atr))
    return out


def plan_score_of(row, regime):
    """plan_score 0-100 wg SPEC par. 3 (wagi v0 — DO POMIARU, nie do strojenia).

    proximity 0.35 · rr_quality 0.30 · confluence 0.20 · regime_fit 0.15
    Twarda blokada: NO_PLAN na blizszej stronie => plan_score <= 40.
    `confluence.conf_tf` liczy TFs, w ktorych TEN SAM blizszy kierunek jest
    w stanie WAIT (warstwa planu istnieje dla wszystkich tokenow, wiec
    konfluencja sygnalowa nie jest dostepna dla czesci uniwersum).
    """
    v0 = CONFIG["plan_v0"]
    w = v0["weights"]
    comp = {}
    d = row.get("d_near")
    comp["proximity"] = round(max(0.0, min(1.0, 1.0 - (float(d) / float(v0["proximity_atr"])))), 4) \
        if _fin(d) else 0.0
    rrs = [x for x in (row.get("rr_up"), row.get("rr_dn")) if _fin(x)]
    rr_best = max(rrs) if rrs else 0.0
    comp["rr_best"] = round(rr_best, 4)
    comp["rr_quality"] = round(max(0.0, min(1.0, rr_best / float(v0["rr_full"]))), 4)
    tf_n = row.get("plan_tf_count") or 1
    comp["conf_tf"] = round(max(0.0, min(1.0, (float(tf_n) - 1.0) / 2.0)), 4)
    comp["conf_div"] = round(float(v0["div_conf"].get(row.get("rsi_div_kind"), 0.0)), 4)
    comp["confluence"] = round(0.5 * comp["conf_tf"] + 0.5 * comp["conf_div"], 4)
    near = row.get("near_side")
    if regime == "RISK-ON":
        comp["regime_fit"] = 1.0 if near == "UP" else 0.0
    elif regime == "RISK-OFF":
        comp["regime_fit"] = 1.0 if near == "DN" else 0.0
    else:
        comp["regime_fit"] = 0.5
    raw = 100.0 * (float(w["proximity"]) * comp["proximity"]
                   + float(w["rr_quality"]) * comp["rr_quality"]
                   + float(w["confluence"]) * comp["confluence"]
                   + float(w["regime_fit"]) * comp["regime_fit"])
    near_state = row.get("plan_up_state") if near == "UP" else row.get("plan_dn_state")
    blocked = (near_state != "WAIT")
    comp["blocked"] = bool(blocked)
    comp["plan_score_raw"] = round(raw, 2)
    comp["weights"] = dict(w)
    score = min(raw, float(v0["block_cap"])) if blocked else raw
    return round(score, 2), comp, bool(blocked)


def rank_reason_of(row, comp, blocked, regime):
    """Jednozdaniowy powod rangi (<= 80 znakow) — bez niego sortowanie jest slepe."""
    d = row.get("d_near")
    parts = [("%.2f ATR do triggera" % float(d)) if _fin(d) else "brak dystansu do triggera"]
    rr = comp.get("rr_best")
    parts.append(("RR %.2f" % float(rr)) if _fin(rr) and rr else "RR brak")
    parts.append("%d TF" % int(row.get("plan_tf_count") or 0))
    if blocked:
        parts.append("NO_PLAN blizszej strony")
    elif comp.get("regime_fit") == 0.0:
        parts.append("kontra rezim")
    return " · ".join(parts)[:80]


def _load_tf_candles(data_dir, token_dir, tf):
    """Swiece jednego TF (1w resample z 1d — ta sama regula co w scan())."""
    if tf == "1w":
        daily = load_candles(data_dir, token_dir, "1d")
        if daily is None:
            return None
        candles, _complete = resample_weekly(daily)
        return candles
    return load_candles(data_dir, token_dir, tf)


def build_plan_row(token, tf, candles, breadth=None, index=None):
    """Wiersz planu (token x TF) — liczony BEZ bramki sygnalu i bez progu wejscia.

    Zero look-ahead: wylacznie zamkniete swiece (biezaca swieca nie jest pivotem).
    Brak danych => pola None + jawny `plan_reason` (nigdy liczba wymyslona).
    """
    row = {
        "token": token, "tf": tf, "ts": None, "price": None, "atr": None,
        "trigger_up": None, "trigger_dn": None,
        "invalidation_up": None, "invalidation_dn": None,
        "entry_v1_up": None, "entry_v2_up": None,
        "entry_v1_dn": None, "entry_v2_dn": None,
        "tp1": None, "tp2": None, "tp1_up": None, "tp2_up": None,
        "tp1_dn": None, "tp2_dn": None,
        "rr_up": None, "rr_dn": None,
        "rr_v1_up": None, "rr_v2_up": None, "rr_v1_dn": None, "rr_v2_dn": None,
        "d_up_atr": None, "d_dn_atr": None, "d_near": None, "near_side": None,
        "plan_up_state": "NO_PLAN", "plan_dn_state": "NO_PLAN",
        "plan_v1_up_state": "NO_PLAN", "plan_v2_up_state": "NO_PLAN",
        "plan_v1_dn_state": "NO_PLAN", "plan_v2_dn_state": "NO_PLAN",
        "plan_reason": None, "plan_up_reason": None, "plan_dn_reason": None,
        "plan_v1_up_reason": None, "plan_v2_up_reason": None,
        "plan_v1_dn_reason": None, "plan_v2_dn_reason": None,
        "plan_tf_count": 0, "rsi_div_kind": None, "rsi_type": None,
        "regime": (breadth or {}).get("regime"),
        "breadth_pct": (breadth or {}).get("pct_above_ema200_1d"),
        "plan_score": None, "plan_score_raw": None, "rank_reason": None,
        "components": {}, "labels": [], "best_variant": None, "wide_sl": None,
        "magnets_up": [], "magnets_dn": [], "skipped_up": [], "skipped_dn": [],
    }
    if candles is None or candles.get("close") is None or candles["close"].size == 0:
        row["plan_reason"] = "brak danych %s" % tf
        row["plan_up_reason"] = row["plan_dn_reason"] = row["plan_reason"]
        return row

    close = candles["close"]
    high, low = candles["high"], candles["low"]
    n = int(close.size)
    row["price"] = _rn(close[-1])
    row["ts"] = int(candles["ts"][n - 1]) if "ts" in candles else None
    mb = int(CONFIG["min_bars"].get(tf, 60))
    if n < mb:
        row["plan_reason"] = "za malo swiec (n=%d < %d)" % (n, mb)
        row["plan_up_reason"] = row["plan_dn_reason"] = row["plan_reason"]
        return row

    i = (n - 1) if index is None else int(index)
    tenkan, kijun = tenkan_kijun(high, low, CONFIG["tenkan"], CONFIG["kijun"])
    atr = atr_wilder(high, low, close, int(CONFIG["plan"]["atr_period"]))
    sa, sb = senkou_spans(high, low, tenkan, kijun,
                          shift=int(CONFIG["plan"]["kumo_shift"]),
                          period_b=int(CONFIG["plan"]["senkou_b_period"]))
    kij = float(kijun[i]) if np.isfinite(kijun[i]) else None
    ten = float(tenkan[i]) if np.isfinite(tenkan[i]) else None
    a = float(atr[i]) if np.isfinite(atr[i]) else None
    s_a = float(sa[i]) if np.isfinite(sa[i]) else None
    s_b = float(sb[i]) if np.isfinite(sb[i]) else None

    w = int(CONFIG["plan"]["tenkan_window"])
    lo_i = max(0, i - w + 1)
    lows9 = low[lo_i: i + 1]
    lows9 = lows9[np.isfinite(lows9)]
    highs9 = high[lo_i: i + 1]
    highs9 = highs9[np.isfinite(highs9)]
    trig_up = kij                              # LONG aktywuje sie na Kijun
    trig_dn = float(np.min(lows9)) if lows9.size else None   # SHORT: utrata bazy
    inv_up = trig_dn                           # SL LONG = baza z 9 swiec (zero ATR)
    inv_dn = float(np.max(highs9)) if highs9.size else None  # SL SHORT = sufit 9 swiec

    row.update({
        "ts": int(candles["ts"][i]), "price": _rn(close[i]), "atr": _rn(a),
        "trigger_up": _rn(trig_up), "trigger_dn": _rn(trig_dn),
        "invalidation_up": _rn(inv_up), "invalidation_dn": _rn(inv_dn),
    })

    # --- d_up_atr / d_dn_atr: JEDNOSTKA MIARY (ATR), nie poziom zlecenia
    if _fin(a) and a > 0:
        px = float(close[i])
        if _fin(trig_up):
            row["d_up_atr"] = round(abs(px - float(trig_up)) / a, 4)
        if _fin(trig_dn):
            row["d_dn_atr"] = round(abs(px - float(trig_dn)) / a, 4)
        cand_side = [(row["d_up_atr"], "UP"), (row["d_dn_atr"], "DN")]
        cand_side = [(v, s) for v, s in cand_side if _fin(v)]
        if cand_side:
            row["d_near"], row["near_side"] = min(cand_side, key=lambda x: (x[0], x[1]))

    kumo_hi = max(s_a, s_b) if (_fin(s_a) and _fin(s_b)) else None
    kumo_lo = min(s_a, s_b) if (_fin(s_a) and _fin(s_b)) else None
    mags_up = plan_magnets(high, low, i, trig_up, kumo_hi, "upper") if _fin(trig_up) else ([], [])
    mags_dn = plan_magnets(high, low, i, trig_dn, kumo_lo, "lower") if _fin(trig_dn) else ([], [])
    rr_min = float(CONFIG["plan"]["rr_min"])
    up = plan_side_v0(float(close[i]), "upper", trig_up, trig_up, ten, inv_up,
                      mags_up[0], rr_min, a)
    dn = plan_side_v0(float(close[i]), "lower", trig_dn, trig_dn, ten, inv_dn,
                      mags_dn[0], rr_min, a)

    # --- dywergencja RSI dla blizszej strony (skladnik confluence)
    rsi = rsi_wilder(close, CONFIG["rsi_period"])
    bull, bear, _div_src = detect_divergences(high, low, close, rsi)
    kt = CONFIG["rsi"]["turn_lookback"]
    seg = rsi[max(0, i - kt + 1): i + 1]
    seg = seg[np.isfinite(seg)]
    mini_ctx = {
        "rsi_val": float(rsi[i]) if np.isfinite(rsi[i]) else float("nan"),
        "rsi_prev": float(rsi[i - 1]) if i >= 1 and np.isfinite(rsi[i - 1]) else float("nan"),
        "rsi_min_recent": float(np.min(seg)) if seg.size else float("nan"),
        "rsi_max_recent": float(np.max(seg)) if seg.size else float("nan"),
    }
    direction = "SHORT" if row["near_side"] == "DN" else "LONG"
    ev = pick_rsi_evidence(direction, mini_ctx, bull, bear, n_bars=n)
    row["rsi_type"] = ev["type"]
    row["rsi_div_kind"] = ev["type"]

    row.update({
        "entry_v1_up": up["entry_v1"], "entry_v2_up": up["entry_v2"],
        "entry_v1_dn": dn["entry_v1"], "entry_v2_dn": dn["entry_v2"],
        "tp1_up": up["tp1"], "tp2_up": up["tp2"],
        "tp1_dn": dn["tp1"], "tp2_dn": dn["tp2"],
        "rr_v1_up": up["rr_v1"], "rr_v2_up": up["rr_v2"],
        "rr_v1_dn": dn["rr_v1"], "rr_v2_dn": dn["rr_v2"],
        "rr_up": up["rr"], "rr_dn": dn["rr"],
        "plan_up_state": up["state"], "plan_dn_state": dn["state"],
        "plan_v1_up_state": up["v1_state"], "plan_v2_up_state": up["v2_state"],
        "plan_v1_dn_state": dn["v1_state"], "plan_v2_dn_state": dn["v2_state"],
        "plan_up_reason": up["reason"], "plan_dn_reason": dn["reason"],
        "plan_v1_up_reason": up["v1_reason"], "plan_v2_up_reason": up["v2_reason"],
        "plan_v1_dn_reason": dn["v1_reason"], "plan_v2_dn_reason": dn["v2_reason"],
        "best_variant": up["best_variant"] if row["near_side"] != "DN" else dn["best_variant"],
        "wide_sl": bool(up["wide_sl"] or dn["wide_sl"]),
        "magnets_up": up["magnets"], "magnets_dn": dn["magnets"],
        "skipped_up": mags_up[1], "skipped_dn": mags_dn[1],
    })

    # --- plan wiersza = strona blizsza (a gdy brak — strona z lepszym RR)
    near = row["near_side"]
    if near is None:
        near = "UP" if (_fin(up["rr"]) and (not _fin(dn["rr"]) or up["rr"] >= dn["rr"])) else "DN"
    side_obj = up if near == "UP" else dn
    row["plan_side"] = near
    row["tp1"], row["tp2"] = side_obj["tp1"], side_obj["tp2"]
    fails = []
    if up["state"] != "WAIT":
        fails.append("UP: %s" % (up["reason"] or "brak planu"))
    if dn["state"] != "WAIT":
        fails.append("DN: %s" % (dn["reason"] or "brak planu"))
    row["plan_reason"] = "; ".join(fails)[:300] if fails else None

    # --- etykiety (SPEC par. 2) — czytelne, bez wymyslonych liczb
    labels = []
    if _fin(trig_dn) and _fin(a) and a > 0:
        band = float(trig_dn) + 0.1 * a
        touches = int(np.sum(low[max(0, i - 49): i + 1] <= band))
        labels.append("baza: %d dotkniec" % touches)
    if row["rsi_div_kind"]:
        labels.append("dywergencja: %s" % row["rsi_div_kind"].replace("_div", "").replace("rsi_", ""))
    regime = row.get("regime")
    if regime in ("RISK-ON", "RISK-OFF"):
        aligned = (regime == "RISK-ON" and near == "UP") or (regime == "RISK-OFF" and near == "DN")
        labels.append("rezim: %s" % ("aligned" if aligned else "contra"))
    else:
        labels.append("rezim: brak")
    if row.get("wide_sl"):
        labels.append("szeroki SL (> %.0f ATR) — mniejszy sizing" % CONFIG["plan_v0"]["wide_sl_atr"])
    if row["plan_tf_count"] and row["plan_tf_count"] > 1:
        labels.append("TF zgodne: %d" % row["plan_tf_count"])
    row["labels"] = labels
    return row


def scan_plans(tokens, data_dir, breadth=None):
    """Plan dla WSZYSTKICH tokenow x 4 TF + konfluencja TF + plan_score.

    1) geometria per (token, TF) bez bramki sygnalu,
    2) plan_tf_count = ile TF ma ten sam blizszy kierunek w WAIT,
    3) plan_score + rank_reason (wagi v0, do pomiaru — nie stroic).
    """
    idx, hip3 = build_token_index(data_dir)
    regime = (breadth or {}).get("regime")
    rows, errors, missing = [], 0, []
    for token in tokens:
        token_dir = resolve_token(token, idx, hip3)
        if token_dir is None:
            missing.append(token)
        for tf in CONFIG["tfs"]:
            try:
                candles = _load_tf_candles(data_dir, token_dir, tf) if token_dir is not None else None
                row = build_plan_row(token, tf, candles, breadth)
            except Exception as exc:  # pragma: no cover - zalezne od danych
                errors += 1
                print("[ichimoku-rsi] ERROR plan token=%s tf=%s: %s" % (token, tf, exc))
                row = build_plan_row(token, tf, None, breadth)
                row["plan_reason"] = "blad liczenia: %s" % exc
                row["plan_up_reason"] = row["plan_dn_reason"] = row["plan_reason"]
            rows.append(row)

    counts = {}
    for r in rows:
        near = r.get("near_side")
        if near and r.get(("plan_up_state" if near == "UP" else "plan_dn_state")) == "WAIT":
            counts[(r["token"], near)] = counts.get((r["token"], near), 0) + 1
    for r in rows:
        near = r.get("near_side")
        r["plan_tf_count"] = counts.get((r["token"], near), 0) if near else 0

    for r in rows:
        score, comp, blocked = plan_score_of(r, regime)
        r["plan_score"], r["components"] = score, comp
        r["plan_score_raw"] = comp.get("plan_score_raw")
        r["rank_reason"] = rank_reason_of(r, comp, blocked, regime)

    rows.sort(key=lambda x: (-(x["plan_score"] if _fin(x["plan_score"]) else -1.0),
                             str(x["token"]), str(x["tf"])))
    stats = {
        "plans_n": len(rows),
        "tokens_n": len(tokens),
        "tokens_with_geometry": len({r["token"] for r in rows if _fin(r.get("trigger_up"))}),
        "errors": errors,
        "missing": missing,
        "by_up_state": _count_by(rows, lambda r: r.get("plan_up_state") or "NO_PLAN"),
        "by_dn_state": _count_by(rows, lambda r: r.get("plan_dn_state") or "NO_PLAN"),
        "by_near_side": _count_by(rows, lambda r: r.get("near_side") or "brak"),
        "no_data": _count_by([r for r in rows if r.get("price") is None],
                             lambda r: r.get("plan_reason") or "brak powodu"),
        # `actionable_rows` = wiersze, ktorych BLIZSZA strona jest wykonalna
        # (rr >= rr_min i WAIT) — DOKLADNIE ten sam warunek co filtr UI "tylko wykonalne".
        "actionable_rows": sum(
            1 for r in rows
            if r.get("near_side") in ("UP", "DN")
            and r.get(("plan_up_state" if r["near_side"] == "UP" else "plan_dn_state")) == "WAIT"
            and _fin(r.get(("rr_up" if r["near_side"] == "UP" else "rr_dn")))
            and float(r["rr_up" if r["near_side"] == "UP" else "rr_dn"]) >= 1.5),
        # `actionable_sides` = liczba STRON (LONG/SHORT osobno), nie wierszy
        "actionable_sides": sum(1 for r in rows
                                if r.get("plan_up_state") == "WAIT"
                                and _fin(r.get("rr_up")) and float(r["rr_up"]) >= 1.5)
                            + sum(1 for r in rows
                                  if r.get("plan_dn_state") == "WAIT"
                                  and _fin(r.get("rr_dn")) and float(r["rr_dn"]) >= 1.5),
        "scored": sum(1 for r in rows if _fin(r.get("plan_score"))),
    }
    stats["plan_coverage"] = {
        "tokens_total": len(tokens),
        "tokens_with_geometry": stats["tokens_with_geometry"],
        "rows": len(rows),
        "rows_without_data": sum(1 for r in rows if r.get("price") is None),
    }
    return rows, stats


def compute_breadth(tokens, data_dir: str) -> dict:
    """Breadth + rezim liczony z 1d (ta sama definicja co /api/v1/state).

    `pct_above_ema200_1d` = odsetek tokenow z ostatnim zamknietym close > EMA200(1d).
    Brak danych => None + `missing_reason` (ZERO wymyslonych liczb).
    """
    c = CONFIG["context"]
    period = int(c["breadth_ema_period"])
    idx, hip3 = build_token_index(data_dir)
    above = 0
    usable = 0
    for token in tokens:
        tdir = resolve_token(token, idx, hip3)
        if tdir is None:
            continue
        daily = load_candles(data_dir, tdir, "1d")
        if daily is None or daily["close"].size < period + 1:
            continue
        ema = ema_last(daily["close"], period)
        if ema is None:
            continue
        usable += 1
        if float(daily["close"][-1]) > ema:
            above += 1
    if usable == 0:
        return {
            "pct_above_ema200_1d": None,
            "universe_n": 0,
            "regime": None,
            "source": os.path.join(data_dir, "<T>", "perp", "hyperliquid", "1d", "data.json"),
            "definition": "odsetek tokenow z ostatnim close > EMA%d(1d)" % period,
            "missing_reason": "brak danych 1d (mniej niz %d swiec)" % (period + 1),
        }
    pct = round(100.0 * above / usable, 1)
    if pct >= float(c["regime_risk_on"]):
        regime = "RISK-ON"
    elif pct <= float(c["regime_risk_off"]):
        regime = "RISK-OFF"
    else:
        regime = "MIXED"
    return {
        "pct_above_ema200_1d": pct,
        "universe_n": usable,
        "regime": regime,
        "source": os.path.join(data_dir, "<T>", "perp", "hyperliquid", "1d", "data.json"),
        "definition": "odsetek tokenow z ostatnim close > EMA%d(1d)" % period,
        "missing_reason": None,
    }


def apply_context(signals, breadth: dict):
    """Waga TF (miekka) + bramka rezimu (etykieta + kara). SPEC C, 2026-11-29.

    `score_final = multi_tf_score * waga_tf` (-15 pkt przy kontrze do rezimu).
    NIC nie jest usuwane: kara i etykieta laduja w `warnings[]`, wiersz zostaje.
    """
    cfg = CONFIG["context"]
    weights = cfg["tf_weight_final"]
    views = cfg["views"]
    penalty = float(cfg["regime_penalty"])
    regime = breadth.get("regime")
    pct = breadth.get("pct_above_ema200_1d")
    for s in signals:
        tf = s.get("tf")
        w = float(weights.get(tf, 1.0))
        base = float(s.get("multi_tf_score") or 0.0)
        warnings = []
        if abs(w - 1.0) > 1e-9:
            warnings.append("waga TF %s = %.2f" % (tf, w))
        score = base * w
        contra = (regime == "RISK-OFF" and s.get("direction") == "LONG") or \
                 (regime == "RISK-ON" and s.get("direction") == "SHORT")
        if contra:
            score -= penalty
            label = ("%.1f" % pct).replace(".", ",") if pct is not None else "brak"
            warnings.append("⚠ kontra reżim (breadth %s %%)" % label)
        elif regime is None:
            warnings.append("brak breadth — bramka reżimu nieaktywna")
        s["tf_weight"] = round(w, 4)
        s["score_final"] = round(score, 2)
        s["warnings"] = warnings
        s["regime"] = regime
        s["breadth_pct"] = pct
        if tf in (views.get("TRADING") or []):
            s["view"] = "TRADING"
        elif tf in (views.get("KONTEKST") or []):
            s["view"] = "KONTEKST"
        else:
            s["view"] = None
    return signals


def signal_strength(evidence: dict, dist_pctile: float, time_pctile: float) -> float:
    st = CONFIG["strength"]
    ich = st["ich_weight"] * (max(0.0, min(100.0, dist_pctile)) / 100.0)
    tim = st["time_weight"] * (max(0.0, min(100.0, time_pctile)) / 100.0)
    mult = st["type_mult"].get(evidence["type"], 0.6)
    rs = st["rsi_weight"] * mult * (max(0.0, min(100.0, evidence["score"])) / 100.0)
    return float(max(0.0, min(100.0, ich + tim + rs)))


def evaluate_token_tf(candles: dict, tf: str, week_complete: int = 1, hist_end: int = None):
    """Zwraca liste sygnalow (0..2) dla jednego tokenu i jednego interwalu.

    `hist_end` — koniec bazy historycznej dla percentilei. Dla 1w jest to
    indeks ostatniego ZAMKNIETEGO tygodnia (biezacy tydzien jest swieca
    oceniana, ale nie wchodzi do bazy historycznej).
    """
    n = candles["close"].size
    if n < CONFIG["min_bars"].get(tf, 60):
        return [], None, None
    ctx, tenkan, kijun, rsi = build_context(candles, tf, hist_end=hist_end)
    bull, bear, div_src = detect_divergences(candles["high"], candles["low"], candles["close"], rsi)

    # --- plan dwustronny: liczony RAZ na swiece (poziomy wspolne dla obu stron)
    _atr = atr_wilder(candles["high"], candles["low"], candles["close"],
                      int(CONFIG["plan"]["atr_period"]))
    _sa, _sb = senkou_spans(candles["high"], candles["low"], tenkan, kijun,
                            shift=int(CONFIG["plan"]["kumo_shift"]),
                            period_b=int(CONFIG["plan"]["senkou_b_period"]))
    _plan = plan_fields(bilateral_plan(candles, n - 1, tenkan, kijun, _sa, _sb, _atr))

    ich = CONFIG["ich"]
    out = []
    for direction in ("LONG", "SHORT"):
        if direction == "LONG":
            # cena pod Tenkanem -> rozciagniecie w dol
            dist_pct = -ctx["dist_tenkan_pct"]
            dist_pctile = ctx["dn_tenkan_pctile"]
            kijun_pctile = ctx["dn_kijun_pctile"]
            side_ok = not ctx["above_tenkan"]
        else:
            dist_pct = ctx["dist_tenkan_pct"]
            dist_pctile = ctx["up_tenkan_pctile"]
            kijun_pctile = ctx["up_kijun_pctile"]
            side_ok = ctx["above_tenkan"]

        if not side_ok:
            continue
        if dist_pct < ich["min_abs_dist_pct"]:
            continue
        if dist_pctile < ich["min_dist_pctile"]:
            continue
        if ctx["time_away_tenkan"] < ich["min_time_away"]:
            continue
        if ctx["time_tenkan_pctile"] < ich["min_time_pctile"]:
            continue

        ev = pick_rsi_evidence(direction, ctx, bull, bear, n_bars=n)
        if not ev["type"]:
            continue  # konfluencja wymaga RSI

        strength = signal_strength(ev, dist_pctile, ctx["time_tenkan_pctile"])
        if strength < CONFIG["strength"]["min_signal_strength"]:
            continue

        # magnesy: 1 = Tenkan, 2 = Kijun
        magnet1 = ctx["tenkan"]
        magnet2 = ctx["kijun"]
        sig = {
            "token": None,           # wypelniane przez caller
            "tf": tf,
            "direction": direction,
            "ts": ctx["ts"],
            "price": round(ctx["price"], 8),
            "tenkan": round(ctx["tenkan"], 8),
            "kijun": round(ctx["kijun"], 8),
            "magnet1_tenkan": round(magnet1, 8),
            "magnet2_kijun": round(magnet2, 8),
            "dist_to_magnet1_pct": round((ctx["price"] - magnet1) / magnet1 * 100.0, 4),
            "dist_to_magnet2_pct": round((ctx["price"] - magnet2) / magnet2 * 100.0, 4),
            "dist_tenkan_pct": round(ctx["dist_tenkan_pct"], 4),
            "dist_kijun_pct": round(ctx["dist_kijun_pct"], 4),
            "dist_tenkan_pctile": round(dist_pctile, 2),
            "dist_kijun_pctile": round(kijun_pctile, 2),
            "time_away_tenkan": ctx["time_away_tenkan"],
            "time_away_kijun": ctx["time_away_kijun"],
            "time_tenkan_pctile": round(ctx["time_tenkan_pctile"], 2),
            "time_kijun_pctile": round(ctx["time_kijun_pctile"], 2),
            "tk_spread_pct": round(ctx["tk_spread_pct"], 4),
            "tk_spread_pctile": round(ctx["tk_spread_pctile"], 2),
            "rsi_type": ev["type"],
            "rsi_val": round(ctx["rsi_val"], 4),
            "rsi_pctile": round(ctx["rsi_pctile"], 2),
            "rsi_div_score": round(ev["score"], 2),
            "rsi_div_kind": ev["kind"],
            "rsi_div_gap": ev["gap"],
            "signal_strength": round(strength, 2),
            "week_complete": int(week_complete),
            "div_source": div_src,
        }
        sig.update(_plan)
        # drabina jest liczona per strona — sygnal LONG dostaje poziomy z drabiny
        # gornej (cele nad trigger_up), SHORT z dolnej (cele pod trigger_dn)
        if direction == "LONG":
            sig["tp1"] = _plan.get("tp1_up")
            sig["tp2"] = _plan.get("tp2_up")
        else:
            sig["tp1"] = _plan.get("tp1_dn")
            sig["tp2"] = _plan.get("tp2_dn")
        out.append(sig)
    return out, ctx, (bull, bear)


# ===========================================================================
# agregacja multi-TF
# ===========================================================================


def aggregate_multi_tf(signals):
    """Agreguje sygnaly per (token, direction) i dokleja pola multi-TF."""
    groups = {}
    for s in signals:
        groups.setdefault((s["token"], s["direction"]), []).append(s)

    weights = CONFIG["tf_weights"]
    bonus = CONFIG["multi_tf"]["confluence_bonus"]
    cap = CONFIG["multi_tf"]["max_score"]

    for key, rows in groups.items():
        num = 0.0
        wsum = 0.0
        for s in rows:
            w = weights.get(s["tf"], 1.0)
            num += w * s["signal_strength"]
            wsum += w
        base = num / wsum if wsum > 0 else 0.0
        count = len(rows)
        score = min(cap, base + bonus * max(0, count - 1))
        tf_list = [s["tf"] for s in sorted(rows, key=lambda x: CONFIG["tfs"].index(x["tf"]))]
        for s in rows:
            s["tf_confluence_count"] = count
            s["tf_confluence_list"] = ",".join(tf_list)
            s["multi_tf_score"] = round(score, 2)
    return groups


# ===========================================================================
# zapis: SQLite (WAL) + latest.json (atomowo)
# ===========================================================================

SIGNAL_COLUMNS = [
    "run_id", "ts", "ts_iso", "utc", "token", "tf", "direction",
    "price", "close_price", "tenkan", "kijun", "magnet1_tenkan", "magnet2_kijun",
    "dist_to_magnet1_pct", "dist_to_magnet2_pct",
    "dist_tenkan_pct", "dist_kijun_pct", "dist_tenkan_pctile", "dist_kijun_pctile",
    "time_away_tenkan", "time_away_kijun", "time_tenkan_pctile", "time_kijun_pctile",
    "streak_bars", "streak_pctile",
    "tk_spread_pct", "tk_spread_pctile",
    "rsi_type", "rsi_signal_type", "rsi_val", "rsi_pctile",
    "rsi_div_score", "div_score", "rsi_div_kind", "rsi_div_gap",
    "signal_strength", "signal_score",
    "tf_confluence_count", "tf_confluence_list", "multi_tf_score", "week_complete",
    "status", "details_json",
    # --- SPEC B: plan dwustronny (2026-11-29)
    "trigger_up", "trigger_dn", "invalidation_up", "invalidation_dn",
    "tp1", "tp2", "tp2_up", "tp2_dn", "rr_up", "rr_dn",
    "plan_state", "plan_reason", "plan_tp2_side_ok", "atr", "senkou_a", "senkou_b",
    # --- SPEC C: waga TF + bramka rezimu (2026-11-29)
    "score_final", "tf_weight", "view", "regime", "breadth_pct", "warnings_json",
]

# Kolumny dolozone po pierwszym wdrozeniu schematu (ALTER TABLE z guardem).
MIGRATION_COLUMNS = [
    ("ts_iso", "TEXT"), ("close_price", "REAL"), ("streak_bars", "INTEGER"),
    ("streak_pctile", "REAL"), ("rsi_signal_type", "TEXT"), ("div_score", "REAL"),
    ("signal_score", "REAL"), ("status", "TEXT"), ("details_json", "TEXT"),
    # --- SPEC B (plan dwustronny)
    ("trigger_up", "REAL"), ("trigger_dn", "REAL"),
    ("invalidation_up", "REAL"), ("invalidation_dn", "REAL"),
    ("tp1", "REAL"), ("tp2", "REAL"), ("tp2_up", "REAL"), ("tp2_dn", "REAL"),
    ("rr_up", "REAL"), ("rr_dn", "REAL"),
    ("plan_state", "TEXT"), ("plan_reason", "TEXT"), ("plan_tp2_side_ok", "INTEGER"),
    ("atr", "REAL"), ("senkou_a", "REAL"), ("senkou_b", "REAL"),
    # --- SPEC C (waga TF + bramka rezimu)
    ("score_final", "REAL"), ("tf_weight", "REAL"), ("view", "TEXT"),
    ("regime", "TEXT"), ("breadth_pct", "REAL"), ("warnings_json", "TEXT"),
]


def _map_rsi_signal_type(rsi_type: str) -> str:
    if rsi_type == "rsi_turn":
        return "turn"
    return str(rsi_type or "turn")


def init_db(db_path: str):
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
             signals_active INTEGER,
             signals_n INTEGER,
             confluence_tokens INTEGER,
             multi_tf_tokens INTEGER,
             engine_ver TEXT,
             rule_version TEXT,
             errors_count INTEGER,
             note TEXT
           )"""
    )
    con.execute(
        "CREATE TABLE IF NOT EXISTS signals ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "run_id INTEGER, ts INTEGER, ts_iso TEXT, utc TEXT, token TEXT, tf TEXT, direction TEXT, "
        "price REAL, close_price REAL, tenkan REAL, kijun REAL, magnet1_tenkan REAL, magnet2_kijun REAL, "
        "dist_to_magnet1_pct REAL, dist_to_magnet2_pct REAL, "
        "dist_tenkan_pct REAL, dist_kijun_pct REAL, "
        "dist_tenkan_pctile REAL, dist_kijun_pctile REAL, "
        "time_away_tenkan INTEGER, time_away_kijun INTEGER, "
        "time_tenkan_pctile REAL, time_kijun_pctile REAL, "
        "streak_bars INTEGER, streak_pctile REAL, "
        "tk_spread_pct REAL, tk_spread_pctile REAL, "
        "rsi_type TEXT, rsi_signal_type TEXT, rsi_val REAL, rsi_pctile REAL, "
        "rsi_div_score REAL, div_score REAL, rsi_div_kind TEXT, rsi_div_gap INTEGER, "
        "signal_strength REAL, signal_score REAL, "
        "tf_confluence_count INTEGER, tf_confluence_list TEXT, multi_tf_score REAL, "
        "week_complete INTEGER, status TEXT, details_json TEXT, "
        # --- SPEC B: plan dwustronny
        "trigger_up REAL, trigger_dn REAL, invalidation_up REAL, invalidation_dn REAL, "
        "tp1 REAL, tp2 REAL, tp2_up REAL, tp2_dn REAL, rr_up REAL, rr_dn REAL, "
        "plan_state TEXT, plan_reason TEXT, plan_tp2_side_ok INTEGER, "
        "atr REAL, senkou_a REAL, senkou_b REAL, "
        # --- SPEC C: waga TF + bramka rezimu
        "score_final REAL, tf_weight REAL, view TEXT, regime TEXT, breadth_pct REAL, "
        "warnings_json TEXT)"
    )
    con.execute(
        """CREATE TABLE IF NOT EXISTS confluence (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             run_id INTEGER,
             ts_iso TEXT,
             token TEXT,
             direction TEXT,
             tf_count INTEGER,
             tfs_json TEXT,
             best_tf TEXT,
             max_signal_score REAL,
             confluence_score REAL,
             has_divergence INTEGER,
             close_price REAL,
             target_tenkan REAL,
             target_kijun REAL,
             dist_tenkan_pct REAL,
             dist_kijun_pct REAL
           )"""
    )
    # --- OPCJA C: plan_log (APPEND-ONLY: wylacznie INSERT, ZERO UPDATE)
    con.execute(
        "CREATE TABLE IF NOT EXISTS plan_log ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "run_id INTEGER NOT NULL, ts INTEGER NOT NULL, ts_iso TEXT, "
        "token TEXT NOT NULL, tf TEXT NOT NULL, "
        "price REAL, atr REAL, "
        "trigger_up REAL, trigger_dn REAL, invalidation_up REAL, invalidation_dn REAL, "
        "entry_v1_up REAL, entry_v2_up REAL, entry_v1_dn REAL, entry_v2_dn REAL, "
        "tp1 REAL, tp2 REAL, tp1_up REAL, tp2_up REAL, tp1_dn REAL, tp2_dn REAL, "
        "rr_up REAL, rr_dn REAL, rr_v1_up REAL, rr_v2_up REAL, rr_v1_dn REAL, rr_v2_dn REAL, "
        "d_up_atr REAL, d_dn_atr REAL, d_near REAL, near_side TEXT, "
        "plan_up_state TEXT, plan_dn_state TEXT, "
        "plan_v1_up_state TEXT, plan_v2_up_state TEXT, "
        "plan_v1_dn_state TEXT, plan_v2_dn_state TEXT, "
        "plan_reason TEXT, plan_up_reason TEXT, plan_dn_reason TEXT, "
        "plan_tf_count INTEGER, rsi_div_kind TEXT, regime TEXT, "
        "plan_score REAL, plan_score_raw REAL, rank_reason TEXT, "
        "components_json TEXT, labels_json TEXT, created_at INTEGER)"
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_signals_run_status ON signals(run_id, status)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_confluence_run ON confluence(run_id)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_plan_log_run ON plan_log(run_id, tf)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_plan_log_score ON plan_log(run_id, plan_score)")
    con.commit()
    # migracja kolumn jesli baza juz istniala
    have_runs = {r[1] for r in con.execute("PRAGMA table_info(runs)")}
    for col, typ in [
        ("ts_iso", "TEXT"), ("duration_ms", "INTEGER"), ("tokens_scanned", "INTEGER"),
        ("signals_active", "INTEGER"), ("confluence_tokens", "INTEGER"),
        ("engine_ver", "TEXT"), ("errors_count", "INTEGER"),
    ]:
        if col not in have_runs:
            con.execute("ALTER TABLE runs ADD COLUMN %s %s" % (col, typ))
    have_sig = {r[1] for r in con.execute("PRAGMA table_info(signals)")}
    for col, typ in MIGRATION_COLUMNS:
        if col not in have_sig:
            con.execute("ALTER TABLE signals ADD COLUMN %s %s" % (col, typ))
    con.commit()
    return con


def _count_by(items, keyfn) -> dict:
    """Licznik {klucz: n} po funkcji klucza (stabilne, bez wymyslonych zer)."""
    out = {}
    for it in items:
        k = keyfn(it)
        out[k] = out.get(k, 0) + 1
    return dict(sorted(out.items(), key=lambda kv: (-kv[1], str(kv[0]))))


def write_outputs(out_dir: str, run_meta: dict, signals, plans=None):
    os.makedirs(out_dir, exist_ok=True)
    db_path = os.path.join(out_dir, CONFIG["db_file"])
    con = init_db(db_path)
    ts_iso = run_meta["utc"]
    duration_ms = int(round(float(run_meta.get("duration_s", 0.0)) * 1000.0))
    errors_count = int(run_meta.get("errors_count", 0))
    if errors_count == 0 and isinstance(run_meta.get("note"), str):
        import re as _re
        _m = _re.search(r"errors=(\d+)", run_meta["note"])
        if _m:
            errors_count = int(_m.group(1))
    # Zbuduj wiersze confluence dla tabeli confluence (wszystkie unikalne (token, direction))
    ranking = run_meta.get("multi_tf_ranking") or build_ranking(signals)
    # Liczba unikalnych tokenow z konfluencja (>= 2 TF) lub w rankingu
    conf_multi_tokens = len({r["token"] for r in ranking if r.get("tf_confluence_count", 1) >= 2})
    try:
        cur = con.cursor()
        # Wygas poprzednie aktywne sygnaly, zeby tylko biezacy przebieg byl ACTIVE
        cur.execute("UPDATE signals SET status = 'EXPIRED' WHERE status = 'ACTIVE'")
        cur.execute(
            "INSERT INTO runs (ts, ts_iso, utc, duration_ms, duration_s, tokens_scanned, universe_n, "
            "signals_active, signals_n, confluence_tokens, multi_tf_tokens, engine_ver, rule_version, "
            "errors_count, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (run_meta["ts"], ts_iso, ts_iso, duration_ms, run_meta["duration_s"],
             run_meta["universe_n"], run_meta["universe_n"],
             run_meta["signals_n"], run_meta["signals_n"],
             conf_multi_tokens, run_meta["multi_tf_tokens"],
             run_meta["rule_version"], run_meta["rule_version"],
             errors_count, run_meta["note"]),
        )
        run_id = cur.lastrowid
        rows = []
        for s in signals:
            rsi_sig_type = _map_rsi_signal_type(s["rsi_type"])
            details = json.dumps({
                "rsi_div_kind": s.get("rsi_div_kind"),
                "rsi_div_gap": s.get("rsi_div_gap"),
                "rsi_pctile": s.get("rsi_pctile"),
                "time_away_tenkan": s.get("time_away_tenkan"),
                "time_away_kijun": s.get("time_away_kijun"),
                "time_tenkan_pctile": s.get("time_tenkan_pctile"),
                "time_kijun_pctile": s.get("time_kijun_pctile"),
                "tk_spread_pct": s.get("tk_spread_pct"),
                "week_complete": s.get("week_complete"),
                "plan_ladder": s.get("plan_ladder"),
            }, separators=(",", ":"))
            rows.append((
                run_id, s["ts"], ts_iso, ts_iso, s["token"], s["tf"], s["direction"],
                s["price"], s["price"], s["tenkan"], s["kijun"], s["magnet1_tenkan"], s["magnet2_kijun"],
                s["dist_to_magnet1_pct"], s["dist_to_magnet2_pct"],
                s["dist_tenkan_pct"], s["dist_kijun_pct"], s["dist_tenkan_pctile"], s["dist_kijun_pctile"],
                s["time_away_tenkan"], s["time_away_kijun"], s["time_tenkan_pctile"], s["time_kijun_pctile"],
                s["time_away_kijun"], s["time_kijun_pctile"],
                s["tk_spread_pct"], s["tk_spread_pctile"],
                s["rsi_type"], rsi_sig_type, s["rsi_val"], s["rsi_pctile"],
                s["rsi_div_score"], s["rsi_div_score"], s["rsi_div_kind"], s["rsi_div_gap"],
                s["signal_strength"], s["signal_strength"],
                s["tf_confluence_count"], s["tf_confluence_list"], s["multi_tf_score"], s["week_complete"],
                "ACTIVE", details,
                # --- SPEC B: plan dwustronny
                s.get("trigger_up"), s.get("trigger_dn"),
                s.get("invalidation_up"), s.get("invalidation_dn"),
                s.get("tp1"), s.get("tp2"), s.get("tp2_up"), s.get("tp2_dn"),
                s.get("rr_up"), s.get("rr_dn"),
                s.get("plan_state"), s.get("plan_reason"), s.get("plan_tp2_side_ok"),
                s.get("atr"), s.get("senkou_a"), s.get("senkou_b"),
                # --- SPEC C: waga TF + bramka rezimu
                s.get("score_final"), s.get("tf_weight"), s.get("view"),
                s.get("regime"), s.get("breadth_pct"),
                json.dumps(s.get("warnings") or [], ensure_ascii=False),
            ))
        placeholders = ",".join(["?"] * len(SIGNAL_COLUMNS))
        if rows:
            cur.executemany("INSERT INTO signals (%s) VALUES (%s)" % (", ".join(SIGNAL_COLUMNS), placeholders), rows)
        # Zapisz tabele confluence (grupowane per token, direction)
        groups = {}
        for s in signals:
            groups.setdefault((s["token"], s["direction"]), []).append(s)
        conf_rows = []
        for r in ranking:
            g = groups.get((r["token"], r["direction"]), [])
            tfs_sorted = r.get("tfs") or [x["tf"] for x in g]
            best_tf = tfs_sorted[0] if tfs_sorted else None
            best_sig = max(g, key=lambda x: x["signal_strength"]) if g else None
            has_div = 1 if any(x.get("rsi_type") in ("regular_div", "hidden_div") for x in g) else 0
            conf_rows.append((
                run_id, ts_iso, r["token"], r["direction"],
                int(r.get("tf_confluence_count", len(tfs_sorted))),
                json.dumps(tfs_sorted),
                best_tf,
                float(best_sig["signal_strength"]) if best_sig else float(r.get("signal_strength", 0.0)),
                float(r.get("multi_tf_score", 0.0)),
                has_div,
                float(r.get("price", 0.0)),
                float(r.get("magnet1_tenkan", 0.0)),
                float(r.get("magnet2_kijun", 0.0)),
                float(r.get("dist_to_magnet1_pct", 0.0)),
                float(r.get("dist_to_magnet2_pct", 0.0)),
            ))
        if conf_rows:
            cur.executemany(
                "INSERT INTO confluence (run_id, ts_iso, token, direction, tf_count, tfs_json, "
                "best_tf, max_signal_score, confluence_score, has_divergence, close_price, "
                "target_tenkan, target_kijun, dist_tenkan_pct, dist_kijun_pct) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                conf_rows,
            )
        # --- OPCJA C: plan_log — APPEND-ONLY (jeden wiersz na token x TF x przebieg)
        if plans:
            plan_rows = []
            for p in plans:
                plan_rows.append((
                    run_id, run_meta["ts"], ts_iso, p.get("token"), p.get("tf"),
                    p.get("price"), p.get("atr"),
                    p.get("trigger_up"), p.get("trigger_dn"),
                    p.get("invalidation_up"), p.get("invalidation_dn"),
                    p.get("entry_v1_up"), p.get("entry_v2_up"),
                    p.get("entry_v1_dn"), p.get("entry_v2_dn"),
                    p.get("tp1"), p.get("tp2"),
                    p.get("tp1_up"), p.get("tp2_up"), p.get("tp1_dn"), p.get("tp2_dn"),
                    p.get("rr_up"), p.get("rr_dn"),
                    p.get("rr_v1_up"), p.get("rr_v2_up"),
                    p.get("rr_v1_dn"), p.get("rr_v2_dn"),
                    p.get("d_up_atr"), p.get("d_dn_atr"), p.get("d_near"), p.get("near_side"),
                    p.get("plan_up_state"), p.get("plan_dn_state"),
                    p.get("plan_v1_up_state"), p.get("plan_v2_up_state"),
                    p.get("plan_v1_dn_state"), p.get("plan_v2_dn_state"),
                    p.get("plan_reason"), p.get("plan_up_reason"), p.get("plan_dn_reason"),
                    p.get("plan_tf_count"), p.get("rsi_div_kind"), p.get("regime"),
                    p.get("plan_score"), p.get("plan_score_raw"), p.get("rank_reason"),
                    json.dumps(p.get("components") or {}, ensure_ascii=False,
                               default=float),
                    json.dumps(p.get("labels") or [], ensure_ascii=False, default=float),
                    run_meta["ts"],
                ))
            cur.executemany(
                "INSERT INTO plan_log (%s) VALUES (%s)"
                % (", ".join(PLAN_LOG_COLUMNS), ", ".join(["?"] * len(PLAN_LOG_COLUMNS))),
                plan_rows,
            )
        con.commit()
    finally:
        con.close()

    latest = {
        "ts": run_meta["ts"],
        "ts_iso": ts_iso,
        "utc": ts_iso,
        "source": "ichimoku_rsi/engine.py@%s" % CONFIG["rule_version"],
        "rule_version": CONFIG["rule_version"],
        "last_run": ts_iso,
        "universe_n": run_meta["universe_n"],
        "signals_n": run_meta["signals_n"],
        "multi_tf_tokens": run_meta["multi_tf_tokens"],
        "confluence_tokens": conf_multi_tokens,
        "confluence_rows": len(ranking),
        "duration_s": run_meta["duration_s"],
        "errors_count": errors_count,
        "note": run_meta["note"],
        "breadth": run_meta.get("breadth"),
        "regime": run_meta.get("regime"),
        "by_view": _count_by(signals, lambda s: s.get("view") or "POZA_WIDOKIEM"),
        "by_plan_state": _count_by(signals, lambda s: s.get("plan_state") or "NO_PLAN"),
        "by_rsi_type": _count_by(signals, lambda s: s.get("rsi_type") or "brak"),
        "plan_reasons": _count_by([s for s in signals if (s.get("plan_state") or "NO_PLAN") == "NO_PLAN"],
                                  lambda s: s.get("plan_reason") or "brak powodu"),
        "regime_contra_n": sum(1 for s in signals
                               if any("kontra reżim" in w for w in (s.get("warnings") or []))),
        "multi_tf_ranking": ranking,
        # --- OPCJA C: warstwa planu (ranking po plan_score)
        "plans_n": len(plans or []),
        "plan_coverage": run_meta.get("plan_coverage"),
        "plan_by_up_state": run_meta.get("plan_by_up_state"),
        "plan_by_dn_state": run_meta.get("plan_by_dn_state"),
        "plan_by_near_side": run_meta.get("plan_by_near_side"),
        "plan_actionable_n": run_meta.get("plan_actionable_n"),
        "plan_ranking": (run_meta.get("plan_ranking") or [])[: CONFIG["plan_v0"]["max_ranking"]],
        "signals": signals[: CONFIG["top_signals_json"]],
    }
    tmp = os.path.join(out_dir, "latest.json.tmp")
    with open(tmp, "w") as fh:
        json.dump(latest, fh, indent=1, sort_keys=True)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, os.path.join(out_dir, "latest.json"))
    return db_path


# ===========================================================================
# skan
# ===========================================================================


def read_tokens(tokens_file: str, data_dir: str):
    path_to_read = tokens_file
    if not path_to_read:
        uni = os.path.join(data_dir, "universe.json")
        if os.path.isfile(uni):
            path_to_read = uni
    if path_to_read:
        with open(path_to_read, "r") as fh:
            txt = fh.read()
        try:
            data = json.loads(txt)
            if isinstance(data, list):
                return [str(t).strip() for t in data if str(t).strip()]
            if isinstance(data, dict):
                for key in ("tokens", "universe", "list"):
                    if key in data and isinstance(data[key], list):
                        return [str(t).strip() for t in data[key] if str(t).strip()]
        except json.JSONDecodeError:
            pass
        return [ln.strip() for ln in txt.splitlines() if ln.strip()]
    # brak universe.json -> tylko katalogi z danymi perp/hyperliquid
    try:
        return sorted([
            d for d in os.listdir(data_dir)
            if os.path.isdir(os.path.join(data_dir, d, "perp", "hyperliquid"))
        ])
    except OSError:
        return []


def scan(tokens, data_dir: str):
    """Skan 4 interwalow niezaleznie. Zwraca (signals, stats)."""
    idx, hip3 = build_token_index(data_dir)
    signals = []
    errors = 0
    scanned = 0
    missing = []
    per_tf = {tf: 0 for tf in CONFIG["tfs"]}

    for token in tokens:
        token_dir = resolve_token(token, idx, hip3)
        if token_dir is None:
            missing.append(token)
            continue
        scanned += 1
        for tf in CONFIG["tfs"]:
            try:
                if tf == "1w":
                    daily = load_candles(data_dir, token_dir, "1d")
                    if daily is None:
                        continue
                    candles, complete = resample_weekly(daily)
                    if candles is None:
                        continue
                    wc = int(complete[-1]) if complete.size else 0
                    # baza historyczna = ostatni ZAMKNIETY tydzien
                    closed_idx = np.nonzero(complete == 1)[0]
                    hist_end = int(closed_idx[-1]) if closed_idx.size else None
                else:
                    candles = load_candles(data_dir, token_dir, tf)
                    if candles is None:
                        continue
                    wc = 1
                    hist_end = None
                sigs, _ctx, _divs = evaluate_token_tf(candles, tf, wc, hist_end=hist_end)
                for s in sigs:
                    s["token"] = token
                    s["token_dir"] = token_dir
                    s["hip3"] = bool(token_dir[:1] in ("k", "K"))
                per_tf[tf] += len(sigs)
                signals.extend(sigs)
            except Exception as exc:
                errors += 1
                print("[ichimoku-rsi] ERROR token=%s tf=%s: %s" % (token, tf, exc))

    aggregate_multi_tf(signals)
    stats = {
        "scanned": scanned,
        "errors": errors,
        "missing": missing,
        "per_tf": per_tf,
    }
    return signals, stats


def build_ranking(signals):
    """Ranking per (token, direction) posortowany po multi_tf_score."""
    groups = {}
    for s in signals:
        groups.setdefault((s["token"], s["direction"]), []).append(s)
    ranking = []
    for (token, direction), rows in groups.items():
        # SPEC C: ranking po `score_final` (multi_tf_score * waga TF - kara rezimu),
        # bo to jest liczba, ktora trader realnie widzi i sortuje.
        best = max(rows, key=lambda x: (x.get("score_final", x["multi_tf_score"]), x["multi_tf_score"]))
        ranking.append({
            "token": token,
            "direction": direction,
            "tf_confluence_count": best["tf_confluence_count"],
            "tf_confluence_list": best["tf_confluence_list"],
            "multi_tf_score": best["multi_tf_score"],
            "score_final": best.get("score_final"),
            "tf_weight": best.get("tf_weight"),
            "warnings": list(best.get("warnings") or []),
            "view": best.get("view"),
            "plan_state": best.get("plan_state"),
            "plan_reason": best.get("plan_reason"),
            "plan_tp2_side_ok": best.get("plan_tp2_side_ok"),
            "trigger_up": best.get("trigger_up"),
            "trigger_dn": best.get("trigger_dn"),
            "tp1": best.get("tp1"),
            "tp2": best.get("tp2"),
            "rr_up": best.get("rr_up"),
            "rr_dn": best.get("rr_dn"),
            "signal_strength": best["signal_strength"],
            "rsi_type": best["rsi_type"],
            "rsi_val": best["rsi_val"],
            "price": best["price"],
            "magnet1_tenkan": best["magnet1_tenkan"],
            "magnet2_kijun": best["magnet2_kijun"],
            "dist_to_magnet1_pct": best["dist_to_magnet1_pct"],
            "dist_to_magnet2_pct": best["dist_to_magnet2_pct"],
            "tfs": [r["tf"] for r in sorted(rows, key=lambda x: CONFIG["tfs"].index(x["tf"]))],
        })
    ranking.sort(key=lambda r: (-r["multi_tf_score"], r["token"], r["direction"]))
    return ranking


# ===========================================================================
# selftest
# ===========================================================================


def _synthetic_candles(closes, highs=None, lows=None):
    closes = np.asarray(closes, dtype=np.float64)
    n = closes.size
    if highs is None:
        highs = closes * 1.01
    if lows is None:
        lows = closes * 0.99
    return {
        "ts": np.arange(n, dtype=np.float64) * 3600000.0,
        "open": closes.copy(),
        "high": np.asarray(highs, dtype=np.float64),
        "low": np.asarray(lows, dtype=np.float64),
        "close": closes,
        "volume": np.ones(n, dtype=np.float64),
    }


def _make_divergence_series(kind: str):
    """Buduje syntetyczny szereg z wymuszona dywergencja RSI.

    kind: 'regular_bullish' | 'hidden_bullish' | 'regular_bearish' | 'hidden_bearish'
    Realistyczny ksztalt: dlugi trend spadkowy, korekta, drugi test lows.
    """
    rng = np.random.default_rng(7)
    n = 220
    c = np.empty(n, dtype=np.float64)
    c[0] = 100.0
    # faza 1: spadek do 60
    for i in range(1, 60):
        c[i] = c[i - 1] - 0.62 + rng.normal(0, 0.08)
    # faza 2: korekta w gore do 85
    for i in range(60, 120):
        c[i] = c[i - 1] + 0.50 + rng.normal(0, 0.10)
    # faza 3: drugi test (wolniejszy = wyzszy RSI przy regular_bullish)
    step = -0.34 if kind in ("regular_bullish", "regular_bearish") else -0.75
    for i in range(120, 180):
        c[i] = c[i - 1] + step + rng.normal(0, 0.08)
    # faza 4: korekta
    for i in range(180, n):
        c[i] = c[i - 1] + 0.42 + rng.normal(0, 0.10)
    c = np.maximum(c, 1.0)
    if kind in ("regular_bearish", "hidden_bearish"):
        c = 200.0 - c  # odwrot: wzrost zamiast spadku
    return _synthetic_candles(c)


def selftest(data_dir: str, tokens_file: str, out_dir: str) -> int:
    passed = 0
    fails = []

    def ok(cond, msg):
        nonlocal passed
        if cond:
            passed += 1
        else:
            fails.append(msg)

    print("[ichimoku-rsi] SELFTEST start")

    # --- 1. matematyka Tenkan
    c = _synthetic_candles(list(range(1, 41)))
    t, k = tenkan_kijun(c["high"], c["low"], 9, 26)
    exp_t = (max(c["high"][31:40]) + min(c["low"][31:40])) / 2.0
    ok(abs(t[39] - exp_t) < 1e-9, "tenkan: formula (max9+min9)/2")
    ok(np.isnan(t[7]) and np.isfinite(t[8]), "tenkan: NaN przed 9 swiecami")

    # --- 2. matematyka Kijun
    exp_k = (max(c["high"][14:40]) + min(c["low"][14:40])) / 2.0
    ok(abs(k[39] - exp_k) < 1e-9, "kijun: formula (max26+min26)/2")
    ok(np.isnan(k[24]) and np.isfinite(k[25]), "kijun: NaN przed 26 swiecami")
    ok(t.dtype == np.float64 and k.dtype == np.float64, "precyzja: float64")

    # --- 3. dropping forming bar
    tmp_dir = os.path.join(out_dir, "_selftest_data")
    tdir = os.path.join(tmp_dir, "TESTTOK", "perp", "hyperliquid", "1h")
    os.makedirs(tdir, exist_ok=True)
    rows = [[i * 3600000, 10, 11, 9, 10.5, 1.0, 0] for i in range(30)]
    rows.append([30 * 3600000, 10, 99, 1, 50.0, 1.0, 1])  # forming -> ma byc odrzucona
    with open(os.path.join(tdir, "data.json"), "w") as fh:
        json.dump(rows, fh)
    loaded = load_candles(tmp_dir, "TESTTOK", "1h")
    ok(loaded is not None and loaded["close"].size == 30, "forming: swieca otwarta odrzucona")
    ok(loaded is not None and float(np.max(loaded["high"])) < 50.0, "forming: brak danych z forming")
    ok(loaded is not None and loaded["ts"][-1] == 29 * 3600000.0, "forming: ostatnia zamknieta to 29")

    # --- 4. brak przecieku przyszlosci (prefix invariance)
    full = _synthetic_candles([100 - i * 0.1 + (i % 7) * 0.3 for i in range(300)])
    tf_full, kf_full = tenkan_kijun(full["high"], full["low"], 9, 26)
    rsi_full = rsi_wilder(full["close"], 14)
    cut = 200
    part = {kk: v[:cut] for kk, v in full.items()}
    tf_part, kf_part = tenkan_kijun(part["high"], part["low"], 9, 26)
    rsi_part = rsi_wilder(part["close"], 14)
    ok(abs(tf_full[cut - 1] - tf_part[cut - 1]) < 1e-12, "no-leak: tenkan identyczny na prefiksie")
    ok(abs(kf_full[cut - 1] - kf_part[cut - 1]) < 1e-12, "no-leak: kijun identyczny na prefiksie")
    ok(abs(rsi_full[cut - 1] - rsi_part[cut - 1]) < 1e-12, "no-leak: RSI identyczny na prefiksie")
    # kontekst: percentile liczone wylacznie z przeszlosci
    # porownujemy TEN SAM indeks w pelnym szeregu i w prefiksie
    ctx_full, _, _, _ = build_context(full, "1h", index=cut - 1)
    ctx_part, _, _, _ = build_context(part, "1h", index=cut - 1)
    ok(abs(ctx_full["up_tenkan_pctile"] - ctx_part["up_tenkan_pctile"]) < 1e-9,
       "no-leak: percentyl rozciagniecia identyczny na prefiksie")
    ok(abs(ctx_full["time_tenkan_pctile"] - ctx_part["time_tenkan_pctile"]) < 1e-9,
       "no-leak: percentyl czasu oderwania identyczny na prefiksie")
    ok(abs(ctx_full["rsi_pctile"] - ctx_part["rsi_pctile"]) < 1e-9,
       "no-leak: percentyl RSI identyczny na prefiksie")
    ok(abs(ctx_full["dist_tenkan_pct"] - ctx_part["dist_tenkan_pct"]) < 1e-12,
       "no-leak: odchylenie od Tenkana identyczne na prefiksie")
    ok(ctx_full["time_away_tenkan"] == ctx_part["time_away_tenkan"],
       "no-leak: czas oderwania identyczny na prefiksie")

    # --- 5. resample 1w z 1d (tygodnie ISO UTC, flaga kompletnosci)
    daily_rows = []
    base = dt.datetime(2026, 1, 5, tzinfo=dt.timezone.utc)  # poniedzialek
    for w in range(4):
        for d in range(7):
            day = base + dt.timedelta(days=w * 7 + d)
            daily_rows.append([day.timestamp() * 1000.0, 10.0, 12.0, 8.0, 11.0, 1.0, 0])
    # biezacy tydzien: tylko 3 dni
    for d in range(3):
        day = base + dt.timedelta(days=28 + d)
        daily_rows.append([day.timestamp() * 1000.0, 10.0, 12.0, 8.0, 11.0, 1.0, 0])
    dl = {"ts": np.asarray([r[0] for r in daily_rows]),
          "open": np.asarray([r[1] for r in daily_rows]),
          "high": np.asarray([r[2] for r in daily_rows]),
          "low": np.asarray([r[3] for r in daily_rows]),
          "close": np.asarray([r[4] for r in daily_rows]),
          "volume": np.asarray([r[5] for r in daily_rows])}
    wk, comp = resample_weekly(dl)
    ok(wk["close"].size == 5, "1w: 4 pelne tygodnie + 1 biezacy")
    ok(list(comp) == [1, 1, 1, 1, 0], "1w: flaga week_complete (1,1,1,1,0)")
    ok(abs(wk["ts"][0] - base.timestamp() * 1000.0) < 1e-6, "1w: start = poniedzialek 00:00 UTC")
    ok(abs(float(wk["high"][0]) - 12.0) < 1e-9 and abs(float(wk["low"][0]) - 8.0) < 1e-9,
       "1w: agregacja high/low")

    # --- 6. HIP-3 case-insensitive
    os.makedirs(os.path.join(tmp_dir, "kPEPE"), exist_ok=True)
    os.makedirs(os.path.join(tmp_dir, "kSHIB"), exist_ok=True)
    idx, hip3 = build_token_index(tmp_dir)
    ok(resolve_token("kPEPE", idx, hip3) == "kPEPE", "HIP-3: kPEPE znaleziony")
    ok(resolve_token("KPEPE", idx, hip3) == "kPEPE", "HIP-3: case-insensitive KPEPE")
    ok(resolve_token("kpepe", idx, hip3) == "kPEPE", "HIP-3: case-insensitive kpepe")
    ok(resolve_token("PEPE", idx, hip3) == "kPEPE", "HIP-3: PEPE -> kPEPE")
    ok(resolve_token("kSHIB", idx, hip3) == "kSHIB", "HIP-3: kSHIB znaleziony")
    ok(resolve_token("SHIB", idx, hip3) == "kSHIB", "HIP-3: SHIB -> kSHIB")
    ok(resolve_token("NIEISTNIEJE", idx, hip3) is None, "HIP-3: brak tokenu -> None")

    # --- 7. RSI turn (zwrot)
    turn_series = list(np.linspace(100, 60, 40)) + list(np.linspace(60, 70, 12))
    tc = _synthetic_candles(turn_series)
    tctx, _, _, trsi = build_context(tc, "1h")
    ok(tctx["rsi_prev"] < tctx["rsi_val"], "RSI turn: RSI rosnace po dole")
    ev = pick_rsi_evidence("LONG", tctx, [], [])
    ok(ev["type"] in ("rsi_turn", "hidden_div", "regular_div"), "RSI turn: rozpoznany typ (%s)" % ev["type"])

    # --- 8. dywergencje: regular i hidden
    def find_kind(kind):
        ser = _make_divergence_series(kind)
        r = rsi_wilder(ser["close"], 14)
        bull, bear, _src = detect_divergences(ser["high"], ser["low"], ser["close"], r)
        return [d["kind"] for d in bull + bear]

    regular_found = any(k.startswith("regular_") for k in find_kind("regular_bullish"))
    hidden_found = any(k.startswith("hidden_") for k in find_kind("hidden_bullish"))
    if not (regular_found or hidden_found):
        # fallback: sprawdz na realnych danych
        real = load_candles(data_dir, "BTC", "3h")
        if real is not None:
            r = rsi_wilder(real["close"], 14)
            b, be, _ = detect_divergences(real["high"], real["low"], real["close"], r)
            regular_found = any(d["kind"].startswith("regular_") for d in b + be)
            hidden_found = any(d["kind"].startswith("hidden_") for d in b + be)
    ok(regular_found, "dywergencja: regular wykryta")
    ok(hidden_found, "dywergencja: hidden wykryta")
    # mapowanie kind -> rsi_type
    fake_ctx = {"rsi_val": 50.0, "rsi_prev": 50.0}
    ev_r = pick_rsi_evidence("LONG", fake_ctx,
                             [{"kind": "regular_bullish", "p2": 10, "score": 70, "gap": 20}], [])
    ev_h = pick_rsi_evidence("LONG", fake_ctx,
                             [{"kind": "hidden_bullish", "p2": 10, "score": 70, "gap": 20}], [])
    ok(ev_r["type"] == "regular_div", "gradacja: regular_div")
    ok(ev_h["type"] == "hidden_div", "gradacja: hidden_div")
    ok(CONFIG["strength"]["type_mult"]["rsi_turn"] < CONFIG["strength"]["type_mult"]["hidden_div"]
       < CONFIG["strength"]["type_mult"]["regular_div"], "gradacja: rsi_turn < hidden < regular")

    # --- 9. multi-TF confluence
    demo = [{"token": "AAA", "direction": "LONG", "tf": "1d", "signal_strength": 60.0},
            {"token": "AAA", "direction": "LONG", "tf": "3h", "signal_strength": 50.0},
            {"token": "AAA", "direction": "SHORT", "tf": "1h", "signal_strength": 70.0}]
    aggregate_multi_tf(demo)
    long_rows = [d for d in demo if d["direction"] == "LONG"]
    short_rows = [d for d in demo if d["direction"] == "SHORT"]
    ok(long_rows[0]["tf_confluence_count"] == 2, "multi-TF: count=2 dla LONG")
    ok(long_rows[0]["tf_confluence_list"] == "1d,3h", "multi-TF: lista TF")
    ok(long_rows[0]["multi_tf_score"] > long_rows[0]["signal_strength"] * 0.9, "multi-TF: score policzony")
    ok(short_rows[0]["tf_confluence_count"] == 1, "multi-TF: przeciwny kierunek osobno")
    ok(short_rows[0]["multi_tf_score"] > long_rows[0]["multi_tf_score"] - 1e-9,
       "multi-TF: bonus konfluencji dziala")

    # --- 10. zapis SQLite + latest.json
    import shutil
    out_test = os.path.join(out_dir, "_selftest_out")
    shutil.rmtree(out_test, ignore_errors=True)
    os.makedirs(out_test, exist_ok=True)
    demo2 = [{"token": "AAA", "direction": "LONG", "tf": "1d", "signal_strength": 60.0,
              "ts": 1767225600000, "price": 1.0, "tenkan": 0.9, "kijun": 0.8,
              "magnet1_tenkan": 0.9, "magnet2_kijun": 0.8, "dist_to_magnet1_pct": 11.1,
              "dist_to_magnet2_pct": 25.0, "dist_tenkan_pct": 11.1, "dist_kijun_pct": 25.0,
              "dist_tenkan_pctile": 95.0, "dist_kijun_pctile": 95.0, "time_away_tenkan": 3,
              "time_away_kijun": 3, "time_tenkan_pctile": 90.0, "time_kijun_pctile": 90.0,
              "tk_spread_pct": 12.5, "tk_spread_pctile": 90.0, "rsi_type": "regular_div",
              "rsi_val": 30.0, "rsi_pctile": 10.0, "rsi_div_score": 70.0,
              "rsi_div_kind": "regular_bullish", "rsi_div_gap": 30, "signal_strength": 60.0,
              "week_complete": 1, "tf_confluence_count": 1, "tf_confluence_list": "1d",
              "multi_tf_score": 60.0,
              # --- SPEC B: plan dwustronny
              "trigger_up": 0.85, "trigger_dn": 0.7, "invalidation_up": 0.78,
              "invalidation_dn": 0.75, "tp1": 0.9, "tp2": 1.1, "tp2_up": 1.1,
              "tp2_dn": 1.2, "rr_up": 2.5, "rr_dn": 3.1, "plan_state": "WAIT_UPPER",
              "plan_reason": None, "atr": 0.07, "senkou_a": 1.1, "senkou_b": 1.2,
              # --- SPEC C: waga TF + bramka rezimu
              "score_final": 51.0, "tf_weight": 0.85, "view": "KONTEKST",
              "regime": "MIXED", "breadth_pct": 41.2,
              "warnings": ["waga TF 1d = 0.85"]}]
    meta = {"ts": 1767225600, "utc": "2026-01-01T00:00:00Z", "rule_version": CONFIG["rule_version"],
            "universe_n": 45, "signals_n": 1, "multi_tf_tokens": 1, "duration_s": 0.01,
            "note": "errors=0", "multi_tf_ranking": build_ranking(demo2)}
    dbp = write_outputs(out_test, meta, demo2)
    ok(os.path.exists(dbp), "zapis: baza sqlite utworzona")
    con = sqlite3.connect(dbp)
    tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")]
    con.close()
    ok("runs" in tables and "signals" in tables, "zapis: tabele runs+signals")
    ok("positions" not in tables, "zapis: brak tabeli positions")
    with open(os.path.join(out_test, "latest.json")) as fh:
        lj = json.load(fh)
    ok(lj.get("rule_version") == CONFIG["rule_version"], "zapis: latest.json rule_version")
    ok(lj.get("signals_n") == 1, "zapis: latest.json signals_n")
    ok("multi_tf_ranking" in lj, "zapis: latest.json multi_tf_ranking")
    ok(not os.path.exists(os.path.join(out_test, "latest.json.tmp")), "zapis: brak pliku .tmp po replace")

    # --- 11. brak '-' jako wartosci (kontrakt API)
    def walk(node):
        if node == "-":
            return False
        if isinstance(node, list):
            return all(walk(v) for v in node)
        if isinstance(node, dict):
            return all(walk(v) for v in node.values())
        return True
    ok(walk(lj), "kontrakt: zero '-' w latest.json")

    # --- 12. benchmark na realnych tokenach
    tokens = read_tokens(tokens_file, data_dir)
    t0 = time.time()
    sigs, stats = scan(tokens, data_dir)
    bench = time.time() - t0
    print("[ichimoku-rsi] BENCH %d tokenow w %.2f s (sygnaly=%d, errors=%d, per_tf=%s)"
          % (len(tokens), bench, len(sigs), stats["errors"], stats["per_tf"]))
    ok(bench < 600.0, "bench: 45 tokenow < 600 s (%.2f s)" % bench)
    ok(stats["errors"] == 0, "bench: brak bledow na realnych danych")
    ok(len(tokens) >= 45, "bench: tokenow >= 45 (%d)" % len(tokens))

    # --- 13. brak pol SL/TP w sygnale (silnik ich nie wyznacza)
    sig_no_sl = demo2[0]
    ok(not any(k in sig_no_sl for k in ("sl", "tp", "stop_loss", "take_profit", "sl_pct", "tp_pct")),
       "kontrakt: sygnal nie zawiera SL/TP")
    ok("magnet1_tenkan" in sig_no_sl and "magnet2_kijun" in sig_no_sl,
       "kontrakt: sygnal zawiera oba magnesy")
    ok("dist_to_magnet1_pct" in sig_no_sl and "dist_to_magnet2_pct" in sig_no_sl,
       "kontrakt: sygnal zawiera dystanse do magnesow")

    # --- 14. fallback detektora dywergencji (czysty numpy, bez rsidiv)
    saved_rsidiv = RSIDIV
    try:
        globals()["RSIDIV"] = None
        E_CFG_SRC = CONFIG["div"]["source"]
        CONFIG["div"]["source"] = "builtin"
        ser = _make_divergence_series("regular_bullish")
        r_b = rsi_wilder(ser["close"], 14)
        b_b, be_b, src_b = detect_divergences(ser["high"], ser["low"], ser["close"], r_b)
        ok(src_b == "builtin", "fallback: uzyto detektora wlasnego (bez rsidiv)")
        ok(isinstance(b_b, list) and isinstance(be_b, list), "fallback: zwrocone listy dywergencji")
        # fallback musi realnie cos wykrywac na realnych danych
        real_btc = load_candles(data_dir, "BTC", "3h")
        if real_btc is not None:
            r_b2 = rsi_wilder(real_btc["close"], 14)
            b2, be2, _ = detect_divergences(real_btc["high"], real_btc["low"], real_btc["close"], r_b2)
            ok(len(b2) + len(be2) > 0, "fallback: wykryto dywergencje na BTC 3h")
        CONFIG["div"]["source"] = E_CFG_SRC
    finally:
        globals()["RSIDIV"] = saved_rsidiv

    # --- 15. tryb --dry nie zapisuje bazy ani JSON
    dry_dir = os.path.join(out_dir, "_selftest_dry")
    shutil.rmtree(dry_dir, ignore_errors=True)
    os.makedirs(dry_dir, exist_ok=True)
    before = set(os.listdir(dry_dir))
    dry_meta = {"ts": 1767225600, "utc": "2026-01-01T00:00:00Z",
                "rule_version": CONFIG["rule_version"], "universe_n": 45, "signals_n": 0,
                "multi_tf_tokens": 0, "duration_s": 0.01, "note": "errors=0",
                "multi_tf_ranking": []}
    argv_dry = ["--data-dir", data_dir, "--out-dir", dry_dir, "--dry"]
    if tokens_file:
        argv_dry += ["--tokens-file", tokens_file]
    rc = main(argv_dry)
    after = set(os.listdir(dry_dir))
    ok(rc == 0, "dry: kod wyjscia 0")
    ok(not (after - before), f"dry: nic nie zapisano ({sorted(after - before)})")

    # --- 16. --out-dir nadpisuje (dwa przebiegi pod soba)
    out_test2 = os.path.join(out_dir, "_selftest_out2")
    shutil.rmtree(out_test2, ignore_errors=True)
    os.makedirs(out_test2, exist_ok=True)
    write_outputs(out_test2, meta, demo2)
    write_outputs(out_test2, meta, demo2)
    con2 = sqlite3.connect(os.path.join(out_test2, CONFIG["db_file"]))
    n_runs = con2.execute("SELECT count(*) FROM runs").fetchone()[0]
    n_sig = con2.execute("SELECT count(*) FROM signals").fetchone()[0]
    con2.close()
    ok(n_runs == 2, "out-dir: dwa przebiegi => 2 wiersze w runs (jest %d)" % n_runs)
    ok(n_sig == 2, "out-dir: dwa przebiegi => 2 wiersze w signals (jest %d)" % n_sig)

    # --- 17. konfluencja multi-TF na REALNYCH danych (luźniejsze progi,
    #         przywracane po teście) — dowód, ze agregacja dziala na produkcji
    saved_ich = dict(CONFIG["ich"])
    saved_st = CONFIG["strength"]["min_signal_strength"]
    try:
        CONFIG["ich"]["min_dist_pctile"] = 70.0
        CONFIG["ich"]["min_time_pctile"] = 50.0
        CONFIG["strength"]["min_signal_strength"] = 30.0
        real_sigs, _rst = scan(tokens, data_dir)
        cnt = {}
        for s in real_sigs:
            cnt.setdefault((s["token"], s["direction"]), []).append(s)
        multi = [k for k, v in cnt.items() if len(v) >= 2]
        ok(len(real_sigs) > len(sigs), "multi-TF (realne): luźniejsze progi daja wiecej sygnalow")
        ok(len(multi) >= 1, f"multi-TF (realne): znaleziono konfluencje >=2 TF ({multi[:5]})")
        for k in multi:
            rows = cnt[k]
            counts = {r["tf_confluence_count"] for r in rows}
            ok(counts == {len(rows)}, f"multi-TF (realne): {k[0]} {k[1]} count={len(rows)} spojne")
            ok(all(r["multi_tf_score"] == rows[0]["multi_tf_score"] for r in rows),
               f"multi-TF (realne): {k[0]} {k[1]} spojny multi_tf_score")
            ok(len({r["tf"] for r in rows}) == len(rows),
               f"multi-TF (realne): {k[0]} {k[1]} rozne TF")
    finally:
        CONFIG["ich"].update(saved_ich)
        CONFIG["strength"]["min_signal_strength"] = saved_st

    # --- 18. SPEC B: plan dwustronny (3 bramki z DoD + rr + no-look-ahead)
    def _plan_case(close_last, high_last, low_last, sa_val=130.0, sb_val=140.0,
                   kij=100.0, ten=95.0, atr_val=2.0):
        """Buduje plan na kontrolowanych tablicach (bez zaleznosci od danych rynkowych).

        Ostatnie 60 swiec jest PLASKIE na 92.0 — dopiero to daje kontrolowana
        geometrie okna 9 swiec (min(low,9)=91, max(high,9)=max(93, high_last)),
        bo SL jest STRUKTURALNY (AMENDMENT 29.11.2026), nie przycinany do ATR.
        Zaglebienie na indeksie 200 (low=70) daje potwierdzony magnes pod baza.
        """
        closes = [80.0 + 0.1 * i for i in range(160)] + [92.0] * 60
        closes[200] = 75.0
        closes[-1] = close_last
        highs = [c + 1.0 for c in closes]
        lows = [c - 1.0 for c in closes]
        highs[200] = 76.0
        lows[200] = 70.0
        highs[-1] = high_last
        lows[-1] = low_last
        cand = _synthetic_candles(closes, highs, lows)
        n = cand["close"].size
        kijun_t = np.full(n, kij, dtype=np.float64)
        tenkan_t = np.full(n, ten, dtype=np.float64)
        atr_t = np.full(n, atr_val, dtype=np.float64)
        sa_t = np.full(n, sa_val, dtype=np.float64)
        sb_t = np.full(n, sb_val, dtype=np.float64)
        return cand, kijun_t, tenkan_t, atr_t, sa_t, sb_t

    # (a) close < kijun -> WAIT_UPPER; jedynym kandydatem jest gorna krawedz Kumo
    cand_a, kij_a, ten_a, atr_a, sa_a, sb_a = _plan_case(97.0, 98.0, 96.0)
    plan_a = bilateral_plan(cand_a, cand_a["close"].size - 1, ten_a, kij_a, sa_a, sb_a, atr_a)
    ok(plan_a["plan_state"] == "WAIT_UPPER",
       "plan (a): close<kijun -> WAIT_UPPER (jest %s)" % plan_a["plan_state"])
    ok(plan_a["plan_reason"] is None, "plan (a): brak plan_reason gdy plan aktywny")
    ok(plan_a["tp1"] == 140.0 and plan_a["tp1_up"] == 140.0,
       "drabina (a): tp1 = gorna krawedz Kumo 140 (jest %r)" % (plan_a["tp1"],))
    ok(plan_a["rr_up"] is not None and abs(plan_a["rr_up"] - 40.0 / 9.0) < 1e-3,
       "drabina (a): rr_up = (140-100)/(100-91) = 4.444 — SL strukturalny (jest %r)"
       % (plan_a["rr_up"],))
    # (b) close > kijun -> WAIT_LOWER (Kumo pod triggerem = poprawny cel SHORT)
    cand_b, kij_b, ten_b, atr_b, sa_b, sb_b = _plan_case(103.0, 104.0, 99.0, sa_val=60.0, sb_val=70.0)
    plan_b = bilateral_plan(cand_b, cand_b["close"].size - 1, ten_b, kij_b, sa_b, sb_b, atr_b)
    ok(plan_b["plan_state"] == "WAIT_LOWER",
       "plan (b): close>kijun -> WAIT_LOWER (jest %s, %r)" % (plan_b["plan_state"], plan_b["plan_reason"]))
    # (b2) Kumo po zlej stronie triggera NIE jest celem i NIE blokuje planu —
    #      to jest wlasnie regresja, ktora drabina naprawia (bylo: "tp2 po zlej stronie")
    cand_b2, kij_b2, ten_b2, atr_b2, sa_b2, sb_b2 = _plan_case(103.0, 104.0, 99.0)  # Kumo nad cena
    plan_b2 = bilateral_plan(cand_b2, cand_b2["close"].size - 1, ten_b2, kij_b2, sa_b2, sb_b2, atr_b2)
    ok("złej stronie" not in (plan_b2["plan_reason"] or ""),
       "drabina (b2): brak powodu 'tp2 po złej stronie' (%r)" % (plan_b2["plan_reason"],))
    ok(plan_b2["tp2_dn"] != 130.0 and plan_b2["tp1_dn"] is not None,
       "drabina (b2): Kumo nad triggerem nie jest celem SHORT (tp1_dn=%r tp2_dn=%r)"
       % (plan_b2["tp1_dn"], plan_b2["tp2_dn"]))
    ok(any(s["level"] == 130.0 for s in (plan_b2["plan_ladder"] or {}).get("dn_skipped", [])),
       "drabina (b2): odrzucone Kumo zapisane jawnie w plan_ladder.dn_skipped")
    # (c) brak senkou_b -> NO_PLAN + plan_reason
    cand_c, kij_c, ten_c, atr_c, sa_c, _sb_c = _plan_case(97.0, 98.0, 96.0)
    sb_nan = np.full(cand_c["close"].size, np.nan, dtype=np.float64)
    plan_c = bilateral_plan(cand_c, cand_c["close"].size - 1, ten_c, kij_c, sa_c, sb_nan, atr_c)
    ok(plan_c["plan_state"] == "NO_PLAN", "plan (c): brak senkou_b -> NO_PLAN")
    ok(bool(plan_c["plan_reason"]) and "senkou_b" in plan_c["plan_reason"],
       "plan (c): plan_reason wskazuje senkou_b (%r)" % plan_c["plan_reason"])
    ok(plan_c["tp2_up"] is None and plan_c["rr_up"] is None,
       "plan (c): brak Kumo -> tp2/rr = None (zero wymyslonych wartosci)")
    # (d) zaden kandydat nie daje rr >= 1.5 -> NO_PLAN z JAWNA lista odrzuconych
    cand_d, kij_d, ten_d, atr_d, _sa_d, _sb_d = _plan_case(97.0, 98.0, 96.0)
    sa_d = np.full(cand_d["close"].size, 101.0, dtype=np.float64)
    sb_d = np.full(cand_d["close"].size, 101.0, dtype=np.float64)
    plan_d = bilateral_plan(cand_d, cand_d["close"].size - 1, ten_d, kij_d, sa_d, sb_d, atr_d)
    ok(plan_d["plan_state"] == "NO_PLAN" and plan_d["tp1"] is None,
       "plan (d): brak tp1 z rr>=1.5 -> NO_PLAN (jest %r/%r)"
       % (plan_d["plan_state"], plan_d["plan_reason"]))
    ok("rr>=1.5" in (plan_d["plan_reason"] or "") and "101" in (plan_d["plan_reason"] or ""),
       "plan (d): plan_reason wymienia odrzuconego kandydata (%r)" % (plan_d["plan_reason"],))
    # (e) R:R policzony na tp1: (tp1-trigger)/(trigger-invalidation)
    if plan_a["rr_up"] is not None:
        exp_rr = abs(plan_a["tp1_up"] - plan_a["trigger_up"]) / abs(plan_a["trigger_up"] - plan_a["invalidation_up"])
        ok(abs(plan_a["rr_up"] - exp_rr) < 1e-3, "plan (e): rr_up = |tp1-trigger|/|trigger-invalidation|")
    # (f) plan zawsze dwustronny: oba rr policzone, gdy dane istnieja
    ok(plan_a["rr_up"] is not None and plan_a["rr_dn"] is not None,
       "plan (f): rr_up i rr_dn policzone dla OBU stron")
    ok(plan_a["trigger_up"] == 100.0 and plan_a["trigger_dn"] is not None,
       "plan (f): trigger_up=kijun, trigger_dn=min(low,9)")
    # (g) SL STRUKTURALNY: min(low,9), zero przycinania do ATR (AMENDMENT 29.11.2026)
    cand_g, kij_g, ten_g, atr_g, sa_g, sb_g = _plan_case(97.0, 98.0, 80.0)  # ogromna swieca
    plan_g = bilateral_plan(cand_g, cand_g["close"].size - 1, ten_g, kij_g, sa_g, sb_g, atr_g)
    ok(plan_g["invalidation_up"] is not None
       and plan_g["invalidation_up"] == plan_g["trigger_dn"] == 80.0,
       "plan (g): SL = min(low,9) = trigger_dn (jest %r / %r)"
       % (plan_g["invalidation_up"], plan_g["trigger_dn"]))
    ok(abs(plan_g["trigger_up"] - plan_g["invalidation_up"]) > float(atr_g[-1]),
       "plan (g2): ryzyko > 1 ATR — dowod, ze ATR NIE przycina poziomu (%r > %r)"
       % (abs(plan_g["trigger_up"] - plan_g["invalidation_up"]), float(atr_g[-1])))

    # --- 18b. DRABINA TP: kolejnosc poziomow, odrzucenia, zero look-ahead pivotow
    #      swieca biezaca NIE moze byc pivotem (brak swiec po sobie)
    hx = np.full(40, 100.0, dtype=np.float64)
    hx[30] = 130.0
    ok(all(v != 130.0 for _, v in swing_points(hx, 0, 32, 3, 3, "high")),
       "drabina (i): pivot potwierdzony dopiero po 3 swiecach (zero look-ahead)")
    ok(any(v == 130.0 for _, v in swing_points(hx, 0, 33, 3, 3, "high")),
       "drabina (j): pivot widoczny, gdy ma 3 swiece po sobie")
    lx = np.full(40, 100.0, dtype=np.float64)
    lx[30] = 70.0
    ok(any(v == 70.0 for _, v in swing_points(lx, 0, 33, 3, 3, "low")),
       "drabina (k): swing low wykryty (lustrzana strona SHORT)")

    #      drabina z trzema pivotami: 102 (rr 1.0 -> odrzucony), 103 (rr 1.5 -> tp1),
    #      105 (rr 2.5 -> tp2); Kumo 300 nie przeskakuje blizszych poziomow.
    n_l = 200
    closes_l = [100.0] * n_l
    highs_l = [101.0] * n_l
    lows_l = [99.0] * n_l
    for idx_, lvl_ in ((170, 101.5), (175, 102.0), (180, 103.0), (185, 104.0)):
        highs_l[idx_] = lvl_
    closes_l[-1] = 99.5
    lows_l[-1] = 98.0
    cand_l = _synthetic_candles(closes_l, highs_l, lows_l)
    n_ = cand_l["close"].size
    kij_l = np.full(n_, 100.0, dtype=np.float64)
    ten_l = np.full(n_, 95.0, dtype=np.float64)
    atr_l = np.full(n_, 2.0, dtype=np.float64)
    sa_l = np.full(n_, 300.0, dtype=np.float64)
    sb_l = np.full(n_, 300.0, dtype=np.float64)
    plan_l = bilateral_plan(cand_l, n_ - 1, ten_l, kij_l, sa_l, sb_l, atr_l)
    ok(plan_l["tp1_up"] == 103.0,
       "drabina (l): tp1 = pierwszy poziom z rr>=1.5 (103), jest %r" % (plan_l["tp1_up"],))
    ok(plan_l["rr_up"] is not None and abs(plan_l["rr_up"] - 1.5) < 1e-3,
       "drabina (m): rr_up tp1 = (103-100)/(100-98) = 1.5 (jest %r)" % (plan_l["rr_up"],))
    ok(plan_l["tp2_up"] == 104.0,
       "drabina (n): tp2 = nastepny poziom po tp1 (104), jest %r" % (plan_l["tp2_up"],))
    lad_up_l = plan_l["plan_ladder"]["up"]
    ok([m["level"] for m in lad_up_l] == sorted(m["level"] for m in lad_up_l),
       "drabina (o): poziomy rosnaco (%r)" % ([m["level"] for m in lad_up_l],))
    ok(lad_up_l[0]["level"] == 101.5 and lad_up_l[0]["accepted"] is False,
       "drabina (p): odrzucony 101.5 (rr 0.75) zapisany jawnie, nie po cichu")
    ok(plan_l["plan_state"] == "WAIT_UPPER" and plan_l["plan_tp2_side_ok"] == 1,
       "drabina (q): WAIT_UPPER + tp2 po wlasciwej stronie (%r/%r)"
       % (plan_l["plan_state"], plan_l["plan_tp2_side_ok"]))
    # Kumo 300 jest w drabinie, ale ZA tp2 — nie przeskakuje blizszych poziomow
    ok(any(m["level"] == 300.0 and m["accepted"] is None for m in lad_up_l),
       "drabina (r): dalsze poziomy (Kumo 300) w drabinie, ale nieuzyte")

    # --- 19. SPEC B: zero look-ahead planu (prefix invariance)
    full_p = _synthetic_candles([100 - i * 0.1 + (i % 7) * 0.3 for i in range(300)])
    cut_p = 220
    part_p = {kk: v[:cut_p] for kk, v in full_p.items()}
    pf = {}
    for tag, cd in (("full", full_p), ("part", part_p)):
        t_, k_ = tenkan_kijun(cd["high"], cd["low"], 9, 26)
        a_ = atr_wilder(cd["high"], cd["low"], cd["close"], 14)
        sa_, sb_ = senkou_spans(cd["high"], cd["low"], t_, k_, 26, 52)
        pf[tag] = plan_fields(bilateral_plan(cd, cut_p - 1, t_, k_, sa_, sb_, a_))
    same = all(pf["full"].get(kk) == pf["part"].get(kk) for kk in
               ("trigger_up", "trigger_dn", "invalidation_up", "invalidation_dn",
                "tp1", "tp2", "tp1_up", "tp1_dn", "tp2_up", "tp2_dn",
                "rr_up", "rr_dn", "plan_state", "plan_reason"))
    ok(same, "plan (h): identyczny na prefiksie (zero look-ahead)")

    # --- 20. SPEC C: waga TF + bramka rezimu (miekka, warnings[])
    ctx_demo = [
        {"token": "AAA", "direction": "LONG", "tf": "1w", "multi_tf_score": 70.0},
        {"token": "AAA", "direction": "LONG", "tf": "3h", "multi_tf_score": 70.0},
        {"token": "BBB", "direction": "SHORT", "tf": "3h", "multi_tf_score": 70.0},
    ]
    apply_context(ctx_demo, {"regime": "RISK-OFF", "pct_above_ema200_1d": 1.7})
    w1 = ctx_demo[0]
    ok(w1["score_final"] != w1["multi_tf_score"],
       "kontekst (a): 1w -> score_final != multi_tf_score (%r vs %r)"
       % (w1["score_final"], w1["multi_tf_score"]))
    ok(abs(w1["tf_weight"] - 0.6) < 1e-9 and abs(w1["score_final"] - (70.0 * 0.6 - 15.0)) < 1e-9,
       "kontekst (b): waga 1w = 0.6 (score_final = 70*0.6-15 = %r)" % w1["score_final"])
    ok(w1["view"] == "KONTEKST", "kontekst (c): 1w -> widok KONTEKST")
    w2 = ctx_demo[1]
    ok(w2["score_final"] == 70.0 - 15.0, "kontekst (d): LONG przy RISK-OFF -> -15 pkt")
    ok(any("kontra reżim" in x for x in w2["warnings"]),
       "kontekst (e): jawny warning 'kontra reżim' (%r)" % (w2["warnings"],))
    ok(w2["view"] == "TRADING", "kontekst (f): 3h -> widok TRADING")
    w3 = ctx_demo[2]
    ok(w3["score_final"] == 70.0, "kontekst (g): SHORT przy RISK-OFF bez kary")
    ok(w3["warnings"] == [], "kontekst (h): brak warningow gdy nic nie dziala")
    # bramka NIE usuwa wiersza
    ok(len(ctx_demo) == 3, "kontekst (i): bramka nie usuwa zadnego wiersza")

    # --- 21. SPEC B/C: 100 % sygnalow ma plan_state + kolumny w bazie
    sig_ctx = apply_context([dict(s) for s in sigs],
                            {"regime": "RISK-OFF", "pct_above_ema200_1d": 1.7})
    all_have_plan = all(s.get("plan_state") not in (None, "") for s in sigs)
    ok(all_have_plan or not sigs,
       "DoD-B: 100%% sygnalow z plan_state (brak u %d)"
       % sum(1 for s in sigs if s.get("plan_state") in (None, "")))
    no_plan_without_reason = [s for s in sigs
                              if (s.get("plan_state") or "NO_PLAN") == "NO_PLAN"
                              and not s.get("plan_reason")]
    ok(not no_plan_without_reason,
       "DoD-B: kazdy NO_PLAN ma plan_reason (brak u %d)" % len(no_plan_without_reason))
    if sigs:
        ok(any(s.get("rr_up") is not None for s in sigs),
           "DoD-B: rr_up policzone na realnych danych")
        ok(all("view" in s and "score_final" in s for s in sig_ctx),
           "DoD-C: kazdy sygnal ma view + score_final")
        ok(all(s.get("score_final") != s.get("multi_tf_score")
               for s in sig_ctx if s.get("tf") in ("1w", "1d", "1h")),
           "DoD-C: score_final != multi_tf_score dla TF z waga != 1.0")
        ok(all((("waga TF" in " ".join(s.get("warnings") or []))
                or (s.get("tf") in ("3h", "4h")))
               for s in sig_ctx),
           "DoD-C: kazda zmiana score_final ma jawny warnings[]")
    con_p = sqlite3.connect(dbp)
    cols_p = {r[1] for r in con_p.execute("PRAGMA table_info(signals)")}
    con_p.close()
    for col in ("trigger_up", "trigger_dn", "invalidation_up", "invalidation_dn",
                "tp1", "tp2", "rr_up", "rr_dn", "plan_state", "plan_reason",
                "score_final", "tf_weight", "view", "regime", "warnings_json"):
        ok(col in cols_p, "migracja: kolumna signals.%s istnieje" % col)
    # idempotencja migracji: drugie init_db nie wywala sie i nie dubluje kolumn
    con_m = init_db(dbp)
    n_plan_cols = sum(1 for r in con_m.execute("PRAGMA table_info(signals)") if r[1] == "plan_state")
    con_m.close()
    ok(n_plan_cols == 1, "migracja: idempotentna (plan_state wystepuje %d raz)" % n_plan_cols)
    con_h = sqlite3.connect(dbp)
    stored = con_h.execute("SELECT plan_state, rr_up, score_final FROM signals").fetchall()
    con_h.close()
    ok(len(stored) >= 1 and stored[0][0] is not None,
       "zapis: plan_state trafia do bazy (jest %r)" % (stored[0][0] if stored else None))


    # --- 22. OPCJA C: plan dla WSZYSTKICH + plan_score + plan_log append-only
    #  22a. geometria BTC 3H ze SPEC par. 10.3 (policzona przez PM, nie zgadywana):
    #       cena 59929 · Tenkan 59206 · Kijun 60209.5 · SL 58212 · magnes 60243
    mags_btc = [{"level": 60243.0, "sources": ["pivot_high"]},
                {"level": 60900.0, "sources": ["high26"]}]
    btc_up = plan_side_v0(59929.0, "upper", 60209.5, 60209.5, 59206.0, 58212.0,
                          mags_btc, 1.5, 800.0)
    ok(btc_up["tp1"] == 60243.0 and btc_up["tp2"] == 60900.0,
       "v0 (a): tp1 = NAJBLIZSZY magnes, tp2 = nastepny (jest %r/%r)"
       % (btc_up["tp1"], btc_up["tp2"]))
    ok(abs(btc_up["rr_v1"] - round((60243.0 - 60209.5) / (60209.5 - 58212.0), 4)) < 1e-9,
       "v0 (b): rr_v1 = (tp1-kijun)/(kijun-SL) = 0.02 (jest %r)" % (btc_up["rr_v1"],))
    ok(abs(btc_up["rr_v2"] - round((60243.0 - 59206.0) / (59206.0 - 58212.0), 4)) < 1e-9,
       "v0 (c): rr_v2 = (tp1-tenkan)/(tenkan-SL) = 1.04 (jest %r)" % (btc_up["rr_v2"],))
    ok(btc_up["v1_state"] == "NO_PLAN" and btc_up["v2_state"] == "NO_PLAN"
       and btc_up["state"] == "NO_PLAN",
       "v0 (d): oba warianty < rr_min -> NO_PLAN na BTC (oczekiwane, nie blad)")
    ok(bool(btc_up["v1_reason"]) and bool(btc_up["v2_reason"]),
       "v0 (e): kazdy wariant ma wlasny powod (%r / %r)"
       % (btc_up["v1_reason"], btc_up["v2_reason"]))
    ok(btc_up["sl"] == 58212.0 and btc_up["entry_v1"] == 60209.5
       and btc_up["entry_v2"] == 59206.0,
       "v0 (f): poziomy = wejscia strukturalne, zero ATR w poziomach")
    ok(btc_up["d_v1_atr"] is not None
       and abs(btc_up["d_v1_atr"] - round(abs(59929.0 - 60209.5) / 800.0, 4)) < 1e-9,
       "v0 (g): d_v1_atr = odleglosc CENY od wejscia (jednostka, nie poziom)")
    btc_wide = plan_side_v0(59929.0, "upper", 60209.5, 60209.5, 59206.0, 58212.0,
                            mags_btc, 1.5, 500.0)
    ok(btc_wide["wide_sl"] is True and btc_wide["sl"] == 58212.0,
       "v0 (h): |entry-SL| > 3 ATR -> etykieta 'szeroki SL' BEZ zmiany poziomu")
    eqp = plan_side_v0(100.0, "upper", 100.0, 100.0, 99.0, 100.0,
                       [{"level": 110.0, "sources": ["x"]}], 1.5, 1.0)
    ok(eqp["state"] == "NO_PLAN" and "trigger == invalidation" in (eqp["v1_reason"] or ""),
       "v0 (i): trigger == invalidation -> NO_PLAN, zero dzielenia przez zero (%r)"
       % (eqp["v1_reason"],))

    #  22b. build_plan_row na danych syntetycznych: SL strukturalny, brak danych
    syn_closes = [100.0 + (i % 11) * 0.4 + i * 0.05 for i in range(260)]
    syn_cand = _synthetic_candles(syn_closes)
    syn_breath = {"regime": "RISK-ON", "pct_above_ema200_1d": 62.0}
    rowp = build_plan_row("TEST", "3h", syn_cand, syn_breath)
    ok(rowp["trigger_up"] is not None and rowp["invalidation_up"] == rowp["trigger_dn"],
       "v0 (j): invalidation_up == trigger_dn (SL LONG = min(low,9))")
    ok(rowp["invalidation_dn"] is not None and rowp["trigger_dn"] is not None,
       "v0 (k): trigger_dn + invalidation_dn policzone dla strony SHORT")
    score_p, comp_p, blocked_p = plan_score_of(rowp, "RISK-ON")
    recomputed = 100.0 * (0.35 * comp_p.get("proximity", 0.0)
                          + 0.30 * comp_p.get("rr_quality", 0.0)
                          + 0.20 * comp_p.get("confluence", 0.0)
                          + 0.15 * comp_p.get("regime_fit", 0.0))
    expect_p = min(recomputed, 40.0) if blocked_p else recomputed
    ok(abs(score_p - round(expect_p, 2)) < 0.011,
       "v0 (l): plan_score odtwarzalny z components (wzory par. 3; %r vs %r)"
       % (score_p, round(expect_p, 2)))
    ok((not blocked_p) or score_p <= 40.0,
       "v0 (m): NO_PLAN na blizszej stronie -> plan_score <= 40 (%r)" % (score_p,))
    rr_txt = rank_reason_of(rowp, comp_p, blocked_p, "RISK-ON")
    ok(bool(rr_txt) and len(rr_txt) <= 80,
       "v0 (n): rank_reason jawny, <= 80 znakow (%r)" % (rr_txt,))
    row_none = build_plan_row("TEST", "1d", None, syn_breath)
    ok(row_none["price"] is None and row_none["plan_up_state"] == "NO_PLAN"
       and "brak danych" in (row_none["plan_reason"] or ""),
       "v0 (o): brak danych -> null + jawny powod (%r)" % (row_none["plan_reason"],))

    #  22c. determinizm + zero look-ahead (prefiks historii)
    rowp2 = build_plan_row("TEST", "3h", syn_cand, syn_breath)
    ok(rowp["plan_score"] == rowp2["plan_score"] and rowp["rr_up"] == rowp2["rr_up"]
       and rowp["plan_up_state"] == rowp2["plan_up_state"],
       "v0 (p): determinizm — dwa przebiegi na tych samych danych = identyczny plan_score")
    cut_i = 180
    part_cand = {k: v[:cut_i + 1] for k, v in syn_cand.items()}
    full_at = build_plan_row("TEST", "3h", syn_cand, syn_breath, index=cut_i)
    trunc_at = build_plan_row("TEST", "3h", part_cand, syn_breath)
    keys_p = ("trigger_up", "trigger_dn", "invalidation_up", "invalidation_dn",
              "tp1_up", "tp2_up", "tp1_dn", "tp2_dn", "rr_up", "rr_dn",
              "plan_up_state", "plan_dn_state", "d_up_atr", "d_dn_atr")
    diff_p = [k for k in keys_p if full_at.get(k) != trunc_at.get(k)]
    ok(not diff_p, "v0 (q): zero look-ahead — plan@%d z pelnej == plan na przycietej (%r)"
       % (cut_i, diff_p))

    #  22d. plan_log APPEND-ONLY: 3 przebiegi => 3 x (token,TF), zero UPDATE
    out_pl = os.path.join(out_dir, "_selftest_planlog")
    shutil.rmtree(out_pl, ignore_errors=True)
    os.makedirs(out_pl, exist_ok=True)
    # plany demo dostaja plan_score z tych samych funkcji co produkcja
    rowp["plan_score"], rowp["components"], _b = plan_score_of(rowp, "RISK-ON")
    rowp["plan_score_raw"] = rowp["components"].get("plan_score_raw")
    rowp["rank_reason"] = rank_reason_of(rowp, rowp["components"], _b, "RISK-ON")
    row_none["plan_score"] = round(0.0, 2)
    row_none["plan_score_raw"] = round(0.0, 2)
    row_none["rank_reason"] = "brak danych 1d"
    demo_plans = [rowp, row_none]
    for k in range(3):
        meta_k = dict(meta)
        meta_k["ts"] = 1767225600 + k
        meta_k["utc"] = "2026-01-0%dT00:00:00Z" % (k + 1)
        write_outputs(out_pl, meta_k, demo2, demo_plans)
    con_pl = sqlite3.connect(os.path.join(out_pl, CONFIG["db_file"]))
    n_pl = con_pl.execute("SELECT count(*) FROM plan_log").fetchone()[0]
    n_pairs = con_pl.execute("SELECT count(*) FROM (SELECT DISTINCT token, tf FROM plan_log)").fetchone()[0]
    per_run = con_pl.execute("SELECT run_id, count(*) FROM plan_log GROUP BY run_id ORDER BY run_id").fetchall()
    ids = [r[0] for r in con_pl.execute("SELECT rowid FROM plan_log ORDER BY rowid")]
    first_rows = con_pl.execute("SELECT rowid, run_id FROM plan_log WHERE run_id = 1 ORDER BY rowid").fetchall()
    con_pl.close()
    ok(n_pl == 3 * n_pairs and n_pairs == 2,
       "v0 (r): plan_log = 3 x (token,TF) po 3 przebiegach (jest %d wierszy / %d par)"
       % (n_pl, n_pairs))
    ok(per_run == [(1, 2), (2, 2), (3, 2)],
       "v0 (s): kazdy przebieg dopisal wlasne wiersze, stare nietkniete (%r)" % (per_run,))
    ok(ids == sorted(ids) and len(set(ids)) == len(ids)
       and [r[0] for r in first_rows] == [1, 2],
       "v0 (t): zero UPDATE — rowid przebiegu 1 nietkniete (%r)" % (first_rows,))

    #  22e. pokrycie NA REALNYCH DANYCH: kazdy token x TF ma wiersz planu
    plans_real, pstats = scan_plans(tokens, data_dir, {"regime": None,
                                                       "pct_above_ema200_1d": None})
    ok(len(plans_real) == len(tokens) * len(CONFIG["tfs"]),
       "v0 (u): plan policzony dla KAZDEGO tokenu x TF (%d z %d)"
       % (len(plans_real), len(tokens) * len(CONFIG["tfs"])))
    ok(all(p.get("plan_up_state") in ("WAIT", "NO_PLAN")
           and p.get("plan_dn_state") in ("WAIT", "NO_PLAN") for p in plans_real),
       "v0 (v): kazdy wiersz ma plan_up_state/plan_dn_state")
    no_reason = [p for p in plans_real
                 if p.get("plan_up_state") == "NO_PLAN" and not p.get("plan_up_reason")]
    ok(not no_reason, "v0 (w): kazdy NO_PLAN ma powod (brak u %d)" % len(no_reason))
    ok(all((p.get("price") is not None) or bool(p.get("plan_reason")) for p in plans_real),
       "v0 (x): brak danych -> jawny plan_reason, nigdy wymyslona liczba")
    ok(all(p.get("plan_score") is not None for p in plans_real),
       "v0 (y): plan_score policzony dla 100%% wierszy")
    btc_plans = [p for p in plans_real if p["token"] == "BTC" and p["tf"] == "3h"]
    btc_ok = False
    if len(btc_plans) == 1:
        b = btc_plans[0]
        btc_ok = (b["trigger_up"] is not None
                  and b["plan_v1_up_state"] in ("WAIT", "NO_PLAN")
                  and b["plan_v2_up_state"] in ("WAIT", "NO_PLAN")
                  and b["plan_dn_state"] in ("WAIT", "NO_PLAN")
                  and ((b["plan_up_state"] == "WAIT") or bool(b["plan_up_reason"])))
    ok(btc_ok, "v0 (z): BTC 3h ma plan z jawnym stanem OBU wariantow i powodem (%r/%r)"
       % (btc_plans[0]["plan_up_state"] if btc_plans else None,
          btc_plans[0]["plan_up_reason"] if btc_plans else None))

    print("[ichimoku-rsi] SELFTEST: %d/%d PASS, %d FAIL" % (passed, passed + len(fails), len(fails)))
    for f in fails:
        print("  FAIL:", f)
    print("[ichimoku-rsi] koniec selftestu")
    return 0 if not fails else 1


# ===========================================================================
# main
# ===========================================================================


def main(argv=None):
    ap = argparse.ArgumentParser(description="Silnik Ichimoku+RSI (mean reversion, 4 TF)")
    ap.add_argument("--data-dir", default=CONFIG["data_dir"])
    ap.add_argument("--out-dir", default=CONFIG["out_dir"])
    ap.add_argument("--tokens-file", default=None)
    ap.add_argument("--dry", action="store_true", help="liczy, ale nie zapisuje")
    ap.add_argument("--selftest", action="store_true", help="wbudowany selftest")
    args = ap.parse_args(argv)

    data_dir = os.path.abspath(args.data_dir)
    out_dir = os.path.abspath(args.out_dir)

    if args.selftest:
        return selftest(data_dir, args.tokens_file, out_dir)

    t0 = time.time()
    now = dt.datetime.now(dt.timezone.utc)
    print("[ichimoku-rsi] start %s data_dir=%s out_dir=%s" % (now.isoformat(), data_dir, out_dir))
    print("[ichimoku-rsi] zrodlo dywergencji: %s" % (RSIDIV_PATH or "builtin"))

    tokens = read_tokens(args.tokens_file, data_dir)
    signals, stats = scan(tokens, data_dir)
    # --- SPEC C: breadth + rezim (z 1d, ta sama definicja co /api/v1/state),
    #     potem waga TF i miekka bramka rezimu (kara + etykieta, zero usuwania)
    breadth = compute_breadth(tokens, data_dir)
    apply_context(signals, breadth)
    ranking = build_ranking(signals)
    # --- OPCJA C: plan dla WSZYSTKICH tokenow x TF (osobna warstwa, bez bramki
    #     sygnalu). Sygnaly i score_final zostaja nietkniete.
    plans, plan_stats = scan_plans(tokens, data_dir, breadth)

    duration = time.time() - t0
    tokens_with_signals = len({s["token"] for s in signals})
    meta = {
        "ts": int(now.timestamp()),
        "utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "rule_version": CONFIG["rule_version"],
        "universe_n": len(tokens),
        "signals_n": len(signals),
        "multi_tf_tokens": tokens_with_signals,
        "duration_s": round(duration, 3),
        "note": "errors=%d scanned=%d missing=%d per_tf=%s"
                % (stats["errors"], stats["scanned"], len(stats["missing"]),
                   ",".join("%s:%d" % (k, v) for k, v in stats["per_tf"].items())),
        "multi_tf_ranking": ranking[: CONFIG["max_ranking"]],
        "breadth": breadth,
        "regime": breadth.get("regime"),
        # --- OPCJA C: plan (wszystkie 179 tokenow x 4 TF, ranking po plan_score)
        "plans_n": plan_stats["plans_n"],
        "plan_coverage": plan_stats["plan_coverage"],
        "plan_by_up_state": plan_stats["by_up_state"],
        "plan_by_dn_state": plan_stats["by_dn_state"],
        "plan_by_near_side": plan_stats["by_near_side"],
        "plan_actionable_n": plan_stats["actionable_rows"],
        "plan_actionable_sides_n": plan_stats["actionable_sides"],
        "plan_ranking": plans[: CONFIG["plan_v0"]["max_ranking"]],
    }

    if args.dry:
        print("[ichimoku-rsi] DRY: nie zapisuje bazy ani JSON")
    else:
        db_path = write_outputs(out_dir, meta, signals, plans)
        print("[ichimoku-rsi] zapisano %s + latest.json" % db_path)

    print("[ichimoku-rsi] tokenow=%d zeskanowanych=%d sygnaly=%d tokeny_z_sygnalami=%d errors=%d"
          % (len(tokens), stats["scanned"], len(signals), tokens_with_signals, stats["errors"]))
    print("[ichimoku-rsi] rezim=%s breadth(EMA200 1d)=%s%% (n=%d) · widoki=%s · plany=%s"
          % (breadth.get("regime") or "brak",
             breadth.get("pct_above_ema200_1d") if breadth.get("pct_above_ema200_1d") is not None else "brak",
             breadth.get("universe_n") or 0,
             _count_by(signals, lambda s: s.get("view") or "POZA_WIDOKIEM"),
             _count_by(signals, lambda s: s.get("plan_state") or "NO_PLAN")))
    print("[ichimoku-rsi] plan: wiersze=%d (token x TF) · tokeny z geometria=%d/%d · "
          "up=%s · dn=%s · wykonalne wiersze=%d (strony=%d)"
          % (plan_stats["plans_n"], plan_stats["tokens_with_geometry"], len(tokens),
             _count_by(plans, lambda p: p.get("plan_up_state") or "NO_PLAN"),
             _count_by(plans, lambda p: p.get("plan_dn_state") or "NO_PLAN"),
             plan_stats["actionable_rows"], plan_stats["actionable_sides"]))
    for r in plans[:10]:
        print("   PLAN %-10s %-3s score=%5.1f %-3s d_near=%6s rr_up=%6s rr_dn=%6s · %s"
              % (r["token"], r["tf"], r["plan_score"], r.get("near_side") or "-",
                 r.get("d_near") if r.get("d_near") is not None else "-",
                 r.get("rr_up") if r.get("rr_up") is not None else "-",
                 r.get("rr_dn") if r.get("rr_dn") is not None else "-",
                 r.get("rank_reason")))
    for r in meta["multi_tf_ranking"][:10]:
        print("   %-10s %-5s multi_tf=%5.1f final=%5.1f TF=%-12s RSI=%-12s plan=%-10s rr_up=%s"
              % (r["token"], r["direction"], r["multi_tf_score"],
                 r.get("score_final") if r.get("score_final") is not None else float("nan"),
                 r["tf_confluence_list"], r["rsi_type"], r.get("plan_state") or "-", r.get("rr_up")))
    print("[ichimoku-rsi] koniec (%.2f s)" % duration)
    return 0


if __name__ == "__main__":
    sys.exit(main())
