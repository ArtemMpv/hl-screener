#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""triage_data.py — I/O i matematyka pomocnicza dla TRIAGE (VPS HL Screener).

Czyta WYLACZNIE dane, ktore juz sa na dysku (albo lokalne API 54450) — nie
dotyka silnikow produkcyjnych ani ich baz poza odczytem.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sys
import urllib.request

import numpy as np
import pandas as pd

DATA_DIR = os.environ.get("TRIAGE_DATA_DIR", DATA_ROOT)
API_BASE = os.environ.get("TRIAGE_API_BASE", "http://localhost:54450")
TFS = ("15m", "1h", "3h", "1d")


# ------------------------------------------------------------------ candles
def candle_path(token, tf, market="perp", src="hyperliquid"):
    return os.path.join(DATA_DIR, token, market, src, tf, "data.json")


def load_candles(token, tf, market="perp", src="hyperliquid", limit=None):
    """Zwraca np.array [ts,o,h,l,c,v] albo None."""
    p = candle_path(token, tf, market, src)
    if not os.path.exists(p):
        return None
    try:
        with open(p) as f:
            d = json.load(f)
    except Exception:
        return None
    if not d:
        return None
    a = np.array([[float(x[0]), float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[5] if len(x) > 5 else 0)]
                  for x in d], dtype=np.float64)
    if limit:
        a = a[-limit:]
    return a


def resample(a, src_tf="1h", dst_tf="2h"):
    """Agreguje swiece 1h -> 2h/4h (ts, open, high, low, close, volume)."""
    mult = {"2h": 2, "3h": 3, "4h": 4, "1d": 24}.get(dst_tf)
    if not mult or a is None or len(a) == 0:
        return a
    n = len(a) // mult * mult
    if n == 0:
        return a
    b = a[-n:].reshape(-1, mult, a.shape[1])
    out = np.empty((b.shape[0], a.shape[1]))
    out[:, 0] = b[:, 0, 0]
    out[:, 1] = b[:, 0, 1]
    out[:, 2] = b[:, :, 2].max(axis=1)
    out[:, 3] = b[:, :, 3].min(axis=1)
    out[:, 4] = b[:, -1, 4]
    out[:, 5] = b[:, :, 5].sum(axis=1)
    return out


def candles_for_tf(token, tf):
    """Zwraca swiece dla tf, budujac 2h/4h z 1h gdy brak pliku."""
    a = load_candles(token, tf)
    if a is not None:
        return a
    src = load_candles(token, "1h")
    if src is None:
        return None
    return resample(src, "1h", tf)


# ------------------------------------------------------------------- wskazniki
def ema(x, n):
    s = pd.Series(np.asarray(x, dtype=np.float64))
    return s.ewm(span=n, adjust=False).mean().to_numpy()


def rsi_wilder(a, n=14):
    c = a[:, 4]
    d = np.diff(c, prepend=c[0])
    up = np.where(d > 0, d, 0.0)
    dn = np.where(d < 0, -d, 0.0)
    ru = pd.Series(up).ewm(alpha=1.0 / n, adjust=False).mean().to_numpy()
    rd = pd.Series(dn).ewm(alpha=1.0 / n, adjust=False).mean().to_numpy()
    with np.errstate(divide="ignore", invalid="ignore"):
        rs = ru / np.where(rd == 0, np.nan, rd)
    rsi = 100.0 - 100.0 / (1.0 + rs)
    return np.where(np.isfinite(rsi), rsi, 50.0)


def atr14(a, n=14):
    h, l, c = a[:, 2], a[:, 3], a[:, 4]
    pc = np.concatenate(([c[0]], c[:-1]))
    tr = np.maximum(h - l, np.maximum(np.abs(h - pc), np.abs(l - pc)))
    return pd.Series(tr).ewm(alpha=1.0 / n, adjust=False).mean().to_numpy()


def pctile_rank(series, value, window=None):
    """Percentyl wartosci `value` w jej WLASNEJ historii (past-only)."""
    s = np.asarray(series, dtype=np.float64)
    s = s[np.isfinite(s)]
    if window:
        s = s[-window:]
    if len(s) < 20:
        return None
    return float((s <= value).mean() * 100.0)


def ema200_bias(a1d):
    """Czy close jest nad EMA200 1d (bool|None)."""
    if a1d is None or len(a1d) < 210:
        return None
    e = ema(a1d[:, 4], 200)
    return bool(a1d[-1, 4] > e[-1])


# ------------------------------------------------------------------- uniwersum
def _read_universe_list():
    """Lista tokenow z JEDNEGO zrodla prawdy: <DATA_DIR>/universe.json -> GET /tokens.

    Skan katalogow jest ZAKAZANY jako zrodlo uniwersum (decyzja PM 2026-11-29):
    katalogi zawieraja nieaktywne perpy ze starymi danymi (234 katalogi vs 179 tokenow).
    """
    path = os.path.join(DATA_DIR, "universe.json")
    errs = []
    try:
        with open(path) as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            raw = raw.get("tokens") or raw.get("universe") or raw.get("list") or []
        toks = [str(t).strip() for t in raw if str(t).strip()]
        if toks:
            return toks, "universe.json:%s" % path
        errs.append("%s (pusta lista)" % path)
    except Exception as e:
        errs.append("%s (%s)" % (path, e))
    try:
        with urllib.request.urlopen(API_BASE + "/tokens", timeout=20) as r:
            raw = json.loads(r.read().decode())
        if isinstance(raw, list) and raw:
            return [str(t).strip() for t in raw if str(t).strip()], "api:%s/tokens" % API_BASE
        errs.append("/tokens (pusta lista)")
    except Exception as e:
        errs.append("/tokens (%s)" % e)
    raise RuntimeError("brak zrodla uniwersum (skan katalogow zakazany): %s" % "; ".join(errs))


def universe():
    """Aktywne perpy HL — JEDNO zrodlo prawdy (universe.json -> /tokens), bez skanu katalogow.

    Straznik: kazdy token uniwersum musi miec katalog danych. Brak = RuntimeError,
    czyli przebieg konczy sie bledem w logu, a nie cichym skanem innych tokenow.
    """
    toks, src = _read_universe_list()
    missing = [t for t in toks
               if not os.path.isdir(os.path.join(DATA_DIR, t, "perp", "hyperliquid"))]
    if missing:
        print("[triage] GUARD FAIL: uniwersum (%s, n=%d) bez katalogu danych: %s"
              % (src, len(toks), ",".join(missing[:20])), file=sys.stderr)
        raise RuntimeError("uniwersum niezgodne z danymi: %d tokenow bez katalogu (%s)"
                           % (len(missing), ",".join(missing[:5])))
    return toks


def funding_all():
    """Biezace funding rates z lokalnego API (cache serwera)."""
    try:
        with urllib.request.urlopen(API_BASE + "/hl-funding", timeout=20) as r:
            d = json.loads(r.read().decode())
        return {k: float(v) for k, v in d.items() if isinstance(v, (int, float))}
    except Exception as e:
        print("[triage] /hl-funding niedostepne: %s" % e, file=sys.stderr)
        return {}


def oi_delta_24h(token, tf="1h"):
    """ΔOI 24h (%) z lokalnej historii OI (bez dotykania sieci)."""
    p = os.path.join(DATA_DIR, token, "oi_history", "data.json")
    if not os.path.exists(p):
        return None
    try:
        with open(p) as f:
            d = json.load(f)
        if isinstance(d, dict):
            d = d.get("data") or d.get("history") or []
        pts = []
        for x in d:
            if not isinstance(x, dict) or "oi" not in x:
                continue
            ts = x.get("time") or x.get("ts") or x.get("t")
            if ts is None:
                continue
            pts.append((float(ts), float(x["oi"])))
    except Exception:
        return None
    if len(pts) < 2:
        return None
    import time as _t
    now, cur = pts[-1]
    if (_t.time() * 1000 - now) > 6 * 3600 * 1000:  # historia OI nieaktualna (>6h)
        return None
    cutoff = now - 24 * 3600 * 1000 if now > 1e11 else now - 24 * 3600
    past = [p for p in pts if p[0] >= cutoff]
    if not past:
        return None
    ref = past[0][1]
    if ref <= 0:
        return None
    return float((cur - ref) / ref * 100.0)


def liq_tier(vol24h_usd):
    """Tier plynnosci po dziennym obrocie (T0 najplynniejsze)."""
    if vol24h_usd is None:
        return "?"
    if vol24h_usd >= 50e6:
        return "T0"
    if vol24h_usd >= 5e6:
        return "T1"
    return "T2"


def vol24h_usd(a1h):
    if a1h is None or len(a1h) < 24:
        return None
    last = a1h[-24:]
    return float((last[:, 5] * last[:, 4]).sum())


def market_stats(tokens=None):
    """Statystyki pelnego uniwersum: breadth, ATR/price percentyle, BTC."""
    toks = tokens or universe()
    above, pos24, atr_px = 0, 0, []
    n_ok = 0
    for t in toks:
        a1d = load_candles(t, "1d")
        if a1d is None or len(a1d) < 30:
            continue
        n_ok += 1
        bias = ema200_bias(a1d)
        if bias:
            above += 1
        if len(a1d) >= 2 and a1d[-2, 4] > 0 and a1d[-1, 4] > a1d[-2, 4]:
            pos24 += 1
        at = atr14(a1d[-120:])[-1]
        if at and a1d[-1, 4] > 0:
            atr_px.append(at / a1d[-1, 4])
    atr_px = np.array([x for x in atr_px if np.isfinite(x)])
    st = {
        "universe_n": n_ok,
        "breadth_over_ema200": round(above / n_ok * 100.0, 1) if n_ok else None,
        "breadth_pos24h": round(pos24 / n_ok * 100.0, 1) if n_ok else None,
        "atr_px_median": float(np.median(atr_px)) if len(atr_px) else None,
        "atr_px_series": atr_px,
        "btc_over_ema200": None,
        "btc_chg24h": None,
        "btc_funding": None,
    }
    a1d = load_candles("BTC", "1d")
    if a1d is not None and len(a1d) > 210:
        st["btc_over_ema200"] = ema200_bias(a1d)
        if len(a1d) >= 2:
            st["btc_chg24h"] = float((a1d[-1, 4] - a1d[-2, 4]) / a1d[-2, 4] * 100.0)
    return st


def atr_price_pctile(atr_px_series, token_atr_px):
    if token_atr_px is None or atr_px_series is None or len(atr_px_series) == 0:
        return None
    return float((atr_px_series <= token_atr_px).mean() * 100.0)
