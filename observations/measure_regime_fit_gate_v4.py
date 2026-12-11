#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""measure_regime_fit_gate_v4.py — karta t_536920d6 (bramka regime_fit, READ-ONLY).

v4 = v3 + kontrola epoki (premia vs epoka rynkowa) + tor paper per kierunek
+ test koliniowości na AKTYWNYCH kandydatach (components.regime_fit).

Licznik: outcome_v2 (obs_outcome_v2). Zero zapisow do baz PROD.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import collections
import datetime
import json
import os
import sqlite3

OD = os.path.join(DATA_ROOT, 'observations', 'obs.sqlite')
TD = os.path.join(DATA_ROOT, 'triage', 'triage.sqlite')
IC = os.path.join(DATA_ROOT, 'ichimoku_rsi', 'ichimoku_rsi.sqlite')
OUT = os.path.join(DATA_ROOT, 'module_report', 'regime_fit_gate_v4.json')

EPOCH_MS = int(datetime.datetime(2026, 11, 30, 4, 42,
                                 tzinfo=datetime.timezone.utc).timestamp() * 1000)
PREMIUM_PTS = 15
T2_SCORE = 45
HAND = ('alert', 'propozycja')


def ro(p):
    return sqlite3.connect('file:%s?mode=ro' % p, uri=True)


def cell(rows):
    tp = [r for o, r in rows if o == 'tp']
    sl = [r for o, r in rows if o == 'sl']
    n = len(tp) + len(sl)
    tp_r = [r for r in tp if r is not None]
    pf = round(sum(tp_r) / float(len(sl)), 3) if (sl and tp_r) else None
    return {'n': n, 'tp': len(tp), 'sl': len(sl), 'n_low': n < 30,
            'wr_pct': round(100.0 * len(tp) / n, 1) if n else None,
            'pf': pf,
            'avg_r_win': round(sum(tp_r) / len(tp_r), 3) if tp_r else None}


def main():
    out = {'card': 't_536920d6', 'counter': 'outcome_v2', 'read_only': True,
           'epoch_regime_fit_utc': datetime.datetime.fromtimestamp(
               EPOCH_MS / 1000, datetime.timezone.utc).isoformat()}

    # --- aktywne kandydaty: test koliniowości premium <-> kierunek ----
    t = ro(TD)
    cands = []
    for tok, tf, side, sq, comp, tier in t.execute(
            'SELECT token,tf,side,score_q,components,tier FROM candidates'):
        try:
            c = json.loads(comp or '{}')
        except Exception:
            c = {}
        cands.append({'token': tok, 'tf': tf, 'side': side, 'sq': sq or 0,
                      'rf': c.get('regime_fit') or 0, 'tier': tier})
    t.close()
    x = collections.Counter((c['side'], 'premia' if c['rf'] > 0 else 'bez') for c in cands)
    out['koliniowosc_candidates'] = {'%s/%s' % k: v for k, v in sorted(x.items())}
    out['koliniowosc_candidates']['wniosek'] = (
        'premia +15 jest nadana WYLACZNIE stronie SHORT (reżim stale RISK-OFF) '
        '-> nie da się zmierzyć "z premia vs bez" w obrębie jednego kierunku '
        'na obserwacjach (koliniowość premia x kierunek)')

    # --- obserwacje -----------------------------------------------------
    o = ro(OD)
    rows = []
    for oid, ts, kind, side, sq, oc, r in o.execute(
            'SELECT o.id,o.ts,o.kind,o.direction,o.score_q,v.outcome_v2,v.r_v2 '
            'FROM observations o JOIN obs_outcome_v2 v ON v.obs_id=o.id'):
        prem = (ts >= EPOCH_MS) and (side == 'SHORT')   # regime stale RISK-OFF
        rows.append({'ts': ts, 'kind': kind, 'side': side, 'sq': sq, 'oc': oc, 'r': r,
                     'premium': prem, 'epoch': ts >= EPOCH_MS})
    out['counter_computed_at'] = [datetime.datetime.fromtimestamp(
        t0 / 1000, datetime.timezone.utc).isoformat()
        for (t0,) in o.execute('SELECT DISTINCT computed_at FROM obs_outcome_v2')]

    # 4 komorki (tor handlowy) + wersja wszystkich kinds
    cells = {}
    for label, kinds in (('alert+propozycja', HAND), ('alert', ('alert',)),
                          ('propozycja', ('propozycja',)), ('struktura', ('struktura',)),
                          ('all', None)):
        sub = rows if kinds is None else [r for r in rows if r['kind'] in kinds]
        c = {}
        for side in ('LONG', 'SHORT'):
            for prem in (True, False):
                rs = [(x_['oc'], x_['r']) for x_ in sub
                      if x_['side'] == side and x_['premium'] == prem]
                c['%s_%s' % (side, 'z_premia' if prem else 'bez_premii')] = cell(rs)
        cells[label] = c
    out['cells'] = cells

    # kontrola epoki: LONG (zawsze bez premii) w epoce premii vs przed epoka
    era = {}
    for label, kinds in (('hand', HAND), ('all', None)):
        sub = rows if kinds is None else [r for r in rows if r['kind'] in kinds]
        for side in ('LONG', 'SHORT'):
            for ep in (True, False):
                rs = [(x_['oc'], x_['r']) for x_ in sub
                      if x_['side'] == side and x_['epoch'] == ep]
                era['%s_%s_%s' % (label, side, 'epoka_premia' if ep else 'przed_epoka')] = cell(rs)
    out['kontrola_epoki'] = era

    # margines vs core (SHORT z premia, tor handlowy)
    marg, core = [], []
    for r in rows:
        if r['kind'] not in HAND or not r['premium'] or r['sq'] is None:
            continue
        (marg if r['sq'] - PREMIUM_PTS < T2_SCORE else core).append((r['oc'], r['r']))
    out['marginal_vs_core'] = {
        'def': 'marginal = obserwacja, ktora bez +15 spadla by ponizej progu '
               'T2=%d (weszla wylacznie dzieki premii)' % T2_SCORE,
        'marginal': cell(marg), 'core': cell(core)}

    # sklad T2 na aktywnych kandydatach: W1 vs neutralizacja
    def compose(items, thr):
        n = len(items)
        if not n:
            return {}
        k2 = max(1, int(round(n * 0.02)))
        t2 = sorted(items, key=lambda z: (-z[0], z[1]))[:k2]
        if thr:
            t2 = [z for z in t2 if z[0] >= thr]
        lo = sum(1 for z in t2 if z[2] == 'LONG')
        return {'k2': k2, 't2_n': len(t2), 't2_long': lo,
                't2_short': len(t2) - lo,
                'pct_long': round(100.0 * lo / len(t2), 1) if t2 else None}

    w1 = [(c['sq'], c['token'], c['side']) for c in cands]
    neut = [(c['sq'] - c['rf'], c['token'], c['side']) for c in cands]
    out['t2_composition_candidates'] = {
        'n_candidates': len(cands),
        'W1_premia_15_0_prog45': compose(w1, T2_SCORE),
        'NEUT_0_0_prog45': compose(neut, T2_SCORE),
        'NEUT_0_0_bez_progu': compose(neut, None),
        'max_score_LONG': max([c['sq'] for c in cands if c['side'] == 'LONG'] or [0]),
        'max_score_SHORT_bez_premii': max(
            [c['sq'] - c['rf'] for c in cands if c['side'] == 'SHORT'] or [0]),
    }

    # tor paper per kierunek (realne zlecenia)
    pp = collections.defaultdict(lambda: [0, 0, 0.0])
    for side, rr in o.execute(
            'SELECT side,r_multiple FROM paper_positions WHERE r_multiple IS NOT NULL'):
        a = pp[side]
        a[0] += 1
        if (rr or 0) > 0:
            a[1] += 1
            a[2] += rr
    out['paper_per_side'] = {
        s: {'n': a[0], 'win': a[1], 'wr_pct': round(100.0 * a[1] / a[0], 1) if a[0] else None,
            'sum_r': round(a[2], 2), 'pf': round(a[2] / (a[0] - a[1]), 3) if a[0] > a[1] else None,
            'n_low': a[0] < 30}
        for s, a in sorted(pp.items())}

    # pokrycie rejestru regul
    cov = collections.Counter()
    for ctxj, in o.execute('SELECT context_json FROM observations'):
        try:
            ctx = json.loads(ctxj)
        except Exception:
            ctx = {}
        cov['ma_rules' if isinstance(ctx, dict) and ctx.get('rules') else 'brak'] += 1
    out['rules_registry_coverage'] = dict(cov)
    o.close()

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    out['_written'] = OUT
    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
