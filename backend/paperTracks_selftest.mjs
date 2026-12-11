// selftest for observationsRoutes.js — SCIEZKI PAPER TRADINGU (karta t_c718addd).
//
// Co sprawdza:
//   S1  kolejka przegladu: GET /api/v1/paper/review zwraca wpis
//       pending_review z poziomami planu, kontekstem obserwacji i licznikami,
//   S2  approve: POST /api/v1/paper/review/:id {action:'approve'} zatwierdza
//       zlecenie (status='approved'), poziomy korekty laduja w zleceniu ORAZ
//       w audycie `obs_level_overrides` (source='paper_review') + w
//       observations.context_json.levels_override; POZYCJA NIE POWSTAJE
//       (decyduje Python po sprawdzeniu post-only),
//   S3  walidacja geometrii: SL po zlej stronie wejscia => 422 (ta sama
//       funkcja co korekta z wykresu),
//   S4  reject => status 'rejected' + powód,
//   S5  statystyki: /api/v1/paper/stats ma blok `tracks` z DWOMA sciezkami
//       (rowniez gdy jedna ma zero pozycji) i per-sciezka win_rate/PnL/R,
//   S6  /api/v1/paper/positions?track=... filtruje po sciezce i zawsze
//       dokleja `by_track` (porownanie niezalezne od filtra),
//   S7  approve na zleceniu 'filled' => 409 (nie da sie zatwierdzic wyniku).
//
// Usage: node backend/paperTracks_selftest.mjs
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'papertracks-'))
const OBS_DB = path.join(TMP, 'obs.sqlite')
const DATA_DIR = path.join(TMP, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })

// Modul czyta sciezki przy imporcie -> env MUSI byc ustawiony PRZED importem.
process.env.OBS_DB = OBS_DB
process.env.OBS_DIR = path.join(ROOT, 'observations')
process.env.DATA_DIR = DATA_DIR
process.env.OBS_DATA_DIR = DATA_DIR

// --- baza: prawdziwy schema_paper.sql (bez kopiowania DDL do testu) --------
const con = new DatabaseSync(OBS_DB)
con.exec('PRAGMA journal_mode=WAL')
con.exec(`CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL, kind TEXT, source TEXT, token TEXT, tf TEXT,
  direction TEXT, stage INTEGER, score_q REAL, status TEXT, obs_status TEXT,
  context_json TEXT, outcome TEXT, outcome_ts INTEGER, outcome_price REAL,
  comment_count INTEGER DEFAULT 0)`)
con.exec(fs.readFileSync(path.join(ROOT, 'observations', 'schema_paper.sql'), 'utf8'))

const NOW = Date.now()
const H = 3600_000
con.prepare(`INSERT INTO observations
  (id, ts, kind, source, token, tf, direction, stage, score_q, status,
   obs_status, context_json, comment_count)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
  101, NOW - 2 * H, 'alert', 'engine', 'BTC', '1h', 'LONG', 6, 72,
  'nowa', 'do_rozliczenia',
  JSON.stringify({
    tier: 'T2', plan_state: 'CZEKA', engine: 'ichimoku_rsi', score_final: 61.4,
    plan: { entry: 100, entry_trigger: 101, sl: 97, tp1: 106, tp2: 110,
      variant: 'v2', state: 'WAIT', plan_ts: NOW - 3 * H,
      plan_expires_ts: NOW + 20 * H },
  }))

// Pozycje obu sciezek: auto zamknieta na plus, reviewed zamknieta na minus.
const ins = con.prepare(`INSERT INTO paper_positions
  (obs_id, token, tf, side, entry, sl, tp1, tp2, size_pct, opened_ts, closed_ts,
   exit_price, exit_reason, pnl_pct, fees_pct, funding_pct, r_multiple,
   risk_sl, leg, track)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
ins.run(1, 'ETH', '1h', 'LONG', 100, 97, 106, 110, 2.0, NOW - 10 * H,
  NOW - 4 * H, 106, 'tp1;entry=v2', 5.5, 0.09, 0.02, 2.0, 97, 'entry', 'auto')
ins.run(2, 'SOL', '1h', 'SHORT', 50, 52, 45, 42, 2.0, NOW - 9 * H,
  NOW - 3 * H, 52, 'sl;entry=pm_review', -3.8, 0.09, 0.01, -1.0, 52,
  'entry', 'artem_reviewed')
ins.run(3, 'ETH', '1h', 'LONG', 100, 97, 106, 110, 2.0, NOW - 2 * H,
  null, null, 'OPEN:entry=v2;act=1', null, 0, 0, null, 97, 'entry', 'auto')

con.prepare(`INSERT INTO paper_orders
  (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
   plan_entry, plan_sl, plan_tp1, plan_tp2, rr, score_q, engine, created_ts,
   expires_ts)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  101, 'BTC', '1h', 'LONG', 'artem_reviewed', 'pending_review',
  100, 97, 106, 110, 101, 100, 97, 106, 110, 2.0, 72, 'ichimoku_rsi',
  NOW - 2 * H, NOW + 20 * H)
con.close()

// --- fake express ----------------------------------------------------------
const routes = []
const app = {
  get(paths, handler) {
    for (const p of (Array.isArray(paths) ? paths : [paths])) routes.push({ method: 'get', path: p, handler })
  },
  post(paths, handler) {
    for (const p of (Array.isArray(paths) ? paths : [paths])) routes.push({ method: 'post', path: p, handler })
  },
  put() {}, patch() {}, delete() {},
}

function call(method, p, { query = {}, params = {}, body = null } = {}) {
  const route = routes.find(r => r.method === method && r.path === p)
  if (!route) throw new Error(`brak trasy ${method.toUpperCase()} ${p}`)
  let out = null
  const res = {
    statusCode: 200,
    headers: {},
    set(k, v) { this.headers[k] = v; return this },
    status(c) { this.statusCode = c; return this },
    json(b) { out = b; return this },
  }
  route.handler({ query, params, body: body || {}, get: () => undefined }, res)
  return { status: res.statusCode, body: out }
}

let fail = 0
function check(name, cond, detail = '') {
  if (cond) console.log('PASS  ' + name + (detail ? '  [' + detail + ']' : ''))
  else { console.log('FAIL  ' + name + (detail ? '  [' + detail + ']' : '')); fail++ }
}

const { setupObservationsRoutes } = await import(path.join(HERE, 'observationsRoutes.js'))
setupObservationsRoutes(app)

check('trasy kolejki zarejestrowane', routes.some(r => r.path === '/api/v1/paper/review')
  && routes.some(r => r.method === 'post' && r.path === '/api/v1/paper/review/:id'),
  routes.filter(r => r.path.includes('paper')).map(r => r.path).join(','))

// ---- S1: kolejka ----------------------------------------------------------
let r = call('get', '/api/v1/paper/review')
check('GET /api/v1/paper/review → 200', r.status === 200, 'status=' + r.status)
check('schema_version 1.0', r.body.schema_version === '1.0', String(r.body.schema_version))
check('jeden wpis w kolejce', r.body.orders.length === 1, 'n=' + r.body.orders.length)
const ord = r.body.orders[0]
check('status pending_review', ord.status === 'pending_review', ord.status)
check('poziomy planu w zleceniu', ord.entry === 100 && ord.sl === 97 && ord.tp1 === 106,
  `${ord.entry}/${ord.sl}/${ord.tp1}`)
check('review_levels z planu', ord.review_levels.entry === 100 && ord.review_levels.tp2 === 110,
  JSON.stringify(ord.review_levels))
check('kontekst obserwacji (silnik/score)', ord.obs && ord.obs.engine === 'ichimoku_rsi'
  && ord.obs.score_final === 61.4, JSON.stringify(ord.obs))
check('liczniki statusow', r.body.counts.pending_review === 1, JSON.stringify(r.body.counts))
check('poziomy nie skorygowane', ord.levels_corrected === false, String(ord.levels_corrected))

// ---- S2: approve z korekta ------------------------------------------------
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(ord.id) }, body: { action: 'approve', entry: 99.5, sl: 96.5, tp1: 105, tp2: 109, note: 'korekta z wykresu' } })
check('approve → 200', r.status === 200, 'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200))
check('status po approve = approved', r.body.order && r.body.order.status === 'approved',
  r.body.order && r.body.order.status)
check('poziomy po korekcie', r.body.order.entry === 99.5 && r.body.order.sl === 96.5,
  `${r.body.order.entry}/${r.body.order.sl}`)
check('RR przeliczone', Math.abs((r.body.rr.tp1 || 0) - (105 - 99.5) / (99.5 - 96.5)) < 1e-9,
  JSON.stringify(r.body.rr))
check('korekta oznaczona', r.body.order.levels_corrected === true)
check('override_id zapisany', Number.isFinite(r.body.override_id), String(r.body.override_id))

const dbCheck = new DatabaseSync(OBS_DB, { readOnly: true })
const ovr = dbCheck.prepare('SELECT * FROM obs_level_overrides WHERE obs_id=101 ORDER BY id DESC LIMIT 1').get()
check('audyt korekty w obs_level_overrides', ovr && ovr.source === 'paper_review'
  && Number(ovr.entry) === 99.5, ovr && `${ovr.entry}/${ovr.sl} source=${ovr.source}`)
const ctxAfter = JSON.parse(dbCheck.prepare('SELECT context_json FROM observations WHERE id=101').get().context_json)
check('context_json.levels_override zaktualizowany',
  ctxAfter.levels_override && Number(ctxAfter.levels_override.entry) === 99.5,
  JSON.stringify(ctxAfter.levels_override))
const posCount = dbCheck.prepare("SELECT COUNT(*) n FROM paper_positions WHERE track='artem_reviewed' AND token='BTC'").get().n
check('approve NIE tworzy pozycji (czeka na post-only)', Number(posCount) === 0, 'n=' + posCount)
dbCheck.close()

// ---- S3: walidacja geometrii ---------------------------------------------
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(ord.id) }, body: { action: 'approve', sl: 200 } })
check('SL po zlej stronie → 422', r.status === 422, 'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 150))
check('komunikat o stronie SL', String(r.body.error || '').includes('SL'),
  String(r.body.error || ''))

// ---- S5: statystyki per sciezka -----------------------------------------
r = call('get', '/api/v1/paper/stats')
check('GET /api/v1/paper/stats → 200', r.status === 200, 'status=' + r.status)
const tracks = r.body.tracks || []
check('dwie sciezki w stats', tracks.length >= 2, tracks.map(t => t.track).join(','))
const auto = tracks.find(t => t.track === 'auto') || {}
const rev = tracks.find(t => t.track === 'artem_reviewed') || {}
check('auto: 1 zamknieta, win_rate 100', auto.closed === 1 && auto.win_rate === 100,
  `closed=${auto.closed} wr=${auto.win_rate}`)
check('auto: PnL sumy z zamknietych', Math.abs((auto.pnl_sum_pct || 0) - 5.5) < 1e-6,
  String(auto.pnl_sum_pct))
check('artem_reviewed: 1 zamknieta, win_rate 0', rev.closed === 1 && rev.win_rate === 0,
  `closed=${rev.closed} wr=${rev.win_rate}`)
check('artem_reviewed: PnL ujemny', Math.abs((rev.pnl_sum_pct || 0) + 3.8) < 1e-6,
  String(rev.pnl_sum_pct))
check('artem_reviewed: avg R -1.0', Math.abs((rev.avg_r || 0) + 1.0) < 1e-6, String(rev.avg_r))
check('licznik kolejki w stats', (r.body.orders || {}).pending_review === undefined
  || (r.body.orders || {}).pending_review >= 0, JSON.stringify(r.body.orders))
r = call('get', '/api/v1/paper/stats', { query: { track: 'artem_reviewed' } })
check('stats?track=artem_reviewed zaweza liczby', r.body.track === 'artem_reviewed'
  && r.body.closed === 1 && r.body.open === 0, `closed=${r.body.closed} open=${r.body.open}`)
check('stats?track=... nadal ma porownanie', (r.body.tracks || []).length >= 2)

// ---- S6: filtr pozycji ---------------------------------------------------
r = call('get', '/api/v1/paper/positions', { query: { status: 'all', track: 'artem_reviewed' } })
check('positions?track=artem_reviewed → tylko ta sciezka',
  r.body.rows.length === 1 && r.body.rows[0].token === 'SOL',
  r.body.rows.map(x => `${x.token}:${x.track}`).join(','))
check('rows maja track_label', r.body.rows[0].track_label.includes('post-only'),
  String(r.body.rows[0].track_label))
check('positions zawsze dokleja by_track', (r.body.by_track.tracks || []).length >= 2,
  (r.body.by_track.tracks || []).map(t => t.track).join(','))
r = call('get', '/api/v1/paper/positions', { query: { status: 'all', track: 'auto' } })
check('positions?track=auto → 2 wiersze', r.body.rows.length === 2,
  r.body.rows.map(x => `${x.token}:${x.track}`).join(','))
r = call('get', '/api/v1/paper/positions', { query: { status: 'all' } })
check('bez filtra → wszystkie 3 wiersze', r.body.rows.length === 3, 'n=' + r.body.rows.length)

// ---- S4: reject ----------------------------------------------------------
const con2 = new DatabaseSync(OBS_DB)
con2.prepare(`INSERT INTO paper_orders
  (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
   plan_entry, plan_sl, plan_tp1, plan_tp2, rr, created_ts, expires_ts)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  102, 'DOGE', '1h', 'SHORT', 'artem_reviewed', 'pending_review',
  50, 52, 45, 42, 49, 50, 52, 45, 42, 2.5, NOW - H, NOW + 10 * H)
con2.close()
r = call('get', '/api/v1/paper/review', { query: { status: 'pending_review' } })
const doge = (r.body.orders || []).find(o => o.token === 'DOGE')
check('drugi wpis w kolejce', !!doge, (r.body.orders || []).map(o => o.token).join(','))
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(doge.id) }, body: { action: 'reject', note: 'za daleko od struktury' } })
check('reject → 200', r.status === 200, 'status=' + r.status)
check('status po reject', r.body.order.status === 'rejected', r.body.order.status)
check('powod odrzucenia zapisany', String(r.body.order.reason || '').includes('za daleko'),
  String(r.body.order.reason))
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(doge.id) }, body: { action: 'approve' } })
check('approve po reject → 409', r.status === 409, 'status=' + r.status)

// ---- S7: approve na filled ----------------------------------------------
const con3 = new DatabaseSync(OBS_DB)
con3.prepare(`INSERT INTO paper_orders
  (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
   plan_entry, plan_sl, plan_tp1, plan_tp2, rr, created_ts, filled_ts, position_id)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  103, 'XRP', '1h', 'LONG', 'artem_reviewed', 'filled',
  1, 0.9, 1.2, 1.4, 1.01, 1, 0.9, 1.2, 1.4, 2.0, NOW - 5 * H, NOW - 4 * H, 999)
const filledId = Number(con3.prepare("SELECT id FROM paper_orders WHERE token='XRP'").get().id)
con3.close()
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(filledId) }, body: { action: 'approve' } })
check('approve na filled → 409', r.status === 409, 'status=' + r.status)

// ---- 404 dla nieznanego id ----------------------------------------------
r = call('post', '/api/v1/paper/review/:id', { params: { id: '99999' }, body: { action: 'approve' } })
check('nieznane id → 404', r.status === 404, 'status=' + r.status)

// ---- S8: korekta linii na wykresie synchronizuje zlecenie PM (t_77ecf736) ---
// Swiece dla BTC/1h, zeby `/chart` realnie policzyl plan (i oddal paper_order).
const CANDLES_BTC = path.join(DATA_DIR, 'BTC', 'perp', 'hyperliquid', '1h')
fs.mkdirSync(CANDLES_BTC, { recursive: true })
const candleRows = []
for (let i = 240; i >= 1; i--) {
  const ts = NOW - i * H
  candleRows.push([ts, 100 + i * 0.01, 101 + i * 0.01, 99 + i * 0.01, 100.5 + i * 0.01, 10])
}
fs.writeFileSync(path.join(CANDLES_BTC, 'data.json'), JSON.stringify(candleRows))

r = call('post', '/api/v1/obs/:id/levels',
  { params: { id: '101' }, body: { tp1: 104, tp2: 108, source: 'chart_drag:tp1' } })
check('korekta TP z wykresu → 200', r.status === 200,
  'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200))
check('override zapisany (chart_drag)', r.body.override && r.body.override.source === 'chart_drag:tp1',
  r.body.override && r.body.override.source)
check('paper_order zsynchronizowane z korekta', r.body.paper_order_synced === true,
  String(r.body.paper_order_synced))
check('tp1 zlecenia = wartosc z wykresu', r.body.paper_order && r.body.paper_order.tp1 === 104,
  r.body.paper_order && String(r.body.paper_order.tp1))
check('tp2 zlecenia = wartosc z wykresu', r.body.paper_order && r.body.paper_order.tp2 === 108,
  r.body.paper_order && String(r.body.paper_order.tp2))
check('entry zlecenia nietkniete przez drag TP', r.body.paper_order && r.body.paper_order.entry === 99.5,
  r.body.paper_order && String(r.body.paper_order.entry))
check('override_id zlecenia = nowa korekta',
  r.body.paper_order && Number(r.body.paper_order.override_id) === Number(r.body.override.id),
  `${r.body.paper_order && r.body.paper_order.override_id} vs ${r.body.override && r.body.override.id}`)
check('RR zlecenia przeliczone', r.body.paper_order
  && Math.abs(Number(r.body.paper_order.rr) - (104 - 99.5) / (99.5 - 96.5)) < 1e-9,
  r.body.paper_order && String(r.body.paper_order.rr))
// ... i widac to samo w /api/v1/obs/:id/chart (badge panelu bocznego)
r = call('get', '/api/v1/obs/:id/chart', { params: { id: '101' } })
check('GET /api/v1/obs/101/chart → 200', r.status === 200, 'status=' + r.status)
check('chart.paper_order niesie poziomy po korekcie',
  r.body.paper_order && r.body.paper_order.tp1 === 104 && r.body.paper_order.tp2 === 108,
  JSON.stringify(r.body.paper_order && { tp1: r.body.paper_order.tp1, tp2: r.body.paper_order.tp2 }))
check('chart.levels zgodne z override (zgodnosc korekta↔wykres)',
  r.body.levels && Number(r.body.levels.tp1) === 104,
  JSON.stringify(r.body.levels))

// zlecenie juz WYPELNIONE = historia decyzji: drag nie zmienia poziomow
const con8 = new DatabaseSync(OBS_DB)
const insObs = con8.prepare(`INSERT INTO observations
  (id, ts, kind, source, token, tf, direction, stage, score_q, status,
   obs_status, context_json, comment_count)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)`)
insObs.run(104, NOW - 3 * H, 'alert', 'engine', 'XRP', '1h', 'LONG', 6, 70,
  'nowa', 'do_rozliczenia', JSON.stringify({ tier: 'T2', plan_state: 'CZEKA',
    plan: { entry: 1, entry_trigger: 1.01, sl: 0.9, tp1: 1.2, tp2: 1.4,
      variant: 'v2', state: 'WAIT', plan_ts: NOW - 4 * H, plan_expires_ts: NOW + 20 * H } }))
insObs.run(105, NOW - 3 * H, 'alert', 'engine', 'ADA', '1h', 'LONG', 6, 70,
  'nowa', 'do_rozliczenia', JSON.stringify({ tier: 'T2', plan_state: 'CZEKA',
    plan: { entry: 1, entry_trigger: 1.01, sl: 0.9, tp1: 1.2, tp2: 1.4,
      variant: 'v2', state: 'WAIT', plan_ts: NOW - 4 * H, plan_expires_ts: NOW + 20 * H } }))
const insOrder = con8.prepare(`INSERT INTO paper_orders
  (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
   plan_entry, plan_sl, plan_tp1, plan_tp2, rr, created_ts, expires_ts)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
insOrder.run(104, 'XRP', '1h', 'LONG', 'artem_reviewed', 'filled',
  1, 0.9, 1.2, 1.4, 1.01, 1, 0.9, 1.2, 1.4, 2.0, NOW - 6 * H, NOW + 20 * H)
insOrder.run(105, 'ADA', '1h', 'LONG', 'auto', 'approved',
  1, 0.9, 1.2, 1.4, 1.01, 1, 0.9, 1.2, 1.4, 2.0, NOW - 6 * H, NOW + 20 * H)
con8.close()
r = call('post', '/api/v1/obs/:id/levels',
  { params: { id: '104' }, body: { tp1: 1.25, tp2: 1.45, source: 'chart_drag:tp1' } })
check('drag na zleceniu filled → korekta zapisana', r.status === 200, 'status=' + r.status)
check('drag NIE zmienia zlecenia filled', r.body.paper_order_synced === false,
  String(r.body.paper_order_synced))
r = call('post', '/api/v1/obs/:id/levels',
  { params: { id: '105' }, body: { tp1: 1.25, tp2: 1.45, source: 'chart_drag:tp1' } })
check('drag na sciezce auto → 200', r.status === 200, 'status=' + r.status)
check('drag NIE rusza sciezki auto', r.body.paper_order_synced === false,
  String(r.body.paper_order_synced))
const dbTracks = new DatabaseSync(OBS_DB, { readOnly: true })
const xrpOrder = dbTracks.prepare("SELECT * FROM paper_orders WHERE obs_id=104").get()
const adaOrder = dbTracks.prepare("SELECT * FROM paper_orders WHERE obs_id=105").get()
check('filled: tp1 zlecenia bez zmian', Number(xrpOrder.tp1) === 1.2, String(xrpOrder.tp1))
check('auto: tp1 zlecenia bez zmian', Number(adaOrder.tp1) === 1.2, String(adaOrder.tp1))
check('auto: track nietknieta', adaOrder.track === 'auto', String(adaOrder.track))
dbTracks.close()

// ---- S9: drag samego TP nie przesuwa `entry` zlecenia (t_77ecf736) --------
// Scenariusz z PROD (order#38 INJ): zlecenie PM ma entry z planu V2 (6.2884),
// a `entry_trigger` planu to 5.5507. Endpoint `/levels` bral wczesniej entry
// z triggera, wiec przeciagniecie SAMEGO TP przesuwalo limit zlecenia.
const con9 = new DatabaseSync(OBS_DB)
con9.prepare(`INSERT INTO observations
  (id, ts, kind, source, token, tf, direction, stage, score_q, status,
   obs_status, context_json, comment_count)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
  106, NOW - 2 * H, 'alert', 'engine', 'INJ', '1d', 'SHORT', 6, 58,
  'nowa', 'do_rozliczenia',
  JSON.stringify({ tier: 'T2', plan_state: 'CZEKA', engine: 'ichimoku_rsi',
    entry: 6.2884, entry_trigger: 5.5507, sl: 7.0261, tp1: 5.1376, tp2: 4.6375,
    plan: { entry: 6.2884, entry_trigger: 5.5507, sl: 7.0261, tp1: 5.1376,
      tp2: 4.6375, variant: 'v2', state: 'WAIT', plan_ts: NOW - 3 * H,
      plan_expires_ts: NOW + 20 * H } }))
con9.prepare(`INSERT INTO paper_orders
  (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
   plan_entry, plan_sl, plan_tp1, plan_tp2, rr, created_ts, expires_ts)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  106, 'INJ', '1d', 'SHORT', 'artem_reviewed', 'approved',
  6.2884, 7.0261, 5.1376, 4.6375, 5.5507, 6.2884, 7.0261, 5.1376, 4.6375,
  1.56, NOW - H, NOW + 20 * H)
con9.close()
r = call('post', '/api/v1/obs/:id/levels',
  { params: { id: '106' }, body: { tp1: 5.0, source: 'chart_drag:tp1' } })
check('drag TP na zleceniu bez korekty → 200', r.status === 200,
  'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 160))
check('entry zlecenia = poziom PM, nie trigger planu',
  r.body.paper_order && r.body.paper_order.entry === 6.2884,
  r.body.paper_order && String(r.body.paper_order.entry))
check('SL zlecenia zachowany', r.body.paper_order && r.body.paper_order.sl === 7.0261,
  r.body.paper_order && String(r.body.paper_order.sl))
check('tp1 zlecenia = wartosc z dragu', r.body.paper_order && r.body.paper_order.tp1 === 5,
  r.body.paper_order && String(r.body.paper_order.tp1))
check('korekta zapisana z entry zlecenia',
  r.body.override && r.body.override.entry === 6.2884,
  r.body.override && String(r.body.override.entry))

// ---- S10: PRE-FLIGHT POST-ONLY przy „Akceptuję" (t_4356016a) --------------
// Limit po złej stronie rynku = taker. Skaner odrzuciłby to dopiero w następnym
// cyklu (do 15 min, na PROD order#63 BRETT: 30 min po kliku PM). Teraz werdykt
// liczy się od razu, tą samą regułą (close ostatniej świecy DOMKNIĘTEJ przed
// decyzją), bez zmiany semantyki fillu (`paper_orders_fill` zostaje właścicielem).
const PEPE_CANDLES = path.join(DATA_DIR, 'PEPE', 'perp', 'hyperliquid', '1h')
fs.mkdirSync(PEPE_CANDLES, { recursive: true })
const pepeRows = []
for (let i = 10; i >= 1; i--) {
  // wszystkie domknięte świece z tym samym close = 0.0100 (cena referencyjna)
  pepeRows.push([NOW - i * H, 0.01, 0.0101, 0.0099, 0.01, 1000])
}
// ...i świeca FORMUJĄCA (flaga forming=1, ts+tf > now) z close 0.05 — gdyby
// pre-flight jej użył, SHORT entry 0.0103 wyszedłby jako taker (look-ahead).
pepeRows.push([NOW - 500, 0.01, 0.05, 0.0099, 0.05, 5, 1])
fs.writeFileSync(path.join(PEPE_CANDLES, 'data.json'), JSON.stringify(pepeRows))

const con10 = new DatabaseSync(OBS_DB)
const insObs10 = con10.prepare(`INSERT INTO observations
  (id, ts, kind, source, token, tf, direction, stage, score_q, status,
   obs_status, context_json, comment_count)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)`)
// 107: PEPE SHORT, entry 0.0098 < cena 0.01 => limit sprzedaży POD rynkiem
insObs10.run(107, NOW - 2 * H, 'alert', 'engine', 'PEPE', '1h', 'SHORT', 6, 60,
  'nowa', 'do_rozliczenia', JSON.stringify({ tier: 'T2', plan_state: 'CZEKA',
    plan: { entry: 0.0098, entry_trigger: 0.0098, sl: 0.0104, tp1: 0.009,
      tp2: 0.0086, variant: 'v2', state: 'WAIT', plan_ts: NOW - 3 * H,
      plan_expires_ts: NOW + 20 * H } }))
// 108: PEPE LONG, entry 0.0102 >= cena 0.01 => limit kupna NAD rynkiem (kolejka)
insObs10.run(108, NOW - 2 * H, 'alert', 'engine', 'PEPE', '1h', 'LONG', 6, 60,
  'nowa', 'do_rozliczenia', JSON.stringify({ tier: 'T2', plan_state: 'CZEKA',
    plan: { entry: 0.0102, entry_trigger: 0.0102, sl: 0.0096, tp1: 0.0112,
      tp2: 0.0118, variant: 'v2', state: 'WAIT', plan_ts: NOW - 3 * H,
      plan_expires_ts: NOW + 20 * H } }))
// 109: PEPE LONG, entry 0.0098 < cena 0.01 => limit kupna POD rynkiem = maker
insObs10.run(109, NOW - 2 * H, 'alert', 'engine', 'PEPE', '1h', 'LONG', 6, 60,
  'nowa', 'do_rozliczenia', JSON.stringify({ tier: 'T2', plan_state: 'CZEKA',
    plan: { entry: 0.0098, entry_trigger: 0.0098, sl: 0.0092, tp1: 0.0108,
      tp2: 0.0114, variant: 'v2', state: 'WAIT', plan_ts: NOW - 3 * H,
      plan_expires_ts: NOW + 20 * H } }))
// 110: token BEZ pliku świec — brak dowodu ceny => nie blokujemy (jak Python
// przy `price is None`: zlecenie czeka, rozstrzyga skaner)
insObs10.run(110, NOW - 2 * H, 'alert', 'engine', 'NOCAND', '1h', 'SHORT', 6, 60,
  'nowa', 'do_rozliczenia', JSON.stringify({ tier: 'T2', plan_state: 'CZEKA',
    plan: { entry: 10, entry_trigger: 10, sl: 11, tp1: 8, tp2: 7,
      variant: 'v2', state: 'WAIT', plan_ts: NOW - 3 * H,
      plan_expires_ts: NOW + 20 * H } }))
// 108 stoi w kolejce przeglądu (ścieżka approve z kolejki)
con10.prepare(`INSERT INTO paper_orders
  (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
   plan_entry, plan_sl, plan_tp1, plan_tp2, rr, created_ts, expires_ts)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  108, 'PEPE', '1h', 'LONG', 'artem_reviewed', 'pending_review',
  0.0102, 0.0096, 0.0112, 0.0118, 0.0102, 0.0102, 0.0096, 0.0112, 0.0118,
  2.5, NOW - 2 * H, NOW + 20 * H)
const order108 = Number(con10.prepare('SELECT id FROM paper_orders WHERE obs_id=108').get().id)
con10.close()

// (a) SHORT z limitem pod rynkiem → 200 (bez 422), ale od razu rejected
r = call('post', '/api/v1/paper/accept', { body: { obs_id: 107 } })
check('accept SHORT pod rynkiem → 200 (bez 422)', r.status === 200,
  'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200))
check('odpowiedź mówi: NIE uzbrojone', r.body.armed === false, String(r.body.armed))
check('zlecenie od razu rejected', r.body.order && r.body.order.status === 'rejected',
  r.body.order && r.body.order.status)
check('reason = post_only_cross (ten sam format co skaner)',
  String(r.body.order && r.body.order.reason).startsWith('post_only_cross (side=SHORT'),
  r.body.order && r.body.order.reason)
check('reason opisuje stronę rynku', String(r.body.order && r.body.order.reason)
  .includes('limit sprzedazy pod rynkiem'), r.body.order && r.body.order.reason)
check('ostrzeżenie z czytelnym komunikatem',
  r.body.warning && String(r.body.warning.message).includes('to byłby taker'),
  r.body.warning && r.body.warning.message)
check('post_only: cena = close ostatniej DOMKNIĘTEJ świecy (0.01)',
  r.body.post_only && r.body.post_only.known === true && r.body.post_only.price === 0.01,
  JSON.stringify(r.body.post_only && { p: r.body.post_only.price, k: r.body.post_only.known }))
check('post_only: świeca formująca NIE jest używana (brak look-aheadu)',
  r.body.post_only && r.body.post_only.bar_ts === NOW - H,
  r.body.post_only && `${r.body.post_only.bar_ts} vs ${NOW - H}`)

const db10 = new DatabaseSync(OBS_DB, { readOnly: true })
const po107 = db10.prepare('SELECT * FROM paper_orders WHERE obs_id=107').get()
check('DB: rejected + fill_scan_ts pusty (nie ma czego skanować)',
  po107 && po107.status === 'rejected' && po107.fill_scan_ts == null,
  po107 && `${po107.status} fill_scan_ts=${po107.fill_scan_ts}`)
const posPepe = db10.prepare("SELECT COUNT(*) n FROM paper_positions WHERE token='PEPE'").get().n
check('pre-flight NIE tworzy pozycji (fill nadal po stronie skanera)',
  Number(posPepe) === 0, 'n=' + posPepe)
db10.close()

// (b) re-arm: PM przesuwa Entry nad rynek → to samo zlecenie uzbrojone
r = call('post', '/api/v1/paper/accept',
  { body: { obs_id: 107, entry: 0.0103, sl: 0.0109, tp1: 0.0095, tp2: 0.0091 } })
check('re-arm po post-only → 200', r.status === 200, 'status=' + r.status
  + ' ' + JSON.stringify(r.body).slice(0, 200))
check('re-arm uzbraja (status approved)', r.body.order && r.body.order.status === 'approved',
  r.body.order && r.body.order.status)
check('re-arm: armed=true, bez ostrzeżenia', r.body.armed === true && r.body.warning === null,
  `${r.body.armed} ${JSON.stringify(r.body.warning)}`)
check('re-arm: entry i reason wyczyszczone', r.body.order
  && r.body.order.entry === 0.0103 && r.body.order.reason === null,
  r.body.order && `${r.body.order.entry} ${r.body.order.reason}`)
check('re-arm: post_only.taker = false (limit nad rynkiem = maker)',
  r.body.post_only && r.body.post_only.taker === false,
  JSON.stringify(r.body.post_only && r.body.post_only.taker))
const db10b = new DatabaseSync(OBS_DB, { readOnly: true })
check('re-arm: nadal JEDEN wiersz na obserwację (UNIQUE obs_id)',
  Number(db10b.prepare('SELECT COUNT(*) n FROM paper_orders WHERE obs_id=107').get().n) === 1,
  'n=' + db10b.prepare('SELECT COUNT(*) n FROM paper_orders WHERE obs_id=107').get().n)
db10b.close()

// (c) ta sama bramka w kolejce: approve LONG z limitem nad rynkiem
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(order108) }, body: { action: 'approve' } })
check('approve z kolejki (LONG nad rynkiem) → 200', r.status === 200,
  'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200))
check('kolejka: zlecenie od razu rejected', r.body.order && r.body.order.status === 'rejected',
  r.body.order && r.body.order.status)
check('kolejka: ostrzeżenie o takerze',
  r.body.warning && String(r.body.warning.message).includes('limit po złej stronie rynku'),
  r.body.warning && r.body.warning.message)
check('kolejka: reason zgodny ze skanerem', String(r.body.order && r.body.order.reason)
  .startsWith('post_only_cross (side=LONG'), r.body.order && r.body.order.reason)

// (d) limit po WŁAŚCIWEJ stronie rynku → normalne uzbrojenie
r = call('post', '/api/v1/paper/accept', { body: { obs_id: 109 } })
check('accept LONG pod rynkiem → 200 i approved', r.status === 200
  && r.body.order && r.body.order.status === 'approved',
  r.status + ' ' + (r.body.order && r.body.order.status))
check('maker: armed=true, post_only.taker=false',
  r.body.armed === true && r.body.post_only.taker === false,
  `${r.body.armed} ${JSON.stringify(r.body.post_only && r.body.post_only.taker)}`)
check('maker: brak ostrzeżenia', r.body.warning === null, JSON.stringify(r.body.warning))

// (e) brak świec = brak dowodu ceny → nie blokujemy (skaner rozstrzygnie)
r = call('post', '/api/v1/paper/accept', { body: { obs_id: 110 } })
check('brak świec → 200 i approved (bez fałszywego blokowania)',
  r.status === 200 && r.body.order && r.body.order.status === 'approved',
  r.status + ' ' + (r.body.order && r.body.order.status))
check('brak dowodu ceny: post_only.known=false z powodem',
  r.body.post_only && r.body.post_only.known === false && !!r.body.post_only.reason,
  JSON.stringify(r.body.post_only && r.body.post_only))

// (f) wykres boczny niesie werdykt PRZED klikiem (linia Entry)
r = call('get', '/api/v1/obs/:id/chart', { params: { id: '109' } })
check('chart.post_only obecny (ostrzeżenie przy linii Entry)',
  r.body.post_only && r.body.post_only.known === true
  && r.body.post_only.price === 0.01 && r.body.post_only.taker === false,
  JSON.stringify(r.body.post_only && { k: r.body.post_only.known, t: r.body.post_only.taker }))
r = call('get', '/api/v1/obs/:id/chart', { params: { id: '108' } })
check('chart.post_only pokazuje taker dla limitu nad rynkiem',
  r.body.post_only && r.body.post_only.taker === true,
  JSON.stringify(r.body.post_only && r.body.post_only.taker))

fs.rmSync(TMP, { recursive: true, force: true })
console.log(fail === 0 ? '\nSELFTEST OK' : `\nSELFTEST FAIL (${fail})`)
process.exit(fail === 0 ? 0 : 1)
