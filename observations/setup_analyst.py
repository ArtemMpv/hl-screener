#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""setup_analyst - ANALITYK SETUPOW (karta t_b3dbbb35).

Cel: brakujacy etap miedzy triage a paper. Dla kazdego setupu liczy
`signal_confidence` 0-100 jako percentyl + kontekst, a z niego wyprowadza
wage pozycji (`size_pct`).

ZASADY (z karty):
  * ZERO LLM - liczymy deterministycznie w kodzie.
  * Modul jest WYJMOWALNY: jedno wejscie (`analyze_setup`), jedno wyjscie
    (`confidence` dict + `size_pct_from_confidence`). Reszta systemu (scorer,
    silniki, triage) go nie dotyka.
  * `regime_fit` jest ZNEUTRALIZOWANY - ani premia, ani kara za zgodnosc
    z rezymem (decyzja Artema, pomiar 01.12: neutralizacja dala lepsza
    geometrie i rowne LONG/SHORT w TOP10). Dlatego `breadth_fit` mierzy
    SILE/KONSEKWENCJE rezymu (jak bardzo rynk jest jednoznaczny), a NIE
    zgodnosc z kierunkiem setupu.
  * Brak oceny => brak wejscia (nie 0,1 % "bo tak").

Wagi komponentow (sumuja sie do 1.0; `regime_fit` ma wage 0.0):

    percentile    0.40  - percentyl `score_q` w obrebie (engine, tf)
    tf_prior     0.20  - odmierzone expectancy per TF z `obs_outcome_v2`
    geometry_fit 0.25  - rr_entry, kompletnosc poziomow, odleglosc SL
    breadth_fit  0.15  - sila/swiezosc breadth (% nad EMA200 1d)
    regime_fit   0.00  - zneutralizowany (wymagany skladnik, 0 pkt)

`signal_confidence` = suma (waga * wartosc 0-100) zaokraglona do 2 miejsc.
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sqlite3
import time
import urllib.request

# --- konfiguracja (jeden blok, wszystko wyjmowalne) ----------------------

POOL_WINDOW_DAYS = 30        # okno puli percentyla
POOL_MIN_N = 8               # min obserwacji w puli, inaczej "brak oceny"
TF_PRIOR_MIN_N = 30          # min obserwacji TF w `obs_outcome_v2`
TF_PRIOR_WINDOW_DAYS = 60    # okno pomiaru priora per TF

WEIGHT_PERCENTILE = 0.40
WEIGHT_TF_PRIOR = 0.20
WEIGHT_GEOMETRY = 0.25
WEIGHT_BREADTH = 0.15
WEIGHT_REGIME = 0.00

# Zmierzone 03.12.2026 na `<OBS_DIR>/obs.sqlite`
# (obs_outcome_v2: expectancy r_v2 na parach tp/sl per TF).
# Uzywane TYLKO gdy runtime nie ma wystarczajacej próby.
TF_PRIOR_FALLBACK = {
    "15m": 89.8, "1h": 83.0, "2h": 70.1,
    "3h": 31.6, "1d": 5.5, "4h": 1.0, "1w": 50.0,
}

# Referencyjna odleglosc SL (w % ceny) - wzgledem niej skaluje sie ryzyko.
SL_REF_DIST_PCT = 2.0
SL_ADJ_MIN = 0.5
SL_ADJ_MAX = 1.5

STATE_URL = "http://127.0.0.1:54450/api/v1/state"
_BREADTH_CACHE = {"ts": 0, "val": None}
_BREADTH_TTL_S = 300.0


# --- pomocnicze ----------------------------------------------------------

def _num(v, default=None):
    try:
        if v is None:
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def _clamp(v, lo, hi):
    return lo if v < lo else (hi if v > hi else v)


def _json_ctx(row):
    try:
        return json.loads(row.get("context_json") or "{}")
    except Exception:
        return {}


# --- komponent: percentyl score_q w (engine, tf) --------------------------

def percentile_component(con, engine, tf, score, now_ms):
    """Zwraca (wartosc 0-100, n_w_pooli) albo (None, n)."""
    if score is None or not engine or not tf:
        return None, 0
    since = int(now_ms) - POOL_WINDOW_DAYS * 24 * 3600 * 1000
    try:
        r = con.execute(
            "SELECT SUM(CASE WHEN score_q <= ? THEN 1 ELSE 0 END), COUNT(*) "
            "  FROM observations "
            " WHERE ts >= ? AND tf = ? AND score_q IS NOT NULL "
            "   AND COALESCE(json_extract(context_json,'$.engine'), source) = ?",
            (float(score), since, tf, engine)).fetchone()
    except Exception:
        return None, 0
    le, n = (r[0] or 0), (r[1] or 0)
    if n < POOL_MIN_N:
        return None, n
    return _clamp(100.0 * float(le) / float(n), 0.0, 100.0), n


# --- komponent: prior per TF (zmierzony na outcome_v2) -------------------

def tf_prior_table(con, now_ms):
    """Mierzy expectancy per TF z `obs_outcome_v2` -> {tf: (score, n)}."""
    out = {}
    since = int(now_ms) - TF_PRIOR_WINDOW_DAYS * 24 * 3600 * 1000
    try:
        rows = con.execute(
            "SELECT o.tf, COUNT(*), "
            "       SUM(CASE WHEN v.outcome_v2='tp' THEN 1 ELSE 0 END), "
            "       SUM(CASE WHEN v.outcome_v2='sl' THEN 1 ELSE 0 END), "
            "       AVG(CASE WHEN v.outcome_v2 IN ('tp','sl') THEN v.r_v2 END) "
            "  FROM observations o JOIN obs_outcome_v2 v ON v.obs_id = o.id "
            " WHERE o.ts >= ? GROUP BY o.tf", (since,)).fetchall()
    except Exception:
        return out
    for row in rows:
        tf = row[0]
        n, tp, sl, exp_r = row[1], row[2] or 0, row[3] or 0, row[4]
        if n < TF_PRIOR_MIN_N or exp_r is None:
            continue
        # expectancy R -> 0-100: 0R = 50 pkt, +0.5R = 100 pkt, -0.5R = 0 pkt
        out[tf] = (_clamp(50.0 + 100.0 * float(exp_r), 0.0, 100.0), n)
    return out


def tf_prior_component(con, tf, now_ms, table=None):
    if table is None:
        table = tf_prior_table(con, now_ms)
    if tf in table:
        score, n = table[tf]
        return score, n, "measured"
    if tf in TF_PRIOR_FALLBACK:
        return TF_PRIOR_FALLBACK[tf], 0, "fallback"
    return None, 0, "brak"


# --- komponent: geometria -------------------------------------------------

def geometry_component(ctx):
    """rr_entry + kompletnosc poziomow + odleglosc SL od struktury."""
    parts = []
    rr = _num(ctx.get("rr_entry"))
    if rr is None:
        rr = _num(ctx.get("rr"))
    if rr is None:
        rr = _num((ctx.get("plan") or {}).get("rr_entry"))
    if rr is not None and rr > 0:
        parts.append(("rr", _clamp(rr / 3.0, 0.0, 1.0) * 100.0))
    lvl = {}
    for key in ("entry", "sl", "tp1", "tp2"):
        val = _num(ctx.get(key))
        if val is None:
            val = _num((ctx.get("plan") or {}).get(key))
        lvl[key] = val
    w = {"entry": 0.25, "sl": 0.30, "tp1": 0.30, "tp2": 0.15}
    got, tot = 0.0, 0.0
    for key, weight in w.items():
        tot += weight
        if lvl[key] is not None:
            got += weight
    if tot:
        parts.append(("levels", got / tot * 100.0))
    # odleglosc SL w ATR - idealnie 1..3 ATR od entry
    atr = _num(ctx.get("atr"))
    entry, sl = lvl.get("entry"), lvl.get("sl")
    if atr and entry and sl and atr > 0:
        dist_atr = abs(entry - sl) / atr
        if 1.0 <= dist_atr <= 3.0:
            score = 100.0
        elif dist_atr < 1.0:
            score = _clamp(dist_atr / 1.0, 0.0, 1.0) * 100.0
        else:
            score = _clamp(1.0 - (dist_atr - 3.0) / 3.0, 0.0, 1.0) * 100.0
        parts.append(("sl_atr", score))
    if not parts:
        return None, {}
    detail = {k: round(v, 2) for k, v in parts}
    total = sum(v for _, v in parts) / len(parts)
    return total, detail


# --- komponent: breadth (sila, nie zgodnosc z kierunkiem) ----------------

def breadth_snapshot(force=False):
    """Pobiera breadth z /api/v1/state (z cache 5 min)."""
    now = time.time()
    if not force and _BREADTH_CACHE["val"] is not None \
            and now - _BREADTH_CACHE["ts"] < _BREADTH_TTL_S:
        return _BREADTH_CACHE["val"]
    val = None
    try:
        with urllib.request.urlopen(STATE_URL, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        br = data.get("breadth") or {}
        pct = _num(br.get("pct_above_ema200_1d"))
        if pct is not None:
            val = {"pct_above_ema200_1d": pct,
                   "pct_pos_24h": _num(br.get("pct_pos_24h")),
                   "regime": data.get("regime"),
                   "ts": data.get("ts")}
    except Exception:
        val = None
    _BREADTH_CACHE["ts"] = now
    _BREADTH_CACHE["val"] = val
    return val


def breadth_component(breadth):
    """Moc kontekstu rynkowego: jak daleko breadth jest od 50 %.

    KIERUNEK NIE JEST PREMIOWANY (neutralizacja regime_fit) - liczymy tylko
    jednoznacznosc rezymu i swiezosc danych.
    """
    if not breadth:
        return None, {}
    pct = _num(breadth.get("pct_above_ema200_1d"))
    if pct is None:
        return None, {}
    conviction = _clamp(abs(pct - 50.0) / 50.0, 0.0, 1.0)
    score = conviction * 100.0
    return score, {"pct_above_ema200_1d": round(pct, 2),
                   "conviction": round(conviction, 3),
                   "regime": breadth.get("regime")}


# --- WEJSCIE: pelna ocena setupu ------------------------------------------

def analyze_setup(con, row, ctx, now_ms, breadth=None, prior_table=None):
    """Wejscie modulu. Zwraca dict oceny (albo `signal_confidence=None`).

    row  - wiersz obserwacji (dict z ts/tf/score_q/kierunek)
    ctx  - context_json obserwacji (dict)
    """
    warnings = []
    ctx = ctx or {}
    engine = str(ctx.get("engine") or row.get("source") or "")
    tf = row.get("tf") or ctx.get("tf")
    score = _num(row.get("score_q"))
    if score is None:
        score = _num(ctx.get("score_q"))

    components = {}

    # 1) percentyl (engine, tf) - najwyzsza waga
    pct, n_pool = percentile_component(con, engine, tf, score, now_ms)
    if pct is None:
        warnings.append("brak_percentile: pula=%d (min %d) engine=%s tf=%s"
                        % (n_pool, POOL_MIN_N, engine, tf))
    else:
        components["percentile"] = {
            "value": round(pct, 2), "weight": WEIGHT_PERCENTILE,
            "pool_n": n_pool, "source": "measured"}

    # 2) prior per TF (zmierzony na outcome_v2)
    tp_score, tp_n, tp_src = tf_prior_component(con, tf, now_ms, prior_table)
    if tp_score is None:
        warnings.append("brak_tf_prior: tf=%s" % tf)
    else:
        components["tf_prior"] = {
            "value": round(tp_score, 2), "weight": WEIGHT_TF_PRIOR,
            "pool_n": tp_n, "source": tp_src}

    # 3) geometria
    geo, geo_detail = geometry_component(ctx)
    if geo is None:
        warnings.append("brak_geometrii")
    else:
        components["geometry_fit"] = {
            "value": round(geo, 2), "weight": WEIGHT_GEOMETRY,
            "detail": geo_detail, "source": "measured"}

    # 4) breadth (sila rezymu, bez premii za kierunek)
    br = breadth if breadth is not None else breadth_snapshot()
    br_score, br_detail = breadth_component(br)
    if br_score is None:
        warnings.append("brak_breadth")
    else:
        components["breadth_fit"] = {
            "value": round(br_score, 2), "weight": WEIGHT_BREADTH,
            "detail": br_detail, "source": "measured"}

    # 5) regime_fit - ZNEUTRALIZOWANY (0 pkt, waga 0.0)
    components["regime_fit"] = {
        "value": 50.0, "weight": WEIGHT_REGIME,
        "note": "zneutralizowany (karta t_b3dbbb35)", "source": "neutral"}

    # suma = signal_confidence
    points = 0.0
    for comp in components.values():
        points += float(comp.get("weight") or 0.0) * float(comp.get("value") or 0.0)
    conf = round(_clamp(points, 0.0, 100.0), 2) if components else None
    if conf is None:
        warnings.append("brak_oceny: kontekst niekompletny")
    if not components.get("percentile"):
        # brak percentyla = brak porownywalnej skali => brak oceny calej
        conf = None

    return {
        "signal_confidence": conf,
        "confidence_components": components,
        "context_warnings": warnings,
        "confidence_meta": {
            "engine": engine, "tf": tf, "score_q": score,
            "evaluated_ts": int(now_ms),
            "pool_window_days": POOL_WINDOW_DAYS,
        },
    }


# --- WYJSCIE: waga pozycji z oceny + ryzyka (SL) --------------------------

def size_pct_from_confidence(conf, entry=None, sl=None, base_pct=None):
    """Waga pozycji z oceny i ryzyka (SL).

    * `conf` < 0 -> brak oceny => `None` (BRak wejscia, nie 0,1 %).
    * `base_pct` - budzet w % kapitalu (z executora); domyslnie 2.0.
    * korekta ryzyka: SL daleko od entry (wieksze ryzyko na 1 % kapitalu)
      zmniejsza wage, blisko = wieksza (ale w obrebie +/-50 %).
    """
    if conf is None:
        return None
    conf = _num(conf)
    if conf is None:
        return None
    base = _num(base_pct, 2.0) or 2.0
    # waga z confidence: 0 pkt -> 25 % budzetu, 100 pkt -> 100 % budzetu
    weight = 0.25 + 0.75 * (_clamp(conf, 0.0, 100.0) / 100.0)
    adj = 1.0
    entry, sl = _num(entry), _num(sl)
    if entry and sl and entry > 0:
        dist_pct = abs(entry - sl) / entry * 100.0
        if dist_pct > 0:
            adj = _clamp(SL_REF_DIST_PCT / dist_pct, SL_ADJ_MIN, SL_ADJ_MAX)
    return base * weight * adj


# --- CLI: backfill oceny do context_json ----------------------------------

def _connect(path):
    con = sqlite3.connect(path)
    con.row_factory = sqlite3.Row
    return con


def backfill(db_path, limit=200, since_days=30, apply=False):
    """Liczy (i opcjonalnie zapisuje) ocene dla ostatnich obserwacji."""
    con = _connect(db_path)
    now_ms = int(time.time() * 1000)
    since = now_ms - since_days * 24 * 3600 * 1000
    rows = con.execute(
        "SELECT id, ts, tf, source, kind, score_q, context_json FROM observations "
        " WHERE ts >= ? ORDER BY id DESC LIMIT ?", (since, limit)).fetchall()
    breadth = breadth_snapshot()
    prior = tf_prior_table(con, now_ms)
    out = []
    for row in rows:
        ctx = _json_ctx(row)
        res = analyze_setup(con, row, ctx, now_ms, breadth=breadth, prior_table=prior)
        base = 2.0
        size = size_pct_from_confidence(res["signal_confidence"],
                                        ctx.get("entry"), ctx.get("sl"), base)
        out.append({"id": row["id"], "token": None, "tf": row["tf"],
                    "score_q": row["score_q"], "kind": row["kind"],
                    "signal_confidence": res["signal_confidence"],
                    "size_pct": size,
                    "components": {k: v.get("value") for k, v in
                                   res["confidence_components"].items()},
                    "warnings": res["context_warnings"]})
        if apply and res["signal_confidence"] is not None:
            ctx.update({
                "signal_confidence": res["signal_confidence"],
                "confidence_components": res["confidence_components"],
                "context_warnings": res["context_warnings"],
                "confidence_meta": res["confidence_meta"],
            })
            con.execute("UPDATE observations SET context_json=? WHERE id=?",
                        (json.dumps(ctx, ensure_ascii=False), row["id"]))
    if apply:
        con.commit()
    con.close()
    return out


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description="analityk setupow (signal_confidence)")
    ap.add_argument("--db", default=os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
    ap.add_argument("--limit", type=int, default=50)
    ap.add_argument("--days", type=int, default=30)
    ap.add_argument("--apply", action="store_true",
                    help="zapisz ocene do context_json")
    ap.add_argument("--examples", type=int, default=3)
    args = ap.parse_args(argv)
    rows = backfill(args.db, args.limit, args.days, args.apply)
    scored = [r for r in rows if r["signal_confidence"] is not None]
    scored.sort(key=lambda r: (-(r["signal_confidence"] or 0)))
    print("obserwacje: %d, z ocena: %d" % (len(rows), len(scored)))
    for r in scored[:args.examples]:
        print("id=%s tf=%s score_q=%s conf=%s size_pct=%s komponenty=%s"
              % (r["id"], r["tf"], r["score_q"], r["signal_confidence"],
                 None if r["size_pct"] is None else round(r["size_pct"], 4),
                 r["components"]))
    if not scored:
        for r in rows[:5]:
            print("bez oceny: id=%s tf=%s warnings=%s"
                  % (r["id"], r["tf"], r["warnings"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
