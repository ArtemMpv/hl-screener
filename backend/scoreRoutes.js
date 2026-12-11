import path from 'node:path'
import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * scoreRoutes.js — endpointy gotowego score (WP4).
 *
 * Endpointy:
 *   GET  /api/v1/score/batch?tokens=BTC,ETH,...   — score z cache dla listy tokenów
 *   GET  /api/v1/score/config                     — aktywna konfiguracja scoringu
 *   POST /api/v1/score/config                     — zapis konfiguracji
 *   GET  /api/v1/score/status                      — stan cache (świeżość, pokrycie)
 *
 * REFORMA 3 OSI (30.11.2026, etap backend): `rows[token]` niesie teraz
 * `trend`, `extremity`, `flow` (−100…+100, agregat ważony 1/2/3/5 po TF)
 * oraz `axes` = rozbicie per TF. Pola `scalp` / `swing` zostają w odpowiedzi
 * jako HISTORYCZNE (refresh ich już nie zapisuje) — usunięcie ich z UI to
 * osobny etap, więc ten moduł ich NIE kasuje.
 *
 * ZASADY (zgodne z kontraktem /api/v1/, patrz stateRoutes.js):
 *  - brak danych = `null` + `missing_reason`, NIGDY "-" ani wymyślona liczba,
 *  - token jest `missing`, gdy nie ma ANI osi, ANI historycznych scalp/swing,
 *  - `stale: true` gdy świeca starsza niż 2x interwał TF (front wtedy wie,
 *    że liczba jest z poprzedniego zamknięcia),
 *  - moduł jest ODCZYTEM cache + zapisem WYŁĄCZNIE konfiguracji (tabela
 *    score_config). Nie liczy score i nie dotyka danych silników.
 *
 * Cache wypełnia `scoring/refresh.mjs` — liczy osie z zamkniętych świec
 * (<DATA_DIR>/<TOKEN>/perp/hyperliquid/<tf>/data.json) i zapisuje przez
 * `scoring/score_cache.mjs`.
 *
 * Źródło danych: <DATA_DIR>/scoring/score.sqlite (env SCORE_DB)
 *
 * JEDNO ŹRÓDŁO KONFIGURACJI (karta t_481e93a8)
 * --------------------------------------------
 * Aktywna konfiguracja 3 osi = WYŁĄCZNIE tabela `score_config` w `score.sqlite`,
 * czytana tu przez `getConfig()` i zapisywana przez `POST /api/v1/score/config`.
 * Legacy `/api/scoring/config` (plik <DATA_DIR>/scoring-config.json, profil
 * 'momentum', 9 wskaźników) jest od 2026-12-01 DEPRECATED — patrz scoringRoutes.js.
 *
 * BEZPIECZNY `config_hash` (bez okna „0 trafień”):
 *  1. `POST /api/v1/score/config` przepina (rekey) istniejące wiersze na nowy
 *     hash w jednej transakcji — wartości osi nie zależą od wag, więc cache jest
 *     ważny dalej (uzasadnienie: `rekeyCache()` w scoring/score_cache.mjs).
 *  2. Jeśli mimo to aktywny hash jest pusty (np. baza z innej maszyny, świeży
 *     deploy), `/api/v1/score/batch` podaje dane z ostatniego WYPEŁNIONEGO hasha
 *     i jawnie ustawia `recomputing: true` + `pending_config_hash`.
 *  3. `refresh.mjs` przy starcie też przepina pusty hash z ostatniego pełnego.
 */
import fs from 'fs'
import { openDb, getBatch, getConfig, setConfig, hashConfig, cacheStats, pickFilledHash, rekeyCache } from '../scoring/score_cache.mjs'
import { DEFAULT_SCORING_CONFIG } from '../src/scoringEngine.js'

const SCORE_DB = process.env.SCORE_DB || path.join(__dirname, '..', 'data', 'scoring', 'score.sqlite')
const CACHE_TTL_MS = Number(process.env.SCORE_CACHE_TTL_MS || 30000)
const SERVICE = 'hl-screener-api'
const API_VERSION = '1.1.0'
const SOURCE = `${SERVICE}/scoreRoutes@${API_VERSION}`

const TF_MS = { '15m': 15 * 60000, '1h': 60 * 60000, '3h': 180 * 60000, '1d': 24 * 3600000 }

// Kadencja auto-aktualizacji świec w <REPO>/server.js (`setInterval(runUpdateAllWorker, 60 min)`).
// Próg świeżości MUSI być od niej zależny: przy pełnym przebiegu co 60 min
// najnowsza ZAMKNIĘTA świeca 15m może mieć legalnie do ~75 min.
// Próg „2×TF" (30 min dla 15m) dawałby permanentne `stale` przez pół godziny w każdej godzinie.
const UPDATER_CADENCE_MS = Number(process.env.UPDATER_CADENCE_MIN || 60) * 60000

let _db = null
function db() {
  if (_db) return _db
  try {
    if (!fs.existsSync(SCORE_DB)) return null
    _db = openDb(SCORE_DB)
    return _db
  } catch (e) {
    return null
  }
}

const nowMs = () => Date.now()
const iso = (ms) => new Date(ms).toISOString()

/**
 * Czy najnowsza ZAMKNIĘTA świeca jest starsza niż jeden cykl aktualizacji.
 * `candleTs` = czas OTWARCIA ostatniej zamkniętej świecy, więc jej zamknięcie
 * to `candleTs + tfMs` — od tego liczymy wiek danych.
 */
function isStale(tf, candleTs, now = nowMs()) {
  if (!candleTs) return true
  const tfMs = TF_MS[tf]
  if (!tfMs) return true
  const closedAt = candleTs + tfMs
  // Dopuszczalne opóźnienie = większe z: (a) cykl aktualizacji, (b) długość TF.
  // Inaczej 1d byłby „stale" zawsze, bo dobowy bar zamyka się raz na dobę.
  const allowed = Math.max(UPDATER_CADENCE_MS, tfMs)
  return now - closedAt > allowed
}

/** Normalizuje listę tokenów z query: "BTC,ETH" albo powtarzane ?tokens= */
function parseTokens(q) {
  const raw = q.tokens
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : String(raw).split(',')
  // BEZ wymuszania wielkich liter: perpy HL mają kanoniczną pisownię
  // (kPEPE, kBONK…), a katalogi danych i klucze w bazie są wrażliwe na wielkość
  // liter. Dopasowanie wielkości liter robi `resolveRow()` (najpierw exact,
  // potem UPPER — kompatybilnie ze starym zachowaniem).
  return list
    .map((t) => String(t).trim())
    .filter(Boolean)
    .slice(0, 400)
}

/**
 * Znajduje wiersz agregatu dla tokenu: najpierw EXACT (kPEPE), potem UPPER (BTC),
 * na końcu dopasowanie bez względu na wielkość liter (SQLite COLLATE NOCASE).
 * @returns {{key:string, row:object}|null}
 */
function resolveRow(d, cfgHash, token) {
  const exact = getBatch(d, [token], cfgHash)[token]
  if (exact) return { key: token, row: exact }
  const up = token.toUpperCase()
  if (up !== token) {
    const upper = getBatch(d, [up], cfgHash)[up]
    if (upper) return { key: up, row: upper }
  }
  // Kanoniczna pisownia k-tokenów (kPEPE, kBONK…) jest wrażliwa na wielkość liter,
  // więc zapytanie 'kpepe'/'KPEPE' musi trafić w klucz 'kPEPE'.
  try {
    const hit = d
      .prepare('SELECT token FROM score_cache WHERE config_hash = ? AND token = ? COLLATE NOCASE LIMIT 1')
      .get(String(cfgHash), token)
    if (hit) {
      const k = String(hit.token)
      const row = getBatch(d, [k], cfgHash)[k]
      if (row) return { key: k, row }
    }
  } catch { /* brak tabeli = brak dopasowania */ }
  return null
}

/** Czy wiersz agregatu ma policzoną choć jedną z trzech osi. */
function hasAxes(r) {
  return r.trend != null || r.extremity != null || r.flow != null
}

/**
 * Kolumny legacy ZAMROŻONE od reformy 3 osi — zwracane w `/api/v1/score/batch`
 * wyłącznie dla zgodności starego UI. Opis jedzie w odpowiedzi, żeby klient
 * (i człowiek czytający JSON) widział, że to nie jest źródło prawdy.
 */
const DEPRECATED_COLUMNS = {
  scalp: 'deprecated: zamrozona kolumna historyczna (15m+1h, stan 30.11.2026); refresh.mjs jej nie odswieza. Uzyj trend/extremity/flow.',
  swing: 'deprecated: zamrozona kolumna historyczna (3h+1d, czesto pusta); refresh.mjs jej nie odswieza. Uzyj trend/extremity/flow.',
}

/**
 * Rozstrzyga, dla którego `config_hash` czytamy cache — bez okna „0 trafień”.
 *
 * @param {object} d otwarta baza
 * @returns {{configuredHash:string, hash:string, recomputing:boolean, pending:string|null, stats:object, fallback:object|null}}
 */
function resolveConfigHash(d) {
  const cfg = getConfig(d)
  const configuredHash = hashConfig(cfg || DEFAULT_SCORING_CONFIG)
  const stats = cacheStats(d, configuredHash)
  if (stats.rows > 0) {
    return { configuredHash, hash: configuredHash, recomputing: false, pending: null, stats, fallback: null }
  }
  // Aktywna konfiguracja nie ma jeszcze wierszy (np. zmiana wag na bazie, której
  // refresh jeszcze nie domknął) → serwujemy ostatni WYPEŁNIONY hash i mówimy o tym.
  const fb = pickFilledHash(d, configuredHash)
  if (fb) {
    return { configuredHash, hash: fb.hash, recomputing: true, pending: configuredHash, stats: cacheStats(d, fb.hash), fallback: fb }
  }
  return { configuredHash, hash: configuredHash, recomputing: false, pending: null, stats, fallback: null }
}

/** Rozbicie osi per TF: { '15m': {trend, extremity, flow}, ... } (null = brak). */
function axesByTf(parts) {
  const out = {}
  for (const [tf, p] of Object.entries(parts || {})) {
    out[tf] = {
      trend: p.trend ?? null,
      extremity: p.extremity ?? null,
      flow: p.flow ?? null,
    }
  }
  return out
}

function install(app) {
  const ENDPOINTS = [
    { method: 'GET', path: '/api/v1/score/batch', desc: 'score z cache dla listy tokenów (?tokens=BTC,ETH); pola trend/extremity/flow (−100…100)' },
    { method: 'GET', path: '/api/v1/score/config', desc: 'aktywna konfiguracja scoringu' },
    { method: 'POST', path: '/api/v1/score/config', desc: 'zapis konfiguracji scoringu' },
    { method: 'GET', path: '/api/v1/score/status', desc: 'pokrycie i świeżość cache score' },
  ]

  app.get('/api/v1/score/batch', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
    const tokens = parseTokens(req.query)
    const d = db()
    if (!d) {
      return res.json({
        service: SERVICE, version: API_VERSION, source: SOURCE, ts: iso(nowMs()),
        rows: {}, missing_reason: 'brak bazy score_cache (uruchom scoring/refresh)',
        missing: tokens,
      })
    }
    try {
      // Hash rozstrzygamy bezpiecznie: aktywna konfiguracja → jej hash, a gdy ten
      // nie ma jeszcze wierszy → ostatni wypełniony hash + `recomputing: true`.
      const resolved = resolveConfigHash(d)
      const cfgHash = resolved.hash
      const rows = {}
      const missing = []
      for (const token of tokens) {
        const found = resolveRow(d, cfgHash, token)
        const r = found ? found.row : null
        // Token jest "missing" dopiero gdy nie ma ANI nowych osi, ANI
        // historycznych scalp/swing — inaczej po reformie 3 osi każdy token
        // z policzonymi osiami wpadałby w missing.
        if (!r || (r.scalp == null && r.swing == null && !hasAxes(r))) {
          missing.push(token.toUpperCase())
          continue
        }
        const key = found.key
        const ts = r.ts || {}
        const staleTfs = Object.entries(ts)
          .filter(([tf, v]) => isStale(tf, v))
          .map(([tf]) => tf)
        rows[key] = {
          // nowy, kanoniczny score — trzy osie w −100…+100
          trend: r.trend ?? null,
          extremity: r.extremity ?? null,
          flow: r.flow ?? null,
          axes: axesByTf(r.parts),
          axes_scale: '-100..100',
          // historia (refresh nie zapisuje; pola zostają dla zgodności UI)
          scalp: r.scalp,
          swing: r.swing,
          ts,
          stale: staleTfs.length > 0,
          stale_tfs: staleTfs,
          computed_ts: r.computedTs ?? null,
        }
      }
      res.json({
        service: SERVICE,
        version: API_VERSION,
        source: SOURCE,
        ts: iso(nowMs()),
        config_hash: cfgHash,
        // jawna informacja, czy liczby pochodzą z aktywnej konfiguracji
        config_hash_active: resolved.configuredHash,
        pending_config_hash: resolved.pending,
        recomputing: resolved.recomputing,
        cache: {
          rows: resolved.stats.rows,
          tokens: resolved.stats.tokens,
          fallback_from: resolved.fallback ? resolved.fallback.hash : null,
          note: resolved.recomputing
            ? 'Aktywna konfiguracja nie ma jeszcze wierszy — serwowane z ostatniego wypelnionego config_hash. refresh.mjs domyka nowy hash.'
            : 'Dane z aktywnej konfiguracji.',
        },
        deprecated_columns: DEPRECATED_COLUMNS,
        rows,
        missing,
        counts: { requested: tokens.length, found: Object.keys(rows).length, missing: missing.length },
      })
    } catch (e) {
      res.status(500).json({ error: 'score_batch_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })

  app.get('/api/v1/score/config', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
    const d = db()
    if (!d) return res.json({ config: null, missing_reason: 'brak bazy score_cache', source: SOURCE, ts: iso(nowMs()) })
    try {
      const cfg = getConfig(d)
      const resolved = resolveConfigHash(d)
      res.json({
        config: cfg,
        config_hash: cfg ? hashConfig(cfg) : null,
        // które wiersze realnie serwuje /batch (równe config_hash, gdy cache jest domknięty)
        served_config_hash: resolved.hash,
        recomputing: resolved.recomputing,
        pending_config_hash: resolved.pending,
        cache: { rows: resolved.stats.rows, tokens: resolved.stats.tokens },
        source_of_truth: 'score_config (tabela id=1 w <DATA_DIR>/scoring/score.sqlite)',
        legacy_endpoint: {
          path: '/api/scoring/config',
          deprecated: true,
          replaced_by: '/api/v1/score/config',
          note: '9-wskaznikowy config z pliku <DATA_DIR>/scoring-config.json — nie jest zrodlem prawdy dla 3 osi.',
        },
        source: SOURCE,
        ts: iso(nowMs()),
      })
    } catch (e) {
      res.status(500).json({ error: 'score_config_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })

  app.post('/api/v1/score/config', (req, res) => {
    const d = db()
    if (!d) return res.status(503).json({ error: 'no_db', message: 'brak bazy score_cache', source: SOURCE })
    try {
      const body = req.body
      if (!body || typeof body !== 'object' || !body.indicators) {
        return res.status(400).json({ error: 'bad_config', message: 'wymagane pole indicators', source: SOURCE })
      }

      // ── BEZPIECZNY config_hash (karta t_481e93a8) ──────────────────────
      // 1) hash, który był AKTYWNY (czyli ten, dla którego cache jest wypełniony),
      // 2) zapis nowej konfiguracji,
      // 3) ATOMOWE przepięcie wierszy stary→nowy hash, żeby /batch nie odpowiadał
      //    pustką przez czas do najbliższego przebiegu refresh.mjs.
      const prevCfg = getConfig(d)
      const prevHash = hashConfig(prevCfg || DEFAULT_SCORING_CONFIG)
      const newHash = hashConfig(body)

      setConfig(d, body)

      let rekeyed = 0
      let rekeyedFrom = null
      if (newHash !== prevHash && cacheStats(d, newHash).rows === 0) {
        const src = cacheStats(d, prevHash).rows > 0
          ? prevHash
          : (pickFilledHash(d, newHash) || {}).hash || null
        if (src) {
          rekeyed = rekeyCache(d, src, newHash)
          rekeyedFrom = src
        }
      }

      res.json({
        ok: true,
        config: body,
        config_hash: newHash,
        previous_config_hash: prevHash,
        rekeyed_rows: rekeyed,
        rekeyed_from: rekeyedFrom,
        cache_rows: cacheStats(d, newHash).rows,
        source: SOURCE,
        ts: iso(nowMs()),
      })
    } catch (e) {
      res.status(500).json({ error: 'score_config_save_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })

  app.get('/api/v1/score/status', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
    const d = db()
    if (!d) {
      return res.json({ db: SCORE_DB, exists: false, missing_reason: 'brak bazy score_cache', source: SOURCE, ts: iso(nowMs()) })
    }
    try {
      // Statystyki liczymy DLA HASHY, KTÓRĄ REALNIE SERWUJE /batch — inaczej po
      // rekey/fallbacku status pokazywałby sumę wierszy z kilku konfiguracji.
      const resolved = resolveConfigHash(d)
      const hash = resolved.hash
      const row = d.prepare(
        'SELECT COUNT(*) AS n, COUNT(DISTINCT token) AS tokens, MAX(computed_ts) AS last_ts, MIN(computed_ts) AS first_ts FROM score_cache WHERE config_hash = ?'
      ).get(hash)
      // Pokrycie osi: ile wierszy ma policzone wszystkie trzy osie (DoD reformy).
      const axes = d.prepare(
        `SELECT COUNT(*) AS n_rows,
                SUM(CASE WHEN trend IS NOT NULL AND extremity IS NOT NULL AND flow IS NOT NULL THEN 1 ELSE 0 END) AS with_axes,
                COUNT(DISTINCT CASE WHEN trend IS NOT NULL THEN token END) AS tokens_with_axes
           FROM score_cache WHERE config_hash = ?`
      ).get(hash)
      let hashes = []
      try {
        hashes = d.prepare(
          `SELECT config_hash, COUNT(*) AS rows, COUNT(DISTINCT token) AS tokens, MAX(computed_ts) AS last_ts
             FROM score_cache GROUP BY config_hash ORDER BY rows DESC`
        ).all().map((h) => ({
          config_hash: String(h.config_hash),
          rows: Number(h.rows) || 0,
          tokens: Number(h.tokens) || 0,
          last_computed: h.last_ts ? iso(Number(h.last_ts)) : null,
          active: String(h.config_hash) === hash,
        }))
      } catch { /* brak tabeli */ }
      res.json({
        db: SCORE_DB,
        exists: true,
        rows: row?.n ?? 0,
        tokens: row?.tokens ?? 0,
        rows_with_axes: axes?.with_axes ?? 0,
        tokens_with_axes: axes?.tokens_with_axes ?? 0,
        axes: ['trend', 'extremity', 'flow'],
        last_computed: row?.last_ts ? iso(row.last_ts) : null,
        age_min: row?.last_ts ? Math.round((nowMs() - row.last_ts) / 60000) : null,
        config_hash: hash,
        config_hash_active: resolved.configuredHash,
        recomputing: resolved.recomputing,
        pending_config_hash: resolved.pending,
        hashes,
        deprecated_columns: DEPRECATED_COLUMNS,
        source: SOURCE,
        ts: iso(nowMs()),
      })
    } catch (e) {
      res.status(500).json({ error: 'score_status_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })

  app.get('/api/v1/score', (req, res) => res.json({ service: SERVICE, version: API_VERSION, endpoints: ENDPOINTS, docs: ['obsidian: 4-Projekty/HL-Screener/SPEC-SCORING-NA-BIEZACO.md'], ts: iso(nowMs()) }))
}

// Alias zgodny z konwencją pozostałych modułów (setupXRoutes).
export function setupScoreRoutes(app) {
  install(app)
}

export { install, isStale, parseTokens, TF_MS }
export default { install, setupScoreRoutes }
