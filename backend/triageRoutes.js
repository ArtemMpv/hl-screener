import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * triageRoutes.js — TRIAGE jako SELEKTOR przez API (karta t_878218c4)
 *
 * Cel: JEDNO źródło prawdy dla kolumny `TRIAGE` w tabeli tokenów i dla warstwy
 * obserwacji. Snapshot kandydatów produkuje `<REPO>/triage/run_triage.py`
 * (tryb `TRIAGE_MODE=ingest`) do tabeli `candidates` w
 * `<DATA_DIR>/triage/triage.sqlite`; ten moduł tylko to CZYTA.
 *
 * Endpointy:
 *   GET /api/v1/triage                       — {schema_version, last_run, summary{by_tier,by_engine,by_tf,total}, candidates[≤200]}
 *   GET /api/v1/triage/candidates?tier=T2…    — lista z filtrami, sortowanie score_q DESC
 *   GET /api/v1/triage/health                 — {last_run_age_min, stale, rows}
 *
 * ZASADY (jak w stateRoutes.js / spotRoutes.js):
 *  - TYLKO ODCZYT: `new DatabaseSync(DB_PATH, { readOnly: true })`, zero zapisów,
 *    zero zmian w logice triage, zero przełączania `TRIAGE_MODE`,
 *  - brak danych = `null` + `missing_reason`, NIGDY wymyślona liczba ani "-",
 *  - `run_id` = `SELECT MAX(run_id) FROM candidates` (run_triage.py trzyma tylko
 *    najnowszy przebieg — starsze kasuje, więc MAX == jedyny żywy przebieg).
 *
 * FAKTY (zmierzone 30.11.2026 na VPS, nie zgaduj):
 *  - `candidates.ts` jest w SEKUNDACH (epoch s), nie w ms,
 *  - `candidates.run_id` to `plan_run` źródła planów (ichimoku_rsi plan_log),
 *    a NIE `runs.id` z tego samego pliku sqlite — nie mieszaj tych liczb,
 *  - kandydaci powstają WYŁĄCZNIE w trybie `ingest`, więc istniejące wiersze
 *    dowodzą trybu `ingest` (tryb nie jest zapisywany w bazie),
 *  - tryb `ingest` NIE dopisuje wiersza do `runs` — dlatego `/health` liczy wiek
 *    silnika (`engine_last_run`) z `candidates` (MAX(ts)), a `runs` jest fallbackiem
 *    dla trybu `self` i pustej tabeli kandydatów (patrz `readEngineLastRun`).
 */
import fs from 'fs'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'
// BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): kandydat, ktorego plan silnik
// odrzucil w najnowszym przebiegu, jest serwowany jako STALE z powodem —
// inaczej UI pokazuje setup, ktorego system nie zagra (przyklad: MON 1h SHORT).
import { annotateCandidates, planFreshnessKey } from './planFreshness.js'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const TRIAGE_DIR = process.env.TRIAGE_DIR || path.join(DATA_DIR, 'triage')
const DB_PATH = process.env.TRIAGE_DB || path.join(TRIAGE_DIR, 'triage.sqlite')
const LATEST_JSON = path.join(TRIAGE_DIR, 'latest.json')

const SERVICE = 'hl-screener-api'
const API_VERSION = '1.0.0'
const SCHEMA_VERSION = '1.0'
const SOURCE = `${SERVICE}/triageRoutes@${API_VERSION}`

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500
const MAIN_MAX_CANDIDATES = 200

/** Kandydaci w trybie ingest nie są w cronie — próg „stale” jest jawny i podawany w odpowiedzi. */
const STALE_AFTER_MIN = Number(process.env.TRIAGE_STALE_MIN || 180)
const CACHE_TTL_MS = Number(process.env.TRIAGE_CACHE_TTL_MS || 15000)

const TIERS = ['T0', 'T1', 'T2', 'STALE']

/* ───────────────────────────── narzędzia ───────────────────────────── */

function isoFromSec(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return null
  return new Date(n * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function ageMinFromSec(ts, nowMs = Date.now()) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.round(((nowMs - n * 1000) / 60000) * 10) / 10
}

function parseJson(text, fallback) {
  if (text == null || text === '') return fallback
  if (typeof text === 'object') return text
  try {
    const v = JSON.parse(text)
    return v == null ? fallback : v
  } catch {
    return fallback
  }
}

function splitCsv(text) {
  if (text == null) return []
  const s = String(text).trim()
  if (!s) return []
  return s.split(',').map(x => x.trim()).filter(Boolean)
}

/** Otwarcie bazy w trybie read-only. null = brak pliku (jawny `missing_reason`, nie 500). */
function openDb() {
  if (!fs.existsSync(DB_PATH)) return null
  try {
    return new DatabaseSync(DB_PATH, { readOnly: true })
  } catch {
    return null
  }
}

function dbFileInfo() {
  const out = { path: DB_PATH, exists: false, size: null, mtime_iso: null, mtime_age_min: null }
  try {
    const st = fs.statSync(DB_PATH)
    out.exists = true
    out.size = st.size
    out.mtime_iso = new Date(st.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    out.mtime_age_min = Math.round((Date.now() - st.mtimeMs) / 6000) / 10
  } catch { /* brak pliku — zostaje exists:false */ }
  return out
}

/**
 * Etykieta przeplywu sektora. `candidates.context` niesie `sector_z` bez
 * etykiety, a odbior systemu (bramka G2) i paper czytaja `sector_flow` —
 * wyliczamy ja przy odczycie. Derivacja read-only: baza triage i silnik
 * zostaja nietkniete (te same progi 1.0/-1.0 co punktacja przeplywu).
 */
function sectorFlowLabel(sectorZ, explicit) {
  if (explicit === 'inflow' || explicit === 'outflow' || explicit === 'neutral') return explicit
  const v = Number(sectorZ)
  if (!Number.isFinite(v)) return 'neutral'
  if (v >= 1.0) return 'inflow'
  if (v <= -1.0) return 'outflow'
  return 'neutral'
}

/**
 * Rotacja sektorów z warstwy /api/v1/rotation (karta t_5858fe89).
 *
 * `candidates.context` NIE niesie nazwy sektora (tylko `sector_z`), więc etykietę
 * rotacji przypisujemy po TOKENIE kandydata — mapowanie bierzemy z migawki
 * `<DATA_DIR>/cache/money_flow.json` (ta sama, którą serwuje /money-flow i
 * /api/v1/rotation, więc etykiety nie mogą się rozjechać). Odczyt read-only,
 * cache po (size, mtime) + TTL 60 s. Brak pliku => fallback na prog `sector_z`
 * (etykieta liczona tak samo jak dotąd) — nigdy `null` bez powodu.
 *
 * TYLKO KONTEKST: nic tutaj nie wchodzi do `score_q`/`tier` ani do silnika triage.
 */
const MF_SNAPSHOT = process.env.MF_SNAPSHOT || path.join(DATA_DIR, 'cache', 'money_flow.json')
const ROT_CACHE_TTL_MS = Number(process.env.ROT_CACHE_TTL_MS || 60000)
let _rotCache = { key: null, ts: 0, byToken: new Map(), bySector: new Map() }

function readRotation() {
  let st
  try { st = fs.statSync(MF_SNAPSHOT) } catch { return _rotCache }
  const key = `${st.size}|${st.mtimeMs}`
  if (_rotCache.byToken.size && _rotCache.key === key && Date.now() - _rotCache.ts < ROT_CACHE_TTL_MS) {
    return _rotCache
  }
  const byToken = new Map(), bySector = new Map()
  try {
    const snap = JSON.parse(fs.readFileSync(MF_SNAPSHOT, 'utf-8'))
    const cats = snap.categories || {}
    for (const g of Object.keys(cats)) {
      const c = cats[g] || {}
      const rot = c.rotation || {}
      const rec = {
        sector: g,
        sector_flow: rot.label ?? null,
        flow_z_7d: rot.flow_z_7d ?? null,
        rank_inflow: rot.rank_inflow ?? null,
        state: rot.state ?? null,
        rs_vs_core_7d: rot.rs_vs_core_7d ?? null,
      }
      bySector.set(g, rec)
      for (const tok of (c.tokens || [])) byToken.set(String(tok).toUpperCase(), rec)
    }
  } catch { /* brak/uszkodzona migawka — zostają puste mapy (fallback na sector_z) */ }
  _rotCache = { key, ts: Date.now(), byToken, bySector }
  return _rotCache
}

/** Etykieta rotacji kandydata: najpierw migawka rotacji (po tokenie), potem prog `sector_z`. */
function rotationLabelFor(token, sectorZ, sectorFlow) {
  const hit = token ? readRotation().byToken.get(String(token).toUpperCase()) : null
  if (hit && hit.sector_flow) return hit.sector_flow
  return sectorFlowLabel(sectorZ, sectorFlow)
}

function contextWithFlow(raw, token) {
  const ctx = parseJson(raw, {})
  if (!ctx || typeof ctx !== 'object') return {}
  if (ctx.sector_flow !== 'inflow' && ctx.sector_flow !== 'outflow' && ctx.sector_flow !== 'neutral') {
    ctx.sector_flow = sectorFlowLabel(ctx.sector_z, ctx.sector_flow)
  }
  // rotacja (karta t_5858fe89) — kontekst dla UI/triage, zero wpływu na score
  if (ctx.rotation_label !== 'inflow' && ctx.rotation_label !== 'outflow' && ctx.rotation_label !== 'neutral') {
    ctx.rotation_label = rotationLabelFor(token, ctx.sector_z, ctx.sector_flow)
  }
  const hit = token ? readRotation().byToken.get(String(token).toUpperCase()) : null
  if (hit && !ctx.sector) {
    ctx.sector = hit.sector
    ctx.flow_z_7d = hit.flow_z_7d
    ctx.rotation_state = hit.state
  }
  return ctx
}

function rowToCandidate(r) {
  return {
    // identyfikacja
    token: r.token,
    tf: r.tf,
    side: r.side,
    engine: r.engine,
    kind: r.kind,
    // ranking
    tier: r.tier,
    score_q: r.score_q == null ? null : Number(r.score_q),
    rank_reason: r.rank_reason ?? null,
    components: parseJson(r.components, {}),
    missing: splitCsv(r.missing),
    stale_sources: splitCsv(r.stale_sources),
    context: contextWithFlow(r.context, r.token),
    // czas przebiegu triage (epoch SEKUNDY w tej tabeli)
    ts: Number(r.ts),
    ts_iso: isoFromSec(r.ts),
    run_id: Number(r.run_id),
  }
}

/* ───────────────────────────── odczyt snapshotu ───────────────────────────── */

let _snapCache = { key: null, ts: 0, value: null }

/**
 * Snapshot „ostatniego przebiegu ingest”: run_id = MAX(run_id), pełna lista
 * kandydatów (541 wierszy = ~200 kB JSON), grupowania po tier/engine/tf.
 * Cache po (mtime, size) + TTL 15 s — baza zmienia się tylko przy ingest.
 */
function readSnapshot() {
  const info = dbFileInfo()
  // Klucz cache obejmuje BAZY ZRODLOWE planu: nowy przebieg `plan_log`
  // (albo zmiana planow Lil Bena) zmienia werdykt bramki swiezosci, wiec
  // snapshot triage nie moze zostac uznany za aktualny tylko po mtime triage.
  const key = `${DB_PATH}|${info.size}|${info.mtime_iso}|${planFreshnessKey()}`
  if (_snapCache.value && _snapCache.key === key && Date.now() - _snapCache.ts < CACHE_TTL_MS) {
    return { ..._snapCache.value, cached: true }
  }

  const empty = tiersZero()
  const base = {
    ok: true,
    schema_version: SCHEMA_VERSION,
    source: SOURCE,
    db: info,
    run_id: null,
    last_run: null,
    summary: { total: 0, by_tier: empty, by_engine: {}, by_tf: {}, by_kind: {}, by_side: {} },
    rows_all: 0,
    rows_run: 0,
    candidates: [],
    missing_reason: null,
  }

  if (!info.exists) {
    return { ...base, ok: false, missing_reason: `brak pliku bazy: ${DB_PATH}` }
  }

  const db = openDb()
  if (!db) {
    return { ...base, ok: false, missing_reason: `nie udało się otworzyć read-only: ${DB_PATH}` }
  }

  try {
    const rowsAll = db.prepare('SELECT COUNT(*) AS n FROM candidates').get()
    base.rows_all = Number(rowsAll?.n || 0)

    const maxRun = db.prepare('SELECT MAX(run_id) AS r FROM candidates').get()
    const runId = maxRun?.r == null ? null : Number(maxRun.r)
    base.run_id = runId

    if (runId == null) {
      base.missing_reason =
        'brak kandydatów w candidates — tabela pusta (kandydaci powstają tylko w TRIAGE_MODE=ingest)'
      _snapCache = { key, ts: Date.now(), value: base }
      return base
    }

    const rows = db
      .prepare(
        `SELECT run_id, ts, token, tf, side, engine, kind, score_q, tier,
                components, rank_reason, missing, context, stale_sources
           FROM candidates
          WHERE run_id = ?
          ORDER BY (score_q IS NULL) ASC, score_q DESC, token ASC, tf ASC`
      )
      .all(runId)

    const cands = rows.map(rowToCandidate)
    base.rows_run = cands.length

    // BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): werdykt liczony przy ODCZYCIE,
    // bo triage (:25) i silnik (:10) to osobne crony — kandydat zapisany
    // z przebiegu N moze byc juz martwy w przebiegu N+1 (MON 1h SHORT).
    const ann = annotateCandidates(cands)
    const fresh = ann.candidates
    base.plan_freshness = ann.freshness
    base.stale_by_plan = ann.freshness.invalid

    const byTier = tiersZero()
    const byEngine = {}
    const byTf = {}
    const byKind = {}
    const bySide = {}
    for (const c of fresh) {
      byTier[c.tier] = (byTier[c.tier] || 0) + 1
      byEngine[c.engine] = (byEngine[c.engine] || 0) + 1
      byTf[c.tf] = (byTf[c.tf] || 0) + 1
      byKind[c.kind] = (byKind[c.kind] || 0) + 1
      bySide[c.side] = (bySide[c.side] || 0) + 1
    }

    const tsSec = cands.length ? cands[0].ts : null
    base.last_run = {
      id: runId,
      ts: tsSec,
      ts_iso: isoFromSec(tsSec),
      age_min: ageMinFromSec(tsSec),
      // tryb nie jest zapisywany w bazie; istniejące wiersze dowodzą ingest
      mode: 'ingest',
      mode_source: 'derived: candidates istnieją (run_triage.py zapisuje je tylko w TRIAGE_MODE=ingest)',
    }
    base.summary = {
      total: cands.length,
      by_tier: byTier,
      by_engine: byEngine,
      by_tf: byTf,
      by_kind: byKind,
      by_side: bySide,
    }
    base.candidates = fresh

    _snapCache = { key, ts: Date.now(), value: base }
    return base
  } catch (e) {
    return { ...base, ok: false, missing_reason: `błąd odczytu candidates: ${e.message}` }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

function tiersZero() {
  const o = {}
  for (const t of TIERS) o[t] = 0
  return o
}

/**
 * Ostatni przebieg silnika triage (`engine_last_run`).
 *
 * Od 30.11.2026 cron chodzi w `TRIAGE_MODE=ingest` (karta t_368447f0), a `run_ingest()`
 * NIE dopisuje wiersza do `runs` (kończy się na `INSERT INTO candidates`) — wiek liczony
 * z `runs` rósłby w nieskończoność przy całkowicie świeżych danych. Dlatego świeżość
 * bierzemy z `candidates` (`MAX(ts)`, SEKUNDY), a `runs` zostaje fallbackiem: tryb `self`
 * oraz pusta tabela kandydatów. `t0/t1/t2` w trybie ingest to liczniki tierów
 * z `candidates` (a nie z ostatniego przebiegu `self`), dlatego `source` jest jawne.
 */
function readEngineLastRun() {
  const db = openDb()
  if (!db) return null
  try {
    const r = db
      .prepare('SELECT id, ts, utc, regime, t0, t1, t2 FROM runs ORDER BY id DESC LIMIT 1')
      .get()
    const c = db
      .prepare('SELECT MAX(ts) AS ts, COUNT(*) AS n, MAX(run_id) AS run_id FROM candidates')
      .get()
    const candTs = c?.ts == null ? null : Number(c.ts)
    const candN = Number(c?.n || 0)

    if (candTs != null && candN > 0) {
      const tiers = db
        .prepare(
          `SELECT tier, COUNT(*) AS c FROM candidates
            WHERE run_id = (SELECT MAX(run_id) FROM candidates) GROUP BY tier`
        )
        .all()
      const byTier = tiersZero()
      for (const t of tiers) byTier[t.tier] = Number(t.c)
      const selfTs = r ? Number(r.ts) : null
      return {
        id: c.run_id == null ? null : Number(c.run_id), // run_id = plan_run, nie runs.id
        ts: candTs,
        ts_iso: isoFromSec(candTs),
        age_min: ageMinFromSec(candTs),
        source: 'candidates',
        mode: 'ingest',
        rows: candN,
        t0: byTier.T0,
        t1: byTier.T1,
        t2: byTier.T2,
        stale_count: byTier.STALE,
        // reżim pochodzi z ostatniego przebiegu `self` — w trybie ingest nie odświeża się
        regime: r?.regime ?? null,
        self_run: selfTs == null
          ? null
          : { id: Number(r.id), ts_iso: r.utc || isoFromSec(selfTs), age_min: ageMinFromSec(selfTs) },
      }
    }

    if (!r) return null
    const ts = Number(r.ts)
    return {
      id: Number(r.id),
      ts,
      ts_iso: r.utc || isoFromSec(ts),
      age_min: ageMinFromSec(ts),
      source: 'runs',
      mode: 'self',
      regime: r.regime ?? null,
      t0: r.t0 ?? null,
      t1: r.t1 ?? null,
      t2: r.t2 ?? null,
    }
  } catch {
    return null
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/* ───────────────────────────── rejestracja tras ───────────────────────────── */

export function setupTriageRoutes(app) {
  const noStore = (res) => res.set('Cache-Control', 'no-store')

  /** GET /api/v1/triage — ostatni przebieg + grupowania + do 200 kandydatów */
  app.get(['/api/v1/triage', '/api/v1/triage/'], (req, res) => {
    noStore(res)
    try {
      const snap = readSnapshot()
      const body = {
        schema_version: SCHEMA_VERSION,
        source: SOURCE,
        generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        db: snap.db,
        last_run: snap.last_run,
        summary: snap.summary,
        rows_all: snap.rows_all,
        rows_run: snap.rows_run,
        // BRAMKA SWIEZOSCI PLANU (karta t_e86bd958) — jawne u gory odpowiedzi,
        // zeby PM widzial, ile kandydatow zniknelo z T1/T2 i dlaczego.
        run_id: snap.run_id ?? null,
        plan_freshness: snap.plan_freshness ?? null,
        stale_by_plan: snap.stale_by_plan ?? 0,
        candidates_limit: MAIN_MAX_CANDIDATES,
        candidates: snap.candidates.slice(0, MAIN_MAX_CANDIDATES),
        truncated: snap.candidates.length > MAIN_MAX_CANDIDATES,
        missing_reason: snap.missing_reason ?? null,
      }
      return res.status(200).json(body)
    } catch (e) {
      return res.status(500).json({ schema_version: SCHEMA_VERSION, source: SOURCE, error: e.message })
    }
  })

  /** GET /api/v1/triage/candidates?tier=&engine=&tf=&token=&side=&kind=&min_score=&limit=&offset= */
  app.get(['/api/v1/triage/candidates', '/api/v1/triage/candidates/'], (req, res) => {
    noStore(res)
    try {
      const q = req.query || {}
      const tier = q.tier ? String(q.tier).trim().toUpperCase() : null
      const engine = q.engine ? String(q.engine).trim() : null
      const tf = q.tf ? String(q.tf).trim() : null
      const token = q.token ? String(q.token).trim() : null
      const side = q.side ? String(q.side).trim().toUpperCase() : null
      const kind = q.kind ? String(q.kind).trim() : null
      const minScore = q.min_score != null && q.min_score !== '' ? Number(q.min_score) : null

      let limit = Number(q.limit)
      if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT
      limit = Math.min(Math.floor(limit), MAX_LIMIT)
      let offset = Number(q.offset)
      if (!Number.isFinite(offset) || offset < 0) offset = 0
      offset = Math.floor(offset)

      const info = dbFileInfo()
      const filters = { tier, engine, tf, token, side, kind, min_score: minScore, limit, offset }
      if (!info.exists) {
        return res.status(200).json({
          schema_version: SCHEMA_VERSION, source: SOURCE, db: info, run_id: null,
          last_run: null, filters, total_matched: 0, returned: 0, candidates: [],
          missing_reason: `brak pliku bazy: ${DB_PATH}`,
        })
      }

      const db = openDb()
      if (!db) {
        return res.status(500).json({
          schema_version: SCHEMA_VERSION, source: SOURCE,
          error: `nie udało się otworzyć read-only: ${DB_PATH}`,
        })
      }
      try {
        const runId = db.prepare('SELECT MAX(run_id) AS r FROM candidates').get()?.r
        if (runId == null) {
          return res.status(200).json({
            schema_version: SCHEMA_VERSION, source: SOURCE, db: info, run_id: null,
            last_run: null, filters, total_matched: 0, returned: 0, candidates: [],
            missing_reason: 'brak kandydatów — tabela candidates pusta (kandydaci powstają w TRIAGE_MODE=ingest)',
          })
        }

        // BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): filtr `tier` MUSI dzialac po
        // bramce, nie w SQL — inaczej `?tier=T2` zwracaloby kandydata, ktory
        // wlasnie stal sie STALE (jego wiersz w bazie wciaz ma tier=T2).
        // Dlatego czytamy wszystkie wiersze przebiegu (max ~500), bramkujemy
        // i dopiero potem filtrujemy + paginujemy w pamieci.
        const rows = db
          .prepare(
            `SELECT run_id, ts, token, tf, side, engine, kind, score_q, tier,
                    components, rank_reason, missing, context, stale_sources
               FROM candidates
              WHERE run_id = ?
              ORDER BY (score_q IS NULL) ASC, score_q DESC, token ASC, tf ASC`
          )
          .all(Number(runId))

        const ann = annotateCandidates(rows.map(rowToCandidate))
        const matches = ann.candidates.filter((c) => {
          if (tier && String(c.tier).toUpperCase() !== tier) return false
          if (engine && c.engine !== engine) return false
          if (tf && c.tf !== tf) return false
          if (token && String(c.token).toUpperCase() !== token.toUpperCase()) return false
          if (side && String(c.side).toUpperCase() !== side) return false
          if (kind && c.kind !== kind) return false
          if (minScore != null && Number.isFinite(minScore)
            && !(c.score_q != null && Number(c.score_q) >= minScore)) return false
          return true
        })
        const cands = matches.slice(offset, offset + limit)
        const total_matched = matches.length
        const tsSec = cands.length ? cands[0].ts : null
        const lastRun = {
          id: Number(runId),
          ts: tsSec || null,
          ts_iso: tsSec ? isoFromSec(tsSec) : null,
          age_min: tsSec ? ageMinFromSec(tsSec) : null,
          mode: 'ingest',
          mode_source: 'derived: candidates istnieją (zapis tylko w TRIAGE_MODE=ingest)',
        }
        return res.status(200).json({
          schema_version: SCHEMA_VERSION,
          source: SOURCE,
          db: info,
          run_id: Number(runId),
          last_run: lastRun,
          filters,
          total_matched,
          returned: cands.length,
          candidates: cands,
          plan_freshness: ann.freshness,
          stale_by_plan: ann.freshness.invalid,
          missing_reason: null,
        })
      } finally {
        try { db.close() } catch { /* ignore */ }
      }
    } catch (e) {
      return res.status(500).json({ schema_version: SCHEMA_VERSION, source: SOURCE, error: e.message })
    }
  })

  /** GET /api/v1/triage/health — wiek ostatniego przebiegu ingest + liczba wierszy */
  app.get(['/api/v1/triage/health', '/api/v1/triage/health/'], (req, res) => {
    noStore(res)
    try {
      const snap = readSnapshot()
      const engine = readEngineLastRun()
      const ageMin = snap.last_run?.age_min ?? null
      const stale = ageMin == null ? true : ageMin > STALE_AFTER_MIN
      const status = !snap.rows_run ? 'empty' : stale ? 'stale' : 'ok'
      const staleReason = !snap.rows_run
        ? (snap.missing_reason || 'brak kandydatów')
        : stale
          ? `ostatni przebieg ingest ${ageMin} min temu > progu ${STALE_AFTER_MIN} min (ingest nie jest w cronie)`
          : null
      return res.status(200).json({
        schema_version: SCHEMA_VERSION,
        source: SOURCE,
        status,
        ok: status === 'ok',
        db: snap.db,
        rows: snap.rows_run,
        rows_all: snap.rows_all,
        run_id: snap.run_id,
        last_run: snap.last_run,
        last_run_age_min: ageMin,
        stale,
        stale_reason: staleReason,
        threshold_min: STALE_AFTER_MIN,
        // wiek silnika: `candidates` (ingest), fallback `runs` (self) — patrz readEngineLastRun
        engine_last_run: engine,
        engine_last_run_age_min: engine?.age_min ?? null,
        summary_by_tier: snap.summary?.by_tier ?? tiersZero(),
        missing_reason: snap.missing_reason ?? null,
      })
    } catch (e) {
      return res.status(500).json({ schema_version: SCHEMA_VERSION, source: SOURCE, error: e.message })
    }
  })
}

export default setupTriageRoutes
