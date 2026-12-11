import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * calibrationRoutes.js — read-only raport kalibracji `signal_confidence`
 * (karta t_ec36fd0a, etap T4 triage).
 *
 * Endpoint:
 *   GET /api/v1/reports/triage/calibration?days=30
 *
 * Cel: 10 bucketow confidence (0-9 ... 90-100) z N i WR, Brier score,
 * test monotonicznosci WR po bucketach, wykres kalibracji predicted vs actual
 * oraz zestawienie z baseline'em (Bill, 02.12).
 *
 * ZASADY (jak w triageRoutes.js / observationsRoutes.js):
 *  - TYLKO ODCZYT: `new DatabaseSync(DB_PATH, { readOnly: true })`, zero zapisow,
 *    zero zmian w scoringu, zero zmian w danych,
 *  - brak danych = jawny `missing_reason` + `n=0` w bucketach, NIGDY wymyślona
 *    liczba i NIGDY "-",
 *  - zawsze emitowane jest wszystkie 10 bucketow (puste jako n=0),
 *  - rozstrzygniete obserwacje = outcome IN ('tp','sl') (bez 'nierozstrzygnieta',
 *    'invalidacja', 'wygasla_ttl').
 *
 * ZRODLO confidence (w kolejnosci):
 *  1) tabela `obs_triage_t3` w obs.sqlite (etap T3: signal_confidence per obs_id),
 *  2) fallback: `observations.context_json -> signal_confidence` (gdy T3 nie
 *     zapisalo jeszcze tabeli),
 *  3) brak -> `source: null`, `missing_reason`, wszystkie buckety n=0.
 *
 * Metryki:
 *  - WR = tp / (tp + sl) w bucketcie
 *  - Brier = mean((p - y)^2), p = signal_confidence/100, y = 1 dla tp, 0 dla sl
 *  - monotonicznosc: w buckiecie z n>0 WR nie moze spasc; pierwsze zlamanie
 *    raportowane wraz z liczebnosciami obu sasiednich bucketow
 */
import path from 'path'
import { DatabaseSync } from 'node:sqlite'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const OBS_DB = process.env.OBS_DB || path.join(DATA_DIR, 'observations', 'obs.sqlite')

const SERVICE = 'hl-screener-api'
const API_VERSION = '1.0.0'
const SCHEMA_VERSION = '1.0'
const SOURCE = `${SERVICE}/calibrationRoutes@${API_VERSION}`

const DEFAULT_DAYS = 30
const MAX_DAYS = 365
const RESOLVED_OUTCOMES = ['tp', 'sl']

/** Baseline z Bill (02.12) — punkt porownania dla tego raportu. */
export const BASELINE_2026_12_02 = {
  source: 'Bill, 02.12.2026',
  n: 63,
  bands: [
    { range: '40-49', wr_pct: 50.0 },
    { range: '50-59', wr_pct: 95.8 }
  ],
  verdict: 'NIEMONOTONICZNA',
  note: 'pasmo 40-49 = 50% WR przy 50-59 = 95,8% WR (N=63) — zlamanie monotonicznosci',
}

/** Nazwy bucketow: 0-9, 10-19, ..., 90-100. */
export const BUCKET_LABELS = [
  '0-9', '10-19', '20-29', '30-39', '40-49',
  '50-59', '60-69', '70-79', '80-89', '90-100'
]

function bucketIndex(conf) {
  // 0..100 -> 0..9 ; 100 trafia do ostatniego bucketu
  let i = Math.floor(Number(conf) / 10)
  if (!Number.isFinite(i)) return -1
  if (i < 0) i = 0
  if (i > 9) i = 9
  return i
}

function emptyBuckets() {
  return BUCKET_LABELS.map((label, i) => ({
    bucket: i,
    range: label,
    predicted_pct: i === 9 ? 95 : i * 10 + 5,
    n: 0,
    tp: 0,
    sl: 0,
    wr_pct: null,
    avg_r: null,
    calibration_gap_pp: null
  }))
}

/** SELECT-only: czy tabela obs_triage_t3 istnieje? */
function hasT3Table(db) {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='obs_triage_t3'"
  ).get()
  return !!row
}

function readResolvedRows(db, useT3, sinceMs) {
  if (useT3) {
    return db.prepare(
      `SELECT t.obs_id AS obs_id,
              t.signal_confidence AS conf,
              o.outcome AS outcome,
              o.outcome_r AS outcome_r,
              o.ts AS ts
         FROM obs_triage_t3 t
         JOIN observations o ON o.id = t.obs_id
        WHERE o.outcome IN ('tp','sl')
          AND t.signal_confidence IS NOT NULL
          AND o.ts >= ?
        ORDER BY o.ts ASC`
    ).all(sinceMs)
  }
  return db.prepare(
    `SELECT o.id AS obs_id,
            json_extract(o.context_json, '$.signal_confidence') AS conf,
            o.outcome AS outcome,
            o.outcome_r AS outcome_r,
            o.ts AS ts
       FROM observations o
      WHERE o.outcome IN ('tp','sl')
        AND json_extract(o.context_json, '$.signal_confidence') IS NOT NULL
        AND o.ts >= ?
      ORDER BY o.ts ASC`
  ).all(sinceMs)
}

function brierScore(rows) {
  let s = 0
  let n = 0
  for (const r of rows) {
    const p = Number(r.conf) / 100
    const y = r.outcome === 'tp' ? 1 : 0
    if (!Number.isFinite(p)) continue
    s += (p - y) * (p - y)
    n += 1
  }
  return n ? s / n : null
}

/**
 * Test monotonicznosci: po bucketach z n>0 WR nie moze byc mniejszy niz w
 * poprzednim zwartym buckiecie. Zwraca pierwsze zlamanie.
 */
export function findMonotonicityBreak(buckets) {
  const filled = buckets.filter(b => b.n > 0)
  for (let i = 1; i < filled.length; i += 1) {
    const prev = filled[i - 1]
    const cur = filled[i]
    if (cur.wr_pct < prev.wr_pct) {
      return {
        broken: true,
        at_bucket: cur.bucket,
        at_range: cur.range,
        wr_before_pct: prev.wr_pct,
        wr_after_pct: cur.wr_pct,
        n_before: prev.n,
        n_after: cur.n,
        drop_pp: Number((prev.wr_pct - cur.wr_pct).toFixed(2)),
        message: `zlamanie monotonicznosci: WR spada z ${prev.wr_pct.toFixed(1)}% (${prev.range}, n=${prev.n}) do ${cur.wr_pct.toFixed(1)}% (${cur.range}, n=${cur.n})`
      }
    }
  }
  return {
    broken: false,
    at_bucket: null,
    at_range: null,
    n_before: null,
    n_after: null,
    message: filled.length < 2
      ? 'za malo wypelnionych bucketow (n>=2) na test monotonicznosci'
      : 'brak zlamania: WR rosnie (lub jest staly) po wszystkich wypelnionych bucketach'
  }
}

/** Prosty wykres kalibracji predicted vs actual (SVG w odpowiedzi). */
export function buildCalibrationChart(buckets, brier) {
  const W = 420
  const H = 260
  const PAD = 36
  const px = (v) => PAD + (v / 100) * (W - PAD * 2)
  const py = (v) => H - PAD - (v / 100) * (H - PAD * 2)

  const parts = []
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Kalibracja signal_confidence: predicted vs actual">`)
  parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#0f1115"/>`)
  parts.push(`<line x1="${px(0)}" y1="${py(0)}" x2="${px(100)}" y2="${py(100)}" stroke="#4b5563" stroke-dasharray="4 4"/>`)
  for (const v of [0, 25, 50, 75, 100]) {
    parts.push(`<line x1="${px(v)}" y1="${PAD}" x2="${px(v)}" y2="${H - PAD}" stroke="#1f2937"/>`)
    parts.push(`<line x1="${px(0)}" y1="${py(v)}" x2="${px(100)}" y2="${py(v)}" stroke="#1f2937"/>`)
    parts.push(`<text x="${px(v)}" y="${H - PAD + 14}" fill="#9ca3af" font-size="10" text-anchor="middle">${v}%</text>`)
    parts.push(`<text x="${PAD - 6}" y="${py(v) + 3}" fill="#9ca3af" font-size="10" text-anchor="end">${v}%</text>`)
  }
  // linia laczaca punkty (predicted -> actual) — odchylenie od przekatnej = brak kalibracji
  const pts = buckets.filter(b => b.n > 0)
  if (pts.length) {
    const d = pts.map((b, i) => `${i === 0 ? 'M' : 'L'}${px(b.predicted_pct).toFixed(1)},${py(b.wr_pct).toFixed(1)}`).join(' ')
    parts.push(`<path d="${d}" fill="none" stroke="#38bdf8" stroke-width="2"/>`)
  }
  for (const b of pts) {
    const r = Math.max(3, Math.min(9, 2 + Math.sqrt(b.n) / 2))
    parts.push(`<circle cx="${px(b.predicted_pct).toFixed(1)}" cy="${py(b.wr_pct).toFixed(1)}" r="${r.toFixed(1)}" fill="#38bdf8" fill-opacity="0.85"><title>${b.range}: predicted ${b.predicted_pct}% / actual ${b.wr_pct.toFixed(1)}% (n=${b.n})</title></circle>`)
  }
  parts.push(`<text x="${W / 2}" y="${H - 6}" fill="#9ca3af" font-size="11" text-anchor="middle">predicted signal_confidence</text>`)
  parts.push(`<text x="12" y="${H / 2}" fill="#9ca3af" font-size="11" text-anchor="middle" transform="rotate(-90 12 ${H / 2})">actual WR</text>`)
  parts.push(`<text x="${W - 8}" y="16" fill="#e5e7eb" font-size="11" text-anchor="end">Brier: ${brier === null ? 'n/a' : brier.toFixed(4)}</text>`)
  parts.push('</svg>')
  return parts.join('')
}

function buildBaselineComparison(buckets) {
  const byRange = {}
  for (const b of buckets) byRange[b.range] = b
  return BASELINE_2026_12_02.bands.map(band => {
    const cur = byRange[band.range] || null
    return {
      range: band.range,
      baseline_wr_pct: band.wr_pct,
      current_wr_pct: cur && cur.n > 0 ? cur.wr_pct : null,
      current_n: cur ? cur.n : 0,
      delta_pp: cur && cur.n > 0 ? Number((cur.wr_pct - band.wr_pct).toFixed(2)) : null
    }
  })
}

export function buildCalibrationReport(db, days) {
  const nowMs = Date.now()
  const sinceMs = nowMs - days * 24 * 3600 * 1000

  const useT3 = hasT3Table(db)
  const sourceTable = useT3 ? 'obs_triage_t3' : 'observations.context_json'
  const rows = readResolvedRows(db, useT3, sinceMs)

  const buckets = emptyBuckets()
  let brierSum = 0
  let brierN = 0
  let tpTotal = 0
  let slTotal = 0
  const confSum = new Array(10).fill(0)

  for (const r of rows) {
    const bi = bucketIndex(r.conf)
    if (bi < 0) continue
    const b = buckets[bi]
    b.n += 1
    if (r.outcome === 'tp') { b.tp += 1; tpTotal += 1 } else { b.sl += 1; slTotal += 1 }
    const p = Number(r.conf) / 100
    const y = r.outcome === 'tp' ? 1 : 0
    brierSum += (p - y) * (p - y)
    brierN += 1
    confSum[bi] += Number(r.conf)
    if (Number.isFinite(r.outcome_r)) b._rSum = (b._rSum || 0) + Number(r.outcome_r)
  }

  for (const b of buckets) {
    if (b.n > 0) {
      b.wr_pct = Number(((b.tp / b.n) * 100).toFixed(2))
      b.avg_r = b._rSum !== undefined ? Number((b._rSum / b.n).toFixed(4)) : null
      b.calibration_gap_pp = Number((b.wr_pct - b.predicted_pct).toFixed(2))
      b.predicted_pct = Number((confSum[b.bucket] / b.n).toFixed(2))
      delete b._rSum
    } else {
      delete b._rSum
    }
  }

  const mono = findMonotonicityBreak(buckets)
  const brier = brierN ? brierSum / brierN : null
  const nResolved = tpTotal + slTotal

  return {
    schema_version: SCHEMA_VERSION,
    source: SOURCE,
    generated_at: new Date(nowMs).toISOString(),
    window: { days, from_ts: sinceMs, to_ts: nowMs },
    source_table: sourceTable,
    missing_reason: nResolved === 0
      ? `brak rozstrzygnietych obserwacji z signal_confidence w oknie ${days}d (źródło: ${sourceTable})`
      : null,
    header: {
      n_resolved: nResolved,
      n_tp: tpTotal,
      n_sl: slTotal,
      n_with_confidence: brierN,
      wr_pct: nResolved ? Number(((tpTotal / nResolved) * 100).toFixed(2)) : null,
      avg_r: buckets.filter(b => b.n > 0).length
        ? Number((buckets.filter(b => b.n > 0).reduce((s, b) => s + (b.avg_r || 0) * b.n, 0) / nResolved).toFixed(4))
        : null,
      brier_score: brier === null ? null : Number(brier.toFixed(6)),
      n_buckets_filled: buckets.filter(b => b.n > 0).length,
      monotonic: !mono.broken && nResolved > 0,
      monotonicity_verdict: nResolved === 0
        ? 'NIEMOZLIWA_OCENA_BRAK_DANYCH'
        : (mono.broken ? 'NIEMONOTONICZNA' : 'MONOTONICZNA')
    },
    buckets,
    monotonicity: mono,
    chart: {
      type: 'calibration',
      title: 'Kalibracja signal_confidence: predicted vs actual',
      points: buckets.filter(b => b.n > 0).map(b => ({
        bucket: b.bucket,
        range: b.range,
        predicted_pct: b.predicted_pct,
        actual_wr_pct: b.wr_pct,
        n: b.n
      })),
      svg: buildCalibrationChart(buckets, brier)
    },
    baseline: BASELINE_2026_12_02,
    baseline_comparison: buildBaselineComparison(buckets)
  }
}

export function setupCalibrationRoutes(app) {
  app.get('/api/v1/reports/triage/calibration', (req, res) => {
    let days = Number(req.query.days || DEFAULT_DAYS)
    if (!Number.isFinite(days)) days = DEFAULT_DAYS
    days = Math.max(1, Math.min(MAX_DAYS, Math.floor(days)))

    let db
    try {
      db = new DatabaseSync(OBS_DB, { readOnly: true })
    } catch (e) {
      return res.status(503).json({
        schema_version: SCHEMA_VERSION,
        source: SOURCE,
        error: 'db_unavailable',
        missing_reason: `nie mozna otworzyc obs.sqlite w trybie tylko-do-odczytu: ${e.message}`
      })
    }
    try {
      const report = buildCalibrationReport(db, days)
      return res.json(report)
    } catch (e) {
      return res.status(500).json({
        schema_version: SCHEMA_VERSION,
        source: SOURCE,
        error: 'report_failed',
        message: e.message
      })
    } finally {
      try { db.close() } catch { /* ignore */ }
    }
  })
}

export default setupCalibrationRoutes
