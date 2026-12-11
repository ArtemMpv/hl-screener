/**
 * paperMetrics_selftest.mjs — karta t_67696dd7: `by_setup` + `alert_bez_zlecenia`.
 *
 * Testy:
 *   M1  czyste funkcje: setupModule (detector > engine, kombinacje),
 *   M2  setupCell: n/wr/pf/avg_r/expectancy_pct/equity_pct na znanych wierszach,
 *   M3  bySetupFromRows: klucze <modul> i <modul>.<tf>, komorki z n>0 i WR,
 *   M4  alertsWithoutOrder: suma powodow == total_alerts - otwarte,
 *   M5  API /api/v1/paper/stats: `by_setup` i `alert_bez_zlecenia` obecne,
 *   M6  API: suma equity_pct w by_setup == realized_weighted_pct (spojnosc),
 *   M7  API: stare pola stats NIE zmienione (zgodne z /paper/positions).
 *
 * Usage:
 *   node backend/paperMetrics_selftest.mjs              # fixture (dane wlasne)
 *   OBS_DB_REAL=/path/obs.sqlite node ...               # prawdziwa baza (VPS kopia)
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'papermetrics-'))
const OBS_DB = path.join(TMP, 'obs.sqlite')
const DATA_DIR = path.join(TMP, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })

process.env.OBS_DB = OBS_DB
process.env.OBS_DIR = path.join(ROOT, 'observations')
process.env.DATA_DIR = DATA_DIR
process.env.OBS_DATA_DIR = DATA_DIR
process.env.PAPER_CRONTAB = path.join(TMP, 'crontab-brak')

const { setupModule, bySetupFromRows, alertsWithoutOrder, setupCell } =
  await import(path.join(HERE, 'paperMetrics.js'))

let fail = 0
function check(name, cond, detail = '') {
  if (cond) console.log('PASS  ' + name + (detail ? '  [' + detail + ']' : ''))
  else { console.log('FAIL  ' + name + (detail ? '  [' + detail + ']' : '')); fail++ }
}
function near(a, b, tol = 1e-6) {
  const x = Number(a), y = Number(b)
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= tol
}

// ── baza ─────────────────────────────────────────────────────────────────────
const REAL = process.env.OBS_DB_REAL
const con = new DatabaseSync(OBS_DB)
if (REAL) {
  // kopia prawdziwej bazy (VPS) — tylko odczyt, bez WAL (bezpieczna kopia).
  con.exec(`ATTACH DATABASE '${REAL.replace(/'/g, "''")}' AS real`)
  for (const t of ['observations', 'paper_positions', 'paper_decisions', 'paper_orders']) {
    try { con.exec(`CREATE TABLE ${t} AS SELECT * FROM real.${t}`) } catch (e) { /* brak */ }
  }
  console.log('[fixture] uzyto kopii prawdziwej bazy: ' + REAL)
} else {
  con.exec('PRAGMA journal_mode=WAL')
  con.exec(`CREATE TABLE IF NOT EXISTS observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL, kind TEXT, source TEXT, token TEXT, tf TEXT,
    direction TEXT, stage INTEGER, score_q REAL, status TEXT, obs_status TEXT,
    context_json TEXT, outcome TEXT, outcome_ts INTEGER, outcome_price REAL,
    comment_count INTEGER DEFAULT 0)`)
  con.exec(fs.readFileSync(path.join(ROOT, 'observations', 'schema_paper.sql'), 'utf8'))
  const NOW = Date.now(), H = 3600_000
  const insObs = con.prepare(`INSERT INTO observations
    (id, ts, kind, source, token, tf, direction, stage, score_q, status, obs_status, context_json, comment_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)`)
  const ctx = o => JSON.stringify(o)
  // 1: alert T2 ichimoku_rsi -> pozycja (otwarta)
  insObs.run(1, NOW - 2 * H, 'alert', 'engine', 'BTC', '1h', 'LONG', 6, 72, 'nowa', 'do_rozliczenia',
    ctx({ tier: 'T2', engine: 'ichimoku_rsi', detector: 'ichimoku_rsi', plan_state: 'CZEKA' }))
  // 2: alert T2 forward_lilben -> pozycja zamknieta wygrana
  insObs.run(2, NOW - 2 * H, 'alert', 'engine', 'ETH', '3h', 'SHORT', 6, 70, 'nowa', 'do_rozliczenia',
    ctx({ tier: 'T2', engine: 'forward_lilben', detector: 'forward_lilben' }))
  // 3: alert T0 (triage odrzucil) — brak pozycji, brak decyzji
  insObs.run(3, NOW - 2 * H, 'alert', 'engine', 'SOL', '1h', 'LONG', 6, 40, 'nowa', 'do_rozliczenia',
    ctx({ tier: 'T0', engine: 'ichimoku_rsi', detector: 'ichimoku_rsi' }))
  // 4: alert T2 bez planu — decyzja skip 'brak planu'
  insObs.run(4, NOW - 2 * H, 'alert', 'engine', 'XRP', '1h', 'LONG', 6, 55, 'nowa', 'do_rozliczenia',
    ctx({ tier: 'T2', engine: 'ichimoku_rsi', detector: 'ichimoku_rsi' }))
  // 5: alert T2 w kolejce — skip 'nie aktywowane'
  insObs.run(5, NOW - 2 * H, 'alert', 'engine', 'DOGE', '4h', 'LONG', 6, 58, 'nowa', 'do_rozliczenia',
    ctx({ tier: 'T2', engine: 'bollinger_confirm', detector: 'bollinger_confirm' }))
  // 6: alert T2 po oknie — skip 'poza TTL planu'
  insObs.run(6, NOW - 2 * H, 'alert', 'engine', 'ADA', '1d', 'LONG', 6, 60, 'nowa', 'do_rozliczenia',
    ctx({ tier: 'T2', engine: 'forward_lilben', detector: 'forward_lilben' }))
  // 7: obserwacja NIE-alert (nie liczy sie)
  insObs.run(7, NOW - 2 * H, 'struktura', 'engine', 'AVAX', '1h', 'LONG', 3, 30, 'nowa', 'do_rozliczenia',
    ctx({ tier: 'T1', engine: 'ichimoku_rsi' }))
  const insPos = con.prepare(`INSERT INTO paper_positions
    (obs_id, token, tf, side, entry, sl, tp1, tp2, size_pct, opened_ts, closed_ts,
     exit_price, exit_reason, pnl_pct, fees_pct, funding_pct, r_multiple, risk_sl, leg, track)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  // obs 1 — otwarta pozycja ichimoku 1h
  insPos.run(1, 'BTC', '1h', 'LONG', 100, 97, 106, 110, 2.0, NOW - 10 * H, null,
    null, null, null, 0, 0, null, 97, 'entry', 'auto')
  // obs 2 — zamknieta wygrana lilben 3h
  insPos.run(2, 'ETH', '3h', 'SHORT', 50, 52, 45, 42, 2.0, NOW - 9 * H, NOW - 5 * H,
    45, 'tp1', 5.0, 0.09, 0.02, 1.0, 52, 'entry', 'auto')
  const insDec = con.prepare(`INSERT INTO paper_decisions
    (obs_id, run_ts, decision, reason, detail, token, tf, side, score_q, track)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
  insDec.run(4, NOW - 1 * H, 'skip', 'brak planu', 'plan_state=CZEKA', 'XRP', '1h', 'LONG', 55, 'auto')
  insDec.run(5, NOW - 1 * H, 'skip', 'nie aktywowane', 'bars=0', 'DOGE', '4h', 'LONG', 58, 'auto')
  insDec.run(6, NOW - 1 * H, 'skip', 'poza TTL planu', 'ttl', 'ADA', '1d', 'LONG', 60, 'auto')
  console.log('[fixture] uzyto danych wlasnych (fixture)')
}

// ── M1: setupModule ──────────────────────────────────────────────────────────
check('M1 detector ma pierwszenstwo przed engine',
  setupModule({ detector: 'forward_lilben', engine: 'ichimoku_rsi' }) === 'forward_lilben')
check('M1 engine jako fallback',
  setupModule({ engine: 'ichimoku_rsi' }) === 'ichimoku_rsi')
check('M1 kombinacja bierze PIERWSZY znany token',
  setupModule({ engine: 'bollinger_confirm,ichimoku_rsi' }) === 'bollinger_confirm')
check('M1 nieznany modul -> inny',
  setupModule({ engine: 'triage' }) === 'inny')
check('M1 pusty kontekst -> inny', setupModule({}) === 'inny')

// ── M2: setupCell ────────────────────────────────────────────────────────────
const rowsM2 = [
  { closed_ts: 1, pnl_pct: 5, size_pct: 2, r_multiple: 1 },
  { closed_ts: 2, pnl_pct: -2, size_pct: 2, r_multiple: -1 },
  { closed_ts: null, pnl_pct: null, size_pct: 1, r_multiple: null },
]
const c2 = setupCell(rowsM2)
check('M2 n = zamkniete (2), n_open = 1', c2.n === 2 && c2.n_open === 1, JSON.stringify(c2))
check('M2 wr = 50%', c2.wr === 50, String(c2.wr))
check('M2 pf = 5/2 = 2.5', near(c2.pf, 2.5), String(c2.pf))
check('M2 avg_r = 0', near(c2.avg_r, 0), String(c2.avg_r))
// equity: 5*0.02 + (-2)*0.02 = 0.06 ; expectancy = 0.03
check('M2 equity_pct = 0.06', near(c2.equity_pct, 0.06), String(c2.equity_pct))
check('M2 expectancy_pct = 0.03', near(c2.expectancy_pct, 0.03), String(c2.expectancy_pct))
check('M2 pusty zestaw -> n=0, wr=null, pf=null',
  setupCell([]).n === 0 && setupCell([]).wr === null && setupCell([]).pf === null)

// ── M3: bySetupFromRows ──────────────────────────────────────────────────────
const rowsM3 = [
  { modul: 'ichimoku_rsi', tf: '1h', closed_ts: 1, pnl_pct: 4, size_pct: 1, r_multiple: 1 },
  { modul: 'ichimoku_rsi', tf: '1h', closed_ts: 2, pnl_pct: -1, size_pct: 1, r_multiple: -1 },
  { modul: 'ichimoku_rsi', tf: '3h', closed_ts: 3, pnl_pct: 2, size_pct: 1, r_multiple: 0.5 },
  { modul: 'forward_lilben', tf: '2h', closed_ts: 4, pnl_pct: 3, size_pct: 1, r_multiple: 1 },
  { modul: 'forward_lilben', tf: '2h', closed_ts: null, pnl_pct: null, size_pct: 1, r_multiple: null },
  // modul TYLKO z otwartymi pozycjami -> nie ma komorki (n=0)
  { modul: 'bollinger_confirm', tf: '4h', closed_ts: null, pnl_pct: null, size_pct: 1, r_multiple: null },
]
const bs = bySetupFromRows(rowsM3)
check('M3 klucz modulu obecny', !!bs['ichimoku_rsi'], Object.keys(bs.modules || {}).join(','))
check('M3 klucz modul.tf obecny', !!bs['ichimoku_rsi.1h'] && !!bs['ichimoku_rsi.3h'])
check('M3 komorka ma n>0 i wr', bs['ichimoku_rsi'].n === 3 && bs['ichimoku_rsi'].wr !== null)
check('M3 modul z samymi otwartymi NIE jest wypisywany',
  bs['bollinger_confirm'] === undefined && bs['bollinger_confirm.4h'] === undefined)
check('M3 equity_pct modulu = suma komorek TF',
  near(bs['ichimoku_rsi'].equity_pct,
    Number((bs['ichimoku_rsi.1h'].equity_pct + bs['ichimoku_rsi.3h'].equity_pct).toFixed(4))),
  `${bs['ichimoku_rsi'].equity_pct}`)

// ── M4: alertsWithoutOrder ───────────────────────────────────────────────────
const aw = alertsWithoutOrder({
  alerts: [{ id: 1, tier: 'T2' }, { id: 2, tier: 'T0' }, { id: 3, tier: 'T2' },
    { id: 4, tier: 'T2' }, { id: 5, tier: 'T2' }],
  withPos: new Set([1]),
  decisions: new Map([[3, { decision: 'skip', reason: 'brak planu' }],
    [4, { decision: 'skip', reason: 'nie aktywowane' }],
    [5, { decision: 'skip', reason: 'poza TTL planu' }]]),
})
check('M4 total_alerts = 5', aw.total_alerts === 5, String(aw.total_alerts))
check('M4 otwarte = 1 (ma pozycje)', aw.otwarte === 1, String(aw.otwarte))
check('M4 tier=1, brak_planu=1, kolejka=1, poza_oknem=1',
  aw.pominiete.tier === 1 && aw.pominiete.brak_planu === 1
  && aw.pominiete.kolejka === 1 && aw.pominiete.poza_oknem === 1,
  JSON.stringify(aw.pominiete))
check('M4 suma powodow == total_alerts - otwarte',
  aw.pominiete_total === aw.total_alerts - aw.otwarte && aw.spojne === true,
  `${aw.pominiete_total} vs ${aw.total_alerts - aw.otwarte}`)

// ── M5-M7: API ───────────────────────────────────────────────────────────────
const routes = []
const app = {
  use() {}, get(p, h) { routes.push({ m: 'get', p, h }) },
  post() {}, put() {}, patch() {}, delete() {},
}
const { setupObservationsRoutes } = await import(path.join(HERE, 'observationsRoutes.js'))
setupObservationsRoutes(app)
async function call(p, query = {}) {
  const r = routes.find(x => x.m === 'get' && (x.p === p || (Array.isArray(x.p) && x.p.includes(p))))
  if (!r) throw new Error('brak trasy ' + p)
  let out = null
  const res = { statusCode: 200, set() { return this }, status(c) { this.statusCode = c; return this },
    json(b) { out = b; return this } }
  await r.h({ query, params: {}, body: {}, get: () => undefined }, res)
  return out
}
const st = await call('/api/v1/paper/stats')
check('M5 stats.by_setup obecne', !!st.by_setup, Object.keys(st.by_setup || {}).join(','))
check('M5 stats.alert_bez_zlecenia obecne', !!st.alert_bez_zlecenia)
if (st.by_setup) {
  const cells = Object.entries(st.by_setup).filter(([k]) => k !== 'modules'
    && k !== 'module_tf' && k !== 'definitions')
  check('M5 kazda komorka ma n>0 i wr != null',
    cells.length > 0 && cells.every(([, c]) => c.n > 0 && c.wr !== null),
    cells.map(([k, c]) => `${k}:n=${c.n},wr=${c.wr}`).join(' '))
  const hasMod = cells.some(([k]) => !k.includes('.'))
  const hasTf = cells.some(([k]) => k.includes('.'))
  check('M5 sa klucze modul i modul.tf', hasMod && hasTf)
  const sumEq = cells.filter(([k]) => !k.includes('.'))
    .reduce((s, [, c]) => s + Number(c.equity_pct || 0), 0)
  check('M6 suma equity_pct (moduly) == realized_weighted_pct (1e-3)',
    near(sumEq, st.realized_weighted_pct, 1e-3),
    `${sumEq.toFixed(4)} vs ${st.realized_weighted_pct}`)
}
if (st.alert_bez_zlecenia) {
  const a = st.alert_bez_zlecenia
  const sumPow = Object.values(a.pominiete).reduce((x, y) => x + y, 0)
  check('M5 suma powodow == total_alerts - otwarte',
    sumPow === a.total_alerts - a.otwarte && a.spojne === true,
    `${sumPow} vs ${a.total_alerts - a.otwarte}`)
  check('M5 sa cztery wymagane powody',
    ['tier', 'brak_planu', 'kolejka', 'poza_oknem'].every(k => k in a.pominiete))
}
// M7: stare pola stats — equity_start/realized/max_dd obecne i sensowne
check('M7 stare pola stats obecne i niezmienione',
  st.equity_start === 100 && typeof st.realized_weighted_pct === 'number'
  && typeof st.max_drawdown_pct === 'number' && typeof st.expectancy_weighted !== 'undefined',
  `eq_start=${st.equity_start} realized=${st.realized_weighted_pct} mdd=${st.max_drawdown_pct}`)

console.log('\n' + (fail === 0 ? 'ALL PASS' : fail + ' FAILURES'))
process.exit(fail === 0 ? 0 : 1)
