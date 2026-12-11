/**
 * calibrationRoutes_selftest.mjs — test jednostkowy raportu kalibracji
 * (karta t_ec36fd0a). Uzywa tymczasowej bazy w katalogu skryptow —
 * NIGDY nie dotyka obs.sqlite na VPS.
 *
 * Uruchomienie: node backend/calibrationRoutes_selftest.mjs
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'
import { buildCalibrationReport, findMonotonicityBreak, BUCKET_LABELS } from './calibrationRoutes.js'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cal-selftest-'))
const dbPath = path.join(tmpDir, 'test.sqlite')

let failures = 0
function check(name, cond, extra = '') {
  if (cond) {
    console.log(`  OK   ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL ${name} ${extra}`)
  }
}

const db = new DatabaseSync(dbPath)
db.exec(`CREATE TABLE observations (
  id INTEGER PRIMARY KEY, ts INTEGER, outcome TEXT, outcome_r REAL, context_json TEXT
);`)
db.exec(`CREATE TABLE obs_triage_t3 (
  obs_id INTEGER PRIMARY KEY, signal_confidence INTEGER
);`)

const now = Date.now()
const day = 24 * 3600 * 1000
// id, ts, outcome, outcome_r, confidence
const rows = [
  // bucket 40-49: 2 tp / 0 sl -> WR 100%
  [1, now - 2 * day, 'tp', 1.2, 45],
  [2, now - 3 * day, 'tp', 0.8, 48],
  // bucket 50-59: 1 tp / 3 sl -> WR 25%  => ZLAMANIE monotonicznosci
  [3, now - 4 * day, 'tp', 1.0, 55],
  [4, now - 5 * day, 'sl', -1.0, 55],
  [5, now - 6 * day, 'sl', -1.0, 58],
  [6, now - 7 * day, 'sl', -1.0, 52],
  // bucket 90-100: 1 tp
  [7, now - 8 * day, 'tp', 2.0, 95],
  // nierozstrzygnieta — musi byc pominieta
  [8, now - 9 * day, 'nierozstrzygnieta', 0.0, 60],
  // poza oknem 30 dni — musi byc pominiete
  [9, now - 40 * day, 'tp', 1.0, 55]
]
const insObs = db.prepare('INSERT INTO observations (id, ts, outcome, outcome_r, context_json) VALUES (?,?,?,?,?)')
const insT3 = db.prepare('INSERT INTO obs_triage_t3 (obs_id, signal_confidence) VALUES (?,?)')
for (const [id, ts, outcome, r, conf] of rows) {
  insObs.run(id, ts, outcome, r, JSON.stringify({ note: 'selftest' }))
  insT3.run(id, conf)
}

console.log('TEST: buildCalibrationReport')
const rep = buildCalibrationReport(db, 30)

check('zwraca 10 bucketow', rep.buckets.length === 10, `(${rep.buckets.length})`)
check('wszystkie etykiety 0-9..90-100', JSON.stringify(rep.buckets.map(b => b.range)) === JSON.stringify(BUCKET_LABELS))
check('pusty bucket ma n=0 i wr=null', rep.buckets[0].n === 0 && rep.buckets[0].wr_pct === null)
check('bucket 0-9 nie pominiety (jest w liscie)', rep.buckets.some(b => b.range === '0-9'))
check('n_resolved = 7 (pominieto nierozstrzygnieta i poza oknem)', rep.header.n_resolved === 7, `(${rep.header.n_resolved})`)
check('n_tp=4, n_sl=3', rep.header.n_tp === 4 && rep.header.n_sl === 3)
check('bucket 40-49: n=2, WR=100', rep.buckets[4].n === 2 && rep.buckets[4].wr_pct === 100)
check('bucket 50-59: n=4, WR=25', rep.buckets[5].n === 4 && rep.buckets[5].wr_pct === 25)
check('bucket 90-100: n=1, WR=100', rep.buckets[9].n === 1 && rep.buckets[9].wr_pct === 100)
// Brier: (0.45-1)^2 + (0.48-1)^2 + (0.55-1)^2 + 0.55^2 + 0.58^2 + 0.52^2 + (0.95-1)^2
const expectedBrier = (0.55 * 0.55 + 0.52 * 0.52 + 0.45 * 0.45 + 0.3025 + 0.3364 + 0.2704 + 0.0025) / 7
check('Brier policzony poprawnie', Math.abs(rep.header.brier_score - expectedBrier) < 1e-6, `(${rep.header.brier_score} vs ${expectedBrier})`)
check('werdykt monotonicznosci = NIEMONOTONICZNA', rep.header.monotonicity_verdict === 'NIEMONOTONICZNA')
check('zlamanie wskazane w buckiecie 50-59', rep.monotonicity.at_range === '50-59')
check('liczebnosc zlamania podana (n_before/n_after)', rep.monotonicity.n_before === 2 && rep.monotonicity.n_after === 4)
check('wykres kalibracji obecny (svg)', typeof rep.chart.svg === 'string' && rep.chart.svg.startsWith('<svg'))
check('wykres ma punkty predicted vs actual', rep.chart.points.length === 3)
check('baseline Billa obecny', rep.baseline.n === 63 && rep.baseline.verdict === 'NIEMONOTONICZNA')
check('baseline_comparison ma 2 pasma', rep.baseline_comparison.length === 2)
check('brak bledu: source_table = obs_triage_t3', rep.source_table === 'obs_triage_t3')
check('brak missing_reason gdy sa dane', rep.missing_reason === null)

console.log('TEST: findMonotonicityBreak')
const mono = findMonotonicityBreak([
  { bucket: 0, range: '0-9', n: 0, wr_pct: null },
  { bucket: 1, range: '10-19', n: 3, wr_pct: 40 },
  { bucket: 2, range: '20-29', n: 2, wr_pct: 40 }
])
check('brak zlamania przy 40==40', mono.broken === false)
const mono2 = findMonotonicityBreak([
  { bucket: 1, range: '10-19', n: 3, wr_pct: 60 },
  { bucket: 2, range: '20-29', n: 2, wr_pct: 40 }
])
check('zlamanie wykryte przy spadku 60->40', mono2.broken === true && mono2.at_range === '20-29')

db.close()
fs.rmSync(tmpDir, { recursive: true, force: true })

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
