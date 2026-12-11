/**
 * tfOrder_selftest.mjs — TOP po KOLEJNOŚCI TIMEFRAME (karta t_b6f8120c).
 *
 * Objaw, ktory ten test zamyka na stale:
 *   `GET /api/v1/observations/setups` sortowal TOP 10 po samym `score`, wiec
 *   dziesiatka byla zdominowana przez `1h` (pomiar 2026-12-01: 1h = 8 z 10).
 *   Artem chce prezentacji OD NAJWIEKSZEGO TF (`1w` → `1d` → `4h` → …),
 *   bez zmiany transakcji.
 *
 * Czego pilnujemy (DoD karty):
 *   S1  kazdy wiersz ma `tf_rank` (int) i `tf_label` (1W/1D/4H/3H/2H/1H/15M),
 *   S2  kolejnosc TOP = (tf_rank ASC, score DESC) — `1w` na gorze, nawet gdy
 *       ma NAJNIZSZY score (dowod, ze score nie wygrywa z TF),
 *   S3  w grupie jednego TF nadal obowiazuje score malejaco,
 *   S4  nieznany TF (`8h`) laduje NA KONCU, nie rozbija mapy,
 *   S5  `dedupe=token` przy tokenie w kilku TF zostawia NAJWYZSZY TF
 *       (a nie najwyzszy score) — inaczej sortowanie bylo by kosmetyka,
 *   S6  `counts.by_tf` opisuje dokladnie te liste, ktora dostaje UI,
 *   S7  liczba wierszy `paper_orders` jest identyczna przed i po wywolaniu
 *       endpointu (zero nowych zlecen — to jest kryterium akceptacji karty).
 *
 * Usage: node backend/tfOrder_selftest.mjs
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tforder-'))
const OBS_DB = path.join(TMP, 'obs.sqlite')

// Modul czyta sciezke bazy przy pierwszym `db()` -> env ustawiony PRZED importem.
process.env.OBS_DB = OBS_DB

const { setupObservationsRoutes } = await import(
  process.env.OBS_MODULE || path.join(HERE, 'observationsRoutes.js'))

let fail = 0
function check(name, cond, detail = '') {
  if (cond) console.log('PASS  ' + name + (detail ? '  [' + detail + ']' : ''))
  else { console.log('FAIL  ' + name + (detail ? '  [' + detail + ']' : '')); fail++ }
}

/* ---------------------------------------------------------------- FIXTURE
 * Ksztalt wymuszony tak, zeby STARY ranking (samo score) MUSIAL byc inny:
 *   - `1h` ma najwyzsze score (87, 80, 70, 60) -> stara wersja: same 1h,
 *   - `1w` ma najnizsze score (20, 10) -> stara wersja: poza TOP 10,
 *   - SOL istnieje w `1h` (score 80) i w `1d` (score 25) -> test dedupe.
 */
const NOW = Date.now()
const rows = [
  // id, token, tf, score_q, score_final (ctx), ts offset h
  [1, 'AAA', '1h', 60, 87, 1],
  [2, 'BBB', '1h', 58, 80, 2],
  [3, 'CCC', '1h', 55, 70, 3],
  [4, 'DDD', '1h', 50, 60, 4],
  [5, 'EEE', '1d', 40, 55, 5],
  [6, 'FFF', '1d', 38, 50, 6],
  [7, 'GGG', '3h', 30, 40, 7],
  [8, 'HHH', '4h', 25, 30, 8],
  [9, 'III', '1w', 20, 20, 9],
  [10, 'JJJ', '1w', 15, 10, 10],
  [11, 'SOL', '1h', 58, 80, 11],   // ten sam token co #12, wyzszy score
  [12, 'SOL', '1d', 22, 25, 12],   // ... ale nizszy TF => nie powinien wygrac
  [13, 'KKK', '8h', 45, 90, 13],   // TF spoza mapy => koniec listy
]

const db = new DatabaseSync(OBS_DB)
db.exec(`
  CREATE TABLE observations (
    id INTEGER PRIMARY KEY,
    token TEXT, tf TEXT, direction TEXT, kind TEXT, stage INTEGER,
    ts INTEGER, score_q REAL, outcome TEXT, outcome_r REAL,
    obs_status TEXT DEFAULT 'do_rozliczenia',
    status TEXT DEFAULT 'nowa', comment_count INTEGER DEFAULT 0,
    context_json TEXT
  );
  -- kolejka przegladu PM: endpoint NIE MOZE tu nic dopisac
  CREATE TABLE paper_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT, obs_id INTEGER, status TEXT,
    track TEXT, created_ts INTEGER
  );
`)
const ins = db.prepare(`INSERT INTO observations
  (id, token, tf, direction, kind, stage, ts, score_q, outcome, obs_status, context_json)
  VALUES (?, ?, ?, 'LONG', 'setup', 1, ?, ?, NULL, 'do_rozliczenia', ?)`)
for (const [id, token, tf, scoreQ, scoreFinal, hAgo] of rows) {
  ins.run(id, token, tf, NOW - hAgo * 3600_000, scoreQ, JSON.stringify({
    engine: 'ichimoku_rsi',
    plan_state: 'CZEKA',
    score_final: scoreFinal,
    score_base: scoreFinal,
  }))
}
// 3 wiersze kolejki — kontrola „zero nowych zlecen”
db.exec(`INSERT INTO paper_orders (obs_id, status, track, created_ts) VALUES
  (1,'pending_review','auto',${NOW}), (2,'accepted','auto',${NOW}), (3,'expired','auto',${NOW})`)
const ordersBefore = db.prepare('SELECT COUNT(*) n FROM paper_orders').get().n
db.close()

/* ---------------------------------------------------------------- HANDLERY */
const routes = []
const app = {
  get(paths, handler) {
    const arr = Array.isArray(paths) ? paths : [paths]
    for (const p of arr) routes.push({ path: p, handler })
  },
}
// modul rejestruje tez POST-y (kolejka przegladu) — ten test ich nie wola,
// ale rejestracja nie moze wywalic harnessu
for (const verb of ['post', 'put', 'patch', 'delete', 'all']) {
  app[verb] = (paths, handler) => {
    const arr = Array.isArray(paths) ? paths : [paths]
    for (const p of arr) routes.push({ path: p, handler, verb })
  }
}
function call(p, query = {}) {
  const route = routes.find(r => r.path === p)
  if (!route) throw new Error('brak trasy ' + p)
  let out = null
  let code = 200
  const res = {
    json(obj) { out = obj; return res },
    status(c) { code = c; return res },
  }
  route.handler({ query }, res)
  if (code !== 200) throw new Error(`${p} -> HTTP ${code}: ${JSON.stringify(out)}`)
  return out
}
setupObservationsRoutes(app)

const body = call('/api/v1/observations/setups', { window_h: '72', limit: '10' })
const top = body.top

/* ---------------------------------------------------------------- S1: pola */
check('S1 pole tf_rank i tf_label w kazdym wierszu',
  top.every(s => typeof s.tf_rank === 'number' && typeof s.tf_label === 'string' && s.tf_label),
  top.map(s => `${s.token}:${s.tf_label}/${s.tf_rank}`).join(' '))

check('S1 mapa etykiet 1W/1D/4H/3H/2H/1H/15M',
  top.every(s => s.tf_label === String(s.tf).toUpperCase()),
  '')

/* ------------------------------------------------- S2: TF wygrywa ze score */
const order = top.map(s => s.tf_rank)
const sorted = order.every((v, i) => i === 0 || order[i - 1] <= v)
check('S2 kolejnosc TOP rosnaco po tf_rank (1w pierwszy)', sorted, order.join(','))
check('S2 1w na gorze mimo najnizszego score', top[0] && top[0].tf === '1w',
  top[0] ? `${top[0].token} tf=${top[0].tf} score=${top[0].score}` : 'brak wiersza')

/* ------------------------------------------- S3: w grupie score malejaco */
const groups = {}
for (const s of top) (groups[s.tf_label] = groups[s.tf_label] || []).push(s.score)
const ascInGroup = Object.entries(groups).every(([, sc]) =>
  sc.every((v, i) => i === 0 || sc[i - 1] >= v))
check('S3 w grupie TF score malejaco', ascInGroup,
  Object.entries(groups).map(([k, v]) => `${k}:${v.join('>')}`).join(' '))

/* ---------------------------------------------- S4: nieznany TF na koncu */
const wide = call('/api/v1/observations/setups', { window_h: '72', limit: '20' }).top
const kkk = top.find(s => s.token === 'KKK') || null
const kkkLast = wide.length ? wide[wide.length - 1] : null
check('S4 nieznany TF (8h) ma rank 99 i laduje na koncu',
  !kkk && !!kkkLast && kkkLast.token === 'KKK' && kkkLast.tf_rank === 99,
  `w TOP10=${!!kkk} · ostatni w TOP20=${kkkLast ? `${kkkLast.token}/${kkkLast.tf_rank}` : 'brak'}`)

/* ------------------------------------- S5: dedupe zostawia NAJWYZSZY TF */
const solRows = wide.filter(s => s.token === 'SOL')
check('S5 dedupe=token zostawia NAJWYZSZY TF dla tokenu',
  solRows.length === 1 && solRows[0].tf === '1d',
  solRows.map(s => `${s.tf}/score=${s.score}`).join(' | ') || 'brak wiersza SOL')
const noDedupe = call('/api/v1/observations/setups', { window_h: '72', limit: '20', dedupe: '0' }).top
check('S5 dedupe=0 pokazuje oba TF tokenu (nic nie znika z systemu)',
  noDedupe.filter(s => s.token === 'SOL').length === 2,
  noDedupe.filter(s => s.token === 'SOL').map(s => s.tf).join(','))

/* ------------------------------------------------ S6: counts.by_tf zgodne */
const byTfHand = top.reduce((acc, s) => { acc[s.tf_label] = (acc[s.tf_label] || 0) + 1; return acc }, {})
check('S6 counts.by_tf == przeliczenie z listy TOP',
  JSON.stringify(body.counts.by_tf) === JSON.stringify(byTfHand),
  JSON.stringify(body.counts.by_tf))

/* --------------------------------- S7: zero nowych wierszy w paper_orders */
const db2 = new DatabaseSync(OBS_DB, { readOnly: true })
const ordersAfter = db2.prepare('SELECT COUNT(*) n FROM paper_orders').get().n
db2.close()
check('S7 paper_orders bez zmian po wywolaniu endpointu',
  ordersBefore === ordersAfter, `${ordersBefore} -> ${ordersAfter}`)

/* ---------------------------------------------------------------- RAPORT */
console.log('\nTOP 10 po zmianie:')
top.forEach((s, i) => console.log(
  `  ${String(i + 1).padStart(2)}. ${s.tf_label.padEnd(3)} (rank ${String(s.tf_rank).padStart(2)}) ` +
  `${String(s.token).padEnd(5)} score ${String(s.score).padStart(3)} · ${s.engine}`))
console.log('\nTF w TOP10:', JSON.stringify(body.counts.by_tf))

fs.rmSync(TMP, { recursive: true, force: true })
console.log(fail === 0 ? '\nPASS — wszystkie sprawdzenia OK' : `\nFAIL — ${fail} sprawdzen nie przeszlo`)
process.exit(fail === 0 ? 0 : 1)
