import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * stateRoutes.js — kontrakt danych pod pasek STANU
 * (SPEC-REDESIGN-SCREENER §3.1 StatusStrip, §4 Agent-friendly, §6.1 „zero -").
 *
 * Endpointy:
 *   GET /              — katalog usługi {service, version, endpoints[], docs}
 *                        (:54450/ ma zwracac JSON, NIE martwy index.html)
 *   GET /api/v1/state  — {regime, breadth, freshness, engines[], gaps[]}
 *
 * ZASADY:
 *  - kazde pole ma `ts` i `source`; brak danych = `null` + `missing_reason`,
 *    NIGDY "-" ani wymyslona liczba,
 *  - modul jest TYLKO ODCZYTEM: otwiera bazy silnikow w trybie readOnly
 *    (node:sqlite), nie zapisuje niczego, nie zmienia logiki silnikow/scoringu.
 *
 * Zrodla (realne, zmierzone 26.11 na VPS):
 *  - breadth: <DATA_DIR>/<T>/perp/hyperliquid/{1d,1h}/data.json (196 perpow HL),
 *  - silniki: tabele `runs` / `scans` w <DATA_DIR>/<silnik>/*.sqlite + MD5 plikow .py,
 *  - triage: `candidates` (MAX(ts) w SEKUNDACH) ma pierwszenstwo przed `runs`, bo od
 *    30.11.2026 cron chodzi w `TRIAGE_MODE=ingest`, ktory nie dopisuje wiersza do `runs`
 *    (pole `last_run_source` mowi, z ktorej tabeli policzono wiek),
 *  - alerty: <DATA_DIR>/triage/triage.sqlite (tabela alerts, dry-run),
 *  - obserwacje: <OBS_DIR>/obs.sqlite (obs_status).
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { DatabaseSync } from 'node:sqlite'
import { readUpdateStatus, SOURCE_DEFS } from './snapshotRoutes.js'
// BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): liczniki tierow w panelu stanu
// musza byc liczone po tej samej bramce co /api/v1/triage (inaczej Pulpit
// pokazuje T2 z planow, ktore silnik juz odrzucil).
import { annotateCandidates } from './planFreshness.js'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const HL_ROOT = process.env.HL_ROOT || path.resolve(__dirname, '..')
const CACHE_TTL_MS = Number(process.env.STATE_CACHE_TTL_MS || 120000)
const SERVICE = 'hl-screener-api'
const API_VERSION = '1.4.0'
const SOURCE = `${SERVICE}/stateRoutes@${API_VERSION}`

/**
 * JOURNAL PRZEBIEGOW CRON (karta t_ca1693c8).
 * Kazdy job cron owiniety `tools/cronwrap.sh` pisze do journalu JSONL linie
 * `start` i `end` (tools/cron_log.py). Dzieki temu cicha awaria (job nie ruszyl,
 * wyszedl z bledem, przerwal sie w trakcie) jest WIDOCZNA jako `status: "error"`
 * / `stale` — wczesniej `errors` bylo `null` i nikt sie nie dowiadywal.
 */
const CRON_LOG_DIR = process.env.CRON_LOG_DIR || path.join(DATA_DIR, 'cron_log')
const CRON_JOURNAL_PATH = path.join(CRON_LOG_DIR, 'journal.jsonl')
const CRON_JOURNAL_READ_BYTES = Number(process.env.CRON_JOURNAL_READ_BYTES || 1500000)
const CRON_JOBS_EXTRA_PATH = path.join(CRON_LOG_DIR, 'jobs_extra.json')
const JOB_WINDOW_MS = 24 * 3600 * 1000

const EMA_PERIOD = 200
const STALE_OHLCV_H = { '1h': 4, '1d': 26 }
const STALE_FACTOR = 2 // ok <= 2x interwal crona
const TOKENS_SAMPLE = 25 // ile nazw tokenow w ląkach (payload maly)
const REGIME_RULE =
  'RISK-ON gdy >=60% tokenow nad EMA200(1d); RISK-OFF gdy <=35%; inaczej MIXED'

/**
 * Rejestr silnikow. `interval_min` = rytm crona (prog `stale` = 2x).
 * `paused` = cron celowo zakomentowany (silnik nie ma edge) — status `paused`.
 */
const ENGINE_DEFS = [
  { name: 'forward_lilben', label: 'LIL-BEN paper', py: 'forward_lilben.py',
    db: 'forward_lilben/lb.sqlite', table: 'runs', cron: '7 * * * *', interval_min: 60 },
  { name: 'forward_3h', label: '3H BBO', py: 'forward_3h.py',
    db: 'forward_3h/v3h.sqlite', table: 'runs', cron: null, interval_min: 180,
    // [ARCHIVED 2026-11-29] zastapiony przez bollinger_confirm — cron zakomentowany,
    // baza i skrypt zostaja na dysku jako rekord (nic nie kasujemy).
    archived: 'zastapiony przez bollinger_confirm (2026-11-29)' },
  // v31/v32/v33 wylaczone 2026-11-29 — zastapione przez silnik ichimoku_rsi
  { name: 'ichimoku_rsi', label: 'Ichimoku + RSI', py: 'ichimoku_rsi/engine.py',
    db: 'ichimoku_rsi/ichimoku_rsi.sqlite', table: 'signals', cron: '10 * * * *',
    interval_min: 60, maxAgeMin: 75, defaultVersion: 'ichi-rsi-v1',
    errorLog: 'ichimoku_rsi/errors.log' },
  // NOWY SILNIK 2026-11-29: skaner potwierdzen Bollingera (4 TF, zero SL/TP/R)
  { name: 'bollinger_confirm', label: 'Bollinger confirm', py: 'bollinger_confirm/engine.py',
    db: 'bollinger_confirm/bollinger_confirm.sqlite', table: 'signals',
    cron: '*/15 * * * *', interval_min: 15, maxAgeMin: 40,
    defaultVersion: 'bb-confirm-v1', errorLog: 'bollinger_confirm/errors.log' },
  { name: 'triage', label: 'Triage', py: 'triage/run_triage.py',
    db: 'triage/triage.sqlite', table: 'runs', cron: '25 * * * *', interval_min: 60 },
  { name: 'observations', label: 'Obserwacje', py: 'observations/run_observations.py',
    db: 'observations/obs.sqlite', table: null, cron: '32 * * * *', interval_min: 60 },
  // [WYDZIELONE 2026-11-30, karta t_b0d08565] Spot NIE nalezy do HL Screenera.
  // spot_ignition / spot_reversion maja wlasne API: backend/spotRoutes.js (/api/v1/spot/*)
  // i wlasna aplikacje (nginx /spot/ -> <REPO>/spot-dist). Rejestr HL ich NIE zawiera.
]

/**
 * Rejestr JOBOW CRON (karta t_ca1693c8) — kazdy wpis MUSI miec linie `start`/`end`
 * w journalu (`<DATA_DIR>/cron_log/journal.jsonl`). `interval_min` = rytm crona,
 * prog `stale` = 2x interwal. `engine` wiaze job z wpisem w `engines[]`.
 * Dodatkowe joby (testy, joby ad-hoc) mozna dopisac w `<CRON_LOG_DIR>/jobs_extra.json`.
 */
const JOB_DEFS = [
  { name: 'collect_incremental', label: 'Kolektor swiec 15m/1h', cron: '2,17,32,47 * * * *', interval_min: 15 },
  { name: 'run_update_all', label: 'UPDATE ALL (pelna historia)', cron: '43 * * * *', interval_min: 60 },
  { name: 'ichimoku_rsi', label: 'Ichimoku + RSI', cron: '10 * * * *', interval_min: 60, engine: 'ichimoku_rsi' },
  { name: 'bollinger_confirm', label: 'Bollinger confirm', cron: '*/15 * * * *', interval_min: 15, engine: 'bollinger_confirm' },
  { name: 'forward_lilben', label: 'LIL-BEN paper', cron: '7 * * * *', interval_min: 60, engine: 'forward_lilben' },
  { name: 'forward_3h', label: '3H BBO', cron: null, interval_min: 180, engine: 'forward_3h',
    archived: 'zastapiony przez bollinger_confirm (2026-11-29)' },
  { name: 'triage', label: 'Triage', cron: '25 * * * *', interval_min: 60, engine: 'triage' },
  { name: 'run_observations', label: 'Obserwacje (ingest+resolve)', cron: '32 * * * *', interval_min: 60, engine: 'observations' },
  { name: 'paper_orders_fill', label: 'Paper orders (fill/TTL)', cron: '*/15 * * * *', interval_min: 15 },
  { name: 'liq_levels', label: 'Liq levels (VPOC/NPOC/POI)', cron: '7 0 * * *', interval_min: 1440 },
  { name: 'gex_live_job', label: 'GEX live (Deribit)', cron: '7 * * * *', interval_min: 60 },
  // [t_326e13e9] licznik pochodny outcome_v2 — wczesniej chodzil TYLKO recznie,
  // wiec tabela `obs_outcome_v2` byla zamrozonym snapshotem (244 rozliczenia
  // zapisane po snapshocie byly niewidoczne dla raportow i setup_confidence.py).
  { name: 'build_outcome_v2', label: 'Licznik outcome_v2', cron: '40 * * * *', interval_min: 60 },
]

// ------------------------------------------------------------------ helpers
const nowMs = () => Date.now()
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString())
const r1 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 10) / 10)
const minAge = (ms, now) => (ms == null ? null : Math.round((now - ms) / 60000 * 10) / 10)

/** ts z baz silnikow: sekundy (<1e12) albo milisekundy. */
function tsToMs(ts) {
  if (ts == null) return null
  const n = Number(ts)
  if (!isFinite(n) || n <= 0) return null
  return n > 1e12 ? n : n * 1000
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

function md5File(p) {
  try { return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex') } catch { return null }
}

function openRo(dbPath) {
  // readOnly: modul NIE MOZE pisac do baz silnikow (zakaz z karty)
  return new DatabaseSync(dbPath, { readOnly: true })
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

function hasTable(dbPath, table) {
  const { rows } = safeAll(dbPath, `SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`)
  return rows.length > 0
}

// ------------------------------------------------------------------ breadth
function tokenDirs() {
  // Czytamy uniwersum aktywnych tokenów (z universe.json tworzonego przez server.js),
  // eliminując tokeny delistowane oraz katalogi nieperpowo-pomocnicze.
  try {
    const uPath = path.join(DATA_DIR, 'universe.json')
    if (fs.existsSync(uPath)) {
      const u = JSON.parse(fs.readFileSync(uPath, 'utf8'))
      if (Array.isArray(u) && u.length > 0) return u
    }
  } catch {}

  let entries
  try { entries = fs.readdirSync(DATA_DIR, { withFileTypes: true }) } catch { return [] }
  return entries
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'state')
    .map((d) => d.name)
}

function ohlcvFile(token, tf) {
  return path.join(DATA_DIR, token, 'perp', 'hyperliquid', tf, 'data.json')
}

function emaLast(closes, period) {
  if (closes.length < period + 1) return null
  const k = 2 / (period + 1)
  let e = closes.slice(0, period).reduce((a, b) => a + b, 0) / period
  for (let i = period; i < closes.length; i++) e = closes[i] * k + e * (1 - k)
  return e
}

/**
 * Breadth liczony z realnych swiec 1d (196 perpow HL).
 * Zmierzone na VPS: ~140 ms dla 11 MB JSON — bezpieczne dla endpointu z cache.
 */
function computeBreadth(now) {
  const tokens = tokenDirs()
  let above = 0, pos = 0, usable = 0, scanned = 0
  const stale = []
  const missingPerp = []

  for (const token of tokens) {
    const f1d = ohlcvFile(token, '1d')
    if (!fs.existsSync(f1d)) { missingPerp.push(token); continue }
    const data = readJson(f1d)
    if (!Array.isArray(data) || data.length < EMA_PERIOD + 1) { missingPerp.push(token); continue }
    scanned++
    const closes = data.map((r) => +r[4]).filter((x) => isFinite(x))
    if (closes.length < EMA_PERIOD + 1) continue
    const ema = emaLast(closes, EMA_PERIOD)
    const last = closes[closes.length - 1]
    const prev = closes[closes.length - 2]
    usable++
    if (ema != null && last > ema) above++
    if (last > prev) pos++
    try {
      const ageH = (now - fs.statSync(f1d).mtimeMs) / 3600000
      if (ageH > STALE_OHLCV_H['1d']) stale.push(token)
    } catch {}
  }

  const ts = iso(now)
  if (!usable) {
    return {
      breadth: { pct_above_ema200_1d: null, pct_pos_24h: null, universe_n: 0, ts, source: null,
        missing_reason: `brak danych 1d w ${DATA_DIR}/<T>/perp/hyperliquid/1d/data.json` },
      stale1d: [], missingPerp, tokensScanned: 0,
    }
  }
  return {
    breadth: {
      pct_above_ema200_1d: r1((100 * above) / usable),
      pct_pos_24h: r1((100 * pos) / usable),
      universe_n: usable,
      tokens_scanned: scanned,
      ts,
      source: `${DATA_DIR}/<T>/perp/hyperliquid/1d/data.json`,
      definition: {
        pct_above_ema200_1d: 'odsetek tokenow z ostatnim close > EMA200 z swiec 1d',
        pct_pos_24h: 'odsetek tokenow z ostatnim close > poprzedni close (1d)',
        ema_period: EMA_PERIOD,
      },
      missing_reason: null,
    },
    stale1d: stale,
    missingPerp,
    tokensScanned: scanned,
  }
}

function deriveRegime(pctAbove) {
  if (pctAbove == null) return null
  if (pctAbove >= 60) return 'RISK-ON'
  if (pctAbove <= 35) return 'RISK-OFF'
  return 'MIXED'
}

// ------------------------------------------------------------------ journal cron (t_ca1693c8)
/**
 * Ogon journalu JSONL bez wczytywania calego pliku (16 MB potrafi urosnac).
 * Zwraca linie w kolejnosci zapisu; przy obcieciu odrzuca pierwsza (niepelna).
 */
function readJournalTail() {
  const out = { path: CRON_JOURNAL_PATH, exists: false, size_bytes: null,
    lines_parsed: 0, truncated: false, oldest_ts: null, newest_ts: null,
    jobs: new Map(), undeclared: [], bad_lines: 0 }
  let st
  try {
    st = fs.statSync(CRON_JOURNAL_PATH)
  } catch {
    return out
  }
  out.exists = true
  out.size_bytes = st.size
  if (!st.isFile() || st.size === 0) return out
  const start = Math.max(0, st.size - CRON_JOURNAL_READ_BYTES)
  out.truncated = start > 0
  let text = ''
  try {
    const len = st.size - start
    const buf = Buffer.alloc(len)
    const fd = fs.openSync(CRON_JOURNAL_PATH, 'r')
    try { fs.readSync(fd, buf, 0, len, start) } finally { fs.closeSync(fd) }
    text = buf.toString('utf8')
  } catch {
    return out
  }
  let lines = text.split('\n')
  if (out.truncated) lines = lines.slice(1)   // pierwsza linia moze byc ucieta

  const get = (job) => {
    let s = out.jobs.get(job)
    if (!s) {
      s = { job, starts: 0, ends: 0, runs_24h: 0, failures_24h: 0, skips_24h: 0,
        last_start: null, last_end: null, last_event: null, last_exit: null,
        last_dur_s: null, last_rows: null, last_note: null, last_rc: null,
        pending_start: null, unfinished_starts: 0 }
      out.jobs.set(job, s)
    }
    return s
  }

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      out.bad_lines += 1
      continue
    }
    if (!rec || !rec.job || !rec.event) { out.bad_lines += 1; continue }
    const tsMs = Number(rec.ts_ms) || (rec.ts ? Date.parse(rec.ts) : NaN) || null
    if (tsMs != null) {
      if (out.oldest_ts == null || tsMs < Date.parse(out.oldest_ts)) out.oldest_ts = iso(tsMs)
      out.newest_ts = iso(tsMs)
    }
    out.lines_parsed += 1
    const s = get(String(rec.job))
    s.last_event = { event: rec.event, ts: rec.ts || null, ts_ms: tsMs,
      exit: rec.exit == null ? null : Number(rec.exit), rc: rec.rc == null ? null : Number(rec.rc),
      dur_s: rec.dur_s == null ? null : Number(rec.dur_s), rows: rec.rows == null ? null : Number(rec.rows),
      note: rec.note || null, skipped: rec.skipped === true }
    if (rec.event === 'start') {
      if (s.pending_start) s.unfinished_starts += 1
      s.pending_start = { ts: rec.ts || null, ts_ms: tsMs, run_id: rec.run_id || null }
      s.last_start = s.pending_start
      s.starts += 1
    } else if (rec.event === 'end') {
      s.ends += 1
      const skipped = rec.skipped === true
      const exit = rec.exit == null ? (Number(rec.rc) === 0 ? 0 : 1) : Number(rec.exit)
      if (tsMs != null && nowMs() - tsMs <= JOB_WINDOW_MS) {
        s.runs_24h += 1
        if (skipped) s.skips_24h += 1
        else if (exit !== 0) s.failures_24h += 1
      }
      if (!skipped) {
        s.last_end = { ts: rec.ts || null, ts_ms: tsMs, exit, rc: rec.rc == null ? null : Number(rec.rc),
          dur_s: rec.dur_s == null ? null : Number(rec.dur_s),
          rows: rec.rows == null ? null : Number(rec.rows), note: rec.note || null }
        s.last_exit = exit
        s.last_dur_s = s.last_end.dur_s
        s.last_rows = s.last_end.rows
        s.last_note = s.last_end.note
        s.last_rc = s.last_end.rc
      }
      s.pending_start = null
    }
  }
  return out
}

/** Status jednego joba wylacznie z journalu (bez zagladania do baz silnikow). */
function journalStatusFor(s, now, staleAfterMin, intervalMin) {
  if (!s) return { status: 'brak danych', reason: 'brak wpisu start/end w journal.jsonl' }
  const interval = Number(intervalMin) || 60
  const hangLimitMs = 2 * interval * 60000
  if (s.pending_start && s.pending_start.ts_ms != null && now - s.pending_start.ts_ms > hangLimitMs) {
    return { status: 'error',
      reason: `start bez linii end od ${s.pending_start.ts} — job przerwal sie w trakcie (timeout/kill)` }
  }
  if (!s.last_end) {
    if (s.skips_24h > 0) {
      return { status: 'stale', reason: 'tylko przebiegi pominiete (flock) — brak realnego end' }
    }
    return { status: 'error', reason: 'brak linii end — job nie ukonczyl zadnego przebiegu' }
  }
  const age = minAge(s.last_end.ts_ms, now)
  if (s.last_exit !== 0) {
    return { status: 'error',
      reason: `ostatni przebieg exit=${s.last_exit} (rc=${s.last_rc})${s.last_note ? ': ' + String(s.last_note).slice(0, 160) : ''}` }
  }
  const threshold = Number(staleAfterMin) || 2 * interval
  if (age != null && age > threshold) {
    return { status: 'stale', reason: `brak zdrowego end od ${age} min (prog ${threshold} min = 2x interwal)` }
  }
  return { status: 'ok', reason: null }
}

function loadJobDefs() {
  const defs = JOB_DEFS.slice()
  const extra = readJson(CRON_JOBS_EXTRA_PATH)
  if (Array.isArray(extra)) {
    for (const d of extra) {
      if (!d || !d.name) continue
      if (defs.some((x) => x.name === d.name)) continue
      defs.push({ ...d, extra: true })
    }
  }
  return defs
}

/** jobs[] — kazdy job cron z para start/end, last_exit, last_dur_s i statusem. */
function buildJobs(now, journal) {
  const defs = loadJobDefs()
  const jobs = defs.map((d) => {
    const s = journal.jobs.get(d.name) || null
    const out = {
      name: d.name,
      label: d.label || d.name,
      cron: d.cron || null,
      interval_min: d.interval_min == null ? null : Number(d.interval_min),
      engine: d.engine || null,
      declared: !d.extra,
      last_start: null,
      last_end: null,
      last_exit: null,
      last_dur_s: null,
      last_rc: null,
      rows: null,
      age_min: null,
      runs_24h: null,
      failures_24h: null,
      skips_24h: null,
      unfinished_starts: null,
      note: null,
      status: null,
      reason: null,
      source: `${CRON_JOURNAL_PATH} (journal.jsonl)`,
      ts: iso(now),
    }
    if (d.archived) {
      out.status = 'archived'
      out.reason = `ARCHIVED: ${d.archived}`
      out.note = out.reason
      return out
    }
    if (!s) {
      out.status = 'brak danych'
      out.reason = 'brak wpisu start/end w journal.jsonl'
      return out
    }
    out.last_start = s.last_start ? s.last_start.ts : null
    out.last_end = s.last_end ? s.last_end.ts : null
    out.last_exit = s.last_exit
    out.last_dur_s = s.last_dur_s
    out.last_rc = s.last_rc
    out.rows = s.last_rows
    out.age_min = s.last_end ? minAge(s.last_end.ts_ms, now) : null
    out.runs_24h = s.runs_24h
    out.failures_24h = s.failures_24h
    out.skips_24h = s.skips_24h
    out.unfinished_starts = s.unfinished_starts
    out.note = s.last_note ? String(s.last_note).slice(0, 240) : null
    const st = journalStatusFor(s, now, null, d.interval_min)
    out.status = st.status
    out.reason = st.reason
    // przebieg w toku (start bez end, jeszcze w normie) — jawnie, zeby nie wygladalo jak ok
    if (out.status === 'ok' && s.pending_start) {
      out.running = true
      out.note = out.note || `przebieg w toku od ${s.pending_start.ts}`
    }
    return out
  })
  // joby, ktore pisza do journalu, ale nie ma ich w rejestrze — nie moga zginac cicho
  journal.undeclared = [...journal.jobs.keys()].filter((n) => !defs.some((d) => d.name === n))
  return jobs
}

// ------------------------------------------------------------------ engines
function parseErrors(note) {
  if (!note) return { errors: null, rejected: null }
  const e = /errors=(\d+)/.exec(note)
  const r = /rejected=(\d+)/.exec(note)
  return { errors: e ? +e[1] : null, rejected: r ? +r[1] : null }
}

/**
 * [t_ca1693c8] Dokleja do wpisu silnika to, co NAPRAWDE zrobil jego job cron:
 * `last_exit`, `last_dur_s`, `errors` (liczba przebiegow z exit!=0 w 24 h — NIGDY null),
 * `job_status`/`job_reason`. `dbErrors` = stara wartosc z bazy (moze byc null).
 */
function applyJournalStats(out, def, now, journal, dbErrors) {
  out.errors_db = dbErrors
  const jobName = (JOB_DEFS.find((d) => d.engine === def.name) || {}).name ||
    (def.name === 'observations' ? 'run_observations' : def.name)
  out.job = jobName
  const js = journal && journal.jobs ? journal.jobs.get(jobName) || null : null
  if (!js) {
    out.errors = dbErrors != null ? dbErrors : 0
    out.errors_source = dbErrors != null ? 'db' : 'brak'
    out.job_status = 'brak danych'
    out.job_reason = `brak wpisu joba '${jobName}' w journal.jsonl`
    return out
  }
  out.last_start = js.last_start ? js.last_start.ts : null
  out.last_end = js.last_end ? js.last_end.ts : null
  out.last_exit = js.last_exit
  out.last_dur_s = js.last_dur_s
  out.rows = js.last_rows
  out.errors = js.runs_24h > 0 ? js.failures_24h : (dbErrors != null ? dbErrors : 0)
  out.errors_source = js.runs_24h > 0 ? 'journal' : (dbErrors != null ? 'db' : 'journal')
  if (js.last_note) out.job_note = String(js.last_note).slice(0, 240)
  const jst = journalStatusFor(js, now, def.maxAgeMin || def.interval_min * STALE_FACTOR, def.interval_min)
  out.job_status = jst.status
  out.job_reason = jst.reason
  return out
}

function engineSnapshot(def, now, journal = null) {
  const dbPath = path.join(DATA_DIR, def.db)
  const pyPath = path.join(HL_ROOT, def.py)
  const out = {
    name: def.name,
    label: def.label,
    version: null,
    last_run: null,
    last_run_utc: null,
    age_min: null,
    open_positions: null,
    errors: null,
    rejected: null,
    md5: null,
    cron: def.cron,
    interval_min: def.interval_min,
    status: null,
    missing_reason: null,
    // [t_ca1693c8] z journalu cron — pola zawsze obecne, `errors` nigdy null
    job: null,
    last_exit: null,
    last_dur_s: null,
    last_start: null,
    last_end: null,
    rows: null,
    errors_db: null,
    errors_source: null,
    job_status: null,
    job_reason: null,
  }

  out.md5 = md5File(pyPath)
  if (out.md5 == null) out.missing_reason = `brak pliku ${pyPath}`
  // ichimoku_rsi: liczniki sygnalow (wypelniane w bloku def.table === 'signals')
  if (def.table === 'signals') {
    out.open_count = null
    out.total_count = null
    out.last_run_iso = null
  }

  // [t_ca1693c8] journal cron: `last_exit`/`last_dur_s`/`errors` wypelnione ZAWSZE,
  // takze gdy baza silnika nie istnieje (wtedy wartosci z journalu, errors z journalu)
  applyJournalStats(out, def, now, journal, null)

  if (!fs.existsSync(dbPath)) {
    out.status = 'brak danych'
    out.missing_reason = `brak bazy ${dbPath}`
    return out
  }

  // od tego miejsca `out.errors` = wartosc z BAZY (moze byc null); journal wygrywa nizej
  out.errors = null

  // --- ostatni przebieg
  // SELECT * — tabele `runs` roznia sie kolumnami miedzy silnikami
  // (triage: regime/t0/t1/t2, forward_*: rule_version/open_total/note).
  let lastTsMs = null
  if (def.table === 'runs') {
    const { row, error } = safeGet(dbPath, 'SELECT * FROM runs ORDER BY id DESC LIMIT 1')
    if (error) out.missing_reason = `odczyt runs: ${error}`
    if (row) {
      lastTsMs = tsToMs(row.ts)
      out.version = row.rule_version || (def.name === 'triage' ? 'triage-v1' : null)
      const pe = parseErrors(row.note)
      out.errors = pe.errors
      out.rejected = pe.rejected
      if (row.note) out.note = String(row.note).slice(0, 240)
      // triage nie ma kolumny note — sygnaly per tier
      if (def.name === 'triage' && row.t0 != null) {
        out.note = `T0 ${row.t0} / T1 ${row.t1} / T2 ${row.t2} · sygnaly ${row.signals_n} · universe ${row.universe_n}`
        out.regime = row.regime || null
        out.breadth_over_ema200 = row.breadth_over_ema200 != null ? row.breadth_over_ema200 : null
        out.breadth_pos24h = row.breadth_pos24h != null ? row.breadth_pos24h : null
      }
    }
    // TRIAGE_MODE=ingest (cron :25, od 30.11.2026 — karta t_368447f0) NIE dopisuje wiersza
    // do `runs`: run_ingest() konczy sie na `INSERT INTO candidates`. Wiek liczony z `runs`
    // klamalby coraz bardziej (stale po ~2 h przy swiezych danych), dlatego dla triage
    // `last_run`/`age_min` bierzemy z `candidates` (MAX(ts), SEKUNDY), a `runs` zostaje
    // fallbackiem — dla trybu `self` i dla pustej tabeli kandydatow. Progi `stale` bez zmian.
    if (def.name === 'triage') {
      const cand = safeGet(dbPath, 'SELECT max(ts) AS ts, count(*) AS n, max(run_id) AS run_id FROM candidates')
      if (cand.error) out.candidates_missing_reason = `odczyt candidates: ${cand.error}`
      const candTsMs = cand.row ? tsToMs(cand.row.ts) : null
      if (candTsMs != null && cand.row && Number(cand.row.n) > 0) {
        lastTsMs = candTsMs
        out.last_run_source = 'candidates'
        out.run_id = cand.row.run_id != null ? Number(cand.row.run_id) : null
        out.candidates_rows = Number(cand.row.n)
        const tiers = safeAll(dbPath,
          `SELECT tier, count(*) AS c FROM candidates
            WHERE run_id = (SELECT max(run_id) FROM candidates) GROUP BY tier`)
        if (tiers.error) out.tier_counts_missing_reason = `odczyt tierow: ${tiers.error}`
        const perTier = {}
        for (const t of tiers.rows || []) perTier[String(t.tier)] = Number(t.c)
        // BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): liczniki w tym panelu MUSZA
        // zgadzac sie z /api/v1/triage (tam bramka dziala przy odczycie). Bez tego
        // Pulpit pokazywalby T2 z wierszy, ktore silnik juz odrzucil.
        const rawCands = safeAll(dbPath,
          `SELECT token, tf, side, engine, tier, score_q FROM candidates
            WHERE run_id = (SELECT max(run_id) FROM candidates)`)
        if (!rawCands.error) {
          const ann = annotateCandidates(rawCands.rows || [])
          // Pola ustawiamy ZAWSZE (0 = bramka przeszla, brak martwych planow),
          // zeby brak klucza nie byl mylony z „bramka nie zadzialala”.
          out.stale_by_plan = ann.freshness.invalid
          out.plan_freshness = ann.freshness
          if (ann.freshness.invalid > 0) {
            const gated = {}
            for (const c of ann.candidates) gated[c.tier] = (gated[c.tier] || 0) + 1
            for (const k of Object.keys(perTier)) perTier[k] = gated[k] || 0
          }
        }
        out.tier_counts = perTier
        // UWAGA: bez "tokens = N" / "universe = ..." — te wzorce czyta bramka A1 w system_accept.py
        out.note = `T0 ${perTier.T0 || 0} / T1 ${perTier.T1 || 0} / T2 ${perTier.T2 || 0}` +
          `${perTier.STALE != null ? ` / STALE ${perTier.STALE}` : ''}` +
          ` · kandydaci ${out.candidates_rows} · tryb ingest · last_run z candidates`
      } else {
        out.last_run_source = 'runs'
      }
    }
  } else if (def.table === 'scans') {
    // legacy: zadny silnik HL nie uzywa tabeli `scans` (spot wydzielony 30.11.2026,
    // jego statusy czyta backend/spotRoutes.js). Blok zostaje jako bezpieczny fallback.
    const { error } = safeGet(dbPath, 'SELECT count(*) c FROM scans')
    if (error) out.missing_reason = `odczyt scans: ${error}`
    const g = safeGet(dbPath, 'SELECT max(ts) ts FROM scans')
    lastTsMs = tsToMs(g.row && g.row.ts)
    const ver = safeGet(dbPath, "SELECT value v FROM meta WHERE key = 'version' LIMIT 1")
    out.version = (ver.row && ver.row.v) || null
    // bledy skanow z ostatnich 24 h (scans.ts w sekundach)
    const sinceSec = Math.floor((now - 86400000) / 1000)
    const errCnt = safeGet(dbPath, "SELECT count(*) c FROM scans WHERE error IS NOT NULL AND error <> '' AND ts > ?", sinceSec)
    out.errors = errCnt.row ? errCnt.row.c : null
    out.errors_window_h = 24
  } else if (def.table === 'signals') {
    // ichimoku_rsi: baza z tabela `signals` (nie `runs` jako glowna) + `runs`/`confluence`.
    // Kontrakt bazy (v1):
    //   runs(id, ts_iso, duration_ms, tokens_scanned, signals_active,
    //        confluence_tokens, engine_ver, errors_count)
    //   signals(id, run_id, ts_iso, token, tf, direction, close_price, tenkan, kijun,
    //        ..., rsi_val, rsi_signal_type, div_score, signal_score, status, details_json)
    const { row: lastRun, error: runErr } = safeGet(dbPath, 'SELECT * FROM runs ORDER BY id DESC LIMIT 1')
    if (runErr) out.missing_reason = `odczyt runs: ${runErr}`
    if (lastRun) {
      // ts_iso jest znacznikiem czasu ISO-8601 (string), wiec tsToMs() go nie obsluzy.
      const parsed = Date.parse(lastRun.ts_iso || '')
      lastTsMs = isNaN(parsed) ? null : parsed
      out.last_run_iso = lastRun.ts_iso || null
      out.version = lastRun.engine_ver || def.defaultVersion || null
      out.errors = lastRun.errors_count != null ? Number(lastRun.errors_count) : null
      out.rejected = null
      out.tokens_scanned = lastRun.tokens_scanned != null ? Number(lastRun.tokens_scanned) : null
      out.signals_active = lastRun.signals_active != null ? Number(lastRun.signals_active) : null
      out.confluence_tokens = lastRun.confluence_tokens != null ? Number(lastRun.confluence_tokens) : null
      out.duration_ms = lastRun.duration_ms != null ? Number(lastRun.duration_ms) : null
      out.run_id = lastRun.id != null ? lastRun.id : null
    }
    // open_count = ACTIVE z ostatniego run_id (fallback: wszystkie ACTIVE)
    const { row: activeRun, error: actErr } = safeGet(dbPath,
      "SELECT count(*) c FROM signals WHERE run_id = (SELECT MAX(run_id) FROM signals) AND status = 'ACTIVE'")
    if (actErr) out.missing_reason = out.missing_reason || `odczyt signals: ${actErr}`
    let openCount = activeRun ? Number(activeRun.c) : null
    if (openCount === 0) {
      const { row: actAll } = safeGet(dbPath, "SELECT count(*) c FROM signals WHERE status = 'ACTIVE'")
      openCount = actAll ? Number(actAll.c) : 0
    }
    out.open_count = openCount
    // total_count = wszystkie wykryte sygnaly (historia, nie tylko ACTIVE)
    const { row: total } = safeGet(dbPath, 'SELECT count(*) c FROM signals')
    out.total_count = total ? Number(total.c) : null
    out.open_positions = openCount
    out.note = out.note || (
      `ACTIVE ${openCount} / wszystkie ${out.total_count != null ? out.total_count : 0}` +
      (out.confluence_tokens != null ? ` · konfluencje ${out.confluence_tokens}` : '')
    )
    if (def.errorLog) {
      const elog = path.join(DATA_DIR, def.errorLog)
      out.error_log = elog
      if (fs.existsSync(elog)) {
        try {
          const lines = fs.readFileSync(elog, 'utf8').trim().split('\n').filter(Boolean)
          out.error_log_lines = lines.length
          out.error_log_tail = lines.length ? lines[lines.length - 1].slice(0, 240) : null
        } catch (e) {
          out.error_log_lines = null
        }
      } else {
        out.error_log_lines = null
      }
    }
  } else if (def.name === 'observations') {
    // brak tabeli runs — ostatni przebieg z obs_cursor (ms)
    const { row } = safeGet(dbPath, "SELECT max(updated) u FROM obs_cursor")
    lastTsMs = tsToMs(row && row.u)
    const v = safeGet(dbPath, "SELECT obs_status s, count(*) c FROM observations GROUP BY 1")
    out.version = 'obs-v1'
  }

  out.last_run = iso(lastTsMs)          // kontrakt §4: pole `last_run`
  out.last_run_utc = out.last_run       // alias zgodny z kolumna `utc` w bazach
  out.age_min = minAge(lastTsMs, now)

  // --- [t_ca1693c8] journal cron: co NAPRAWDE zrobil job (nie co mowi baza silnika).
  // `errors` liczone z journala (przebiegi z exit!=0 w 24 h) — NIGDY null; stara
  // wartosc z `note`/kolumny bazy zostaje jako `errors_db` (moze byc null).
  applyJournalStats(out, def, now, journal, out.errors)

  // --- otwarte pozycje (tylko silniki, ktore je prowadza)
  if (def.table === 'signals') {
    // ichimoku_rsi: nie prowadzi tabeli `positions` — licznik ACTIVE policzony wyzej
    out.open_positions = out.open_count
  } else if (hasTable(dbPath, 'positions')) {
    const { row, error } = safeGet(dbPath, "SELECT count(*) c FROM positions WHERE status='open'")
    if (error) {
      out.open_positions = null
      out.missing_reason = out.missing_reason || `odczyt positions: ${error}`
    } else {
      out.open_positions = row ? row.c : 0
    }
  } else {
    out.open_positions = null
    out.missing_reason = out.missing_reason || 'silnik nie prowadzi pozycji (brak tabeli positions)'
  }

  // --- status
  if (def.archived) {
    // silnik zostaje w rejestrze jako rekord historyczny (dane i skrypt NIE sa kasowane),
    // ale nie liczy sie do swiezosci ani do luk danych
    out.status = 'archived'
    out.note = `ARCHIVED: ${def.archived}`
    return out
  } else if (def.paused) {
    out.status = 'paused'
    out.note = def.paused
  } else if (out.age_min == null) {
    out.status = 'brak danych'
    out.missing_reason = out.missing_reason || 'brak wiersza ostatniego przebiegu'
  } else if (out.age_min > (def.maxAgeMin || def.interval_min * STALE_FACTOR)) {
    out.status = 'stale'
  } else {
    out.status = 'ok'
  }

  // --- [t_ca1693c8] journal wygrywa z baza silnika: baza moze miec swiezy wiersz
  // (job zapisal wynik i padl) albo stary przy cichym no-opie. Status z journala
  // jest jedynym dowodem, ze cron NAPRAWDE przezyl przebieg.
  if (out.job_status === 'error') {
    out.status = 'error'
    out.missing_reason = out.missing_reason || out.job_reason
  } else if (out.job_status === 'stale' && out.status === 'ok') {
    out.status = 'stale'
    out.missing_reason = out.missing_reason || out.job_reason
  } else if (out.job_status === 'brak danych' && out.status === 'ok') {
    // brak journalu nie falszuje statusu z bazy, ale MUSI byc widoczny w nucie
    out.note = `${out.note ? out.note + ' · ' : ''}${out.job_reason}`
  }
  return out
}

// ------------------------------------------------------------------ alerty/obserwacje
function alertsToday(now) {
  const dbPath = path.join(DATA_DIR, 'triage/triage.sqlite')
  const dayStart = new Date(now)
  dayStart.setHours(0, 0, 0, 0)
  const startSec = Math.floor(dayStart.getTime() / 1000)
  const { rows, error } = safeAll(dbPath,
    'SELECT tier, sent, channel, count(*) c FROM alerts WHERE ts >= ? GROUP BY tier, sent, channel', startSec)
  if (error) {
    return { sent: null, t2: null, ts: iso(now), source: dbPath, missing_reason: `odczyt alerts: ${error}` }
  }
  let sent = 0, t2 = 0
  const channels = new Set()
  for (const r of rows) {
    channels.add(r.channel)
    if (r.sent) sent += r.c
    if (r.tier === 'T2') t2 += r.c
  }
  const dryRun = rows.length > 0 && [...channels].every((c) => /dry/.test(String(c)))
  return {
    sent,
    t2,
    all: rows.reduce((a, r) => a + r.c, 0),
    dry_run: dryRun,
    channels: [...channels],
    note: dryRun ? 'telegram dry-run — wysylka wylaczona, sent=0' : null,
    ts: iso(now),
    source: `${dbPath} (alerts, od 00:00 lokalnego)`,
    missing_reason: null,
  }
}

function observationsCounts() {
  const dbPath = path.join(DATA_DIR, 'observations/obs.sqlite')
  const { rows, error } = safeAll(dbPath, 'SELECT obs_status s, count(*) c FROM observations GROUP BY 1')
  if (error) return { all: null, ts: null, source: dbPath, missing_reason: `odczyt observations: ${error}` }
  const out = { all: 0, do_rozliczenia: 0, rozliczona: 0, wygasla: 0,
    // karta t_d18c64a4: plan odrzucony przez silnik (widoczne w Obserwacjach)
    anulowana: 0, ts: iso(nowMs()), source: dbPath, missing_reason: null }
  for (const r of rows) {
    out.all += r.c
    if (r.s != null) out[r.s] = r.c
  }
  return out
}

// ------------------------------------------------------------------ outcome_v2
/**
 * [t_326e13e9] SWIEZOSC LICZNIKA outcome_v2.
 * `obs_outcome_v2` jest licznikiem POCHODNYM (przelicza `observations` + swiece)
 * i dopoki nie mial crona, byl zamrozonym snapshotem: 244 rozliczenia zapisane
 * po snapshocie byly niewidoczne dla raportow, `setup_confidence.py` i bramek
 * pomiarowych. Job `build_outcome_v2` (cron 40 * * * *) pisze po kazdym przebiegu
 * `<DATA_DIR>/module_report/outcome_v2_refresh.json`; tutaj tylko go CZYTAMY.
 *
 * `stale` gdy snapshot starszy niz 90 min (1,5x rytm crona) — NIE blokuje
 * odpowiedzi, tylko mowi prawde o wieku danych.
 */
const OUTCOME_V2_REPORT_PATH = path.join(DATA_DIR, 'module_report', 'outcome_v2_refresh.json')
const OUTCOME_V2_STALE_MIN = Number(process.env.OUTCOME_V2_STALE_MIN || 90)

function buildOutcomeV2(now) {
  const src = {
    ts: iso(now),
    source: 'module_report/outcome_v2_refresh.json (build_outcome_v2.py, cron 40 * * * *)',
  }
  const r = readJson(OUTCOME_V2_REPORT_PATH)
  if (!r || typeof r !== 'object') {
    return {
      computed_at: null, computed_at_iso: null, age_min: null, rows: null,
      resolved_after_snapshot: null, delta_vs_prev: null, dur_s: null,
      distinct_computed_at: null, last_run_ts: null, status: 'brak danych',
      stale_after_min: OUTCOME_V2_STALE_MIN, ...src,
      missing_reason: `brak ${OUTCOME_V2_REPORT_PATH} — build_outcome_v2.py nie mial jeszcze przebiegu pod cronem`,
    }
  }
  const raw = r.computed_at
  const computedAt = (raw == null || !isFinite(Number(raw))) ? null : Number(raw)
  const ageMin = computedAt == null ? null : minAge(computedAt, now)
  let status
  if (r.status === 'error') status = 'error'
  else if (computedAt == null) status = 'brak danych'
  else if (ageMin != null && ageMin > OUTCOME_V2_STALE_MIN) status = 'stale'
  else status = 'ok'
  return {
    computed_at: computedAt,
    computed_at_iso: iso(computedAt),
    age_min: ageMin,
    rows: r.rows == null ? null : Number(r.rows),
    resolved_after_snapshot: r.resolved_after_snapshot == null ? null : Number(r.resolved_after_snapshot),
    delta_vs_prev: r.delta_vs_prev == null ? null : Number(r.delta_vs_prev),
    dur_s: r.dur_s == null ? null : Number(r.dur_s),
    distinct_computed_at: r.distinct_computed_at == null ? null : Number(r.distinct_computed_at),
    last_run_ts: r.ts || null,
    status,
    stale_after_min: OUTCOME_V2_STALE_MIN,
    ...src,
    missing_reason: status === 'error'
      ? (r.error || 'ostatni przebieg build_outcome_v2.py zakonczyl sie bledem')
      : null,
  }
}

// ------------------------------------------------------------------ gaps
function computeGaps(breadthRes, engines, now, jobs = []) {
  const gaps = []
  if (breadthRes.stale1d.length) {
    gaps.push({
      kind: 'stale_ohlcv', tf: '1d', count: breadthRes.stale1d.length,
      threshold_h: STALE_OHLCV_H['1d'],
      tokens: breadthRes.stale1d.slice(0, TOKENS_SAMPLE),
      reason: `ostatnia swieca 1d starsza niz ${STALE_OHLCV_H['1d']} h`,
    })
  }
  if (breadthRes.missingPerp.length) {
    gaps.push({
      kind: 'missing_ohlcv', tf: '1d', count: breadthRes.missingPerp.length,
      tokens: breadthRes.missingPerp.slice(0, TOKENS_SAMPLE),
      reason: 'brak pliku 1d data.json (token bez perpu HL albo za krotka historia)',
    })
  }
  const stale = engines.filter((e) => e.status === 'stale')
  if (stale.length) {
    gaps.push({
      kind: 'stale_engine', count: stale.length,
      engines: stale.map((e) => `${e.name} (${e.age_min} min)`),
      reason: 'przebieg starszy niz 2x interwal crona',
    })
  }
  // [t_ca1693c8] joby cron: blad i cisza musza byc luka danych, nie zerem bledow
  const failed = jobs.filter((j) => j.status === 'error')
  if (failed.length) {
    gaps.push({
      kind: 'job_failed', count: failed.length,
      jobs: failed.map((j) => `${j.name} (exit ${j.last_exit == null ? 'brak end' : j.last_exit})`),
      reason: 'job cron zakonczyl przebieg bledem albo przerwal sie (journal.jsonl)',
    })
  }
  const staleJobs = jobs.filter((j) => j.status === 'stale')
  if (staleJobs.length) {
    gaps.push({
      kind: 'job_stale', count: staleJobs.length,
      jobs: staleJobs.map((j) => `${j.name} (${j.age_min == null ? 'brak end' : j.age_min + ' min'})`),
      reason: 'brak zdrowego przebiegu joba cron dluzej niz 2x interwal (journal.jsonl)',
    })
  }
  return gaps
}

// ------------------------------------------------------------------ sources (makro, R1)
/**
 * Zrodla makro (oi/marketcap/orderbook/funding) z trwalego pliku
 * `<DATA_DIR>/update_status.json` (tworzony przez backend/snapshotRoutes.js).
 * Progi jak w engineSnapshot(): ok <= 2 x interval_min, dalej stale,
 * brak wpisu/pliku => 'brak danych' + missing_reason (NIGDY "-").
 */
function buildSources(now) {
  const { status, exists, path: statusPath, missing_reason: fileMissing } = readUpdateStatus()
  return SOURCE_DEFS.map((def) => {
    const src = (status.sources && status.sources[def.name]) || {}
    const lastOkMs = src.last_ok ? Date.parse(src.last_ok) : null
    const ageMin = lastOkMs == null || isNaN(lastOkMs) ? null : minAge(lastOkMs, now)
    const out = {
      name: def.name,
      label: def.label,
      last_ok: src.last_ok || null,
      age_min: ageMin,
      status: null,
      interval_min: def.interval_min,
      cron: def.cron,
      count: src.count == null ? null : src.count,
      duration_s: src.duration_s == null ? null : src.duration_s,
      method: src.method || null,
      last_error: src.last_error || null,
      note: src.note || null,
      ts: iso(now),
      source: `${statusPath} (sources.${def.name})`,
      missing_reason: null,
    }
    if (ageMin == null) {
      out.status = 'brak danych'
      out.missing_reason = src.last_error
        ? `ostatni przebieg nieudany: ${String(src.last_error).slice(0, 160)}`
        : (fileMissing || `brak wpisu sources.${def.name} w ${statusPath}`)
    } else if (ageMin > def.interval_min * STALE_FACTOR) {
      out.status = 'stale'
    } else {
      out.status = 'ok'
    }
    return out
  })
}

// ------------------------------------------------------------------ gex (karta t_e29ce620)
/**
 * GEX live (Deribit; `gex_live_job.py`, cron 7 * * * *, rynek opcji BTC/ETH).
 *
 * Audyt 2026-12-01: job byl cicho martwy 11 dni, a `/gex-snapshot` oddawal
 * `fallback: true` bez ostrzezenia — pasek STANU pokazywal zielono. Teraz GEX
 * jest pelnoprawnym zrodlem w `sources[]`: status `ok` TYLKO gdy oba aktywa sa
 * mlodsze niz GEX_STALE_H (domyslnie 6 h) I ostatni przebieg joba = ok.
 *
 * Zrodla: <DATA_DIR>/gex_live/latest.json (dane) + <DATA_DIR>/gex_live/status.json (przebieg).
 */
const GEX_STALE_H = Number(process.env.GEX_STALE_HOURS || 6)
const GEX_LIVE_DIR = path.join(DATA_DIR, 'gex_live')

function buildGex(now) {
  const latestPath = path.join(GEX_LIVE_DIR, 'latest.json')
  const statusPath = path.join(GEX_LIVE_DIR, 'status.json')
  const latest = readJson(latestPath)
  const job = readJson(statusPath)
  const perAsset = {}
  let maxAgeMin = null
  let lastTsMs = null
  let instrumentow = 0
  let anyFallback = false

  for (const asset of ['BTC', 'ETH']) {
    const v = (latest && latest[asset]) || null
    const tsMs = v && v.timestamp ? Date.parse(v.timestamp) : null
    const ageMin = tsMs == null || isNaN(tsMs) ? null : minAge(tsMs, now)
    if (tsMs != null && !isNaN(tsMs) && (lastTsMs == null || tsMs > lastTsMs)) lastTsMs = tsMs
    if (ageMin != null && (maxAgeMin == null || ageMin > maxAgeMin)) maxAgeMin = ageMin
    if (v && v.fallback === true) anyFallback = true
    if (v && v.instrumentow) instrumentow += Number(v.instrumentow) || 0
    perAsset[asset] = {
      netGamma: v ? v.netGamma ?? null : null,
      bias: v ? v.bias ?? null : null,
      spot: v ? v.spot ?? null : null,
      instrumentow: v ? v.instrumentow ?? null : null,
      timestamp: v ? v.timestamp ?? null : null,
      age_min: ageMin,
      fallback: v ? v.fallback === true : null,
    }
  }

  const jobStatus = job ? job.status || null : null
  const out = {
    name: 'gex',
    label: 'GEX (Deribit, opcje BTC/ETH)',
    last_ok: iso(lastTsMs),
    age_min: maxAgeMin,
    age_hours: maxAgeMin == null ? null : Math.round((maxAgeMin / 60) * 100) / 100,
    status: null,
    is_stale: null,
    stale_threshold_h: GEX_STALE_H,
    interval_min: 60,
    cron: '7 * * * *',
    count: instrumentow || null,
    duration_s: job && job.duration_s != null ? job.duration_s : null,
    method: job && job.engine ? job.engine : null,
    requests: job && job.requests != null ? job.requests : null,
    job_status: jobStatus,
    last_error: job ? job.last_error || null : null,
    note: null,
    assets: perAsset,
    ts: iso(now),
    source: `${latestPath} + ${statusPath}`,
    missing_reason: null,
  }

  if (lastTsMs == null) {
    out.status = 'brak danych'
    out.is_stale = true
    out.missing_reason = (job && job.last_error)
      ? `ostatni przebieg gex_live_job nieudany: ${String(job.last_error).slice(0, 160)}`
      : `brak ${latestPath} (job gex_live_job.py nie zapisal snapshotu)`
    return out
  }

  const tooOld = maxAgeMin != null && maxAgeMin > GEX_STALE_H * 60
  const jobFailed = jobStatus != null && jobStatus !== 'ok'
  out.is_stale = !!(tooOld || anyFallback || jobFailed)
  out.status = out.is_stale ? 'stale' : 'ok'
  if (out.is_stale) {
    const why = []
    if (tooOld) why.push(`dane starsze niz ${GEX_STALE_H} h (${out.age_hours} h)`)
    if (anyFallback) why.push('fallback=true w danych')
    if (jobFailed) why.push(`ostatni przebieg joba: ${jobStatus}${job && job.last_error ? ' — ' + String(job.last_error).slice(0, 120) : ''}`)
    out.note = why.join('; ')
  } else {
    out.note = `swiezy snapshot Deribit (${out.age_hours} h), job ok, ${instrumentow} instrumentow`
  }
  return out
}

// ------------------------------------------------------------------ state
function buildFreshness(breadthRes, engines) {
  const perEngine = {}
  let maxLag = null
  for (const e of engines) {
    perEngine[e.name] = e.age_min
    if (e.age_min == null) continue
    if (e.status === 'paused') continue
    if (e.status === 'archived') continue
    if (maxLag == null || e.age_min > maxLag) maxLag = e.age_min
  }
  return {
    max_lag_min: maxLag,
    per_engine: perEngine,
    definition: 'max_lag_min = najstarszy PRZEBIEG silnika (poza paused); swiezosc danych OHLCV: `ohlcv`',
    ts: iso(nowMs()),
    source: `${DATA_DIR}/<silnik>/*.sqlite (runs/scans)`,
    missing_reason: maxLag == null ? 'brak wiarygodnego znacznika przebiegu' : null,
  }
}

function buildState() {
  const now = nowMs()
  const breadthRes = computeBreadth(now)
  // [t_ca1693c8] journal cron czytany RAZ na build — silniki i jobs[] korzystaja z tego samego
  const journal = readJournalTail()
  const engines = ENGINE_DEFS.map((d) => engineSnapshot(d, now, journal))
  const jobs = buildJobs(now, journal)
  const breadth = breadthRes.breadth
  const regime = deriveRegime(breadth.pct_above_ema200_1d)
  const freshness = buildFreshness(breadthRes, engines)
  const alerts = alertsToday(now)
  const obs = observationsCounts()
  // [t_326e13e9] swiezosc licznika pochodnego outcome_v2 (osobne pole, nie rusza integrity_check.py)
  const outcomeV2 = buildOutcomeV2(now)
  const gaps = computeGaps(breadthRes, engines, now, jobs)
  const sources = buildSources(now)
  // [t_e29ce620] GEX jako pelnoprawne zrodlo w sources[] — stale GEX nie
  // moze przejsc cicho jako zielony punkt na pasku STANU.
  const gex = buildGex(now)
  sources.push(gex)

  // [t_ca1693c8] awarie jobow cron jako JAWNA lista bledow (nigdy `errors: null`)
  const errors = jobs
    .filter((j) => j.status === 'error')
    .map((j) => ({ field: `jobs.${j.name}`, engine: j.engine, reason: j.reason,
      last_end: j.last_end, last_exit: j.last_exit, ts: iso(now) }))
  for (const e of engines) {
    if (e.status !== 'error' || jobs.some((j) => j.name === e.job && j.status === 'error')) continue
    errors.push({ field: `engines.${e.name}`, engine: e.name,
      reason: e.missing_reason || e.job_reason || 'silnik zglosil blad', last_end: e.last_end,
      last_exit: e.last_exit, ts: iso(now) })
  }

  const missing = []
  if (regime == null) missing.push({ field: 'regime', reason: breadth.missing_reason || 'brak breadth' })
  for (const [k, v] of Object.entries({ pct_above_ema200_1d: breadth.pct_above_ema200_1d, pct_pos_24h: breadth.pct_pos_24h })) {
    if (v == null) missing.push({ field: `breadth.${k}`, reason: breadth.missing_reason || 'brak danych 1d' })
  }
  for (const e of engines) {
    if (e.status === 'brak danych') missing.push({ field: `engines.${e.name}`, reason: e.missing_reason || 'brak danych' })
  }
  for (const s of sources) {
    if (s.status === 'brak danych') missing.push({ field: `sources.${s.name}`, reason: s.missing_reason || 'brak danych' })
  }
  // [t_ca1693c8] job bez zadnego przebiegu w journalu to brak danych, nie cisza
  for (const j of jobs) {
    if (j.status === 'brak danych') missing.push({ field: `jobs.${j.name}`, reason: j.reason || 'brak wpisu w journal.jsonl' })
  }
  // stale GEX raportujemy osobno — to nie brak danych, ale tez nie "ok"
  const stale = sources.filter((s) => s.status === 'stale').map((s) => ({
    field: `sources.${s.name}`, age_min: s.age_min, note: s.note || null,
  }))
  for (const j of jobs) {
    if (j.status === 'stale') stale.push({ field: `jobs.${j.name}`, age_min: j.age_min, note: j.reason || null })
  }
  // [t_326e13e9] licznik outcome_v2: blad / brak / stalosc jako JAWNE pola stanu
  if (outcomeV2.status === 'error') {
    errors.push({ field: 'outcome_v2', engine: null, reason: outcomeV2.missing_reason,
      last_end: outcomeV2.last_run_ts, last_exit: null, ts: iso(now) })
  }
  if (outcomeV2.status === 'brak danych') {
    missing.push({ field: 'outcome_v2.computed_at', reason: outcomeV2.missing_reason })
  }
  if (outcomeV2.status === 'stale') {
    stale.push({
      field: 'outcome_v2.computed_at', age_min: outcomeV2.age_min,
      note: `licznik outcome_v2 starszy niz ${OUTCOME_V2_STALE_MIN} min — analizy "ostatnich N rozliczen" czytaja nieaktualny obraz`,
    })
  }

  return {
    ts: iso(now),
    source: SOURCE,
    regime,
    regime_rule: REGIME_RULE,
    breadth,
    freshness,
    sources,
    gex,
    engines,
    // [t_ca1693c8] joby cron: start/end z journalu, last_exit, last_dur_s, status
    jobs,
    journal: {
      path: journal.path,
      exists: journal.exists,
      size_bytes: journal.size_bytes,
      lines_parsed: journal.lines_parsed,
      bad_lines: journal.bad_lines,
      truncated: journal.truncated,
      oldest_ts: journal.oldest_ts,
      newest_ts: journal.newest_ts,
      jobs_seen: journal.jobs.size,
      undeclared: journal.undeclared,
      read_limit_bytes: CRON_JOURNAL_READ_BYTES,
      ts: iso(now),
      source: `${journal.path} (journal.jsonl, tools/cron_log.py)`,
      missing_reason: journal.exists ? null : 'brak pliku journalu — zaden job nie jest owiniety cronwrap.sh',
    },
    // awarie jobow/silnikow: tablica, NIGDY null
    errors,
    gaps,
    alerts_today: alerts,
    observations: obs,
    // [t_326e13e9] swiezosc licznika outcome_v2: {computed_at, age_min, rows, resolved_after_snapshot, status}
    outcome_v2: outcomeV2,
    // [bill 06.12] tryb prowadzenia pozycji + profil PM: jawne pole zamiast domyslow w kodzie
    paper: {
      managing: process.env.PAPER_MANAGING || 'closed_bars_only',
      pm_profile: process.env.PM_PROFILE || 'legacy',
      trade_enabled: String(process.env.PAPER_REVIEW_TRADE || 'off').toLowerCase() === 'on',
      source: 'env: PAPER_MANAGING / PM_PROFILE / PAPER_REVIEW_TRADE (default gdy brak)',
    },
    missing,
    stale,
  }
}

// ------------------------------------------------------------------ cache
let CACHE = { ts: 0, data: null }
function stateCached(force = false) {
  const now = nowMs()
  if (!force && CACHE.data && now - CACHE.ts < CACHE_TTL_MS) {
    return { ...CACHE.data, cached: true, cache_age_s: Math.round((now - CACHE.ts) / 1000) }
  }
  const data = buildState()
  CACHE = { ts: now, data }
  return { ...data, cached: false, cache_age_s: 0 }
}

// ------------------------------------------------------------------ routes
const ENDPOINTS = [
  { method: 'GET', path: '/', desc: 'katalog uslugi (ten dokument)' },
  { method: 'GET', path: '/health', desc: 'liveness' },
  { method: 'GET', path: '/api/v1/state', desc: 'regime, breadth, freshness, sources[] (w tym gex + stale[]), engines[], jobs[] (start/end z journalu, last_exit, last_dur_s), outcome_v2{computed_at, age_min, rows, resolved_after_snapshot, status}, errors[], gaps[] — pasek STANU' },
  { method: 'GET', path: '/api/v1/state?force=1', desc: 'jak wyzej, bez cache (swiezy odczyt)' },
  { method: 'POST', path: '/snapshot/oi', desc: 'snapshot OI (cron */15 min)' },
  { method: 'POST', path: '/snapshot/marketcap', desc: 'snapshot market cap (cron */15 min, bulk CoinGecko)' },
  { method: 'POST', path: '/snapshot/orderbook', desc: 'snapshot orderbook (cron 5 * * * *)' },
  { method: 'POST', path: '/snapshot/funding', desc: 'snapshot funding (cron 5 * * * *, HL fundingHistory)' },
  { method: 'GET', path: '/snapshot/status', desc: 'trwaly status kolektora (<DATA_DIR>/update_status.json)' },
  { method: 'GET', path: '/update-all-status', desc: 'postep UPDATE ALL + trwaly last_ok/last_error/sources[]' },
  { method: 'GET', path: '/observations', desc: 'lista obserwacji + filtry' },
  { method: 'GET', path: '/observations/counts', desc: 'liczniki obserwacji' },
  { method: 'GET', path: '/api/report/kalibracja.json', desc: 'raport kalibracyjny' },
]

export function setupStateRoutes(app) {
  // :54450/ = JSON katalogu uslugi, NIE martwy index.html (SPEC §4)
  app.get('/', (req, res) => {
    res.json({
      service: SERVICE,
      version: API_VERSION,
      description: 'HL Screener — API. UI zyje na porcie 3000 (nginx → <REPO>/dist).',
      ui: `http://${req.headers.host ? req.headers.host.replace(/:\d+$/, ':3000') : (process.env.UI_PUBLIC_ORIGIN || 'localhost:3000')}`,
      endpoints: ENDPOINTS,
      docs: [
        'obsidian: 4-Projekty/HL-Screener/SPEC-REDESIGN-SCREENER.md §4 (kontrakt /api/v1/)',
        'obsidian: 4-Projekty/HL-Screener/SPEC-OBSERWACJE-FEED.md',
      ],
      ts: iso(nowMs()),
    })
  })

  app.get('/api/v1/state', (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true'
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      res.json(stateCached(force))
    } catch (e) {
      res.status(500).json({ error: 'state_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })

  app.get('/api/v1', (req, res) => res.redirect(302, '/'))
}

// do testow (selftest): buildState bez HTTP
export { buildState, computeBreadth, deriveRegime, engineSnapshot, buildSources, ENGINE_DEFS,
  // [t_ca1693c8] journal cron
  buildJobs, readJournalTail, journalStatusFor, JOB_DEFS, CRON_JOURNAL_PATH, CRON_LOG_DIR }
