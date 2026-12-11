import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * ichimokuRsiRoutes.js — API silnika Ichimoku + RSI (multi-TF) dla Screenera.
 *
 * Endpointy:
 *   GET /api/v1/ichimoku-rsi        — pelny snapshot (sygnaly + konfluencje)
 *   GET /api/v1/ichimoku-rsi/health — lekki status (do health-checku)
 *
 * ZASADY (spojne z reszta backendu, np. stateRoutes.js):
 *  - TYLKO ODCZYT: baza otwierana przez node:sqlite `DatabaseSync` w trybie
 *    `{ readOnly: true }` (NIGDY better-sqlite3, NIGDY zapis),
 *  - brak danych = puste tablice + `null` (NIGDY "-", NIGDY wymyslone liczby),
 *  - cache 15 s (silnik leci co godzine — 15 s to kompromis swiezosc/IO),
 *  - kazde pole ma `source`/`ts`, a brak zrodla = `missing_reason`.
 *
 * LICZNIKI (P0 29.11.2026 — "konfluencje: 30" przy realnie 1 tokenie):
 *   Tabela `confluence` zawiera wiersze dla KAZDEGO (token, kierunek), takze te
 *   jednoramowe (`tf_count = 1`). Dlatego:
 *     summary.confluence_tokens = liczba UNIKALNYCH tokenow z `tf_count >= 2`
 *                                 (potwierdzenie wieloterminowe — to widzi trader),
 *     summary.confluence_rows   = liczba wierszy tabeli `confluence`
 *                                 (sygnaly z magnesami, takze jednoramowe).
 *   NIE liczymy wierszy jako "konfluencji" — to byla przyczyna falszywych 30.
 *   `summary.confluence_tokens` musi byc rowne `last_run.confluence_tokens`
 *   (`last_run` czyta kolumne `runs.confluence_tokens` zapisana przez silnik);
 *   wartosc z `runs` jest tez wystawiona jako `summary.confluence_tokens_runs`
 *   wlasnie po to, zeby rozbieznosc byla widoczna w jednej odpowiedzi API.
 *
 * Baza: <DATA_DIR>/ichimoku_rsi/ichimoku_rsi.sqlite
 *   runs(id, ts_iso, duration_ms, tokens_scanned, signals_active,
 *        confluence_tokens, engine_ver, errors_count)
 *   signals(id, run_id, ts_iso, token, tf, direction, close_price, tenkan, kijun,
 *        dist_tenkan_pct, dist_kijun_pct, dist_tenkan_pctile, dist_kijun_pctile,
 *        tk_spread_pctile, streak_bars, streak_pctile, rsi_val,
 *        rsi_signal_type, div_score, signal_score, status, details_json)
 *   confluence(id, run_id, ts_iso, token, direction, tf_count, tfs_json, best_tf,
 *        max_signal_score, confluence_score, has_divergence, close_price,
 *        target_tenkan, target_kijun, dist_tenkan_pct, dist_kijun_pct)
 */
import fs from 'fs'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const DB_PATH = process.env.ICHIMOKU_RSI_DB
  || path.join(DATA_DIR, 'ichimoku_rsi', 'ichimoku_rsi.sqlite')
// Sidecar silnika (ten sam przebieg, zapis atomowy): jedyne zrodlo pol
// `token_dir` / `hip3` / `div_source`, ktore silnik liczy, ale NIE zapisuje
// do tabeli `signals` (brak kolumn). Czytamy WYLACZNIE (zero zapisu).
const JSON_PATH = process.env.ICHIMOKU_RSI_JSON
  || path.join(DATA_DIR, 'ichimoku_rsi', 'latest.json')
const CACHE_TTL_MS = Number(process.env.ICHIMOKU_RSI_CACHE_TTL_MS || 15000)
const SERVICE = 'hl-screener-api'
const API_VERSION = '1.3.0'
const SOURCE = `${SERVICE}/ichimokuRsiRoutes@${API_VERSION}`
// SCHEMA 1.2 (29.11.2026) — kontrakt `signals[]` = pelne odwzorowanie latest.json:
// doszly pola, bez ktorych `score_final` bylo liczba bez pochodzenia
// (`multi_tf_score`), kontekst dywergencji (rsi_pctile/rsi_div_kind/rsi_div_gap),
// swiezosc kontaktu z linia (time_away_*, time_*_pctile), konfluencja multi-TF
// (tf_confluence_*), spread TK, `ts` oraz oryginalne nazwy pol silnika obok
// dotychczasowych aliasow (price/magnet1_tenkan/magnet2_kijun/...).
// ZADNE istniejace pole nie zostalo usuniete ani przemianowane — aliasy zostaja.
const SCHEMA_VERSION = '1.3'
const SCHEMA_PREVIOUS_VERSION = '1.2'

/**
 * SCHEMA 1.3 (29.11.2026) — OPCJA C: warstwa PLANU DLA WSZYSTKICH TOKENOW.
 * Nowy blok `plans[]` (jeden wiersz na token x TF, bez bramki sygnalu) +
 * `plan_summary` + `plan_view`. `plans[]` czyta sie z tabeli `plan_log`
 * (append-only) ostatniego przebiegu. `signals[]`, `rows[]`, `signal_rows[]`
 * i widoki TRADING/KONTEKST zostaja BEZ ZMIAN.

/** Pola dodane w 1.2 (1:1 z latest.json / kolumnami tabeli `signals`). */
/** Pola dodane w 1.3 (nowy blok `plans[]` + podsumowanie + widok). */
const FIELDS_ADDED_1_3 = [
  'plans[]', 'plan_summary', 'plan_view', 'plan_missing_reason',
]
// pola jednego wiersza plans[] (token x TF, bez bramki sygnalu)
const PLAN_FIELDS = [
  'token', 'tf', 'price', 'atr',
  'trigger_up', 'trigger_dn', 'invalidation_up', 'invalidation_dn',
  'entry_v1_up', 'entry_v2_up', 'entry_v1_dn', 'entry_v2_dn',
  'tp1', 'tp2', 'tp1_up', 'tp2_up', 'tp1_dn', 'tp2_dn',
  'rr_up', 'rr_dn', 'rr_best', 'rr_v1_up', 'rr_v2_up', 'rr_v1_dn', 'rr_v2_dn',
  'd_up_atr', 'd_dn_atr', 'd_near', 'near_side',
  'plan_up_state', 'plan_dn_state',
  'plan_v1_up_state', 'plan_v2_up_state', 'plan_v1_dn_state', 'plan_v2_dn_state',
  'plan_reason', 'plan_up_reason', 'plan_dn_reason', 'plan_tf_count',
  'rsi_div_kind', 'regime',
  'plan_score', 'plan_score_raw', 'rank_reason', 'components', 'labels', 'actionable',
]

const FIELDS_ADDED_1_2 = [
  // baza wyniku — bez tego score_final jest nieweryfikowalne
  'multi_tf_score',
  // konfluencja multi-TF
  'tf_confluence_count', 'tf_confluence_list',
  // swiezosc kontaktu z linia
  'time_away_tenkan', 'time_away_kijun', 'time_tenkan_pctile', 'time_kijun_pctile',
  // kontekst dywergencji RSI
  'rsi_pctile', 'rsi_div_kind', 'rsi_div_gap',
  // pozostale pola silnika
  'tk_spread_pct', 'token_dir', 'week_complete', 'hip3', 'div_source', 'ts',
  // oryginalne nazwy obok aliasow (bez usuwania aliasow)
  'signal_strength', 'rsi_div_score', 'price',
  'magnet1_tenkan', 'magnet2_kijun',
  'dist_to_magnet1_pct', 'dist_to_magnet2_pct',
  // pole pochodne API (nie ma go w latest.json) — ulatwia weryfikacje score_final
  'regime_contra',
]

/** Aliasy z 1.1 — ZOSTAJA (kompatybilnosc wsteczna UI). */
const ALIASES_KEPT = [
  'signal_score', 'div_score', 'close_price', 'tenkan', 'kijun',
  'dist_tenkan_pct', 'dist_kijun_pct',
]

// --- OPCJA C: warstwa planu (specyfikacja SPEC-ICHI-RSI-PLAN-DLA-WSZYSZKICH)
const PLAN_VIEW = 'PLAN'
const PLAN_RR_MIN = 1.5
const PLAN_BLOCK_CAP = 40
const PLAN_WEIGHTS = { proximity: 0.35, rr_quality: 0.3, confluence: 0.2, regime_fit: 0.15 }
const PLAN_COLUMNS = [
  'token', 'tf', 'd_near', 'near_side', 'rr_up', 'rr_dn', 'plan_score', 'rank_reason',
]

const TFS = ['1w', '1d', '3h', '1h']
const RSI_TYPES = ['turn', 'regular_div', 'hidden_div']
// SPEC C (29.11.2026): dwa widoki — TRADING (3h/4h, tam traduje Artem) i KONTEKST (1d/1w).
const VIEWS = { TRADING: ['3h', '4h'], KONTEKST: ['1d', '1w'] }
const DEFAULT_VIEW = 'TRADING'
const PLAN_STATES = ['WAIT_UPPER', 'WAIT_LOWER', 'NO_PLAN']

const nowMs = () => Date.now()
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString())
const r1 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 10) / 10)

function openRo(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true })
}

function safeAll(sql, ...params) {
  let db = null
  try {
    db = openRo(DB_PATH)
    return { rows: db.prepare(sql).all(...params), error: null }
  } catch (e) {
    return { rows: [], error: e.message }
  } finally {
    try { db && db.close() } catch {}
  }
}

function safeGet(sql, ...params) {
  let db = null
  try {
    db = openRo(DB_PATH)
    return { row: db.prepare(sql).get(...params) || null, error: null }
  } catch (e) {
    return { row: null, error: e.message }
  } finally {
    try { db && db.close() } catch {}
  }
}

function hasTable(table) {
  const { rows } = safeAll(
    "SELECT name FROM sqlite_master WHERE type='table' AND name = ?", table)
  return rows.length > 0
}

/** Nazwy kolumn tabeli (zbior). */
function tableCols(table) {
  const { rows } = safeAll(`PRAGMA table_info('${table}')`)
  return new Set(rows.map((r) => r.name))
}

/**
 * Wybiera kolumne z listy aliasow — odporne na wersje schematu silnika
 * (np. `close_price` vs `price`, `rsi_signal_type` vs `rsi_type`).
 * Brak kolumny => null (zero wymyslonych wartosci).
 */
function pick(row, aliases) {
  for (const a of aliases) {
    if (row[a] !== undefined && row[a] !== null) return row[a]
  }
  return null
}

function parseJsonSafe(s) {
  if (s == null) return null
  if (typeof s === 'object') return s
  try { return JSON.parse(s) } catch { return null }
}

/** Ostatni run_id (max run_id z `signals`) — wyznacznik "aktualnej" generacji sygnalow. */
function latestRunId() {
  const { row } = safeGet('SELECT MAX(run_id) id FROM signals')
  return row && row.id != null ? row.id : null
}

function readLastRun() {
  const { row, error } = safeGet('SELECT * FROM runs ORDER BY id DESC LIMIT 1')
  if (error) return { run: null, error }
  if (!row) return { run: null, error: null }
  const tsIso = pick(row, ['ts_iso', 'utc'])
  return {
    run: {
      id: row.id != null ? row.id : null,
      ts_iso: tsIso || null,
      duration_ms: pick(row, ['duration_ms']) != null ? Number(pick(row, ['duration_ms']))
        : (pick(row, ['duration_s']) != null ? Math.round(Number(pick(row, ['duration_s'])) * 1000) : null),
      tokens_scanned: pick(row, ['tokens_scanned', 'universe_n']) != null
        ? Number(pick(row, ['tokens_scanned', 'universe_n'])) : null,
      signals_active: pick(row, ['signals_active', 'signals_n']) != null
        ? Number(pick(row, ['signals_active', 'signals_n'])) : null,
      confluence_tokens: pick(row, ['confluence_tokens', 'multi_tf_tokens']) != null
        ? Number(pick(row, ['confluence_tokens', 'multi_tf_tokens'])) : null,
      engine_ver: pick(row, ['engine_ver', 'rule_version']) || null,
      errors_count: pick(row, ['errors_count']) != null ? Number(pick(row, ['errors_count'])) : null,
    },
    error: null,
  }
}

/** Liczba albo null (0 zostaje zerem, brak danych NIE jest zerem). */
function numOrNull(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return isFinite(n) ? n : null
}

/** Zaokraglenie do 2 miejsc (R:R) z zachowaniem null. */
function r2(v) {
  const n = numOrNull(v)
  return n == null ? null : Math.round(n * 100) / 100
}

/** Widok wlasciwy dla TF (fallback, gdy silnik nie zapisal kolumny `view`). */
function viewOf(tf) {
  if (!tf) return null
  if (VIEWS.TRADING.includes(tf)) return 'TRADING'
  if (VIEWS.KONTEKST.includes(tf)) return 'KONTEKST'
  return null
}

/** `warnings_json` -> tablica stringow (uszkodzony JSON => pusta tablica, nie crash). */
function parseWarnings(raw) {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

/**
 * Indeks sidecara silnika: `token|tf|direction` -> {token_dir, hip3, div_source}.
 * Czyta latest.json (zapis atomowy silnika) najwyzej raz na zmiane mtime/size.
 * Plik nieczytelny/niekompletny => pusty indeks (NIGDY wymyslone wartosci).
 */
let SIDECAR = { key: null, map: new Map(), error: null }
function readEngineSidecar() {
  try {
    const st = fs.statSync(JSON_PATH)
    const key = `${JSON_PATH}|${st.mtimeMs}|${st.size}`
    if (SIDECAR.key === key) return SIDECAR
    const raw = fs.readFileSync(JSON_PATH, 'utf8')
    const doc = JSON.parse(raw)
    const map = new Map()
    for (const s of Array.isArray(doc.signals) ? doc.signals : []) {
      if (!s || !s.token || !s.tf) continue
      map.set(`${s.token}|${s.tf}|${s.direction || ''}`, {
        token_dir: s.token_dir !== undefined ? s.token_dir : null,
        hip3: s.hip3 !== undefined ? s.hip3 : null,
        div_source: s.div_source !== undefined ? s.div_source : null,
      })
    }
    SIDECAR = { key, map, error: null }
  } catch (e) {
    // brak pliku / uszkodzony JSON — pola z sidecara beda null, reszta dziala
    SIDECAR = { key: null, map: new Map(), error: e.message }
  }
  return SIDECAR
}

/** Kontra do rezimu (regula silnika): RISK-OFF+LONG albo RISK-ON+SHORT. */
function isContraRegime(regime, direction) {
  if (!regime || !direction) return null
  return (regime === 'RISK-OFF' && direction === 'LONG')
    || (regime === 'RISK-ON' && direction === 'SHORT')
}

function readSignals(runId, sidecar = null) {
  const sideMap = (sidecar && sidecar.map) instanceof Map ? sidecar.map : new Map()
  const cols = tableCols('signals')
  const hasStatus = cols.has('status')
  const hasRunId = cols.has('run_id')
  const hasTsIso = cols.has('ts_iso')

  let where = hasStatus ? "status = 'ACTIVE'" : '1=1'
  const params = []
  if (!hasStatus && hasRunId && runId != null) {
    where = 'run_id = ?'
    params.push(runId)
  } else if (hasStatus && hasRunId && runId != null) {
    where = "(status = 'ACTIVE' OR run_id = ?)"
    params.push(runId)
  }

  const { rows, error } = safeAll(
    `SELECT * FROM signals WHERE ${where}
      ORDER BY token ASC, tf ASC
      LIMIT 500`, ...params)
  if (error) return { rows: [], error }

  const out = []
  for (const s of rows) {
    const status = hasStatus ? (s.status || null) : 'ACTIVE'
    const side = sideMap.get(`${s.token || ''}|${s.tf || ''}|${s.direction || ''}`) || null
    const regimeVal = pick(s, ['regime']) || null
    const dirVal = s.direction || null
    out.push({
      id: s.id != null ? s.id : null,
      run_id: hasRunId && s.run_id != null ? s.run_id : null,
      ts_iso: hasTsIso ? (s.ts_iso || null) : (s.utc || null),
      token: s.token || null,
      tf: s.tf || null,
      direction: s.direction || null,
      close_price: pick(s, ['close_price', 'price']) != null ? Number(pick(s, ['close_price', 'price'])) : null,
      tenkan: pick(s, ['tenkan']) != null ? Number(pick(s, ['tenkan'])) : null,
      kijun: pick(s, ['kijun']) != null ? Number(pick(s, ['kijun'])) : null,
      dist_tenkan_pct: r1(pick(s, ['dist_tenkan_pct', 'dist_to_magnet1_pct'])),
      dist_kijun_pct: r1(pick(s, ['dist_kijun_pct', 'dist_to_magnet2_pct'])),
      dist_tenkan_pctile: r1(pick(s, ['dist_tenkan_pctile'])),
      dist_kijun_pctile: r1(pick(s, ['dist_kijun_pctile'])),
      tk_spread_pctile: r1(pick(s, ['tk_spread_pctile'])),
      streak_bars: pick(s, ['streak_bars']) != null ? Number(pick(s, ['streak_bars'])) : null,
      streak_pctile: r1(pick(s, ['streak_pctile'])),
      rsi_val: r1(pick(s, ['rsi_val'])),
      rsi_signal_type: pick(s, ['rsi_signal_type', 'rsi_type']) || null,
      div_score: r1(pick(s, ['div_score', 'rsi_div_score'])),
      signal_score: r1(pick(s, ['signal_score', 'signal_strength'])),
      // rsi_type surowy (turn vs regular_div) — SPEC C pkt 4: zawsze widoczny w wierszu
      rsi_type: pick(s, ['rsi_type', 'rsi_signal_type']) || null,
      // ── SPEC B: plan dwustronny (None = brak danych, NIGDY wymyslona liczba)
      trigger_up: numOrNull(pick(s, ['trigger_up'])),
      trigger_dn: numOrNull(pick(s, ['trigger_dn'])),
      invalidation_up: numOrNull(pick(s, ['invalidation_up'])),
      invalidation_dn: numOrNull(pick(s, ['invalidation_dn'])),
      tp1: numOrNull(pick(s, ['tp1'])),
      tp2: numOrNull(pick(s, ['tp2'])),
      tp2_up: numOrNull(pick(s, ['tp2_up'])),
      tp2_dn: numOrNull(pick(s, ['tp2_dn'])),
      rr_up: r2(pick(s, ['rr_up'])),
      rr_dn: r2(pick(s, ['rr_dn'])),
      plan_state: pick(s, ['plan_state']) || null,
      plan_reason: pick(s, ['plan_reason']) || null,
      plan_tp2_side_ok: pick(s, ['plan_tp2_side_ok']) == null
        ? null : Number(pick(s, ['plan_tp2_side_ok'])),
      atr: numOrNull(pick(s, ['atr'])),
      senkou_a: numOrNull(pick(s, ['senkou_a'])),
      senkou_b: numOrNull(pick(s, ['senkou_b'])),
      // ── SPEC C: waga TF + bramka rezimu (miekka: etykieta, zero usuwania)
      score_final: r2(pick(s, ['score_final'])),
      tf_weight: r2(pick(s, ['tf_weight'])),
      view: pick(s, ['view']) || viewOf(pick(s, ['tf'])),
      regime: pick(s, ['regime']) || null,
      breadth_pct: r1(pick(s, ['breadth_pct'])),
      warnings: parseWarnings(pick(s, ['warnings_json', 'warnings'])),
      // ── SCHEMA 1.2: pola silnika 1:1 z latest.json / kolumnami `signals`
      // `ts` sygnalu w ms (dotad tylko `ts_iso`)
      ts: pick(s, ['ts']) != null ? Number(pick(s, ['ts'])) : null,
      // baza `score_final` — bez niej wynik jest liczba bez pochodzenia
      multi_tf_score: numOrNull(pick(s, ['multi_tf_score'])),
      tf_confluence_count: numOrNull(pick(s, ['tf_confluence_count'])),
      tf_confluence_list: pick(s, ['tf_confluence_list']) || null,
      time_away_tenkan: numOrNull(pick(s, ['time_away_tenkan'])),
      time_away_kijun: numOrNull(pick(s, ['time_away_kijun'])),
      time_tenkan_pctile: numOrNull(pick(s, ['time_tenkan_pctile'])),
      time_kijun_pctile: numOrNull(pick(s, ['time_kijun_pctile'])),
      tk_spread_pct: numOrNull(pick(s, ['tk_spread_pct'])),
      rsi_pctile: numOrNull(pick(s, ['rsi_pctile'])),
      rsi_div_kind: pick(s, ['rsi_div_kind']) || null,
      rsi_div_gap: numOrNull(pick(s, ['rsi_div_gap'])),
      week_complete: numOrNull(pick(s, ['week_complete'])),
      // oryginalne nazwy pol silnika OBOK aliasow z 1.1 (aliasy zostaja wyzej)
      price: numOrNull(pick(s, ['price', 'close_price'])),
      magnet1_tenkan: numOrNull(pick(s, ['magnet1_tenkan', 'tenkan'])),
      magnet2_kijun: numOrNull(pick(s, ['magnet2_kijun', 'kijun'])),
      dist_to_magnet1_pct: numOrNull(pick(s, ['dist_to_magnet1_pct', 'dist_tenkan_pct'])),
      dist_to_magnet2_pct: numOrNull(pick(s, ['dist_to_magnet2_pct', 'dist_kijun_pct'])),
      signal_strength: numOrNull(pick(s, ['signal_strength', 'signal_score'])),
      rsi_div_score: numOrNull(pick(s, ['rsi_div_score', 'div_score'])),
      // pola liczone przez silnik, ale NIE zapisywane w tabeli `signals`
      // (brak kolumn) — zrodlo: sidecar latest.json tego samego przebiegu
      token_dir: side && side.token_dir != null ? side.token_dir : null,
      hip3: side && side.hip3 != null ? side.hip3 : null,
      div_source: side && side.div_source != null ? side.div_source : null,
      // pole pochodne API: czy sygnal jest kontra do rezimu (regula silnika)
      regime_contra: isContraRegime(regimeVal, dirVal),
      status,
    })
  }
  return { rows: out, error: null }
}

function readConfluence(runId) {
  const cols = tableCols('confluence')
  const hasRunId = cols.has('run_id')
  const where = hasRunId && runId != null ? 'run_id = ?' : '1=1'
  const params = hasRunId && runId != null ? [runId] : []

  const { rows, error } = safeAll(
    `SELECT * FROM confluence WHERE ${where}
      ORDER BY token ASC
      LIMIT 200`, ...params)
  if (error) return { rows: [], error }

  const out = []
  for (const c of rows) {
    let tfs = parseJsonSafe(pick(c, ['tfs_json', 'tf_confluence_list']))
    if (!Array.isArray(tfs)) tfs = []
    const tfCount = pick(c, ['tf_count', 'tf_confluence_count'])
    out.push({
      id: c.id != null ? c.id : null,
      run_id: hasRunId && c.run_id != null ? c.run_id : null,
      ts_iso: c.ts_iso || c.utc || null,
      token: c.token || null,
      direction: c.direction || null,
      tf_count: tfCount != null ? Number(tfCount) : tfs.length,
      tfs,
      best_tf: pick(c, ['best_tf']) || null,
      max_signal_score: r1(pick(c, ['max_signal_score'])),
      confluence_score: r1(pick(c, ['confluence_score', 'multi_tf_score'])),
      has_divergence: pick(c, ['has_divergence']) ? true : false,
      close_price: pick(c, ['close_price']) != null ? Number(pick(c, ['close_price'])) : null,
      target_tenkan: pick(c, ['target_tenkan']) != null ? Number(pick(c, ['target_tenkan'])) : null,
      target_kijun: pick(c, ['target_kijun']) != null ? Number(pick(c, ['target_kijun'])) : null,
      dist_tenkan_pct: r1(pick(c, ['dist_tenkan_pct'])),
      dist_kijun_pct: r1(pick(c, ['dist_kijun_pct'])),
    })
  }
  return { rows: out, error: null }
}

/** tf_count z wiersza `confluence`; brak kolumny => dlugosc listy TF (nie wymyslamy). */
function tfCountOf(c) {
  const n = Number(c.tf_count)
  if (isFinite(n)) return n
  return Array.isArray(c.tfs) ? c.tfs.length : 0
}

/**
 * Liczniki policzone z wierszy odpowiedzi (fallback / tryb bez bazy).
 *   tokens — unikalne tokeny z tf_count >= 2 (konfluencje wieloterminowe),
 *   rows   — liczba wierszy tabeli `confluence` (sygnaly z magnesami).
 */
function confluenceCountsFromRows(rows) {
  const tokens = new Set()
  for (const c of rows || []) {
    if (c && c.token && tfCountOf(c) >= 2) tokens.add(c.token)
  }
  return { tokens: tokens.size, rows: (rows || []).length }
}

/**
 * Dokladne liczniki wprost z bazy (odporne na LIMIT 200 w readConfluence).
 * `null` = nie da sie policzyc w SQL (brak tabeli/kolumny) => liczymy z wierszy.
 */
function countConfluence(runId) {
  const cols = tableCols('confluence')
  if (!cols.size) return null
  const tfCol = cols.has('tf_count') ? 'tf_count'
    : (cols.has('tf_confluence_count') ? 'tf_confluence_count' : null)
  if (!tfCol) return null
  const hasRunId = cols.has('run_id')
  const where = hasRunId && runId != null ? 'WHERE run_id = ?' : ''
  const params = hasRunId && runId != null ? [runId] : []
  const { row, error } = safeGet(
    `SELECT COUNT(*) AS rows_n,`
    + ` COUNT(DISTINCT CASE WHEN COALESCE(${tfCol}, 0) >= 2 THEN token END) AS tokens_n`
    + ` FROM confluence ${where}`, ...params)
  if (error || !row) return null
  return {
    rows: Number(row.rows_n) || 0,
    tokens: Number(row.tokens_n) || 0,
  }
}

function buildSummary(signals, confluence, lastRun, dbCounts) {
  const byTf = {}
  for (const tf of TFS) byTf[tf] = 0
  const byRsiType = {}
  for (const t of RSI_TYPES) byRsiType[t] = 0

  // active_signals = tylko status ACTIVE (EXPIRED nie liczy sie)
  const active = signals.filter((s) => !s.status || s.status === 'ACTIVE')

  for (const s of active) {
    if (s.tf && Object.prototype.hasOwnProperty.call(byTf, s.tf)) byTf[s.tf]++
    const rt = s.rsi_signal_type
    if (rt) byRsiType[rt] = (byRsiType[rt] || 0) + 1
  }

  // ── liczniki konfluencji ────────────────────────────────────────────────
  // Wiersze tabeli `confluence` = WSZYSTKIE (token, kierunek), takze jednoramowe
  // (tf_count = 1) => "sygnały z magnesami", NIE "konfluencje".
  // Konfluencja = unikalny token potwierdzony na >= 2 TF (tf_count >= 2).
  const fromRows = confluenceCountsFromRows(confluence)
  const counts = dbCounts || fromRows
  const confluenceRows = counts.rows
  let confluenceTokens = counts.tokens
  // Brak tabeli `confluence` / brak kolumny `tf_count` => nie ma z czego policzyc
  // po wierszach; bierzemy liczbe policzona przez silnik przy przebiegu
  // (kolumna `runs.confluence_tokens`), zeby summary i last_run byly zgodne.
  if (!dbCounts && fromRows.rows === 0 && lastRun && lastRun.confluence_tokens != null) {
    confluenceTokens = lastRun.confluence_tokens
  }
  const confluenceTokensRuns = lastRun && lastRun.confluence_tokens != null
    ? lastRun.confluence_tokens
    : null

  // ── SPEC C: widoki (TRADING vs KONTEKST), plany (SPEC B) i rezim ────────
  const byView = { TRADING: 0, KONTEKST: 0, POZA_WIDOKIEM: 0 }
  const byPlanState = Object.fromEntries(PLAN_STATES.map((p) => [p, 0]))
  const planReasons = {}
  let planCovered = 0
  let contraRegime = 0
  let regime = null
  let breadthPct = null
  for (const s of active) {
    const v = s.view || viewOf(s.tf) || 'POZA_WIDOKIEM'
    byView[v] = (byView[v] || 0) + 1
    const ps = s.plan_state || 'NO_PLAN'
    byPlanState[ps] = (byPlanState[ps] || 0) + 1
    if (s.plan_state) planCovered++
    else planReasons['brak plan_state'] = (planReasons['brak plan_state'] || 0) + 1
    if (ps === 'NO_PLAN') {
      const reason = s.plan_reason || 'brak powodu'
      planReasons[reason] = (planReasons[reason] || 0) + 1
    }
    if ((s.warnings || []).some((w) => String(w).includes('kontra re'))) contraRegime++
    if (regime == null && s.regime) regime = s.regime
    if (breadthPct == null && s.breadth_pct != null) breadthPct = s.breadth_pct
  }
  const planCoveragePct = active.length ? Math.round(1000 * planCovered / active.length) / 10 : null

  return {
    active_signals: active.length,
    confluence_tokens: confluenceTokens,
    confluence_rows: confluenceRows,
    confluence_tokens_runs: confluenceTokensRuns,
    by_tf: byTf,
    by_view: byView,
    by_plan_state: byPlanState,
    plan_coverage_pct: planCoveragePct,
    plan_reasons: planReasons,
    contra_regime_n: contraRegime,
    regime,
    breadth_pct: breadthPct,
    by_rsi_type: byRsiType,
    total_signals_detected: lastRun && lastRun.signals_active != null
      ? lastRun.signals_active
      : null,
    tokens_scanned: lastRun && lastRun.tokens_scanned != null
      ? lastRun.tokens_scanned
      : null,
    errors_count: lastRun && lastRun.errors_count != null ? lastRun.errors_count : null,
  }
}

/**
 * Kontrakt odpowiedzi (schema 1.2): klient ma prawo wiedziec, ze doszly pola.
 * `sidecar` mowi wprost, czy `token_dir`/`hip3`/`div_source` maja zrodlo.
 */
function buildContract(sidecar) {
  return {
    schema_version: SCHEMA_VERSION,
    previous_schema_version: SCHEMA_PREVIOUS_VERSION,
    changed_in_this_version: FIELDS_ADDED_1_3,
    changed_in_previous_version: FIELDS_ADDED_1_2,
    aliases_kept: ALIASES_KEPT,
    removed_fields: [],
    plan_layer: {
      table: 'plan_log (append-only, jeden wiersz na token x TF x przebieg)',
      rows_per_run: '179 tokenow x 4 TF = 716',
      views_added: [PLAN_VIEW],
      views_unchanged: Object.keys(VIEWS),
      weights: PLAN_WEIGHTS,
      rr_min: PLAN_RR_MIN,
      block_cap: PLAN_BLOCK_CAP,
      score_formula: '100 * (0.35*proximity + 0.30*rr_quality + 0.20*confluence + 0.15*regime_fit), '
        + 'NO_PLAN na blizszej stronie => min(score, 40)',
      levels: 'wylacznie Ichimoku + struktura (zero ATR w poziomach); '
        + 'ATR tylko jako jednostka miary d_*_atr i ostrzezenie "szeroki SL"',
    },
    note: 'schema 1.3 (29.11.2026): doszedl blok plans[] — plan dwustronny dla '
      + 'KAZDEGO tokenu i TF (bez bramki sygnalu) + plan_summary + plan_view. '
      + 'schema 1.2 (29.11.2026): signals[] nosi teraz wszystkie pola silnika '
      + 'z latest.json (m.in. multi_tf_score — baza score_final, kontekst '
      + 'dywergencji RSI, swiezosc kontaktu z linia, konfluencja multi-TF, ts). '
      + 'Pola z 1.1 zostaja bez zmian (aliasy + nowe nazwy obok siebie).',
    score_final_formula: 'round(multi_tf_score * tf_weight, 2) - (15 jesli regime_contra)',
    sidecar: {
      path: JSON_PATH,
      available: !!(sidecar && !sidecar.error),
      error: sidecar ? sidecar.error : null,
      fields: ['token_dir', 'hip3', 'div_source'],
    },
  }
}

/**
 * Pelny snapshot. Brak bazy / brak tabel = puste tablice + null + missing_reason.
 */
function buildSnapshot() {
  const generated_at = iso(nowMs())
  const sidecar = readEngineSidecar()

  if (!fs.existsSync(DB_PATH)) {
    return {
      schema_version: SCHEMA_VERSION,
      contract: buildContract(sidecar),
      source: SOURCE,
      generated_at,
      db_path: DB_PATH,
      last_run: null,
      summary: {
        active_signals: 0,
        confluence_tokens: 0,
        confluence_rows: 0,
        confluence_tokens_runs: null,
        by_tf: Object.fromEntries(TFS.map((t) => [t, 0])),
        by_rsi_type: Object.fromEntries(RSI_TYPES.map((t) => [t, 0])),
        total_signals_detected: null,
        tokens_scanned: null,
        errors_count: null,
      },
      rows: [],
      signal_rows: [],
      views: { default: DEFAULT_VIEW, views: VIEWS },
      plans: [],
      plan_summary: buildPlanSummary([]),
      plan_view: buildPlanView(),
      plan_missing_reason: `brak bazy ${DB_PATH}`,
      regime: null,
      breadth_pct: null,
      confluence: [],
      signals: [],
      missing_reason: `brak bazy ${DB_PATH}`,
    }
  }

  if (!hasTable('signals')) {
    return {
      schema_version: SCHEMA_VERSION,
      contract: buildContract(sidecar),
      source: SOURCE,
      generated_at,
      db_path: DB_PATH,
      last_run: null,
      summary: {
        active_signals: 0,
        confluence_tokens: 0,
        confluence_rows: 0,
        confluence_tokens_runs: null,
        by_tf: Object.fromEntries(TFS.map((t) => [t, 0])),
        by_rsi_type: Object.fromEntries(RSI_TYPES.map((t) => [t, 0])),
        total_signals_detected: null,
        tokens_scanned: null,
        errors_count: null,
      },
      rows: [],
      signal_rows: [],
      views: { default: DEFAULT_VIEW, views: VIEWS },
      plans: [],
      plan_summary: buildPlanSummary([]),
      plan_view: buildPlanView(),
      plan_missing_reason: `brak tabeli signals w ${DB_PATH}`,
      regime: null,
      breadth_pct: null,
      confluence: [],
      signals: [],
      missing_reason: `brak tabeli signals w ${DB_PATH}`,
    }
  }

  const { run, error: runErr } = readLastRun()
  const runId = latestRunId()
  const { rows: signals, error: sigErr } = readSignals(runId, sidecar)
  const hasConf = hasTable('confluence')
  const { rows: confluence, error: confErr } = hasConf
    ? readConfluence(runId)
    : { rows: [], error: null }
  // dokladne liczniki z bazy (niezalezne od LIMIT 200 na wierszach tabeli)
  const confCounts = hasConf && !confErr ? countConfluence(runId) : null
  // OPCJA C: warstwa planu (wszystkie tokeny x TF) z tabeli plan_log
  const { rows: plans, error: planErr } = readPlans(runId)

  const missing_reason = sigErr
    ? `odczyt signals: ${sigErr}`
    : (confErr ? `odczyt confluence: ${confErr}` : (runErr ? `odczyt runs: ${runErr}` : null))

  return {
    schema_version: SCHEMA_VERSION,
    contract: buildContract(sidecar),
    source: SOURCE,
    generated_at,
    db_path: DB_PATH,
    last_run: run,
    summary: buildSummary(signals, confluence, run, confCounts),
    rows: buildRows(signals, confluence),
    // SPEC B/C: wiersze per SYGNAL (token, TF, kierunek) — to one nosza plan
    // i widok; `rows` (grupowane po token+kierunek) zostaja dla zgodnosci.
    signal_rows: buildSignalRows(signals),
    views: { default: DEFAULT_VIEW, views: VIEWS },
    // OPCJA C (schema 1.3): plan dla WSZYSTKICH tokenow, sort po plan_score.
    // `views` (TRADING/KONTEKST) zostaje bez zmian — PLAN to osobna warstwa.
    plans,
    plan_summary: buildPlanSummary(plans),
    plan_view: buildPlanView(),
    plan_missing_reason: planErr || null,
    regime: (signals.find((x) => x.regime) || {}).regime || null,
    breadth_pct: (signals.find((x) => x.breadth_pct != null) || {}).breadth_pct ?? null,
    confluence,
    signals,
    missing_reason,
  }
}

/**
 * Wiersze per SYGNAL (token · TF · kierunek) — nosnik planu dwustronnego (SPEC B)
 * i widoku TRADING/KONTEKST (SPEC C). Sortowane po `score_final` (to widzi trader),
 * z fallbackiem na `multi_tf_score` dla starszych przebiegow bez tej kolumny.
 * Nie filtruje NICZEGO poza `status` — bramka rezimu tylko etykietuje.
 */
function buildSignalRows(signals) {
  const out = signals
    .filter((s) => !s.status || s.status === 'ACTIVE')
    .map((s) => ({ ...s, view: s.view || viewOf(s.tf) }))
  out.sort((a, b) => {
    const sa = a.score_final != null ? a.score_final : (a.signal_score ?? -1)
    const sb = b.score_final != null ? b.score_final : (b.signal_score ?? -1)
    return sb - sa || String(a.token).localeCompare(String(b.token))
  })
  return out
}

/**
 * Zgrupowane po token+kierunek wiersze dla UI (multi-TF):
 * token · kierunek · tf-y · magnes1 (tenkan) · magnes2 (kijun) · rsi · score.
 * Wyprowadzamy z `signals` (per-TF) + `confluence` (target_tenkan/target_kijun).
 */
function buildRows(signals, confluence) {
  const byKey = new Map()
  // wiersze UI = tylko aktywne sygnaly (EXPIRED nie trafia do tabeli)
  for (const s of signals.filter((x) => !x.status || x.status === 'ACTIVE')) {
    const key = `${s.token}|${s.direction}`
    let r = byKey.get(key)
    if (!r) {
      r = {
        token: s.token,
        direction: s.direction,
        tfs: [],
        magnet1_tenkan: null,
        magnet2_kijun: null,
        close_price: s.close_price,
        rsi_val: null,
        rsi_signal_type: null,
        score: null,
        confluence_score: null,
        div_score: null,
        has_divergence: false,
      }
      byKey.set(key, r)
    }
    if (s.tf && !r.tfs.includes(s.tf)) r.tfs.push(s.tf)
    if (s.tenkan != null && r.magnet1_tenkan == null) r.magnet1_tenkan = s.tenkan
    if (s.kijun != null && r.magnet2_kijun == null) r.magnet2_kijun = s.kijun
    if (s.close_price != null) r.close_price = s.close_price
    if (s.rsi_val != null) r.rsi_val = s.rsi_val
    if (s.rsi_signal_type) r.rsi_signal_type = s.rsi_signal_type
    if (s.div_score != null && (r.div_score == null || s.div_score > r.div_score)) r.div_score = s.div_score
    if (s.signal_score != null && (r.score == null || s.signal_score > r.score)) r.score = s.signal_score
  }
  // konfluencja: tf-y, target_tenkan/target_kijun (magnesy), score konfluencji
  for (const c of confluence) {
    const key = `${c.token}|${c.direction}`
    let r = byKey.get(key)
    if (!r) {
      r = {
        token: c.token,
        direction: c.direction,
        tfs: [],
        magnet1_tenkan: null,
        magnet2_kijun: null,
        close_price: c.close_price,
        rsi_val: null,
        rsi_signal_type: null,
        score: null,
        confluence_score: null,
        div_score: null,
        has_divergence: false,
      }
      byKey.set(key, r)
    }
    for (const tf of c.tfs || []) if (!r.tfs.includes(tf)) r.tfs.push(tf)
    if (c.target_tenkan != null) r.magnet1_tenkan = c.target_tenkan
    if (c.target_kijun != null) r.magnet2_kijun = c.target_kijun
    if (c.close_price != null) r.close_price = c.close_price
    if (c.max_signal_score != null && (r.score == null || c.max_signal_score > r.score)) r.score = c.max_signal_score
    if (c.confluence_score != null && (r.confluence_score == null || c.confluence_score > r.confluence_score)) {
      r.confluence_score = c.confluence_score
    }
    if (c.has_divergence) r.has_divergence = true
  }

  const out = [...byKey.values()]
  for (const r of out) {
    if (r.confluence_score == null) r.confluence_score = null
    const order = { '1w': 0, '1d': 1, '3h': 2, '1h': 3 }
    r.tfs.sort((a, b) => (order[a] ?? 9) - (order[b] ?? 9))
  }
  out.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || String(a.token).localeCompare(String(b.token)))
  return out
}


// ------------------------------------------------------------------ PLANS (1.3)
function r4(x) {
  return x == null || !isFinite(x) ? null : Math.round(x * 10000) / 10000
}

function countBy(rows, keyFn) {
  const out = {}
  for (const r of rows) {
    const k = keyFn(r)
    out[k] = (out[k] || 0) + 1
  }
  return out
}

/**
 * Wiersze planu z tabeli `plan_log` (append-only) ostatniego przebiegu.
 * Jeden wiersz = token x TF, liczony BEZ bramki sygnalu (SPEC par. 1-2).
 * Brak tabeli => pusta lista + `error` (nigdy wymyslone liczby).
 */
function readPlans(runId) {
  if (!hasTable('plan_log')) {
    return { rows: [], error: `brak tabeli plan_log (przebieg ${runId})` }
  }
  const cols = tableCols('plan_log')
  const hasRun = cols.has('run_id')
  const where = hasRun && runId != null ? 'run_id = ?' : '1=1'
  const params = hasRun && runId != null ? [runId] : []
  const { rows, error } = safeAll(
    `SELECT * FROM plan_log WHERE ${where}
      ORDER BY plan_score DESC, token ASC, tf ASC`, ...params)
  if (error) return { rows: [], error }

  const out = []
  for (const r of rows) {
    // RR bez zaokraglania do 2 miejsc — inaczej plan_score nie jest odtwarzalny
    // z API (DoD pkt 2): 0.005 na RR => 0.05 pkt na plan_score.
    const rrUp = r4(pick(r, ['rr_up']))
    const rrDn = r4(pick(r, ['rr_dn']))
    const rrBest = Math.max(rrUp == null ? -Infinity : rrUp, rrDn == null ? -Infinity : rrDn)
    const near = pick(r, ['near_side']) || null
    const nearState = near === 'UP' ? pick(r, ['plan_up_state'])
      : (near === 'DN' ? pick(r, ['plan_dn_state']) : null)
    out.push({
      token: pick(r, ['token']) || null,
      tf: pick(r, ['tf']) || null,
      view: PLAN_VIEW,
      ts_iso: pick(r, ['ts_iso']) || null,
      ts: pick(r, ['ts']) != null ? Number(pick(r, ['ts'])) : null,
      price: numOrNull(pick(r, ['price'])),
      atr: numOrNull(pick(r, ['atr'])),
      // --- poziomy (zero ATR w poziomach — SL strukturalny)
      trigger_up: numOrNull(pick(r, ['trigger_up'])),
      trigger_dn: numOrNull(pick(r, ['trigger_dn'])),
      invalidation_up: numOrNull(pick(r, ['invalidation_up'])),
      invalidation_dn: numOrNull(pick(r, ['invalidation_dn'])),
      entry_v1_up: numOrNull(pick(r, ['entry_v1_up'])),
      entry_v2_up: numOrNull(pick(r, ['entry_v2_up'])),
      entry_v1_dn: numOrNull(pick(r, ['entry_v1_dn'])),
      entry_v2_dn: numOrNull(pick(r, ['entry_v2_dn'])),
      tp1: numOrNull(pick(r, ['tp1'])),
      tp2: numOrNull(pick(r, ['tp2'])),
      tp1_up: numOrNull(pick(r, ['tp1_up'])),
      tp2_up: numOrNull(pick(r, ['tp2_up'])),
      tp1_dn: numOrNull(pick(r, ['tp1_dn'])),
      tp2_dn: numOrNull(pick(r, ['tp2_dn'])),
      // --- RR: oba warianty wejscia + najlepszy z nich
      rr_up: rrUp,
      rr_dn: rrDn,
      rr_best: isFinite(rrBest) ? rrBest : null,
      rr_v1_up: r4(pick(r, ['rr_v1_up'])),
      rr_v2_up: r4(pick(r, ['rr_v2_up'])),
      rr_v1_dn: r4(pick(r, ['rr_v1_dn'])),
      rr_v2_dn: r4(pick(r, ['rr_v2_dn'])),
      // --- odleglosci w ATR (JEDNOSTKA MIARY, nie poziom)
      d_up_atr: r4(pick(r, ['d_up_atr'])),
      d_dn_atr: r4(pick(r, ['d_dn_atr'])),
      d_near: r4(pick(r, ['d_near'])),
      near_side: near,
      // --- stany: strona + oba warianty wejscia
      plan_up_state: pick(r, ['plan_up_state']) || 'NO_PLAN',
      plan_dn_state: pick(r, ['plan_dn_state']) || 'NO_PLAN',
      plan_v1_up_state: pick(r, ['plan_v1_up_state']) || 'NO_PLAN',
      plan_v2_up_state: pick(r, ['plan_v2_up_state']) || 'NO_PLAN',
      plan_v1_dn_state: pick(r, ['plan_v1_dn_state']) || 'NO_PLAN',
      plan_v2_dn_state: pick(r, ['plan_v2_dn_state']) || 'NO_PLAN',
      plan_reason: pick(r, ['plan_reason']) || null,
      plan_up_reason: pick(r, ['plan_up_reason']) || null,
      plan_dn_reason: pick(r, ['plan_dn_reason']) || null,
      plan_tf_count: numOrNull(pick(r, ['plan_tf_count'])),
      rsi_div_kind: pick(r, ['rsi_div_kind']) || null,
      regime: pick(r, ['regime']) || null,
      // --- ranking
      plan_score: r2(pick(r, ['plan_score'])),
      plan_score_raw: r2(pick(r, ['plan_score_raw'])),
      rank_reason: pick(r, ['rank_reason']) || null,
      components: parseJsonSafe(pick(r, ['components_json'])) || {},
      labels: (() => { const l = parseJsonSafe(pick(r, ['labels_json'])); return Array.isArray(l) ? l : [] })(),
      // pole pochodne: czy wiersz przechodzi filtr "tylko wykonalne"
      actionable: !!(nearState === 'WAIT' && isFinite(rrBest) && rrBest >= PLAN_RR_MIN),
    })
  }
  return { rows: out, error: null }
}

/** Podsumowanie warstwy planu — liczby z bazy, zero wymyslonych wartosci. */
function buildPlanSummary(plans) {
  const buckets = { '0-20': 0, '20-40': 0, '40-60': 0, '60-80': 0, '80-100': 0, brak: 0 }
  for (const p of plans) {
    if (p.plan_score == null) { buckets.brak += 1; continue }
    const s = p.plan_score
    if (s < 20) buckets['0-20'] += 1
    else if (s < 40) buckets['20-40'] += 1
    else if (s < 60) buckets['40-60'] += 1
    else if (s < 80) buckets['60-80'] += 1
    else buckets['80-100'] += 1
  }
  return {
    rows: plans.length,
    tokens: new Set(plans.map((p) => p.token)).size,
    by_up_state: countBy(plans, (p) => p.plan_up_state || 'NO_PLAN'),
    by_dn_state: countBy(plans, (p) => p.plan_dn_state || 'NO_PLAN'),
    by_near_side: countBy(plans, (p) => p.near_side || 'brak'),
    by_variant: {
      v1_up: countBy(plans, (p) => p.plan_v1_up_state || 'NO_PLAN'),
      v2_up: countBy(plans, (p) => p.plan_v2_up_state || 'NO_PLAN'),
      v1_dn: countBy(plans, (p) => p.plan_v1_dn_state || 'NO_PLAN'),
      v2_dn: countBy(plans, (p) => p.plan_v2_dn_state || 'NO_PLAN'),
    },
    actionable_n: plans.filter((p) => p.actionable).length,
    with_geometry_n: plans.filter((p) => p.trigger_up != null).length,
    no_data_n: plans.filter((p) => p.price == null).length,
    score_buckets: buckets,
    weights: PLAN_WEIGHTS,
    rr_min: PLAN_RR_MIN,
    block_cap: PLAN_BLOCK_CAP,
    top: plans.slice(0, 5).map((p) => ({
      token: p.token, tf: p.tf, plan_score: p.plan_score, near_side: p.near_side,
      rr_best: p.rr_best, rank_reason: p.rank_reason,
    })),
  }
}

function buildPlanView() {
  return {
    default: PLAN_VIEW,
    sort: 'plan_score',
    columns: PLAN_COLUMNS,
    filters: {
      actionable: `rr_best >= ${PLAN_RR_MIN} && plan_*_state = WAIT`,
    },
    variants: {
      v1: 'BREAKOUT — LONG: kijun, SHORT: min(low,9)',
      v2: 'RETEST — tenkan (powrot do linii po odzyskaniu)',
      sl: 'strukturalny: LONG min(low,9), SHORT max(high,9) — zero ATR w poziomach',
    },
    views_unchanged: { TRADING: VIEWS.TRADING, KONTEKST: VIEWS.KONTEKST },
  }
}

// ------------------------------------------------------------------ cache
let CACHE = { ts: 0, data: null }
function snapshotCached(force = false) {
  const now = nowMs()
  if (!force && CACHE.data && now - CACHE.ts < CACHE_TTL_MS) {
    return { ...CACHE.data, cached: true, cache_age_s: Math.round((now - CACHE.ts) / 1000) }
  }
  const data = buildSnapshot()
  CACHE = { ts: now, data }
  return { ...data, cached: false, cache_age_s: 0 }
}

// ------------------------------------------------------------------ routes
export function setupIchimokuRsiRoutes(app) {
  app.get('/api/v1/ichimoku-rsi', (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true'
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      res.json(snapshotCached(force))
    } catch (e) {
      res.status(500).json({
        error: 'ichimoku_rsi_failed',
        message: e.message,
        source: SOURCE,
        ts: iso(nowMs()),
      })
    }
  })

  // OPCJA C: tylko warstwa planu (lekki endpoint dla widoku PLAN)
  app.get('/api/v1/ichimoku-rsi/plans', (req, res) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true'
      const snap = snapshotCached(force)
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      res.json({
        schema_version: SCHEMA_VERSION,
        source: SOURCE,
        generated_at: snap.generated_at,
        last_run: snap.last_run,
        regime: snap.regime,
        breadth_pct: snap.breadth_pct,
        plan_view: snap.plan_view,
        plan_summary: snap.plan_summary,
        plan_missing_reason: snap.plan_missing_reason,
        plans: snap.plans,
      })
    } catch (e) {
      res.status(500).json({ error: 'ichimoku_rsi_plans_failed', message: e.message, source: SOURCE })
    }
  })

  // lekki health-check: nie czyta calej bazy, tylko existence + ostatni run
  app.get('/api/v1/ichimoku-rsi/health', (req, res) => {
    try {
      const exists = fs.existsSync(DB_PATH)
      let lastRun = null
      let error = null
      if (exists) {
        try {
          lastRun = readLastRun().run
        } catch (e) { error = e.message }
      }
      const ageMin = lastRun && lastRun.ts_iso
        ? Math.round((nowMs() - Date.parse(lastRun.ts_iso)) / 60000 * 10) / 10
        : null
      res.json({
        source: SOURCE,
        ts: iso(nowMs()),
        db_path: DB_PATH,
        db_exists: exists,
        status: exists ? (lastRun ? 'ok' : 'brak danych') : 'brak danych',
        last_run: lastRun,
        age_min: ageMin,
        error,
        missing_reason: exists ? (lastRun ? null : `brak przebiegu w ${DB_PATH}`) : `brak bazy ${DB_PATH}`,
      })
    } catch (e) {
      res.status(500).json({
        error: 'ichimoku_rsi_health_failed',
        message: e.message,
        source: SOURCE,
        ts: iso(nowMs()),
      })
    }
  })
}

// do testow/selftestu: bez HTTP
export {
  buildSnapshot, snapshotCached, DB_PATH, JSON_PATH, SCHEMA_VERSION,
  FIELDS_ADDED_1_2, FIELDS_ADDED_1_3, PLAN_FIELDS, ALIASES_KEPT, readEngineSidecar,
  readPlans, buildPlanSummary, buildPlanView,
}
