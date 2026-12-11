#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
forward_3h.py — Model v4.0 "HL Futures 3h ALL_NORMAL (BBO)"
(paper trading ONLY, ZERO realnych zlecen, ZERO kluczy API).

rule_version = "v4.0-hl-3h-bbo"

Specyfikacja: 4-Projekty/HL-Screener/SPEC-MODEL-3H-HL.md
Stres-test:   4-Projekty/HL-Screener/POMIAR-HL-3H-STRESTEST-2026-11-24.md

Architektura (zweryfikowana na 267d / 196 perpach HL, 5/5 bramka PASS):
  1) Interwal 3h (zamkniete swiece 3h z granic UTC 00/03/06/09/12/15/18/21).
  2) Tryb ALL_NORMAL: wszystkie 3 sesje (Azja 00-08, Londyn 08-14, NY 14-21 UTC),
     bez odwracania kierunku i bez czujnikow rezimu; 21:00-24:00 UTC brak nowych otwarc.
  3) Setup SuperBB(20, 2.0) + RSI(14) dywergencja (pivot left=2/right=2, gap 5..15),
     warunek strefy BB_mid (entry < BB_mid dla LONG / entry > BB_mid dla SHORT).
     Geometria: SL = 2.5*atr_p, TP1 = BB_mid (50% -> BE), TP2 = 3.0*atr_p, MAX_HOLD = 48h (16 swiec 3h).
  4) Filtry 100% kauzalne:
     - Bias BTC z ostatniej zamknietej swiecy 3h (|bias| >= 0.2%, zgodny z kierunkiem).
     - Chmura Ichimoku 1D soft wylacznie z pelnych zamknietych dob UTC (< day_ts).
     - BTC crash filter <= -2.0% na zamknietej swiecy 3h (blokuje LONG).
     - Plynnosc 24h >= 100 000 USD, MAX_OPEN = 20, max 1 pozycja na token.
  5) Kauzalny next-bar SL_LOCK na koncu sesji (Azja 08:00, Londyn 14:00, NY 21:00 UTC).
  6) Realistyczne oplaty Hyperliquid Perps Tier 0 (Hybrid Maker ALO 0.015% / Stop Taker+slip 0.065%)
     oraz rownolegle Net Taker (0.09% RT).
  7) Pelna izolacja: <DATA_DIR>/forward_3h/v3h.sqlite (tabele runs, positions, signals, fills).

Tryby:
  --selftest    testy akceptacyjne (offline, syntetyczne, izolowany tmp DB)
  --dry-run     raport bez zapisu do DB produkcyjnego
  --report      wypisz ostatni zapisany raport
  --force       przebieg niezaleznie od harmonogramu
"""
import datetime as dt
import json
import math
import os
import sqlite3
import sys
import time
import urllib.request

# ---------------------------------------------------------------- konfiguracja
RULE_VERSION = "v4.0-hl-3h-bbo"

VPS_BASE = os.environ.get("FWD_3H_VPS", "http://127.0.0.1:54450").rstrip("/")
DATA_ROOT = os.environ.get("FWD_3H_DATA_ROOT", os.environ.get("HL_DATA", os.path.join(ROOT_DIR, "data")))
HL_INFO = "https://api.hyperliquid.xyz/info"
BASE_DIR = os.environ.get("FWD_3H_BASE", os.path.join(DATA_ROOT, "forward_3h"))
DB_PATH = os.environ.get("FWD_3H_DB", os.path.join(BASE_DIR, "v3h.sqlite"))
REPORT_JSON = os.path.join(BASE_DIR, "report_latest.json")
REPORT_TXT = os.path.join(BASE_DIR, "report_latest.txt")
ERRLOG = os.path.join(BASE_DIR, "errors_3h.log")

H1 = 3_600_000
H3 = 3 * H1
DAY = 24 * H1

BB_PERIOD = 20
BB_MULT = 2.0
RSI_PERIOD = 14
ATR_PERIOD = 14
PIVOT_LEFT = 2
PIVOT_RIGHT = 2
DIV_MIN_GAP = 5
DIV_MAX_GAP = 15
ZONE_TOL = 0.003
SL_BUFFER = 0.002
SL_ATR_MULT = 2.5
TP_ATR_MULT = 3.0
MAX_HOLD_BARS = 16
MAX_HOLD_HOURS = 48
FEE_BE_BUFFER = 0.0007

# Realistyczne oplaty Hyperliquid Perps Tier 0
FEE_ENTRY_MAKER = 0.00015   # 0.015% Post-Only ALO BBO
FEE_ENTRY_TAKER = 0.00045   # 0.045% fallback
FEE_EXIT_MAKER = 0.00015    # 0.015% TP1/TP2 ALO
FEE_EXIT_TAKER = 0.00045    # 0.045% Stop-Market
SLIP_STOP = 0.00020         # 0.020% poslizg SL/TIME
FEE_EXIT_STOP = FEE_EXIT_TAKER + SLIP_STOP  # 0.065%
FEE_TAKER_RT_PCT = 0.09     # 0.09% RT (2 x 0.045%)
MAKER_CHASE_TOL = 0.0005    # +/-0.05% BBO/Chase

SESSION_BIAS_THRESH = 0.002
BTC_CRASH_PCT_3H = -0.02
HALF = 0.5
MAX_OPEN_POSITIONS = 20

GRADE_B_MULT = 0.5
GRADE_RSI_LO, GRADE_RSI_HI = 40.0, 70.0
GRADE_RSI_LO_S, GRADE_RSI_HI_S = 30.0, 60.0

TIER_BIG_USD = 5_000_000
TIER_MID_USD = 1_000_000
TIER_BIG_MULT = 1.0
TIER_MID_MULT = 0.7
TIER_LOW_MULT = 0.4
MIN_LIQUIDITY_USD = 100_000

SESSIONS = (("Azja", 0, 8), ("Londyn", 8, 14), ("NY", 14, 21))
SESSION_END_HOUR = {"Azja": 8, "Londyn": 14, "NY": 21}
ACTIVE_ENTRY_SESSIONS = ("Azja", "Londyn", "NY")

HISTORY_DAYS_3H = 40   # 320 swiec 3h (wystarczajaco > BB+50)
HISTORY_DAYS_1D = 90   # 90 dob (wystarczajaco > 52 dla Ichimoku 1D)
WARM_BARS_3H = BB_PERIOD + 30
WARM_MS_3H = WARM_BARS_3H * H3

_SELFTEST = "--selftest" in sys.argv
_DRYRUN = "--dry-run" in sys.argv
_REPORT = "--report" in sys.argv
_FORCE = "--force" in sys.argv


# ---------------------------------------------------------------- pomocnicze
def now_ms():
    env = os.environ.get("FWD_3H_NOW")
    if env:
        try:
            return int(env)
        except ValueError:
            pass
    return int(time.time() * 1000)


def iso(ts_ms):
    if ts_ms is None:
        return None
    return dt.datetime.fromtimestamp(ts_ms / 1000, dt.timezone.utc).isoformat()


def log_err(msg):
    try:
        os.makedirs(BASE_DIR, exist_ok=True)
        with open(ERRLOG, "a") as fh:
            fh.write("%s %s\n" % (iso(now_ms()), msg))
    except Exception:
        pass


def fnum(x, default=None):
    try:
        v = float(x)
        return v if math.isfinite(v) else default
    except (TypeError, ValueError):
        return default


def f_num(x, dec=4):
    if x is None:
        return "-"
    try:
        return ("%%.%df" % dec) % float(x)
    except (TypeError, ValueError):
        return "-"


def http_json(url, timeout=60, retries=3, post_body=None):
    last = None
    for attempt in range(retries):
        try:
            if post_body is None:
                raw = urllib.request.urlopen(url, timeout=timeout).read()
            else:
                req = urllib.request.Request(
                    url, data=json.dumps(post_body).encode(),
                    headers={"Content-Type": "application/json"})
                raw = urllib.request.urlopen(req, timeout=timeout).read()
            return json.loads(raw)
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(0.7 * (2 ** attempt))
    log_err("http %s: %s" % (url.split("?")[0], last))
    return None


# ---------------------------------------------------------------- wskazniki
def rsi_series(closes, p=RSI_PERIOD):
    out = [None] * len(closes)
    if len(closes) <= p:
        return out
    gains = [max(closes[i] - closes[i - 1], 0.0) for i in range(1, p + 1)]
    losses = [max(closes[i - 1] - closes[i], 0.0) for i in range(1, p + 1)]
    ag, al = sum(gains) / p, sum(losses) / p
    out[p] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    for i in range(p + 1, len(closes)):
        d = closes[i] - closes[i - 1]
        ag = (ag * (p - 1) + max(d, 0.0)) / p
        al = (al * (p - 1) + max(-d, 0.0)) / p
        out[i] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    return out


def bb_series(closes, period=BB_PERIOD, mult=BB_MULT):
    n = len(closes)
    mid = [None] * n
    upper = [None] * n
    lower = [None] * n
    s = 0.0
    s2 = 0.0
    for i in range(n):
        s += closes[i]
        s2 += closes[i] * closes[i]
        if i >= period:
            o = closes[i - period]
            s -= o
            s2 -= o * o
        if i >= period - 1:
            m = s / period
            var = max(s2 / period - m * m, 0.0)
            dev = math.sqrt(var)
            mid[i] = m
            upper[i] = m + mult * dev
            lower[i] = m - mult * dev
    return mid, upper, lower


def atr_series(candles, p=ATR_PERIOD):
    n = len(candles)
    out = [None] * n
    if n <= p:
        return out
    trs = [0.0] * n
    trs[0] = candles[0]["h"] - candles[0]["l"]
    for i in range(1, n):
        h, l, pc = candles[i]["h"], candles[i]["l"], candles[i - 1]["c"]
        trs[i] = max(h - l, abs(h - pc), abs(l - pc))
    atr = sum(trs[1:p + 1]) / p
    out[p] = atr
    for i in range(p + 1, n):
        atr = (atr * (p - 1) + trs[i]) / p
        out[i] = atr
    return out


def pivot_flags(candles):
    n = len(candles)
    lo = [c["l"] for c in candles]
    hi = [c["h"] for c in candles]
    fl = [False] * n
    fh = [False] * n
    for i in range(PIVOT_LEFT, n - PIVOT_RIGHT):
        v = lo[i]
        if v < lo[i - 1] and v < lo[i - 2] and v < lo[i + 1] and v < lo[i + 2]:
            fl[i] = True
        v = hi[i]
        if v > hi[i - 1] and v > hi[i - 2] and v > hi[i + 1] and v > hi[i + 2]:
            fh[i] = True
    return fl, fh


def enrich(candles):
    closes = [c["c"] for c in candles]
    mid, up, lo = bb_series(closes)
    rsi = rsi_series(closes)
    atr = atr_series(candles, ATR_PERIOD)
    fl, fh = pivot_flags(candles)
    for i, c in enumerate(candles):
        c["mid"] = mid[i]
        c["upper"] = up[i]
        c["lower"] = lo[i]
        c["rsi"] = rsi[i]
        c["atr14"] = atr[i]
        c["plow"] = fl[i]
        c["phigh"] = fh[i]
    return candles


# ---------------------------------------------------------------- swiece 3h i 1d
def _parse_rows(rows, bar_ms, max_close_ms, since_ms=None):
    out = []
    seen = {}
    for row in rows:
        try:
            if isinstance(row, dict):
                t = int(row["t"])
                flag = int(row.get("flag", 0))
                o, h, l, c, v = float(row["o"]), float(row["h"]), float(row["l"]), float(row["c"]), float(row["v"])
            else:
                t = int(row[0])
                flag = int(row[6]) if len(row) > 6 else 0
                o, h, l, c, v = float(row[1]), float(row[2]), float(row[3]), float(row[4]), float(row[5])
        except (TypeError, ValueError, IndexError, KeyError):
            continue
        if flag:
            continue
        if t + bar_ms > max_close_ms:
            continue
        if since_ms is not None and t < since_ms:
            continue
        seen[t] = {"t": t, "o": o, "h": h, "l": l, "c": c, "v": v}
    for t in sorted(seen):
        out.append(seen[t])
    return out


def fetch_candles_3h(sym, since_ms, now):
    """Pobiera wylacznie ZAMKNIETE swiece 3h (flag==0 oraz t + 3h <= now)."""
    url = ("%s/data/%s?market=perp&source=hyperliquid&tf=3h&since=%d"
           % (VPS_BASE, sym, int(since_ms)))
    rows = None
    d = http_json(url, timeout=60, retries=2)
    if isinstance(d, dict):
        try:
            rows = d["sources"]["perp"]["hyperliquid"]["3h"]
        except (KeyError, TypeError):
            rows = None
    if rows is None:
        local_path = os.path.join(DATA_ROOT, sym, "perp", "hyperliquid", "3h", "data.json")
        if os.path.exists(local_path):
            try:
                raw = json.load(open(local_path))
                rows = raw["candles"] if isinstance(raw, dict) and "candles" in raw else raw
            except Exception:
                rows = None
    if not isinstance(rows, list):
        return []
    return _parse_rows(rows, H3, now, since_ms=since_ms)


def fetch_candles_1d(sym, since_ms, now):
    """Pobiera wylacznie PELNE ZAMKNIETE doby UTC (t + DAY <= day_start(now))."""
    day_now = (now // DAY) * DAY
    url = ("%s/data/%s?market=perp&source=hyperliquid&tf=1d&since=%d"
           % (VPS_BASE, sym, int(since_ms)))
    rows = None
    d = http_json(url, timeout=60, retries=2)
    if isinstance(d, dict):
        try:
            rows = d["sources"]["perp"]["hyperliquid"]["1d"]
        except (KeyError, TypeError):
            rows = None
    if rows is None:
        local_path = os.path.join(DATA_ROOT, sym, "perp", "hyperliquid", "1d", "data.json")
        if os.path.exists(local_path):
            try:
                raw = json.load(open(local_path))
                rows = raw["candles"] if isinstance(raw, dict) and "candles" in raw else raw
            except Exception:
                rows = None
    if not isinstance(rows, list):
        return []
    return _parse_rows(rows, DAY, day_now, since_ms=since_ms)


def ichimoku_1d(daily_candles):
    if len(daily_candles) < 52:
        return None
    win = daily_candles[-52:]

    def hl_range(n):
        sl = win[-n:]
        return max(d["h"] for d in sl), min(d["l"] for d in sl)

    h9, l9 = hl_range(9)
    h26, l26 = hl_range(26)
    h52, l52 = hl_range(52)
    tenkan = (h9 + l9) / 2.0
    kijun = (h26 + l26) / 2.0
    senkou_a = (tenkan + kijun) / 2.0
    senkou_b = (h52 + l52) / 2.0
    if senkou_a > senkou_b:
        cloud = "GREEN"
    elif senkou_a < senkou_b:
        cloud = "RED"
    else:
        cloud = "NEUTRAL"
    return {"tenkan": tenkan, "kijun": kijun, "senkou_a": senkou_a,
            "senkou_b": senkou_b, "cloud": cloud,
            "trend": "BULLISH" if tenkan > kijun else ("BEARISH" if tenkan < kijun else "NEUTRAL")}


def price_vs_cloud(price, ich):
    if not price or not ich:
        return None
    a, b = ich["senkou_a"], ich["senkou_b"]
    lo, hi = min(a, b), max(a, b)
    if price > hi:
        return "nad"
    if price < lo:
        return "pod"
    return "w"


def cloud_filter_ok(side, cloud, pvc):
    """Filtr Chmury Ichimoku 1D (tryb soft):
    LONG dozwolony gdy cloud==GREEN lub pvc==nad;
    SHORT dozwolony gdy cloud==RED lub pvc==pod."""
    if cloud is None or pvc is None:
        return False
    if side == "LONG":
        return (cloud == "GREEN") or (pvc == "nad")
    return (cloud == "RED") or (pvc == "pod")


# ---------------------------------------------------------------- setup 3h
def detect_setup_at(candles, i):
    p2 = i - 2
    if p2 < BB_PERIOD + 5 or i < BB_PERIOD + 5:
        return None
    trig = candles[i]
    if trig["mid"] is None or trig["lower"] is None or trig["upper"] is None:
        return None
    if trig["rsi"] is None:
        return None
    prev_c = candles[i - 1]

    # ---------------- LONG
    if candles[p2]["plow"] and candles[p2]["lower"] is not None:
        p2_price = candles[p2]["l"]
        p1_found = None
        for gap in range(DIV_MIN_GAP, DIV_MAX_GAP + 1):
            p1 = p2 - gap
            if p1 < BB_PERIOD + 5:
                break
            if not candles[p1]["plow"] or candles[p1]["rsi"] is None:
                continue
            p1_price = candles[p1]["l"]
            if p2_price >= p1_price:
                continue
            if candles[p2]["rsi"] <= candles[p1]["rsi"]:
                continue
            p1_found = (p1, p1_price)
            break
        if p1_found:
            p1, p1_price = p1_found
            zone_ok = False
            for idx, price in ((p1, p1_price), (p2, p2_price)):
                band = candles[idx]["lower"]
                if band is not None and price <= band * (1.0 + ZONE_TOL):
                    zone_ok = True
                    break
            if zone_ok:
                trig_ok = (trig["c"] > trig["lower"]) or (trig["h"] > prev_c["h"])
                if trig_ok:
                    entry = trig["c"]
                    pivot_sl = p2_price * (1.0 - SL_BUFFER)
                    atr_p = abs(entry - pivot_sl) / 1.5
                    sl = entry - SL_ATR_MULT * atr_p
                    tp1 = trig["mid"]
                    tp2 = entry + TP_ATR_MULT * atr_p
                    if sl < entry and tp1 is not None and tp1 > entry and tp2 is not None and tp2 > tp1:
                        return {
                            "side": "LONG", "entry": entry, "sl": sl,
                            "tp1": tp1, "tp2": tp2, "atr14": trig.get("atr14"),
                            "pivot_idx": p2, "prev_idx": p1,
                            "pivot_price": p2_price, "prev_price": p1_price,
                            "pivot_rsi": candles[p2]["rsi"], "prev_rsi": candles[p1]["rsi"],
                            "trigger_idx": i, "trigger_ts": trig["t"],
                        }

    # ---------------- SHORT
    if candles[p2]["phigh"] and candles[p2]["upper"] is not None:
        p2_price = candles[p2]["h"]
        p1_found = None
        for gap in range(DIV_MIN_GAP, DIV_MAX_GAP + 1):
            p1 = p2 - gap
            if p1 < BB_PERIOD + 5:
                break
            if not candles[p1]["phigh"] or candles[p1]["rsi"] is None:
                continue
            p1_price = candles[p1]["h"]
            if p2_price <= p1_price:
                continue
            if candles[p2]["rsi"] >= candles[p1]["rsi"]:
                continue
            p1_found = (p1, p1_price)
            break
        if p1_found:
            p1, p1_price = p1_found
            zone_ok = False
            for idx, price in ((p1, p1_price), (p2, p2_price)):
                band = candles[idx]["upper"]
                if band is not None and price >= band * (1.0 - ZONE_TOL):
                    zone_ok = True
                    break
            if zone_ok:
                trig_ok = (trig["c"] < trig["upper"]) or (trig["l"] < prev_c["l"])
                if trig_ok:
                    entry = trig["c"]
                    pivot_sl = p2_price * (1.0 + SL_BUFFER)
                    atr_p = abs(entry - pivot_sl) / 1.5
                    sl = entry + SL_ATR_MULT * atr_p
                    tp1 = trig["mid"]
                    tp2 = entry - TP_ATR_MULT * atr_p
                    if sl > entry and tp1 is not None and tp1 < entry and tp2 is not None and tp2 < tp1:
                        return {
                            "side": "SHORT", "entry": entry, "sl": sl,
                            "tp1": tp1, "tp2": tp2, "atr14": trig.get("atr14"),
                            "pivot_idx": p2, "prev_idx": p1,
                            "pivot_price": p2_price, "prev_price": p1_price,
                            "pivot_rsi": candles[p2]["rsi"], "prev_rsi": candles[p1]["rsi"],
                            "trigger_idx": i, "trigger_ts": trig["t"],
                        }
    return None


# ---------------------------------------------------------------- sesje i BTC
def session_of_hour(h):
    for name, s, e in SESSIONS:
        if s <= h < e:
            return name
    return None


def session_of_ts(ts_ms):
    return session_of_hour(dt.datetime.fromtimestamp(ts_ms / 1000, dt.timezone.utc).hour)


def session_end_ms(entry_ms):
    ses = session_of_ts(entry_ms)
    if ses is None:
        return None
    day = (entry_ms // DAY) * DAY
    return day + SESSION_END_HOUR[ses] * H1


def btc_bias_3h(btc_candles):
    """Bias BTC z ostatniej zamknietej swiecy 3h (100% kauzalny)."""
    if not btc_candles:
        return None, "brak_danych"
    last = btc_candles[-1]
    if last["o"] <= 0:
        return None, "brak_danych"
    return last["c"] / last["o"] - 1.0, "ok"


def bias_aligned(side, bias_pct, status):
    if status != "ok" or bias_pct is None:
        return False, "bias_" + (status or "brak")
    if abs(bias_pct) < SESSION_BIAS_THRESH:
        return False, "bias_neutral"
    up = bias_pct > 0
    if (side == "LONG" and up) or (side == "SHORT" and not up):
        return True, "bias_zgodny"
    return False, "bias_przeciwny"


def btc_crash_3h(btc_candles):
    if not btc_candles or len(btc_candles) < 2:
        return False, None
    last = btc_candles[-1]
    prev = btc_candles[-2]
    if prev["c"] <= 0:
        return False, None
    pct = last["c"] / prev["c"] - 1.0
    return (pct <= BTC_CRASH_PCT_3H), pct


def liquidity_tier(day_ntl_vlm):
    v = fnum(day_ntl_vlm)
    if v is None:
        return 0.0, "brak"
    if v < MIN_LIQUIDITY_USD:
        return 0.0, "ponizej_progu"
    if v >= TIER_BIG_USD:
        return TIER_BIG_MULT, "big"
    if v >= TIER_MID_USD:
        return TIER_MID_MULT, "mid"
    return TIER_LOW_MULT, "low"


def grade_1d(side, rsi14_1d, cloud, pvc):
    if side == "LONG":
        ok = (cloud == "GREEN" and pvc == "nad" and rsi14_1d is not None
              and GRADE_RSI_LO <= rsi14_1d <= GRADE_RSI_HI)
    else:
        ok = (cloud == "RED" and pvc == "pod" and rsi14_1d is not None
              and GRADE_RSI_LO_S <= rsi14_1d <= GRADE_RSI_HI_S)
    return ("A" if ok else "B"), (1.0 if ok else GRADE_B_MULT)


# ---------------------------------------------------------------- HL kontekst
def hl_market_ctx():
    ctx = {}
    d = http_json(HL_INFO, timeout=60, post_body={"type": "metaAndAssetCtxs"})
    if isinstance(d, list) and len(d) >= 2:
        meta, ctxs = d[0], d[1]
        for u, c in zip(meta.get("universe", []), ctxs):
            name = u.get("name")
            if name:
                ctx[name] = dict(c or {})
    mids = http_json(HL_INFO, timeout=60, post_body={"type": "allMids"})
    if isinstance(mids, dict):
        for name, m in mids.items():
            ctx.setdefault(name, {})["midPx"] = fnum(m)
    for name, c in ctx.items():
        c["dayNtlVlm"] = fnum(c.get("dayNtlVlm"))
        c["midPx"] = fnum(c.get("midPx"))
        c["markPx"] = fnum(c.get("markPx"))
        c["oraclePx"] = fnum(c.get("oraclePx"))
        c["funding"] = fnum(c.get("funding"))
        c["openInterest"] = fnum(c.get("openInterest"))
    return ctx


# ---------------------------------------------------------------- SQLite
SCHEMA = """
CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL, side TEXT NOT NULL, rule_version TEXT NOT NULL,
  signal_origin TEXT, entry_fill_mode TEXT,
  session TEXT, session_end_ms INTEGER, opened_utc TEXT, entry_ms INTEGER,
  trigger_ts INTEGER,
  entry_price REAL, sl REAL, tp1 REAL, tp2 REAL,
  size_mult REAL, grade TEXT, grade_mult REAL,
  bias_status TEXT, bias_pct REAL,
  liq_tier TEXT, liq_mult REAL, day_ntl_vlm REAL,
  rsi14_1d REAL, ichimoku_cloud_1d TEXT, price_vs_cloud_1d TEXT,
  half1_state TEXT DEFAULT 'open', half1_price REAL,
  half2_state TEXT DEFAULT 'open',
  status TEXT DEFAULT 'open', closed_utc TEXT, exit_reason TEXT, exit_price REAL,
  gross_pct REAL, cost_hybrid_pct REAL, net_pct REAL, net_taker_pct REAL,
  mae_pct REAL, mfe_pct REAL, bars_held INTEGER
);
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, utc TEXT, rule_version TEXT, token TEXT, side TEXT,
  session TEXT, trigger_ts INTEGER, entry_price REAL, sl REAL, tp1 REAL, tp2 REAL,
  bias_pct REAL, bias_status TEXT, ichimoku_cloud_1d TEXT, price_vs_cloud_1d TEXT,
  day_ntl_vlm REAL, action TEXT, reason TEXT
);
CREATE TABLE IF NOT EXISTS fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id INTEGER, ts INTEGER, utc TEXT, token TEXT, side TEXT,
  action TEXT, qty_fraction REAL, price REAL, pnl_pct REAL, fee_rate REAL, note TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, utc TEXT, rule_version TEXT, mode TEXT, session TEXT,
  opened INTEGER, closed INTEGER, open_total INTEGER, setups_found INTEGER,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);
CREATE INDEX IF NOT EXISTS idx_positions_tok_trig ON positions(token, trigger_ts);
CREATE INDEX IF NOT EXISTS idx_signals_ts ON signals(ts);
CREATE INDEX IF NOT EXISTS idx_fills_position ON fills(position_id);
"""


def db_connect(path=None):
    p = path or DB_PATH
    os.makedirs(os.path.dirname(p), exist_ok=True)
    con = sqlite3.connect(p, timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    con.commit()
    return con


def insert_position(con, rec):
    cols = list(rec.keys())
    sql = "INSERT INTO positions (%s) VALUES (%s)" % (
        ",".join(cols), ",".join("?" for _ in cols))
    cur = con.execute(sql, [rec[k] for k in cols])
    con.commit()
    return cur.lastrowid


def insert_signal(con, rec):
    cols = list(rec.keys())
    sql = "INSERT INTO signals (%s) VALUES (%s)" % (
        ",".join(cols), ",".join("?" for _ in cols))
    con.execute(sql, [rec[k] for k in cols])
    con.commit()


def insert_fill(con, position_id, ts, token, side, action, qty, price, pnl, fee_rate=None, note=""):
    con.execute(
        "INSERT INTO fills (position_id, ts, utc, token, side, action, qty_fraction,"
        " price, pnl_pct, fee_rate, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (position_id, ts, iso(ts), token, side, action, qty, price, pnl, fee_rate, note))
    con.commit()


def open_positions(con):
    return [dict(r) for r in con.execute(
        "SELECT * FROM positions WHERE status='open' ORDER BY id")]


def already_opened_trigger(con, token, trigger_ts):
    r = con.execute(
        "SELECT id FROM positions WHERE token=? AND trigger_ts=? LIMIT 1",
        (token, trigger_ts)).fetchone()
    return r is not None


# ---------------------------------------------------------------- wyjscia 3h
def simulate_exit(pos, candles, start_idx, end_ms):
    """Symulacja wyjscia 3h BBO:
    - Realistyczne oplaty HL Tier 0 per fill (ALO 0.015% entry+TP / Taker 0.045%+slip 0.020% SL/TIME).
    - Poprawny znak MAE/MFE dla LONG i SHORT.
    - Strict next-bar SL_LOCK (ustawiany po zamknieciu swiecy >= end_ms, aktywny od kolejnej swiecy).
    - Max hold 48h (16 swiec 3h)."""
    entry = pos["entry_price"]
    side = pos["side"]
    sign = 1 if side == "LONG" else -1
    cur_sl = pos["sl"]
    tp1 = pos.get("tp1")
    tp2 = pos.get("tp2")
    max_horizon_ms = pos["entry_ms"] + MAX_HOLD_HOURS * H1

    half1 = pos.get("half1_state") or "open"
    half2 = pos.get("half2_state") or "open"
    half1_price = pos.get("half1_price")
    gross = 0.0
    if half1 == "closed" and half1_price:
        gross += HALF * (sign * (half1_price / entry - 1.0) * 100.0)
        cur_sl = max(cur_sl, entry) if sign == 1 else min(cur_sl, entry)
        fee_entry = FEE_ENTRY_MAKER if pos.get("entry_fill_mode") == "MAKER_ALO" else FEE_ENTRY_TAKER
        cost_hybrid_pct = (fee_entry + HALF * FEE_EXIT_MAKER) * 100.0
    else:
        cost_hybrid_pct = None
    mae = None
    mfe = None
    bars = 0
    fills = []
    exit_reason = None
    exit_price = None
    session_locked = False
    entry_fill_mode = pos.get("entry_fill_mode")

    for j in range(start_idx, len(candles)):
        c = candles[j]
        if c["t"] < pos["entry_ms"]:
            continue
        if entry_fill_mode is None:
            maker_ok = (c["l"] <= entry * (1.0 + MAKER_CHASE_TOL)) if sign == 1 else (c["h"] >= entry * (1.0 - MAKER_CHASE_TOL))
            entry_fill_mode = "MAKER_ALO" if maker_ok else "TAKER_FALLBACK"

        bars += 1
        lo, hi, close = c["l"], c["h"], c["c"]
        pl_lo = sign * (lo / entry - 1.0) * 100.0
        pl_hi = sign * (hi / entry - 1.0) * 100.0
        bar_adverse = min(pl_lo, pl_hi)
        bar_favorable = max(pl_lo, pl_hi)
        mae = bar_adverse if mae is None else min(mae, bar_adverse)
        mfe = bar_favorable if mfe is None else max(mfe, bar_favorable)

        # 1) SL zawsze pierwszy
        if half2 == "open":
            hit_sl = (lo <= cur_sl) if sign == 1 else (hi >= cur_sl)
            if hit_sl:
                p = cur_sl
                pnl1 = sign * (p / entry - 1.0) * 100.0
                rem_qty = 0.5 if half1 == "closed" else 1.0
                reason = "SL_LOCK" if (session_locked and cur_sl != pos["sl"]) else ("SL_BE" if half1 == "closed" else "SL")
                fills.append((reason, rem_qty, p, pnl1, FEE_EXIT_STOP))
                gross += rem_qty * pnl1
                exit_reason = reason
                exit_price = p
                half1 = "closed"
                half2 = "closed"
                break

        # 2) TP1 (50%, ALO Maker) -> SL na BE
        if half1 == "open" and tp1 is not None:
            tp1_ok = (tp1 > entry) if sign == 1 else (tp1 < entry)
            hit_tp1 = tp1_ok and ((hi >= tp1) if sign == 1 else (lo <= tp1))
            if hit_tp1:
                p = tp1
                pnl1 = sign * (p / entry - 1.0) * 100.0
                fills.append(("TP1", HALF, p, pnl1, FEE_EXIT_MAKER))
                gross += HALF * pnl1
                half1 = "closed"
                half1_price = p
                cur_sl = max(cur_sl, entry) if sign == 1 else min(cur_sl, entry)

        # 3) TP2 (reszta, ALO Maker)
        if half2 == "open" and tp2 is not None:
            tp2_ok = (tp2 > entry) if sign == 1 else (tp2 < entry)
            hit_tp2 = tp2_ok and ((hi >= tp2) if sign == 1 else (lo <= tp2))
            if hit_tp2:
                p = tp2
                pnl2 = sign * (p / entry - 1.0) * 100.0
                rem_qty = 0.5 if half1 == "closed" else 1.0
                fills.append(("TP2", rem_qty, p, pnl2, FEE_EXIT_MAKER))
                gross += rem_qty * pnl2
                exit_reason = "TP2"
                exit_price = p
                half1 = "closed"
                half2 = "closed"
                break

        # 4) Max hold 48h (16 swiec 3h)
        if c["t"] >= max_horizon_ms or bars >= MAX_HOLD_BARS:
            p = close
            pnl_end = sign * (p / entry - 1.0) * 100.0
            rem_qty = 0.5 if half1 == "closed" else 1.0
            fills.append(("TIME_LIMIT", rem_qty, p, pnl_end, FEE_EXIT_STOP))
            gross += rem_qty * pnl_end
            exit_reason = "TIME_LIMIT"
            exit_price = p
            half1 = "closed"
            half2 = "closed"
            break

        # 5) Strict next-bar SL_LOCK
        if end_ms is not None and c["t"] >= end_ms and not session_locked:
            session_locked = True
            pnl_sess = sign * (close / entry - 1.0)
            if pnl_sess > 0.0:
                if sign == 1:
                    lock_sl = entry + 0.5 * (close - entry)
                    cur_sl = max(cur_sl, max(lock_sl, entry * (1.0 + FEE_BE_BUFFER)))
                else:
                    lock_sl = entry - 0.5 * (entry - close)
                    cur_sl = min(cur_sl, min(lock_sl, entry * (1.0 - FEE_BE_BUFFER)))

    if exit_reason is None:
        return None

    fee_entry = FEE_ENTRY_MAKER if entry_fill_mode == "MAKER_ALO" else FEE_ENTRY_TAKER
    if cost_hybrid_pct is not None:
        cost_now = cost_hybrid_pct + sum(qty * fee_ex for _, qty, _, _, fee_ex in fills) * 100.0
    else:
        cost_now = (fee_entry + sum(qty * fee_ex for _, qty, _, _, fee_ex in fills)) * 100.0
    net_pct = gross - cost_now
    net_taker_pct = gross - FEE_TAKER_RT_PCT
    return {
        "exit_reason": exit_reason, "exit_price": exit_price,
        "half1_price": half1_price, "entry_fill_mode": entry_fill_mode,
        "gross_pct": gross, "cost_hybrid_pct": cost_now,
        "net_pct": net_pct, "net_taker_pct": net_taker_pct,
        "mae": mae, "mfe": mfe, "bars": bars,
        "fills": fills, "half1": half1, "half2": half2,
    }


def apply_exit_to_db(con, pos, sim, now):
    for action, qty, price, pnl, fee_rate in sim["fills"]:
        insert_fill(con, pos["id"], now, pos["token"], pos["side"], action,
                    qty, price, pnl, fee_rate, "v4.0 3h BBO real HL fees")
    con.execute(
        "UPDATE positions SET status='closed', half1_state=?, half1_price=?,"
        " half2_state=?, entry_fill_mode=?, closed_utc=?, exit_reason=?, exit_price=?,"
        " gross_pct=?, cost_hybrid_pct=?, net_pct=?, net_taker_pct=?,"
        " mae_pct=?, mfe_pct=?, bars_held=? WHERE id=?",
        ("closed", sim["half1_price"], "closed", sim["entry_fill_mode"],
         iso(now), sim["exit_reason"], sim["exit_price"],
         sim["gross_pct"], sim["cost_hybrid_pct"], sim["net_pct"], sim["net_taker_pct"],
         sim["mae"], sim["mfe"], sim["bars"], pos["id"]))
    con.commit()


# ---------------------------------------------------------------- raport
def build_report(con, now, mode, extra):
    openp = open_positions(con)
    stats = con.execute(
        "SELECT COUNT(*) n, AVG(net_pct) avg_net, SUM(net_pct) sum_net,"
        " SUM(net_taker_pct) sum_taker, SUM(gross_pct) sum_gross"
        " FROM positions WHERE status='closed' AND net_pct IS NOT NULL AND mae_pct IS NOT NULL"
    ).fetchone()
    n_closed = stats["n"] or 0
    wins = con.execute(
        "SELECT COUNT(*) c FROM positions WHERE status='closed' AND net_pct > 0"
        " AND mae_pct IS NOT NULL").fetchone()["c"]
    L = []
    L.append("%s (3h ALL_NORMAL BBO + Cloud 1D + Real HL Fees) | %s | tryb: %s" % (RULE_VERSION, iso(now), mode))
    L.append("sesja: %s (aktywne: Azja/Londyn/NY) | bias BTC 3h: %s %% (%s) | krach BTC 3h: %s (%s %%)" % (
        extra.get("session"),
        f_num((extra.get("bias_pct") or 0) * 100, 3), extra.get("bias_status"),
        extra.get("btc_crash"), f_num((extra.get("btc_3h_pct") or 0) * 100, 2)))
    L.append("setupy: %d | otwarte: %d/%d | zamkniete ten przebieg: %d | zamkniete all: %d (cel N>=100)" % (
        extra.get("setups_found", 0), len(openp), MAX_OPEN_POSITIONS, extra.get("closed_now", 0), n_closed))
    if n_closed:
        L.append("wynik: sum NetH %s %% (Taker %s %%, Gross %s %%) | avg %s %% | WR %s %% | n=%d" % (
            f_num(stats["sum_net"], 2), f_num(stats["sum_taker"], 2), f_num(stats["sum_gross"], 2),
            f_num(stats["avg_net"], 3), f_num(100.0 * wins / n_closed, 1), n_closed))
    if openp:
        L.append("-- pozycje otwarte --")
        for p in openp:
            L.append("  %-6s %-8s entry %s | SL %s | TP1 %s | TP2 %s | cloud %s/%s | sesja %s" % (
                p["side"], p["token"],
                f_num(p["entry_price"], 6), f_num(p["sl"], 6), f_num(p["tp1"], 6), f_num(p["tp2"], 6),
                p.get("ichimoku_cloud_1d"), p.get("price_vs_cloud_1d"), p["session"]))
    if extra.get("closed_detail"):
        L.append("-- zamkniete w tym przebiegu --")
        for d in extra["closed_detail"]:
            L.append("  %-6s %-8s %-12s @ %s | NetH %s %% (Taker %s %%, cost %s %%)" % (
                d["side"], d["token"], d["exit_reason"], f_num(d["exit_price"], 6),
                f_num(d["net_pct"], 3), f_num(d["net_taker_pct"], 3), f_num(d["cost_hybrid_pct"], 3)))
    if extra.get("setups_detail"):
        L.append("-- setupy wykryte --")
        for d in extra["setups_detail"]:
            L.append("  %-6s %-8s entry %s | SL %s | TP1 %s | TP2 %s | cloud %s/%s | veto %s" % (
                d["side"], d["token"],
                f_num(d["entry"], 6), f_num(d["sl"], 6), f_num(d["tp1"], 6), f_num(d["tp2"], 6),
                d.get("ichimoku_cloud_1d"), d.get("price_vs_cloud_1d"), d.get("veto")))
    return "\n".join(L)


def write_report(now, mode, extra, text):
    os.makedirs(BASE_DIR, exist_ok=True)
    payload = {
        "rule_version": RULE_VERSION, "ts": now, "utc": iso(now), "mode": mode,
        "session": extra.get("session"),
        "setups_found": extra.get("setups_found", 0),
        "opened": extra.get("opened", 0), "closed_now": extra.get("closed_now", 0),
        "open_total": extra.get("open_total", 0),
        "bias_pct": extra.get("bias_pct"), "bias_status": extra.get("bias_status"),
        "btc_crash": extra.get("btc_crash"), "btc_3h_pct": extra.get("btc_3h_pct"),
        "text": text,
        "positions_open": [
            {k: p.get(k) for k in ("id", "token", "side", "signal_origin", "entry_price", "sl",
                                   "tp1", "tp2", "size_mult", "grade", "bias_status",
                                   "liq_tier", "session", "opened_utc")}
            for p in extra.get("open_positions", [])],
        "closed": extra.get("closed_detail", []),
        "setups": extra.get("setups_detail", []),
    }
    tmp = REPORT_JSON + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, REPORT_JSON)
    tmp = REPORT_TXT + ".tmp"
    with open(tmp, "w") as fh:
        fh.write(text + "\n")
    os.replace(tmp, REPORT_TXT)


# ---------------------------------------------------------------- przebieg
def run_once(now=None):
    now = now or now_ms()
    hour = dt.datetime.fromtimestamp(now / 1000, dt.timezone.utc).hour
    mode = "dry-run" if _DRYRUN else "live"
    session = session_of_hour(hour)

    con = db_connect()
    hl = hl_market_ctx()
    since_3h = now - HISTORY_DAYS_3H * DAY
    since_1d = now - HISTORY_DAYS_1D * DAY

    btc_candles = fetch_candles_3h("BTC", since_3h, now)
    bias_pct, bias_status = btc_bias_3h(btc_candles)
    crash, btc_3h = btc_crash_3h(btc_candles)

    tokens = sorted(t for t, c in hl.items()
                    if c.get("midPx") and c.get("dayNtlVlm") is not None)

    setups_detail = []
    closed_detail = []
    opened_count = 0
    rejected = []
    open_pos = open_positions(con)
    open_tokens = {p["token"] for p in open_pos}

    # --- 1) zarzadzanie otwartymi pozycjami
    for p in open_pos:
        cands = fetch_candles_3h(p["token"], p["entry_ms"] - WARM_MS_3H, now)
        if not cands:
            continue
        idx = None
        for j, c in enumerate(cands):
            if c["t"] >= p["entry_ms"]:
                idx = j
                break
        if idx is None:
            continue
        sim = simulate_exit(p, cands, idx, p.get("session_end_ms"))
        if sim is None:
            continue
        if not _DRYRUN:
            apply_exit_to_db(con, p, sim, now)
        closed_detail.append({
            "token": p["token"], "side": p["side"],
            "exit_reason": sim["exit_reason"], "exit_price": sim["exit_price"],
            "gross_pct": sim["gross_pct"], "cost_hybrid_pct": sim["cost_hybrid_pct"],
            "net_pct": sim["net_pct"], "net_taker_pct": sim["net_taker_pct"],
        })
        open_tokens.discard(p["token"])

    # --- 2) nowe setupy (ALL_NORMAL: Azja, Londyn, NY)
    if session in ACTIVE_ENTRY_SESSIONS:
        for tok in tokens:
            if tok in open_tokens:
                continue
            if len(open_tokens) >= MAX_OPEN_POSITIONS:
                rejected.append((tok, "limit ekspozycji"))
                break
            cands = enrich(fetch_candles_3h(tok, since_3h, now))
            if len(cands) < BB_PERIOD + 25:
                continue
            setup = detect_setup_at(cands, len(cands) - 1)
            if not setup:
                continue
            entry_ms = setup["trigger_ts"] + H3
            # Akceptuj tylko swiezo zamkniety bar 3h (nie starszy niz 3h od now)
            if now - entry_ms >= H3:
                continue
            if already_opened_trigger(con, tok, setup["trigger_ts"]):
                continue
            entry_ses = session_of_ts(entry_ms)
            if entry_ses not in ACTIVE_ENTRY_SESSIONS:
                rejected.append((tok, "wejscie poza sesja (%s)" % entry_ses))
                continue

            h = hl.get(tok) or {}
            aligned, bstat = bias_aligned(setup["side"], bias_pct, bias_status)
            daily = fetch_candles_1d(tok, since_1d, now)
            ich = ichimoku_1d(daily)
            r1d = rsi_series([d["c"] for d in daily])[-1] if len(daily) > RSI_PERIOD else None
            pvc = price_vs_cloud(setup["entry"], ich)
            cloud = ich["cloud"] if ich else None

            if not aligned:
                rejected.append((tok, "btc_bias:%s" % bstat))
                if not _DRYRUN:
                    insert_signal(con, {
                        "ts": now, "utc": iso(now), "rule_version": RULE_VERSION,
                        "token": tok, "side": setup["side"], "session": entry_ses,
                        "trigger_ts": setup["trigger_ts"], "entry_price": setup["entry"],
                        "sl": setup["sl"], "tp1": setup["tp1"], "tp2": setup["tp2"],
                        "bias_pct": bias_pct, "bias_status": bstat,
                        "ichimoku_cloud_1d": cloud, "price_vs_cloud_1d": pvc,
                        "day_ntl_vlm": h.get("dayNtlVlm"), "action": "REJECTED", "reason": bstat,
                    })
                continue

            if not cloud_filter_ok(setup["side"], cloud, pvc):
                reason = "cloud_1d:%s/%s" % (cloud, pvc)
                rejected.append((tok, reason))
                if not _DRYRUN:
                    insert_signal(con, {
                        "ts": now, "utc": iso(now), "rule_version": RULE_VERSION,
                        "token": tok, "side": setup["side"], "session": entry_ses,
                        "trigger_ts": setup["trigger_ts"], "entry_price": setup["entry"],
                        "sl": setup["sl"], "tp1": setup["tp1"], "tp2": setup["tp2"],
                        "bias_pct": bias_pct, "bias_status": "ALIGNED",
                        "ichimoku_cloud_1d": cloud, "price_vs_cloud_1d": pvc,
                        "day_ntl_vlm": h.get("dayNtlVlm"), "action": "REJECTED", "reason": reason,
                    })
                continue

            grade, gmult = grade_1d(setup["side"], r1d, cloud, pvc)
            lmult, ltier = liquidity_tier(h.get("dayNtlVlm"))
            size = min(gmult, lmult)
            veto = "BTC crash" if (setup["side"] == "LONG" and crash) else None
            if not veto and size <= 0:
                veto = "plynnosc ponizej progu"

            detail = {
                "side": setup["side"], "token": tok, "entry": setup["entry"],
                "sl": setup["sl"], "tp1": setup["tp1"], "tp2": setup["tp2"],
                "grade": grade, "bias_status": "ALIGNED", "liq_tier": ltier,
                "size_mult": round(size, 4), "veto": veto, "rsi14_1d": r1d,
                "ichimoku_cloud_1d": cloud, "price_vs_cloud_1d": pvc,
                "day_ntl_vlm": h.get("dayNtlVlm"),
            }
            setups_detail.append(detail)
            if veto:
                rejected.append((tok, veto))
                if not _DRYRUN:
                    insert_signal(con, {
                        "ts": now, "utc": iso(now), "rule_version": RULE_VERSION,
                        "token": tok, "side": setup["side"], "session": entry_ses,
                        "trigger_ts": setup["trigger_ts"], "entry_price": setup["entry"],
                        "sl": setup["sl"], "tp1": setup["tp1"], "tp2": setup["tp2"],
                        "bias_pct": bias_pct, "bias_status": "ALIGNED",
                        "ichimoku_cloud_1d": cloud, "price_vs_cloud_1d": pvc,
                        "day_ntl_vlm": h.get("dayNtlVlm"), "action": "VETO", "reason": veto,
                    })
                continue
            if _DRYRUN:
                continue

            rec = {
                "token": tok, "side": setup["side"], "rule_version": RULE_VERSION,
                "signal_origin": "3H_ALL_NORMAL", "entry_fill_mode": None,
                "session": entry_ses, "session_end_ms": session_end_ms(entry_ms),
                "opened_utc": iso(now), "entry_ms": entry_ms, "trigger_ts": setup["trigger_ts"],
                "entry_price": setup["entry"], "sl": setup["sl"],
                "tp1": setup["tp1"], "tp2": setup["tp2"],
                "size_mult": round(size, 4), "grade": grade, "grade_mult": gmult,
                "bias_status": "ALIGNED", "bias_pct": bias_pct,
                "liq_tier": ltier, "liq_mult": lmult,
                "day_ntl_vlm": h.get("dayNtlVlm"), "rsi14_1d": r1d,
                "ichimoku_cloud_1d": cloud, "price_vs_cloud_1d": pvc,
            }
            pid = insert_position(con, rec)
            insert_fill(con, pid, entry_ms, tok, setup["side"], "OPEN", 1.0,
                        setup["entry"], None, FEE_ENTRY_MAKER, "3H_ALL_NORMAL BBO")
            insert_signal(con, {
                "ts": now, "utc": iso(now), "rule_version": RULE_VERSION,
                "token": tok, "side": setup["side"], "session": entry_ses,
                "trigger_ts": setup["trigger_ts"], "entry_price": setup["entry"],
                "sl": setup["sl"], "tp1": setup["tp1"], "tp2": setup["tp2"],
                "bias_pct": bias_pct, "bias_status": "ALIGNED",
                "ichimoku_cloud_1d": cloud, "price_vs_cloud_1d": pvc,
                "day_ntl_vlm": h.get("dayNtlVlm"), "action": "OPEN", "reason": "ok",
            })
            opened_count += 1
            open_tokens.add(tok)

    open_now = open_positions(con)
    if not _DRYRUN:
        con.execute(
            "INSERT INTO runs (ts, utc, rule_version, mode, session, opened, closed,"
            " open_total, setups_found, note) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (now, iso(now), RULE_VERSION, mode, session, opened_count,
             len(closed_detail), len(open_now), len(setups_detail),
             "rejected=%d" % len(rejected)))
        con.commit()

    extra = {
        "session": session,
        "bias_pct": bias_pct, "bias_status": bias_status,
        "btc_crash": crash, "btc_3h_pct": btc_3h,
        "setups_found": len(setups_detail), "opened": opened_count,
        "closed_now": len(closed_detail), "open_total": len(open_now),
        "open_positions": open_now, "closed_detail": closed_detail,
        "setups_detail": setups_detail,
    }
    text = build_report(con, now, mode, extra)
    if not _DRYRUN:
        write_report(now, mode, extra, text)
    con.close()
    print(text)
    return extra


# ---------------------------------------------------------------- selftest
def run_selftest():
    import tempfile
    passed = 0
    total = 0

    def check(name, cond, detail=""):
        nonlocal passed, total
        total += 1
        if cond:
            passed += 1
            print("[PASS] %s" % name)
        else:
            print("[FAIL] %s: %s" % (name, detail))

    t0 = 1_795_478_400_000  # 2026-11-24 00:00 UTC
    pos_long = {"entry_price": 100.0, "side": "LONG", "sl": 95.0, "tp1": 102.0, "tp2": 104.0, "entry_ms": t0}

    # 1. HL Tier 0 fees: TP1 + TP2 (Maker ALO 0.030% total)
    cands_tp = [
        {"t": t0, "o": 100.0, "h": 102.5, "l": 99.8, "c": 102.0},
        {"t": t0 + H3, "o": 102.0, "h": 104.5, "l": 101.5, "c": 104.0},
    ]
    sim = simulate_exit(pos_long, cands_tp, 0, t0 + 8 * H1)
    check("HL Tier 0 Fee TP1+TP2 (Maker ALO 0.030%)",
          sim is not None and abs(sim["gross_pct"] - 3.0) < 1e-6
          and abs(sim["cost_hybrid_pct"] - 0.030) < 1e-6
          and abs(sim["net_pct"] - 2.970) < 1e-6
          and abs(sim["net_taker_pct"] - 2.910) < 1e-6,
          str(sim))

    # 2. HL Tier 0 fees: SL (Maker entry 0.015% + Stop Taker/Slip 0.065% = 0.080%)
    cands_sl = [{"t": t0, "o": 100.0, "h": 100.2, "l": 94.5, "c": 95.0}]
    sim_sl = simulate_exit(pos_long, cands_sl, 0, t0 + 8 * H1)
    check("HL Tier 0 Fee SL (0.080%)",
          sim_sl is not None and sim_sl["exit_reason"] == "SL"
          and abs(sim_sl["cost_hybrid_pct"] - 0.080) < 1e-6,
          str(sim_sl))

    # 3. Causal next-bar SL_LOCK (no intrabar lookahead)
    cands_lock = [
        {"t": t0, "o": 100.0, "h": 101.0, "l": 99.5, "c": 101.0},
        {"t": t0 + H3, "o": 101.0, "h": 101.9, "l": 100.2, "c": 101.8},  # >= end_ms: lock=100.9, NOT triggered here
        {"t": t0 + 2 * H3, "o": 101.8, "h": 101.9, "l": 100.5, "c": 100.8},  # triggers SL_LOCK on next bar
    ]
    sim_lk = simulate_exit(pos_long, cands_lock, 0, t0 + H3)
    check("Causal next-bar SL_LOCK (no intrabar lookahead)",
          sim_lk is not None and sim_lk["exit_reason"] == "SL_LOCK"
          and sim_lk["bars"] == 3 and abs(sim_lk["exit_price"] - 100.9) < 1e-6,
          str(sim_lk))

    # 4. Max hold 48h (16 bars of 3h)
    cands_hold = [{"t": t0 + k * H3, "o": 100.0, "h": 101.0, "l": 99.0, "c": 100.5} for k in range(20)]
    sim_hl = simulate_exit(pos_long, cands_hold, 0, None)
    check("Max hold 48h (16 bars of 3h)",
          sim_hl is not None and sim_hl["exit_reason"] == "TIME_LIMIT" and sim_hl["bars"] == 16,
          str(sim_hl))

    # 5. MAE/MFE sign for SHORT
    pos_short = {"entry_price": 100.0, "side": "SHORT", "sl": 105.0, "tp1": 97.0, "tp2": 94.0, "entry_ms": t0}
    cands_sh = [
        {"t": t0, "o": 100.0, "h": 102.0, "l": 98.0, "c": 99.0},
        {"t": t0 + H3, "o": 99.0, "h": 106.0, "l": 98.5, "c": 105.5},
    ]
    sim_sh = simulate_exit(pos_short, cands_sh, 0, t0 + 8 * H1)
    check("MAE/MFE SHORT sign (MAE < 0, MFE > 0)",
          sim_sh is not None and sim_sh["mae"] <= -5.99 and abs(sim_sh["mfe"] - 2.0) < 1e-6,
          str(sim_sh))

    # 6. Causal 1D candle parser (excludes today's open daily bar)
    day_now = (t0 // DAY) * DAY
    raw_1d = [
        [day_now - 2 * DAY, 100, 105, 95, 102, 1000, 0],
        [day_now - DAY, 102, 108, 100, 106, 1000, 0],
        [day_now, 106, 120, 105, 118, 1000, 0],  # dzisiejsza otwarta doba -> MUSI byc odrzucona!
    ]
    parsed_1d = _parse_rows(raw_1d, DAY, day_now)
    check("Causal 1D parser excludes open UTC day (no lookahead)",
          len(parsed_1d) == 2 and parsed_1d[-1]["t"] == day_now - DAY,
          str(parsed_1d))

    # 7. Cloud 1D soft filter
    check("Cloud 1D soft: LONG blocked on RED+pod", not cloud_filter_ok("LONG", "RED", "pod"))
    check("Cloud 1D soft: LONG allowed on GREEN+pod", cloud_filter_ok("LONG", "GREEN", "pod"))
    check("Cloud 1D soft: SHORT blocked on GREEN+nad", not cloud_filter_ok("SHORT", "GREEN", "nad"))
    check("Cloud 1D soft: SHORT allowed on RED+w", cloud_filter_ok("SHORT", "RED", "w"))

    # 8. ALL_NORMAL sessions (Azja/Londyn/NY active, 21-24 inactive)
    check("ALL_NORMAL sessions: Azja/Londyn/NY active, 21-24 None",
          session_of_hour(0) == "Azja" and session_of_hour(9) == "Londyn"
          and session_of_hour(15) == "NY" and session_of_hour(21) is None)

    # 9. Isolated SQLite DB (runs, positions, signals, fills) + MAX_OPEN & 1 pos/tok + isolation from v32/v33
    with tempfile.TemporaryDirectory() as td:
        dbp = os.path.join(td, "test_v3h.sqlite")
        con = db_connect(dbp)
        pid = insert_position(con, {
            "token": "BTC", "side": "SHORT", "rule_version": RULE_VERSION,
            "signal_origin": "3H_ALL_NORMAL", "session": "Azja", "session_end_ms": t0 + 8 * H1,
            "opened_utc": iso(t0), "entry_ms": t0, "trigger_ts": t0 - H3,
            "entry_price": 100.0, "sl": 105.0, "tp1": 97.0, "tp2": 94.0,
            "size_mult": 1.0, "grade": "A", "grade_mult": 1.0,
            "bias_status": "ALIGNED", "bias_pct": -0.005,
            "liq_tier": "big", "liq_mult": 1.0, "day_ntl_vlm": 1e8,
            "rsi14_1d": 45.0, "ichimoku_cloud_1d": "RED", "price_vs_cloud_1d": "pod",
        })
        insert_signal(con, {
            "ts": t0, "utc": iso(t0), "rule_version": RULE_VERSION,
            "token": "BTC", "side": "SHORT", "session": "Azja",
            "trigger_ts": t0 - H3, "entry_price": 100.0, "sl": 105.0, "tp1": 97.0, "tp2": 94.0,
            "bias_pct": -0.005, "bias_status": "ALIGNED",
            "ichimoku_cloud_1d": "RED", "price_vs_cloud_1d": "pod",
            "day_ntl_vlm": 1e8, "action": "OPEN", "reason": "ok",
        })
        dup = already_opened_trigger(con, "BTC", t0 - H3)
        apply_exit_to_db(con, {"id": pid, "token": "BTC", "side": "SHORT"}, sim_sh, t0 + 2 * H3)
        row = dict(con.execute("SELECT * FROM positions WHERE id=?", (pid,)).fetchone())
        sig_cnt = con.execute("SELECT COUNT(*) c FROM signals").fetchone()["c"]
        con.close()
        check("SQLite v3h schema (positions+signals+fills+runs) & dedup",
              dup and sig_cnt == 1 and row["status"] == "closed"
              and row["cost_hybrid_pct"] is not None and row["net_taker_pct"] is not None,
              str(row))
    check("DB path isolated from v32/v33",
          "v32" not in DB_PATH and "v33" not in DB_PATH and DB_PATH.endswith("v3h.sqlite"),
          DB_PATH)

    print("SELFTEST SUMMARY: %d/%d PASS" % (passed, total))
    sys.exit(0 if passed == total else 1)


def main():
    if _SELFTEST:
        run_selftest()
    if _REPORT:
        if os.path.exists(REPORT_TXT):
            print(open(REPORT_TXT).read().rstrip())
        else:
            print("Brak zapisanego raportu forward_3h.")
        return
    run_once()


if __name__ == "__main__":
    main()
