#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
lil_ben_engine.py — pomiar Lil Ben v1 (D1/D2/D3 x tryby A/B/C), 100% kauzalny.

Zasady:
  * zero lookahead: kazdy pivot potwierdzony po N_right zamknietych swiecach,
    SL/TP zamrozone w momencie wejscia, wejscia BBO/C tylko na open[t+1]/open[t+2].
  * konserwatywna sciezka: SL i TP na tej samej swiecy -> SL. Tryb A: brak TP
    na swiecy fillu.
  * STRICT touch-through 0,05% dla limitow ALO.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))

import json
import os
import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view

DATA_ROOT = os.environ.get("LB_DATA", os.path.join(DATA_ROOT))
OUT = os.environ.get("LB_OUT", os.path.join(ROOT_DIR, "research", "lil_ben"))
H = 3_600_000

STRICT = 0.0005  # 0.05% przebicia

# ------------------------------------------------------------------ dane

def load_token(tok):
    p1 = f"{DATA_ROOT}/{tok}/perp/hyperliquid/1h/data.json"
    if not os.path.exists(p1):
        return None
    a = np.array(json.load(open(p1)), dtype=np.float64)
    out = {"1h": a, "2h": agg(a, 2, H), "4h": agg(a, 4, H)}
    p15 = f"{DATA_ROOT}/{tok}/perp/hyperliquid/15m/data.json"
    if os.path.exists(p15):
        b = np.array(json.load(open(p15)), dtype=np.float64)
        out["15m"] = b
        out["30m"] = agg(b, 2, 900_000)
    return out


def agg(a, mult, base_ms=None):
    """Kauzalna agregacja w kubelki UTC; tylko pelne kubelki."""
    if base_ms is None:
        base_ms = H if mult in (2, 4) else H
    bucket = mult * base_ms
    k = (a[:, 0] // bucket).astype(np.int64)
    brk = np.flatnonzero(np.diff(k) != 0) + 1
    starts = np.concatenate(([0], brk)).astype(np.int64)
    ends = np.concatenate((brk, [len(k)])).astype(np.int64)
    cnt = ends - starts
    hi = np.maximum.reduceat(a[:, 2], starts)
    lo = np.minimum.reduceat(a[:, 3], starts)
    vol = np.add.reduceat(a[:, 5], starts)
    keep = cnt == mult
    o = np.empty((keep.sum(), 6))
    s2, e2 = starts[keep], ends[keep]
    o[:, 0] = a[s2, 0]
    o[:, 1] = a[s2, 1]
    o[:, 2] = hi[keep]
    o[:, 3] = lo[keep]
    o[:, 4] = a[e2 - 1, 4]
    o[:, 5] = vol[keep]
    return o


def wilder(x, n=14):
    return pd.Series(x).ewm(alpha=1.0 / n, adjust=False).mean().to_numpy().copy()


def atr14(a):
    h, l, c = a[:, 2], a[:, 3], a[:, 4]
    pc = np.concatenate(([c[0]], c[:-1]))
    tr = np.maximum(h - l, np.maximum(np.abs(h - pc), np.abs(l - pc)))
    out = wilder(tr, 14)
    out[:14] = np.nan
    return out


def pivots(a):
    n = len(a)
    lo_p = np.zeros(n, bool)
    hi_p = np.zeros(n, bool)
    if n > 11:
        wl = sliding_window_view(a[:, 3], 11)
        wh = sliding_window_view(a[:, 2], 11)
        lo_p[5:n - 5] = wl.min(axis=1) == a[5:n - 5, 3]
        hi_p[5:n - 5] = wh.max(axis=1) == a[5:n - 5, 2]
    return lo_p, hi_p


def last_conf(is_piv, right=5):
    n = len(is_piv)
    idx = np.flatnonzero(is_piv)
    res = np.full(n, -1, dtype=np.int64)
    if len(idx) == 0:
        return res
    conf = idx + right
    pos = np.searchsorted(conf, np.arange(n), side="right") - 1
    ok = pos >= 0
    res[ok] = idx[pos[ok]]
    return res


def ema_daily_ctx(a):
    """EMA200 na zamknietych dobach UTC (< day_ts). Zwraca (day_ts, ema)."""
    if len(a) == 0:
        return np.zeros(0), np.zeros(0)
    d = (a[:, 0] // (24 * H)).astype(np.int64)
    brk = np.flatnonzero(np.diff(d) != 0) + 1
    starts = np.concatenate(([0], brk))
    ends = np.concatenate((brk, [len(d)]))
    closes = a[ends - 1, 4]
    day_ts = starts * 0 + d[starts] * 24 * H
    ema = pd.Series(closes).ewm(span=200, adjust=False).mean().to_numpy()
    return day_ts, ema


# ------------------------------------------------------------------ symulacja

def simulate(o, h, l, c, i_entry, dirn, entry, sl, tp, max_hold, tp_on_fill):
    """Zwraca (exit_idx, reason, exit_px). reason: 0=SL 1=TP 2=TTL. SL wygrywa."""
    n = len(c)
    end = min(i_entry + max_hold, n - 1)
    for t in range(i_entry, end + 1):
        if dirn > 0:
            hit_sl = l[t] <= sl
            hit_tp = h[t] >= tp
        else:
            hit_sl = h[t] >= sl
            hit_tp = l[t] <= tp
        if hit_sl:
            return t, 0, sl
        if hit_tp and (t > i_entry or tp_on_fill):
            return t, 1, tp
    return end, 2, c[end]


def rr_ok(dirn, entry, sl, tp, min_rr):
    if dirn > 0:
        if not (sl < entry < tp):
            return False
        risk = (entry - sl) / entry
        rew = (tp - entry) / entry
    else:
        if not (tp < entry < sl):
            return False
        risk = (sl - entry) / entry
        rew = (entry - tp) / entry
    if risk <= 0:
        return False
    return (rew / risk) >= min_rr


# ------------------------------------------------------------------ D1

def detect_d1(a, atr, dirn, p, htf=None):
    """POST_BOS_OB_RETEST. Zwraca liste setupow (bez egzekucji)."""
    n = len(a)
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    out = []
    if n < 40:
        return out
    lo_p, hi_p = pivots(a)
    if dirn < 0:
        prev_ref = last_conf(lo_p)
        ref_px = np.where(prev_ref >= 0, l[np.maximum(prev_ref, 0)], np.inf)
        body = (o - c) / o
        bear = c < o
        bos = (c < ref_px) & (prev_ref >= 0)
    else:
        prev_ref = last_conf(hi_p)
        ref_px = np.where(prev_ref >= 0, h[np.maximum(prev_ref, 0)], -np.inf)
        body = (c - o) / o
        bear = c > o
        bos = (c > ref_px) & (prev_ref >= 0)
    if dirn < 0:
        bos = (prev_ref >= 0) & (c < np.where(prev_ref >= 0, l[np.maximum(prev_ref, 0)], -np.inf))
    else:
        bos = (prev_ref >= 0) & (c > np.where(prev_ref >= 0, h[np.maximum(prev_ref, 0)], np.inf))
    # sila nogi
    ab = np.abs(c - o)
    leg = pd.Series(ab).rolling(5).sum().to_numpy()
    ok = bos & (body >= 0.012) & (leg >= p["disp_mult"] * atr)
    if dirn < 0:
        ok &= (c < o) & (np.concatenate(([False], c[:-1] < o[:-1])))
    else:
        ok &= (c > o) & (np.concatenate(([False], c[:-1] > o[:-1])))
    cands = np.flatnonzero(ok & ~np.isnan(atr) & (np.arange(n) >= 30))
    for t0 in cands:
        t0 = int(t0)
        if t0 < 30 or t0 > n - 3:
            continue
        at = atr[t0]
        w0, w1 = t0 - 5, t0  # [t0-5 : t0-1]
        origin = -1
        for j in range(t0 - 1, w0 - 1, -1):
            if (dirn < 0 and c[j] > o[j]) or (dirn > 0 and c[j] < o[j]):
                origin = j
                break
        if origin < 0:
            seg = h[w0:w1] if dirn < 0 else l[w0:w1]
            origin = w0 + int(np.argmax(seg) if dirn < 0 else np.argmin(seg))
        if dirn < 0:
            distal = float(np.max(h[origin:t0]))
            prox = float(min(o[origin], c[origin]))
        else:
            distal = float(np.min(l[origin:t0]))
            prox = float(max(o[origin], c[origin]))
        zw = abs(distal - prox)
        if not (0.3 * at <= zw <= 2.2 * at) or zw <= 0:
            continue
        sl = distal + 0.3 * at if dirn < 0 else distal - 0.3 * at
        if htf is not None and not htf_pass(htf, a, t0, dirn):
            continue
        out.append(dict(dir=dirn, i0=t0, prox=prox, distal=distal, sl=sl,
                        atr=float(at), min_rr=p["min_rr"], max_hold=40, ttl=30,
                        tp_mode="ext", tp_px=None, from_above=(dirn > 0), need_depth=True,
                        dep_lo=0.45, dep_hi=0.85))
    return out


def scan_d1(a, st):
    """Jedno przejscie okna -> fill dla A/B/C + missed dla A."""
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    n = len(c)
    i0, prox, distal = st["i0"], st["prox"], st["distal"]
    dirn = st["dir"]
    lg = dirn > 0
    res = {}
    missed = []
    arm = -1
    leg_ext = None
    for t in range(i0 + 1, min(i0 + st["ttl"] + 1, n)):
        if (lg and c[t] < distal) or ((not lg) and c[t] > distal):
            break
        # potwierdzenie C z ramienia t-1
        if arm == t - 1 and "C" not in res and t + 1 < n:
            body_dir = (c[t] > o[t]) if lg else (c[t] < o[t])
            side_ok = (c[t] > distal) if lg else (c[t] < distal)
            if body_dir and side_ok:
                res["C"] = (t + 1, float(o[t + 1]), t)
        touched = (l[t] <= prox) if lg else (h[t] >= prox)
        depth_ok = True
        if st["need_depth"] and leg_ext is not None:
            span = (leg_ext - distal) if lg else (distal - leg_ext)
            if span > 0:
                d = ((leg_ext - l[t]) if lg else (h[t] - leg_ext)) / span
                depth_ok = st["dep_lo"] <= d <= st["dep_hi"]
        if touched and (t - i0) >= 3 and depth_ok:
            armed_now = True
            strict = (l[t] <= prox * (1 - STRICT)) if lg else (h[t] >= prox * (1 + STRICT))
            if "A" not in res:
                if strict:
                    res["A"] = (t, prox, t)
                else:
                    missed.append((t, prox))
            if "B" not in res:
                rng = h[t] - l[t]
                if rng > 0:
                    rej = (c[t] > prox + 1e-12) if lg else (c[t] < prox - 1e-12)
                    wr = ((min(o[t], c[t]) - l[t]) / rng) if lg else ((h[t] - max(o[t], c[t])) / rng)
                    if rej and wr >= 0.40 and t + 1 < n:
                        res["B"] = (t + 1, float(o[t + 1]), t)
            if arm < 0:
                arm = t
        elif touched and (t - i0) >= 3:
            if arm < 0:
                arm = t
        if (lg and c[t] <= prox) or ((not lg) and c[t] >= prox):
            break
        leg_ext = l[t] if leg_ext is None else (min(leg_ext, l[t]) if lg else max(leg_ext, h[t]))
    return res, missed


# ------------------------------------------------------------------ D2

def detect_d2(a, atr, dirn, p):
    """RANGE_SPRING_UTAD_RECLAIM. Range z 72 swiec, dewiacja + reclaim."""
    n = len(a)
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    L = 72
    out = []
    if n < L + 20:
        return out
    RL = pd.Series(l).rolling(L).min().shift(1).to_numpy()
    RH = pd.Series(h).rolling(L).max().shift(1).to_numpy()
    width = (RH - RL) / RL
    base = (width >= 0.03) & (width <= 0.18) & ~np.isnan(RL)
    if dirn > 0:
        dev = (l < RL * (1 - 0.0015)) & (l > RL * 0.975) & (c > RL)
    else:
        dev = (h > RH * (1 + 0.0015)) & (h < RH * 1.025) & (c < RH)
    cands = np.flatnonzero(base & dev & ~np.isnan(atr))
    for t in cands:
        t = int(t)
        if t < L + 2 or t > n - 3:
            continue
        rl, rh = float(RL[t]), float(RH[t])
        win_l = l[t - L:t]
        win_h = h[t - L:t]
        if not touches(win_l, rl, 1.004, 2):
            continue
        if not touches(win_h, rh, 0.996, 2):
            continue
        if dirn > 0:
            sl = float(l[t] * (1 - 0.003))
            tp = rh * 0.995
            prox = rl
        else:
            sl = float(h[t] * (1 + 0.003))
            tp = rl * 1.005
            prox = rh
        out.append(dict(dir=dirn, i0=t, prox=prox, distal=sl, sl=sl, tp=tp,
                        atr=float(atr[t]), min_rr=p["min_rr"], max_hold=48, ttl=12,
                        tp_mode="fixed", tp_px=tp, from_above=(dirn > 0), need_depth=False))
    return out


def touches(arr, level, tol_mult, need):
    """Liczba dotkniec (rozdzielonych min. 6 swiec) poziomu level*tol_mult."""
    if tol_mult < 1:
        hit = arr <= level * tol_mult
    else:
        hit = arr >= level * tol_mult
    idx = np.flatnonzero(hit)
    if len(idx) < need:
        return False
    cnt, last = 1, idx[0]
    for i in idx[1:]:
        if i - last >= 6:
            cnt += 1
            last = i
    return cnt >= need


def scan_d2(a, st):
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    n = len(c)
    i0, prox, dirn = st["i0"], st["prox"], st["dir"]
    lg = dirn > 0
    res, missed = {}, []
    arm = -1
    # tryb B: natychmiast po swiecy spring
    if i0 + 1 < n:
        res["B"] = (i0 + 1, float(o[i0 + 1]), i0)
    for t in range(i0 + 1, min(i0 + st["ttl"] + 1, n)):
        if arm == t - 1 and "C" not in res and t + 1 < n:
            body_dir = (c[t] > o[t]) if lg else (c[t] < o[t])
            side_ok = (c[t] > prox) if lg else (c[t] < prox)
            if body_dir and side_ok:
                res["C"] = (t + 1, float(o[t + 1]), t)
        touched = (l[t] <= prox) if lg else (h[t] >= prox)
        if touched:
            strict = (l[t] <= prox * (1 - STRICT)) if lg else (h[t] >= prox * (1 + STRICT))
            if "A" not in res:
                if strict:
                    res["A"] = (t, prox, t)
                else:
                    missed.append((t, prox))
            if arm < 0:
                arm = t
    return res, missed


# ------------------------------------------------------------------ D3

def detect_d3(a, atr, dirn, p):
    """SWEEP_SFP_TO_POI. Sweep 20-bar swing + displacement + retest POI."""
    n = len(a)
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    out = []
    if n < 40:
        return out
    rmin = pd.Series(l).rolling(20).min().shift(1).to_numpy()
    rmax = pd.Series(h).rolling(20).max().shift(1).to_numpy()
    body = c - o
    if dirn > 0:
        cond = (l < rmin * (1 - 0.0015)) & (l > rmin * 0.98) & (c > rmin)
        disp = pd.Series(np.where(body > 0, body, 0.0)).rolling(3).max().shift(-3).to_numpy()
        disp_ok = disp >= p["disp_mult"] * atr
        cands = np.flatnonzero(cond & disp_ok & ~np.isnan(atr) & (np.arange(n) >= 25) & (np.arange(n) < n - 5))
    else:
        cond = (h > rmax * (1 + 0.0015)) & (h < rmax * 1.02) & (c < rmax)
        disp = pd.Series(np.where(body < 0, -body, 0.0)).rolling(3).max().shift(-3).to_numpy()
        disp_ok = disp >= p["disp_mult"] * atr
        cands = np.flatnonzero(cond & disp_ok & ~np.isnan(atr) & (np.arange(n) >= 25) & (np.arange(n) < n - 5))
    for s in cands:
        s = int(s)
        if s < 25 or s > n - 6:
            continue
        at = atr[s]
        rng = h[s] - l[s]
        if rng <= 0:
            continue
        wr = ((min(o[s], c[s]) - l[s]) / rng) if dirn > 0 else ((h[s] - max(o[s], c[s])) / rng)
        if wr < 0.50:
            continue
        # POI
        if dirn > 0:
            bottom = float(l[s])
            top = float(max(o[s], c[s]))
            if top <= bottom:
                continue
            if (top - bottom) > 2.2 * at:
                continue
            prox, distal = top, bottom
            sl = bottom * 0.997
            tp = float(np.max(h[max(0, s - 20):s + 1]))
        else:
            top = float(h[s])
            bottom = float(min(o[s], c[s]))
            if top <= bottom:
                continue
            if (top - bottom) > 2.2 * at:
                continue
            prox, distal = bottom, top
            sl = top * 1.003
            tp = float(np.min(l[max(0, s - 20):s + 1]))
        # KAUZALNOSC: displacement potwierdzony dopiero po swiecy s+3 -> strefa
        # uzbrojona od s+3, pierwszy mozliwy retest to s+4.
        out.append(dict(dir=dirn, i0=s + 3, prox=prox, distal=distal, sl=sl, tp=tp,
                        atr=float(at), min_rr=p["min_rr"], max_hold=40, ttl=30,
                        tp_mode="fixed", tp_px=tp, from_above=(dirn > 0), need_depth=False))
    return out


def htf_pass(ctx, a, t0, dirn):
    day_ts, ema = ctx
    if len(day_ts) < 60:
        return True
    t = a[t0, 0]
    # ostatnia zamknieta doba: day_ts + 24h <= t
    idx = np.searchsorted(day_ts + 24 * H, t, side="right") - 1
    if idx < 0:
        return True
    e = ema[idx]
    px = a[t0, 4]
    return (px > e) if dirn > 0 else (px < e)


# ------------------------------------------------------------------ wykonanie

def run_setup(a, st, mode, res, missed, out, tok, diag_ctx):
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    dirn, i0 = st["dir"], st["i0"]
    if mode in res:
        i_e, px, touch = res[mode]
        if i_e >= len(c):
            return
        if st["tp_mode"] == "ext":
            if i_e <= i0 + 1:
                return
            if dirn > 0:
                tp = float(np.max(h[i0:i_e]))
            else:
                tp = float(np.min(l[i0:i_e]))
        else:
            tp = st["tp_px"]
        sl = st["sl"]
        if not rr_ok(dirn, px, sl, tp, st["min_rr"]):
            return
        tp_on_fill = (mode != "A")
        xi, reason, xpx = simulate(o, h, l, c, i_e, dirn, px, sl, tp, st["max_hold"], tp_on_fill)
        gross = dirn * (xpx - px) / px
        risk = abs(px - sl) / px
        out.append((tok, dirn, int(a[i_e, 0]), int(a[xi, 0]), float(gross), float(risk), reason,
                    float(abs(tp - px) / px / risk)))


def process_token(tok, cfg):
    data = load_token(tok)
    if data is None:
        return tok, {}, {}
    trades = {}
    stats = {}
    htf_cache = {}
    for (det, tf, pname, p) in cfg["sets"]:
        if tf not in data:
            continue
        a = data[tf]
        n = len(a)
        if n < 120:
            continue
        atr = atr14(a)
        for dirn in (1, -1):
            htf = None
            if p.get("htf"):
                if "ctx" not in htf_cache:
                    htf_cache["ctx"] = ema_daily_ctx(data["1h"])
                htf = htf_cache["ctx"]
            if det == "D1":
                setups = detect_d1(a, atr, dirn, p, htf)
            elif det == "D2":
                setups = detect_d2(a, atr, dirn, p)
            else:
                setups = detect_d3(a, atr, dirn, p)
            for st in setups:
                if det == "D3":
                    res, missed = scan_d3(a, st)
                elif det == "D2":
                    res, missed = scan_d2(a, st)
                else:
                    res, missed = scan_d1(a, st)
                for mode in ("A", "B", "C"):
                    key = f"{det}-{tf}-{pname}{mode}"
                    trades.setdefault(key, [])
                    stats.setdefault(key, [0, 0, 0])  # armed, filled, missed
                    stats[key][0] += 1
                    before = len(trades[key])
                    run_setup(a, st, mode, res, missed, trades[key], tok, None)
                    if len(trades[key]) > before:
                        stats[key][1] += 1
                # Adverse Selection: missed (dotkniecie bez STRICT fillu)
                keyA = f"{det}-{tf}-{pname}A"
                if missed:
                    stats.setdefault(keyA, [0, 0, 0])
                    stats[keyA][2] += len(missed)
                    mk = f"{det}-{tf}-{pname}MISS"
                    trades.setdefault(mk, [])
                    fake = dict(st)
                    for (mt, mpx) in missed:
                        run_setup(a, st, "A", {"A": (mt, mpx, mt)}, [], trades[mk], tok, None)
    return tok, trades, stats


def scan_d3(a, st):
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    n = len(c)
    i0, prox, distal, dirn = st["i0"], st["prox"], st["distal"], st["dir"]
    lg = dirn > 0
    res, missed = {}, []
    arm = -1
    for t in range(i0 + 1, min(i0 + st["ttl"] + 1, n)):
        if (lg and c[t] < distal) or ((not lg) and c[t] > distal):
            break
        if arm == t - 1 and "C" not in res and t + 1 < n:
            body_dir = (c[t] > o[t]) if lg else (c[t] < o[t])
            side_ok = (c[t] > distal) if lg else (c[t] < distal)
            if body_dir and side_ok:
                res["C"] = (t + 1, float(o[t + 1]), t)
        touched = (l[t] <= prox) if lg else (h[t] >= prox)
        if touched:
            strict = (l[t] <= prox * (1 - STRICT)) if lg else (h[t] >= prox * (1 + STRICT))
            if "A" not in res:
                if strict:
                    res["A"] = (t, prox, t)
                else:
                    missed.append((t, prox))
            if "B" not in res and t + 1 < n:
                rng = h[t] - l[t]
                if rng > 0:
                    rej = (c[t] > prox) if lg else (c[t] < prox)
                    wr = ((min(o[t], c[t]) - l[t]) / rng) if lg else ((h[t] - max(o[t], c[t])) / rng)
                    if rej and wr >= 0.40:
                        res["B"] = (t + 1, float(o[t + 1]), t)
            if arm < 0:
                arm = t
    return res, missed
