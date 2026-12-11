import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * spotRoutes.js — SPOT jako OSOBNY WSZECHŚWIAT (Bybit/KuCoin spot).
 *
 * DECYZJA PM (Artem, 29 i 30.11.2026): `spot_ignition` i `spot_reversion` NIE należą
 * do HL Screenera. Mają własne API (/api/v1/spot/*) i własną aplikację (nginx `/spot/`).
 * `backend/stateRoutes.js` NIE zawiera już żadnego wpisu `spot_*` w `engines[]`.
 *
 * Źródła (tylko odczyt, `readOnly: true` — moduł NIGDY nie zapisuje):
 *   - gałąź A : <DATA_DIR>/spot_screener/spot.sqlite    ← spot_ignition.py (branch='A', SPEC-SPOT-IGNITION-v1.3)
 *   - gałąź B : <DATA_DIR>/spot_screener/spot_b.sqlite  ← spot_ignition.py (branch='B')
 *   - reversion: <DATA_DIR>/spot_screener/spot_v2.sqlite ← spot_reversion.py (SPEC-SPOT-MEAN-REVERSION-v2.0)
 *
 * Endpointy:
 *   GET /api/v1/spot            — katalog tej przestrzeni (endpoints + słowniki statusów)
 *   GET /api/v1/spot/ignition   — ostatnie sygnały gałęzi A i B + summary per gałąź
 *   GET /api/v1/spot/reversion  — sygnały mean-reversion + summary
 *   GET /api/v1/spot/stats      — WR, średni wynik, liczba sygnałów per gałąź
 *
 * ZASADY (jak w stateRoutes.js):
 *  - każde pole ma `ts` i `source`; brak danych = `null` + `missing_reason`, NIGDY "-",
 *  - statusy są zwracane DOSŁOWNIE z bazy (`status`) + znormalizowana grupa (`status_group`),
 *    bo słowniki silników są bogatsze niż PENDING/REJECTED (m.in. SKIPPED_COST, SKIPPED_LIMIT),
 *  - `pnl_net` w tych bazach jest w PROCENTACH (zmierzone: SL -8,33% + koszt 1,50% = -9,83).
 *
 * ZAKAZY: zero zapisów do baz silników, zero zmian w spot_ignition.py / spot_reversion.py
 * i ich cronach, zero przenoszenia spotu do tabeli tokenów HL.
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { DatabaseSync } from 'node:sqlite'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const HL_ROOT = process.env.HL_ROOT || path.resolve(__dirname, '..')
const SPOT_DIR = process.env.SPOT_DIR || path.join(DATA_DIR, 'spot_screener')

const SERVICE = 'hl-screener-api'
const SPACE = 'spot'
const API_VERSION = '1.0.0'
const SOURCE = `${SERVICE}/spotRoutes@${API_VERSION}`
const CACHE_TTL_MS = Number(process.env.SPOT_CACHE_TTL_MS || 30000)
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

const DB_A = path.join(SPOT_DIR, 'spot.sqlite')
const DB_B = path.join(SPOT_DIR, 'spot_b.sqlite')
const DB_V2 = path.join(SPOT_DIR, 'spot_v2.sqlite')
const PY_IGNITION = path.join(HL_ROOT, 'spot_ignition.py')
const PY_REVERSION = path.join(HL_ROOT, 'spot_reversion.py')

// Rytm cronów spotu (dokumentacyjnie — moduł NIE dotyka crontaba)
const CRON_IGNITION = '1,16,31,46 * * * *'
const CRON_REVERSION = '2,17,32,47 * * * *'
const INTERVAL_MIN = 15

// ---------------------------------------------------------------- helpers
const nowMs = () => Date.now()
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString())
const r1 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 10) / 10)
const r2 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 100) / 100)
const minAge = (ms, now) => (ms == null ? null : Math.round(((now - ms) / 60000) * 10) / 10)

/** ts w bazach spotu jest w SEKUNDACH (zmierzone 1796006761) — normalizacja na ms. */
function tsToMs(ts) {
  if (ts == null) return null
  const n = Number(ts)
  if (!isFinite(n) || n <= 0) return null
  return n > 1e12 ? n : n * 1000
}

function md5File(p) {
  try { return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex') } catch { return null }
}

function openRo(dbPath) {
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
    const row = db.prepare(sql).get(...params)
    return { row: row || null }
  } catch (e) {
    return { row: null, error: e.message }
  } finally {
    try { db && db.close() } catch {}
  }
}

// ---------------------------------------------------------------- słowniki
/**
 * Statusy spotu zwracane DOSŁOWNIE z bazy + grupa semantyczna.
 * Gałąź A/B (spot_ignition.py):  CLOSED | PENDING | REJECTED | SKIPPED_COST | SKIPPED_LIMIT
 * Reversion (spot_reversion.py): PENDING | OPEN | CLOSED | EXPIRED_UNFILLED
 */
const STATUS_VOCAB = {
  ignition: {
    PENDING: 'czeka na potwierdzenie wejścia (kolejne świece)',
    CLOSED: 'rozliczony (exit_reason: TARGET / SL / TIME_STOP)',
    REJECTED: 'odrzucony (reject_reason, np. NO_CONFIRM)',
    SKIPPED_COST: 'pominięty — spread/koszt z orderbooka powyżej progu',
    SKIPPED_LIMIT: 'pominięty — brak miejsca w limicie pozycji',
  },
  reversion: {
    PENDING: 'limit złożony, czeka na dotknięcie',
    OPEN: 'wypełniony, pozycja otwarta',
    CLOSED: 'zamknięty (exit_reason: TARGET / SL / TIME_STOP)',
    EXPIRED_UNFILLED: 'limit nie został dotknięty w TTL',
  },
  groups: {
    PENDING: 'open', OPEN: 'open',
    CLOSED: 'closed',
    REJECTED: 'rejected',
    SKIPPED_COST: 'skipped', SKIPPED_LIMIT: 'skipped',
    EXPIRED_UNFILLED: 'expired',
  },
}

function statusGroup(status) {
  if (status == null) return null
  return STATUS_VOCAB.groups[String(status)] || 'other'
}

/** Wynik pojedynczego sygnału — tylko dla rozliczonych (pnl_net != null). */
function resultOf(pnlNet) {
  if (pnlNet == null || !isFinite(Number(pnlNet))) return null
  return Number(pnlNet) > 0 ? 'WIN' : 'LOSS'
}

function engineMeta(dbPath, pyPath, cron) {
  const md5 = md5File(pyPath)
  const ex = safeGet(dbPath, 'SELECT max(ts) ts, count(*) c FROM scans')
  const lastMs = tsToMs(ex.row && ex.row.ts)
  const now = nowMs()
  return {
    py: pyPath,
    py_md5: md5,
    py_missing: md5 == null ? `brak pliku ${pyPath}` : null,
    cron,
    interval_min: INTERVAL_MIN,
    last_scan_ts: iso(lastMs),
    age_min: minAge(lastMs, now),
    scans_total: ex.row ? Number(ex.row.c) : null,
    status: lastMs == null ? 'brak danych'
      : (minAge(lastMs, now) > INTERVAL_MIN * 2 ? 'stale' : 'ok'),
  }
}

function dbCounts(dbPath) {
  const sig = safeGet(dbPath, 'SELECT count(*) c FROM signals')
  const scn = safeGet(dbPath, 'SELECT count(*) c FROM scans')
  return {
    signals: sig.row ? Number(sig.row.c) : null,
    scans: scn.row ? Number(scn.row.c) : null,
    error: sig.error || scn.error || null,
  }
}

function agg(dbPath, where = '1=1', ...params) {
  // agregaty liczone w SQL (nie w JS) — liczby muszą zgadzać się z SELECT COUNT(*)
  const q = `SELECT
      count(*) n,
      sum(CASE WHEN pnl_net IS NOT NULL THEN 1 ELSE 0 END) resolved_n,
      sum(CASE WHEN pnl_net > 0 THEN 1 ELSE 0 END) wins,
      sum(CASE WHEN pnl_net < 0 THEN 1 ELSE 0 END) losses,
      avg(pnl_net) avg_pnl,
      sum(pnl_net) sum_pnl
    FROM signals WHERE ${where}`
  const { row, error } = safeGet(dbPath, q, ...params)
  if (error || !row) return { error: error || 'brak wiersza agregatu' }
  const resolved = row.resolved_n == null ? 0 : Number(row.resolved_n)
  const wins = row.wins == null ? 0 : Number(row.wins)
  return {
    n: Number(row.n),
    resolved_n: resolved,
    wins,
    losses: row.losses == null ? 0 : Number(row.losses),
    wr_pct: resolved > 0 ? r1((wins / resolved) * 100) : null,
    avg_pnl_pct: resolved > 0 ? r2(row.avg_pnl) : null,
    sum_pnl_pct: resolved > 0 ? r2(row.sum_pnl) : null,
  }
}

function byStatus(dbPath, where = '1=1', ...params) {
  const { rows, error } = safeAll(dbPath,
    `SELECT status, count(*) c FROM signals WHERE ${where} GROUP BY 1 ORDER BY c DESC`, ...params)
  if (error) return { error }
  const out = {}
  for (const r of rows) out[r.status == null ? 'NULL' : String(r.status)] = Number(r.c)
  return out
}

function byExchange(dbPath, where = '1=1', ...params) {
  const { rows, error } = safeAll(dbPath,
    `SELECT exchange, count(*) c FROM signals WHERE ${where} GROUP BY 1 ORDER BY c DESC`, ...params)
  if (error) return { error }
  const out = {}
  for (const r of rows) out[String(r.exchange)] = Number(r.c)
  return out
}

function limitFromReq(req) {
  const raw = Number(req.query && req.query.limit)
  if (!isFinite(raw) || raw <= 0) return DEFAULT_LIMIT
  return Math.min(Math.floor(raw), MAX_LIMIT)
}

// ---------------------------------------------------------------- IGNITION
const IGNITION_SQL = `SELECT id, ts, candle_ts, exchange, symbol, pair, price,
    rvol, turnover, change_pct, top_wick_pct, sl, tp1, tp2,
    entry_price, entry_ts, status, pnl_net, exit_reason, exit_price, exit_ts,
    candles_held, realized_pnl, invested_wt, reject_reason, confirm_tries,
    rule_version, branch, spread_pct, cost_pct, sig_spread_pct, sig_cost_pct,
    sig_cost_source, cost_source
  FROM signals ORDER BY ts DESC, id DESC LIMIT ?`

function ignitionSignal(r) {
  const pnl = r.pnl_net == null ? null : Number(r.pnl_net)
  return {
    id: r.id,
    ts: iso(tsToMs(r.ts)),
    candle_ts: iso(tsToMs(r.candle_ts)),
    exchange: r.exchange,
    symbol: r.symbol,
    pair: r.pair,
    price: r.price == null ? null : Number(r.price),
    entry: r.entry_price != null ? Number(r.entry_price) : (r.price == null ? null : Number(r.price)),
    entry_source: r.entry_price != null ? 'db' : 'price',
    entry_ts: iso(tsToMs(r.entry_ts)),
    sl: r.sl == null ? null : Number(r.sl),
    tp1: r.tp1 == null ? null : Number(r.tp1),
    tp2: r.tp2 == null ? null : Number(r.tp2),
    rvol: r.rvol == null ? null : r2(r.rvol),
    turnover: r.turnover == null ? null : Math.round(Number(r.turnover)),
    change_pct: r2(r.change_pct),
    top_wick_pct: r2(r.top_wick_pct),
    status: r.status == null ? null : String(r.status),
    status_group: statusGroup(r.status),
    result: resultOf(pnl),
    result_pct: pnl == null ? null : r2(pnl),
    exit_reason: r.exit_reason || null,
    exit_price: r.exit_price == null ? null : Number(r.exit_price),
    exit_ts: iso(tsToMs(r.exit_ts)),
    candles_held: r.candles_held == null ? null : Number(r.candles_held),
    reject_reason: r.reject_reason || null,
    confirm_tries: r.confirm_tries == null ? null : Number(r.confirm_tries),
    rule_version: r.rule_version || null,
    branch: r.branch || null,
    spread_pct: r2(r.sig_spread_pct != null ? r.sig_spread_pct : r.spread_pct),
    cost_pct: r2(r.sig_cost_pct != null ? r.sig_cost_pct : r.cost_pct),
    cost_source: r.sig_cost_source || r.cost_source || null,
  }
}

function ignitionBranch(name, dbPath, pyPath, limit, now) {
  const exists = fs.existsSync(dbPath)
  const base = {
    branch: name,
    db: dbPath,
    spec: 'SPEC-SPOT-IGNITION-v1.3',
    engine: engineMeta(dbPath, pyPath, CRON_IGNITION),
    counts: dbCounts(dbPath),
    summary: null,
    status_counts: null,
    exchange_counts: null,
    signals: [],
    missing_reason: null,
  }
  if (!exists) {
    base.missing_reason = `brak bazy ${dbPath}`
    base.engine.status = 'brak danych'
    return base
  }
  const since24h = Math.floor((now - 86400000) / 1000)
  base.status_counts = byStatus(dbPath)
  base.exchange_counts = byExchange(dbPath)
  const a = agg(dbPath)
  const last = safeGet(dbPath, 'SELECT max(ts) ts FROM signals')
  const lastMs = tsToMs(last.row && last.row.ts)
  const n24 = safeGet(dbPath, 'SELECT count(*) c FROM signals WHERE ts > ?', since24h)
  const openN = safeGet(dbPath,
    "SELECT count(*) c FROM signals WHERE status IN ('PENDING','OPEN')")
  base.summary = {
    n: a.n != null ? a.n : base.counts.signals,
    n_24h: n24.row ? Number(n24.row.c) : null,
    open: openN.row ? Number(openN.row.c) : 0,
    resolved: a.resolved_n != null ? a.resolved_n : null,
    wins: a.wins != null ? a.wins : null,
    losses: a.losses != null ? a.losses : null,
    wr_pct: a.wr_pct != null ? a.wr_pct : null,
    avg_pnl_pct: a.avg_pnl_pct != null ? a.avg_pnl_pct : null,
    sum_pnl_pct: a.sum_pnl_pct != null ? a.sum_pnl_pct : null,
    last_signal_ts: iso(lastMs),
    last_signal_age_min: minAge(lastMs, now),
    done_pct: null,
  }
  if (base.summary.n && base.counts.signals && base.summary.resolved != null) {
    base.summary.done_pct = r1((base.summary.resolved / base.counts.signals) * 100)
  }
  const { rows, error } = safeAll(dbPath, IGNITION_SQL, limit)
  if (error) base.missing_reason = `odczyt signals: ${error}`
  base.signals = rows.map(ignitionSignal)
  base.signals_returned = base.signals.length
  base.signals_limit = limit
  return base
}

function buildIgnition(req) {
  const now = nowMs()
  const limit = limitFromReq(req)
  const a = ignitionBranch('A', DB_A, PY_IGNITION, limit, now)
  const b = ignitionBranch('B', DB_B, PY_IGNITION, limit, now)
  return {
    ts: iso(now),
    source: SOURCE,
    space: SPACE,
    kind: 'ignition',
    spec: 'SPEC-SPOT-IGNITION-v1.3',
    exchanges: ['bybit', 'kucoin'],
    market: 'spot',
    branches: { A: a, B: b },
    summary: { A: a.summary, B: b.summary },
    status_vocab: STATUS_VOCAB.ignition,
    note: 'pnl_net w bazach spotu jest w PROCENTACH; SL -8,33% + koszt 1,50% = -9,83%.',
  }
}

// ---------------------------------------------------------------- REVERSION
const REVERSION_SQL = `SELECT id, ts, candle_ts, exchange, symbol, pair, price,
    z_score, rsi14, rvol, turnover_24h, spread_pct, atr14,
    limit_price, sl_price, tp_price, status, ttl_candles_left,
    entry_price, entry_ts, entry_candle_ts, exit_price, exit_ts, exit_reason,
    pnl_gross, pnl_net, candles_held, note
  FROM signals ORDER BY ts DESC, id DESC LIMIT ?`

function reversionSignal(r) {
  const pnl = r.pnl_net == null ? null : Number(r.pnl_net)
  const filled = r.entry_price != null
  let result = resultOf(pnl)
  if (result == null && r.status === 'CLOSED' && r.exit_reason === 'TARGET') result = 'WIN'
  return {
    id: r.id,
    ts: iso(tsToMs(r.ts)),
    candle_ts: iso(tsToMs(r.candle_ts)),
    exchange: r.exchange,
    symbol: r.symbol,
    pair: r.pair,
    price: r.price == null ? null : Number(r.price),
    limit: r.limit_price == null ? null : Number(r.limit_price),
    sl: r.sl_price == null ? null : Number(r.sl_price),
    tp: r.tp_price == null ? null : Number(r.tp_price),
    z_score: r2(r.z_score),
    rsi14: r2(r.rsi14),
    rvol: r2(r.rvol),
    turnover_24h: r.turnover_24h == null ? null : Math.round(Number(r.turnover_24h)),
    spread_pct: r2(r.spread_pct),
    atr14: r.atr14 == null ? null : r.atr14,
    status: r.status == null ? null : String(r.status),
    status_group: statusGroup(r.status),
    filled: filled,
    entry: r.entry_price == null ? null : Number(r.entry_price),
    entry_ts: iso(tsToMs(r.entry_ts)),
    exit_price: r.exit_price == null ? null : Number(r.exit_price),
    exit_ts: iso(tsToMs(r.exit_ts)),
    exit_reason: r.exit_reason || null,
    result,
    result_pct: pnl == null ? null : r2(pnl),
    gross_pct: r2(r.pnl_gross),
    candles_held: r.candles_held == null ? null : Number(r.candles_held),
    ttl_candles_left: r.ttl_candles_left == null ? null : Number(r.ttl_candles_left),
    note: r.note ? String(r.note).slice(0, 200) : null,
  }
}

function buildReversion(req) {
  const now = nowMs()
  const limit = limitFromReq(req)
  const exists = fs.existsSync(DB_V2)
  const out = {
    ts: iso(now),
    source: SOURCE,
    space: SPACE,
    kind: 'reversion',
    spec: 'SPEC-SPOT-MEAN-REVERSION-v2.0',
    db: DB_V2,
    exchanges: ['bybit', 'kucoin'],
    market: 'spot',
    engine: engineMeta(DB_V2, PY_REVERSION, CRON_REVERSION),
    counts: exists ? dbCounts(DB_V2) : { signals: null, scans: null, error: `brak bazy ${DB_V2}` },
    summary: null,
    status_counts: null,
    exit_reason_counts: null,
    exchange_counts: null,
    signals: [],
    signals_returned: 0,
    signals_limit: limit,
    status_vocab: STATUS_VOCAB.reversion,
    missing_reason: exists ? null : `brak bazy ${DB_V2}`,
  }
  if (!exists) {
    out.engine.status = 'brak danych'
    return out
  }
  out.status_counts = byStatus(DB_V2)
  out.exchange_counts = byExchange(DB_V2)
  const er = safeAll(DB_V2, 'SELECT exit_reason, count(*) c FROM signals GROUP BY 1 ORDER BY c DESC')
  out.exit_reason_counts = {}
  for (const r of er.rows) out.exit_reason_counts[r.exit_reason == null ? 'NULL' : String(r.exit_reason)] = Number(r.c)

  const a = agg(DB_V2)
  const filled = safeGet(DB_V2, 'SELECT count(*) c FROM signals WHERE entry_price IS NOT NULL')
  const expired = safeGet(DB_V2, "SELECT count(*) c FROM signals WHERE status = 'EXPIRED_UNFILLED'")
  const open = safeGet(DB_V2, "SELECT count(*) c FROM signals WHERE status IN ('PENDING','OPEN')")
  const last = safeGet(DB_V2, 'SELECT max(ts) ts FROM signals')
  const lastMs = tsToMs(last.row && last.row.ts)
  const since24h = Math.floor((now - 86400000) / 1000)
  const n24 = safeGet(DB_V2, 'SELECT count(*) c FROM signals WHERE ts > ?', since24h)
  out.summary = {
    n: a.n != null ? a.n : out.counts.signals,
    n_24h: n24.row ? Number(n24.row.c) : null,
    open: open.row ? Number(open.row.c) : 0,
    filled: filled.row ? Number(filled.row.c) : null,
    expired_unfilled: expired.row ? Number(expired.row.c) : null,
    resolved: a.resolved_n != null ? a.resolved_n : null,
    wins: a.wins != null ? a.wins : null,
    losses: a.losses != null ? a.losses : null,
    wr_pct: a.wr_pct != null ? a.wr_pct : null,
    avg_pnl_pct: a.avg_pnl_pct != null ? a.avg_pnl_pct : null,
    sum_pnl_pct: a.sum_pnl_pct != null ? a.sum_pnl_pct : null,
    last_signal_ts: iso(lastMs),
    last_signal_age_min: minAge(lastMs, now),
  }
  const { rows, error } = safeAll(DB_V2, REVERSION_SQL, limit)
  if (error) out.missing_reason = `odczyt signals: ${error}`
  out.signals = rows.map(reversionSignal)
  out.signals_returned = out.signals.length
  return out
}

// ---------------------------------------------------------------- STATS
function buildStats() {
  const now = nowMs()
  const ign = buildIgnition({ query: { limit: 1 } })
  const rev = buildReversion({ query: { limit: 1 } })
  const pick = (s) => (s ? {
    n: s.n, resolved: s.resolved, wins: s.wins, losses: s.losses,
    wr_pct: s.wr_pct, avg_pnl_pct: s.avg_pnl_pct, sum_pnl_pct: s.sum_pnl_pct,
  } : null)
  const combinedIgn = (() => {
    const a = ign.branches.A.summary, b = ign.branches.B.summary
    if (!a || !b) return null
    const resolved = (a.resolved || 0) + (b.resolved || 0)
    const wins = (a.wins || 0) + (b.wins || 0)
    const sum = (a.sum_pnl_pct || 0) + (b.sum_pnl_pct || 0)
    return {
      n: (a.n || 0) + (b.n || 0),
      resolved,
      wins,
      losses: (a.losses || 0) + (b.losses || 0),
      wr_pct: resolved > 0 ? r1((wins / resolved) * 100) : null,
      avg_pnl_pct: resolved > 0 ? r2(sum / resolved) : null,
      sum_pnl_pct: resolved > 0 ? r2(sum) : null,
    }
  })()
  return {
    ts: iso(now),
    source: SOURCE,
    space: SPACE,
    kind: 'stats',
    market: 'spot',
    ignition: {
      A: pick(ign.branches.A.summary),
      B: pick(ign.branches.B.summary),
      combined: combinedIgn,
      status_counts: { A: ign.branches.A.status_counts, B: ign.branches.B.status_counts },
    },
    reversion: {
      single: pick(rev.summary),
      status_counts: rev.status_counts,
      exit_reason_counts: rev.exit_reason_counts,
    },
    db_counts: {
      spot: { db: DB_A, ...dbCounts(DB_A) },
      spot_b: { db: DB_B, ...dbCounts(DB_B) },
      spot_v2: { db: DB_V2, ...dbCounts(DB_V2) },
    },
    db_counts_total_signals:
      (dbCounts(DB_A).signals || 0) + (dbCounts(DB_B).signals || 0) + (dbCounts(DB_V2).signals || 0),
    status_vocab: STATUS_VOCAB,
  }
}

// ---------------------------------------------------------------- cache
const CACHE = new Map() // key -> { ts, data }
function cached(key, force, builder) {
  const now = nowMs()
  const hit = CACHE.get(key)
  if (!force && hit && now - hit.ts < CACHE_TTL_MS) {
    return { ...hit.data, cached: true, cache_age_s: Math.round((now - hit.ts) / 1000) }
  }
  const data = builder()
  CACHE.set(key, { ts: now, data })
  return { ...data, cached: false, cache_age_s: 0 }
}

const isForce = (req) => req.query && (req.query.force === '1' || req.query.force === 'true')

// ---------------------------------------------------------------- routes
const ENDPOINTS = [
  { method: 'GET', path: '/api/v1/spot', desc: 'katalog przestrzeni SPOT (endpoints + słowniki statusów)' },
  { method: 'GET', path: '/api/v1/spot/ignition', desc: 'gałęzie A i B: ostatnie sygnały + statusy + summary' },
  { method: 'GET', path: '/api/v1/spot/reversion', desc: 'mean-reversion: sygnały (PENDING/OPEN/CLOSED/EXPIRED_UNFILLED) + summary' },
  { method: 'GET', path: '/api/v1/spot/stats', desc: 'WR, średni wynik, liczba sygnałów per gałąź' },
]

export function setupSpotRoutes(app) {
  app.get('/api/v1/spot', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
    res.json({
      ts: iso(nowMs()),
      source: SOURCE,
      space: SPACE,
      market: 'spot',
      exchanges: ['bybit', 'kucoin'],
      spec: { ignition: 'SPEC-SPOT-IGNITION-v1.3', reversion: 'SPEC-SPOT-MEAN-REVERSION-v2.0' },
      dbs: { a: DB_A, b: DB_B, reversion: DB_V2 },
      engines: { ignition: PY_IGNITION, reversion: PY_REVERSION },
      cron: { ignition: CRON_IGNITION, reversion: CRON_REVERSION },
      endpoints: ENDPOINTS,
      status_vocab: STATUS_VOCAB,
      ui: '/spot/ (nginx :3000 → <REPO>/spot-dist)',
      note: 'Spot jest osobnym wszechświatem — /api/v1/state (HL) nie zawiera wpisów spot_*.',
    })
  })

  app.get('/api/v1/spot/ignition', (req, res) => {
    try {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      const limit = limitFromReq(req)
      res.json(cached(`ignition:${limit}`, isForce(req), () => buildIgnition(req)))
    } catch (e) {
      res.status(500).json({ error: 'spot_ignition_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })

  app.get('/api/v1/spot/reversion', (req, res) => {
    try {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      const limit = limitFromReq(req)
      res.json(cached(`reversion:${limit}`, isForce(req), () => buildReversion(req)))
    } catch (e) {
      res.status(500).json({ error: 'spot_reversion_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })

  app.get('/api/v1/spot/stats', (req, res) => {
    try {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      res.json(cached('stats', isForce(req), () => buildStats()))
    } catch (e) {
      res.status(500).json({ error: 'spot_stats_failed', message: e.message, source: SOURCE, ts: iso(nowMs()) })
    }
  })
}

// do testów (selftest / weryfikacja DoD): buildery bez HTTP
export { buildIgnition, buildReversion, buildStats, STATUS_VOCAB, DB_A, DB_B, DB_V2 }
