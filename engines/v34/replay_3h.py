#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""replay_3h.py — JEDNORAZOWY replay referencyjny 3H_BBO_BASE (katalog badawczy).

Port logiki <REPO>/forward_3h.py (v4.0-hl-3h-bbo) na backtest 267d, bez dotykania produkcji.
Bramka walidacji: N=511, WR 78,5%, NetH +266,55%, PF 1,73, MaxDD -38,78% (+/-5%).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "data"))

import datetime as dt
import json
import math
import os
import sys

import numpy as np
from multiprocessing import Pool

ROOT = os.environ.get("LB_DATA", os.path.join(DATA_ROOT))
OUT = os.environ.get("LB_OUT", os.path.join(ROOT_DIR, "research", "lil_ben"))

H1, H3, DAY = 3_600_000, 3 * 3_600_000, 24 * 3_600_000
BB_PERIOD, BB_MULT = 20, 2.0
RSI_PERIOD, ATR_PERIOD = 14, 14
PIVOT_LEFT = PIVOT_RIGHT = 2
DIV_MIN_GAP, DIV_MAX_GAP = 5, 15
ZONE_TOL, SL_BUFFER = 0.003, 0.002
SL_ATR_MULT, TP_ATR_MULT = 2.5, 3.0
MAX_HOLD_BARS, MAX_HOLD_HOURS = 16, 48
FEE_BE_BUFFER = 0.0007
FEE_ENTRY_MAKER, FEE_ENTRY_TAKER = 0.00015, 0.00045
FEE_EXIT_MAKER, FEE_EXIT_STOP = 0.00015, 0.00065
FEE_TAKER_RT_PCT = 0.09
MAKER_CHASE_TOL = 0.0005
SESSION_BIAS_THRESH, BTC_CRASH_PCT_3H, HALF = 0.002, -0.02, 0.5
SESSION_END = {0: 8, 8: 14, 14: 21}   # start hour -> end hour

WIN_START = 1772409600000   # 2026-03-02 00:00 UTC
WIN_END = 1795651200000     # 2026-11-26 00:00 UTC

TARGET = dict(N=511, WR=78.5, netH=266.55, PF=1.73, mdd=-38.78)


# ---------------------------------------------------------------- dane
def load_rows(path, bar_ms):
    if not os.path.exists(path):
        return []
    raw = json.load(open(path))
    rows = raw["candles"] if isinstance(raw, dict) and "candles" in raw else raw
    out = []
    for r in rows:
        try:
            if isinstance(r, dict):
                t = int(r["t"]); flag = int(r.get("flag", 0))
                o, h, l, c = float(r["o"]), float(r["h"]), float(r["l"]), float(r["c"])
                v = float(r.get("v") or 0.0)
            else:
                t = int(r[0]); flag = int(r[6]) if len(r) > 6 else 0
                o, h, l, c = float(r[1]), float(r[2]), float(r[3]), float(r[4])
                v = float(r[5]) if len(r) > 5 else 0.0
        except (TypeError, ValueError, IndexError):
            continue
        if flag:
            continue
        out.append((t, o, h, l, c, v))
    out.sort()
    return out


# ---------------------------------------------------------------- wskazniki
def bb(closes):
    n = len(closes)
    c = np.asarray(closes, float)
    cs = np.concatenate(([0.0], np.cumsum(c)))
    cs2 = np.concatenate(([0.0], np.cumsum(c * c)))
    mid = np.full(n, np.nan); up = np.full(n, np.nan); lo = np.full(n, np.nan)
    for i in range(BB_PERIOD - 1, n):
        s = cs[i + 1] - cs[i + 1 - BB_PERIOD]
        s2 = cs2[i + 1] - cs2[i + 1 - BB_PERIOD]
        m = s / BB_PERIOD
        var = max(s2 / BB_PERIOD - m * m, 0.0)
        d = math.sqrt(var)
        mid[i] = m; up[i] = m + BB_MULT * d; lo[i] = m - BB_MULT * d
    return mid, up, lo


def rsi(closes, p=RSI_PERIOD):
    n = len(closes)
    out = [None] * n
    if n <= p:
        return out
    g = [max(closes[i] - closes[i - 1], 0.0) for i in range(1, p + 1)]
    l = [max(closes[i - 1] - closes[i], 0.0) for i in range(1, p + 1)]
    ag, al = sum(g) / p, sum(l) / p
    out[p] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    for i in range(p + 1, n):
        d = closes[i] - closes[i - 1]
        ag = (ag * (p - 1) + max(d, 0.0)) / p
        al = (al * (p - 1) + max(-d, 0.0)) / p
        out[i] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    return out


def atr_ser(rows, p=ATR_PERIOD):
    n = len(rows)
    out = [None] * n
    if n <= p:
        return out
    trs = [0.0] * n
    trs[0] = rows[0][2] - rows[0][3]
    for i in range(1, n):
        h, l, pc = rows[i][2], rows[i][3], rows[i - 1][4]
        trs[i] = max(h - l, abs(h - pc), abs(l - pc))
    a = sum(trs[1:p + 1]) / p
    out[p] = a
    for i in range(p + 1, n):
        a = (a * (p - 1) + trs[i]) / p
        out[i] = a
    return out


def pivots(rows):
    n = len(rows)
    fl = [False] * n
    fh = [False] * n
    for i in range(PIVOT_LEFT, n - PIVOT_RIGHT):
        v = rows[i][3]
        if v < rows[i - 1][3] and v < rows[i - 2][3] and v < rows[i + 1][3] and v < rows[i + 2][3]:
            fl[i] = True
        v = rows[i][2]
        if v > rows[i - 1][2] and v > rows[i - 2][2] and v > rows[i + 1][2] and v > rows[i + 2][2]:
            fh[i] = True
    return fl, fh


def ichimoku_rolling(daily):
    """Kauzalne wartosci Ichimoku 1D dla kazdego zamknietego dnia (ostatnie 52)."""
    n = len(daily)
    res = [None] * n
    if n < 52:
        return res
    hs = np.array([d[2] for d in daily], float)
    ls = np.array([d[3] for d in daily], float)
    for k in range(51, n):
        w = slice(k - 51, k + 1)
        h9, l9 = hs[k - 8:k + 1].max(), ls[k - 8:k + 1].min()
        h26, l26 = hs[k - 25:k + 1].max(), ls[k - 25:k + 1].min()
        h52, l52 = hs[w].max(), ls[w].min()
        tenkan, kijun = (h9 + l9) / 2.0, (h26 + l26) / 2.0
        sa, sb = (tenkan + kijun) / 2.0, (h52 + l52) / 2.0
        cloud = "GREEN" if sa > sb else ("RED" if sa < sb else "NEUTRAL")
        res[k] = (sa, sb, cloud)
    return res


def detect_setup(rows, i, mid, up, lo, rs, fl, fh):
    p2 = i - 2
    if p2 < BB_PERIOD + 5 or i < BB_PERIOD + 5:
        return None
    if math.isnan(mid[i]) or math.isnan(lo[i]) or rs[i] is None:
        return None
    prev = rows[i - 1]
    # LONG
    if fl[p2] and not math.isnan(lo[p2]):
        p2p = rows[p2][3]
        for gap in range(DIV_MIN_GAP, DIV_MAX_GAP + 1):
            p1 = p2 - gap
            if p1 < BB_PERIOD + 5:
                break
            if not fl[p1] or rs[p1] is None:
                continue
            p1p = rows[p1][3]
            if p2p >= p1p or rs[p2] <= rs[p1]:
                continue
            zone_ok = False
            for idx, price in ((p1, p1p), (p2, p2p)):
                if not math.isnan(lo[idx]) and price <= lo[idx] * (1.0 + ZONE_TOL):
                    zone_ok = True
                    break
            if not zone_ok:
                break
            trig = rows[i]
            if (trig[4] > lo[i]) or (trig[2] > prev[2]):
                entry = trig[4]
                pivot_sl = p2p * (1.0 - SL_BUFFER)
                atr_p = abs(entry - pivot_sl) / 1.5
                sl = entry - SL_ATR_MULT * atr_p
                tp1 = mid[i]
                tp2 = entry + TP_ATR_MULT * atr_p
                if sl < entry and tp1 > entry and tp2 > tp1:
                    return dict(side="LONG", entry=entry, sl=sl, tp1=tp1, tp2=tp2,
                                trig_ts=trig[0], trig_idx=i)
            break
    # SHORT
    if fh[p2] and not math.isnan(up[p2]):
        p2p = rows[p2][2]
        for gap in range(DIV_MIN_GAP, DIV_MAX_GAP + 1):
            p1 = p2 - gap
            if p1 < BB_PERIOD + 5:
                break
            if not fh[p1] or rs[p1] is None:
                continue
            p1p = rows[p1][2]
            if p2p <= p1p or rs[p2] >= rs[p1]:
                continue
            zone_ok = False
            for idx, price in ((p1, p1p), (p2, p2p)):
                if not math.isnan(up[idx]) and price >= up[idx] * (1.0 - ZONE_TOL):
                    zone_ok = True
                    break
            if not zone_ok:
                break
            trig = rows[i]
            if (trig[4] < up[i]) or (trig[3] < prev[3]):
                entry = trig[4]
                pivot_sl = p2p * (1.0 + SL_BUFFER)
                atr_p = abs(entry - pivot_sl) / 1.5
                sl = entry + SL_ATR_MULT * atr_p
                tp1 = mid[i]
                tp2 = entry - TP_ATR_MULT * atr_p
                if sl > entry and tp1 < entry and tp2 < tp1:
                    return dict(side="SHORT", entry=entry, sl=sl, tp1=tp1, tp2=tp2,
                                trig_ts=trig[0], trig_idx=i)
            break
    return None


def simulate_exit(rows, j, pos):
    """Port simulate_exit z forward_3h.py (te same reguly i oplaty)."""
    entry, side = pos["entry"], pos["side"]
    sign = 1 if side == "LONG" else -1
    cur_sl = pos["sl"]
    tp1, tp2 = pos["tp1"], pos["tp2"]
    entry_ms = pos["entry_ms"]
    end_ms = pos["end_ms"]
    max_hor = entry_ms + MAX_HOLD_HOURS * H1
    half1, half2 = "open", "open"
    gross, bars, fills = 0.0, 0, []
    reason = exit_px = None
    session_locked = False
    fill_mode = None
    for k in range(j, len(rows)):
        t, o, h, l, c = rows[k][:5]
        if t < entry_ms:
            continue
        if fill_mode is None:
            maker_ok = (l <= entry * (1.0 + MAKER_CHASE_TOL)) if sign == 1 else (h >= entry * (1.0 - MAKER_CHASE_TOL))
            fill_mode = "MAKER_ALO" if maker_ok else "TAKER_FALLBACK"
        bars += 1
        if half2 == "open":
            hit_sl = (l <= cur_sl) if sign == 1 else (h >= cur_sl)
            if hit_sl:
                p = cur_sl
                pnl = sign * (p / entry - 1.0) * 100.0
                rem = 0.5 if half1 == "closed" else 1.0
                rsn = "SL_LOCK" if (session_locked and cur_sl != pos["sl"]) else ("SL_BE" if half1 == "closed" else "SL")
                fills.append((rsn, rem, p, pnl, FEE_EXIT_STOP))
                gross += rem * pnl
                reason, exit_px = rsn, p
                break
        if half1 == "open" and tp1 is not None:
            ok = (tp1 > entry) if sign == 1 else (tp1 < entry)
            hit = ok and ((h >= tp1) if sign == 1 else (l <= tp1))
            if hit:
                pnl = sign * (tp1 / entry - 1.0) * 100.0
                fills.append(("TP1", HALF, tp1, pnl, FEE_EXIT_MAKER))
                gross += HALF * pnl
                half1 = "closed"
                cur_sl = max(cur_sl, entry) if sign == 1 else min(cur_sl, entry)
        if half2 == "open" and tp2 is not None:
            ok = (tp2 > entry) if sign == 1 else (tp2 < entry)
            hit = ok and ((h >= tp2) if sign == 1 else (l <= tp2))
            if hit:
                pnl = sign * (tp2 / entry - 1.0) * 100.0
                rem = 0.5 if half1 == "closed" else 1.0
                fills.append(("TP2", rem, tp2, pnl, FEE_EXIT_MAKER))
                gross += rem * pnl
                reason, exit_px = "TP2", tp2
                break
        if t >= max_hor or bars >= MAX_HOLD_BARS:
            pnl = sign * (c / entry - 1.0) * 100.0
            rem = 0.5 if half1 == "closed" else 1.0
            fills.append(("TIME_LIMIT", rem, c, pnl, FEE_EXIT_STOP))
            gross += rem * pnl
            reason, exit_px = "TIME_LIMIT", c
            break
        if end_ms is not None and t >= end_ms and not session_locked:
            session_locked = True
            pnl_sess = sign * (c / entry - 1.0)
            if pnl_sess > 0.0:
                if sign == 1:
                    lock = entry + 0.5 * (c - entry)
                    cur_sl = max(cur_sl, max(lock, entry * (1.0 + FEE_BE_BUFFER)))
                else:
                    lock = entry - 0.5 * (entry - c)
                    cur_sl = min(cur_sl, min(lock, entry * (1.0 - FEE_BE_BUFFER)))
    if reason is None:
        return None
    fee_entry = FEE_ENTRY_MAKER if fill_mode == "MAKER_ALO" else FEE_ENTRY_TAKER
    cost = (fee_entry + sum(q * f for _, q, _, _, f in fills)) * 100.0
    return dict(reason=reason, exit_px=exit_px, gross=gross, cost=cost,
                net=gross - cost, net_taker=gross - FEE_TAKER_RT_PCT,
                exit_ts=t, entry_ms=entry_ms)


def work(tok):
    r3 = load_rows("%s/%s/perp/hyperliquid/3h/data.json" % (ROOT, tok), H3)
    if len(r3) < 120:
        return tok, []
    rd = load_rows("%s/%s/perp/hyperliquid/1d/data.json" % (ROOT, tok), DAY)
    closes = [r[4] for r in r3]
    mid, up, lo = bb(closes)
    rs = rsi(closes)
    fl, fh = pivots(r3)
    ich = ichimoku_rolling(rd)
    ntl = np.array([r[5] * r[4] for r in r3], float)
    csum = np.concatenate(([0.0], np.cumsum(ntl)))
    dclose = [d[0] + DAY for d in rd]
    out = []
    btc = BTC_MAP
    for i in range(BB_PERIOD + 25, len(r3) - 2):
        st = detect_setup(r3, i, mid, up, lo, rs, fl, fh)
        if not st:
            continue
        # plynnosc 24h (8 swiec 3h) >= 100k USD — odpowiednik MIN_LIQUIDITY_USD z forward_3h
        lo8 = max(0, i - 7)
        if (csum[i + 1] - csum[lo8]) < 100_000:
            continue
        entry_ms = st["trig_ts"] + H3
        if entry_ms < WIN_START or entry_ms >= WIN_END:
            continue
        hour = int((entry_ms // H1) % 24)
        ses = 0 if hour < 8 else (8 if hour < 14 else (14 if hour < 21 else None))
        if ses is None:
            continue
        # bias BTC z zamknietej swiecy 3h trigger
        b = btc.get(st["trig_ts"])
        if b is None:
            continue
        bias = b[4] / b[1] - 1.0 if b[1] > 0 else None
        if bias is None or abs(bias) < SESSION_BIAS_THRESH:
            continue
        if (st["side"] == "LONG" and bias <= 0) or (st["side"] == "SHORT" and bias > 0):
            continue
        # BTC crash (zamknieta swieca trigger vs poprzednia)
        bprev = btc.get(st["trig_ts"] - H3)
        if bprev and bprev[4] > 0 and (b[4] / bprev[4] - 1.0) <= BTC_CRASH_PCT_3H:
            if st["side"] == "LONG":
                continue
        # Ichimoku 1D: ostatni pelny dzien, ktorego zamkniecie <= start dnia wejscia
        day_now = (entry_ms // DAY) * DAY
        k = int(np.searchsorted(np.array(dclose), day_now, side="right")) - 1
        if k < 0 or ich[k] is None:
            continue
        sa, sb, cloud = ich[k]
        plo, phi = min(sa, sb), max(sa, sb)
        pvc = "nad" if st["entry"] > phi else ("pod" if st["entry"] < plo else "w")
        okc = ((cloud == "GREEN") or (pvc == "nad")) if st["side"] == "LONG" else ((cloud == "RED") or (pvc == "pod"))
        if not okc:
            continue
        end_ms = ((entry_ms // DAY) * DAY) + SESSION_END[ses] * H1
        pos = dict(entry=st["entry"], side=st["side"], sl=st["sl"], tp1=st["tp1"],
                   tp2=st["tp2"], entry_ms=entry_ms, end_ms=end_ms)
        sim = simulate_exit(r3, i + 1, pos)
        if sim is None:
            continue
        sim.update(token=tok, ts_in=entry_ms, side=st["side"])
        out.append(sim)
    return tok, out


BTC_MAP = {}


def pf(rets):
    g = sum(r for r in rets if r > 0)
    l = -sum(r for r in rets if r < 0)
    return (g / l) if l > 0 else float("inf")


def main():
    global BTC_MAP
    toks = [u["t"] for u in json.load(open("%s/universe.json" % OUT))]
    btc = load_rows("%s/BTC/perp/hyperliquid/3h/data.json" % ROOT, H3)
    BTC_MAP = {r[0]: r for r in btc}
    with Pool(2) as pool:
        res = pool.map(work, toks, chunksize=4)
    trades = []
    for tok, tr in res:
        trades.extend(tr)
    # ograniczenia portfela jak w forward_3h: MAX_OPEN=20, max 1 pozycja na token
    trades.sort(key=lambda t: t["ts_in"])
    acc, open_pos = [], []
    for t in trades:
        open_pos = [p for p in open_pos if p[1] > t["ts_in"]]
        if any(p[0] == t["token"] for p in open_pos):
            continue
        if len(open_pos) >= 20:
            continue
        acc.append(t)
        open_pos.append((t["token"], t["exit_ts"]))
    trades = acc
    trades.sort(key=lambda t: t["exit_ts"])
    nets = [t["net"] for t in trades]
    wr = 100.0 * sum(1 for x in nets if x > 0) / len(nets) if nets else 0
    # MaxDD na krzywej sumy skumulowanej (raw sum, jak NetH) i na portfelu 1/20
    cum = np.cumsum(nets)
    peak = np.maximum.accumulate(np.concatenate(([0.0], cum)))[1:]
    mdd_sum = float((cum - peak).min()) if len(cum) else 0.0
    eq = 1.0
    mdd_port = 0.0
    pk = 1.0
    for n in nets:
        eq *= (1.0 + n / 100.0 / 20.0)
        pk = max(pk, eq)
        mdd_port = min(mdd_port, eq / pk - 1.0)
    daily = {}
    for t in trades:
        k = t["exit_ts"] // DAY
        daily[k] = daily.get(k, 0.0) + t["net"]
    out = dict(N=len(trades), tokens=len(set(t["token"] for t in trades)),
               WR=round(wr, 1), netH=round(float(sum(nets)), 2),
               PF=round(pf(nets), 3),
               mdd_sum=round(mdd_sum, 2), mdd_port=round(100 * mdd_port, 2),
               netT=round(float(sum(t["net_taker"] for t in trades)), 2),
               daily={str(k): round(v, 4) for k, v in sorted(daily.items())})
    # bramka walidacji
    checks = {k: (out[("netH" if k == "netH" else "mdd_sum" if k == "mdd" else k)],
                  TARGET[k]) for k in TARGET}
    ok = True
    details = {}
    for k, ref in TARGET.items():
        val = float(out["netH"] if k == "netH" else (out["mdd_sum"] if k == "mdd" else out[k]))
        tol = abs(ref) * 0.05
        passed = bool(abs(val - ref) <= tol)
        details[k] = dict(ref=ref, got=round(val, 2), tol=round(tol, 2), pass_=passed)
        ok = bool(ok and passed)
    out["validated"] = bool(ok)
    out["validation"] = details
    os.makedirs("%s/iter1/res" % OUT, exist_ok=True)
    print(json.dumps({k: v for k, v in out.items() if k != "daily"}, indent=1, default=float), flush=True)
    json.dump(out, open("%s/iter1/res/replay_3h.json" % OUT, "w"), indent=1)
    print(json.dumps({k: v for k, v in out.items() if k != "daily"}, indent=1), flush=True)


if __name__ == "__main__":
    main()
