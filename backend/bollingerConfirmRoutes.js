import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * bollingerConfirmRoutes.js — API skanera "Bollinger confirm" (4 TF).
 *
 * Endpointy:
 *   GET /api/v1/bollinger-confirm        — pelny snapshot (sygnaly + summary)
 *   GET /api/v1/bollinger-confirm/health — lekki status (istnienie bazy, wiek przebiegu)
 *
 * ZASADY (spojne z ichimokuRsiRoutes.js / stateRoutes.js):
 *  - TYLKO ODCZYT: `node:sqlite` DatabaseSync w trybie `{ readOnly: true }`.
 *  - brak danych = puste tablice + `null` (NIGDY "-", NIGDY wymyslone liczby),
 *  - cache 60 s (silnik leci co godzine — A12-NO-15M-2026-12-07),
 *  - kontrakt sygnalu = DOKLADNIE 15 pol z karty; pola zakazane (sl/tp1/tp2/rr/
 *    invalidation/size/position_id) sa dodatkowo twardo usuwane z odpowiedzi,
 *    nawet gdyby kiedys trafily do bazy — to skaner, nie liczy pozycji.
 *
 * Baza: <DATA_DIR>/bollinger_confirm/bollinger_confirm.sqlite
 *   runs(id, ts, ts_iso, tokens_scanned, signals_n, signals_active, confirmed_n,
 *        confluence_tokens, by_tf_json, by_side_json, by_confluence_json,
 *        engine_ver, rule_version, errors_count, duration_ms, note)
 *   signals(id, run_id, ts, ts_iso, token, tf, side, price, pct_b, lower, upper,
 *        mid, consec_out, bbw, bbw_pct, confirmed, confluence_tfs, labels, status)
 * Sidecar: <DATA_DIR>/bollinger_confirm/latest.json (fallback, gdy baza niedostepna)
 */
import fs from 'fs'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const DB_PATH = process.env.BOLLINGER_CONFIRM_DB
  || path.join(DATA_DIR, 'bollinger_confirm', 'bollinger_confirm.sqlite')
const JSON_PATH = process.env.BOLLINGER_CONFIRM_JSON
  || path.join(DATA_DIR, 'bollinger_confirm', 'latest.json')
const CACHE_TTL_MS = Number(process.env.BOLLINGER_CONFIRM_CACHE_TTL_MS || 60000)

const SERVICE = 'hl-screener-api'
const API_VERSION = '1.0.0'
const SOURCE = `${SERVICE}/bollingerConfirmRoutes@${API_VERSION}`
const SCHEMA_VERSION = '1.0'
const ENGINE = 'bollinger_confirm'

/** Kontrakt sygnalu — DOKLADNIE te pola (karta: "dokladnie te, nic wiecej"). */
const SIGNAL_FIELDS = [
  'token', 'tf', 'side', 'ts', 'price', 'pct_b', 'lower', 'upper', 'mid',
  'consec_out', 'bbw', 'bbw_pct', 'confirmed', 'confluence_tfs', 'labels',
]

/** Pola ZAKAZANE w tym silniku — nigdy nie moga pojawic sie w API. */
const FORBIDDEN_FIELDS = ['sl', 'tp1', 'tp2', 'rr', 'invalidation', 'size', 'position_id']

// A12-NO-15M-2026-12-07: 15m usuniete z silnika (decyzja Artema: najczestszy TF = 1h).
const TFS = ['1h', '3h', '1d']

const nowMs = () => Date.now()
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString())

function openRo(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true })
}

function safeGet(dbPath, sql, ...params) {
  let db = null
  try {
    db = openRo(dbPath)
    return { row: db.prepare(sql).get(...params) || null }
  } catch (e) {
    return { row: null, error: e.message }
  } finally {
    try { db && db.close() } catch {}
  }
}

function safeAll(dbPath, sql, ...params) {
  let db = null
  try {
    db = openRo(dbPath)
    return { rows: db.prepare(sql).all(...params) }
  } catch (e) {
    return { rows: [], error: e.message }
  } finally {
    try { db && db.close() } catch {}
  }
}

function parseJson(raw, fallback) {
  if (raw == null) return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

/** Jeden wiersz bazy -> kontrakt sygnalu (whitelist + twarde usuniecie zakazanych). */
function toSignal(row) {
  const s = {
    token: row.token ?? null,
    tf: row.tf ?? null,
    side: row.side ?? null,
    ts: row.ts != null ? Number(row.ts) : null,
    price: row.price != null ? Number(row.price) : null,
    pct_b: row.pct_b != null ? Number(row.pct_b) : null,
    lower: row.lower != null ? Number(row.lower) : null,
    upper: row.upper != null ? Number(row.upper) : null,
    mid: row.mid != null ? Number(row.mid) : null,
    consec_out: row.consec_out != null ? Number(row.consec_out) : null,
    bbw: row.bbw != null ? Number(row.bbw) : null,
    bbw_pct: row.bbw_pct != null ? Number(row.bbw_pct) : null,
    confirmed: row.confirmed != null ? Number(row.confirmed) : null,
    confluence_tfs: parseJson(row.confluence_tfs, []),
    labels: parseJson(row.labels, []),
  }
  for (const k of FORBIDDEN_FIELDS) delete s[k]
  return s
}

/** Sygnal z latest.json -> kontrakt (te same 15 pol, te same zakazy). */
function toSignalFromJson(raw) {
  const s = {}
  for (const k of SIGNAL_FIELDS) {
    const v = raw ? raw[k] : null
    s[k] = v === undefined ? null : v
  }
  if (!Array.isArray(s.confluence_tfs)) s.confluence_tfs = s.confluence_tfs ? [String(s.confluence_tfs)] : []
  if (!Array.isArray(s.labels)) s.labels = []
  for (const k of FORBIDDEN_FIELDS) delete s[k]
  return s
}

function summarize(signals, extra) {
  const byTf = {}
  for (const tf of TFS) byTf[tf] = 0
  const bySide = {}
  const byConf = {}
  let confirmed = 0
  let knotOnly = 0
  let confluenceN = 0
  const tokens = new Set()
  for (const s of signals) {
    byTf[s.tf] = (byTf[s.tf] || 0) + 1
    bySide[s.side] = (bySide[s.side] || 0) + 1
    const key = Array.isArray(s.confluence_tfs) && s.confluence_tfs.length > 1
      ? [...s.confluence_tfs].sort((a, b) => TFS.indexOf(a) - TFS.indexOf(b)).join('+')
      : '1 TF'
    byConf[key] = (byConf[key] || 0) + 1
    if (s.confirmed === 1) confirmed++
    if (s.confirmed === 0) knotOnly++
    if (Array.isArray(s.confluence_tfs) && s.confluence_tfs.length >= 2) confluenceN++
    if (s.token) tokens.add(s.token)
  }
  return {
    signals_n: signals.length,
    confirmed_n: confirmed,
    knot_only_n: knotOnly,
    tokens_with_signals: tokens.size,
    confluence_n: confluenceN,
    by_tf: byTf,
    by_side: bySide,
    by_confluence: byConf,
    tokens_scanned: extra.tokens_scanned != null ? extra.tokens_scanned : null,
    errors_count: extra.errors_count != null ? extra.errors_count : null,
    duration_s: extra.duration_s != null ? extra.duration_s : null,
  }
}

function readFromDb() {
  const lastRunRes = safeGet(DB_PATH, 'SELECT * FROM runs ORDER BY id DESC LIMIT 1')
  if (lastRunRes.error) return { error: `odczyt runs: ${lastRunRes.error}` }
  const run = lastRunRes.row
  if (!run) return { error: 'brak wiersza przebiegu w tabeli runs' }
  const sigRes = safeAll(
    DB_PATH,
    'SELECT token, tf, side, ts, price, pct_b, lower, upper, mid, consec_out, bbw, bbw_pct, '
    + 'confirmed, confluence_tfs, labels FROM signals WHERE run_id = ? '
    + 'ORDER BY CASE tf WHEN \'1h\' THEN 1 WHEN \'3h\' THEN 2 WHEN \'1d\' THEN 3 ELSE 9 END, '
    + 'token, side',
    run.id,
  )
  if (sigRes.error) return { error: `odczyt signals: ${sigRes.error}` }
  const signals = sigRes.rows.map(toSignal)
  return {
    run,
    signals,
    by_tf_db: parseJson(run.by_tf_json, null),
    by_side_db: parseJson(run.by_side_json, null),
    by_conf_db: parseJson(run.by_confluence_json, null),
  }
}

function readFromJson() {
  try {
    const raw = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'))
    const sm = raw.summary || {}
    return {
      signals: Array.isArray(raw.signals) ? raw.signals.map(toSignalFromJson) : [],
      last_run: raw.last_run || raw.ts_iso || raw.utc || null,
      ts: raw.ts || null,
      tokens_scanned: sm.tokens_scanned != null ? sm.tokens_scanned : null,
      errors_count: sm.errors_count != null ? sm.errors_count : null,
      duration_s: raw.duration_s != null ? raw.duration_s : null,
      note: raw.note || null,
      summary_src: sm,
      signals_total: raw.signals_total != null ? raw.signals_total : (raw.signals || []).length,
    }
  } catch (e) {
    return { error: e.message }
  }
}

function buildSnapshot() {
  const dbExists = fs.existsSync(DB_PATH)
  const jsonExists = fs.existsSync(JSON_PATH)
  const out = {
    schema_version: SCHEMA_VERSION,
    engine: ENGINE,
    engine_label: 'Bollinger confirm',
    source: SOURCE,
    generated_at: iso(nowMs()),
    db_path: DB_PATH,
    db_exists: dbExists,
    failure: null,
    missing_reason: null,
    last_run: null,
    summary: null,
    signals: [],
    signals_total: 0,
    forbidden_fields_present: [],
    contract_fields: SIGNAL_FIELDS,
  }

  if (dbExists) {
    const dbRes = readFromDb()
    if (!dbRes.error) {
      const run = dbRes.run
      out.last_run = {
        ts: run.ts != null ? Number(run.ts) : null,
        ts_iso: run.ts_iso || run.utc || null,
        run_id: run.id != null ? Number(run.id) : null,
        engine_ver: run.engine_ver || null,
        rule_version: run.rule_version || null,
        tokens_scanned: run.tokens_scanned != null ? Number(run.tokens_scanned) : null,
        signals_n: run.signals_n != null ? Number(run.signals_n) : null,
        signals_active: run.signals_active != null ? Number(run.signals_active) : null,
        confirmed_n: run.confirmed_n != null ? Number(run.confirmed_n) : null,
        confluence_tokens: run.confluence_tokens != null ? Number(run.confluence_tokens) : null,
        errors_count: run.errors_count != null ? Number(run.errors_count) : null,
        duration_ms: run.duration_ms != null ? Number(run.duration_ms) : null,
        note: run.note || null,
      }
      out.summary = summarize(dbRes.signals, {
        tokens_scanned: run.tokens_scanned,
        errors_count: run.errors_count,
        duration_s: run.duration_ms != null ? Math.round(run.duration_ms) / 1000 : null,
      })
      // liczniki z silnika (zapisane w runs) obok przeliczonych z wierszy —
      // rozbieznosc ma byc widoczna w jednej odpowiedzi, nie ukryta
      out.summary.by_tf_runs = dbRes.by_tf_db
      out.summary.by_side_runs = dbRes.by_side_db
      out.summary.by_confluence_runs = dbRes.by_conf_db
      out.signals = dbRes.signals
      out.signals_total = dbRes.signals.length
    } else {
      out.failure = dbRes.error
    }
  }

  // fallback: sidecar latest.json (ten sam przebieg silnika)
  if (!out.summary && jsonExists) {
    const js = readFromJson()
    if (!js.error) {
      out.signals = js.signals
      out.signals_total = js.signals_total
      out.last_run = out.last_run || {
        ts_iso: js.last_run,
        ts: js.ts,
        tokens_scanned: js.tokens_scanned,
        errors_count: js.errors_count,
        note: js.note,
      }
      out.summary = summarize(js.signals, {
        tokens_scanned: js.tokens_scanned,
        errors_count: js.errors_count,
        duration_s: js.duration_s,
      })
      out.source_sidecar = JSON_PATH
    } else {
      out.failure = out.failure || `latest.json: ${js.error}`
    }
  }

  if (!out.summary) {
    out.summary = summarize([], {})
    if (!dbExists && !jsonExists) {
      out.missing_reason = `brak bazy ${DB_PATH} i pliku ${JSON_PATH}`
    } else {
      out.missing_reason = out.failure || 'brak danych przebiegu'
    }
  }

  // twardy audyt kontraktu: zadne zakazane pole nie moze wyjsc w odpowiedzi
  const present = new Set()
  for (const s of out.signals) {
    for (const k of Object.keys(s)) {
      if (FORBIDDEN_FIELDS.includes(k)) present.add(k)
      if (!SIGNAL_FIELDS.includes(k)) delete s[k]
    }
  }
  out.forbidden_fields_present = [...present]
  return out
}

let CACHE = { ts: 0, data: null }

function snapshotCached(force) {
  const now = nowMs()
  if (!force && CACHE.data && now - CACHE.ts < CACHE_TTL_MS) {
    return { ...CACHE.data, cached: true, cache_age_s: Math.round((now - CACHE.ts) / 1000) }
  }
  const data = buildSnapshot()
  CACHE = { ts: now, data }
  return { ...data, cached: false, cache_age_s: 0 }
}

export function setupBollingerConfirmRoutes(app) {
  app.get('/api/v1/bollinger-confirm', (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true'
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      res.json(snapshotCached(force))
    } catch (e) {
      res.status(500).json({
        error: 'bollinger_confirm_failed',
        message: e.message,
        source: SOURCE,
        ts: iso(nowMs()),
      })
    }
  })

  app.get('/api/v1/bollinger-confirm/health', (req, res) => {
    try {
      const exists = fs.existsSync(DB_PATH)
      const last = exists ? safeGet(DB_PATH, 'SELECT ts_iso, tokens_scanned, signals_n, errors_count FROM runs ORDER BY id DESC LIMIT 1') : {}
      const row = last && last.row ? last.row : null
      const ageMin = row && row.ts_iso
        ? Math.round((nowMs() - Date.parse(row.ts_iso)) / 60000 * 10) / 10
        : null
      res.json({
        source: SOURCE,
        ts: iso(nowMs()),
        db_path: DB_PATH,
        db_exists: exists,
        status: exists && row ? 'ok' : 'brak danych',
        last_run: row ? {
          ts_iso: row.ts_iso,
          tokens_scanned: row.tokens_scanned != null ? Number(row.tokens_scanned) : null,
          signals_n: row.signals_n != null ? Number(row.signals_n) : null,
          errors_count: row.errors_count != null ? Number(row.errors_count) : null,
        } : null,
        age_min: ageMin,
        missing_reason: exists ? (row ? null : (last && last.error) || 'brak przebiegu') : `brak bazy ${DB_PATH}`,
      })
    } catch (e) {
      res.status(500).json({ error: 'bollinger_confirm_health_failed', message: e.message, source: SOURCE })
    }
  })
}

export default setupBollingerConfirmRoutes
