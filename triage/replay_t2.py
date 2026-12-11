#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""replay_t2.py — KROK 4 karty t_964701a7: pomiar populacji, ktora bramkuje T2.

Backfill v1/v2 pokrywa WYLACZNIE wypelnione pozycje silnikow 1h/2h. Na zywym
uniwersum 45/179 sygnalow to 1d, a T2 jest bramkowane na 1d/4h — czyli na
populacji, ktorej nikt nie zmierzyl. Ten skrypt ja mierzy.

Zasady (SPEC §2a + karta, KROK 4):
  1. skan struktury na 4h i 1d, cale uniwersum perpow, min. 180 dni historii,
  2. dla kazdego bara, na ktorym powstaje setup (stage >= 3, strefa swieza)
     wejscie = LIMIT na `prox` (setup PENDING_RETEST),
  3. fill tylko gdy cena DOTKNIE prox w ciagu MAX_WAIT barow, inaczej MISSED
     (nie liczy sie do WR),
  4. wyjscie przez `lb_context.bill_exit` (SL za distalem + 0,3xATR, TP1 50%
     @1,5R -> BE, TP2 external swing, bez gilotyny czasowej),
  5. koszt: fee 0,045% na strone (round trip 0,09%) — jak w backfillu v1,
  6. score_q liczone w MOMENCIE fillu, z `stage_at_trigger` i `rr_entry`.

Raport: WR / PF / mediana netto per koszyk score_q (<40/40-50/50-60/60-70/>=70),
per etap, per TF, plus liczba KLASTRÓW i podzial H1/H2.

Uniwersum i swiece sa tylko CZYTANE. Zero zmian w silnikach.
Uzycie:  python3 replay_t2.py [--tf 4h,1d] [--days 180] [--limit N] [--workers 4]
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

sys.path.insert(0, os.path.join(ROOT_DIR, "research", "lil_ben", "pb"))
import lb_context as LB

TRIAGE_DIR = os.environ.get("TRIAGE_DIR", os.path.join(DATA_ROOT, "triage"))
DB_PATH = os.path.join(TRIAGE_DIR, "triage.sqlite")
OUT = os.path.join(TRIAGE_DIR, "replay_t2.json")
FEE_SIDE = 0.00045          # HL taker 0,045% — na strone
MAX_WAIT = 10               # barow na dotkniecie prox (inaczej MISSED)
WINDOW = 400                # okno podawane do lb_context (BOS 60 + TP 20 + bufor)
RR_CAP = 20.0
RISK_MIN_ATR = 0.25
TF_BARS_PER_DAY = {"4h": 6, "1d": 1}
BUCKETS = ((-1e9, 40, "<40"), (40, 50, "40-50"), (50, 60, "50-60"),
           (60, 70, "60-70"), (70, 1e9, ">=70"))


def candles(token, tf):
    return TD.candles_for_tf(token, tf)


def daily_bias_at(a1d, ms):
    if a1d is None or len(a1d) < 210:
        return None
    j = int(np.searchsorted(a1d[:, 0], ms, side="right") - 1)
    if j < 210:
        return None
    e = TD.ema(a1d[:j + 1, 4], 200)
    return bool(a1d[j, 4] > e[-1])


def measures_for(a, i, side, stage, pct, htf):
    lg = side == "LONG"
    ms = [{"family": "structure", "name": "etap %d" % stage, "aligned": stage >= 3}]
    ms.append({"family": "htf", "name": "1d EMA200",
               "aligned": (htf is True and lg) or (htf is False and not lg)})
    mom = pct is not None and ((pct <= 5 and lg) or (pct >= 95 and not lg))
    ms.append({"family": "momentum", "name": "rsi pct", "aligned": bool(mom)})
    vr = None
    if i >= 21:
        avg = float(np.mean(a[i - 20:i, 5]))
        vr = float(a[i, 5]) / avg if avg > 0 else None
    ms.append({"family": "volume", "name": "vol", "aligned": bool(vr and vr >= 1.3)})
    ms.append({"family": "positioning", "name": "funding/OI", "aligned": False})
    return ms


def setup_pending(a, bos_i, i, side, prox, distal):
    """Czy na barze `i` setup jest PENDING_RETEST (v2 §2a.2) — warunek wejscia w repleyu.

    Wymagane: prox jeszcze NIETKNIETY od BOS i zadna zamknieta swieca nie zamknela
    sie poza distalem. Bez tego limit staje sie "wejściem w strefe, ktora juz
    zjedzona" i daje natychmiastowy SL (adverse selection).
    """
    lg = side == "LONG"
    for j in range(int(bos_i) + 1, i + 1):
        if (a[j, 3] <= prox) if lg else (a[j, 2] >= prox):
            return False                     # prox juz dotkniety
        if (a[j, 4] <= distal) if lg else (a[j, 4] >= distal):
            return False                     # strefa zjedzona (close poza distalem)
    return True


def replay_token_tf(token, tf, days, log=None):
    """Zwraca (trades, missed) dla jednego tokenu i TF."""
    a = candles(token, tf)
    if a is None or len(a) < 120:
        return [], 0
    a1d = TD.load_candles(token, "1d")
    btc1d = TD.load_candles("BTC", "1d")
    at = TD.atr14(a)
    rsi = TD.rsi_wilder(a)
    n = len(a)
    bars_wanted = int(days * TF_BARS_PER_DAY.get(tf, 1))
    start = max(41, n - bars_wanted)
    trades, missed = [], 0
    seen = set()          # (side, prox, distal) — jedna ocena na strefe
    busy_until = -1       # jedna pozycja na token/TF naraz (jak w silnikach)
    for i in range(start, n - 1):
        if i <= busy_until:
            continue      # trwa pozycja z poprzedniego setupu — nie nakladamy trade'ow
        lo = max(0, i - WINDOW + 1)
        w = a[lo:i + 1]
        atw = at[lo:i + 1]
        for side in ("LONG", "SHORT"):
            ctx = LB.lb_context(w, len(w) - 1, side, entry=float(a[i, 4]), atr=atw)
            if ctx is None or ctx.get("lb_disqualifier") == "brak_danych":
                continue
            if not ctx.get("zone_fresh") or not ctx.get("has_bos"):
                continue
            stage = TC.stage_of(ctx)
            if stage < 3:
                continue
            bos_i = ctx.get("i0")
            if bos_i is None:
                continue
            g_bos = lo + int(bos_i)              # indeks GLOBALNY (diagnostyka)
            key = (side, round(float(ctx.get("prox")), 10), round(float(ctx.get("distal")), 10))
            if key in seen:
                continue                          # ta sama strefa (prox/distal) oceniana raz
            seen.add(key)
            prox, distal = ctx.get("prox"), ctx.get("distal")
            sl, tp = ctx.get("sl_structural"), ctx.get("tp_structural")
            if prox is None or distal is None or sl is None or tp is None:
                continue
            lg = side == "LONG"
            prox = float(prox)
            distal = float(distal)
            l_bos = int(bos_i)
            if not setup_pending(w, l_bos, len(w) - 1, side, prox, distal):
                continue                          # nie ma czego czekac: setup nie jest PENDING
            atr_i = ctx.get("atr")
            # --- aparat z entry = prox (wejscie triggera, v2 §2a.1)
            ctx_e = LB.lb_context(w, len(w) - 1, side, entry=prox, atr=atw)
            risk = abs(prox - float(sl))
            reward = abs(float(tp) - prox)
            geom_ok = bool((ctx_e or {}).get("geom_ok"))
            rr_entry = None
            capped = 0
            if geom_ok and risk > 0 and atr_i and risk >= RISK_MIN_ATR * atr_i:
                raw = reward / risk
                if raw <= RR_CAP:
                    rr_entry = raw
                else:
                    capped = 1
                    continue                      # strefa zdegenerowana = nie ma trade'u
            else:
                continue
            # --- fill: limit na prox w ciagu MAX_WAIT barow
            fill = None
            for j in range(i + 1, min(i + 1 + MAX_WAIT, n)):
                if (a[j, 3] <= prox) if lg else (a[j, 2] >= prox):
                    fill = j
                    break
            if fill is None:
                missed += 1
                continue
            # --- wyjscie aparatem Billa (ctx z bara setupu, entry=prox, bez lookaheadu)
            ex = LB.bill_exit(a, fill, side, prox, ctx_e,
                              max_hold=n - 1 - fill, fees=False)
            if ex is None:
                continue
            busy_until = fill + int(ex["bars"])   # od fillu do wyjscia jestesmy w pozycji
            net = float(ex["gross"]) - 2.0 * FEE_SIDE
            # --- score_q w momencie fillu
            ctx_fill = LB.lb_context(a[max(0, fill - WINDOW + 1):fill + 1],
                                     min(fill, WINDOW - 1), side, entry=prox,
                                     atr=at[max(0, fill - WINDOW + 1):fill + 1])
            stage_at_trigger = TC.stage_of(ctx_fill) if ctx_fill else stage
            pct = TD.pctile_rank(rsi[max(0, fill - 500):fill + 1], rsi[fill])
            htf = daily_bias_at(a1d, float(a[fill, 0]))
            btc = btc1d
            btc_htf = daily_bias_at(btc, float(a[fill, 0]))
            btc_chg = None
            if btc is not None:
                jb = int(np.searchsorted(btc[:, 0], float(a[fill, 0]), side="right") - 1)
                if jb >= 1:
                    btc_chg = float((btc[jb, 4] - btc[jb - 1, 4]) / btc[jb - 1, 4] * 100.0)
            mkt = TC.context_score(None, None, btc_htf, btc_chg, 0.0, None, 0.0, side=side)
            sig = {"stage_at_trigger": stage_at_trigger, "stage_current": stage,
                   "setup_state": "FILLED", "score_basis": "trigger",
                   "side": side, "tf": tf,
                   "measures": measures_for(a, fill, side, stage_at_trigger, pct, htf),
                   "rsi_pctile": pct, "divergence": False,
                   "rr_entry": rr_entry, "rr_close": ctx.get("rr_structural"),
                   "sl_atr": (risk / atr_i) if atr_i else None,
                   "zone_width_atr": ctx.get("zone_width_atr")}
            tri = TC.triage(sig, mkt)
            trades.append({
                "token": token, "tf": tf, "side": side,
                "setup_ms": int(a[i, 0]), "fill_ms": int(a[fill, 0]),
                "day": int(a[fill, 0] // 86400000),
                "entry": prox, "sl": float(sl), "tp": float(tp),
                "rr_entry": rr_entry, "rr_close": ctx.get("rr_structural"),
                "stage_setup": stage, "stage_at_trigger": stage_at_trigger,
                "score_q": tri["score_q"], "tier": tri["tier"],
                "components": tri["components"],
                "layers_n": tri["layers_n"], "triggers": tri["triggers"],
                "net": net, "gross": float(ex["gross"]),
                "reason": ex["reason"], "bars": int(ex["bars"]),
                "open_at_end": ex["reason"].startswith("MAX_HOLD"),
            })
    return trades, missed


def bucket_of(score):
    for lo, hi, name in BUCKETS:
        if lo <= score < hi:
            return name
    return ">=70"


def pctl(vals, p):
    v = sorted(x for x in vals if x is not None)
    if not v:
        return None
    k = max(0, min(len(v) - 1, int(round(p / 100.0 * (len(v) - 1)))))
    return v[k]


def clusters_n(sub):
    return len({(r["token"], r["day"]) for r in sub})


def stats(sub):
    closed = [r for r in sub if not r["open_at_end"]]
    nets = [r["net"] for r in closed]
    if not nets:
        return {"n": 0, "clusters": clusters_n(sub), "wr": None, "pf": None, "med_net": None,
                "n_closed": 0, "n_open": len(sub)}
    w = [x for x in nets if x > 0]
    l = [x for x in nets if x <= 0]
    pf = (sum(w) / abs(sum(l))) if l and sum(l) != 0 else None
    return {"n": len(sub), "clusters": clusters_n(sub), "n_closed": len(closed),
            "n_open": len(sub) - len(closed),
            "wr": round(100.0 * len(w) / len(nets), 1),
            "pf": round(pf, 3) if pf is not None else None,
            "med_net": round(float(np.median(nets)), 5),
            "avg_net": round(float(np.mean(nets)), 5)}


def worker(args):
    token, tf, days = args
    try:
        t, m = replay_token_tf(token, tf, days)
        return token, tf, t, m, None
    except Exception as e:  # pragma: no cover
        return token, tf, [], 0, repr(e)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tf", default="4h,1d")
    ap.add_argument("--days", type=int, default=180)
    ap.add_argument("--limit", type=int, default=0, help="tylko N tokenow (test)")
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()

    t0 = time.time()
    toks = TD.universe()
    if args.limit:
        toks = toks[:args.limit]
    tfs = [x.strip() for x in args.tf.split(",") if x.strip()]
    jobs = [(t, tf, args.days) for tf in tfs for t in toks]
    print("[replay] tokenow %d · TF %s · dni %d · zadan %d" % (len(toks), tfs, args.days, len(jobs)))

    trades, missed_total, errors = [], 0, []
    if args.workers > 1:
        import multiprocessing as mp
        with mp.Pool(args.workers) as pool:
            for k, (tok, tf, tr, m, err) in enumerate(pool.imap_unordered(worker, jobs), 1):
                trades.extend(tr)
                missed_total += m
                if err:
                    errors.append((tok, tf, err))
                if k % 25 == 0:
                    print("[replay] %d/%d zadan · tradow %d · missed %d · %.0fs"
                          % (k, len(jobs), len(trades), missed_total, time.time() - t0))
    else:
        for k, job in enumerate(jobs, 1):
            tok, tf, tr, m, err = worker(job)
            trades.extend(tr)
            missed_total += m
            if err:
                errors.append((tok, tf, err))
            if k % 25 == 0:
                print("[replay] %d/%d · tradow %d · missed %d · %.0fs"
                      % (k, len(jobs), len(trades), missed_total, time.time() - t0))

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # --- pokrycie historii
    cover = {}
    for tf in tfs:
        ls = []
        for t in toks:
            c = candles(t, tf)
            if c is not None and len(c):
                ls.append(len(c))
        days = [x / TF_BARS_PER_DAY.get(tf, 1) for x in ls]
        cover[tf] = {"tokens": len(ls),
                     "bars_min": min(ls) if ls else None,
                     "bars_med": int(np.median(ls)) if ls else None,
                     "bars_max": max(ls) if ls else None,
                     "days_min": round(min(days), 0) if days else None,
                     "days_med": round(float(np.median(days)), 0) if days else None,
                     "tokens_below_180d": sum(1 for d in days if d < 180)}

    # --- H1/H2 po medianie fill_ms
    fills = sorted(r["fill_ms"] for r in trades)
    med_fill = int(np.median(fills)) if fills else None
    halves = {}
    if med_fill:
        for name, sel in (("H1", lambda r: r["fill_ms"] <= med_fill),
                          ("H2", lambda r: r["fill_ms"] > med_fill)):
            halves[name] = {
                "buckets": {b: stats([r for r in trades if sel(r) and bucket_of(r["score_q"]) == b])
                            for _, _, b in BUCKETS},
                "stages": {str(s): stats([r for r in trades if sel(r) and r["stage_at_trigger"] == s])
                           for s in (3, 4, 5, 6)},
            }

    buckets = {b: stats([r for r in trades if bucket_of(r["score_q"]) == b]) for _, _, b in BUCKETS}
    stages = {str(s): stats([r for r in trades if r["stage_at_trigger"] == s]) for s in (3, 4, 5, 6)}
    by_tf = {tf: stats([r for r in trades if r["tf"] == tf]) for tf in tfs}
    by_side = {sd: stats([r for r in trades if r["side"] == sd]) for sd in ("LONG", "SHORT")}

    # --- monotonicznosc (bramka B2/B3)
    names = [b for _, _, b in BUCKETS]
    wrs = [buckets[n]["wr"] for n in names]
    mono_strict = (all(wrs[i] <= wrs[i + 1] for i in range(len(wrs) - 1))
                   if all(w is not None for w in wrs) else None)
    used = [n for n in names if (buckets[n]["n"] or 0) >= 30]
    wrs_used = [buckets[n]["wr"] for n in used]
    mono = (all(wrs_used[i] <= wrs_used[i + 1] for i in range(len(wrs_used) - 1))
            if len(used) >= 3 else None)
    t2_vs_t1 = None
    if buckets["50-60"]["wr"] is not None and buckets["40-50"]["wr"] is not None:
        t2_vs_t1 = round(buckets["50-60"]["wr"] - buckets["40-50"]["wr"], 1)

    summary = {
        "built_utc": now, "population": "1d+4h, cale uniwersum, limit na prox",
        "days": args.days, "universe_n": len(toks), "tfs": tfs,
        "trades": len(trades), "missed": missed_total,
        "clusters_total": clusters_n(trades),
        "errors": errors[:20],
        "coverage": cover,
        "median_fill_utc": (datetime.fromtimestamp(med_fill / 1000.0, timezone.utc)
                            .strftime("%Y-%m-%dT%H:%M:%SZ") if med_fill else None),
        "buckets": buckets, "stages": stages, "by_tf": by_tf, "by_side": by_side,
        "halves": halves,
        "rr_entry": {"p10": pctl([r["rr_entry"] for r in trades], 10),
                     "p50": pctl([r["rr_entry"] for r in trades], 50),
                     "p90": pctl([r["rr_entry"] for r in trades], 90)},
        "score_q": {"p50": pctl([r["score_q"] for r in trades], 50),
                    "p75": pctl([r["score_q"] for r in trades], 75),
                    "p92": pctl([r["score_q"] for r in trades], 92)},
        "monotonic_buckets": mono, "monotonic_buckets_strict": mono_strict,
        "buckets_n30": used, "t2_minus_t1_pp": t2_vs_t1,
        "fee_note": "net = gross - 2 x 0,045%% (fee na strone); bill_exit z fees=False",
    }

    # --- DB: per-trade + summary (nowe tabele, nic nie nadpisujemy poza raportem)
    con = sqlite3.connect(DB_PATH)
    con.executescript("""
    CREATE TABLE IF NOT EXISTS replay_t2_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT, formula TEXT, token TEXT, tf TEXT, side TEXT,
      setup_ms INTEGER, fill_ms INTEGER, day INTEGER, entry REAL, sl REAL, tp REAL,
      rr_entry REAL, rr_close REAL, stage_setup INTEGER, stage_at_trigger INTEGER,
      score_q INTEGER, tier TEXT, layers_n INTEGER, net REAL, gross REAL,
      reason TEXT, bars INTEGER, open_at_end INTEGER, built_utc TEXT);
    CREATE TABLE IF NOT EXISTS replay_t2_summary (
      id INTEGER PRIMARY KEY AUTOINCREMENT, formula TEXT, bucket TEXT, dim TEXT, key TEXT,
      n INTEGER, clusters INTEGER, wr REAL, pf REAL, med_net REAL, built_utc TEXT);
    """)
    con.execute("DELETE FROM replay_t2_trades WHERE formula='v2_entry'")
    con.execute("DELETE FROM replay_t2_summary WHERE formula='v2_entry'")
    for r in trades:
        con.execute("INSERT INTO replay_t2_trades (formula, token, tf, side, setup_ms, fill_ms, day,"
                    " entry, sl, tp, rr_entry, rr_close, stage_setup, stage_at_trigger, score_q, tier,"
                    " layers_n, net, gross, reason, bars, open_at_end, built_utc)"
                    " VALUES ('v2_entry',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (r["token"], r["tf"], r["side"], r["setup_ms"], r["fill_ms"], r["day"],
                     r["entry"], r["sl"], r["tp"], r["rr_entry"], r["rr_close"],
                     r["stage_setup"], r["stage_at_trigger"], r["score_q"], r["tier"],
                     r["layers_n"], r["net"], r["gross"], r["reason"], r["bars"],
                     1 if r["open_at_end"] else 0, now))
    for dim, table in (("bucket", buckets), ("stage", stages), ("tf", by_tf), ("side", by_side)):
        for key, st in table.items():
            con.execute("INSERT INTO replay_t2_summary (formula, bucket, dim, key, n, clusters,"
                        " wr, pf, med_net, built_utc) VALUES ('v2_entry',?,?,?,?,?,?,?,?,?)",
                        (None, dim, str(key), st["n"], st["clusters"], st["wr"], st["pf"],
                         st["med_net"], now))
    con.commit()
    con.close()

    with open(OUT, "w") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: summary[k] for k in ("trades", "missed", "clusters_total",
                                              "buckets", "stages", "by_tf",
                                              "monotonic_buckets", "t2_minus_t1_pp")},
                     ensure_ascii=False, indent=1))
    print("[replay] zapis: %s + triage.sqlite (replay_t2_trades/summary) · %.0fs"
          % (OUT, time.time() - t0))
    return 0


if __name__ == "__main__":
    sys.exit(main())
