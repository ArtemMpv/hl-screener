// Lokalny test modułu triageRoutes z rotacją: sztuczna baza + realna migawka money-flow.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-rot-'))
const dbPath = path.join(dir, 'triage.sqlite')
const RAW = new URL('./mf/money_flow_snap.json', import.meta.url).pathname
const MODE = process.argv[2] || 'enriched'   // enriched = po wdrożeniu rotacji, raw = migawka sprzed wdrożenia
const MF_TF = { '1d': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 }
const block = fs.readFileSync(new URL('./rot_block.js', import.meta.url), 'utf-8')
const { mfBuildRotation } = new Function('MF_TF', block + '\n; return { mfBuildRotation }')(MF_TF)
const rawSnap = JSON.parse(fs.readFileSync(RAW, 'utf-8'))
let snapPath = RAW
if (MODE === 'enriched') {
  mfBuildRotation(rawSnap.categories)
  rawSnap.summary = mfBuildRotation(JSON.parse(JSON.stringify(rawSnap)).categories).summary
  snapPath = path.join(dir, 'money_flow.json')
  fs.writeFileSync(snapPath, JSON.stringify(rawSnap))
}
const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8'))
const cats = snap.categories

const memyTok = cats.MEMY.tokens[0]
const coreTok = cats.CORE.tokens[0]
const nftTok = cats.NFT.tokens[0]
const unknownTok = 'ZZZZ'

const db = new DatabaseSync(dbPath)
db.exec(`CREATE TABLE candidates (id INTEGER PRIMARY KEY, run_id INTEGER, ts INTEGER, token TEXT, tf TEXT,
  side TEXT, engine TEXT, kind TEXT, score_q REAL, tier TEXT, components TEXT, rank_reason TEXT,
  missing TEXT, context TEXT, stale_sources TEXT)`)
const ins = db.prepare('INSERT INTO candidates (run_id,ts,token,tf,side,engine,kind,score_q,tier,components,rank_reason,missing,context,stale_sources) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
const ts = Math.floor(Date.now() / 1000)
const rows = [
  [memyTok, 2.4, '{"sector_z": 2.315, "regime": "MIXED"}'],
  [coreTok, 1.5, '{"sector_z": -1.7, "regime": "MIXED"}'],
  [nftTok, 0.9, '{"sector_z": -2.2}'],
  [unknownTok, 0.1, '{"sector_z": 0.85}'],
]
rows.forEach(([tok, score, ctx], i) => ins.run(7, ts + i, tok, '1h', 'LONG', 'ichimoku_rsi', 'plan', score, i === 0 ? 'T2' : 'T1', '{}', 'rank', '', ctx, ''))
db.close()

process.env.TRIAGE_DB = dbPath
process.env.MF_SNAPSHOT = snapPath
const { setupTriageRoutes } = await import('./vps/triageRoutes.js')

const routes = {}
setupTriageRoutes({ get: (p, h) => { (Array.isArray(p) ? p : [p]).forEach(x => { routes[x] = h }) } })

function call(pathname, query = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      _code: 200, _body: null,
      set() { return this },
      status(c) { this._code = c; return this },
      json(b) { this._body = b; resolve({ code: this._code, body: b }) },
    }
    try { routes[pathname]({ query }, res) } catch (e) { reject(e) }
  })
}

const fail = []
const ok = (cond, msg) => { if (!cond) fail.push(msg) }

const r = await call('/api/v1/triage')
ok(r.code === 200, `HTTP ${r.code}`)
const cands = r.body.candidates
ok(cands.length === 4, `kandydatów ${cands.length} != 4`)

const byTok = Object.fromEntries(cands.map(c => [c.token, c]))
console.log('kandydat'.padEnd(10) + 'sector'.padEnd(8) + 'sector_flow'.padEnd(13) + 'rotation_label'.padEnd(16) + 'flow_z_7d'.padStart(10) + '  state')
for (const c of cands) {
  const x = c.context || {}
  console.log(String(c.token).padEnd(10) + String(x.sector ?? '—').padEnd(8) + String(x.sector_flow).padEnd(13) +
    String(x.rotation_label).padEnd(16) + String(x.flow_z_7d).padStart(10) + '  ' + (x.rotation_state ?? '—'))
}

// 1) etykiety z rotacji (po tokenie) — MEMY inflow? sprawdzamy zgodnie z realną migawką
// raw: etykieta idzie z fallbacku próg sector_z (seed: MEMY 2.315 → inflow,
// CORE -1.7 → outflow, NFT -2.2 → outflow, ZZZZ 0.85 → neutral)
const FALLBACK = { MEMY: 'inflow', CORE: 'outflow', NFT: 'outflow' }
const expLabel = g => (MODE === 'enriched' ? cats[g].rotation.label : FALLBACK[g])
ok(byTok[memyTok]?.context.rotation_label === expLabel('MEMY'), `MEMY rotation_label ${byTok[memyTok]?.context.rotation_label} != ${expLabel('MEMY')}`)
ok(byTok[coreTok]?.context.rotation_label === expLabel('CORE'), `CORE rotation_label != ${expLabel('CORE')}`)
ok(byTok[nftTok]?.context.rotation_label === expLabel('NFT'), `NFT rotation_label != ${expLabel('NFT')}`)
ok(byTok[unknownTok]?.context.rotation_label === 'neutral', `nieznany token: label ${byTok[unknownTok]?.context.rotation_label} != neutral (fallback sector_z=0.85)`)

// 2) sektor dopisany po tokenie
ok(byTok[memyTok]?.context.sector === 'MEMY', 'MEMY: brak context.sector')
ok(byTok[coreTok]?.context.sector === 'CORE', 'CORE: brak context.sector')
ok(unknownTok in byTok && byTok[unknownTok].context.sector === undefined, 'nieznany token nie może dostać sektora')

// 3) flow_z_7d z rotacji
if (MODE === 'enriched') ok(byTok[memyTok]?.context.flow_z_7d === cats.MEMY.rotation.flow_z_7d, 'MEMY flow_z_7d != rotacja')
else ok(byTok[memyTok]?.context.flow_z_7d === null, 'raw: flow_z_7d powinno być null (migawka bez rotacji)')

// 4) sector_flow nadal liczone po staremu (sector_z), score_q nietknięte
ok(byTok[memyTok]?.context.sector_flow === 'inflow', `sector_flow MEMY ${byTok[memyTok]?.context.sector_flow} (sector_z 2.315 → inflow)`)
ok(byTok[coreTok]?.context.sector_flow === 'outflow', `sector_flow CORE ${byTok[coreTok]?.context.sector_flow} (sector_z -1.7 → outflow)`)
ok(byTok[unknownTok]?.context.sector_flow === 'neutral', 'sector_flow nieznany != neutral')
ok(byTok[memyTok]?.score_q === 2.4 && byTok[memyTok]?.tier === 'T2', 'score_q/tier zmienione!')
ok(r.body.summary.total === 4, 'summary.total != 4')

// 5) candidates endpoint też ma rotację
const r2 = await call('/api/v1/triage/candidates', { limit: '4' })
ok(r2.code === 200, `candidates HTTP ${r2.code}`)
ok(r2.body.candidates.every(c => ['inflow', 'outflow', 'neutral'].includes(c.context?.rotation_label)), 'candidates bez rotation_label')

fs.rmSync(dir, { recursive: true, force: true })
console.log('\n' + (fail.length ? 'FAIL ' + fail.length + ':\n - ' + fail.join('\n - ') : 'TESTY OK'))
process.exit(fail.length ? 1 : 0)
