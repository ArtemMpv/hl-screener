/**
 * verify_paper_pf_prodcopy.mjs — weryfikacja na KOPII bazy PROD (karta t_9f345730).
 *
 * Uruchamia modul tras na kopii `/root/data/observations/obs.sqlite` i pokazuje
 * PRZED/PO dla obu torow paper: PF z API, PF przeliczone z wierszy
 * /paper/positions, oraz stara (wazona size_pct) wartosc.
 *
 * Usage: node <ten plik> <katalog-z-kopia-obs.sqlite>
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = process.argv[2]
if (!SRC) { console.error('podaj katalog z obs.sqlite'); process.exit(2) }
const BACKEND = path.join(HERE, '..', 'backend')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pfprod-'))
const DB = path.join(TMP, 'obs.sqlite')
fs.copyFileSync(path.join(SRC, 'obs.sqlite'), DB)
const DATA_DIR = path.join(TMP, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })

process.env.OBS_DB = DB
process.env.OBS_DIR = path.join(HERE, '..', 'observations')
process.env.DATA_DIR = DATA_DIR
process.env.OBS_DATA_DIR = DATA_DIR
process.env.PAPER_CRONTAB = path.join(TMP, 'crontab-brak')

const { pfFromRows, PF_BASIS } = await import(path.join(BACKEND, 'paperPf.js'))
const routes = []
const app = {
  get(paths, h) { for (const p of (Array.isArray(paths) ? paths : [paths])) routes.push({ method: 'get', path: p, handler: h }) },
  post() {}, put() {}, patch() {}, delete() {},
}
function call(method, p, { query = {}, params = {} } = {}) {
  const route = routes.find(r => r.method === method && r.path === p)
  let out = null
  const res = { statusCode: 200, set() { return this }, status(c) { this.statusCode = c; return this },
    json(b) { out = b; return this } }
  route.handler({ query, params, body: {}, get: () => undefined }, res)
  return { status: res.statusCode, body: out }
}
const { setupObservationsRoutes } = await import(path.join(BACKEND, 'observationsRoutes.js'))
setupObservationsRoutes(app)

// PRZED: dokladnie stary wzor (SUM(pnl_pct*size_pct) po zamknietych, per sciezka)
const raw = new DatabaseSync(DB, { readOnly: true })
function oldPf(track) {
  const r = raw.prepare(`SELECT
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0 THEN pnl_pct*COALESCE(size_pct,0) ELSE 0 END) gw,
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0 THEN -pnl_pct*COALESCE(size_pct,0) ELSE 0 END) gl
    FROM paper_positions WHERE COALESCE(track,'auto')=?`).get(track)
  return r.gl > 0 ? r.gw / r.gl : null
}
function oldPfBoth() {
  const r = raw.prepare(`SELECT
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0 THEN pnl_pct*COALESCE(size_pct,0) ELSE 0 END) gw,
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0 THEN -pnl_pct*COALESCE(size_pct,0) ELSE 0 END) gl
    FROM paper_positions`).get()
  return r.gl > 0 ? r.gw / r.gl : null
}

const f = (v, d = 6) => (v === null || v === undefined ? 'null' : Number(v).toFixed(d))
const rows = []
function report(label, apiPf, rowsObj, oldValue) {
  const ok = apiPf === null ? rowsObj.pf === null : Math.abs(Number(apiPf) - Number(rowsObj.pf)) <= 1e-6
  rows.push({ tor: label, przed_PF_wazony: f(oldValue), po_PF_api: f(apiPf),
    po_PF_z_wierszy: f(rowsObj.pf), zamkniete: rowsObj.closed,
    gw: f(rowsObj.gross_win_pct, 4), gl: f(rowsObj.gross_loss_pct, 4),
    pf_size_weighted: f(rowsObj.pf_size_weighted), zgodne_1e6: ok ? 'TAK' : 'NIE' })
  return ok
}

const tracks = ['auto', 'artem_reviewed']
let allOk = true
for (const t of tracks) {
  const st = call('get', '/api/v1/paper/stats', { query: { track: t } })
  const pos = call('get', '/api/v1/paper/positions', { query: { track: t, status: 'closed', limit: '1000' } })
  const fromRows = pfFromRows(pos.body.rows || [])
  allOk = report(t, st.body.pf, fromRows, oldPf(t)) && allOk
}
const stAll = call('get', '/api/v1/paper/stats')
const posAll = call('get', '/api/v1/paper/positions', { query: { status: 'closed', limit: '1000' } })
allOk = report('all (auto+reviewed)', stAll.body.pf, pfFromRows(posAll.body.rows || []), oldPfBoth()) && allOk
if (stAll.body.live_track) {
  const lt = stAll.body.live_track
  const fromRows = pfFromRows(posAll.body.rows || [])
  const ok = lt.pf === null ? fromRows.pf === null : Math.abs(Number(lt.pf) - Number(fromRows.pf)) <= 1e-6
  rows.push({ tor: 'live_track (auto+reviewed)', przed_PF_wazony: f(oldPfBoth()),
    po_PF_api: f(lt.pf), po_PF_z_wierszy: f(fromRows.pf), zamkniete: fromRows.closed,
    gw: f(fromRows.gross_win_pct, 4), gl: f(fromRows.gross_loss_pct, 4),
    pf_size_weighted: f(fromRows.pf_size_weighted), zgodne_1e6: ok ? 'TAK' : 'NIE' })
  allOk = ok && allOk
}
console.log('pf_basis = ' + PF_BASIS)
console.log(JSON.stringify(rows, null, 2))
// kontrole spojnosci podstawy: gw - gl == pnl_sum_pct dla kazdego toru
for (const t of [...tracks, null]) {
  const st = call('get', '/api/v1/paper/stats', { query: t ? { track: t } : {} })
  const diff = Number(st.body.gross_win_pct) - Number(st.body.gross_loss_pct)
  const ok = Math.abs(diff - Number(st.body.pnl_sum_pct)) <= 1e-4
  console.log((ok ? 'OK   ' : 'FAIL ') + `gw-gl == pnl_sum_pct [${t || 'all'}] ${diff.toFixed(4)} vs ${st.body.pnl_sum_pct}`)
  allOk = ok && allOk
}
raw.close()
fs.rmSync(TMP, { recursive: true, force: true })
console.log(allOk ? '\nPROD-COPY CHECK OK' : '\nPROD-COPY CHECK FAIL')
process.exit(allOk ? 0 : 1)
