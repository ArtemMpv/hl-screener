#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_triage.py — v2: pomiar kalibracyjny na historii silnikow.

Bierze ZAMKNIETE pozycje z zywych silnikow (v31: TF 1h, lilben: TF 2h),
odtwarza dla kazdego wejscia aparat Billa (lb_context) i liczy score_q/tier
DOKLADNIE ta sama funkcja co produkcja (triage_core). Wynik:
  - tabela stage_outcomes      (trafnosc per etap, sekcja D drill-downu)
  - tabela backfill_calibration (WR / mediana / PF per tier)
  - <DATA_DIR>/triage/calibration.json (raport)

v2 (26.11.2026, SPEC §2a + karta t_964701a7 KROK 3):
  - wejscie bez zmian: aparat wolany z `entry = p["entry"]` (cena fillu silnika),
    czyli zgodnie z nowa definicja "RR od wejscia triggera";
  - `rr_entry` = |tp1 - entry| / |entry - sl| z warunkami v2 (geom_ok wzgledem
    entry, risk >= 0,25xATR, RR <= 20 inaczej None + rr_capped);
  - `rr_close` = to samo z `entry = close` tej swiecy (tylko obserwacyjnie);
  - zmienia sie PUNKTACJA geometrii (stopniowana), PROGI (50/55) i G1;
  - nowe kolumny `formula` ('v1_close' dla starych wierszy, 'v2_entry' dla nowych)
    — NIC NIE NADPISUJEMY, porownanie przed/po jest celem pomiaru;
  - do raportu: liczba KLASTRÓW obok kazdego N (klaster = token + doba wejscia),
    podzial H1/H2 po medianie entry_ms, srednie skladniki per tier, rozklad
    rr_entry/rr_close per tier.

Silniki sa tylko CZYTANE (mode=ro).
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sqlite3
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import triage_core as TC
import triage_data as TD

sys.path.insert(0, os.path.join(ROOT_DIR, "research", "lil_ben", "pb"))
import lb_context as LB

TRIAGE_DIR = os.environ.get("TRIAGE_DIR", os.path.join(DATA_ROOT, "triage"))
DB_PATH = os.path.join(TRIAGE_DIR, "triage.sqlite")
OUT = os.path.join(TRIAGE_DIR, "calibration.json")
WINDOW = 800   # barow wstecz podawanych do lb_context
FEE = 0.00045
RR_CAP = 20.0
RISK_MIN_ATR = 0.25
FORMULA = "v2_entry"
FORMULA_OLD = "v1_close"

_cache = {}


def candles(token, tf):
    key = (token, tf)
    if key not in _cache:
        a = TD.candles_for_tf(token, tf)
        _cache[key] = a
    return _cache[key]


def idx_at(a, ms):
    if a is None or len(a) == 0:
        return None
    ts = a[:, 0]
    j = int(np.searchsorted(ts, ms, side="right") - 1)
    return j if j >= 0 else None


def daily_bias(token, ms):
    a = candles(token, "1d")
    j = idx_at(a, ms)
    if j is None or j < 210:
        return None
    e = TD.ema(a[:j + 1, 4], 200)
    return bool(a[j, 4] > e[-1])


def daily_chg(token, ms):
    a = candles(token, "1d")
    j = idx_at(a, ms)
    if j is None or j < 1:
        return None
    return float((a[j, 4] - a[j - 1, 4]) / a[j - 1, 4] * 100.0)


def load_positions():
    """(source, token, side, tf, entry_ms, entry, sl, tp1, net_pct, atr_db)"""
    out = []
    specs = [("v31", os.path.join(DATA_ROOT, "forward_v31", "v31.sqlite"), "1h"),
             ("lilben", os.path.join(DATA_ROOT, "forward_lilben", "lb.sqlite"), "2h")]
    for name, path, tf in specs:
        if not os.path.exists(path):
            continue
        con = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
        cols = [r[1] for r in con.execute("PRAGMA table_info(positions)")]
        atr_col = "atr" if "atr" in cols else "NULL"
        rows = con.execute(
            "SELECT token, side, entry_ms, entry_price, sl, tp1, net_pct, %s FROM positions "
            "WHERE status='closed' AND net_pct IS NOT NULL ORDER BY entry_ms" % atr_col).fetchall()
        con.close()
        for tok, side, ms, en, sl, tp1, net, atr_db in rows:
            if not tok or ms is None or en is None:
                continue
            out.append({"source": name, "token": tok, "side": side, "tf": tf,
                        "ms": int(ms), "entry": float(en),
                        "sl": float(sl) if sl is not None else None,
                        "tp1": float(tp1) if tp1 is not None else None,
                        "net": float(net), "atr_db": atr_db})
    return out


def measures_for(ctx, stage, side, tf, i, a, pct, htf):
    lg = side == "LONG"
    ms = [{"family": "structure", "name": "etap %d" % stage, "aligned": stage >= 3}]
    ms.append({"family": "htf", "name": "1d EMA200", "aligned": (htf is True and lg) or (htf is False and not lg)})
    mom = pct is not None and ((pct <= 5 and lg) or (pct >= 95 and not lg))
    ms.append({"family": "momentum", "name": "rsi pct", "aligned": bool(mom)})
    vr = None
    if i >= 21:
        avg = float(np.mean(a[i - 20:i, 5]))
        vr = float(a[i, 5]) / avg if avg > 0 else None
    ms.append({"family": "volume", "name": "vol", "aligned": bool(vr and vr >= 1.3)})
    ms.append({"family": "positioning", "name": "funding/OI", "aligned": False})
    return ms


# ------------------------------------------------------------------ statystyki
def pctl(vals, p):
    v = sorted(x for x in vals if x is not None)
    if not v:
        return None
    k = max(0, min(len(v) - 1, int(round(p / 100.0 * (len(v) - 1)))))
    return v[k]


def clusters_n(sub):
    """Klaster = token + doba wejscia; jedna obserwacja, nie wiersz."""
    keys = set()
    for r in sub:
        day = int(r["ms"] // 86400000)
        keys.add((r["token"], day))
    return len(keys)


def stats(sub):
    nets = [r["net"] for r in sub]
    if not nets:
        return None
    w = [x for x in nets if x > 0]
    l = [x for x in nets if x <= 0]
    pf = (sum(w) / abs(sum(l))) if l and sum(l) != 0 else None
    return {"n": len(nets), "clusters": clusters_n(sub),
            "wr": round(100.0 * len(w) / len(nets), 1),
            "med_net": round(float(np.median(nets)), 3),
            "pf": round(pf, 3) if pf is not None else None}


def components_avg(sub):
    """Srednie skladniki per tier (klucze jak w score_q: c_*)."""
    if not sub:
        return {}
    out = {}
    for short, name in (("structure", "c_structure"), ("layers", "c_layers"),
                        ("extreme", "c_extreme"), ("tf", "c_tf"),
                        ("geometry", "c_geometry"), ("context", "c_context")):
        out[name] = round(float(np.mean([r["components"][short] for r in sub])), 2)
    return out


def rr_dist(sub, field):
    vals = [r.get(field) for r in sub]
    ok = [v for v in vals if v is not None]
    return {"n": len(ok), "p10": pctl(ok, 10), "p50": pctl(ok, 50), "p90": pctl(ok, 90),
            "n_none": len(vals) - len(ok), "n_capped": sum(1 for r in sub if r.get("rr_capped"))}


def main():
    os.makedirs(TRIAGE_DIR, exist_ok=True)
    pos = load_positions()
    print("[backfill] pozycji: %d" % len(pos))
    rows = []
    for k, p in enumerate(pos, 1):
        a = candles(p["token"], p["tf"])
        if a is None or len(a) < 80:
            continue
        i = idx_at(a, p["ms"])
        if i is None or i < 41:
            continue
        lo = max(0, i - WINDOW + 1)
        win = a[lo:i + 1]
        ctx = LB.lb_context(win, len(win) - 1, p["side"], entry=p["entry"])
        if ctx is None or ctx.get("lb_disqualifier") == "brak_danych":
            continue
        stage = TC.stage_of(ctx)
        at = ctx.get("atr")
        sl_atr = abs(p["entry"] - p["sl"]) / at if (p["sl"] is not None and at) else None

        # --- v2: rr_entry (wejscie = cena fillu) i rr_close (obserwacyjnie)
        rr_entry = None
        rr_capped = 0
        if p["tp1"] is not None and p["sl"] is not None and at:
            risk = abs(p["entry"] - p["sl"])
            reward = abs(p["tp1"] - p["entry"])
            # geom_ok WZGLEDEM wejscia i wlasnych SL/TP pozycji (SPEC §2a.1):
            # SL i TP musza lezec po przeciwnych stronach ceny fillu silnika.
            lg = str(p["side"]).upper() == "LONG"
            geom_ok = (p["sl"] < p["entry"] < p["tp1"]) if lg else (p["tp1"] < p["entry"] < p["sl"])
            if risk > 0 and geom_ok and risk >= RISK_MIN_ATR * at:
                raw = reward / risk
                if raw <= RR_CAP:
                    rr_entry = raw
                else:
                    rr_capped = 1
        ctx_close = LB.lb_context(win, len(win) - 1, p["side"], entry=float(win[-1, 4]))
        rr_close = (ctx_close or {}).get("rr_structural")
        stage_current = TC.stage_of(ctx_close) if ctx_close else stage

        j = i - lo
        rsi = TD.rsi_wilder(win)
        pct = TD.pctile_rank(rsi[max(0, j - 500):j + 1], rsi[j])
        htf = daily_bias(p["token"], p["ms"])
        btc_htf = daily_bias("BTC", p["ms"])
        btc_chg = daily_chg("BTC", p["ms"])
        mkt = TC.context_score(None, None, btc_htf, btc_chg, 0.0, None, 0.0, side=p["side"])
        sig = {"stage_at_trigger": stage, "stage_current": stage_current,
               "setup_state": "FILLED", "score_basis": "trigger",
               "side": p["side"], "tf": p["tf"],
               "measures": measures_for(ctx, stage, p["side"], p["tf"], j, win, pct, htf),
               "rsi_pctile": pct, "divergence": False,
               "rr_entry": rr_entry, "rr_close": rr_close, "sl_atr": sl_atr,
               "zone_width_atr": ctx.get("zone_width_atr")}
        tri = TC.triage(sig, mkt)
        rows.append({**p, "stage": stage, "stage_current": stage_current,
                     "score_q": tri["score_q"], "tier": tri["tier"],
                     "layers_n": tri["layers_n"], "beta_only": tri["beta_only"],
                     "triggers": tri["triggers"],
                     "rr_entry": rr_entry, "rr_close": rr_close, "rr_capped": rr_capped,
                     "sl_atr": sl_atr, "components": tri["components"]})
        if k % 250 == 0:
            print("[backfill] %d/%d" % (k, len(pos)))

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    by_stage = {}
    for r in rows:
        by_stage.setdefault(r["stage"], []).append(r)
    stage_out = {str(s): stats(v) for s, v in sorted(by_stage.items())}
    by_tier = {}
    for r in rows:
        by_tier.setdefault(r["tier"], []).append(r)

    # --- H1/H2 po medianie daty wejscia (regime split, bramka B3)
    ms_sorted = sorted(r["ms"] for r in rows)
    med_ms = int(np.median(ms_sorted)) if ms_sorted else None
    halves = {}
    if med_ms:
        halves = {"median_entry_utc": datetime.fromtimestamp(med_ms / 1000.0, timezone.utc)
                  .strftime("%Y-%m-%dT%H:%M:%SZ")}
        for name, sel in (("H1", lambda r: r["ms"] <= med_ms), ("H2", lambda r: r["ms"] > med_ms)):
            halves[name] = {}
            for t in sorted(by_tier):
                sub = [r for r in by_tier[t] if sel(r)]
                st = stats(sub)
                if st:
                    halves[name][t] = st

    tier_out = {}
    for t, v in sorted(by_tier.items()):
        st = stats(v) or {}
        st["avg_score"] = round(float(np.mean([r["score_q"] for r in v])), 1)
        st["components"] = components_avg(v)
        st["rr_entry"] = rr_dist(v, "rr_entry")
        st["rr_close"] = rr_dist(v, "rr_close")
        tier_out[t] = st

    # --- DB: nowe kolumny formula, NIC NIE NADPISUJEMY (v1 zostaje)
    con = sqlite3.connect(DB_PATH)
    con.executescript("""
    CREATE TABLE IF NOT EXISTS stage_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, tf TEXT, stage INTEGER,
      n INTEGER, wr REAL, med_net REAL, pf REAL, built_utc TEXT);
    CREATE TABLE IF NOT EXISTS backfill_calibration (
      id INTEGER PRIMARY KEY AUTOINCREMENT, tier TEXT, n INTEGER, wr REAL,
      med_net REAL, pf REAL, avg_score REAL, built_utc TEXT);
    """)
    for tbl in ("stage_outcomes", "backfill_calibration"):
        cols = [r[1] for r in con.execute("PRAGMA table_info(%s)" % tbl)]
        if "formula" not in cols:
            con.execute("ALTER TABLE %s ADD COLUMN formula TEXT" % tbl)
        if "clusters" not in cols:
            con.execute("ALTER TABLE %s ADD COLUMN clusters INTEGER" % tbl)
        con.execute("UPDATE %s SET formula=? WHERE formula IS NULL" % tbl, (FORMULA_OLD,))

    for s, st in stage_out.items():
        if st:
            con.execute("INSERT INTO stage_outcomes "
                        "(source, tf, stage, n, wr, med_net, pf, built_utc, formula, clusters) "
                        "VALUES ('v31+lilben','1h+2h',?,?,?,?,?,?,?,?)",
                        (int(s), st["n"], st["wr"], st["med_net"], st["pf"], now,
                         FORMULA, st["clusters"]))
    for t, st in tier_out.items():
        con.execute("INSERT INTO backfill_calibration "
                    "(tier, n, wr, med_net, pf, avg_score, built_utc, formula, clusters) "
                    "VALUES (?,?,?,?,?,?,?,?,?)",
                    (t, st["n"], st["wr"], st["med_net"], st["pf"], st["avg_score"], now,
                     FORMULA, st["clusters"]))
    con.commit()
    con.close()

    out = {"built_utc": now, "formula": FORMULA, "positions": len(pos), "scored": len(rows),
           "clusters_total": clusters_n(rows),
           "thresholds": {"t1": TC.THRESHOLDS["t1"], "t2": TC.THRESHOLDS["t2"],
                          "status": TC.THRESHOLDS["status"]},
           "stage_stats": stage_out, "tier_stats": tier_out, "halves": halves,
           "population": {"sources": ["v31 (1h, wypelnione)", "lilben (2h, wypelnione)"],
                          "note": "backfill pokrywa WYLACZNIE wypelnione pozycje 1h/2h — "
                                  "populacja 1d/4h (ta, ktora bramkuje T2) mierzona osobno "
                                  "przez replay_t2.py (KROK 4)"},
           "note": "kontekst rynkowy przyblizony (brak historycznego breadth/funding per token); "
                   "klaster = token + doba wejscia; H1/H2 po medianie entry_ms"}
    with open(OUT, "w") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
