#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
triage_t3_bundles.py — adapter: obs.sqlite -> bundle per token (format wejściowy T3).

Format bundle (zgodny z kontraktem T1+T2):
  {token, signals:[{id, engine, tf, direction, score_q, ts, ...cechy...}],
   layers:[], overlap_count, engine_set:[]}

Cechy bierzone wyłącznie z `observations.context_json` (wynik detektorów).
ZERO surowych świec: cena/OHLC nie są kopiowane — do LLM nie idą.

Karta: t_4eac83cf (T3).
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

from __future__ import annotations

import json
import os
import sqlite3
import time
from typing import Any, Dict, List, Optional

DEFAULT_OBS_DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
KINDS = ("struktura", "propozycja", "alert")


def _num(x: Any) -> Optional[float]:
    try:
        if x is None:
            return None
        f = float(x)
        return None if f != f else f
    except (TypeError, ValueError):
        return None


def _ctx(row: sqlite3.Row) -> Dict[str, Any]:
    try:
        return json.loads(row["context_json"] or "{}")
    except Exception:
        return {}


def load_bundles(db_path: str = DEFAULT_OBS_DB, hours: int = 24,
                 kinds: tuple = KINDS, now_ts: Optional[float] = None) -> List[Dict[str, Any]]:
    """Zbiera sygnały z okna i grupuje po tokenie."""
    now = now_ts if now_ts is not None else time.time()
    since_ms = int((now - hours * 3600) * 1000)
    con = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
    con.row_factory = sqlite3.Row
    q = ("SELECT id, ts, kind, source, token, tf, direction, stage, score_q, context_json "
         "FROM observations WHERE ts >= ? AND kind IN (%s) ORDER BY ts DESC"
         % ",".join("?" * len(kinds)))
    rows = con.execute(q, (since_ms,) + tuple(kinds)).fetchall()
    con.close()

    bundles: Dict[str, Dict[str, Any]] = {}
    for r in rows:
        tok = (r["token"] or "").strip()
        if not tok:
            continue
        c = _ctx(r)
        engines = [e.strip() for e in str(c.get("engine") or c.get("detector") or "").split(",")
                   if e.strip()]
        sig = {
            "id": r["id"],
            "ts": r["ts"],
            "kind": r["kind"],
            "engine": engines[0] if engines else None,
            "engines": engines,
            "tf": r["tf"],
            "direction": r["direction"],
            "stage": r["stage"],
            "score_q": r["score_q"],
            # cechy deterministyczne z kontekstu detektora
            "has_structure": bool(c.get("has_structure")),
            "has_bos": bool(c.get("has_bos")),
            "sweep": bool(c.get("sweep")),
            "unmitigated": bool(c.get("unmitigated")),
            "reclaim": bool(c.get("reclaim")),
            "width_atr": _num(c.get("width_atr")),
            "rsi_1d": _num(c.get("rsi_1d")),
            "divergence": c.get("divergence") or {},
            "div_kind": c.get("div_kind"),
            "div_score": _num(c.get("div_score")),
            "htf": c.get("htf"),
            "trend_dir": c.get("trend_dir"),
            "dominant_dir": c.get("dominant_dir"),
            "dominant_tf": c.get("dominant_tf"),
            "sector_flow": c.get("sector_flow"),
            "bos_age": c.get("bos_age"),
        }
        b = bundles.setdefault(tok, {"token": tok, "signals": []})
        b["signals"].append(sig)

    for b in bundles.values():
        eng = set()
        for s in b["signals"]:
            for e in (s.get("engines") or ([s["engine"]] if s.get("engine") else [])):
                eng.add(e)
        b["engine_set"] = sorted(eng)
        b["overlap_count"] = len(eng)
        b["layers"] = []
    out = sorted(bundles.values(), key=lambda b: (-b["overlap_count"], b["token"]))
    return out


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=DEFAULT_OBS_DB)
    ap.add_argument("--hours", type=int, default=24)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    bs = load_bundles(args.db, args.hours)
    txt = json.dumps(bs, ensure_ascii=False, indent=1)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(txt)
        print("bundles=%d -> %s" % (len(bs), args.out))
    else:
        print(txt[:4000])
