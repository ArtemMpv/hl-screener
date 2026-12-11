import path from 'node:path'
import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * Decisions routes — backend API for Decisions & Anomaly Tracker (Paper Trading + Anomaly Tracker)
 * Mounted under /api/v1/decisions and /api/v1/journal
 * Zgodne z kontraktem DecisionsView.jsx: GET /api/v1/decisions?engine=all
 */

import express from 'express';
import { execFile } from 'child_process';
import fs from 'fs';

const PY_READER = `
import sqlite3, json, sys, os

lb_path = path.join(__dirname, '..', 'data', 'forward_lilben', 'lb.sqlite')
obs_path = path.join(__dirname, '..', 'data', 'observations', 'obs.sqlite')
anom_file = path.join(__dirname, '..', 'anomalies.json')
ichi_path = os.environ.get('HL_ICHIMOKU_RSI_DB', path.join(__dirname, '..', 'data', 'ichimoku_rsi', 'ichimoku_rsi.sqlite'))

res = {
    'ts': '',
    'summary': {
        'totalTrades': 0,
        'openPositions': 0,
        'winningTrades': 0,
        'winRate': 0.0,
        'totalPnlPct': 0.0,
        'totalAnomalies': 0
    },
    'positions': [],
    'signals': [],
    'anomalies': [],
    'v34': None,
    'ichimoku_rsi': None
}

# 1. Forward Lil Ben (Positions + Signals)
if os.path.exists(lb_path):
    try:
        conn = sqlite3.connect(lb_path)
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()

        cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
        tables = [t[0] for t in cur.fetchall()]

        # Positions
        if 'positions' in tables:
            cur.execute("SELECT * FROM positions ORDER BY id DESC")
            raw_positions = [dict(r) for r in cur.fetchall()]
            mapped_positions = []
            for p in raw_positions:
                mapped = {
                    'id': p.get('id'),
                    'engine': 'lilben',
                    'strategy': p.get('detector') or 'LIL_BEN',
                    'token': p.get('token'),
                    'side': p.get('side'),
                    'entry_price': p.get('entry_price'),
                    'exit_price': p.get('exit_price'),
                    'net_pct': p.get('net_pct'),
                    'gross_pct': p.get('gross_pct'),
                    'R': p.get('R'),
                    'status': (p.get('status') or 'CLOSED').upper(),
                    'opened_utc': p.get('opened_utc'),
                    'closed_utc': p.get('closed_utc')
                }
                mapped_positions.append(mapped)
            res['positions'] = mapped_positions

        # Signals
        if 'signals' in tables:
            cur.execute("SELECT * FROM signals ORDER BY id DESC LIMIT 50")
            raw_signals = [dict(r) for r in cur.fetchall()]
            mapped_signals = []
            for s in raw_signals:
                mapped = {
                    'id': s.get('id'),
                    'engine': 'lilben',
                    'token': s.get('token'),
                    'direction': s.get('side'),
                    'action': s.get('action') or 'SIGNAL',
                    'price': s.get('proximal') or s.get('distal'),
                    'stage': s.get('action') or 'ARMED',
                    'score': s.get('score'),
                    'score_trend': None,
                    'score_extremity': None,
                    'score_flow': None,
                    'reason': s.get('reason'),
                    'ts': s.get('trigger_ts') or s.get('ts')
                }
                mapped_signals.append(mapped)
            res['signals'] = mapped_signals

        # Obliczenie statystyk summary
        total_closed = len(res['positions'])
        wins = sum(1 for p in res['positions'] if (p.get('net_pct') or 0) > 0)
        win_rate = round((wins / total_closed) * 100, 1) if total_closed > 0 else 0.0
        total_pnl_pct = sum(p.get('net_pct') or 0.0 for p in res['positions'])

        res['summary'] = {
            'totalTrades': total_closed,
            'openPositions': sum(1 for p in res['positions'] if p.get('status') == 'OPEN'),
            'winningTrades': wins,
            'winRate': win_rate,
            'totalPnlPct': round(total_pnl_pct, 2),
            'totalAnomalies': 0
        }

        conn.close()
    except Exception as e:
        res['lilben_error'] = str(e)

# 2. Anomalie
if os.path.exists(anom_file):
    try:
        with open(anom_file, 'r', encoding='utf-8') as f:
            d = json.load(f)
            res['anomalies'] = d if isinstance(d, list) else d.get('anomalies', [])
    except Exception as e:
        res['anomalies_error'] = str(e)
elif os.path.exists(obs_path):
    try:
        conn_obs = sqlite3.connect(obs_path)
        conn_obs.row_factory = sqlite3.Row
        cur_obs = conn_obs.cursor()
        cur_obs.execute("SELECT name FROM sqlite_master WHERE type='table'")
        obs_tables = [t[0] for t in cur_obs.fetchall()]
        if 'anomalies' in obs_tables:
            cur_obs.execute("SELECT * FROM anomalies ORDER BY rowid DESC LIMIT 50")
            res['anomalies'] = [dict(r) for r in cur_obs.fetchall()]
        conn_obs.close()
    except Exception as e:
        pass

res['summary']['totalAnomalies'] = len(res['anomalies'])

# 3. Ichimoku + RSI — top konfluencje multi-TF (READ-ONLY)
if os.path.exists(ichi_path):
    try:
        conn_ichi = sqlite3.connect('file:%s?mode=ro' % ichi_path, uri=True)
        conn_ichi.row_factory = sqlite3.Row
        cur_ichi = conn_ichi.cursor()
        cur_ichi.execute("SELECT name FROM sqlite_master WHERE type='table'")
        ichi_tables = [t[0] for t in cur_ichi.fetchall()]

        ichi = {'exists': True, 'db': ichi_path, 'confluence': [], 'signals': [],
                'summary': {}, 'last_run': None}

        if 'confluence' in ichi_tables:
            cur_ichi.execute(
                "SELECT * FROM confluence ORDER BY COALESCE(confluence_score, 0) DESC LIMIT 20")
            ichi['confluence'] = [dict(r) for r in cur_ichi.fetchall()]
        if 'signals' in ichi_tables:
            try:
                cur_ichi.execute(
                    "SELECT * FROM signals WHERE status = 'ACTIVE' "
                    "ORDER BY COALESCE(signal_score, 0) DESC LIMIT 50")
                ichi['signals'] = [dict(r) for r in cur_ichi.fetchall()]
            except sqlite3.Error:
                # starszy schemat bez kolumny status - bierz ostatni run
                cur_ichi.execute(
                    "SELECT * FROM signals WHERE run_id = (SELECT MAX(run_id) FROM signals) "
                    "ORDER BY token ASC LIMIT 50")
                ichi['signals'] = [dict(r) for r in cur_ichi.fetchall()]
        if 'runs' in ichi_tables:
            cur_ichi.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1")
            rr = cur_ichi.fetchone()
            if rr is not None:
                ichi['last_run'] = dict(rr)

        ichi['summary'] = {
            'active_signals': len(ichi['signals']),
            'confluence_tokens': len(set(c.get('token') for c in ichi['confluence'] if c.get('token')))
        }
        res['ichimoku_rsi'] = ichi
        conn_ichi.close()
    except Exception as e:
        res['ichimoku_rsi'] = {'exists': os.path.exists(ichi_path), 'db': ichi_path,
                               'confluence': [], 'signals': [], 'summary': {},
                               'last_run': None, 'error': str(e)}

# 4. v34 — klucz zachowany dla kompatybilnosci wstecznej (null gdy brak)
v34_path = path.join(__dirname, '..', 'data', 'forward_v34', 'v34.sqlite')
if os.path.exists(v34_path):
    res['v34'] = {'exists': True, 'db': v34_path}
else:
    res['v34'] = None

print(json.dumps(res))
`;

function queryData(cb) {
  execFile('python3', ['-c', PY_READER], { timeout: 5000 }, (err, stdout, stderr) => {
    if (err) {
      return cb(err);
    }
    try {
      const parsed = JSON.parse(stdout);
      parsed.ts = new Date().toISOString();
      cb(null, parsed);
    } catch (parseErr) {
      cb(parseErr);
    }
  });
}

export function setupDecisionsRoutes(app) {
  const router = express.Router();

  // Główny endpoint wołany przez DecisionsView: GET /api/v1/decisions
  router.get('/', (req, res) => {
    queryData((err, data) => {
      if (err) {
        return res.status(500).json({ error: 'Błąd pobierania danych decyzji', details: err.message });
      }
      res.json(data);
    });
  });

  router.get('/paper', (req, res) => {
    queryData((err, data) => {
      if (err) {
        return res.status(500).json({ error: 'Błąd pobierania danych paper tradingu', details: err.message });
      }
      res.json({
        ts: data.ts,
        summary: data.summary,
        positions: data.positions || [],
        signals: data.signals || []
      });
    });
  });

  router.get('/anomalies', (req, res) => {
    queryData((err, data) => {
      if (err) {
        return res.status(500).json({ error: 'Błąd pobierania anomalii', details: err.message });
      }
      res.json({
        ts: data.ts,
        count: (data.anomalies || []).length,
        data: data.anomalies || []
      });
    });
  });

  app.use('/api/v1/decisions', router);
  app.use('/api/v1/journal', router);
  app.use('/decisions', router);
}
