#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
lb_context.py — warstwa kontekstu strukturalnego Lil Bena (TF-agnostyczna).

lb_context(candles, i, side, entry=None) -> dict

Liczy WYLACZNIE z zamknietch swiec o indeksie <= i (zero lookaheadu):
  has_bos, bars_since_bos, zone_type, zone_width_atr, zone_fresh, sweep_seen,
  reclaim_ok, retr_depth, lb_score (0-100), sl_structural, tp_structural,
  rr_structural, lb_disqualifier.

Nie modyfikuje zadnego silnika produkcyjnego — modul czysto obliczeniowy.
"""
import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view

# --- stale (te same co aparat Lil Bena) ---
PIV_W = 11
BURN_CTX = 25
PIV_RIGHT = 5
SL_BUF_ATR = 0.3
ZONE_WIDE_ATR = 2.5      # dyskwalifikator: strefa > 2,5 ATR
BOS_AGE_MAX = 40         # dyskwalifikator: wiek BOS > 40 barow
MIN_RR = 2.5             # dyskwalifikator: RR < 2,5
TP_SWING_WIN = 20        # okno external swing
RETR_MIN, RETR_MAX = 0.45, 0.85


# ------------------------------------------------------------------ narzedzia
def atr14(a):
    h, l, c = a[:, 2], a[:, 3], a[:, 4]
    pc = np.concatenate(([c[0]], c[:-1]))
    tr = np.maximum(h - l, np.maximum(np.abs(h - pc), np.abs(l - pc)))
    out = pd.Series(tr).ewm(alpha=1.0 / 14, adjust=False).mean().to_numpy().copy()
    out[:14] = np.nan
    return out


def pivots(a):
    n = len(a)
    lo_p = np.zeros(n, bool)
    hi_p = np.zeros(n, bool)
    if n > PIV_W:
        wl = sliding_window_view(a[:, 3], PIV_W)
        wh = sliding_window_view(a[:, 2], PIV_W)
        k = PIV_W // 2
        lo_p[k:n - k] = wl.min(axis=1) == a[k:n - k, 3]
        hi_p[k:n - k] = wh.max(axis=1) == a[k:n - k, 2]
    return lo_p, hi_p


def last_conf_arr(is_piv, right=PIV_RIGHT):
    """Dla kazdego indeksu: ostatni pivot potwierdzony (conf = idx + right <= i)."""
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


def last_conf_at(is_piv, i, right=PIV_RIGHT):
    """Ostatni pivot potwierdzony do indeksu i wlacznie."""
    if i < 0:
        return -1
    return int(last_conf_arr(is_piv, right)[i])


BOS_SCAN = 60  # ile barow wstecz szukamy ostatniego zlamania struktury


# ------------------------------------------------------------------ glowna funkcja
def lb_context(a, i, side, entry=None, atr=None, want_candles=False):
    """Kontekst strukturalny setupu (token, TF, i, kierunek) — tylko przeszlosc <= i."""
    a = np.asarray(a, dtype=np.float64)
    out = dict(has_bos=False, bars_since_bos=None, zone_type="brak", zone_width_atr=None,
               zone_fresh=False, sweep_seen=False, reclaim_ok=False, retr_depth=None,
               lb_score=0, sl_structural=None, tp_structural=None, rr_structural=None,
               lb_disqualifier="brak_danych", i0=None, prox=None, distal=None,
               atr=None, entry=None)
    if i is None or i < 40 or i >= len(a):
        return out
    lg = side in ("LONG", 1, "1", True)
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    if atr is None:
        atr = atr14(a)
    at = float(atr[i]) if np.isfinite(atr[i]) else float(np.nanmedian(atr[max(0, i - 200):i + 1]))
    if not np.isfinite(at) or at <= 0:
        return out
    entry = float(entry if entry is not None else c[i])
    out["atr"] = at
    out["entry"] = entry

    lo_p, hi_p = pivots(a)
    # BOS: ostatnie (w oknie BOS_SCAN barow) zamkniecie poza POTWIERDZONYM swingiem
    piv_arr = last_conf_arr(hi_p if lg else lo_p)
    has_bos = False
    bos_i = None
    for j in range(i, max(BURN_CTX, i - BOS_SCAN) - 1, -1):
        piv = int(piv_arr[j])
        if piv < 0 or piv >= j:
            continue
        lvl = h[piv] if lg else l[piv]
        if (c[j] > lvl) if lg else (c[j] < lvl):
            has_bos = True
            bos_i = j
            break
    out["has_bos"] = bool(has_bos)
    out["geom_ok"] = False
    if has_bos:
        out["bars_since_bos"] = int(i - bos_i)

    # strefa POI z nogi BOS
    zone_ok = False
    prox = distal = None
    origin = -1
    if has_bos:
        t0 = bos_i
        w0 = max(0, t0 - 5)
        for j in range(t0 - 1, w0 - 1, -1):
            if (lg and c[j] < o[j]) or ((not lg) and c[j] > o[j]):
                origin = j
                break
        if origin < 0:
            segw = l[w0:t0] if lg else h[w0:t0]
            if len(segw):
                origin = w0 + int(np.argmin(segw) if lg else np.argmax(segw))
        if origin >= 0 and t0 > origin:
            if lg:
                distal = float(np.min(l[origin:t0]))
                prox = float(max(o[origin], c[origin]))
            else:
                distal = float(np.max(h[origin:t0]))
                prox = float(min(o[origin], c[origin]))
            zone_ok = abs(distal - prox) > 0
    if zone_ok:
        zw = abs(distal - prox)
        out.update(i0=bos_i, prox=prox, distal=distal, zone_width_atr=round(zw / at, 3))
        out["zone_type"] = "demand_OB" if lg else "supply_OB"
        # freshness: po BOS zadna zamknieta swieca nie ma close wewnatrz strefy
        lo_z, hi_z = min(prox, distal), max(prox, distal)
        after = c[bos_i + 1:i + 1]
        touched = np.any((after >= lo_z) & (after <= hi_z)) if len(after) else False
        out["zone_fresh"] = bool(not touched)
        # retracement (glebokosc korekty wzgledem nogi)
        ext = float(np.max(h[bos_i - 5:i + 1])) if lg else float(np.min(l[bos_i - 5:i + 1]))
        span = abs(ext - distal)
        if span > 0:
            out["retr_depth"] = round(abs(ext - (l[i] if lg else h[i])) / span, 3)

    # sweep / inducement przed setupem (wick ratio > 0,5, penetracja 0,1-1,5%)
    sweep = reclaim = False
    if i >= 25:
        if lg:
            lvl = float(np.min(l[i - 20:i]))
            for t in range(max(0, i - 10), i + 1):
                pen = (lvl - l[t]) / lvl if lvl > 0 else 0
                if 0.001 <= pen <= 0.015:
                    rng = h[t] - l[t]
                    if rng > 0 and (min(o[t], c[t]) - l[t]) / rng > 0.5:
                        sweep = True
                        if c[t] > lvl:
                            reclaim = True
                        break
        else:
            lvl = float(np.max(h[i - 20:i]))
            for t in range(max(0, i - 10), i + 1):
                pen = (h[t] - lvl) / lvl if lvl > 0 else 0
                if 0.001 <= pen <= 0.015:
                    rng = h[t] - l[t]
                    if rng > 0 and (h[t] - max(o[t], c[t])) / rng > 0.5:
                        sweep = True
                        if c[t] < lvl:
                            reclaim = True
                        break
    out["sweep_seen"] = bool(sweep)
    out["reclaim_ok"] = bool(reclaim)

    # strukturalne SL / TP / RR
    rr = None
    if zone_ok:
        sl = distal + SL_BUF_ATR * at if not lg else distal - SL_BUF_ATR * at
        w0 = max(0, (bos_i if bos_i is not None else i) - TP_SWING_WIN)
        tp = float(np.max(h[w0:i + 1])) if lg else float(np.min(l[w0:i + 1]))
        risk = abs(entry - sl)
        # geometria musi byc spojna: LONG sl < entry < tp, SHORT tp < entry < sl
        geom_ok = (sl < entry < tp) if lg else (tp < entry < sl)
        rr = (abs(tp - entry) / risk) if (risk > 0 and geom_ok) else None
        out.update(sl_structural=round(sl, 10), tp_structural=round(tp, 10),
                   rr_structural=round(rr, 3) if rr is not None else None,
                   geom_ok=bool(geom_ok))

    # lb_score 0-100
    s = 0
    if has_bos:
        s += 25
        age = out["bars_since_bos"]
        if age is not None:
            s += 15 if age <= 10 else (12 if age <= 20 else (8 if age <= 40 else 0))
    if out["zone_fresh"]:
        s += 20
    zwatr = out["zone_width_atr"]
    if zwatr is not None:
        s += 10 if 0.7 <= zwatr <= 2.0 else 3
        s += 5 if out["zone_type"] != "brak" else 0
    if out["sweep_seen"]:
        s += 10
        if out["reclaim_ok"]:
            s += 10
    rd = out["retr_depth"]
    if rd is not None and RETR_MIN <= rd <= RETR_MAX:
        s += 10
    rr = out["rr_structural"]
    if rr is not None:
        s += 10 if rr >= MIN_RR else 0
    out["lb_score"] = int(max(0, min(100, s)))

    # dyskwalifikator (pierwszy aktywny)
    dq = None
    if not has_bos:
        dq = "brak_bos"
    elif not out.get("geom_ok"):
        dq = "geometria_niespojna"
    elif zwatr is not None and zwatr > ZONE_WIDE_ATR:
        dq = "szeroka_strefa_>2.5ATR"
    elif out["bars_since_bos"] is not None and out["bars_since_bos"] > BOS_AGE_MAX:
        dq = "wiek_bos_>40barow"
    elif not out["zone_fresh"]:
        dq = "strefa_dotknieta"
    elif rr is not None and rr < MIN_RR:
        dq = "rr_structural_<2.5"
    out["lb_disqualifier"] = dq
    return out


def bill_exit(a, i_entry, side, entry, ctx, max_hold=80, tp1_r=1.5, be_atr=0.1,
              fees=True):
    """Replay wyjscia Billa na dowolnym wejsciu (TF-agnostyczne).
    SL strukturalny = dystal edge + bufor ATR; TP1 50% @1,5R -> SL na BE + 0,1*ATR;
    TP2 = external swing HL (tylko gdy dystans >= 2,5R, inaczej brak TP2);
    brak gilotyny sesyjnej; max_hold barow -> zamkniecie po cenie rynkowej."""
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    lg = side in ("LONG", 1, "1", True)
    dirn = 1 if lg else -1
    at = ctx.get("atr")
    sl_struct = ctx.get("sl_structural")
    tp = ctx.get("tp_structural")
    if sl_struct is None or at is None:
        return None
    # aparat Billa nie handluje, gdy geometria jest niespojna (SL po zlej stronie wejscia)
    if not ctx.get("geom_ok", False):
        return None
    risk_px = abs(entry - sl_struct)
    if risk_px <= 0:
        return None
    risk = risk_px / entry
    # TP2 tylko gdy struktura daje >= 2,5R (inaczej TP2 = brak)
    if tp is None:
        tp = None
    else:
        rr = (abs(tp - entry) / risk_px) if risk_px > 0 else 0
        if rr < 2.5:
            tp = None
    tp1 = entry + dirn * tp1_r * risk_px
    sl = sl_struct
    F_ENTRY, F_MAKER, F_STOP = 0.00015, 0.00015, 0.00065
    end = min(i_entry + max_hold, len(c) - 1)
    half1 = False
    gross = 0.0
    cost = F_ENTRY if fees else 0.0
    for t in range(i_entry, end + 1):
        if lg:
            hit_sl, hit_tp1, hit_tp = l[t] <= sl, h[t] >= tp1, (tp is not None and h[t] >= tp)
        else:
            hit_sl, hit_tp1, hit_tp = h[t] >= sl, l[t] <= tp1, (tp is not None and l[t] <= tp)
        if hit_sl:
            rem = 0.5 if half1 else 1.0
            gross += rem * dirn * (sl - entry) / entry
            cost += rem * F_STOP if fees else 0.0
            return dict(reason=("SL_BE" if half1 else "SL"), exit_px=float(sl), net=float(gross - cost),
                        gross=float(gross), cost=float(cost), risk=float(risk),
                        bars=t - i_entry, half1=half1, sl_final=float(sl))
        if not half1 and hit_tp1:
            gross += 0.5 * dirn * (tp1 - entry) / entry
            cost += 0.5 * F_MAKER if fees else 0.0
            half1 = True
            be = entry + dirn * be_atr * at
            sl = max(sl, be) if lg else min(sl, be)
        if hit_tp and t > i_entry:
            rem = 0.5 if half1 else 1.0
            gross += rem * dirn * (tp - entry) / entry
            cost += rem * F_MAKER if fees else 0.0
            return dict(reason=("TP2_after_TP1" if half1 else "TP2"), exit_px=float(tp),
                        net=float(gross - cost), gross=float(gross), cost=float(cost),
                        risk=float(risk), bars=t - i_entry, half1=half1, sl_final=float(sl))
    rem = 0.5 if half1 else 1.0
    gross += rem * dirn * (c[end] - entry) / entry
    cost += rem * F_STOP if fees else 0.0
    return dict(reason=("MAX_HOLD_after_TP1" if half1 else "MAX_HOLD"), exit_px=float(c[end]),
                net=float(gross - cost), gross=float(gross), cost=float(cost),
                risk=float(risk), bars=end - i_entry, half1=half1, sl_final=float(sl))
