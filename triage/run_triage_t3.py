#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
run_triage_t3.py — przebieg etapu T3: bundle (T1+T2) -> signal_confidence + triage_note.

Wejście: bundle per token z `triage_t3_bundles.load_bundles()` (obs.sqlite, read-only).
Wyjście: tabela `obs_triage_t3` w obs.sqlite — JEDEN wiersz per SYGNAŁ:
    obs_id, token, ts, tf, direction, engine, signal_confidence, triage_note,
    layers_agreed (JSON), template_ids (JSON), features (JSON), computed_at

Karta: t_4eac83cf (T3).

Bezpieczeństwo: CREATE TABLE IF NOT EXISTS (dodatkowa tabela, ZERO zmian
w istniejących tabelach). `--dry-run` nie zapisuje.
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import triage_t3 as T3                      # noqa: E402
import triage_t3_bundles as BUNDLES         # noqa: E402
import triage_t3_llm as LLM                # noqa: E402

CONFIG_PATH = os.environ.get("TRIAGE_T3_CONFIG",
                             os.path.join(HERE, "triage_t3_config.json"))
OBS_DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))

DDL = """
CREATE TABLE IF NOT EXISTS obs_triage_t3 (
  obs_id INTEGER PRIMARY KEY,
  token TEXT,
  ts INTEGER,
  tf TEXT,
  direction TEXT,
  engine TEXT,
  signal_confidence INTEGER,
  triage_note TEXT,
  layers_agreed TEXT,
  template_ids TEXT,
  features TEXT,
  computed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_t3_token ON obs_triage_t3(token);
"""


def load_config(path: str = CONFIG_PATH) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def upsert(con: sqlite3.Connection, rows: List[Dict[str, Any]], dry: bool) -> int:
    if dry:
        return 0
    con.executescript(DDL)
    cur = con.executemany(
        "INSERT OR REPLACE INTO obs_triage_t3 "
        "(obs_id, token, ts, tf, direction, engine, signal_confidence, triage_note, "
        " layers_agreed, template_ids, features, computed_at) "
        "VALUES (:obs_id,:token,:ts,:tf,:direction,:engine,:signal_confidence,:triage_note,"
        ":layers_agreed,:template_ids,:features,:computed_at)", rows)
    con.commit()
    return cur.rowcount


def build_rows(bundles: List[Dict[str, Any]], decisions: List[Dict[str, Any]],
               now_ts: Optional[float] = None) -> List[Dict[str, Any]]:
    """Rozbija decyzje per token na wiersze per SYGNAŁ."""
    now = int((now_ts or time.time()) * 1000)
    by_token = {d["token"]: d for d in decisions}
    rows: List[Dict[str, Any]] = []
    for b in bundles:
        d = by_token.get(b["token"]) or {}
        conf = d.get("signal_confidence")
        note = d.get("triage_note") or ""
        layers = d.get("layers_agreed") or []
        tmpl = d.get("templates_matched") or []
        for s in b.get("signals") or []:
            rows.append({
                "obs_id": s.get("id"),
                "token": b.get("token"),
                "ts": s.get("ts"),
                "tf": s.get("tf"),
                "direction": s.get("direction"),
                "engine": s.get("engine"),
                "signal_confidence": conf,
                "triage_note": note,
                "layers_agreed": json.dumps(layers, ensure_ascii=False),
                "template_ids": json.dumps(tmpl, ensure_ascii=False),
                "features": json.dumps(d.get("features") or {}, ensure_ascii=False),
                "computed_at": now,
            })
    return rows


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=OBS_DB)
    ap.add_argument("--hours", type=int, default=24)
    ap.add_argument("--config", default=CONFIG_PATH)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--out", default=None, help="zapisz JSON z decyzjami")
    ap.add_argument("--limit-tokens", type=int, default=0)
    args = ap.parse_args(argv)

    cfg = load_config(args.config)
    bundles = BUNDLES.load_bundles(args.db, args.hours)
    if args.limit_tokens:
        bundles = bundles[:args.limit_tokens]

    llm_cfg = cfg.get("llm") or {}
    budget = T3.Budget(llm_cfg.get("budget_state_path"),
                       int(llm_cfg.get("max_calls_per_day", 0)))
    client = T3.LLMClient(transport=LLM.build_transport(cfg), budget=budget,
                          cache_dir=llm_cfg.get("cache_dir"))
    res = T3.decide_all(bundles, cfg, client=client)
    rows = build_rows(bundles, res["decisions"])

    con = sqlite3.connect(args.db)
    try:
        upsert(con, rows, args.dry_run)
    finally:
        con.close()

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump({"stats": res["stats"], "decisions": res["decisions"]},
                      f, ensure_ascii=False, indent=1)
    print(json.dumps(res["stats"], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
