import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * levelsRoutes.js — POZIOMY D/W/M/Q/Y + pivoty 3h/1d jako warstwa OPISOWA (karta t_9d29ffc9)
 *
 * CO TO JEST: wystawienie gotowego pliku `<DATA_DIR>/levels/levels.json`
 * (policzonego przez `levels_measure.py`, karta t_6d1a56a6) przez API, żeby tabela
 * tokenów mogła pokazać kolumnę `POZIOMY` i 12 najbliższych pivotów w rozwinietym wierszu.
 *
 * CZEGO TEN MODUŁ NIE ROBI:
 *  - NIE liczy poziomów (plik jest gotowy; przeliczanie w Node = ryzyko rozjazdu ze źródłem),
 *  - NIE wystawia `score` / `tier` / `signal` / `direction` — to warstwa opisowa,
 *    nic z tego pliku nie wchodzi do `candidates` / `observations` / score triage,
 *  - NIE zapisuje niczego (zero zapisów do <DATA_DIR>).
 *
 * Endpoint:
 *   GET /api/v1/levels                 — 179 tokenów + pivoty (1d i 3h)
 *   GET /api/v1/levels?tokens=BTC,kPEPE — filtr po tokenach (pisownia kanoniczna, NIE wymuszamy UPPER)
 *   GET /api/v1/levels?tf=1d|3h         — tylko jeden TF pivotów
 *
 * Pamięć: cache po parze (mtime, size) pliku, TTL 60 s — ten sam wzorzec co triageRoutes.js.
 * Brak pliku / nieparsowalny JSON => jawny `missing_reason` + `levels: {}`, NIGDY wymyślona liczba.
 */
import fs from 'fs'
import path from 'path'
import { buildLiqPayload, readLiqFile } from './liqLevels.js'  // PŁYNNOŚĆ (karta t_62ec8d6b)

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data')
const DEFAULT_LEVELS_PATH = path.join(DATA_DIR, 'levels', 'levels.json')
const CACHE_TTL_MS = Number(process.env.LEVELS_CACHE_TTL_MS || 60000)

const SERVICE = 'hl-screener-api'
const API_VERSION = '1.0.0'
const SCHEMA_VERSION = '1.0'
const SOURCE = `${SERVICE}/levelsRoutes@${API_VERSION}`
const LIQ_SOURCE = `${SERVICE}/liqLevels@${API_VERSION}`

/** Okresy kubla — kolejność jak w pliku źródłowym. `Y` może być `null` (26 tokenów). */
const PERIODS = ['D', 'W', 'M', 'Q', 'Y']

/**
 * BIAŁA LISTA PÓL. Cokolwiek spoza niej nie opuszcza modułu — to gwarancja, że
 * warstwa opisowa nie przemyci pól decyzyjnych (score/tier/signal/direction).
 */
const PERIOD_FIELDS = [
  'open', 'high', 'low', 'close',
  'pos_in_range', 'dist_open_pct', 'dist_open_atr',
  'bucket_start', 'bucket_candles',
]
const PIVOT_FIELDS = [
  'kind', 'price', 'touches', 'last_touch_utc',
  'dist_atr_tf', 'dist_atr_1d', 'dist_pct',
  'ts_utc', 'age_bars',
]
/** Pola zakazane w tej warstwie (sprawdzane rekurencyjnie przez `levels_selftest.mjs`). */
export const FORBIDDEN_FIELDS = ['score', 'score_q', 'tier', 'signal', 'direction', 'stance']

const PIVOT_TFS = ['1d', '3h']

/* ───────────────────────────── narzędzia ───────────────────────────── */

function pick(obj, fields) {
  if (!obj || typeof obj !== 'object') return null
  const out = {}
  for (const f of fields) {
    if (obj[f] === undefined) continue
    out[f] = obj[f]
  }
  return out
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function splitCsv(text) {
  if (text == null) return []
  const s = String(text).trim()
  if (!s) return []
  return s.split(',').map(x => x.trim()).filter(Boolean)
}

function isoMs(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return null
  return new Date(Number(ms)).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/* ───────────────────────────── odczyt pliku + cache ───────────────────────────── */

let _cache = { key: null, ts: 0, path: null, payload: null }

function levelsPath(opts = {}) {
  return opts.levelsPath || process.env.LEVELS_JSON || DEFAULT_LEVELS_PATH
}

function fileInfo(p) {
  const out = { path: p, exists: false, size: null, mtime_iso: null, mtime_age_min: null }
  try {
    const st = fs.statSync(p)
    out.exists = true
    out.size = st.size
    out.mtime_iso = isoMs(st.mtimeMs)
    out.mtime_age_min = Math.round((Date.now() - st.mtimeMs) / 6000) / 10
  } catch { /* brak pliku — zostaje exists:false */ }
  return out
}

/**
 * Odczyt pliku z cache po (mtime, size), TTL 60 s.
 * Po TTL stat jest powtarzany; jeśli para (mtime, size) się nie zmieniła, payload
 * zostaje (bez ponownego parsowania 1,7 MB).
 */
function readLevelsFile(opts = {}) {
  const p = levelsPath(opts)
  let st = null
  try {
    st = fs.statSync(p)
  } catch {
    return { ok: false, info: fileInfo(p), raw: null, missing_reason: `brak pliku: ${p}` }
  }
  const key = `${st.size}:${st.mtimeMs}`
  const now = Date.now()
  if (_cache.path === p && _cache.key === key && (now - _cache.ts) < CACHE_TTL_MS) {
    return { ok: true, info: fileInfo(p), raw: _cache.payload, cached: true, missing_reason: null }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8'))
    _cache = { key, ts: now, path: p, payload: raw }
    return { ok: true, info: fileInfo(p), raw, cached: false, missing_reason: null }
  } catch (e) {
    return {
      ok: false,
      info: fileInfo(p),
      raw: null,
      missing_reason: `nieczytelny JSON ${p}: ${e.message}`,
    }
  }
}

/* ───────────────────────────── budowa payloadu ───────────────────────────── */

/**
 * Zamienia tablicę `tokens[]` z pliku na kontrakt:
 *   levels[TOKEN] = { price, D, W, M, Q, Y }
 *   pivots[TOKEN] = { '1d': [≤12], '3h': [≤12] }
 *
 * `Y: null` w źródle zostaje `null` — NIE uzupełniamy zerem ani pustym obiektem.
 * Tokeny spoza `?tokens=` trafiają do `missing_tokens` (jawnie), nie są zgadywane.
 */
export function buildLevelsPayload(raw, { tokens = [], tf = null } = {}) {
  const srcTokens = Array.isArray(raw?.tokens) ? raw.tokens : []

  // Pisownia kanoniczna: dokładna, potem case-insensitive (kPEPE/kpepe → kPEPE).
  const byExact = new Map()
  const byLower = new Map()
  for (const t of srcTokens) {
    const k = t?.token
    if (!k) continue
    byExact.set(k, t)
    if (!byLower.has(String(k).toLowerCase())) byLower.set(String(k).toLowerCase(), t)
  }

  const wanted = tokens.length ? tokens : srcTokens.map(t => t?.token).filter(Boolean)
  const tfs = tf ? [tf] : PIVOT_TFS

  const levels = {}
  const pivots = {}
  const missingTokens = []

  for (const name of wanted) {
    if (!name) continue
    const t = byExact.get(name) || byLower.get(String(name).toLowerCase())
    if (!t) {
      missingTokens.push(name)
      continue
    }
    const key = t.token

    const lv = { price: num(t.price) }
    for (const per of PERIODS) {
      // null w źródle → null w API (brak historii nigdy nie jest zerem)
      lv[per] = t[per] == null ? null : pick(t[per], PERIOD_FIELDS)
    }
    lv.as_of = t.as_of ?? null
    levels[key] = lv

    const srcPivots = t.pivots || {}
    const pv = {}
    for (const tfc of tfs) {
      const list = Array.isArray(srcPivots[tfc]) ? srcPivots[tfc] : []
      pv[tfc] = list.map(p => pick(p, PIVOT_FIELDS))
    }
    pivots[key] = pv
  }

  const ps = raw?.pivot_summary || {}
  const pivotSummary = {
    '1d': num(ps['1d']),
    '3h': num(ps['3h']),
    n_tokens_1d: num(ps.n_tokens_1d),
    n_tokens_3h: num(ps.n_tokens_3h),
    returned_tfs: tfs,
  }

  // `as_of` w pliku źródłowym jest OPISEM („moment zamkniecia tej swiecy (ts+1d)"),
  // a nie znacznikiem czasu — kontrakt wymaga wartości, więc bierzemy `as_of`
  // z wpisów tokenów (ISO, wspólny dla całego przebiegu). Opis zostaje jako
  // `as_of_definition`, żeby nic nie zginęło.
  const asOfCounts = new Map()
  for (const t of srcTokens) {
    const a = t?.as_of
    if (!a) continue
    asOfCounts.set(a, (asOfCounts.get(a) || 0) + 1)
  }
  let asOf = null
  let asOfBest = -1
  for (const [a, n] of asOfCounts) if (n > asOfBest) { asOf = a; asOfBest = n }
  const asOfMixed = asOfCounts.size > 1 ? asOfCounts.size : 0

  return {
    schema_version: SCHEMA_VERSION,
    as_of: asOf,
    as_of_definition: raw?.as_of ?? null,
    as_of_variants: asOfMixed,
    price_definition: raw?.price_definition ?? null,
    source: SOURCE,
    generated_utc: raw?.generated_utc ?? null,
    atr_definition: raw?.atr_definition ?? null,
    definitions: raw?.definitions ?? null,
    pivot_definitions: raw?.pivot_definitions ?? null,
    role: 'warstwa OPISOWA — poziom odniesienia, NIE sygnał; zero wpływu na score triage',
    levels,
    pivots,
    pivot_summary: pivotSummary,
    n_tokens: Object.keys(levels).length,
    n_tokens_source: num(raw?.n_tokens) ?? srcTokens.length,
    missing_tokens: missingTokens,
  }
}

/* ───────────────────────────── trasa ───────────────────────────── */

export function setupLevelsRoutes(app, opts = {}) {
  const noStore = (res) => res.set('Cache-Control', 'no-store')

  /** GET /api/v1/levels[?tokens=BTC,kPEPE][&tf=1d|3h] */
  app.get(['/api/v1/levels', '/api/v1/levels/'], (req, res) => {
    noStore(res)
    try {
      const q = req.query || {}
      const tokens = splitCsv(q.tokens)
      const tfRaw = q.tf ? String(q.tf).trim().toLowerCase() : null
      if (tfRaw && !PIVOT_TFS.includes(tfRaw)) {
        return res.status(400).json({
          schema_version: SCHEMA_VERSION,
          source: SOURCE,
          error: 'bad_tf',
          allowed: PIVOT_TFS,
          got: tfRaw,
        })
      }

      const f = readLevelsFile(opts)
      if (!f.ok) {
        return res.status(200).json({
          schema_version: SCHEMA_VERSION,
          source: SOURCE,
          as_of: null,
          price_definition: null,
          file: f.info,
          levels: {},
          pivots: {},
          pivot_summary: null,
          n_tokens: 0,
          missing_tokens: tokens,
          missing_reason: f.missing_reason,
        })
      }

      const body = buildLevelsPayload(f.raw, { tokens, tf: tfRaw })
      return res.status(200).json({
        ...body,
        file: f.info,
        cache: { ttl_ms: CACHE_TTL_MS, hit: !!f.cached },
      })
    } catch (e) {
      return res.status(500).json({ schema_version: SCHEMA_VERSION, source: SOURCE, error: e.message })
    }
  })

  /**
   * GET /api/v1/liq-levels[?tokens=BTC,kPEPE] — POZIOMY PŁYNNOŚCI (VPOC/VAH/VAL/NPOC/POI)
   *
   * Osobna trasa, bo to osobne źródło (silnik liq_levels, plik levels_vp.json).
   * Warstwa OPISOWA: zero wpływu na score/triage; UI używa jej w bloku PŁYNNOŚĆ
   * widoku setupu. Nie montujemy nowego modułu w <REPO>/server.js — trasa żyje
   * w tym samym module co POZIOMY, żeby deploy był jednym plikiem + jednym restartem.
   */
  app.get(['/api/v1/liq-levels', '/api/v1/liq-levels/'], (req, res) => {
    noStore(res)
    try {
      const q = req.query || {}
      const tokens = splitCsv(q.tokens)
      const f = readLiqFile(opts)
      if (!f.ok) {
        return res.status(200).json({
          schema_version: SCHEMA_VERSION,
          source: LIQ_SOURCE,
          generated_utc: null,
          as_of_1d: null,
          file: f.info,
          tokens: {},
          n_tokens: 0,
          missing_tokens: tokens,
          missing_reason: f.missing_reason,
        })
      }
      const body = buildLiqPayload(f.raw, { tokens })
      return res.status(200).json({
        schema_version: SCHEMA_VERSION,
        source: LIQ_SOURCE,
        ...body,
        file: f.info,
        cache: { ttl_ms: Number(process.env.LIQ_CACHE_TTL_MS || 60000), hit: !!f.cached },
      })
    } catch (e) {
      return res.status(500).json({ schema_version: SCHEMA_VERSION, source: LIQ_SOURCE, error: e.message })
    }
  })
}

export default setupLevelsRoutes
