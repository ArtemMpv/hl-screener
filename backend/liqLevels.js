import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * liqLevels.js — POZIOMY PŁYNNOŚCI (VPOC / VAH / VAL / naked POC / POI) jako warstwa OPISOWA
 * (karta t_62ec8d6b — „WIDOK SETUPU", blok 4: PŁYNNOŚĆ).
 *
 * CO TO JEST: wystawienie gotowego pliku `<DATA_DIR>/liq_levels/levels_vp.json`
 * (policzonego przez silnik poziomów płynności, karta t_112c6db8) przez API,
 * żeby widok setupu mógł pokazać profil wolumenu obok geometrii planu.
 *
 * CZEGO TEN MODUŁ NIE ROBI:
 *  - NIE liczy profilu (plik jest gotowy; liczenie w Node = rozjazd ze źródłem),
 *  - NIE wystawia `score` / `tier` / `signal` / `direction` — to warstwa opisowa,
 *    nic z tego pliku nie wchodzi do `candidates` / `observations` / score triage,
 *  - NIE zapisuje niczego (zero zapisów do <DATA_DIR>).
 *
 * BIAŁA LISTA PÓL: cokolwiek spoza niej nie opuszcza modułu.
 * Brak pliku / nieparsowalny JSON => jawny `missing_reason` + `tokens: {}`,
 * NIGDY wymyślona liczba.
 */
import fs from 'fs'
import path from 'path'

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data')
const DEFAULT_LIQ_PATH = path.join(DATA_DIR, 'liq_levels', 'levels_vp.json')
const CACHE_TTL_MS = Number(process.env.LIQ_CACHE_TTL_MS || 60000)

const TOKEN_FIELDS = ['price', 'atr14_1d', 'last_closed_utc', 'history_candles_1d']
const PROFILE_FIELDS = ['VPOC', 'VAH', 'VAL', 'VPOC_low', 'VPOC_high', 'n_candles', 'vol_total', 'bin_width', 'price_ref']
const NAKED_FIELDS = ['price', 'age_days', 'vol', 'bin_low', 'bin_high', 'ts_utc']
const POI_FIELDS = ['price', 'dist_pct', 'dist_atr_1d', 'sources', 'strength']

const MAX_NAKED = 5
const MAX_POI = 6

/** Pola zakazane w tej warstwie (ta sama zasada co w levelsRoutes.js). */
export const FORBIDDEN_FIELDS = ['score', 'score_q', 'tier', 'signal', 'direction', 'stance']

function pick(obj, fields) {
  if (!obj || typeof obj !== 'object') return null
  const out = {}
  for (const f of fields) {
    if (obj[f] === undefined) continue
    out[f] = obj[f]
  }
  return out
}

function isoMs(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return null
  return new Date(Number(ms)).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/* ───────────────────────────── odczyt pliku + cache ───────────────────────────── */

let _cache = { key: null, ts: 0, path: null, payload: null }

export function liqPath(opts = {}) {
  return opts.liqPath || process.env.LIQ_VP_JSON || DEFAULT_LIQ_PATH
}

export function fileInfo(p) {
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

/** Odczyt z cache po (mtime, size), TTL 60 s — ten sam wzorzec co levelsRoutes.js. */
export function readLiqFile(opts = {}) {
  const p = liqPath(opts)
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
    return { ok: false, info: fileInfo(p), raw: null, missing_reason: `nieczytelny JSON ${p}: ${e.message}` }
  }
}

/* ───────────────────────────── budowa payloadu ───────────────────────────── */

/**
 * Zamienia listę `tokens[]` z pliku na mapę:
 *   tokens[TOKEN] = { price, atr14_1d, last_closed_utc, history_candles_1d,
 *                     profiles: { VP_30D: {VPOC, VAH, VAL, ...}, ... },
 *                     naked_pocs: [<=5], poi: [<=6] }
 *
 * `profiles` z `null` w źródle zostaje `null` — NIE uzupełniamy zerem.
 * Tokeny spoza pliku trafiają do `missing_tokens` (jawnie), nie są zgadywane.
 */
export function buildLiqPayload(raw, { tokens = [] } = {}) {
  const srcTokens = (raw && Array.isArray(raw.tokens)) ? raw.tokens : []
  const byToken = new Map()
  for (const t of srcTokens) {
    if (t && t.token !== undefined && t.token !== null) byToken.set(String(t.token), t)
  }

  const wanted = tokens.length ? tokens : Array.from(byToken.keys())
  const out = {}
  const missing = []
  for (const tokRaw of wanted) {
    const tok = String(tokRaw)
    let src = byToken.get(tok)
    if (!src) {
      // tolerancja pisowni: 'btc' -> 'BTC' (klucz z pliku), ale tylko gdy jednoznaczne
      const upper = tok.toUpperCase()
      for (const [k, v] of byToken) {
        if (k.toUpperCase() === upper) { src = v; break }
      }
    }
    if (!src) { missing.push(tok); continue }
    const profiles = {}
    for (const [w, prof] of Object.entries(src.profiles || {})) profiles[w] = pick(prof, PROFILE_FIELDS)
    out[tok] = {
      ...pick(src, TOKEN_FIELDS),
      profiles,
      naked_pocs: (Array.isArray(src.naked_pocs) ? src.naked_pocs : []).slice(0, MAX_NAKED).map(x => pick(x, NAKED_FIELDS)),
      poi: (Array.isArray(src.poi) ? src.poi : []).slice(0, MAX_POI).map(x => pick(x, POI_FIELDS)),
    }
  }

  return {
    generated_utc: (raw && raw.generated_utc) || null,
    as_of_1d: (raw && raw.as_of_1d) || null,
    windows: (raw && Array.isArray(raw.windows)) ? raw.windows : [],
    bin_pct: raw ? raw.bin_pct ?? null : null,
    value_area_pct: raw ? raw.value_area_pct ?? null : null,
    definitions: (raw && raw.definitions) || null,
    tokens: out,
    n_tokens: Object.keys(out).length,
    available_tokens: byToken.size,
    missing_tokens: missing,
  }
}

export default { buildLiqPayload, readLiqFile, liqPath, fileInfo }
