#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""convergence.py — Kalibracja i macierz zbieżności scoringu z setupami tradingowymi.

Model macierzy zbieżności (Alignment Matrix) definiuje stan relacji pomiędzy
kierunkiem i siłą scoringu tabeli (score -100..+100) a charakterem setupu geometrycznego
(SMC / Triage / Lil Ben):

1. PEŁNA_ZGODNOŚĆ (CONFLUENCE):
   - LONG przy score >= +25 (lub SHORT przy score <= -25)
   - Silny wiatr w plecy, momentum i struktura zgodne.

2. DYWERGENCJA (DIVERGENCE / REVERSAL SWEEP):
   - Setup LONG (np. po liquidity sweep / wyprzedaniu), ale score < 0 (np. <= -20)
   - Setup SHORT (po buy-side sweep / wykupieniu), ale score > 0 (np. >= +20)
   - Polowanie na dołkach/szczytach, gdzie setup gra odbicie z wyczerpania trendu.

3. ROZBIEŻNOŚĆ_NEUTRALNA (NEUTRAL):
   - Score w strefie konsolidacji (-20 < score < +20)
   - Brak wyraźnego biasu ze wskaźników tabeli.

4. SPRZECZNY (CONFLICT):
   - Niezgodność kierunku bez cech wyczerpania/sweepu (np. próba gonienia trendu pod prąd).
"""
import json

STATE_CONFLUENCE = 'PELNA_ZGODNOSC'
STATE_DIVERGENCE = 'DYWERGENCJA'
STATE_NEUTRAL = 'ROZBIEZNOSC_NEUTRALNA'
STATE_CONFLICT = 'SPRZECZNY'

ALIGNMENT_LABELS = {
    STATE_CONFLUENCE: 'Pełna zgodność (Trend/Continuation)',
    STATE_DIVERGENCE: 'Dywergencja (Reversal/Sweep)',
    STATE_NEUTRAL: 'Rozbieżność neutralna (Konsolidacja)',
    STATE_CONFLICT: 'Sprzeczność (Brak konfluencji)',
}

def classify_alignment(direction, score, is_sweep=False, entry_variant=None):
    """
    Kwalifikuje stan zbieżności setupu ze scorem tabeli.
    direction: 'LONG' lub 'SHORT' (case-insensitive)
    score: znormalizowany wynik w skali -100 .. +100
    is_sweep: bool — czy setup powstał na liquidity sweep
    entry_variant: opcjonalny wariant wejścia
    """
    d = (direction or '').upper()
    s = float(score or 0)
    
    # Pełna zgodność
    if (d == 'LONG' and s >= 25) or (d == 'SHORT' and s <= -25):
        return {
            'state': STATE_CONFLUENCE,
            'label': ALIGNMENT_LABELS[STATE_CONFLUENCE],
            'score': s,
            'pattern': 'PATERN_A_CONTINUATION',
            'canEnter': True,
            'confluence_index': round(min(100.0, abs(s)), 1),
            'note': 'Zgodność kierunku z momentum rynku'
        }
        
    # Dywergencja (Reversal / Sweep setup przy przeciwnym skrajnym scoringu)
    # np. LONG ze sweepa przy score <= -15 lub wyraźny reversal
    if (d == 'LONG' and s <= -15 and (is_sweep or entry_variant == 'post_sweep_reclaim')) or \
       (d == 'SHORT' and s >= 15 and (is_sweep or entry_variant == 'post_sweep_reclaim')):
        return {
            'state': STATE_DIVERGENCE,
            'label': ALIGNMENT_LABELS[STATE_DIVERGENCE],
            'score': s,
            'pattern': 'PATERN_B_REVERSAL_SWEEP',
            'canEnter': True,
            'confluence_index': round(min(100.0, 50.0 + abs(s) * 0.5), 1),
            'note': 'Wykryto sweep płynności w strefie skrajnego wyprzedania/wykupienia'
        }
        
    # Rozbieżność neutralna (konsolidacja / brak rozstrzygnięcia)
    if -20 < s < 20:
        return {
            'state': STATE_NEUTRAL,
            'label': ALIGNMENT_LABELS[STATE_NEUTRAL],
            'score': s,
            'pattern': 'PATERN_NEUTRAL_RANGE',
            'canEnter': False,
            'confluence_index': 50.0,
            'note': 'Score w konsolidacji wokół 0 — oczekiwanie na impuls'
        }
        
    # W pozostałych przypadkach: czysty konflikt kierunkowy (np. LONG przy mocno ujemnym score bez sweepa)
    return {
        'state': STATE_CONFLICT,
        'label': ALIGNMENT_LABELS[STATE_CONFLICT],
        'score': s,
        'pattern': 'PATERN_C_LAGGING_OR_COUNTER',
        'canEnter': False,
        'confluence_index': round(max(0.0, 50.0 - abs(s) * 0.5), 1),
        'note': 'Konflikt: setup sprzeczny ze scorem tabeli bez potwierdzenia sweepa'
    }

def check_convergence(direction, score, is_sweep=False, entry_variant=None):
    """Kompatybilność wsteczna z forward_v34.py"""
    res = classify_alignment(direction, score, is_sweep=is_sweep, entry_variant=entry_variant)
    return {
        'status': res['state'],
        'label': res['label'],
        'canEnter': res['canEnter'],
        'score': res['score'],
        'pattern': res['pattern'],
        'confluence_index': res['confluence_index'],
        'note': res['note']
    }

if __name__ == '__main__':
    # Selftest logiki zbieżności
    print("[convergence] Running selftest...")
    # Test 1: Trend Long
    t1 = check_convergence('LONG', 35)
    assert t1['status'] == STATE_CONFLUENCE and t1['canEnter'] is True
    
    # Test 2: Sweep Reversal Long (Lil Ben / SMC)
    t2 = check_convergence('LONG', -35, is_sweep=True)
    assert t2['status'] == STATE_DIVERGENCE and t2['canEnter'] is True
    assert t2['pattern'] == 'PATERN_B_REVERSAL_SWEEP'
    
    # Test 3: Conflict Long (brak sweepa)
    t3 = check_convergence('LONG', -35, is_sweep=False)
    assert t3['status'] == STATE_CONFLICT and t3['canEnter'] is False
    
    # Test 4: Neutral
    t4 = check_convergence('LONG', 5)
    assert t4['status'] == STATE_NEUTRAL and t4['canEnter'] is False
    
    print("[convergence] Selftest PASSED!")
