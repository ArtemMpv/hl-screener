#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_div.py — LEGACY detektor RSI/dywergencji/pivotow (TYLKO BACKFILL).

Karta t_41159f34 (DEDUP D1+D3, decyzja PM 30.11):
RSI i dywergencja maja JEDNEGO wlasciciela — silnik `ichimoku_rsi`
(pola `rsi_div_kind` w `plan_log`/`signals`). Ten modul NIE jest wolany
w sciezce produkcyjnej (`run_observations.py`, `soft_rules.py`); sluzy
wylacznie do backfillu/replayu historii, gdy trzeba odtworzyc stare
wartosci z samych swiec.

Funkcje przeniesione 1:1 z `observations_sources.py` (bez zmian semantyki)
— kod zachowany, bo backfill musi liczyc to samo co przed 30.11.
"""
import json
import os

import numpy as np

import observations_sources as SRC

# Parametry detektora — zgodne z <OBS_DIR>/rsidiv.py (Billa, v2):
# pivoty musza byc oddzielone realnym swingiem, ruch ceny >= 0,5 ATR,
# roznica RSI >= 3,0 pkt. Kontrola negatywna na szumie: <5% trafien.
RSI_P = 14
DIV_GAP_MIN = 8
DIV_GAP_MAX = 30
DIV_MIN_MOVE_ATR = 0.5
DIV_MIN_RSI_DIFF = 3.0
PIVOT_LR = 2


def rsi_wilder(close, p=RSI_P):
    """RSI Wildera (14) — numpy ndarray -> ndarray z NaN na poczatku."""
    n = len(close)
    out = np.full(n, np.nan)
    if n <= p:
        return out
    d = np.diff(close)
    up = np.where(d > 0, d, 0.0)
    dn = np.where(d < 0, -d, 0.0)
    au = up[:p].mean()
    ad = dn[:p].mean()
    out[p] = 100.0 - 100.0 / (1.0 + (au / ad if ad > 0 else 1e12))
    for i in range(p + 1, n):
        au = (au * (p - 1) + up[i - 1]) / p
        ad = (ad * (p - 1) + dn[i - 1]) / p
        out[i] = 100.0 - 100.0 / (1.0 + (au / ad if ad > 0 else 1e12))
    return out


def atr14(h, l, c, p=RSI_P):
    n = len(c)
    out = np.full(n, np.nan)
    if n < p + 1:
        return out
    tr = np.maximum(h[1:] - l[1:],
                    np.maximum(np.abs(h[1:] - c[:-1]),
                               np.abs(l[1:] - c[:-1])))
    out[p] = tr[:p].mean()
    for i in range(p + 1, n):
        out[i] = (out[i - 1] * (p - 1) + tr[i - 1]) / p
    return out


def rsi_value(token, tf):
    """Ostatnia wartosc RSI(14) na danym TF (albo None gdy brak danych)."""
    a = SRC.load_candles(token, tf)
    if a is None or len(a) < RSI_P + 5:
        return None
    r = rsi_wilder(a[:, 4])
    v = r[-1]
    if v is None or not np.isfinite(v):
        return None
    return float(v)


def _pivots(h, l, left=PIVOT_LR, right=PIVOT_LR):
    lows, highs = [], []
    n = len(h)
    for i in range(left, n - right):
        if l[i] == l[i - left:i + right + 1].min():
            lows.append(i)
        if h[i] == h[i - left:i + right + 1].max():
            highs.append(i)
    return lows, highs


def rsi_divergence(token, tf, lookback=40):
    """Dywergencja RSI na ostatnim barze TF (M1 — miękka kara).

    Zwraca dict:
      bycza      : cena LOWER LOW + RSI HIGHER LOW (spadek traci impet)
      niedzwiedzia: cena HIGHER HIGH + RSI LOWER HIGH (wzrost traci impet)
      detail     : {kind, price:(p1,p2), rsi:(r1,r2), ...} albo None

    Uwaga: hidden (ukryte) dywergencje sa pomijane — regula M1 dotyczy
    tylko DZIAŁAJĄCYCH (regular) dywergencji przeciw trendowi.
    lookback: ile barow wstecz szukamy pivotow.
    """
    a = SRC.load_candles(token, tf)
    if a is None:
        return None
    h, l, c = a[:, 2], a[:, 3], a[:, 4]
    n = len(c)
    if n < RSI_P + 10:
        return None
    r = rsi_wilder(c)
    at = atr14(h, l, c)
    i_last = n - 1
    if not np.isfinite(at[i_last]):
        return None
    atr_val = float(at[i_last])

    # okno pivotow: ostatnie `lookback` barow (+ margines na gap)
    start = max(0, i_last - int(lookback))
    end = i_last - PIVOT_LR + 1
    if end <= start:
        return None
    lows, highs = _pivots(h[start:end], l[start:end])
    lows = [i + start for i in lows]
    highs = [i + start for i in highs]

    res = {"bycza": False, "niedzwiedzia": False, "detail": None}

    def pair_ok(p1, p2, pr1, pr2, r1, r2):
        gap = p2 - p1
        if gap < DIV_GAP_MIN or gap > DIV_GAP_MAX:
            return False
        if not (np.isfinite(r1) and np.isfinite(r2) and np.isfinite(atr_val)):
            return False
        if abs(pr2 - pr1) < DIV_MIN_MOVE_ATR * atr_val:
            return False
        if abs(r2 - r1) < DIV_MIN_RSI_DIFF:
            return False
        return True

    # --- bycza regular: cena LL + RSI HL
    for k in range(len(lows) - 1, 0, -1):
        p2 = lows[k]
        for j in range(k - 1, -1, -1):
            p1 = lows[j]
            if p2 - p1 > DIV_GAP_MAX:
                break
            if not pair_ok(p1, p2, l[p1], l[p2], r[p1], r[p2]):
                continue
            if l[p2] < l[p1] and r[p2] > r[p1]:
                res["bycza"] = True
                res["detail"] = {
                    "kind": "bycza_reg",
                    "price": (float(l[p1]), float(l[p2])),
                    "rsi": (float(r[p1]), float(r[p2])),
                    "gap": int(p2 - p1),
                }
                break
        if res["bycza"]:
            break

    # --- niedzwiedzia regular: cena HH + RSI LH
    for k in range(len(highs) - 1, 0, -1):
        p2 = highs[k]
        for j in range(k - 1, -1, -1):
            p1 = highs[j]
            if p2 - p1 > DIV_GAP_MAX:
                break
            if not pair_ok(p1, p2, h[p1], h[p2], r[p1], r[p2]):
                continue
            if h[p2] > h[p1] and r[p2] < r[p1]:
                res["niedzwiedzia"] = True
                res["detail"] = {
                    "kind": "niedzw_reg",
                    "price": (float(h[p1]), float(h[p2])),
                    "rsi": (float(r[p1]), float(r[p2])),
                    "gap": int(p2 - p1),
                }
                break
        if res["niedzwiedzia"]:
            break

    return res


def selftest():
    """< 3/1/0 = OK> — sprawdza, ze funkcje sa nadal przeliczalne (backfill)."""
    P = []

    def t(name, cond):
        P.append((name, bool(cond)))

    import numpy as np
    c = np.array([1.0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
    r = rsi_wilder(c)
    t("rsi_wilder: rosnaca seria -> 100", abs(float(r[-1]) - 100.0) < 1e-6)
    t("rsi_wilder: NaN na starcie", bool(np.isnan(r[0])))
    h = c + 1
    l = c - 1
    a = atr14(h, l, c)
    t("atr14: policzone", bool(np.isfinite(a[-1])))
    lows, highs = _pivots(np.array([1.0, 2, 3, 2, 1]), np.array([0.0, 1, 2, 1, 0]))
    t("_pivots: szczyt wykryty", bool(len(highs) >= 1))
    return sum(1 for _, ok in P if ok), len(P), P


if __name__ == "__main__":
    p, tot, checks = selftest()
    for name, ok in checks:
        print("%s %s" % ("OK  " if ok else "FAIL", name))
    print("backfill_div selftest: %d/%d" % (p, tot))
    raise SystemExit(0 if p == tot else 1)
