#!/usr/bin/env python3
"""Pomiar polityki kolejki review per TF (karta t_04374bf5) — 7 dni po wdrozeniu.

Uruchamiany na VPS (PROD tylko do odczytu; kopia w /tmp). Raportuje:
  * `nowo_ominiete` — ile alertow w oknie `MEASURE_DAYS` polityka faktycznie
    zablokowala (realny dedupe jak w `paper_review_sync`).
  * `cf_ominiete` — counterfactual: wszystkie alerty przechodzace bramke
    (`_review_gate_reason` + `review_scope_reason`) w oknie, ktore polityka
    odrzucila; rozbicie outcome (tp/sl/invalidacja/nierozstrzygnieta) i
    estymowana suma R z geometrii alertu.
  * `bucket_3h_score` — kubełek `3h score_q>=60` vs `<60` (TP/SL/invalidacja,
    suma R) — decyzja PM: czy prog 60 jest dodatni.
  * `kolejka_realna_R` — realna suma R z `paper_positions` (track
    artem_reviewed) per TF.

Wypisuje JSON na stdout.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import importlib.util, importlib.machinery, json, os, sqlite3, sys, time

sys.path.insert(0, OBS_ROOT)
DB = os.path.join(DATA_ROOT, 'observations', 'obs.sqlite')
WORK = '/tmp/t_04374bf5'
DAYS = int(os.environ.get('MEASURE_DAYS', '7'))
OBS = os.path.join(OBS_ROOT, 'run_observations.py')


def load_module(path, name):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def copy_db(dst):
    if os.path.exists(dst):
        os.remove(dst)
    src = sqlite3.connect('file:%s?mode=ro' % DB, uri=True)
    d = sqlite3.connect(dst)
    src.backup(d)
    d.close()
    src.close()
    return dst


def geom_r(ctx):
    """R do TP1/TP2 z geometrii alertu (zaokraglenie do 0.01)."""
    try:
        entry = float(ctx.get('entry'))
        sl = float(ctx.get('sl'))
        tp1 = float(ctx.get('tp1'))
        risk = abs(entry - sl)
        if risk <= 0:
            return None
        r1 = abs(tp1 - entry) / risk
        tp2 = ctx.get('tp2')
        r2 = abs(float(tp2) - entry) / risk if tp2 else None
        return {'r_tp1': round(r1, 2), 'r_tp2': (round(r2, 2) if r2 is not None else None)}
    except Exception:
        return None


def bucket(obs):
    o = str(obs.get('outcome') or '').lower()
    if o == 'tp':
        return 'tp'
    if o == 'sl':
        return 'sl'
    if 'invalid' in o:
        return 'invalidacja'
    return 'nierozstrzygnieta'


def set_env(excl, minscore):
    for k in ('REVIEW_QUEUE_TF_EXCLUDE', 'REVIEW_QUEUE_MIN_SCORE_BY_TF'):
        os.environ.pop(k, None)
    if excl is not None:
        os.environ['REVIEW_QUEUE_TF_EXCLUDE'] = excl
    if minscore is not None:
        os.environ['REVIEW_QUEUE_MIN_SCORE_BY_TF'] = minscore


def main():
    os.makedirs(WORK, exist_ok=True)
    mod = load_module(OBS, 'obs_measure')
    copy_db(os.path.join(WORK, 'm1.sqlite'))
    copy_db(os.path.join(WORK, 'm2.sqlite'))
    now = int(time.time() * 1000)
    since = now - DAYS * 86400_000

    def candidates(dbpath, excl, minscore, window_days, real_dedupe):
        """Odtwarza petle `paper_review_sync`; zwraca liste kandydatow
        (przeszli bramke) + effective polityke."""
        set_env(excl, minscore)
        eff_excl = mod.review_queue_tf_exclude()
        eff_min = mod.review_queue_min_score_by_tf()
        con = sqlite3.connect(dbpath)
        con.row_factory = sqlite3.Row
        mod.paper_init(con)
        since2 = now - window_days * 86400_000
        excl_sql = ("   AND id NOT IN (SELECT obs_id FROM paper_orders)"
                    if real_dedupe else "")
        rows = [dict(r) for r in con.execute(
            ("SELECT id, ts, token, tf, direction, score_q, context_json, outcome"
             "  FROM observations WHERE kind IN (%s)"
             "   AND json_extract(context_json,'$.tier')='T2' AND ts >= ?"
             + excl_sql + " ORDER BY ts ASC") % ", ".join("?" * len(mod.PAPER_KINDS)),
            tuple(mod.PAPER_KINDS) + (since2,)).fetchall()]
        ov_by_gen, ov_diag = mod._overrides_by_generation(con)
        active = {"pending_review", "approved", "pending_fill"}
        virtual_busy = set()
        passed, blocked = [], []
        for r in rows:
            ctx = r.get('context_json')
            if isinstance(ctx, str):
                try:
                    ctx = json.loads(ctx)
                except Exception:
                    ctx = {}
            ctx = ctx or {}
            token = str(r.get('token') or '').strip()
            tf = str(r.get('tf') or '').strip()
            side = str(r.get('direction') or '').upper()
            item = {'id': int(r['id']), 'token': token, 'tf': tf,
                    'score_q': r.get('score_q'), 'outcome': r.get('outcome'),
                    'ctx': ctx}
            if not token or not tf or side not in ('LONG', 'SHORT'):
                continue
            if str(ctx.get('plan_state') or '').upper() == 'SUPERSEDED':
                continue
            why, lv = mod._review_gate_reason(ctx, side, row=r, ov_by_gen=ov_by_gen,
                                               ov_diag=ov_diag)
            if why:
                continue
            busy = con.execute(
                "SELECT COUNT(*) FROM paper_orders WHERE token=? AND status IN (?,?,?)",
                (token,) + tuple(sorted(active))).fetchone()[0]
            if busy or token in virtual_busy:
                continue
            scope = mod.review_scope_reason(con, token, ctx, r.get('outcome'), now)
            if scope:
                continue
            if tf in eff_excl:
                item['powod'] = 'tf poza kolejka (%s)' % tf
                blocked.append(item)
                virtual_busy.add(token)
                continue
            ms = eff_min.get(tf)
            if ms is not None:
                sq = item['score_q']
                try:
                    sqf = float(sq) if sq is not None else None
                except Exception:
                    sqf = None
                if sqf is None or sqf < ms:
                    item['powod'] = ('score ponizej progu TF (%s, score=%s)'
                                     % (tf, sq))
                    blocked.append(item)
                    virtual_busy.add(token)
                    continue
            passed.append(item)
            virtual_busy.add(token)
        con.close()
        return passed, blocked, eff_excl, eff_min

    # A) REALNY dedupe (jak w produkcji) — ile polityka faktycznie zablokowala
    _, blocked_real, eff_excl, eff_min = candidates(
        os.path.join(WORK, 'm1.sqlite'), None, None, DAYS, True)
    # B) COUNTERFACTUAL — wszystkie alerty przechodzace bramke w oknie
    _, blocked_cf, _, _ = candidates(
        os.path.join(WORK, 'm2.sqlite'), None, None, DAYS, False)

    def summarize(items):
        out = {}
        for tf in sorted({i['tf'] for i in items} | {'1d', '3h'}):
            sub = [i for i in items if i['tf'] == tf]
            b = {'pominiete': len(sub), 'z_powodu': {},
                 'k_tp': 0, 'k_sl': 0, 'k_invalidacja': 0, 'k_nierozstrzygnieta': 0,
                 'suma_R_estymacja': 0.0, 'z_suma_R_n': 0}
            for i in sub:
                b['z_powodu'][i['powod']] = b['z_powodu'].get(i['powod'], 0) + 1
                bk = bucket(i)
                b['k_' + bk] = b['k_' + bk] + 1
                g = geom_r(i['ctx'])
                if g:
                    if bk == 'tp':
                        b['suma_R_estymacja'] += g['r_tp1'] or 0.0
                        b['z_suma_R_n'] += 1
                    elif bk == 'sl':
                        b['suma_R_estymacja'] += -1.0
                        b['z_suma_R_n'] += 1
            b['suma_R_estymacja'] = round(b['suma_R_estymacja'], 2)
            out[tf] = b
        return out

    # alerty T2 w oknie per TF (kontekst)
    con = sqlite3.connect('file:%s?mode=ro' % DB, uri=True)
    con.row_factory = sqlite3.Row
    cands = [dict(r) for r in con.execute(
        "SELECT id, token, tf, score_q, outcome, context_json FROM observations"
        " WHERE json_extract(context_json,'$.tier')='T2' AND ts>=? ORDER BY ts",
        (since,)).fetchall()]
    alerts_per_tf = {}
    for c in cands:
        alerts_per_tf[c['tf']] = alerts_per_tf.get(c['tf'], 0) + 1

    real = con.execute(
        "SELECT tf, COUNT(*) n, ROUND(SUM(r_multiple),2) r,"
        " SUM(CASE WHEN exit_reason LIKE 'tp%%' THEN 1 ELSE 0 END) tp"
        " FROM paper_positions WHERE track='artem_reviewed' GROUP BY tf").fetchall()
    real_by_tf = {r['tf']: {'n': r['n'], 'suma_R': r['r'], 'tp': r['tp']} for r in real}

    def bucket3h(cond):
        sub = [c for c in cands if c['tf'] == '3h' and cond(c['score_q'])]
        d = {'alerty': len(sub), 'tp': 0, 'sl': 0, 'invalidacja': 0,
             'nierozstrzygnieta': 0, 'suma_R_estymacja': 0.0}
        for c in sub:
            try:
                ctx = json.loads(c['context_json']) if isinstance(c['context_json'], str) \
                    else (c['context_json'] or {})
            except Exception:
                ctx = {}
            bk = bucket(c)
            d[bk] = d.get(bk, 0) + 1
            g = geom_r(ctx)
            if g:
                if bk == 'tp':
                    d['suma_R_estymacja'] += g['r_tp1'] or 0.0
                elif bk == 'sl':
                    d['suma_R_estymacja'] += -1.0
        d['suma_R_estymacja'] = round(d['suma_R_estymacja'], 2)
        return d

    bucket3h_res = {
        'ge60': bucket3h(lambda q: q is not None and float(q) >= 60),
        'lt60': bucket3h(lambda q: q is None or float(q) < 60),
    }
    con.close()

    cf_sum = summarize(blocked_cf)
    real_sum = summarize(blocked_real)
    out = {
        'ts': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'okno_dni': DAYS,
        'polityka': {'tf_exclude': sorted(eff_excl), 'min_score_by_tf': dict(eff_min)},
        'alerty_T2_w_oknie_per_tf': alerts_per_tf,
        'nowo_ominiete_realny_dedupe': real_sum,
        'cf_ominiete_pelna_bramka': cf_sum,
        'cf_detal': [{'id': i['id'], 'token': i['token'], 'tf': i['tf'],
                      'score_q': i['score_q'], 'outcome': i['outcome'],
                      'powod': i['powod']} for i in blocked_cf],
        'kolejka_realna_R_artem_reviewed': real_by_tf,
        'bucket_3h_score': bucket3h_res,
    }
    print(json.dumps(out, ensure_ascii=False, indent=1, default=str))


if __name__ == '__main__':
    main()
