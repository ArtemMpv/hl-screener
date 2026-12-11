// selftest for observationsRoutes.js — KOLEJKA = LISTA DO KOREKTY (t_4c158a63).
//
// Ten test chodzi w STANIE DOMYSLNYM (bez `PAPER_REVIEW_TRADE`), czyli tak, jak
// na PROD po wdrozeniu karty:
//
//   Q1  Wiersz, ktorego token ma OTWARTA pozycje toru `auto`, NIE jest w
//       kolejce (dotad dedupe patrzyl tylko na `artem_reviewed` — 27 z 54
//       wierszy na PROD mialo juz pozycje auto).
//   Q2  Wiersz setupu ROZLICZONEGO (`observations.outcome`) NIE jest w kolejce
//       — nie ma czego poprawiac.
//   Q3  Wiersz z martwym planem (SUPERSEDED/NIEAKTUALNE) NIE jest w kolejce.
//   Q4  Widok kolejki liczy sie z zakresu (`counts.pending_review`,
//       `queue.out_of_scope`, `queue.reasons`), a wiersze poza zakresem sa
//       nadal dostepne w widoku historii (`status=all`) z powodem.
//   Q5  „Popraw poziomy" (`action='correct'`) zapisuje korekte w audycie
//       (`obs_level_overrides`) i zdejmuje wiersz z kolejki (`corrected`),
//       ale NIE uzbraja zadnego zlecenia (tor handlowy wylaczony).
//   Q6  `action='approve'` w stanie domyslnym robi DOKLADNIE to samo co
//       `correct` — kolejka nie jest juz bramka handlowa.
//   Q7  HARD-GUARD: token z otwarta pozycja auto => 409 `token_auto_open`
//       nawet gdy PM probuje poprawic poziomy.
//   Q8  `action='reject'` („Pomin") odrzuca wpis bez dotykania toru auto.
//
// Usage: node backend/paperReviewScope_selftest.mjs
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewscope-'))
const OBS_DB = path.join(TMP, 'obs.sqlite')
const DATA_DIR = path.join(TMP, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })

// Modul czyta sciezki (i flage toru handlowego) przy imporcie -> env PRZED importem.
process.env.OBS_DB = OBS_DB
process.env.OBS_DIR = path.join(ROOT, 'observations')
process.env.DATA_DIR = DATA_DIR
process.env.OBS_DATA_DIR = DATA_DIR
delete process.env.PAPER_REVIEW_TRADE          // STAN DOMYSLNY PROD = bez handlu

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
const planOk = {
  entry: 100, entry_trigger: 101, sl: 97, tp1: 106, tp2: 110,
  variant: 'v2', state: 'WAIT', plan_ts: NOW - 3 * H,
  plan_expires_ts: NOW + 20 * H,
}

function obs(id, token, { planState = 'CZEKA', plan = planOk, outcome = null } = {}) {
  con.prepare(`INSERT INTO observations
    (id, ts, kind, source, token, tf, direction, stage, score_q, status,
     obs_status, context_json, outcome, comment_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
    id, NOW - 2 * H, 'alert', 'engine', token, '1h', 'LONG', 6, 72,
    'nowa', 'do_rozliczenia',
    JSON.stringify({ tier: 'T2', plan_state: planState, engine: 'ichimoku_rsi',
      score_final: 61.4, plan }), outcome)
}

function order(obsId, token, levels = {}) {
  const L = { entry: 100, sl: 97, tp1: 106, tp2: 110, ...levels }
  con.prepare(`INSERT INTO paper_orders
    (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
     plan_entry, plan_sl, plan_tp1, plan_tp2, rr, score_q, engine, created_ts,
     expires_ts)
    VALUES (?,?,?,?,?,'pending_review',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    obsId, token, '1h', 'LONG', 'artem_reviewed',
    L.entry, L.sl, L.tp1, L.tp2, 101, 100, 97, 106, 110, 2.0, 72,
    'ichimoku_rsi', NOW - 2 * H, NOW + 20 * H)
}

// 201 BTC  — jedyny setup, ktory da sie jeszcze poprawic (IN)
obs(201, 'BTC')
order(201, 'BTC')
// 202 DOGE — setup JUZ na rynku torem auto (OUT: dublet)
obs(202, 'DOGE')
order(202, 'DOGE')
// 203 SEI  — setup rozliczony (OUT)
obs(203, 'SEI', { outcome: 'tp' })
order(203, 'SEI')
// 204 ZETA — plan zastapiony (OUT)
obs(204, 'ZETA', {
  planState: 'SUPERSEDED',
  plan: { ...planOk, state: 'SUPERSEDED' },
})
order(204, 'ZETA')

// Otwarta pozycja toru auto na DOGE — to jest zrodlo dubletu z karty.
con.prepare(`INSERT INTO paper_positions
  (obs_id, token, tf, side, entry, sl, tp1, tp2, size_pct, opened_ts, closed_ts,
   exit_price, exit_reason, pnl_pct, fees_pct, funding_pct, r_multiple,
   risk_sl, leg, track)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  202, 'DOGE', '1h', 'LONG', 100, 97, 106, 110, 2.0, NOW - H, null, null,
  'OPEN:entry=v2;act=1', null, 0, 0, null, 97, 'entry', 'auto')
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

// ---- Q4/QS: widok kolejki -------------------------------------------------
let r = call('get', '/api/v1/paper/review', { query: { status: 'pending_review', limit: '100' } })
check('GET kolejki → 200', r.status === 200, 'status=' + r.status)
const tokens = r.body.orders.map(o => o.token)
check('kolejka = TYLKO setup do korekty (BTC)', tokens.join(',') === 'BTC', tokens.join(','))
check('wiersz ma in_scope=true', r.body.orders[0].in_scope === true,
  String(r.body.orders[0].in_scope))
check('counts.pending_review liczy ZAKRES (=1)', r.body.counts.pending_review === 1,
  String(r.body.counts.pending_review))
check('queue.out_of_scope = 3', r.body.queue.out_of_scope === 3,
  JSON.stringify(r.body.queue))
check('powod: token ma otwarta pozycje auto',
  (r.body.queue.reasons['token ma otwarta pozycje auto'] || 0) === 1,
  JSON.stringify(r.body.queue.reasons))
check('powod: setup rozliczony',
  (r.body.queue.reasons['setup rozliczony (outcome=tp)'] || 0) === 1,
  JSON.stringify(r.body.queue.reasons))
check('powod: plan nieaktualny',
  Object.keys(r.body.queue.reasons).some(k => k.includes('SUPERSEDED')),
  JSON.stringify(r.body.queue.reasons))
check('trade_enabled=false (tor handlowy wylaczony)', r.body.trade_enabled === false,
  String(r.body.trade_enabled))

// ---- QS: widok historii pokazuje wszystko z powodem -----------------------
r = call('get', '/api/v1/paper/review', { query: { status: 'all', limit: '100' } })
check('status=all → 4 wiersze (archiwum widoczne)', r.body.orders.length === 4,
  'n=' + r.body.orders.length)
const doge = r.body.orders.find(o => o.token === 'DOGE')
check('DOGE w historii z powodem dubletu',
  doge && doge.in_scope === false && /pozycje auto/.test(String(doge.scope_reason)),
  JSON.stringify(doge && doge.scope_reason))

// ---- Q7: hard-guard na tokenie z pozycja auto ----------------------------
const btcId = r.body.orders.find(o => o.token === 'BTC').id
const dogeId = doge.id
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(dogeId) }, body: { action: 'correct' } })
check('hard-guard: DOGE (pozycja auto) → 409', r.status === 409,
  'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 160))
check('hard-guard: kod token_auto_open', r.body.code === 'token_auto_open',
  String(r.body.code))
check('hard-guard: wskazuje pozycje', Number.isFinite(r.body.position_id),
  String(r.body.position_id))

// ---- Q5: popraw poziomy = korekta BEZ zlecenia ---------------------------
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(btcId) },
    body: { action: 'correct', entry: 99.5, sl: 96.5, tp1: 105, tp2: 109 } })
check('correct → 200', r.status === 200,
  'status=' + r.status + ' ' + JSON.stringify(r.body).slice(0, 160))
check('correct: action=correct', r.body.action === 'correct', String(r.body.action))
check('correct: armed=false', r.body.armed === false, String(r.body.armed))
check('correct: status corrected', r.body.order && r.body.order.status === 'corrected',
  r.body.order && r.body.order.status)
check('correct: poziomy zapisane', r.body.order.entry === 99.5 && r.body.order.sl === 96.5,
  `${r.body.order.entry}/${r.body.order.sl}`)
check('correct: korekta w audycie (override_id)', Number.isFinite(r.body.override_id),
  String(r.body.override_id))

const db1 = new DatabaseSync(OBS_DB, { readOnly: true })
const ovr = db1.prepare('SELECT * FROM obs_level_overrides WHERE obs_id=201').all()
check('DB: wpis w obs_level_overrides', ovr.length === 1, 'n=' + ovr.length)
check('DB: source=paper_review', ovr[0] && ovr[0].source === 'paper_review',
  ovr[0] && ovr[0].source)
const ordBtc = db1.prepare('SELECT * FROM paper_orders WHERE id=?').get(btcId)
check('DB: zlecenie NIE uzbrojone (corrected, nie approved)',
  ordBtc.status === 'corrected', ordBtc.status)
check('DB: reason mowi o wylaczonym torze',
  /wylaczony/.test(String(ordBtc.reason)), String(ordBtc.reason))
const posBtc = db1.prepare("SELECT COUNT(*) n FROM paper_positions WHERE token='BTC'").get()
check('DB: zero pozycji na BTC (korekta nie otwiera)', Number(posBtc.n) === 0,
  String(posBtc.n))

// ---- Q4 po korekcie: kolejka pusta, licznik zgodny -----------------------
r = call('get', '/api/v1/paper/review', { query: { status: 'pending_review' } })
check('kolejka po korekcie pusta', r.body.orders.length === 0, 'n=' + r.body.orders.length)
check('counts.pending_review = 0', r.body.counts.pending_review === 0,
  String(r.body.counts.pending_review))
db1.close()

// ---- Q6: approve w stanie domyslnym == correct ---------------------------
const con2 = new DatabaseSync(OBS_DB)
con2.prepare(`INSERT INTO paper_orders
  (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
   plan_entry, plan_sl, plan_tp1, plan_tp2, rr, score_q, engine, created_ts,
   expires_ts) VALUES (205,'ARB','1h','LONG','artem_reviewed','pending_review',
   100,97,106,110,101,100,97,106,110,2.0,72,'ichimoku_rsi',?,?)`)
  .run(NOW - 2 * H, NOW + 20 * H)
con2.prepare(`INSERT INTO observations
  (id, ts, kind, source, token, tf, direction, stage, score_q, status,
   obs_status, context_json, comment_count)
  VALUES (205,?,'alert','engine','ARB','1h','LONG',6,72,'nowa','do_rozliczenia',?,0)`)
  .run(NOW - 2 * H, JSON.stringify({ tier: 'T2', plan_state: 'CZEKA',
    engine: 'ichimoku_rsi', plan: planOk }))
const arbId = Number(con2.prepare("SELECT id FROM paper_orders WHERE token='ARB'")
  .get().id)
con2.close()

r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(arbId) }, body: { action: 'approve', entry: 99, sl: 95, tp1: 107 } })
check('approve (default off) → 200', r.status === 200, 'status=' + r.status)
check('approve (default off) = action correct', r.body.action === 'correct',
  String(r.body.action))
check('approve (default off) nie uzbraja', r.body.armed === false, String(r.body.armed))
check('approve (default off) → status corrected',
  r.body.order && r.body.order.status === 'corrected',
  r.body.order && r.body.order.status)

// ---- Q8: pomin ------------------------------------------------------------
r = call('post', '/api/v1/paper/review/:id',
  { params: { id: String(btcId) }, body: { action: 'reject', note: 'pomin' } })
check('reject na corrected → 409 (stan koncowy)', r.status === 409, 'status=' + r.status)

console.log('\n' + (fail ? 'SELFTEST FAIL (' + fail + ')' : 'SELFTEST OK'))
process.exit(fail ? 1 : 0)
