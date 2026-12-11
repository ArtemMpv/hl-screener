import os
#!/usr/bin/env python3
"""verify_paper_pf_prod.py — kontrola zgodnosci PF na ZYWYM PROD (karta t_9f345730).

Dla kazdego toru pobiera /api/v1/paper/stats i /api/v1/paper/positions?status=closed,
liczy PF z wierszy po definicji kanonicznej (pnl_pct netto, zamkniete, BEZ wagi
size_pct) i porownuje z API w tolerancji 1e-6. Dodatkowo liczy PF "przed"
(wazony size_pct) jako wartosc historyczna do raportu.
"""
import json
import urllib.request

BASE = 'os.environ.get("HL_VPS_HOST", "http://127.0.0.1:54450")'
TOL = 1e-6


def get(path):
    with urllib.request.urlopen(BASE + path, timeout=60) as r:
        return json.load(r)


def pf_from_rows(rows):
    gw = gl = sw = sl = 0.0
    wins = losses = 0
    for r in rows:
        if r.get('closed_ts') in (None, '') and not r.get('closed'):
            continue
        p = r.get('pnl_pct')
        if p is None:
            continue
        p = float(p)
        s = float(r.get('size_pct') or 0)
        if p > 0:
            gw += p; sw += p * s; wins += 1
        elif p < 0:
            gl += -p; sl += -p * s; losses += 1
    pf = round(gw / gl, 6) if gl > 0 else None
    pfw = round(sw / sl, 6) if sl > 0 else None
    return dict(closed=wins + losses, wins=wins, losses=losses,
                gw=round(gw, 6), gl=round(gl, 6), pf=pf, pf_weighted=pfw)


out = []
ok_all = True
for track in ('auto', 'artem_reviewed', None):
    q = f'?track={track}' if track else ''
    st = get('/api/v1/paper/stats' + q)
    pos = get('/api/v1/paper/positions?status=closed&limit=1000' + (f'&track={track}' if track else ''))
    rows = pos.get('rows') or []
    f = pf_from_rows(rows)
    api_pf = st.get('pf')
    ok = (api_pf is None and f['pf'] is None) or (
        api_pf is not None and f['pf'] is not None and abs(float(api_pf) - f['pf']) <= TOL)
    ok_all = ok_all and ok
    out.append(dict(
        tor=track or 'all (auto+reviewed)',
        pf_api=api_pf,
        pf_z_wierszy=f['pf'],
        pf_przed_wazony=st.get('pf_size_weighted'),
        pf_wiersze_wazone=f['pf_weighted'],
        pf_basis=st.get('pf_basis'),
        zamkniete=st.get('closed'),
        zamkniete_wiersze=f['closed'],
        gw_api=st.get('gross_win_pct'), gw_wiersze=f['gw'],
        gl_api=st.get('gross_loss_pct'), gl_wiersze=f['gl'],
        pnl_sum_pct=st.get('pnl_sum_pct'),
        gw_gl_rowna_pnl=(None if st.get('gross_win_pct') is None else
                         round(float(st['gross_win_pct']) - float(st['gross_loss_pct'])
                               - float(st['pnl_sum_pct']), 6)),
        zgodne_1e6='TAK' if ok else 'NIE',
    ))

# live_track block
st = get('/api/v1/paper/stats')
lt = st.get('live_track') or {}
if lt:
    rows = get('/api/v1/paper/positions?status=closed&limit=1000').get('rows') or []
    f = pf_from_rows(rows)
    ok = (lt.get('pf') is None and f['pf'] is None) or (
        lt.get('pf') is not None and abs(float(lt['pf']) - f['pf']) <= TOL)
    ok_all = ok_all and ok
    out.append(dict(tor='live_track (auto+reviewed)', pf_api=lt.get('pf'), pf_z_wierszy=f['pf'],
                    pf_przed_wazony=lt.get('pf_size_weighted'), pf_basis=lt.get('pf_basis'),
                    zamkniete=lt.get('closed'), zamkniete_wiersze=f['closed'],
                    zgodne_1e6='TAK' if ok else 'NIE'))

print(json.dumps(out, indent=2, ensure_ascii=False))
print('\nPROD CHECK ' + ('OK' if ok_all else 'FAIL'))
raise SystemExit(0 if ok_all else 1)
