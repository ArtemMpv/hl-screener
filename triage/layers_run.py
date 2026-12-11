#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
layers_run.py — przebieg T1+T2 na obs.sqlite (VPS).

ZERO LLM: modul nie importuje klienta modelu ani nie wywoluje sieci
(jedyna siec to opcjonalne pobranie swiec z dysku lokalnego).

Uzycie:
  python3 layers_run.py --window-h 24 --out <OBS_DIR>/triage_layers.json

Zrodla:
  obs.sqlite  -> observations (kind struktura/propozycja/alert) w oknie
  <DATA_DIR>/<TOKEN>/perp/hyperliquid/<tf>/data.json -> swiece do warstw
                ze swiec (BB compression, percentyl RSI)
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import layers_core as LC   # noqa: E402

OBS_DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
DATA_DIR = os.environ.get("TRIAGE_DATA_DIR", DATA_ROOT)


def load_candles(token, tf, data_dir=DATA_DIR):
    """Swiece z dysku: [ts,o,h,l,c,v] -> lista list. None gdy brak pliku."""
    p = os.path.join(data_dir, token, "perp", "hyperliquid", tf, "data.json")
    if not os.path.exists(p):
        return None
    try:
        with open(p) as f:
            d = json.load(f)
    except Exception:
        return None
    if not isinstance(d, list) or not d:
        return None
    out = []
    for x in d:
        try:
            out.append([float(x[0]), float(x[1]), float(x[2]),
                        float(x[3]), float(x[4]), float(x[5] if len(x) > 5 else 0.0)])
        except Exception:
            continue
    return out or None


def fetch_signals(con, window_h, now_ms=None, kinds=LC.SIGNAL_KINDS):
    """T1: sygnaly w oknie, grupowane po tokenie."""
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    cut = now - window_h * 3600 * 1000
    q = ("SELECT id, ts, kind, source, token, tf, direction, stage, score_q, context_json "
         "FROM observations WHERE ts >= ? AND ts <= ? "
         "AND kind IN (%s) ORDER BY ts ASC" % ",".join("?" * len(kinds)))
    rows = con.execute(q, (cut, now, *kinds)).fetchall()
    by_token = {}
    for r in rows:
        try:
            ctx = json.loads(r[9]) if r[9] else {}
        except Exception:
            ctx = {}
        sig = {
            "id": r[0], "ts": r[1], "kind": r[2], "source": r[3], "token": r[4],
            "tf": r[5], "direction": r[6], "stage": r[7], "score_q": r[8],
            "engine": ctx.get("engine"), "ctx": ctx,
        }
        by_token.setdefault(r[4], []).append(sig)
    return by_token, len(rows), cut, now


def run(window_h=24, out_path=None, db=OBS_DB, data_dir=DATA_DIR, now_ms=None):
    t0 = time.time()
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    by_token, n_rows, cut, now = fetch_signals(con, window_h, now_ms)
    con.close()

    def provider(token):
        out = {}
        for tf in sorted({s.get("tf") for s in by_token.get(token, []) if s.get("tf")}):
            c = load_candles(token, tf, data_dir)
            if c:
                out[tf] = c
        return out

    entries = LC.build_triage(by_token, provider)
    elapsed = time.time() - t0
    meta = {
        "window_h": window_h,
        "from_ts": cut,
        "to_ts": now,
        "signals_total": n_rows,
        "tokens": len(entries),
        "elapsed_s": round(elapsed, 2),
        "kinds": list(LC.SIGNAL_KINDS),
        "llm_calls": 0,
        "source_db": db,
    }
    doc = {"meta": meta, "tokens": entries}
    if out_path:
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        with open(out_path, "w") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
    return doc, meta


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--window-h", type=float, default=24)
    ap.add_argument("--out", default=os.path.join(DATA_ROOT, "observations", "triage_layers.json"))
    ap.add_argument("--db", default=OBS_DB)
    ap.add_argument("--data-dir", default=DATA_DIR)
    a = ap.parse_args()
    doc, meta = run(a.window_h, a.out, a.db, a.data_dir)
    print(json.dumps(meta, ensure_ascii=False))
    multi = [e for e in doc["tokens"] if e["overlap_count"] >= 2]
    print("tokens>=2 silniki: %d -> %s" % (
        len(multi), ", ".join("%s(%d)" % (e["token"], e["overlap_count"]) for e in multi[:20])))


if __name__ == "__main__":
    main()
