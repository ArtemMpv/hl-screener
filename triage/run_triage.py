#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run_triage.py — KROK 1+2 specyfikacji TRIAGE.

Raz na przebieg, z PELNEGO uniwersum HL perp:
  1) context_score (0-10) — breadth, rezim BTC, percentyl ATR/price, koncentracja
  2) score_q (0-100) + triage_tier (T0/T1/T2) dla kazdego sygnalu
  3) drill-down per token (sekcje A-E) do latest.json dla screenera
  4) symulacja tlumienia (cooldown/cap/klaster/ciche godziny) — BEZ WYSYLKI

Zero zmian w silnikach produkcyjnych: tylko odczyt ich baz (provenance)
i zapis do wlasnej bazy <DATA_DIR>/triage/triage.sqlite.

Uzycie:
  python3 run_triage.py            # przebieg + zapis
  python3 run_triage.py --dry      # bez zapisu, wypisuje podsumowanie
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import json
import os
import sqlite3
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np

import triage_core as TC
import triage_data as TD

# Tryb pracy: "ingest" (PRODUKCJA — triage jako selektor: adaptery + score
# z zrodel + ranking) lub "self" (LEGACY — wlasny detektor RSI/ATR, nie
# produkcyjny; karta t_41159f34 D1: osiagalny WYLACZNIE przez TRIAGE_MODE=self
# i loguje ostrzezenie).
MODE = os.environ.get("TRIAGE_MODE", "ingest").strip().lower()
LEGACY_WARNING = "UWAGA: tryb legacy, nie produkcyjny"
SCHEMA_V2 = os.path.join(os.path.dirname(os.path.abspath(__file__)), "schema_v2.sql")

TRIAGE_DIR = os.environ.get("TRIAGE_DIR", os.path.join(DATA_ROOT, "triage"))
DB_PATH = os.path.join(TRIAGE_DIR, "triage.sqlite")
LATEST = os.path.join(TRIAGE_DIR, "latest.json")
DIST = os.path.join(TRIAGE_DIR, "distribution.json")

TF_SCAN = ("1h", "3h", "4h", "1d")
BARS = 700
FEE_TAKER = 0.00045  # HL Tier 0 taker (0,045%) — do fee/ATR
RR_CAP = 20.0        # v2: RR > 20 = strefa zdegenerowana -> rr_entry None + rr_capped
RISK_MIN_ATR = 0.25  # v2: risk < 0,25xATR = strefa zdegenerowana
COOLDOWN_T2_H = 6.0
COOLDOWN_T1_H = 1.0
CAP_T2_DAY = 5
QUIET = (23, 7)


# --------------------------------------------------------------------- baza
def db_init(con):
    con.executescript("""
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER, utc TEXT, universe_n INTEGER,
      context_score REAL, breadth_over_ema200 REAL, breadth_pos24h REAL,
      btc_over_ema200 INTEGER, btc_chg24h REAL, atr_px_median REAL,
      concentration_pct REAL, regime TEXT,
      signals_n INTEGER, t0 INTEGER, t1 INTEGER, t2 INTEGER,
      telegram_enabled INTEGER DEFAULT 0, note TEXT
    );
    CREATE TABLE IF NOT EXISTS signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER, ts INTEGER, utc TEXT, token TEXT, side TEXT, tf TEXT,
      detector TEXT, stage INTEGER, layers_n INTEGER, layers TEXT,
      score_q INTEGER, tier TEXT, triggers TEXT,
      c_structure INTEGER, c_layers INTEGER, c_extreme INTEGER,
      c_tf INTEGER, c_geometry INTEGER, c_context INTEGER,
      rr REAL, sl_atr REAL, rsi_pctile REAL, beta_aligned INTEGER,
      beta_only INTEGER, missing TEXT, context_score REAL,
      would_alert INTEGER DEFAULT 0, suppress_reason TEXT DEFAULT NULL
    );
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER, ts INTEGER, utc TEXT, token TEXT, side TEXT, tier TEXT,
      score_q INTEGER, triggers TEXT, context_score REAL,
      sent INTEGER DEFAULT 0, channel TEXT, note TEXT
    );
    CREATE TABLE IF NOT EXISTS stage_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT, tf TEXT, stage INTEGER, n INTEGER, wr REAL, med_net REAL, pf REAL,
      built_utc TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_sig_run ON signals(run_id);
    CREATE INDEX IF NOT EXISTS ix_sig_token ON signals(token, ts);
    CREATE INDEX IF NOT EXISTS ix_alert_ts ON alerts(ts);
    """)
    db_migrate(con)


# v2 (§2a): kolumny RR-od-wejscia + stan setupu. Migracja przez ALTER TABLE —
# wiersze historyczne zostaja z NULL (nie backfillujemy ich po cichu; porownanie
# v1/v2 robi backfill_triage.py z kolumna `formula`).
SIGNALS_V2_COLUMNS = (
    ("rr_entry", "REAL"),
    ("rr_close", "REAL"),
    ("entry_trigger", "REAL"),
    ("setup_state", "TEXT"),
    ("stage_at_trigger", "INTEGER"),
    ("score_basis", "TEXT"),
    ("rr_capped", "INTEGER DEFAULT 0"),
)


def db_migrate(con):
    cols = [r[1] for r in con.execute("PRAGMA table_info(signals)")]
    for name, typ in SIGNALS_V2_COLUMNS:
        if name not in cols:
            con.execute("ALTER TABLE signals ADD COLUMN %s %s" % (name, typ))
    con.commit()


def db_history(con, now_ts):
    """Historia alertow z ostatnich 30 dni (cooldown per token)."""
    cutoff = now_ts - 30 * 86400
    return [{"token": r[0], "ts": r[1], "tier": r[2]}
            for r in con.execute("SELECT token, ts, tier FROM alerts WHERE ts >= ?", (cutoff,))]


# ------------------------------------------------------- provenance silnikow
def engine_signals(now_ms, hours=48):
    """Ostatnie pozycje/sygnaly z zywych silnikow (token -> opis)."""
    out = {}
    specs = [
        ("v31", os.path.join(DATA_ROOT, "forward_v31", "v31.sqlite"), "1h"),
        ("lilben", os.path.join(DATA_ROOT, "forward_lilben", "lb.sqlite"), "2h"),
        ("v33", os.path.join(DATA_ROOT, "forward_v33", "v33.sqlite"), None),
        ("3h", os.path.join(DATA_ROOT, "forward_3h", "v3h.sqlite"), "3h"),
    ]
    cutoff = now_ms - hours * 3600 * 1000
    for name, path, tf in specs:
        if not os.path.exists(path):
            continue
        try:
            con = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
            cols = [r[1] for r in con.execute("PRAGMA table_info(positions)")]
            if "entry_ms" not in cols:
                con.close()
                continue
            sel_tf = tf if (tf and tf in cols) else "NULL"
            det = "detector" if "detector" in cols else "NULL"
            rows = con.execute(
                "SELECT token, side, %s, %s, entry_ms, status FROM positions WHERE entry_ms >= ? ORDER BY entry_ms DESC LIMIT 400" % (sel_tf, det),
                (cutoff,)).fetchall()
            con.close()
        except Exception as e:
            print("[triage] %s: %s" % (name, e), file=sys.stderr)
            continue
        for tok, side, ptf, pdet, ems, status in rows:
            key = tok
            if key not in out:
                out[key] = {"engine": name, "tf": ptf or tf, "detector": pdet or name,
                            "side": side, "entry_ms": ems, "status": status}
    return out


# ---------------------------------------------- stan setupu (v2 §2a.2)
def setup_state_of(a, i_last, side, prox, distal, bos_i, max_age=40):
    """PENDING_RETEST / FILLED / INVALIDATED na ostatniej zamknietej swiecy.

    - INVALIDATED: jakakolwiek zamknieta swieca po BOS zamknela sie poza distal
      (SHORT: close > distal, LONG: close < distal) — przed dotknieciem prox
      (strefa zjedzona, nie ma czego wejsc) albo po dotknieciu (wejscie zjedzone,
      trade wzial SL), ALBO wiek BOS > 40 barow bez dotkniecia prox.
    - FILLED: prox dotkniety i zadna zamknieta swieca nie zamknela sie poza distal
      (pozycja zyje).
    - PENDING_RETEST: strefa swieza, prox jeszcze nietkniety — to PLAN, nie sygnal.

    Zwraca dict: setup_state, touch_idx (pierwsza swieca dotykajaca prox),
    touch_ms, bars_since_bos, invalidated_before_touch, filled_before_invalidation.
    """
    out = {"setup_state": None, "touch_idx": None, "touch_ms": None,
           "bars_since_bos": None, "invalidated_before_touch": False,
           "filled_before_invalidation": False}
    if prox is None or distal is None or bos_i is None:
        return out
    out["bars_since_bos"] = int(i_last - bos_i)
    lg = side == "LONG"
    prox = float(prox)
    distal = float(distal)
    touch = None
    closed_beyond = None
    for j in range(int(bos_i) + 1, i_last + 1):
        if touch is None:
            if (a[j, 3] <= prox) if lg else (a[j, 2] >= prox):
                touch = j
        if closed_beyond is None:
            # "cos sie zamknelo poza distalem" — inclusive: zamkniecie NA dystalnej
            # krawedzi tez zjada strefe (VVV 4h: close 24,61 = distal -> INVALIDATED)
            if (a[j, 4] <= distal) if lg else (a[j, 4] >= distal):
                closed_beyond = j
    out["touch_idx"] = touch
    out["touch_ms"] = float(a[touch, 0]) if touch is not None else None
    if closed_beyond is not None:
        out["setup_state"] = "INVALIDATED"
        out["invalidated_before_touch"] = bool(touch is None or closed_beyond <= touch)
        out["filled_before_invalidation"] = bool(touch is not None and touch <= closed_beyond)
    elif touch is not None:
        out["setup_state"] = "FILLED"
    elif out["bars_since_bos"] > max_age:
        out["setup_state"] = "INVALIDATED"
    else:
        out["setup_state"] = "PENDING_RETEST"
    return out


# ------------------------------------------------------- skan strukturalny
def scan_token(token, mkt_series, rsi_pct_map=None):
    """Skan aparatem Billa na wszystkich TF; zwraca najlepszy sygnal per token.

    v2 (§2a): aparat liczymy DWA razy — z `entry=close` (tylko `rr_close`,
    obserwacyjnie) i z `entry=prox` (`rr_entry` = wejscie triggera, to wchodzi
    do `score_q`). `lb_context.py` jest read-only: zmieniamy wylacznie `entry`.

    D1 (karta t_41159f34): percentyl RSI NIE jest liczony lokalnie —
    czytamy go z `ichimoku_rsi` (`rsi_pct_map`). Brak wpisu = brak danych.
    """
    best = None
    rsi_pct_by_tf = {}
    for tf in TF_SCAN:
        a = TD.candles_for_tf(token, tf)
        if a is None or len(a) < 80:
            continue
        a = a[-BARS:]
        n = len(a)
        at = TD.atr14(a)
        # percentyl RSI z JEDYNEGO wlasciciela (ichimoku_rsi), nie z swiec
        pct = (rsi_pct_map or {}).get((str(token).upper(), tf))
        rsi_pct_by_tf[tf] = pct
        close = float(a[-1, 4])
        for side in ("LONG", "SHORT"):
            ctx = TC_LB(token, a, n - 1, side, entry=close, atr=at)
            if ctx is None:
                continue
            st = TC.stage_of(ctx)
            if st < 2:
                continue
            rr_close = ctx.get("rr_structural")
            prox = ctx.get("prox")
            distal = ctx.get("distal")
            sl = ctx.get("sl_structural")
            tp = ctx.get("tp_structural")
            atr_i = ctx.get("atr")
            sl_atr_close = (abs(sl - close) / atr_i) if (sl is not None and atr_i) else None

            # --- v2: wejscie triggera = prox (krawedz strefy blizej ceny)
            rr_entry = None
            entry_trigger = None
            rr_capped = 0
            sl_atr = sl_atr_close
            if prox is not None and sl is not None and tp is not None:
                ctx_e = TC_LB(token, a, n - 1, side, entry=float(prox), atr=at)
                entry_trigger = float(prox)
                risk = abs(entry_trigger - float(sl))
                reward = abs(float(tp) - entry_trigger)
                geom_ok_entry = bool((ctx_e or {}).get("geom_ok"))
                if atr_i:
                    sl_atr = risk / atr_i          # SL% liczony od wejscia triggera
                if risk > 0 and geom_ok_entry and atr_i and risk >= RISK_MIN_ATR * atr_i:
                    raw = reward / risk
                    if raw <= RR_CAP:
                        rr_entry = raw
                    else:
                        rr_capped = 1              # strefa zdegenerowana

            # --- v2: stan setupu + etap Z TRIGGERA
            ss = setup_state_of(a, n - 1, side, prox, distal, ctx.get("i0"))
            stage_at_trigger = None
            score_basis = "current"
            if ss["setup_state"] == "FILLED":
                score_basis = "trigger"
                j = ss["touch_idx"]
                ctx_trg = TC_LB(token, a[:j + 1], j, side, entry=entry_trigger,
                                atr=at[:j + 1])
                if ctx_trg is not None:
                    stage_at_trigger = TC.stage_of(ctx_trg)
            elif ss["setup_state"] == "INVALIDATED":
                score_basis = "invalidated"

            cand = {
                "token": token, "side": side, "tf": tf,
                "stage": st, "stage_current": st,
                "stage_at_trigger": stage_at_trigger, "score_basis": score_basis,
                "setup_state": ss["setup_state"],
                "ctx": ctx, "rr": rr_close, "rr_close": rr_close,
                "rr_entry": rr_entry, "entry_trigger": entry_trigger,
                "rr_capped": rr_capped, "sl_atr": sl_atr, "sl_atr_close": sl_atr_close,
                "zone_width_atr": ctx.get("zone_width_atr"),
                "rsi_pctile": pct, "entry": close,
                "atr": float(at[-1]) if np.isfinite(at[-1]) else None,
                "bars_since_bos": ctx.get("bars_since_bos"),
                "touch_ms": ss.get("touch_ms"),
            }
            score_hint = st * 10 + (rr_entry or 0)
            if best is None or score_hint > best["_hint"]:
                cand["_hint"] = score_hint
                best = cand
    return best, rsi_pct_by_tf


_LB = None


def TC_LB(token, a, i, side, entry, atr):
    """Import lb_context (modul Lil Bena, paper-only) z zabezpieczeniem."""
    global _LB
    if _LB is None:
        sys.path.insert(0, os.path.join(ROOT_DIR, "research", "lil_ben", "pb"))
        import lb_context as m
        _LB = m
    try:
        return _LB.lb_context(a, i, side, entry=entry, atr=atr)
    except Exception as e:
        print("[triage] lb_context %s: %s" % (token, e), file=sys.stderr)
        return None


# -------------------------------------------------------- kontekst tokenu
def token_context(token, tf, side, mkt, funding, rsi_pctile, a_tf):
    a1d = TD.load_candles(token, "1d")
    a1h = TD.load_candles(token, "1h", limit=24 * 30)
    htf_bias = TD.ema200_bias(a1d)
    vol_ratio = None
    if a1h is not None and len(a1h) >= 25:
        v = a1h[:, 5]
        avg20 = float(np.mean(v[-21:-1])) or 0.0
        vol_ratio = round(float(v[-1]) / avg20, 2) if avg20 > 0 else None
    f = funding.get(token)
    fz = None
    if f is not None and funding:
        vals = np.array([v for v in funding.values() if v is not None])
        sd = float(np.std(vals)) or 0.0
        if sd > 0:
            fz = round(float((f - float(np.mean(vals))) / sd), 2)
    oi_d = TD.oi_delta_24h(token)
    v24 = TD.vol24h_usd(a1h)
    atr_px = None
    if a_tf is not None and len(a_tf) > 20:
        at = TD.atr14(a_tf[-120:])[-1]
        if at and a_tf[-1, 4] > 0:
            atr_px = float(at / a_tf[-1, 4])
    fee_atr = None
    if atr_px:
        fee_atr = round((2 * FEE_TAKER) / atr_px, 3)
    return {
        "htf_ema200_1d": htf_bias,
        "rsi_pctile": rsi_pctile,
        "rsi_window": "500 barow %s (wlasna historia)" % tf,
        "vol_ratio20": vol_ratio,
        "funding": f,
        "funding_z": fz,
        "oi_delta_24h": round(oi_d, 2) if oi_d is not None else None,
        "liq_tier": TD.liq_tier(v24),
        "vol24h_usd": round(v24 / 1e6, 1) if v24 else None,
        "fee_atr": fee_atr,
        "atr_px_pctile": TD.atr_price_pctile(mkt.get("atr_px_series"), atr_px),
    }


def build_measures(sig, tctx):
    """Niezalezne warstwy (§2 skladnik 2) — dedup po rodzinie."""
    side = sig["side"]
    lg = side == "LONG"
    ms = []
    st = sig["stage"]
    ms.append({"family": "structure", "name": "struktura BOS+POI (etap %d)" % st, "aligned": st >= 3})
    bias = tctx.get("htf_ema200_1d")
    ms.append({"family": "htf", "name": "1d EMA200 %s" % ("nad" if bias else "pod" if bias is not None else "?"),
               "aligned": (bias is True and lg) or (bias is False and not lg)})
    pct = tctx.get("rsi_pctile")
    mom = False
    if pct is not None:
        mom = (pct <= TC.THRESHOLDS["rsi_pct_extreme"] and lg) or (pct >= 100 - TC.THRESHOLDS["rsi_pct_extreme"] and not lg)
    ms.append({"family": "momentum", "name": "RSI percentyl %.0f" % (pct if pct is not None else -1), "aligned": mom})
    vr = tctx.get("vol_ratio20")
    ms.append({"family": "volume", "name": "vol/avg20 %s" % (("%.2f" % vr) if vr is not None else "?"),
               "aligned": bool(vr is not None and vr >= 1.3)})
    fz = tctx.get("funding_z")
    pos_al = False
    if fz is not None:
        pos_al = (fz <= -1.0 and lg) or (fz >= 1.0 and not lg)
    oi = tctx.get("oi_delta_24h")
    if oi is not None and ((oi > 5 and lg) or (oi < -5 and not lg)):
        pos_al = True
    ms.append({"family": "positioning", "name": "funding z=%s / OI d24h=%s" % (fz, oi), "aligned": pos_al})
    return ms


# ------------------------------------------------------------ drill-down A-E
def fmt_px(x):
    if x is None:
        return "—"
    ax = abs(x)
    if ax >= 1000:
        return "%.0f" % x
    if ax >= 1:
        return "%.4g" % x
    return "%.5g" % x


def drill_payload(sig, tctx, mkt_ctx, tri, engine, stage_stats, hist):
    ctx = sig["ctx"]
    st = sig["stage"]
    tf = sig["tf"]
    setup_state = sig.get("setup_state")
    sat = sig.get("stage_at_trigger")
    A = []
    stage_names = {0: "brak danych", 1: "tylko zakres (brak BOS)", 2: "BOS bez strefy POI",
                   3: "BOS + strefa POI", 4: "swieza strefa + retracement w pasmie",
                   5: "retest po sweepie (płynność zdjęta)", 6: "setup kompletny"}
    # v2 (§2a.2): etap biezacy + etap z triggera + stan setupu
    head = "etap: %d/6 (biezacy" % st
    if sat is not None:
        head += " · trigger: %d/6" % sat
    head += ") · stan: %s" % (setup_state or "—")
    A.append(head)
    if ctx.get("bars_since_bos") is not None:
        A.append("BOS: %d barow temu (%s)" % (ctx["bars_since_bos"], tf))
    if ctx.get("prox") is not None:
        A.append("strefa: %s–%s (%s×ATR)   unmitigated: %s" % (
            fmt_px(ctx.get("prox")), fmt_px(ctx.get("distal")),
            ("%.2f" % ctx["zone_width_atr"]) if ctx.get("zone_width_atr") is not None else "?",
            "TAK" if ctx.get("zone_fresh") else "NIE"))
    A.append("sweep: %s%s" % ("TAK" if ctx.get("sweep_seen") else "NIE",
                              (" (close z powrotem)" if ctx.get("reclaim_ok") else "")))
    A.append("retracement: %s impulsu      HTF 1d EMA200: %s" % (
        ("%.2f" % ctx["retr_depth"]) if ctx.get("retr_depth") is not None else "—",
        ("zgodny" if ((tctx.get("htf_ema200_1d") is True and sig["side"] == "LONG") or
                      (tctx.get("htf_ema200_1d") is False and sig["side"] == "SHORT"))
         else ("przeciwny" if tctx.get("htf_ema200_1d") is not None else "brak danych"))))
    # v2: wejscie PLANOWANE = prox (krawedz strefy blizej ceny), nie close
    if sig.get("entry_trigger") is not None:
        A.append("wejscie (plan, prox): %s   SL: %s (+0,3×ATR)   TP: %s  →  RR %s" % (
            fmt_px(sig.get("entry_trigger")), fmt_px(ctx.get("sl_structural")),
            fmt_px(ctx.get("tp_structural")),
            ("%.2f" % sig["rr_entry"]) if sig.get("rr_entry") is not None
            else ("RR>20 (strefa zdegenerowana)" if sig.get("rr_capped") else "—")))
        A.append("RR od close (obserwacyjnie): %s     wejscie wg close: %s" % (
            ("%.2f" % sig["rr_close"]) if sig.get("rr_close") is not None else "—",
            fmt_px(sig.get("entry"))))
    elif ctx.get("sl_structural") is not None:
        A.append("wejscie: %s   SL: %s (+0,3×ATR za distal)   TP: %s  →  RR %s" % (
            fmt_px(ctx.get("entry")), fmt_px(ctx.get("sl_structural")),
            fmt_px(ctx.get("tp_structural")),
            ("%.2f" % ctx["rr_structural"]) if ctx.get("rr_structural") is not None else "—"))
    miss_struct = TC.structure_missing(ctx)
    if setup_state == "PENDING_RETEST":
        A.append("brakuje: retest nie dotkniety — setup czeka, nie jest sygnalem")
    elif setup_state == "INVALIDATED":
        A.append("brakuje: setup uniewazniony — strefa zjedzona (cena zamknela sie poza distal "
                 "albo wiek BOS > 40 barow)")
    elif st >= 6:
        A.append("brakuje: nic — setup kompletny (etap 6)")
    elif miss_struct:
        A.append("brakuje: " + "; ".join(miss_struct))
    else:
        A.append("brakuje: nic strukturalnie (etap %d)" % st)

    B = []
    B.append("RSI percentyl: %s (%s)" % (
        ("%.0f" % tctx["rsi_pctile"]) if tctx.get("rsi_pctile") is not None else "—", tctx.get("rsi_window")))
    B.append("vol/średnia20: %s   funding z-score: %s   OI Δ24h: %s" % (
        tctx.get("vol_ratio20"), tctx.get("funding_z"),
        ("%+.1f%%" % tctx["oi_delta_24h"]) if tctx.get("oi_delta_24h") is not None else "—"))
    B.append("tier płynności: %s (%s mln$/24h)   fee/ATR: %s" % (
        tctx.get("liq_tier"), tctx.get("vol24h_usd"), tctx.get("fee_atr")))
    B.append("ATR/price percentyl rynku: %s" % (
        ("%.0f" % tctx["atr_px_pctile"]) if tctx.get("atr_px_pctile") is not None else "—"))

    C = ["context_score: %.1f/10 (%s) · breadth nad EMA200 1d: %s%% · 24h dodatnie: %s%% · BTC %s EMA200 1d, %+.1f%%/24h" % (
        mkt_ctx["score"], mkt_ctx["regime"],
        mkt_ctx.get("breadth_over_ema200"), mkt_ctx.get("breadth_pos24h"),
        "nad" if mkt_ctx.get("btc_over_ema200") else ("pod" if mkt_ctx.get("btc_over_ema200") is not None else "?"),
        (mkt_ctx.get("btc_chg24h") or 0))]

    D = []
    ss = (stage_stats or {}).get(str(st))
    if ss:
        D.append("trafność etapu %d (historia): N=%d · WR %.0f%% · mediana %+.2f%% · PF %.2f" % (
            st, ss["n"], ss["wr"], ss["med_net"], ss["pf"]))
    else:
        D.append("trafność etapu %d: brak historii (kalibracja po N>=100)" % st)
    if hist:
        D.append("ostatnie sygnaly tego tokenu: " + " · ".join(
            "%s %s %s %s" % (h.get("utc", "")[:10], h.get("side"), h.get("tf"), h.get("result") or h.get("status") or "?")
            for h in hist[:5]))
    else:
        D.append("brak wcześniejszych sygnałów tego tokenu w bazach silników")

    E = []
    # v2: pierwsza linia sekcji E nazywa powod, dla ktorego nie ma trade'u
    if setup_state == "INVALIDATED":
        E.append("setup uniewazniony: cena zamknela sie poza distal (albo wiek BOS > 40 barow)")
    elif sig.get("rr_capped"):
        E.append("RR > 20 — strefa zdegenerowana, geometria 0")
    if tri["tier"] == "T2":
        E.append("ALERT T2 (dry-run): score_q %d >= %d, triggery %s — wysyłka WYŁĄCZONA (bramka kalibracyjna)" % (
            tri["score_q"], tri["thresholds"]["t2"], ",".join(tri["triggers"])))
    else:
        E.append("brak alertu (%s): %s" % (tri["tier"], "; ".join(tri["missing"][:6]) if tri["missing"] else "score_q poniżej progu"))
    E.append("progi %d/%d: %s (t1=round5(P75), t2=round5(P92) z rozkładu)" % (
        tri["thresholds"]["t1"], tri["thresholds"]["t2"], tri["thresholds"]["status"]))

    return {
        "token": sig["token"], "side": sig["side"], "tf": tf,
        "engine": (engine or {}).get("engine"),
        "detector": (engine or {}).get("detector"),
        "score_q": tri["score_q"], "tier": tri["tier"], "triggers": tri["triggers"],
        "components": tri["components"], "missing": tri["missing"],
        "beta_aligned": tri["beta_aligned"], "beta_only": tri["beta_only"],
        "layers": tri["layers_families"],
        "thresholds": tri["thresholds"],
        # v2 (§2a): RR od wejscia triggera + stan setupu + etap z triggera
        "rr_entry": sig.get("rr_entry"), "rr_close": sig.get("rr_close"),
        "entry_trigger": sig.get("entry_trigger"), "rr_capped": sig.get("rr_capped"),
        "setup_state": setup_state, "stage_at_trigger": sat,
        "stage_current": st, "score_basis": sig.get("score_basis"),
        "sections": {"A": A, "B": B, "C": C, "D": D, "E": E},
    }


# --------------------------------------------------------------------- main
# ---------------------------------------------------------------- tryb INGEST
def ingest_candidates_schema(con):
    """Tabela candidates (schema_v2.sql) — CREATE IF NOT EXISTS, zero zmian w innych."""
    with open(SCHEMA_V2) as f:
        con.executescript(f.read())
    con.commit()


def run_ingest(dry=False, now_ts=None):
    """Triage jako SELEKTOR: czytamy sygnały silników i rankujemy kandydatów.

    Tryb alternatywny do produkcyjnego 'self' (domyslny). Zadanie t_4302e73f.
    """
    import triage_ingest as TI

    t0 = time.time()
    now_ts = now_ts or int(t0)
    cands, stats = TI.build_candidates(now_ts=now_ts)

    # KARA ZA BRAK DANYCH (karta t_a39422df): zrodlo brakujace w wiekszosci
    # przebiegu to awaria feedu, nie brak danych kandydata — kara za nie jest
    # stala dla wszystkich (zero informacji) i tylko obniza progi bezwzgledne.
    # Takie zrodla wylaczamy z kary i pokazujemy w logu crona.
    penalty_skip, penalty_cov = TC.penalty_skip_sources(cands)
    run_ctx = {"penalty_skip": penalty_skip}

    for c in cands:
        ctx = c.get("context") or {}
        if c.get("stale"):
            c["score_q"] = None
            c["components"] = {}
        else:
            score, comp = TC.score_from_sources(c, ctx, run_ctx=run_ctx)
            c["score_q"] = score
            c["components"] = comp
    TC.assign_tiers(cands)
    # BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): kandydat, ktorego plan silnik
    # odrzucil w NAJNOWSZYM przebiegu (albo ktory wygasl / nie czeka na trigger),
    # NIE moze byc T1/T2 — dostaje tier STALE z powodem w `tier_reason`.
    # Musi byc PO `assign_tiers`, bo ranking nadpisuje `tier`.
    n_plan_invalid = TI.apply_plan_freshness(cands, stats)

    n_t2 = sum(1 for c in cands if c["tier"] == "T2")
    n_t1 = sum(1 for c in cands if c["tier"] == "T1")
    n_t0 = sum(1 for c in cands if c["tier"] == "T0")
    n_stale = sum(1 for c in cands if c["tier"] == "STALE")
    n_lilben = stats["lilben"] + stats.get("lilben_armed", 0)

    print("[triage] tryb: ingest · plany %d · bb %d · lilben %d · kandydaci %d · T2 %d · T1 %d"
          % (stats["plans"], stats["bb"], n_lilben, len(cands), n_t2, n_t1))
    print("[triage] T0 %d · STALE %d · plan_run %s · regime %s · geometria planu %d"
          % (n_t0, n_stale, stats["plan_run"], stats["regime"],
             stats.get("plans_with_geometry", 0)))
    # KARA ZA BRAK DANYCH — widoczna w logu crona (karta t_a39422df).
    n_pen = sum(1 for c in cands if (c.get("components") or {}).get("data_penalty"))
    print("[triage] kara za missing: -%d pkt/brak · ukarani %d/%d"
          % (TC.DATA_PENALTY_PER_MISSING, n_pen,
             sum(1 for c in cands if c.get("score_q") is not None)))
    if penalty_skip:
        print("[triage] kara za missing POMINIETA (awaria feedu w calym przebiegu): %s"
              % ", ".join("%s (%d/%d)" % (nm, penalty_cov[nm][0], penalty_cov[nm][1])
                          for nm in sorted(penalty_skip)))
    # BRAMKA SWIEZOSCI PLANU (karta t_e86bd958) — widoczna w logu crona.
    pf = stats.get("plan_freshness") or {}
    print("[triage] bramka swiezosci planu: sprawdzone %s · uniewaznione %s"
          " (najnowszy plan_log run %s)%s"
          % (pf.get("checked"), pf.get("invalid"), pf.get("plan_run"),
             (" · SKIP: %s" % pf["skipped"]) if pf.get("skipped") else ""))
    for _reason, _n in sorted((pf.get("reasons") or {}).items(),
                              key=lambda kv: -kv[1])[:5]:
        print("[triage]   plan_nieaktualny %3d x %s" % (_n, _reason))
    # CONFLUENCE (karta t_cdce25d6): etykieta "ekstremum na poziomie" — tylko
    # diagnostyka przebiegu (etykiety nie wchodza do score_q).
    print("[triage] confluence: levels %s (basis %s) · bb_confluence %d · extremity_redundant %d"
          % (stats.get("levels_labels"), stats.get("levels_basis"),
             stats.get("bb_confluence", 0), stats.get("extremity_redundant", 0)))

    if dry:
        print("[triage] --dry: bez zapisu do %s" % DB_PATH)
        return 0

    os.makedirs(TRIAGE_DIR, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    ingest_candidates_schema(con)
    # run_id = run_id zrodla planow (ichimoku_rsi plan_log) — przebieg zrodlowy,
    # po ktorym liczymy ranking; ts = czas przebiegu triage.
    run_id = stats["plan_run"]
    con.execute("DELETE FROM candidates WHERE run_id=?", (run_id,))
    # zostaw tylko najswiezszy przebieg (kandydaci z poprzednich runow
    # dotyczylyby innego stanu rynku i mylily ranking)
    con.execute("DELETE FROM candidates WHERE run_id < ?", (run_id,))
    for c in cands:
        con.execute(
            """INSERT INTO candidates (run_id, ts, token, tf, side, engine, kind,
               score_q, tier, components, rank_reason, missing, context, stale_sources)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (run_id, now_ts, c["token"], c["tf"], c["side"], c["engine"], c["kind"],
             c["score_q"], c["tier"],
             json.dumps(c.get("components") or {}, ensure_ascii=False),
             c.get("rank_reason") or c.get("tier_reason"),
             ",".join(c.get("missing") or []),
             json.dumps(c.get("context") or {}, ensure_ascii=False),
             ",".join(c.get("stale_sources") or [])))
    con.commit()
    con.close()
    print("[triage] zapis: %d kandydatow -> %s (candidates, run_id=%s)" %
          (len(cands), DB_PATH, run_id))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true", help="bez zapisu do bazy")
    args = ap.parse_args()

    if MODE == "ingest":
        return run_ingest(dry=args.dry)

    # --- sciezka LEGACY (karta t_41159f34 D1) ------------------------------
    # Wlasny detektor RSI/ATR triage NIE jest produkcyjny: RSI ma jednego
    # wlasciciela (`ichimoku_rsi`). Tryb dostepny tylko swiadomym
    # TRIAGE_MODE=self i glosno sie do tego przyznaje w logu.
    print(LEGACY_WARNING, file=sys.stderr)
    print("[triage] " + LEGACY_WARNING, flush=True)

    t0 = time.time()
    now_ts = int(t0)
    now_ms = now_ts * 1000
    utc = datetime.fromtimestamp(t0, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    os.makedirs(TRIAGE_DIR, exist_ok=True)

    toks = TD.universe()
    print("[triage] uniwersum: %d perpow" % len(toks))
    mkt = TD.market_stats(toks)
    funding = TD.funding_all()
    mkt["btc_funding"] = funding.get("BTC")
    mkt["funding_z_market"] = None  # brak historii funding per token — patrz raport
    mkt_ctx0 = TC.context_score(mkt["breadth_over_ema200"], mkt["breadth_pos24h"],
                                mkt["btc_over_ema200"], mkt["btc_chg24h"],
                                abs(mkt.get("btc_funding") or 0),
                                None, 0.0)
    print("[triage] breadth: nad EMA200 %.0f%% / 24h+ %.0f%% · BTC %s · context %.2f" % (
        mkt["breadth_over_ema200"] or 0, mkt["breadth_pos24h"] or 0,
        "nad EMA200" if mkt.get("btc_over_ema200") else "pod EMA200", mkt_ctx0["score"]))

    engines = engine_signals(now_ms)
    signals = {}
    rsi_cache = {}
    # D1: RSI percentyl z ichi-rsi (jedyne zrodlo) — raz na przebieg
    import triage_ingest as TI
    try:
        rsi_pct_map = TI.read_ichimoku_rsi_pctile()
    except Exception as e:
        print("[triage] RSI szacunek: ichi-rsi niedostepne (%s)" % e, file=sys.stderr)
        rsi_pct_map = {}
    for i, tok in enumerate(toks, 1):
        sig, rsi_by_tf = scan_token(tok, mkt, rsi_pct_map=rsi_pct_map)
        rsi_cache[tok] = rsi_by_tf
        if sig:
            signals[tok] = sig
        if i % 50 == 0:
            print("[triage] skan %d/%d (sygnalow: %d)" % (i, len(toks), len(signals)))

    # koncentracja: % uniwersum z tym samym sygnalem (stage>=3, ten sam kierunek)
    longs = sum(1 for s in signals.values() if s["side"] == "LONG" and s["stage"] >= 3)
    shorts = sum(1 for s in signals.values() if s["side"] == "SHORT" and s["stage"] >= 3)
    conc = round(max(longs, shorts) / max(1, len(toks)) * 100.0, 1)

    stage_stats = load_stage_stats()
    results, drills = [], {}
    for tok, sig in signals.items():
        tf = sig["tf"]
        a_tf = TD.candles_for_tf(tok, tf)
        if a_tf is not None:
            a_tf = a_tf[-BARS:]
        tctx = token_context(tok, tf, sig["side"], mkt, funding,
                             rsi_cache.get(tok, {}).get(tf), a_tf)
        sig["measures"] = build_measures(sig, tctx)
        mctx = TC.context_score(mkt["breadth_over_ema200"], mkt["breadth_pos24h"],
                                mkt["btc_over_ema200"], mkt["btc_chg24h"],
                                abs(mkt.get("btc_funding") or 0),
                                tctx.get("atr_px_pctile"), conc, side=sig["side"])
        mctx["regime_change"] = detect_regime_change(mkt, mkt_ctx0)
        if mctx["regime_change"]:
            mctx["regime_change_reason"] = mctx["regime_change"]
        div_flag, div_missing = divergence_flag(tok, tf, sig["side"])
        tri = TC.triage({**sig, "divergence": div_flag}, mctx)
        if div_missing:
            # D1: brak danych z ichi-rsi -> jawny marker, nie ciche zero
            tri.setdefault("missing", [])
            tri["missing"] = list(tri["missing"]) + ["divergence: " + div_missing]
        eng = engines.get(tok)
        hist = token_history(tok)
        drills[tok] = drill_payload(sig, tctx, mctx, tri, eng, stage_stats, hist)
        results.append({
            "token": tok, "side": sig["side"], "tf": tf, "stage": sig["stage"],
            "score_q": tri["score_q"], "tier": tri["tier"], "triggers": tri["triggers"],
            "layers_n": tri["layers_n"], "layers": tri["layers_families"],
            "components": tri["components"], "missing": tri["missing"],
            "beta_aligned": tri["beta_aligned"], "beta_only": tri["beta_only"],
            "rr": sig["rr"], "sl_atr": sig["sl_atr"],
            "rr_entry": sig.get("rr_entry"), "rr_close": sig.get("rr_close"),
            "entry_trigger": sig.get("entry_trigger"), "rr_capped": sig.get("rr_capped"),
            "setup_state": sig.get("setup_state"),
            "stage_at_trigger": sig.get("stage_at_trigger"),
            "stage_current": sig.get("stage_current"),
            "score_basis": sig.get("score_basis"),
            "rsi_pctile": tctx.get("rsi_pctile"),
            "context_score": mctx["score"],
            "engine": (eng or {}).get("engine"), "detector": (eng or {}).get("detector"),
            "ctx_raw": sig["ctx"],
        })

    # KROK 4 przygotowany, ale WYSYLKA WYLACZONA (bramka: 2 tygodnie + kalibracja)
    con = None
    history = []
    if not args.dry and os.path.exists(DB_PATH):
        con = sqlite3.connect(DB_PATH)
        history = db_history(con, now_ts)
    alerts, dropped = TC.suppress(
        [{"token": r["token"], "side": r["side"], "score_q": r["score_q"],
          "tier": r["tier"], "triggers": r["triggers"]} for r in results],
        now_ts, history=history, cap_t2=CAP_T2_DAY, cooldown_t2_h=COOLDOWN_T2_H,
        cooldown_t1_h=COOLDOWN_T1_H, quiet_hours=QUIET, clusters=corr_clusters(toks))
    would = {a.get("token") for a in alerts if a.get("tier") == "T2"}
    supp = {d.get("token"): d.get("suppressed") for d in dropped if d.get("suppressed", "").startswith(
        ("cooldown", "cap", "ciche"))}

    n_t2 = sum(1 for r in results if r["tier"] == "T2")
    n_t1 = sum(1 for r in results if r["tier"] == "T1")
    n_t0 = sum(1 for r in results if r["tier"] == "T0")

    latest = {
        "ts": now_ts, "utc": utc,
        "thresholds": {"t1": TC.THRESHOLDS["t1"], "t2": TC.THRESHOLDS["t2"], "status": TC.THRESHOLDS["status"]},
        "telegram_enabled": False,
        "context": mkt_ctx0,
        "context_meta": {"concentration_pct": conc, "universe_n": mkt["universe_n"],
                         "atr_px_median": mkt["atr_px_median"], "btc_funding": mkt.get("btc_funding")},
        "counts": {"signals": len(results), "T0": n_t0, "T1": n_t1, "T2": n_t2,
                   "would_alert": len(would)},
        "rows": [{k: v for k, v in r.items() if k != "ctx_raw"} for r in results],
        "drill": drills,
        "alerts_dry": alerts, "suppressed": supp,
    }

    if not args.dry:
        if con is None:
            con = sqlite3.connect(DB_PATH)
        db_init(con)
        cur = con.execute(
            """INSERT INTO runs (ts, utc, universe_n, context_score, breadth_over_ema200,
               breadth_pos24h, btc_over_ema200, btc_chg24h, atr_px_median, concentration_pct,
               regime, signals_n, t0, t1, t2, telegram_enabled, note)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)""",
            (now_ts, utc, mkt["universe_n"], mkt_ctx0["score"], mkt["breadth_over_ema200"],
             mkt["breadth_pos24h"], 1 if mkt.get("btc_over_ema200") else 0, mkt["btc_chg24h"],
             mkt["atr_px_median"], conc, mkt_ctx0["regime"], len(results), n_t0, n_t1, n_t2,
             "telegram OFF — bramka kalibracyjna (min 2 tyg. + N>=100)"))
        run_id = cur.lastrowid
        for r in results:
            con.execute(
                """INSERT INTO signals (run_id, ts, utc, token, side, tf, detector, stage,
                   layers_n, layers, score_q, tier, triggers, c_structure, c_layers, c_extreme,
                   c_tf, c_geometry, c_context, rr, sl_atr, rsi_pctile, beta_aligned, beta_only,
                   missing, context_score, would_alert, suppress_reason,
                   rr_entry, rr_close, entry_trigger, setup_state, stage_at_trigger,
                   score_basis, rr_capped)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (run_id, now_ts, utc, r["token"], r["side"], r["tf"], r["detector"], r["stage"],
                 r["layers_n"], ",".join(r["layers"]), r["score_q"], r["tier"],
                 ",".join(r["triggers"]), r["components"]["structure"], r["components"]["layers"],
                 r["components"]["extreme"], r["components"]["tf"], r["components"]["geometry"],
                 r["components"]["context"], r["rr"], r["sl_atr"], r["rsi_pctile"],
                 1 if r["beta_aligned"] else 0, 1 if r["beta_only"] else 0,
                 " | ".join(r["missing"]), r["context_score"],
                 1 if (r["token"] in would) else 0, supp.get(r["token"]),
                 r.get("rr_entry"), r.get("rr_close"), r.get("entry_trigger"),
                 r.get("setup_state"), r.get("stage_at_trigger"), r.get("score_basis"),
                 int(r.get("rr_capped") or 0)))
        # alerty zapisane jako DRY (sent=0) — kolejka do wysylki po kalibracji
        con.execute("DELETE FROM alerts WHERE ts < ?", (now_ts - 45 * 86400,))
        for a in alerts:
            if a.get("type") == "cluster":
                tokname = "CLUSTER:" + ",".join(a["tokens"][:8])
                con.execute("""INSERT INTO alerts (run_id, ts, utc, token, side, tier, score_q,
                               triggers, context_score, sent, channel, note)
                               VALUES (?,?,?,?,?,?,?,?,?,0,'telegram-dry',?)""",
                            (run_id, now_ts, utc, tokname, a.get("side"), "T2", a.get("score_q"),
                             ",".join(a.get("triggers") or []), mkt_ctx0["score"], a.get("message")))
            else:
                con.execute("""INSERT INTO alerts (run_id, ts, utc, token, side, tier, score_q,
                               triggers, context_score, sent, channel, note)
                               VALUES (?,?,?,?,?,?,?,?,?,0,'telegram-dry',?)""",
                            (run_id, now_ts, utc, a["token"], a.get("side"), a.get("tier"),
                             a.get("score_q"), ",".join(a.get("triggers") or []),
                             mkt_ctx0["score"], "dry-run: wysylka wylaczona"))
        con.commit()
        with open(LATEST, "w") as f:
            json.dump(latest, f, ensure_ascii=False)
        write_distribution(con, results, now_ts, utc)
        con.close()

    print("[triage] sygnaly: %d · T0 %d / T1 %d / T2 %d · would_alert %d · %.1fs" % (
        len(results), n_t0, n_t1, n_t2, len(would), time.time() - t0))
    st_counts = {}
    for r in results:
        k = r.get("setup_state") or "brak"
        st_counts[k] = st_counts.get(k, 0) + 1
    print("[triage] stan setupu: " + ", ".join("%s %d" % (k, v) for k, v in sorted(st_counts.items()))
          + " · progi %d/%d (%s)" % (TC.THRESHOLDS["t1"], TC.THRESHOLDS["t2"], TC.THRESHOLDS["status"]))
    if would:
        print("[triage] DRY alerty T2: " + ", ".join(sorted(would)))
    if supp:
        print("[triage] stlumione: " + ", ".join("%s(%s)" % (k, v) for k, v in list(supp.items())[:8]))
    if not args.dry:
        print("[triage] zapis: %s + %s" % (DB_PATH, LATEST))
    return 0


# ------------------------------------------------------------------ pomocnicze
def divergence_flag(token, tf, side):
    """Dywergencja RSI dla (token, tf, side) — CZYTANA z `ichimoku_rsi`.

    Karta t_41159f34 (DEDUP D1): triage NIE liczy dywergencji lokalnie.
    Jedyne zrodlo to `ichimoku_rsi` (`plan_log.rsi_div_kind` + kierunek
    z `near_side`/`signals.rsi_div_kind`). Dla LONG liczy sie dywergencja
    bycza (spadek traci impet), dla SHORT — niedzwiedzia.

    Zwraca (flaga: bool, missing: str|None). `missing` != None oznacza
    BRAK DANYCH z ichi-rsi — wtedy flaga=False i kandydat dostaje jawny
    marker `missing["divergence"] = "brak z ichi-rsi"`.
    """
    import triage_ingest as TI

    tf_s = str(tf or "").lower()
    side_s = str(side or "").upper()
    try:
        div_by_tf = TI.read_ichimoku_divergence()
    except Exception as e:
        print("[triage] divergence: ichi-rsi niedostepne (%s)" % e, file=sys.stderr)
        return False, "brak z ichi-rsi"
    dv = div_by_tf.get((str(token).upper(), tf_s))
    if dv is None:
        return False, "brak z ichi-rsi"
    if side_s == "LONG":
        return bool(dv.get("bycza")), None
    return bool(dv.get("niedzwiedzia")), None


def detect_regime_change(mkt, mkt_ctx0):
    """G4: skok breadth / crash BTC / ekstremum funding. Bez historii breadth
    w bazie na 1. przebieg -> tylko crash BTC liczony z biezacej swiecy."""
    if mkt.get("btc_chg24h") is not None and abs(mkt["btc_chg24h"]) >= 8:
        return "crash/rajd BTC %+.1f%%/24h" % mkt["btc_chg24h"]
    f = mkt.get("btc_funding")
    if f is not None and abs(f) >= 0.001:
        return "ekstremum funding BTC %+.4f%%" % (f * 100)
    return None


def corr_clusters(tokens, thr=0.8, min_n=4):
    """Klasteryzacja korelacji >0,8 na zwrotach 1d (greedy, past-only)."""
    rets = {}
    for t in tokens:
        a = TD.load_candles(t, "1d", limit=60)
        if a is None or len(a) < 30:
            continue
        r = np.diff(np.log(a[:, 4]))
        if len(r) >= 29:
            rets[t] = r[-29:]
    names = list(rets)
    clusters = {}
    cid = 0
    used = set()
    for i, t in enumerate(names):
        if t in used:
            continue
        grp = [t]
        for u in names[i + 1:]:
            if u in used or u in grp:
                continue
            rr = np.corrcoef(rets[t], rets[u])[0, 1]
            if np.isfinite(rr) and rr > thr:
                grp.append(u)
        if len(grp) >= min_n:
            for g in grp:
                clusters[g] = "C%d" % cid
                used.add(g)
            cid += 1
    return clusters


def load_stage_stats():
    """Trafnosc per etap (sekcja D) z tabeli stage_outcomes."""
    if not os.path.exists(DB_PATH):
        return {}
    try:
        con = sqlite3.connect("file:%s?mode=ro" % DB_PATH, uri=True)
        rows = con.execute("""SELECT stage, SUM(n), AVG(wr), AVG(med_net), AVG(pf)
                              FROM stage_outcomes GROUP BY stage""").fetchall()
        con.close()
    except Exception:
        return {}
    return {str(r[0]): {"n": int(r[1] or 0), "wr": float(r[2] or 0),
                        "med_net": float(r[3] or 0), "pf": float(r[4] or 0)} for r in rows}


def token_history(token, limit=5):
    """Ostatnie sygnaly tego tokenu z baz silnikow (z wynikiem)."""
    out = []
    spec = [("lilben", os.path.join(DATA_ROOT, "forward_lilben", "lb.sqlite")),
            ("v31", os.path.join(DATA_ROOT, "forward_v31", "v31.sqlite"))]
    for name, path in spec:
        if not os.path.exists(path):
            continue
        try:
            con = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
            cols = [r[1] for r in con.execute("PRAGMA table_info(positions)")]
            tf = "tf" if "tf" in cols else "'%s'" % ({"lilben": "2h", "v31": "1h"}.get(name, "?"))
            res = "exit_reason" if "exit_reason" in cols else "status"
            net = "net_pct" if "net_pct" in cols else "NULL"
            rows = con.execute(
                "SELECT opened_utc, side, %s, %s, %s FROM positions WHERE token=? ORDER BY entry_ms DESC LIMIT ?" % (tf, res, net),
                (token, limit)).fetchall()
            con.close()
        except Exception:
            continue
        for o, s, t, r, n in rows:
            out.append({"utc": o or "", "side": s, "tf": t, "result": r,
                        "net": n, "engine": name})
    out.sort(key=lambda x: x["utc"], reverse=True)
    return out[:limit]


def write_distribution(con, results, now_ts, utc):
    """KROK 5 (dane): rozklad score_q -> T1/T2 na realnych sygnalach."""
    scores = sorted(r["score_q"] for r in results)
    n = len(scores)

    def pct(p):
        if not scores:
            return None
        k = max(0, min(n - 1, int(round(p / 100.0 * (n - 1)))))
        return scores[k]

    dist = {
        "ts": now_ts, "utc": utc, "n": n,
        "t1_pct": round(100.0 * sum(1 for s in scores if s >= TC.THRESHOLDS["t1"]) / n, 1) if n else 0,
        "t2_pct": round(100.0 * sum(1 for s in scores if s >= TC.THRESHOLDS["t2"]) / n, 1) if n else 0,
        "p10": pct(10), "p25": pct(25), "p50": pct(50), "p75": pct(75), "p90": pct(90),
        "p92": pct(92), "p99": pct(99),
        "max": scores[-1] if scores else None,
        "thresholds": {"t1": TC.THRESHOLDS["t1"], "t2": TC.THRESHOLDS["t2"],
                       "status": TC.THRESHOLDS["status"]},
        "by_component_avg": {},
    }
    if n:
        # v2: rozklad rr_entry / rr_close + stan setupu (do raportu i kroku 5)
        def _dist(vals):
            v = sorted(x for x in vals if x is not None)
            if not v:
                return {"n": 0, "p10": None, "p50": None, "p90": None}
            def q(p):
                k = max(0, min(len(v) - 1, int(round(p / 100.0 * (len(v) - 1)))))
                return v[k]
            return {"n": len(v), "p10": q(10), "p50": q(50), "p90": q(90), "max": v[-1]}

        dist["rr_entry"] = _dist([r.get("rr_entry") for r in results])
        dist["rr_close"] = _dist([r.get("rr_close") for r in results])
        dist["rr_entry"]["n_none"] = sum(1 for r in results if r.get("rr_entry") is None)
        dist["rr_entry"]["n_capped"] = sum(1 for r in results if r.get("rr_capped"))
        by_state = {}
        for r in results:
            k = r.get("setup_state") or "brak"
            by_state[k] = by_state.get(k, 0) + 1
        dist["by_setup_state"] = by_state
        by_basis = {}
        for r in results:
            k = r.get("score_basis") or "brak"
            by_basis[k] = by_basis.get(k, 0) + 1
        dist["by_score_basis"] = by_basis
        dist["by_geometry"] = {}
        for r in results:
            g = r["components"]["geometry"]
            dist["by_geometry"][str(g)] = dist["by_geometry"].get(str(g), 0) + 1
        for k in ("structure", "layers", "extreme", "tf", "geometry", "context"):
            dist["by_component_avg"][k] = round(sum(r["components"][k] for r in results) / n, 2)
        dist["by_tf"] = {}
        for r in results:
            d = dist["by_tf"].setdefault(r["tf"], {"n": 0, "t2": 0, "t1": 0, "avg": 0})
            d["n"] += 1
            d["avg"] += r["score_q"]
            if r["tier"] == "T2":
                d["t2"] += 1
            elif r["tier"] == "T1":
                d["t1"] += 1
        for k, d in dist["by_tf"].items():
            d["avg"] = round(d["avg"] / d["n"], 1)
    hist_path = os.path.join(TRIAGE_DIR, "distribution_history.jsonl")
    with open(hist_path, "a") as f:
        f.write(json.dumps(dist, ensure_ascii=False) + "\n")
    with open(DIST, "w") as f:
        json.dump(dist, f, ensure_ascii=False)


if __name__ == "__main__":
    sys.exit(main())
