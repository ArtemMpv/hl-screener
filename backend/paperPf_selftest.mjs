/**
 * paperPf_selftest.mjs — KONTROLA ZGODNOSCI PROFIT FACTOR (karta t_9f345730, P0).
 *
 * Objaw, ktory ten test zamyka na stale:
 *   `/api/v1/paper/stats` podawal pf = 0,4589, a przeliczenie z wierszy
 *   `/api/v1/paper/positions` (Σ pnl_pct zyskownych / Σ |pnl_pct| stratnych)
 *   dawalo 0,6996 dla TEGO SAMEGO zbioru 35 zamknietych pozycji toru `auto`.
 *   Powod: licznik i mianownik mnozyly sie przez `size_pct`, a reszta pol
 *   (pnl_sum_pct, win_rate, avg_r) byla liczona per pozycja bez wagi.
 *
 * Test (C = zbior kontrolny z roznymi wagami size_pct, zeby wazona i niewazona
 * wersja MUSIALY sie roznic):
 *   C1  czyste funkcje paperPf.js: pfRatio/pfFromRows/pfFields — wzor i edge-case,
 *   C2  /paper/stats.pf  ==  pf policzone z wierszy /paper/positions (1e-6),
 *   C3  /paper/stats.pf  ==  wartosc policzona RECZNIE z definicji (1e-6),
 *   C4  `tracks[]` per sciezka ma TEN SAM pf co najwyzszy poziom (1e-6),
 *   C5  `paperLiveTrackStats` (auto + artem_reviewed) tez na tej samej podstawie,
 *   C6  `pf_basis` w stats, w tracks[] i w /paper/positions jest ten sam,
 *   C7  `pf_size_weighted` = STARY (wazony) wzor — liczba zostaje, ale nazwana,
 *   C8  wiersze otwarte nie wchodza do PF; brak strat => pf null (nie Infinity),
 *   C9  wszystkie pozycje stratne => pf 0, zestaw bez zamknietych => pf null.
 *
 * Napisany tak, zeby dzialal ZAROWNO na wersji z `live_track` (po t_84b77d4f),
 * jak i na wersji produkcyjnej sprzed niej — czyta tylko /paper/stats i
 * /paper/positions.
 *
 * Usage: node backend/paperPf_selftest.mjs
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'paperpf-'))
const OBS_DB = path.join(TMP, 'obs.sqlite')
const DATA_DIR = path.join(TMP, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })

// Modul czyta sciezki przy imporcie -> env MUSI byc ustawiony PRZED importem.
process.env.OBS_DB = OBS_DB
process.env.OBS_DIR = path.join(ROOT, 'observations')
process.env.DATA_DIR = DATA_DIR
process.env.OBS_DATA_DIR = DATA_DIR
// Crontab silnikow historycznych: plik nie istnieje => status 'unknown'.
// Ten test nie dotyczy archiwum silnikow — chodzi tylko o zywy tor paper.
process.env.PAPER_CRONTAB = path.join(TMP, 'crontab-brak')

const {
  PF_BASIS, PF_BASIS_SIZE_WEIGHTED, PF_DECIMALS,
  pfRatio, pfFromRows, pfFields, isClosedRow,
} = await import(path.join(HERE, 'paperPf.js'))

let fail = 0
function check(name, cond, detail = '') {
  if (cond) console.log('PASS  ' + name + (detail ? '  [' + detail + ']' : ''))
  else { console.log('FAIL  ' + name + (detail ? '  [' + detail + ']' : '')); fail++ }
}
function near(a, b, tol = 1e-6) {
  const x = Number(a), y = Number(b)
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= tol
}

// ── C1: czyste funkcje ─────────────────────────────────────────────────────
check('pf_basis nazwany', PF_BASIS === 'pnl_pct_net_closed_unweighted', PF_BASIS)
check('pf_size_weighted_basis nazwany',
  PF_BASIS_SIZE_WEIGHTED === 'pnl_pct_x_size_pct_closed', PF_BASIS_SIZE_WEIGHTED)
check('PF_DECIMALS >= 6 (tolerancja 1e-6 z DoD)', PF_DECIMALS >= 6, String(PF_DECIMALS))
check('pfRatio: brak strat => null (nie Infinity)', pfRatio(10, 0) === null)
check('pfRatio: same straty => 0', pfRatio(0, 5) === 0, String(pfRatio(0, 5)))
check('pfRatio: 40,089 / 57,3036 = 0,699590', near(pfRatio(40.089, 57.3036), 0.69959),
  String(pfRatio(40.089, 57.3036)))

// Zbior kontrolny C: wagi size_pct mocno zroznicowane, wiec Σpnl i Σpnl*size
// daja INNE ilorazy — dokladnie ten rozjazd, ktory zglosil Bill.
const CTRL = [
  // auto, zamknieta, +
  { pnl_pct: 10, size_pct: 0.1, closed_ts: 1 },
  // auto, zamknieta, + (duza waga)
  { pnl_pct: 2, size_pct: 2.0, closed_ts: 1 },
  // auto, zamknieta, −
  { pnl_pct: -5, size_pct: 0.5, closed_ts: 1 },
  // auto, zamknieta, − (mala waga)
  { pnl_pct: -1, size_pct: 0.25, closed_ts: 1 },
  // auto, OTWARTA — nie wchodzi
  { pnl_pct: null, size_pct: 0.3, closed_ts: null },
]
const ctrl = pfFromRows(CTRL)
// recznie: gw = 12, gl = 6  => pf = 2
// wazone:  (10*0,1 + 2*2) / (5*0,5 + 1*0,25) = 5 / 2,75 = 1,818...
check('pfFromRows: liczy tylko zamkniete', ctrl.closed === 4, String(ctrl.closed))
check('pfFromRows: Σ zyskownych = 12', near(ctrl.gross_win_pct, 12), String(ctrl.gross_win_pct))
check('pfFromRows: Σ stratnych = 6', near(ctrl.gross_loss_pct, 6), String(ctrl.gross_loss_pct))
check('pfFromRows: pf = 2,000000 (bez wagi)', near(ctrl.pf, 2), String(ctrl.pf))
check('pfFromRows: pf_size_weighted = 1,818182 (stary wzor)',
  near(ctrl.pf_size_weighted, 5 / 2.75, 1e-5), String(ctrl.pf_size_weighted))
check('pfFromRows: wazona ROZNI SIE od kanonicznej (to byl bug)',
  Math.abs(ctrl.pf - ctrl.pf_size_weighted) > 0.1,
  `${ctrl.pf} vs ${ctrl.pf_size_weighted}`)
check('isClosedRow: closed=false wyklucza wiersz', !isClosedRow({ closed: false, closed_ts: 5 }))
check('isClosedRow: brak closed_ts => otwarta', !isClosedRow({ pnl_pct: 1 }) && isClosedRow({ closed_ts: 7 }))

// ── Baza: prawdziwy schema_paper.sql ───────────────────────────────────────
const con = new DatabaseSync(OBS_DB)
con.exec('PRAGMA journal_mode=WAL')
con.exec(fs.readFileSync(path.join(ROOT, 'observations', 'schema_paper.sql'), 'utf8'))
const NOW = Date.now()
const H = 3600_000
const ins = con.prepare(`INSERT INTO paper_positions
  (obs_id, token, tf, side, entry, sl, tp1, tp2, size_pct, opened_ts, closed_ts,
   exit_price, exit_reason, pnl_pct, fees_pct, funding_pct, r_multiple,
   risk_sl, leg, track)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
// auto: 3 zamkniete (2 zysk / 1 strata) + 2 otwarte — suma i PF jak w CTRL "na zywo"
ins.run(1, 'ETH', '1h', 'LONG', 100, 97, 110, 120, 0.1, NOW - 20 * H,
  NOW - 18 * H, 110, 'tp1;entry=v2', 10, 0.09, 0.01, 2.0, 97, 'entry', 'auto')
ins.run(2, 'SOL', '1h', 'LONG', 50, 48, 52, 56, 2.0, NOW - 19 * H,
  NOW - 17 * H, 51, 'tp1;entry=v2', 2, 0.09, 0.01, 0.5, 48, 'entry', 'auto')
ins.run(3, 'BTC', '1h', 'SHORT', 200, 205, 190, 180, 0.5, NOW - 16 * H,
  NOW - 12 * H, 205, 'sl;entry=v2', -5, 0.09, 0.02, -1.0, 205, 'entry', 'auto')
ins.run(4, 'DOGE', '1h', 'LONG', 1, 0.9, 1.2, 1.4, 0.25, NOW - 15 * H,
  NOW - 11 * H, 0.9, 'sl;entry=v2', -1, 0.09, 0.0, -1.0, 0.9, 'entry', 'auto')
ins.run(5, 'ARB', '1h', 'LONG', 2, 1.8, 2.4, 2.6, 0.3, NOW - 2 * H,
  null, null, 'OPEN:entry=v2;act=1', null, 0, 0, null, 1.8, 'entry', 'auto')
ins.run(6, 'OP', '1h', 'LONG', 3, 2.7, 3.6, 4.0, 0.3, NOW - 1 * H,
  null, null, 'OPEN:entry=v2;act=1', null, 0, 0, null, 2.7, 'entry', 'auto')
// artem_reviewed: 1 zamknieta strata (gw=0 => pf 0) + 1 otwarta
ins.run(7, 'SUI', '1h', 'LONG', 4, 3.8, 4.4, 4.8, 0.5, NOW - 10 * H,
  NOW - 8 * H, 3.8, 'sl;entry=pm_review', -4, 0.09, 0.0, -1.0, 3.8, 'entry', 'artem_reviewed')
ins.run(8, 'APT', '1h', 'LONG', 10, 9.5, 11, 12, 0.5, NOW - 3 * H,
  null, null, 'OPEN:entry=pm_review;act=1', null, 0, 0, null, 9.5, 'entry', 'artem_reviewed')
// sciezka bez ani jednej pozycji zostaje pusta (klucz nie istnieje)
con.close()

// ── fake express (ten sam wzorzec co paperTracks_selftest.mjs) ─────────────
const routes = []
const app = {
  get(paths, handler) {
    for (const p of (Array.isArray(paths) ? paths : [paths])) routes.push({ method: 'get', path: p, handler })
  },
  post() {}, put() {}, patch() {}, delete() {},
}
function call(method, p, { query = {}, params = {}, body = null } = {}) {
  const route = routes.find(r => r.method === method && r.path === p)
  if (!route) throw new Error(`brak trasy ${method.toUpperCase()} ${p}`)
  let out = null
  const res = {
    statusCode: 200,
    set() { return this },
    status(c) { this.statusCode = c; return this },
    json(b) { out = b; return this },
  }
  route.handler({ query, params, body: body || {}, get: () => undefined }, res)
  return { status: res.statusCode, body: out }
}

const { setupObservationsRoutes } = await import(path.join(HERE, 'observationsRoutes.js'))
setupObservationsRoutes(app)

// ── C2/C3: API vs wiersze vs reczne przeliczenie ───────────────────────────
for (const track of ['auto', 'artem_reviewed']) {
  const st = call('get', '/api/v1/paper/stats', { query: { track } })
  const pos = call('get', '/api/v1/paper/positions',
    { query: { track, status: 'closed', limit: '1000' } })
  const rows = (pos.body.rows || [])
  const manual = rows.reduce((a, x) => {
    const p = Number(x.pnl_pct)
    if (!Number.isFinite(p)) return a
    if (p > 0) a.gw += p
    else if (p < 0) a.gl += -p
    return a
  }, { gw: 0, gl: 0 })
  const expected = manual.gl > 0 ? manual.gw / manual.gl : null
  check(`[${track}] pf: API == wiersze /paper/positions (1e-6)`,
    st.body.pf === null ? expected === null : near(st.body.pf, expected),
    `api=${st.body.pf} rows=${expected === null ? 'null' : expected.toFixed(6)}` +
    ` (gw=${manual.gw} gl=${manual.gl} n=${rows.length})`)
  check(`[${track}] pf: API == przeliczenie reczne po definicji (1e-6)`,
    st.body.pf === null ? expected === null : near(st.body.pf, pfFromRows(rows).pf),
    `api=${st.body.pf} pfFromRows=${pfFromRows(rows).pf}`)
  check(`[${track}] pf_basis w stats`, st.body.pf_basis === PF_BASIS, String(st.body.pf_basis))
  check(`[${track}] gross_win_pct/gross_loss_pct w stats sa sumami wierszy`,
    near(st.body.gross_win_pct, manual.gw) && near(st.body.gross_loss_pct, manual.gl),
    `${st.body.gross_win_pct}/${st.body.gross_loss_pct} vs ${manual.gw}/${manual.gl}`)
  check(`[${track}] pf_size_weighted = stary wzor wazony size_pct`,
    near(st.body.pf_size_weighted, pfFromRows(rows).pf_size_weighted, 1e-5),
    `${st.body.pf_size_weighted} vs ${pfFromRows(rows).pf_size_weighted}`)
}

// ── C3b: konkretne liczby kontrolne ────────────────────────────────────────
const stAuto = call('get', '/api/v1/paper/stats', { query: { track: 'auto' } })
check('auto: closed = 4 (2 otwarte poza PF)', stAuto.body.closed === 4 && stAuto.body.open === 2,
  `closed=${stAuto.body.closed} open=${stAuto.body.open}`)
check('auto: pf = 2,000000 (Σ12 / Σ6), NIE 1,818182 (wazone)',
  near(stAuto.body.pf, 2) && !near(stAuto.body.pf, 5 / 2.75, 1e-3),
  `pf=${stAuto.body.pf} pf_size_weighted=${stAuto.body.pf_size_weighted}`)
check('auto: pnl_sum_pct = 6 (ta sama podstawa co PF)',
  near(stAuto.body.pnl_sum_pct, 6), String(stAuto.body.pnl_sum_pct))
check('auto: gross_win_pct - gross_loss_pct == pnl_sum_pct (spojnosc podstaw)',
  near(stAuto.body.gross_win_pct - stAuto.body.gross_loss_pct, stAuto.body.pnl_sum_pct),
  `${stAuto.body.gross_win_pct}-${stAuto.body.gross_loss_pct} vs ${stAuto.body.pnl_sum_pct}`)

const stRev = call('get', '/api/v1/paper/stats', { query: { track: 'artem_reviewed' } })
check('artem_reviewed: same straty => pf = 0', stRev.body.pf === 0, String(stRev.body.pf))

const stAll = call('get', '/api/v1/paper/stats')
check('brak filtra (obie sciezki): gw=12, gl=10 => pf=1,2',
  near(stAll.body.pf, 1.2), `${stAll.body.gross_win_pct}/${stAll.body.gross_loss_pct} pf=${stAll.body.pf}`)

// ── C4: tracks[] zgodne z najwyzszym poziomem ──────────────────────────────
const trkAuto = (stAll.body.tracks || []).find(t => t.track === 'auto') || {}
const trkRev = (stAll.body.tracks || []).find(t => t.track === 'artem_reviewed') || {}
check('tracks[auto].pf == stats?track=auto.pf (1e-6)', near(trkAuto.pf, stAuto.body.pf),
  `${trkAuto.pf} vs ${stAuto.body.pf}`)
check('tracks[artem_reviewed].pf == stats?track=artem_reviewed.pf (1e-6)',
  near(trkRev.pf, stRev.body.pf), `${trkRev.pf} vs ${stRev.body.pf}`)
check('tracks[] niosa pf_basis', trkAuto.pf_basis === PF_BASIS && trkRev.pf_basis === PF_BASIS,
  `${trkAuto.pf_basis}/${trkRev.pf_basis}`)
check('tracks[] niosa pf_size_weighted (jawnie nazwane)',
  Number.isFinite(trkAuto.pf_size_weighted), String(trkAuto.pf_size_weighted))

// ── C5: zywy tor paper (jesli wersja modulu go ma) ─────────────────────────
if (stAll.body.live_track) {
  const lt = stAll.body.live_track
  const rowsBoth = call('get', '/api/v1/paper/positions',
    { query: { status: 'closed', limit: '1000' } }).body.rows || []
  check('live_track.pf == pf policzone z wierszy obu sciezek (1e-6)',
    near(lt.pf, pfFromRows(rowsBoth).pf), `${lt.pf} vs ${pfFromRows(rowsBoth).pf}`)
  check('live_track.pf rozni sie od wazonego (podstawa bez size_pct)',
    Math.abs(lt.pf - pfFromRows(rowsBoth).pf_size_weighted) > 1e-3,
    `${lt.pf} vs ${pfFromRows(rowsBoth).pf_size_weighted}`)
} else {
  console.log('SKIP  live_track: wersja modulu sprzed t_84b77d4f (brak bloku)')
}

// ── C6: /paper/positions deklaruje te sama podstawe ────────────────────────
const posAny = call('get', '/api/v1/paper/positions', { query: { limit: '1000' } })
check('/paper/positions.pf_basis == stats.pf_basis', posAny.body.pf_basis === PF_BASIS,
  String(posAny.body.pf_basis))
check('/paper/positions.pf_definition opisuje wzor',
  String(posAny.body.pf_definition || '').includes('size_pct'), posAny.body.pf_definition)
check('wiersze niosa pnl_pct + size_pct + closed_ts (da sie przeliczyc)',
  (posAny.body.rows || []).every(x => 'pnl_pct' in x && 'size_pct' in x && 'closed_ts' in x))

// ── C7: wiersze otwarte nie wchodza ────────────────────────────────────────
const openRows = (posAny.body.rows || []).filter(x => x.open)
check('sa wiersze otwarte w zbiorze kontrolnym', openRows.length === 3, String(openRows.length))
check('pfFromRows ignoruje otwarte (pf liczy 4 zamkniete z 7 wierszy)',
  pfFromRows(posAny.body.rows).closed === 5 && near(pfFromRows(posAny.body.rows).pf, 1.2),
  `${pfFromRows(posAny.body.rows).closed} zamknietych, pf=${pfFromRows(posAny.body.rows).pf}`)

// ── C8: pusty zbior => pf null ─────────────────────────────────────────────
const empty = pfFromRows([])
check('pusty zbior: pf = null, sumy = 0',
  empty.pf === null && empty.gross_win_pct === 0 && empty.gross_loss_pct === 0,
  JSON.stringify({ pf: empty.pf, gw: empty.gross_win_pct, gl: empty.gross_loss_pct }))
check('pfFields({}) niesie nazwana podstawe (staly ksztalt odpowiedzi)',
  pfFields({}).pf === null && pfFields({}).pf_basis === PF_BASIS)

fs.rmSync(TMP, { recursive: true, force: true })
console.log(fail === 0 ? '\nSELFTEST OK' : `\nSELFTEST FAIL (${fail})`)
process.exit(fail === 0 ? 0 : 1)
