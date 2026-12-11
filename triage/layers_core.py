#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
layers_core.py — T1+T2 triage (deterministyczny, BEZ LLM).

Czysta logika: zero I/O, zero importu klienta LLM, zero sieci.
Karta t_495d1a19 (etap T1+T2 z karty-rodzica t_f94bee1d).

T1: sygnaly `kind IN ('struktura','propozycja','alert')` w oknie, grupowane po tokenie.
T2: warstwy policzone z ROZNYCH silnikow:
      - struktura      (bos / poi / sweep)          <- obszar silnika
      - htf            (trend_dir / dominant_tf)     <- obszar silnika
      - rsi_divergence (dywergencja RSI)            <- obszar silnika
      - bb_compression (szerokosc wstegi vs percentyl historyczny) <- liczone ze swiec
      - rsi_percentile (percentyl RSI)                              <- liczone ze swiec
      - freshness      (bar_age / bos_age)          <- obszar silnika

Wyjscie per token: {token, signals[], layers[], overlap_count, engine_set[]}.
ZERO wnioskowania — tylko liczby przepisane z zrodel.
"""
import json

# ------------------------------------------------------------------ stale
SIGNAL_KINDS = ("struktura", "propozycja", "alert")

# rodziny warstw (ta sama rodzina = jedna warstwa, ale tu liczymy SUROWE warstwy)
LAYER_STRUCTURE = "structure"
LAYER_HTF = "htf"
LAYER_DIVERGENCE = "rsi_divergence"
LAYER_BB = "bb_compression"
LAYER_RSI_PCT = "rsi_percentile"
LAYER_FRESHNESS = "freshness"

LAYER_ORDER = (LAYER_STRUCTURE, LAYER_HTF, LAYER_DIVERGENCE,
               LAYER_BB, LAYER_RSI_PCT, LAYER_FRESHNESS)

# ktory silnik "posiada" warstwe liczona ze swiec
OWNER_BB = "bollinger_confirm"
OWNER_RSI = "ichimoku_rsi"

MIN_HISTORY = 60          # min swiec dla percentyla
HISTORY_LIMIT = 600      # ile ostatnich swiec bierzemy (wydajnosc)


# --------------------------------------------------------------- silniki
def split_engines(raw):
    """ctx['engine'] moze byc 'a,b' -> lista silnikow."""
    if not raw:
        return []
    return [e.strip() for e in str(raw).split(",") if e.strip()]


# --------------------------------------------------------------- warstwy z obszaru
def layers_from_context(ctx):
    """Warstwy czytane wprost z context_json obserwacji (bez wnioskowania).

    Zwraca liste dictow: {layer, engine, tf, value...}.
    """
    out = []
    if not isinstance(ctx, dict):
        return out
    engines = split_engines(ctx.get("engine"))
    tf = ctx.get("tf")
    eng = engines[0] if engines else None

    # --- struktura: bos / poi / sweep
    zone = ctx.get("zone_low") is not None and ctx.get("zone_high") is not None
    out.append({
        "layer": LAYER_STRUCTURE,
        "engine": eng,
        "tf": tf,
        "value": {
            "bos": bool(ctx.get("has_bos")),
            "poi": bool(zone),
            "sweep": bool(ctx.get("sweep") or ctx.get("reclaim")),
            "unmitigated": bool(ctx.get("unmitigated")),
        },
    })

    # --- htf: trend_dir / dominant_tf
    out.append({
        "layer": LAYER_HTF,
        "engine": eng,
        "tf": tf,
        "value": {
            "trend_dir": ctx.get("trend_dir"),
            "dominant_tf": ctx.get("dominant_tf"),
            "trend_tf": ctx.get("trend_tf"),
        },
    })

    # --- dywergencja RSI (z obszaru: divergence / divergence_by_tf)
    div = ctx.get("divergence") or {}
    if not isinstance(div, dict):
        div = {}
    bytf = ctx.get("divergence_by_tf") or {}
    if not isinstance(bytf, dict):
        bytf = {}
    div_tfs = {}
    for k, v in bytf.items():
        if isinstance(v, dict):
            div_tfs[k] = {
                "bycza": bool(v.get("bycza")),
                "niedzwiedzia": bool(v.get("niedzwiedzia")),
            }
    out.append({
        "layer": LAYER_DIVERGENCE,
        "engine": eng,
        "tf": tf,
        "value": {
            "bycza": bool(div.get("bycza")),
            "niedzwiedzia": bool(div.get("niedzwiedzia")),
            "kind": div.get("kind"),
            "tf": div.get("tf"),
            "by_tf": div_tfs,
        },
    })

    # --- swiezosc struktury (bar_age)
    out.append({
        "layer": LAYER_FRESHNESS,
        "engine": eng,
        "tf": tf,
        "value": {"bar_age": ctx.get("bos_age")},
    })
    return out


# --------------------------------------------------------------- wskazniki (pure python)
def _closes(candles):
    return [float(c[4]) for c in candles]


def sma(values, n):
    out = []
    s = 0.0
    for i, v in enumerate(values):
        s += v
        if i >= n:
            s -= values[i - n]
        out.append(s / n if i >= n - 1 else None)
    return out


def stddev(values, n):
    """Odchylenie standardowe populacji z okna n."""
    out = []
    for i in range(len(values)):
        if i < n - 1:
            out.append(None)
            continue
        w = values[i - n + 1:i + 1]
        m = sum(w) / n
        var = sum((x - m) ** 2 for x in w) / n
        out.append(var ** 0.5)
    return out


def rsi_wilder(closes, n=14):
    """RSI Wildera. Zwraca seria dlugosci len(closes); wartosci przed indeksem n = None."""
    if len(closes) < n + 1:
        return [None] * len(closes)
    deltas = [closes[i] - closes[i - 1] for i in range(1, len(closes))]
    gains = [d if d > 0 else 0.0 for d in deltas]
    losses = [-d if d < 0 else 0.0 for d in deltas]
    ag = sum(gains[:n]) / n
    al = sum(losses[:n]) / n
    out: list = [None] * n
    for i in range(n, len(deltas)):
        ag = (ag * (n - 1) + gains[i]) / n
        al = (al * (n - 1) + losses[i]) / n
        if al == 0:
            out.append(100.0 if ag > 0 else 50.0)
        else:
            out.append(100.0 - 100.0 / (1.0 + ag / al))
    return out


def bb_bandwidth(candles, n=20, k=2.0):
    """Szerokosc wstegi Bollingera: (upper-lower)/mid, na barze."""
    closes = _closes(candles)
    mid = sma(closes, n)
    sd = stddev(closes, n)
    out = []
    for i in range(len(closes)):
        if mid[i] is None or sd[i] is None or mid[i] == 0:
            out.append(None)
        else:
            out.append((2.0 * k * sd[i]) / mid[i])
    return out


def percentile_rank(series, value):
    """Percentyl `value` w serii (wlasna historia, past-only: bez ostatniego punktu).

    Zwraca float 0..100 albo None gdy za krotka seria.
    """
    s = [x for x in series if x is not None]
    if len(s) < MIN_HISTORY:
        return None
    hist = s[:-1] if len(s) > 1 else s
    if not hist:
        return None
    return float(sum(1 for x in hist if x <= value) / len(hist) * 100.0)


def candle_layers(candles, tf, engines_present):
    """Warstwy liczone ze swiec: BB compression + percentyl RSI.

    `engines_present` — silniki, ktore wypowiedzialy sie o tym tokenie
    (tylko dla nich warstwa jest "posiadana"); kazdy warstwa dostaje
    source_engine = owner warstwy (bollinger_confirm / ichimoku_rsi).
    """
    out = []
    if not candles or len(candles) < MIN_HISTORY:
        return out
    candles = candles[-HISTORY_LIMIT:]

    bw = bb_bandwidth(candles)
    last_bw = bw[-1]
    p_bb = percentile_rank(bw, last_bw) if last_bw is not None else None
    if OWNER_BB in engines_present:
        out.append({
            "layer": LAYER_BB,
            "engine": OWNER_BB,
            "tf": tf,
            "value": {
                "bandwidth": round(last_bw, 6) if last_bw is not None else None,
                "bandwidth_pctile": round(p_bb, 2) if p_bb is not None else None,
                "history_n": len([x for x in bw if x is not None]),
            },
        })

    closes = _closes(candles)
    rsi = rsi_wilder(closes)
    last_rsi = rsi[-1]
    p_rsi = percentile_rank(rsi, last_rsi) if last_rsi is not None else None
    if OWNER_RSI in engines_present:
        out.append({
            "layer": LAYER_RSI_PCT,
            "engine": OWNER_RSI,
            "tf": tf,
            "value": {
                "rsi": round(last_rsi, 4) if last_rsi is not None else None,
                "rsi_pctile": round(p_rsi, 2) if p_rsi is not None else None,
                "history_n": len([x for x in rsi if x is not None]),
            },
        })
    return out


# --------------------------------------------------------------- agregacja per token
def aggregate_token(token, signals, candle_by_tf=None):
    """token: str, signals: lista dictow {id, ts, kind, source, token, tf, direction,
    stage, score_q, engine, ctx}, candle_by_tf: {tf: candles}.

    Zwraca {token, signals[], layers[], overlap_count, engine_set[]}.
    """
    candle_by_tf = candle_by_tf or {}
    per_layer = {}     # layer -> {"layer":..., "engines": [...], "values": [...]}
    engine_set = []

    for s in signals:
        engs = split_engines(s.get("engine"))
        for e in engs:
            if e not in engine_set:
                engine_set.append(e)
        ctx = dict(s.get("ctx") or {})
        ctx.setdefault("tf", s.get("tf"))
        for lay in layers_from_context(ctx):
            bucket = per_layer.setdefault(lay["layer"], {
                "layer": lay["layer"], "engines": [], "values": [],
            })
            if lay["engine"] and lay["engine"] not in bucket["engines"]:
                bucket["engines"].append(lay["engine"])
            bucket["values"].append({
                "tf": lay["tf"],
                "engine": lay["engine"],
                "value": lay["value"],
                "obs_id": s.get("id"),
                "kind": s.get("kind"),
            })

    # warstwy ze swiec — liczymy raz na (token, tf), dla tf uzytych przez sygnaly
    engines_present = set(engine_set)
    for tf in sorted({s.get("tf") for s in signals if s.get("tf")}):
        candles = candle_by_tf.get(tf)
        if not candles:
            continue
        for lay in candle_layers(candles, tf, engines_present):
            bucket = per_layer.setdefault(lay["layer"], {
                "layer": lay["layer"], "engines": [], "values": [],
            })
            if lay["engine"] not in bucket["engines"]:
                bucket["engines"].append(lay["engine"])
            bucket["values"].append({"tf": lay["tf"], "engine": lay["engine"],
                                      "value": lay["value"]})

    layers = [per_layer[k] for k in LAYER_ORDER if k in per_layer]
    # warstwa "wspolna dla >=2 silnikow" = warstwa zrodlowa z wiecej niz jednego silnika
    for lay in layers:
        lay["engine_count"] = len(lay["engines"])

    return {
        "token": token,
        "signals": [{
            "id": s.get("id"),
            "ts": s.get("ts"),
            "kind": s.get("kind"),
            "source": s.get("source"),
            "tf": s.get("tf"),
            "direction": s.get("direction"),
            "stage": s.get("stage"),
            "score_q": s.get("score_q"),
            "engine": s.get("engine"),
            "variant": (s.get("ctx") or {}).get("variant"),
        } for s in signals],
        "layers": layers,
        "overlap_count": len(engine_set),
        "engine_set": sorted(engine_set),
        "signal_count": len(signals),
    }


def build_triage(tokens_signals, candle_provider=None):
    """tokens_signals: {token: [signal...]}; candle_provider: token -> {tf: candles}.

    Zwraca liste per-token (sortowana po tokenie).
    """
    out = []
    for token in sorted(tokens_signals):
        sigs = tokens_signals[token]
        cbt = {}
        if candle_provider is not None:
            cbt = candle_provider(token) or {}
        out.append(aggregate_token(token, sigs, cbt))
    return out


def dumps(entries):
    return json.dumps(entries, ensure_ascii=False, indent=2)
