#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan_build.py — mostek I/O dla warstwy PLANU.

Czysta logika: plan_core.py (zero I/O). Tutaj tylko:
  * wczytanie swiec z dysku (<DATA_DIR>/<TOKEN>/perp/hyperliquid/<tf>/data.json),
  * zbudowanie planu dla obserwacji (z kontekstu strukturalnego),
  * wyliczenie stanu planu.

NIGDY nie modyfikuje silnikow — czyta ich dane.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import plan_core as PC          # noqa: E402

try:
    import observations_sources as SRC   # noqa: E402
except Exception:                # pragma: no cover
    SRC = None

TF_MS = {"15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000,
         "3h": 10_800_000, "4h": 14_400_000, "8h": 28_800_000,
         "1d": 86_400_000}

# TF planu: 1d / 3h / 1h (decyzja PM 25.11). Obserwacje na innych TF
# dostaja plan na swoim TF (bez zmiany geometrii).
PLAN_TF = ("1d", "3h", "1h")

_BARS_CACHE = {}


def bars_for(token, tf):
    """Swiece TF z dysku (cache per token/tf) jako lista [ts,o,h,l,c,v]."""
    if SRC is None:
        return []
    key = (str(token).upper(), tf)
    if key in _BARS_CACHE:
        return _BARS_CACHE[key]
    out = []
    try:
        a = SRC.load_candles(token, tf)
        if a is not None:
            out = SRC.bars_from(a)
    except Exception:
        out = []
    _BARS_CACHE[key] = out
    return out


def price_now(bars):
    """Ostatni close jako cena biezaca."""
    if not bars:
        return None
    try:
        return float(bars[-1][4])
    except (IndexError, TypeError, ValueError):
        return None


def build_for_observation(obs, bars=None, price=None, tf=None):
    """Buduje plan dla wiersza obserwacji (dict z context_json itd.).

    obs: dict z token, tf, direction, ts, context_json
    Zwraca (plan_dict, state, reason) — plan bez 'plan_state'.
    """
    ctx = obs.get("context_json") or {}
    if isinstance(ctx, str):
        import json
        try:
            ctx = json.loads(ctx)
        except Exception:
            ctx = {}
    tok = obs.get("token")
    otf = tf or obs.get("tf")
    if bars is None:
        bars = bars_for(tok, otf)
    if price is None:
        price = price_now(bars)
    plan = PC.build_plan(obs.get("direction"), ctx, bars=bars, price=price,
                         tf=otf)
    # stan liczymy na barach OD chwili obserwacji (nie wczesniejszych)
    ts = obs.get("ts") or 0
    obs_bars = [b for b in bars if int(b[0]) >= int(ts)]
    full = dict(ctx)
    full.update(plan)
    full.setdefault("stage", ctx.get("stage"))
    state, reason = PC.plan_state(obs.get("direction"), full, bars=obs_bars,
                                  price=price)
    # TTL: 40 barow od obserwacji
    if state != "NIEAKTUALNE" and obs_bars and len(obs_bars) > PC.TTL_BARS:
        state = "NIEAKTUALNE"
        reason = "TTL %d barow od obserwacji" % len(obs_bars)
    plan["plan_state"] = state
    plan["plan_reason"] = reason
    return plan, state, reason


def apply_to_context(obs, plan):
    """Wpisuje pola planu do context_json obserwacji (in-place)."""
    ctx = obs.get("context_json") or {}
    if isinstance(ctx, str):
        import json
        try:
            ctx = json.loads(ctx)
        except Exception:
            ctx = {}
    ctx.update(plan)
    obs["context_json"] = ctx
    return ctx
