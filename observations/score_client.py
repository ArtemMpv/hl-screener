#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""score_client.py — Klient odczytu i normalizacji scoringu tabeli.

Odczytuje cache scoringu ze score.sqlite (lub z API backendu /api/v1/score/batch).
Normalizuje surowy wynik scoringu (swing / scalp) do skali -100 .. +100.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import os
import sqlite3
import json

SCORE_DB = os.environ.get('SCORE_DB', os.path.join(DATA_ROOT, 'scoring', 'score.sqlite'))
LOCAL_SCORE_DB = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'calibration', 'score.sqlite')

def _get_db_path():
    if os.path.exists(SCORE_DB):
        return SCORE_DB
    if os.path.exists(LOCAL_SCORE_DB):
        return LOCAL_SCORE_DB
    return None

def get_raw_score(token, tf='1h'):
    """Zwraca surowy wiersz ze score_cache dla danego tokenu."""
    dbp = _get_db_path()
    if not dbp:
        return None
    try:
        conn = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()
        cur.execute("""
            SELECT token, tf, scalp, swing, candle_ts, computed_ts
            FROM score_cache
            WHERE token = ? AND tf = ?
            ORDER BY computed_ts DESC LIMIT 1
        """, (token, tf))
        row = cur.fetchone()
        conn.close()
        if row:
            return dict(row)
    except Exception:
        pass
    return None

def normalize_score(raw_val):
    """
    Normalizuje surowy wynik tabeli (często rzędu setek/tysięcy) do skali -100..+100.
    Używa nieliniowej funkcji sigmoidalnej / tanh tanh(raw / 1500) * 100
    lub proporcjonalnej z nasyceniem.
    """
    if raw_val is None:
        return 0
    import math
    val = float(raw_val)
    # Punkt odniesienia skali: typowy swing ma medianę ~1300
    norm = math.tanh(val / 1200.0) * 100.0
    return round(norm, 1)

def get_normalized_score(token, tf='1h', kind='swing'):
    """Zwraca znormalizowany wynik w skali -100 .. +100."""
    r = get_raw_score(token, tf)
    if not r:
        return 0
    raw_val = r.get(kind) if kind in r else r.get('swing')
    return int(normalize_score(raw_val))

def get_score_breakdown(token):
    """Zwraca pełny zestaw informacji o scoringu tokenu ze wszystkich TF."""
    dbp = _get_db_path()
    if not dbp:
        return {'token': token, 'score_norm': 0, 'tfs': {}}
    out = {'token': token, 'tfs': {}}
    try:
        conn = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        for r in conn.execute("SELECT tf, scalp, swing FROM score_cache WHERE token = ?", (token,)):
            out['tfs'][r['tf']] = {
                'scalp': r['scalp'],
                'swing': r['swing'],
                'swing_norm': normalize_score(r['swing'])
            }
        conn.close()
    except Exception:
        pass
    out['score_norm'] = out['tfs'].get('1h', {}).get('swing_norm', 0)
    return out

if __name__ == '__main__':
    print("[score_client] Test normalizacji:")
    for sample in [-5000, -2500, -1200, -300, 0, 300, 1200, 2500, 5000]:
        print(f"  raw={sample:6d} -> norm={normalize_score(sample):+6.1f}")
