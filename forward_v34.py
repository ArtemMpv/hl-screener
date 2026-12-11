#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""forward_v34.py — Silnik strategii v34 (F1 Live Shadow Execution).

Zintegrowana brama wejścia i macierz zbieżności ze score_cache:
- Odczytuje bazę scoringu <DATA_DIR>/scoring/score.sqlite przez score_client.
- Normalizuje scoring do skali -100 .. +100.
- Rejestruje stan zbieżności i wykryty wzorzec rynkowy (Pattern Finder):
  * PATERN_A_CONTINUATION (Pełna zgodność trendu)
  * PATERN_B_REVERSAL_SWEEP (Dywergencja ze sweepem płynności Lil Ben/SMC)
  * PATERN_NEUTRAL_RANGE (Konsolidacja)
  * PATERN_C_LAGGING_OR_COUNTER (Konflikt kierunku)
- Brama wejścia dopuszcza wejście przy pełnej zgodności LUB dywergencji sweepowej,
  blokując niepotwierdzone setupy sprzeczne.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import os
import sys
import sqlite3
import json
import time
import argparse

HERE = os.path.dirname(os.path.abspath(__file__))
OBS_DIR = os.path.join(HERE, "observations")
if OBS_DIR not in sys.path:
    sys.path.insert(0, OBS_DIR)

try:
    from score_client import get_normalized_score, get_score_breakdown
    from convergence import check_convergence, classify_alignment
except ImportError:
    def get_normalized_score(token):
        return 0
    def get_score_breakdown(token):
        return {'token': token, 'score_norm': 0, 'tfs': {}}
    def check_convergence(direction, score, is_sweep=False, entry_variant=None):
        return {
            'status': 'NEUTRALNY',
            'label': 'Neutralny',
            'canEnter': False,
            'score': score,
            'pattern': 'PATERN_NEUTRAL_RANGE',
            'confluence_index': 50.0,
            'note': 'Fallback'
        }

DB_PATH = os.environ.get("V34_DB", os.path.join(DATA_ROOT, "forward_v34", "v34.sqlite"))

def init_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("""
    CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        scanned INTEGER NOT NULL,
        signals INTEGER NOT NULL
    );
    """)
    con.execute("""
    CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        token TEXT NOT NULL,
        tf TEXT NOT NULL,
        direction TEXT NOT NULL,
        stage INTEGER NOT NULL,
        score INTEGER NOT NULL,
        status TEXT NOT NULL,
        alignment_state TEXT,
        pattern TEXT,
        confluence_index REAL,
        details TEXT
    );
    """)
    # Idempotentne dodanie kolumn zbieżności jeśli tabela już istniała
    for col, col_t in [('alignment_state', 'TEXT'), ('pattern', 'TEXT'), ('confluence_index', 'REAL')]:
        try:
            con.execute(f"ALTER TABLE signals ADD COLUMN {col} {col_t}")
        except sqlite3.OperationalError:
            pass
    con.commit()
    return con

def run_scan():
    con = init_db()
    now = int(time.time() * 1000)
    print(f"[v34] Running scan as of {now}...")
    tokens = ["BTC", "ETH", "SOL", "AVAX", "BNB"]
    signals_count = 0
    
    for token in tokens:
        score = get_normalized_score(token)
        breakdown = get_score_breakdown(token)
        
        # Symulacja badania zbieżności dla potencjalnego setupu LONG (np. po sweepie)
        conv_long = check_convergence("long", score, is_sweep=True)
        if conv_long["canEnter"]:
            signals_count += 1
            details_dict = {
                'convergence': conv_long,
                'breakdown': breakdown
            }
            con.execute(
                """INSERT INTO signals 
                   (ts, token, tf, direction, stage, score, status, alignment_state, pattern, confluence_index, details) 
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (now, token, "1h", "long", 4, score, "ACTIVE", 
                 conv_long['status'], conv_long['pattern'], conv_long['confluence_index'], json.dumps(details_dict))
            )
            print(f"[v34] SIGNAL LONG for {token}: score={score} state={conv_long['status']} pattern={conv_long['pattern']}")
            
    con.execute("INSERT INTO runs (ts, scanned, signals) VALUES (?, ?, ?)", (now, len(tokens), signals_count))
    con.commit()
    con.close()
    print(f"[v34] Scan completed. Scanned: {len(tokens)}, Signals: {signals_count}")

def selftest():
    print("[v34] Running selftest...")
    # 1. Trend LONG
    c1 = check_convergence("long", 30)
    assert c1["canEnter"] is True and c1["status"] == "PELNA_ZGODNOSC"
    
    # 2. Reversal Sweep LONG (Lil Ben / SMC)
    c2 = check_convergence("long", -30, is_sweep=True)
    assert c2["canEnter"] is True and c2["status"] == "DYWERGENCJA"
    assert c2["pattern"] == "PATERN_B_REVERSAL_SWEEP"
    
    # 3. Sprzeczność (LONG pod prąd bez sweepa)
    c3 = check_convergence("long", -30, is_sweep=False)
    assert c3["canEnter"] is False and c3["status"] == "SPRZECZNY"
    
    # 4. Neutralny (konsolidacja)
    c4 = check_convergence("long", 5)
    assert c4["canEnter"] is False and c4["status"] == "ROZBIEZNOSC_NEUTRALNA"
    
    print("[v34] Selftest PASSED!")

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--live', action='store_true', help='Run live scan')
    parser.add_argument('--selftest', action='store_true', help='Run selftest')
    args = parser.parse_args()

    if args.selftest:
        selftest()
    else:
        run_scan()
