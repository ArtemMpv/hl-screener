"""
rsidiv.py — PRODUKCYJNY detektor dywergencji RSI z ocena sily (score 0-100).

Podstawa: kalibracja na UNI 3h (para 14.11 21:00 low=4.6084 RSI=21.1 -> 21.11 06:00
low=4.1828 RSI=25.5, gap=51 barow) — dywergencja wskazana przez PM na wykresie.
Kluczowe ustalenie: prawdziwe dywergencje na 3h maja gap 40-60 barow,
poprzednie wersje z gap_max=15/30 je odrzucaly.

Zamiast tak/nie zwracamy SCORE sily (0-100), bo sama obecnosc dywergencji
jest statystycznie niemal pewna na kazdym szeregu (wiele par pivotow).

Skladowe score:
  gap           0-25   (dluzsze rozciagniecie = mocniejsza struktura)
  rsi_diff      0-25   (wieksza roznica RSI = wyrazniejsza slabosc impetu)
  depth_atr     0-25   (glebsze low/high = wiekszy swing)
  context       0-25   (RSI 2. dolka <35 dla byczej / >65 dla niedzwiedziej)
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import numpy as np
from scipy.signal import find_peaks

DATA = DATA_ROOT
PROM_ATR = 1.0
DISTANCE = 5
GAP_MIN = 8
GAP_MAX = 80
MIN_RSI_DIFF = 4.0
MIN_DEPTH_ATR = 0.8

# --------------------------------------------------- profile zmiennosci (PM 26.11)
# Rozne tokeny zachowuja sie roznie: ATR% na 3h rozni sie 3x (BTC 0,85 % vs
# WLD 2,51 %). Detektor dobiera progi do zmiennosci tokenu:
#   DZIKI  — sam skacze o 15 pkt RSI -> wymagamy wiekszej roznicy RSI,
#            szybciej sie rusza -> mniejsze `distance`,
#            fale sa dluzsze -> wieksze `gap_max`.
# Klasyfikacja: mediana TR/close*100 na 3h z ostatnich 200 barow (atr_pct_of).
PROFILE_ATR_SPOKOJNY = 1.41   # ATR% <  1,41  -> SPOKOJNY
PROFILE_ATR_DZIKI = 2.03      # ATR% >  2,03  -> DZIKI   (1,41-2,03 = SREDNI)
PROFILES = {
    "SPOKOJNY": dict(distance=6, min_rsi_diff=3.0, gap_max=60,  prom_atr=1.0),
    "SREDNI":   dict(distance=5, min_rsi_diff=4.0, gap_max=80,  prom_atr=1.0),
    "DZIKI":    dict(distance=4, min_rsi_diff=6.0, gap_max=100, prom_atr=1.2),
}
DEFAULT_PROFILE = "SREDNI"     # dawne, jedyne ustawienie detektora


def atr_pct_of(h, l, c, n=200):
    """ATR% = mediana TR/close*100 z ostatnich `n` barow (w procentach ceny).

    Zwraca float albo None gdy za malo danych.
    """
    c = np.asarray(c, dtype=np.float64)
    h = np.asarray(h, dtype=np.float64)
    l = np.asarray(l, dtype=np.float64)
    if c.size < 30:
        return None
    pc = c[:-1]
    tr = np.maximum(h[1:] - l[1:],
                    np.maximum(np.abs(h[1:] - pc), np.abs(l[1:] - pc)))
    with np.errstate(divide="ignore", invalid="ignore"):
        pct = tr / c[1:] * 100.0
    tail = pct[-int(n):]
    tail = tail[np.isfinite(tail)]
    if tail.size == 0:
        return None
    return float(np.median(tail))


def vol_profile(atr_pct):
    """Profil zmiennosci z ATR%: 'SPOKOJNY' | 'SREDNI' | 'DZIKI'.

    Brak danych -> SREDNI (zachowanie dotychczasowe, zgodnosc wstecz).
    """
    try:
        x = float(atr_pct)
    except (TypeError, ValueError):
        return DEFAULT_PROFILE
    if not np.isfinite(x):
        return DEFAULT_PROFILE
    if x < PROFILE_ATR_SPOKOJNY:
        return "SPOKOJNY"
    if x <= PROFILE_ATR_DZIKI:
        return "SREDNI"
    return "DZIKI"


def profile_params(atr_pct):
    """Parametry detektora dla profilu wynikajacego z ATR%."""
    return dict(PROFILES[vol_profile(atr_pct)])



def rsi_w(close, p=14):
    n = len(close)
    out = np.full(n, np.nan)
    if n <= p:
        return out
    d = np.diff(close)
    up = np.where(d > 0, d, 0.0)
    dn = np.where(d < 0, -d, 0.0)
    au = up[:p].mean()
    ad = dn[:p].mean()
    out[p] = 100 - 100 / (1 + (au / ad if ad > 0 else 1e12))
    for i in range(p + 1, n):
        au = (au * (p - 1) + up[i - 1]) / p
        ad = (ad * (p - 1) + dn[i - 1]) / p
        out[i] = 100 - 100 / (1 + (au / ad if au > 0 or ad > 0 else 1e12))
    return out


def atr14(h, l, c, p=14):
    n = len(c)
    out = np.full(n, np.nan)
    if n < p + 1:
        return out
    tr = np.maximum(h[1:] - l[1:], np.maximum(np.abs(h[1:] - c[:-1]), np.abs(l[1:] - c[:-1])))
    out[p] = tr[:p].mean()
    for i in range(p + 1, n):
        out[i] = (out[i - 1] * (p - 1) + tr[i - 1]) / p
    return out


def _score_gap(gap):
    if gap >= 50:
        return 25
    if gap >= 35:
        return 20
    if gap >= 20:
        return 14
    return 8


def _score_rsi(diff):
    if diff >= 10:
        return 25
    if diff >= 6:
        return 19
    if diff >= 4:
        return 13
    return 6


def _score_depth(depth_atr):
    if depth_atr >= 2.0:
        return 25
    if depth_atr >= 1.2:
        return 18
    if depth_atr >= 0.8:
        return 12
    return 6


def _score_ctx(rsi2, bullish):
    if bullish:
        if rsi2 <= 25:
            return 25
        if rsi2 <= 35:
            return 19
        if rsi2 <= 45:
            return 12
        return 5
    else:
        if rsi2 >= 75:
            return 25
        if rsi2 >= 65:
            return 19
        if rsi2 >= 55:
            return 12
        return 5


def find_divergences(h, l, c, atr_pct=None, prom_atr=None, distance=None,
                     gap_min=GAP_MIN, gap_max=None, min_rsi_diff=None,
                     min_depth_atr=MIN_DEPTH_ATR, include_hidden=True):
    """Zwraca liste dywergencji z polem `score` (0-100).

    atr_pct: ATR% tokenu (mediana TR/close*100 na 3h, 200 barow). Gdy podane,
    progi domyslne (distance, min_rsi_diff, gap_max, prom_atr) biora sie
    z profilu zmiennosci (vol_profile/profile_params). Wywolanie bez atr_pct
    dziala jak dotychczas (progi SREDNI). Kazde pole podane wprost wygrywa
    z profilem — zgodnosc wstecz.
    """
    n = len(c)
    if n < 60:
        return []
    prof = PROFILES[vol_profile(atr_pct)] if atr_pct is not None else None
    prof_name = vol_profile(atr_pct) if atr_pct is not None else DEFAULT_PROFILE
    if distance is None:
        distance = prof["distance"] if prof else DISTANCE
    if prom_atr is None:
        prom_atr = prof["prom_atr"] if prof else PROM_ATR
    if gap_max is None:
        gap_max = prof["gap_max"] if prof else GAP_MAX
    if min_rsi_diff is None:
        min_rsi_diff = prof["min_rsi_diff"] if prof else MIN_RSI_DIFF
    r = rsi_w(c)

    at = atr14(h, l, c)
    atr_med = float(np.nanmedian(at[-200:]))
    if not np.isfinite(atr_med) or atr_med <= 0:
        return []

    lows, _ = find_peaks(-l, prominence=prom_atr * atr_med, distance=distance)
    highs, _ = find_peaks(h, prominence=prom_atr * atr_med, distance=distance)
    out = []

    for pivs, arr, is_low in ((lows, l, True), (highs, h, False)):
        for k in range(1, len(pivs)):
            p2 = pivs[k]
            for j in range(k - 1, -1, -1):
                p1 = pivs[j]
                gap = p2 - p1
                if gap > gap_max:
                    break
                if gap < gap_min:
                    continue
                if not (np.isfinite(r[p1]) and np.isfinite(r[p2])):
                    continue
                rdiff = abs(float(r[p2] - r[p1]))
                if rdiff < min_rsi_diff:
                    continue
                depth = abs(float(arr[p2] - arr[p1])) / atr_med
                if depth < min_depth_atr:
                    continue
                if is_low:
                    if arr[p2] < arr[p1] and r[p2] > r[p1]:
                        kind = "regular_bullish"
                    elif include_hidden and arr[p2] > arr[p1] and r[p2] < r[p1]:
                        kind = "hidden_bullish"
                    else:
                        continue
                    hot = r[p2] <= 45
                else:
                    if arr[p2] > arr[p1] and r[p2] < r[p1]:
                        kind = "regular_bearish"
                    elif include_hidden and arr[p2] < arr[p1] and r[p2] > r[p1]:
                        kind = "hidden_bearish"
                    else:
                        continue
                    hot = r[p2] >= 55
                sc = (_score_gap(gap) + _score_rsi(rdiff) + _score_depth(depth)
                      + _score_ctx(float(r[p2]), is_low))
                out.append(dict(kind=kind, p1=int(p1), p2=int(p2), gap=int(gap),
                                price1=float(arr[p1]), price2=float(arr[p2]),
                                rsi1=float(r[p1]), rsi2=float(r[p2]),
                                depth_atr=round(depth, 2), rsi_diff=round(rdiff, 1),
                                hot=bool(hot), score=int(min(sc, 100)),
                                profile=prof_name))
                break
    out.sort(key=lambda x: x["p2"])
    return out


def load(token, tf):
    p = "%s/%s/perp/hyperliquid/%s/data.json" % (DATA, token, tf)
    if not os.path.exists(p):
        return None
    a = np.array(json.load(open(p)), dtype=np.float64)
    return a if len(a) >= 60 else None


def divergences_now(token, tf, lookback=3, atr_pct=None):
    """Dywergencje, ktorych drugi pivot wypada w ostatnich `lookback` swiecach.

    atr_pct: ATR% tokenu — gdy None, liczone z tego samego szeregu (3h-trend
    nie jest wymagany, bierzemy ATR% z przekazanego TF).
    """
    a = load(token, tf)
    if a is None:
        return []
    if atr_pct is None:
        atr_pct = atr_pct_of(a[:, 2], a[:, 3], a[:, 4])
    divs = find_divergences(a[:, 2], a[:, 3], a[:, 4], atr_pct=atr_pct)
    i_last = len(a) - 1
    return [d for d in divs if d["p2"] >= i_last - lookback]


def best_now(token, tf, lookback=3):
    d = divergences_now(token, tf, lookback)
    if not d:
        return None
    return max(d, key=lambda x: x["score"])


if __name__ == "__main__":
    print("=== PROFILE ZMIENNOSCI (ATR% 3h, 200 barow) ===")
    for _x in (None, 0.9, 1.0, 1.41, 1.7, 2.03, 2.5, 5.2):
        print("   ATR%%=%-6s -> %-8s %s" % (_x, vol_profile(_x),
                                            profile_params(_x)))
    print("\n=== SANITY: UNI 3h — czy łapie pare PM (14.11 -> 21.11) ===")
    a = load("UNI", "3h")
    _ap = atr_pct_of(a[:, 2], a[:, 3], a[:, 4]) if a is not None else None
    print("   ATR%% UNI 3h = %s -> profil %s" % (_ap, vol_profile(_ap)))
    divs = find_divergences(a[:, 2], a[:, 3], a[:, 4], atr_pct=_ap)
    for d in divs:
        if "bullish" in d["kind"] and d["p2"] > 2100:
            print("  ", {k: d[k] for k in ("kind", "p1", "p2", "gap", "rsi1", "rsi2",
                                           "depth_atr", "score", "profile")})

    print("\n=== TERAZ na 196 perpach (3h): najwyzszy score ===")
    uni = json.load(open(os.path.join(ROOT_DIR, "research", "lil_ben", "universe.json")))
    toks = [u["t"] if isinstance(u, dict) else u for u in uni]
    rows = []
    for t in toks:
        b = best_now(t, "3h")
        if b and b["score"] >= 55:
            rows.append((b["score"], t, b["kind"], b["gap"], round(b["rsi1"], 1),
                         round(b["rsi2"], 1), b["depth_atr"]))
    rows.sort(reverse=True)
    print("  kandydatow score>=55: %d / %d tokenow" % (len(rows), len(toks)))
    for r in rows[:12]:
        print("   score=%-3d %-8s %-16s gap=%-3d rsi %s->%s depth=%.1fATR" % r)
