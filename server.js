import { loadSectors, writeUnassignedDailyReport } from './mf_sectors.mjs'
// === HL metaAndAssetCtxs: wspolny cache 60s + single-flight + retry (fix OI 2026-10-16) ===
const HL_INFO_URL = 'https://api.hyperliquid.xyz/info'
let metaCache = { ts: 0, data: null }
let metaInFlight = null
async function getMetaAndAssetCtxs({ ttl = 60000, retries = 3 } = {}) {
  if (metaCache.data && Date.now() - metaCache.ts < ttl) return metaCache.data
  if (metaInFlight) return metaInFlight
  metaInFlight = (async () => {
    let lastErr
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const r = await fetch(HL_INFO_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'metaAndAssetCtxs', matchAsset: true })
        })
        const text = await r.text()
        let d = null
        try { d = JSON.parse(text) } catch (_) {}
        if (Array.isArray(d) && d[0] && Array.isArray(d[0].universe) && Array.isArray(d[1])) {
          metaCache = { ts: Date.now(), data: d }
          return d
        }
        lastErr = new Error('OI: pusta odpowiedz metaAndAssetCtxs (status ' + r.status + ', body: ' + text.slice(0, 200) + ')')
      } catch (e) { lastErr = e }
      // R1: przy 429 dłuższa pauza (5s/15s/30s); między innymi błędami krótka (500ms*2^n)
      const was429 = lastErr && String(lastErr.message).includes("status 429")
      const pause = was429 ? [5000, 15000, 30000][attempt] || 30000 : 500 * 2 ** attempt
      await new Promise(res => setTimeout(res, pause))
    }
    // R1: po wyczerpaniu prób zwróć ostatni dobry wynik (nawet przeterminowany) zamiast błędu
    if (metaCache.data) return metaCache.data
    throw lastErr
  })().finally(() => { metaInFlight = null })
  return metaInFlight
}
import express from 'express'
import cors from 'cors'
import compression from 'compression'
import fs from 'fs'
import path from 'path'
import * as TI from 'technicalindicators'
import { WebSocket, WebSocketServer } from 'ws'
import { setupScoringRoutes } from './backend/scoringRoutes.js'
import { setupObservationsRoutes } from './backend/observationsRoutes.js'
import { setupStateRoutes } from './backend/stateRoutes.js'
import { setupScoreRoutes } from './backend/scoreRoutes.js'
import { setupDecisionsRoutes } from './backend/decisionsRoutes.js'
import { setupIchimokuRsiRoutes } from './backend/ichimokuRsiRoutes.js'
import { setupBollingerConfirmRoutes } from './backend/bollingerConfirmRoutes.js'
import { setupTriageRoutes } from './backend/triageRoutes.js'
import { setupCalibrationRoutes } from './backend/calibrationRoutes.js'
import { setupArbiterRoutes } from './backend/arbiterRoutes.js'  // ARBITER: /api/v1/reports/arbiter  // T4: raport kalibracji (read-only)  // TRIAGE jako selektor: /api/v1/triage (karta t_878218c4)
import { setupLevelsRoutes } from './backend/levelsRoutes.js'  // POZIOMY: warstwa opisowa (karta t_9d29ffc9)
// R1: kolektor snapshotow makro + trwaly status (<DATA_DIR>/update_status.json)
import { setupSnapshotRoutes, readUpdateStatus, recordUpdateAllStart, recordUpdateAllEnd, runSource, snapshotFunding, snapshotMarketCapBulk } from './backend/snapshotRoutes.js'
import { setupOiSummaryRoutes } from './backend/oiSummaryRoutes.js'
import { setupSpotRoutes } from './backend/spotRoutes.js'  // SPOT: osobny wszechswiat (karta t_b0d08565)

const WS_URL = 'wss://api.hyperliquid.xyz/ws'
let ws = null

// Spaghetti lines chart state
let spaghettiClients = new Set()
let lastAllMids = null
let spaghettiStartSnapshot = null

function setupSpaghettiWS(httpServer) {
  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/spaghetti-ws') {
      const clientWs = new WebSocketServer({ noServer: true })
      clientWs.handleUpgrade(req, socket, head, (ws) => {
        spaghettiClients.add(ws)
        console.log('[SPAGHETTI] Client connected. Total:', spaghettiClients.size)
        if (lastAllMids) {
          ws.send(JSON.stringify(lastAllMids))
        }
        ws.on('close', () => {
          spaghettiClients.delete(ws)
          console.log('[SPAGHETTI] Client disconnected. Total:', spaghettiClients.size)
        })
      })
    } else {
      socket.destroy()
    }
  })
}

import { fileURLToPath } from 'url'
import { spawn } from 'child_process'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const app = express()
let reportStatus = {}
const DIST_DIR = path.join(__dirname, 'dist')

// Pre-built sources cache
let sourcesCache = null

app.use(cors())
// gzip (perf 30.11.2026): wcześniej serwer nie kompresował w ogóle
app.use(compression({ threshold: 1024 }))
// HEAD nie ma ciała, więc `compression` nie ustawia Content-Encoding — a HEAD ma
// opisywać odpowiedź GET (która jest gzipowana). Lustro nagłówków dla HEAD:
app.use((req, res, next) => {
  if (req.method !== 'HEAD') return next()
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next()
  const _writeHead = res.writeHead.bind(res)
  res.writeHead = function (status, ...rest) {
    try {
      const ct = String(res.getHeader('Content-Type') || '')
      const cl = Number(res.getHeader('Content-Length') || 0)
      if (!res.getHeader('Content-Encoding') && cl > 1024 && /json|text|javascript|xml|svg/.test(ct)) {
        res.setHeader('Content-Encoding', 'gzip')
        res.setHeader('Vary', 'Accept-Encoding')
        res.removeHeader('Content-Length') // długość po gzipie nieznana bez liczenia ciała
      }
    } catch { /* nagłówki już wysłane */ }
    return _writeHead(status, ...rest)
  }
  next()
})
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.header('Access-Control-Allow-Headers', 'Content-Type')
  next()
})
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf } }))

const PORT = process.env.PORT || 54450
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data')
// ROOT_DIR: katalog bazowy aplikacji (produkcja: <REPO>, lokalnie: repo)
const ROOT_DIR = process.env.ROOT_DIR || __dirname

// ─── OI SUMMARY (perf 30.11.2026) ──────────────────────────────────────────
// /oi-all: 95,8 MB / ~13 s  →  /api/v1/oi/summary ~20 KB / <300 ms (cache 60 s)
const oiSummary = setupOiSummaryRoutes(app, { dataDir: DATA_DIR })
setupSpotRoutes(app)  // SPOT: /api/v1/spot/* — osobne API, osobne bazy (spot_screener/*.sqlite)

// ─── MIGAWKI precompute (cron */5): /money-flow i /metrics-bulk ────────────
const SNAP_DIR = path.join(DATA_DIR, 'cache')
const SNAP_FRESH_MS = 10 * 60 * 1000
function readSnapshot(name) {
  try {
    const f = path.join(SNAP_DIR, name)
    const st = fs.statSync(f)
    if (Date.now() - st.mtimeMs > SNAP_FRESH_MS) return null
    return JSON.parse(fs.readFileSync(f, 'utf-8'))
  } catch { return null }
}

// GEX History scraper — persists daily net GEX snapshots for the frontend chart
const GEX_HISTORY_DIR = process.env.GEX_HISTORY_DIR || path.join(DATA_DIR, 'gex_history')

// Ensure directory exists
if (!fs.existsSync(GEX_HISTORY_DIR)) {
  try { fs.mkdirSync(GEX_HISTORY_DIR, { recursive: true }) } catch(e) { console.error('[GEX] mkdir failed:', e.message) }
}

// Save GEX snapshot to history file
async function saveGexSnapshot(asset, data) {
  try {
    const date = new Date().toISOString().split('T')[0] // YYYY-MM-DD
    const filePath = path.join(GEX_HISTORY_DIR, `${date}.json`)
    let history = {}
    if (fs.existsSync(filePath)) {
      try { history = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch(e) {}
    }
    // [t_e29ce620] Nie nadpisuj dziennej historii zapisanej przez gex_live_job.py
    // (Deribit live, pełna precyzja). Ten scraper to martwa integracja CryptoGamma
    // (HTTP 401) — gdyby kiedykolwiek wróciła, jej dane są gorsze (proxy, nie GEX).
    const prev = history[asset.toLowerCase()]
    if (prev && prev.source === 'Deribit (live)') {
      console.log('[GEX] Skip', asset, '- dzienna historia juz z gex_live_job.py (Deribit live)')
      return
    }
    history[asset.toLowerCase()] = {
      date,
      netGamma: data.netGamma ?? null,
      bias: data.bias ?? null,
      callGamma: data.callGamma ?? null,
      putGamma: data.putGamma ?? null,
      callWeighted: data.callWeighted ?? null,
      putCallRatio: data.putCallRatio ?? null,
      currentPrice: data.currentPrice ?? null,
      support: data.support ?? null,
      resistance: data.resistance ?? null,
      impliedVol: data.impliedVol ?? null,
      volPremium: data.volPremium ?? null,
      squeezeRisk: data.squeezeRisk ?? null,
      timestamp: data.timestamp || new Date().toISOString()
    }
    fs.writeFileSync(filePath, JSON.stringify(history, null, 2))
    console.log('[GEX] Saved', asset, 'snapshot for', date)
  } catch(e) {
    console.error('[GEX] Save error:', e.message)
  }
}

// Scrape GEX from CryptoGamma and save to history
async function scrapeGexHistory() {
  try {
    for (const asset of ['BTC', 'ETH']) {
      const r = await fetch('https://cryptogamma.io/api/public/snapshot/?asset=' + asset, {
        headers: { 'User-Agent': 'Screener-Classic/1.0' },
        redirect: 'follow',
      })
      if (r.ok) {
        const raw = await r.json()
        const m = raw.metrics || {}
        const sl = raw.squeezeLevels || {}
        const vd = raw.volatilityData || {}
        const rm = raw.riskMetrics || {}
        const normalized = {
          netGamma: m.netGamma ?? null,
          bias: m.bias ?? null,
          callGamma: m.callGamma ?? null,
          putGamma: m.putGamma ?? null,
          callWeighted: m.callWeighted ?? null,
          putCallRatio: m.putCallRatio ?? null,
          currentPrice: sl.currentPrice ?? null,
          support: sl.support ?? null,
          resistance: sl.resistance ?? null,
          impliedVol: vd.impliedVol ?? null,
          volPremium: vd.volPremium ?? null,
          squeezeRisk: rm.squeezeRisk ?? null,
          timestamp: raw.generatedAt || new Date().toISOString(),
        }
        await saveGexSnapshot(asset, normalized)
      } else {
        console.error('[GEX] CryptoGamma upstream error for', asset, ':', r.status)
      }
    }
  } catch (e) {
    console.error('[GEX] Scrape error:', e.message)
  }
}

// === UNIFIED CACHE SYSTEM ===
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache')
const CACHE_TTL = {
  price: 60000,        // 1 min for live prices
  metrics: 900000,     // 15 min for metrics
  oi: 900000,        // 15 min for OI
  dominance: 3600000,  // 1 hour for dominance
  sessions: 86400000   // 24 hours for sessions
}

// Ensure cache dir exists
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
}

// Memory cache for ultra-fast access
const memoryCache = {}

// Delistowane tokeny na HyperLiquid (nieaktywne - nie można ich trade'ować)
// v3.21: Rozszerzony do 55 tokenów - synchronizowany z HL API przy starcie i przy Update All
const DELISTED_TOKENS = new Set() // v4: hardkod usunięty; universe = <DATA_DIR>/universe.json (HL meta, isDelisted=false)

// v3.21: Refresh delisted set from HL API (live data) - wywoływane przy starcie + przed Update All
let delistedLastSync = 0
async function refreshDelistedTokens() {
  try {
    const response = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'meta' })
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const meta = await response.json()
    if (!meta || !Array.isArray(meta.universe)) throw new Error('Invalid meta response')
    const apiDelisted = meta.universe.filter(t => t.isDelisted === true).map(t => t.name)
    // Update set without losing k-tokens that may not be in universe
    for (const t of apiDelisted) DELISTED_TOKENS.add(t)
    delistedLastSync = Date.now()
    console.log(`[DELISTED] Refreshed: ${DELISTED_TOKENS.size} tokens (${apiDelisted.length} from API + k-tokens)`)
  } catch (e) {
    console.log('[DELISTED] Refresh failed (using static fallback):', e.message)
  }
}
// Kick off async refresh on startup
refreshDelistedTokens()
// Periodic refresh every hour
setInterval(refreshDelistedTokens, 60 * 60 * 1000)

// === UNIVERSE: jedno źródło prawdy = aktywne perpy HL (meta.isDelisted=false), zapis do DATA_DIR/universe.json, odświeżanie 1 h ===
const UNIVERSE_FILE = path.join(DATA_DIR, 'universe.json')
// Karta t_92d2092f: metadane per token (max_leverage, min_notional, isolated)
const UNIVERSE_META_FILE = path.join(DATA_DIR, 'universe_meta.json')
let universeSet = null
try {
  const arr = JSON.parse(fs.readFileSync(UNIVERSE_FILE, 'utf-8'))
  if (Array.isArray(arr) && arr.length > 0) universeSet = new Set(arr)
} catch (e) {}
async function refreshUniverse() {
  try {
    const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'meta' }) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const meta = await r.json()
    if (!meta || !Array.isArray(meta.universe)) throw new Error('Invalid meta response')
    const active = meta.universe.filter(t => t.isDelisted !== true).map(t => t.name)
    if (active.length < 100) throw new Error('suspicious universe size ' + active.length)
    fs.writeFileSync(UNIVERSE_FILE + '.tmp', JSON.stringify(active))
    fs.renameSync(UNIVERSE_FILE + '.tmp', UNIVERSE_FILE)
    universeSet = new Set(active)
    // === METADANE PER TOKEN (karta t_92d2092f) ==========================
    // HL NIE udostepnia per-asset minNotional dla perps: floor to 10 USD
    // (dok HL: 'Order must have minimum value of $10'). Efektywne minimum
    // dla tokenu = max(10, ceil do pelnego lotu) z markPx + szDecimals —
    // to ono realnie odrzuca male zlecenia (zaokraglenie do lotu).
    let ctxs = null
    try {
      const d = await getMetaAndAssetCtxs()
      if (Array.isArray(d) && Array.isArray(d[1]) && d[1].length === meta.universe.length) ctxs = d[1]
    } catch (e) { /* ceny niedostepne => min_notional = floor 10 USD */ }
    const tokens = {}
    const rejected = []
    for (let i = 0; i < meta.universe.length; i++) {
      const t = meta.universe[i]
      const px = ctxs ? Number(ctxs[i] && (ctxs[i].markPx || ctxs[i].oraclePx || ctxs[i].midPx)) : NaN
      const sd = Number(t.szDecimals)
      let minNotional = 10
      if (Number.isFinite(px) && Number.isFinite(sd)) {
        const lot = px * Math.pow(10, -sd)
        if (lot > 0) minNotional = Math.max(10, Math.ceil(10 / lot) * lot)
      }
      const rec = {
        max_leverage: Number(t.maxLeverage) || null,
        min_notional: Number(minNotional.toFixed(6)),
        sz_decimals: Number.isFinite(sd) ? sd : null,
        only_isolated: t.onlyIsolated === true || t.marginMode === 'strictIsolated',
        margin_mode: t.marginMode || null,
        is_delisted: t.isDelisted === true,
      }
      tokens[t.name] = rec
      if (rec.is_delisted) rejected.push({ token: t.name, reason: 'delisted' })
      else if (rec.only_isolated) rejected.push({ token: t.name, reason: 'isolated_only' })
    }
    const payload = {
      generated_at: Date.now(),
      source: 'hyperliquid meta + metaAndAssetCtxs (main perp dex)',
      dex: '',
      min_order_notional_base_usd: 10,
      counts: {
        total: meta.universe.length,
        active: active.length,
        delisted: meta.universe.length - active.length,
        only_isolated: rejected.filter(r => r.reason === 'isolated_only').length,
      },
      rejected,
      tokens,
    }
    fs.writeFileSync(UNIVERSE_META_FILE + '.tmp', JSON.stringify(payload))
    fs.renameSync(UNIVERSE_META_FILE + '.tmp', UNIVERSE_META_FILE)
    console.log(`[UNIVERSE_META] ${Object.keys(tokens).length} tokenow, delisted=${payload.counts.delisted}, only_isolated=${payload.counts.only_isolated}`)
    console.log(`[UNIVERSE] Refreshed: ${active.length} active`)
  } catch (e) {
    console.log('[UNIVERSE] Refresh failed (keeping previous universe):', e.message)
  }
}
const isInUniverse = (sym) => universeSet ? universeSet.has(sym) : false
const universeList = () => [...(universeSet || [])].sort()
refreshUniverse()
setInterval(refreshUniverse, 60 * 60 * 1000)

// HL SPOT index map - token name -> HL spot index (from spotMeta universe)
// Only tokens that have SPOT market on Hyperliquid AND work with candleSnapshot
const HL_SPOT_INDEX_MAP = {
  'HYPE': 150,    // @150 - HYPE/USDC
  'TRUMP': 10,    // @10  - TRUMP/USDC
  'BERA': 80,     // @80  - BERA/USDC
  'MON': 164,     // @164 - MON/USDC
  'PUMP': 26,     // @26  - PUMP/USDC
  'PERP': 289,    // @289 - PERP/USDC
  'CAT': 126,     // @126 - CAT/USDC
  'WAGMI': 6,     // @6   - WAGMI/USDC
  'GMEOW': 11,    // @11  - GMEOW/USDC
  'NEIRO': 113,   // @113 - NEIRO/USDC
}

function getCacheFile(type, key) {
  return path.join(CACHE_DIR, `${type}-${key}.json`)
}

function readCache(type, key) {
  const cacheFile = getCacheFile(type, key)
  const memKey = `${type}:${key}`
  
  // Check memory cache first
  if (memoryCache[memKey]) {
    const age = Date.now() - memoryCache[memKey].time
    if (age < CACHE_TTL[type]) {
      return memoryCache[memKey].data
    }
  }
  
  // Check file cache
  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'))
      const age = Date.now() - cached.timestamp
      if (age < CACHE_TTL[type]) {
        memoryCache[memKey] = { data: cached.data, time: Date.now() }
        return cached.data
      }
    } catch(e) {}
  }
  return null
}

function writeCache(type, key, data) {
  const cacheFile = getCacheFile(type, key)
  const memKey = `${type}:${key}`
  
  // Update memory cache
  memoryCache[memKey] = { data, time: Date.now() }
  
  // Write to file
  try {
    const content = JSON.stringify({ data, timestamp: Date.now() })
    fs.writeFileSync(cacheFile, content)
    console.log('[CACHE] Written:', cacheFile)
  } catch(e) {
    console.log('[CACHE] Error writing:', e.message)
  }
}

// Clear old cache files (call periodically)
function cleanupCache() {
  try {
    const files = fs.readdirSync(CACHE_DIR)
    for (const file of files) {
      const filePath = path.join(CACHE_DIR, file)
      const stats = fs.statSync(filePath)
      const age = Date.now() - stats.mtimeMs
      const type = file.split('-')[0]
      const ttl = CACHE_TTL[type] || 3600000
      if (age > ttl * 2) {
        fs.unlinkSync(filePath)
      }
    }
  } catch(e) {}
}

// Cleanup every 10 minutes

// Heartbeat to system-state.json every 15 minutes
const STATE_PATH = process.env.SYSTEM_STATE_PATH || path.join(DATA_DIR, 'system-state.json');
function writeHeartbeat() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    state.dev = {
      status: "idle",
      last_heartbeat: new Date().toISOString(),
      vps_health: "ok",
      watchdog_status: "running",
      deployments: []
    };
    state.updated = new Date().toISOString();
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    console.log("[HEARTBEAT]", new Date().toISOString());
  } catch(e) {
    console.error("[HEARTBEAT ERROR]", e.message);
  }
}
setInterval(writeHeartbeat, 15 * 60 * 1000);
writeHeartbeat(); // run immediately

setInterval(cleanupCache, 600000)

// Auto-Update-All WYDZIELONE DO CRONA (karta t_878fa573, 2026-11-30).
// Przyczyna: in-process setInterval(60 min) zerowal sie przy kazdym restarcie
// `hl-server` (zmierzone 12 restartow w 9 h), wiec pelna synchronizacja historii
// (179 tokenow, ~520 s) prawie nigdy sie nie wykonywala — ostatni `last_ok`
// pochodzil sprzed restartu. Wlascicielem harmonogramu jest teraz cron:
//   43 * * * * cd <REPO> && timeout 900 /usr/bin/node <REPO>/tools/run_update_all.mjs >> /var/log/update_all.log 2>&1
// Runner wola POST /update-all i czeka na /update-all-status. Worker ponizej
// (runUpdateAllWorker + runPostProcessing) zostaje bez zmian.

// === CIRCUIT BREAKER ===
const circuitBreaker = {
  errors: {},
  broken: {},
  resetTime: 300000  // 5 min reset
}

function isCircuitOpen(source) {
  if (circuitBreaker.broken[source] && Date.now() < circuitBreaker.broken[source]) {
    return true
  }
  return false
}

function recordError(source) {
  circuitBreaker.errors[source] = (circuitBreaker.errors[source] || 0) + 1
  if (circuitBreaker.errors[source] >= 5) {
    circuitBreaker.broken[source] = Date.now() + circuitBreaker.resetTime
    circuitBreaker.errors[source] = 0
  }
}

function recordSuccess(source) {
  circuitBreaker.errors[source] = 0
}

// === UPDATE ALL WORKER (before static!) ===
let updateAllRunning = false
let updateAllStatus = { progress: 0, total: 0, updated: 0, running: false, lastRun: null }

// R1: status TRWALY. Po restarcie node `updateAllStatus` jest pusty (lastRun null),
// wiec czytamy <DATA_DIR>/update_status.json (backend/snapshotRoutes.js).
// Pola postepu (progress/total/updated) zostaja z pamieci biezacego procesu.
app.get('/update-all-status', (req, res) => {
  const { status: persisted, path: statusPath, exists } = readUpdateStatus()
  fs.mkdirSync(path.dirname(statusPath), { recursive: true })
  res.json({
    ...updateAllStatus,
    lastRun: updateAllStatus.lastRun || persisted.last_start || null,
    last_start: persisted.last_start || null,
    last_ok: persisted.last_ok || null,
    last_error: persisted.last_error || null,
    duration_s: persisted.duration_s == null ? null : persisted.duration_s,
    running: updateAllRunning || !!persisted.running,
    sources: persisted.sources,
    status_path: statusPath,
    status_exists: exists,
  })
})
app.post('/update-all', async (req, res) => {
  if (updateAllRunning) return res.json({ error: 'Already running', status: updateAllStatus })
  updateAllRunning = true
  updateAllStatus = { progress: 0, total: 0, updated: 0, running: true, lastRun: new Date().toISOString() }
  res.json({ message: 'Update started', status: updateAllStatus })
  // Worker runs in background - see full implementation below
  runUpdateAllWorker()
})

async function runUpdateAllWorker() {
  const updateAllT0 = Date.now()
  let updateAllError = null
  recordUpdateAllStart()
  try {
    // === DODAJ NA POCZĄTKU: wszystkie funkcje snapshots ===
    console.log('[UPDATE-ALL] Running additional snapshots...')
    
    // 2. OI Snapshot
    try { await runSource('oi', saveOIHistoryAll) } catch(e) { console.log('[UPDATE-ALL] OI error:', e.message) }
    
    // 3. Market Cap
    console.log('[UPDATE-ALL] Starting Market Cap...')
    // R1: sciezka per-token (saveMarketCapAll) dostaje 429 z CoinGecko i zapisuje 0 plikow
// (zmierzone 00:19: 97,9 s, count=0). Bulk /coins/markets: 3 requesty, 158 tokenow, 3,3 s.
try { await runSource('marketcap', snapshotMarketCapBulk) } catch(e) { console.log('[UPDATE-ALL] MarketCap error:', e.message) }
    console.log('[UPDATE-ALL] Market Cap done.')
    
    // 4. Orderbook
    console.log('[UPDATE-ALL] Starting Orderbook...')
    try { await runSource('orderbook', snapshotOrderbookHourly) } catch(e) { console.log('[UPDATE-ALL] Orderbook error:', e.message) }
    console.log('[UPDATE-ALL] Orderbook done.')
    
    // 6. Funding rates (pobierz z CoinGlass)
    // R1: CoinGlass v4 /api/futures/fundingRate zwraca 404 (zbadane 26.11) —
    // zrodlem fundingu jest HL fundingHistory (jak /hl-funding), zapis na dysk.
    try { await runSource('funding', snapshotFunding) } catch(e) { console.log('[UPDATE-ALL] Funding error:', e.message) }
    
    console.log('[UPDATE-ALL] Additional snapshots done.')
    
    const dataDir = path.join(process.cwd(), 'data')
    if (!fs.existsSync(dataDir)) { updateAllRunning = false; recordUpdateAllEnd({ ok: false, error: 'brak katalogu data', durationMs: Date.now() - updateAllT0 }); return }
    
    // v3.21: Refresh delisted set from HL API before running Update All
    await refreshUniverse()
    await refreshDelistedTokens()
    
    // Pobierz TYLKO tokeny HyperLiquid (te nas interesują!)
    let dirs = []
    try {
      const tokensRes = await fetch('http://localhost:' + PORT + '/tokens')
      const tokens = await tokensRes.json()
      // Filtruj tylko tokeny z danymi HL
      dirs = Array.isArray(tokens) ? tokens : []
    } catch(e) {
      dirs = fs.readdirSync(dataDir).filter(d => 
        d.length <= 10 && /^[A-Z0-9]+$/.test(d) &&
        fs.existsSync(path.join(dataDir, d, 'perp', 'hyperliquid', '1h', 'data.json'))
      )
    }
    // v3.21: Filter out delisted tokens (HL API confirmed they're not tradeable)
    dirs = dirs.filter(d => isInUniverse(d))
    updateAllStatus.total = dirs.length
    let updated = 0
    const BATCH = 10
    for (let i = 0; i < dirs.length; i += BATCH) {
      const batch = dirs.slice(i, i + BATCH)
      await Promise.all(batch.map(async (symbol) => {
        try {
          const res = await fetch('http://localhost:' + PORT + '/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbol, source: 'all' })
          })
          const result = res.ok ? await res.json() : {}
          const newRecords = Object.values(result.sources || {}).reduce((sum, s) => sum + (s.new || 0), 0)
          if (newRecords > 0) updated++
        } catch (e) {}
      }))
      updateAllStatus.progress = Math.min(i + BATCH, dirs.length)
      updateAllStatus.updated = updated
      if (i % 50 === 0) console.log('UPDATE-ALL:', updateAllStatus.progress + '/' + dirs.length)
    }
    updateAllStatus.running = false
    console.log('UPDATE-ALL DONE:', updated)
  } catch (e) {
    console.log('UPDATE-ALL ERROR:', e.message)
    updateAllError = e.message
    updateAllStatus.running = false
  }
  updateAllRunning = false
  recordUpdateAllEnd({ ok: !updateAllError, error: updateAllError, durationMs: Date.now() - updateAllT0 })

  // === POST PROCESSING: Walidacja, naprawa, agregacja 3h ===
  try {
    const postUpdateReport = await runPostProcessing()
    console.log(`[POST-UPDATE] Duplicates: ${postUpdateReport.duplicatesFixed} | OHLC fixed: ${postUpdateReport.ohlcFixed} | Anomalies: ${postUpdateReport.volumeAnomalies}`)
    if (postUpdateReport.anomalyTokens.length > 0) {
      console.log(`[POST-UPDATE] Volume anomalies: ${postUpdateReport.anomalyTokens.join(', ')}`)
    }
  } catch(e) {
    console.log('[POST-UPDATE] Error:', e.message)
  }
}

// === AGREGACJA 1h -> 3h PO TIMESTAMPIE UTC (P0, 2026-10-29) ===
// Kuby 3h wyrownane do granic UTC: 00:00, 03:00, 06:00, 09:00, 12:00, 15:00, 18:00, 21:00 UTC.
// Wczesniej agregacja szla "po indeksie" (i += 3), co przesuwalo kuby o 14h wzgledem UTC
// i powodowalo niezgodnosc RSI3H/Ichimoku z wykresem (zgłoszenie Artema P0.3).
// Zwraca: [ts, open, high, low, close, volume, forming] — ts = poczatek kubla UTC.
// 7. element: forming = 1 gdy kubel jest jeszcze otwarty (ts + 3h > now), 0 gdy zamkniety.
// P0 (2026-10-29, D2): flaga forming jest GENEROWANA — pliki 3h musza odrozniac
// niedomkniety kubel od zamknietego (wymog karty: "forming bar moze zostac, ale
// musi byc oznaczony / oroznialny").
function aggregate1hTo3hByTimestamp(candles, opts = {}) {
  const THREE_H_MS = 3 * 3600 * 1000
  const dropForming = opts.dropForming === true
  const nowMs = opts.nowMs || Date.now()
  const buckets = new Map()
  for (const c of candles) {
    const ts = Number(c[0])
    if (!Number.isFinite(ts)) continue
    const bucketTs = Math.floor(ts / THREE_H_MS) * THREE_H_MS
    const o = parseFloat(c[1]), h = parseFloat(c[2]), l = parseFloat(c[3]), cl = parseFloat(c[4]), v = parseFloat(c[5])
    if (bucketTs === undefined) continue
    // P0 (2026-10-29): niedomkniety kubel 3h (ts + 3h > now) to swieca "forming".
    // Nie wolno go wliczac do RSI/Ichimoku — daje ~0-5 pkt bledu vs wykres.
    const srcForming = c.length > 6 && c[6] !== undefined && c[6] !== null ? Number(c[6]) === 1 : false
    const cur = buckets.get(bucketTs)
    if (!cur) {
      buckets.set(bucketTs, { ts: bucketTs, o, h, l, c: cl, v: Number.isFinite(v) ? v : 0, n: 1, lastTs: ts, unconfirmed: srcForming })
    } else {
      if (Number.isFinite(h) && h > cur.h) cur.h = h
      if (Number.isFinite(l) && l < cur.l) cur.l = l
      // close z ostatniej swiecy w kublu (porzadek po ts)
      if (ts >= cur.lastTs) {
        cur.c = cl
        cur.lastTs = ts
        cur.unconfirmed = srcForming
      }
      if (Number.isFinite(v)) cur.v += v
      cur.n++
    }
  }
  const out = Array.from(buckets.values())
    .sort((a, b) => a.ts - b.ts)
    // forming = 1 gdy kubel jest jeszcze otwarty ALBO zbudowany z nieutwierdzonej
    // (forming) swiecy 1h — close takiego kubla to migawka, nie koncowa cena.
    .map(b => [b.ts, b.o, b.h, b.l, b.c, b.v, ((b.ts + THREE_H_MS) > nowMs || b.unconfirmed) ? 1 : 0])
  // dropForming: wytnij NIEZAMKNIETE kubeły (otwarte lub zbudowane z migawki 1h).
  // Karta (D2/D4): historia / Ichimoku / RSI liczone sa wylacznie na zamknietych.
  if (dropForming) return out.filter(c => c[6] !== 1)
  return out
}

// === POST PROCESSING: Deduplikacja, sort, walidacja OHLC, agregacja 3h ===
async function runPostProcessing() {
  const postUpdateReport = { duplicatesFixed: 0, ohlcFixed: 0, volumeAnomalies: 0, anomalyTokens: [] }
  const DATA_DIR = path.join(process.cwd(), 'data')
  const TFS_VALIDATE = ['15m', '1h', '1d']

  if (!fs.existsSync(DATA_DIR)) return postUpdateReport

  // Lista tokenow z danymi HL
  const tokens = fs.readdirSync(DATA_DIR).filter(d => {
    if (!fs.statSync(path.join(DATA_DIR, d)).isDirectory()) return false
    return fs.existsSync(path.join(DATA_DIR, d, 'perp', 'hyperliquid', '1h', 'data.json'))
  })

  for (const token of tokens) {
    // === Walidacja i naprawa 15m/1h/1d ===
    for (const tf of TFS_VALIDATE) {
      const filePath = path.join(DATA_DIR, token, 'perp', 'hyperliquid', tf, 'data.json')
      if (!fs.existsSync(filePath)) continue

      let raw
      try { raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) } catch { continue }
      if (!Array.isArray(raw) || raw.length === 0) continue

      // Deduplikacja (P0 2026-10-29): trzymaj wersje z NAJWYZSZYM wolumenem.
      // Wczesniej trzymano pierwszy wpis -> mogla zostac migawka swiecy z poczatku okresu.
      const bestByTs = new Map()
      for (const c of raw) {
        const ts = Number(c[0])
        const prev = bestByTs.get(ts)
        if (!prev) { bestByTs.set(ts, c); continue }
        const prevVol = parseFloat(prev[5]) || 0
        const curVol = parseFloat(c[5]) || 0
        if (curVol > prevVol) bestByTs.set(ts, c)
      }
      const deduped = Array.from(bestByTs.values())

      // Sortowanie
      deduped.sort((a, b) => a[0] - b[0])

      // Naprawa OHLC
      // P0 (2026-10-29, D2): zachowaj/przelicz flage FORMING (7. element).
      // Wczesniej `cleaned` zawieral tylko 6 elementow -> flaga forming znikala
      // po kazdym post-processingu i konsument nie mogl oroznic swiecy w trakcie.
      const TF_MS_FLAG = { '15m': 900000, '1h': 3600000, '1d': 86400000 }
      const tfMsFlag = TF_MS_FLAG[tf] || 3600000
      const nowFlag = Date.now()
      const cleaned = deduped.map(c => {
        const o = parseFloat(c[1]), h = parseFloat(c[2]), l = parseFloat(c[3])
        const cv = parseFloat(c[4]), v = parseFloat(c[5])
        const maxV = Math.max(o, h, l, cv)
        const minV = Math.min(o, h, l, cv)
        const forming = (Number(c[0]) + tfMsFlag) > nowFlag ? 1 : 0
        return [c[0], o, Math.max(h, maxV), Math.min(l, minV), cv, v, forming]
      })

      // Porownujemy `cleaned` (z flaga forming), nie `deduped` — inaczej dodanie
      // 7. elementu nie wykrywalo zmiany i flaga nigdy nie byla zapisywana.
      const changed = cleaned.length !== raw.length ||
        cleaned.some((c, i) => JSON.stringify(c) !== JSON.stringify(raw[i]))

      if (changed) {
        // Zapis atomowy (karta t_5887397e): tmp + rename. Przerwany zapis nie
        // zostawia nieczytelnego data.json, ktory rownolegle czyta kolektor.
        const tmpPath = filePath + '.tmp'
        fs.writeFileSync(tmpPath, JSON.stringify(cleaned))
        fs.renameSync(tmpPath, filePath)
      }
    }

    // === Agregacja 1h -> 3h dla WSZYSTKICH zrodel ===
    await aggregateAllSources1hTo3h(token)
  }
  return postUpdateReport
}

// Agregacja 1h -> 3h dla WSZYSTKICH zrodel danego tokena
async function aggregateAllSources1hTo3h(token) {
  const DATA_DIR = path.join(process.cwd(), 'data')

  // Wszystkie zrodla do agregacji
  const SOURCES = [
    ['perp', 'hyperliquid'],
    ['perp', 'binance_perp'],
    ['perp', 'bybit'],
    ['spot', 'binance'],
    ['spot', 'bybit'],
  ]

  for (const [type, srcName] of SOURCES) {
    const srcPath = path.join(DATA_DIR, token, type, srcName, '1h', 'data.json')
    const dstPath = path.join(DATA_DIR, token, type, srcName, '3h', 'data.json')

    if (!fs.existsSync(srcPath)) continue

    let src
    try { src = JSON.parse(fs.readFileSync(srcPath, 'utf-8')) } catch { continue }
    if (!Array.isArray(src) || src.length === 0) continue

    // Wczytaj istniejacy 3h
    let existing3h = []
    if (fs.existsSync(dstPath)) {
      try { existing3h = JSON.parse(fs.readFileSync(dstPath, 'utf-8')) } catch { existing3h = [] }
    }

    // P0 (2026-10-29, D2): normalizuj istniejace wpisy do 7 elementow.
    // Stare pliki 3h mialy 6 elementow (bez flagi forming) -> konsument nie mogl
    // oroznic niedomknietego kubla od zamkniatego. Domyslamy flage z timestampu:
    // ts + 3h > now => kubel wciaz otwarty.
    const nowMsAgg = Date.now()
    const normalizedExisting = existing3h.map(c => {
      const arr = Array.isArray(c) ? c.slice(0, 6) : []
      const ts = Number(arr[0])
      const forming = arr.length > 6 && arr[6] !== undefined && arr[6] !== null
        ? Number(arr[6])
        : (Number.isFinite(ts) && (ts + 3 * 3600 * 1000) > nowMsAgg ? 1 : 0)
      arr.push(forming)
      return arr
    })

    // Agreguj 1h -> 3h (P0 2026-10-29: ta sama funkcja co w /indicators -> kuby UTC)
    const aggregated = aggregate1hTo3hByTimestamp(src)
    const aggr = new Map(aggregated.map(c => [Number(c[0]), c]))

    // Scal z istniejacymi: nowe kuby nadpisuja stare (zrodlo prawdy = 1h)
    const mergedMap = new Map(normalizedExisting.map(c => [Number(c[0]), c]))
    for (const [t, candle] of aggr.entries()) {
      mergedMap.set(t, candle)
    }
    const result = Array.from(mergedMap.values()).sort((a, b) => Number(a[0]) - Number(b[0]))

    // Zapisz
    const dstDir = path.dirname(dstPath)
    if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true })
    fs.writeFileSync(dstPath, JSON.stringify(result))
  }
}

// P0 (2026-10-29, D2): przelicz pliki 3h dla wszystkich tokenow BEZ pobierania
// z sieci. Uzywane do jednorazowej migracji starych plikow 6-elementowych do
// formatu z flaga forming. Nie zmienia danych zrodlowych (1h) — tylko pliki 3h.
app.post('/reaggregate-3h', async (req, res) => {
  try {
    const DATA_DIR = path.join(process.cwd(), 'data')
    if (!fs.existsSync(DATA_DIR)) return res.json({ error: 'no data dir' })
    const tokens = fs.readdirSync(DATA_DIR).filter(d => {
      try {
        return fs.statSync(path.join(DATA_DIR, d)).isDirectory() &&
          fs.existsSync(path.join(DATA_DIR, d, 'perp', 'hyperliquid', '1h', 'data.json'))
      } catch { return false }
    })
    let done = 0
    for (const t of tokens) {
      try { await aggregateAllSources1hTo3h(t); done++ } catch {}
    }
    res.json({ ok: true, tokens: tokens.length, processed: done, at: new Date().toISOString() })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Health
app.get('/health', (req, res) => res.json({ status: 'ok', port: PORT, time: new Date().toISOString() }))

// DB HEALTH - scan for data issues

// === TRIAGE (SPEC-TRIAGE-SYGNALOW §1-§5): kontekst rynku + score_q + drill-down ===
// Czyta snapshoty generowane przez <REPO>/triage/run_triage.py (Python). Zero wysylki alertow.
const TRIAGE_DIR = process.env.TRIAGE_DIR || path.join(DATA_DIR, 'triage')
function readTriageJSON(name) {
  try { return JSON.parse(fs.readFileSync(path.join(TRIAGE_DIR, name), 'utf-8')) } catch (e) { return null }
}
function triageDrill(token) {
  const latest = readTriageJSON('latest.json')
  if (!latest) return { error: 'brak snapshotu triage (uruchom <REPO>/triage/run_triage.py)', token }
  const SYM = String(token || '').toUpperCase()
  const d = (latest.drill || {})[SYM] || Object.entries(latest.drill || {})
    .find(([k]) => k.toUpperCase() === SYM)?.[1]
  if (d) return { ...d, snapshot_utc: latest.utc, thresholds: latest.thresholds, telegram_enabled: false }
  return {
    token: SYM, side: null, tf: null, score_q: null, tier: 'brak',
    sections: {
      A: ['brak sygnalu strukturalnego na 1h/3h/4h/1d (etap < 2)'],
      B: [], C: ['context_score rynku: ' + ((latest.context || {}).score ?? '?') + '/10'],
      D: [], E: ['brak sygnalu => brak alertu (T0)']
    },
    snapshot_utc: latest.utc, thresholds: latest.thresholds, telegram_enabled: false
  }
}
app.get(['/triage/latest', '/api/triage/latest'], (req, res) => {
  const latest = readTriageJSON('latest.json')
  if (!latest) return res.status(503).json({ error: 'brak snapshotu triage' })
  res.json({
    ts: latest.ts, utc: latest.utc, thresholds: latest.thresholds,
    telegram_enabled: latest.telegram_enabled, context: latest.context,
    context_meta: latest.context_meta, counts: latest.counts,
    rows: latest.rows, alerts_dry: latest.alerts_dry, suppressed: latest.suppressed
  })
})
app.get(['/triage/drill', '/triage/drill/:token', '/api/triage/drill', '/api/triage/drill/:token'], (req, res) => {
  const token = req.params.token || req.query.token
  if (!token) return res.status(400).json({ error: 'brak tokenu' })
  try { res.json(triageDrill(token)) } catch (e) { res.status(500).json({ error: e.message }) }
})
app.get(['/triage/distribution', '/api/triage/distribution'], (req, res) => {
  const d = readTriageJSON('distribution.json')
  if (!d) return res.status(503).json({ error: 'brak rozkladu' })
  res.json(d)
})
app.get(['/triage/calibration', '/api/triage/calibration'], (req, res) => {
  const d = readTriageJSON('calibration.json')
  if (!d) return res.status(503).json({ error: 'brak kalibracji' })
  res.json(d)
})

// P3 PORTFEL — warstwa decyzyjna (faza 1: obserwacja). Zrodlo: <DATA_DIR>/portfolio/state.json
// Generowane przez <REPO>/portfolio/portfolio_guard.py (cron */15). Tylko odczyt.
const PORTFOLIO_STATE_PATH = path.join(ROOT_DIR, "data", "portfolio", "state.json");
app.get(["/api/v1/portfolio", "/portfolio"], (req, res) => {
  try {
    const st = JSON.parse(fs.readFileSync(PORTFOLIO_STATE_PATH, "utf8"));
    res.json(st);
  } catch (e) {
    res.status(503).json({ error: "brak stanu portfela: " + e.message });
  }
});

// system-state read/write
app.get("/system-state", (req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(STATE_PATH, "utf8"))); }
  catch(e) { res.status(500).json({error: e.message}); }
});
app.post("/system-state", (req, res) => {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    Object.assign(state, req.body);
    state.updated = new Date().toISOString();
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    res.json({ok: true, updated: state.updated});
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.get('/db-health', async (req, res) => {
  const { symbols, extended } = req.query
  const result = { candles: { total: 0, gaps: 0, duplicates: 0, issues: [] } }
  
  // Get token list
  const dataDir = path.join(process.cwd(), 'data')
  let tokens = []
  if (symbols) {
    tokens = symbols.split(',').map(s => s.trim().toUpperCase())
  } else {
    tokens = fs.readdirSync(dataDir).filter(f =>
      fs.statSync(path.join(dataDir, f)).isDirectory() &&
      fs.existsSync(path.join(dataDir, f, 'perp', 'hyperliquid', '1h', 'data.json'))
    )
  }
  
  // Scan each token
  for (const token of tokens.slice(0, 50)) {
    const tokenDir = path.join(dataDir, token)
    if (!fs.existsSync(tokenDir)) continue
    
    // Check each timeframe
    for (const tf of ['15m', '1h', '1d']) {
      const hlPath = path.join(tokenDir, 'perp', 'hyperliquid', tf, 'data.json')
      if (!fs.existsSync(hlPath)) continue
      
      try {
        const data = JSON.parse(fs.readFileSync(hlPath, 'utf-8'))
        const timestamps = data.map(c => c[0])
        const unique = new Set(timestamps)
        const duplicates = timestamps.length - unique.size
        const gaps = []
        
        // Find gaps (missing candles)
        if (timestamps.length > 1) {
          const sorted = [...timestamps].sort((a, b) => a - b)
          const interval = tf === '15m' ? 900000 : tf === '1h' ? 3600000 : 86400000
          for (let i = 1; i < sorted.length; i++) {
            if (sorted[i] - sorted[i-1] > interval * 1.5) {
              gaps.push({ from: sorted[i-1], to: sorted[i], diff: sorted[i] - sorted[i-1] })
            }
          }
        }
        
        if (duplicates > 0 || gaps.length > 0) {
          result.candles.issues.push({ token, tf, duplicates, gaps: gaps.length })
        }
        result.candles.total += timestamps.length
        result.candles.duplicates += duplicates
        result.candles.gaps += gaps.length
      } catch (e) {}
    }
  }
  
  res.json(result)
})

// Cron status endpoint - info o ostatnich zadaniach
app.get('/cron-status', (req, res) => {
  try {
    const results = {}
    // Kronos - wiek predykcji (plik z Maca: data_as_of_max)
    try {
      const kFile = path.join(DATA_DIR, 'kronos_predictions.json')
      const kd = JSON.parse(fs.readFileSync(kFile, 'utf8'))
      const asOfRaw = kd.data_as_of_max || kd.generated_at
      let t = asOfRaw ? new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(String(asOfRaw)) ? asOfRaw : asOfRaw + 'Z').getTime() : NaN
      if (!Number.isFinite(t)) t = fs.statSync(kFile).mtimeMs
      const ageMin = Math.round((Date.now() - t) / 60000)
      results.kronos = { dataAsOf: kd.data_as_of_max || null, generatedAt: kd.generated_at || null, ageMin, status: ageMin <= 300 ? 'fresh' : 'stale' }
    } catch (e) {
      results.kronos = { ageMin: null, status: 'stale', error: 'no predictions file' }
    }
    // WebSocket status (HL connection)
    // Spaghetti WS clients
    results.spaghetti = { clients: spaghettiClients.size }
    // Research cron - check nightly log
    try {
      const logFile = path.join(ROOT_DIR, '.cron_logs', 'nightly-research.log')
      if (fs.existsSync(logFile)) {
        const content = fs.readFileSync(logFile, 'utf8').trim()
        const lines = content.split('\n').filter(l => l.includes('SUCCESS') || l.includes('ERROR'))
        if (lines.length > 0) {
          const last = lines[lines.length - 1]
          results.nightlyResearch = { lastLine: last.slice(-100), status: last.includes('SUCCESS') ? 'OK' : 'ERROR' }
        }
      }
    } catch(e) {}
    res.json({ serverTime: new Date().toISOString(), ...results })
  } catch(e) { res.status(500).json({error: e.message}) }
})

// Kronos predictions (dla ScreenerTable)
app.get('/kronos-predictions', (req, res) => {
  // Próbuj czytać z pliku kronos_predictions.json (z Mac cron)
  try {
    const predictionsFile = path.join(DATA_DIR || '.', 'kronos_predictions.json')
    if (fs.existsSync(predictionsFile)) {
      const data = JSON.parse(fs.readFileSync(predictionsFile, 'utf8'))
      if (data.predictions) {
        return res.json({ predictions: data.predictions, data_as_of_max: data.data_as_of_max || null, generated_at: data.generated_at || null })
      }
    }
  } catch (e) {
    console.log('Kronos predictions file error:', e.message)
  }
  
  const predictions = {}
  res.json({ predictions })
})

// GEX Snapshot — multi-source fallback v2 (CryptoGlass dead → history + OI proxy)
const gexCache = new Map()
const GEX_TTL_MS = 5 * 60 * 1000

// ---------------------------------------------------------------- GEX swiezosc
// [karta t_e29ce620, audyt 2026-12-01] GEX jest cicho martwy od 2026-11-20,
// a /gex-snapshot zwracal `fallback: true` bez slowa ostrzezenia — UI malowalo
// stare dane jak zywe. Teraz KAZDA odpowiedz niesie policzona na miejscu
// swiezosc (age_hours / is_stale / last_update / stale_reason), a stale dane
// sa zawsze oznaczone. Progi: GEX_STALE_HOURS (domyslnie 6 h) albo fallback=true.
const GEX_STALE_HOURS = Number(process.env.GEX_STALE_HOURS || 6)
const GEX_LIVE_DIR = path.join(DATA_DIR, 'gex_live')

function gexFreshness(payload) {
  const ts = payload && (payload.timestamp || payload.last_update || null)
  const t = ts ? Date.parse(ts) : NaN
  const ageHours = isNaN(t) ? null : Math.round(((Date.now() - t) / 3600000) * 100) / 100
  const reasons = []
  if (payload && payload.fallback === true) {
    reasons.push(`fallback=true (zrodlo: ${payload.source || 'nieznane'}, nie zywy Deribit)`)
  }
  if (ageHours === null) reasons.push('brak timestamp w danych')
  else if (ageHours > GEX_STALE_HOURS) reasons.push(`dane starsze niz ${GEX_STALE_HOURS} h (${ageHours} h)`)
  const isStale = reasons.length > 0
  return {
    last_update: ts || null,
    age_hours: ageHours,
    is_stale: isStale,
    stale_reason: isStale ? reasons.join('; ') : null,
    stale_threshold_h: GEX_STALE_HOURS,
  }
}

// dokleja swiezosc do kopii obiektu (cache zostaje nietkniety — wiek liczy sie per request)
const withGexFreshness = (payload) => (payload ? Object.assign({}, payload, gexFreshness(payload)) : payload)

/** Status ostatniego przebiegu gex_live_job.py (<DATA_DIR>/gex_live/status.json). */
function readGexJobStatus() {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(GEX_LIVE_DIR, 'status.json'), 'utf8'))
    const lastEnd = st.last_ok || st.last_end || null
    return {
      status: st.status || null,
      last_start: st.last_start || null,
      last_end: lastEnd,
      last_error: st.last_error || null,
      duration_s: st.duration_s == null ? null : st.duration_s,
      instrumentow: st.instrumentow == null ? null : st.instrumentow,
      requests: st.requests == null ? null : st.requests,
      engine: st.engine || null,
      deadline_s: st.deadline_s == null ? null : st.deadline_s,
    }
  } catch (e) { return null }
}

function loadLatestGexFromHistory(asset) {
  try {
    if (!fs.existsSync(GEX_HISTORY_DIR)) return null
    const files = fs.readdirSync(GEX_HISTORY_DIR).filter(f => f.endsWith('.json')).sort().slice(-7)
    for (let i = files.length - 1; i >= 0; i--) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(GEX_HISTORY_DIR, files[i]), 'utf8'))
        const entry = data[asset.toLowerCase()]
        if (entry && (entry.netGamma !== 0 || entry.callGamma !== 0)) {
          return { ...entry, source: 'GexHistory', fallback: true }
        }
      } catch (e) {}
    }
    const lastFile = files[files.length - 1]
    const data = JSON.parse(fs.readFileSync(path.join(GEX_HISTORY_DIR, lastFile), 'utf8'))
    return { ...data[asset.toLowerCase()], source: 'GexHistory', fallback: true }
  } catch (e) { return null }
}

function deriveGexFromOI(oiChange, priceChange, currentPrice) {
  let bias = 'NEUTRAL'
  if (oiChange > 5 && priceChange > 2) bias = 'BULLISH'
  else if (oiChange < -5 && priceChange < -2) bias = 'BEARISH'
  else if (oiChange > 3) bias = 'BULLISH'
  else if (oiChange < -3) bias = 'BEARISH'
  const squeezeRisk = Math.abs(oiChange) > 10 ? 'HIGH LONG/Short Squeeze' : Math.abs(oiChange) > 5 ? 'Low Long Squeeze' : 'Neutral'
  return {
    netGamma: oiChange * 500,
    bias,
    callGamma: null,
    putGamma: null,
    callWeighted: oiChange > 0 ? 55 : 45,
    putCallRatio: null,
    currentPrice: currentPrice || null,
    support: null,
    resistance: null,
    impliedVol: null,
    realizedVol: null,
    volPremium: null,
    squeezeRisk,
    deltaHedging: 'Proxy',
    pinRisk: null,
    source: 'OI-Proxy',
    timestamp: new Date().toISOString(),
  }
}

app.get('/gex-snapshot', async (req, res) => {
  try {
    const asset = (req.query.asset || 'BTC').toUpperCase()
    if (!['BTC', 'ETH'].includes(asset)) {
      return res.status(400).json({ error: 'asset must be BTC or ETH' })
    }

    const cached = gexCache.get(asset)
    const now = Date.now()
    if (cached && (now - cached.ts) < GEX_TTL_MS) {
      res.set('X-Cache', 'HIT')
      // swiezosc liczona od nowa — cache nie moze "odmladzac" wieku danych
      return res.json(withGexFreshness(cached.data))
    }

    let result = null

    // GEX live (Deribit, cykl godzinowy). [t_e29ce620] Bierzemy latest.json
    // NIEZALEZNIE od wieku: stare dane Deribit z uczciwym `is_stale` sa lepsze
    // od cichego zejscia do historii/proxy. Wiek komunikuje gexFreshness().
    try {
      const lf = path.join(GEX_LIVE_DIR, 'latest.json')
      if (fs.existsSync(lf)) {
        const lv = JSON.parse(fs.readFileSync(lf, 'utf-8'))[asset]
        if (lv && lv.netGamma != null) {
          gexCache.set(asset, { data: lv, ts: now })
          const fresh = withGexFreshness(lv)
          res.set('X-Cache', fresh.is_stale ? 'LIVE-DERIBIT-STALE' : 'LIVE-DERIBIT')
          return res.json(fresh)
        }
      }
    } catch (e) {}

    // Try CryptoGamma first (likely dead, but try anyway)
    try {
      const cgRes = await fetch('https://cryptogamma.io/api/public/snapshot/?asset=' + asset, {
        headers: { 'User-Agent': 'Screener-Classic/1.0' },
        redirect: 'follow',
      })
      if (cgRes.ok) {
        const raw = await cgRes.json()
        const m = raw.metrics || {}, sl = raw.squeezeLevels || {}, vd = raw.volatilityData || {}, rm = raw.riskMetrics || {}
        result = {
          asset: raw.asset || asset,
          netGamma: m.netGamma ?? null,
          bias: m.bias ?? null,
          callGamma: m.callGamma ?? null,
          putGamma: m.putGamma ?? null,
          callWeighted: m.callWeighted ?? null,
          putCallRatio: m.putCallRatio ?? null,
          currentPrice: sl.currentPrice ?? null,
          support: sl.support ?? null,
          resistance: sl.resistance ?? null,
          breakout: sl.breakout ?? null,
          impliedVol: vd.impliedVol ?? null,
          realizedVol: vd.realizedVol ?? null,
          volPremium: vd.volPremium ?? null,
          squeezeRisk: rm.squeezeRisk ?? null,
          deltaHedging: rm.deltaHedging ?? null,
          pinRisk: rm.pinRisk ?? null,
          source: raw.source || 'CryptoGamma',
          timestamp: raw.generatedAt || new Date().toISOString(),
        }
        if (result.netGamma !== null) {
          gexCache.set(asset, { data: result, ts: now })
          res.set('X-Cache', 'MISS-CG')
          return res.json(withGexFreshness(result))
        }
      }
    } catch (e) {}

    // Fallback 1: Latest GEX history
    result = loadLatestGexFromHistory(asset)
    if (result) {
      gexCache.set(asset, { data: result, ts: now })
      res.set('X-Cache', 'MISS-HISTORY')
      return res.json(withGexFreshness(result))
    }

    // Fallback 2: OI proxy
    try {
      const metrics = await fetch('http://localhost:' + PORT + '/metrics-bulk').then(r => r.json()).catch(() => ({}))
      const sym = asset === 'BTC' ? 'BTC' : 'ETH'
      const tokenMetrics = metrics?.tokens?.[sym] || {}
      const oiChange = parseFloat(tokenMetrics?.oiChange || 0)
      const priceChange = parseFloat(tokenMetrics?.change24h || 0)
      const currentPrice = parseFloat(tokenMetrics?.currentPrice || tokenMetrics?.perp?.currentPrice || 0)
      result = deriveGexFromOI(oiChange, priceChange, currentPrice)
      result.asset = asset
      result.fallback = true // [t_e29ce620] proxy to NIE zywy GEX — musi byc widoczne
      gexCache.set(asset, { data: result, ts: now })
      res.set('X-Cache', 'MISS-OI-PROXY')
      return res.json(withGexFreshness(result))
    } catch (e) {}

    // Final fallback: neutral
    result = {
      asset,
      netGamma: 0,
      bias: 'NEUTRAL',
      callGamma: null,
      putGamma: null,
      callWeighted: 50,
      putCallRatio: null,
      currentPrice: null,
      support: null,
      resistance: null,
      breakout: null,
      impliedVol: null,
      realizedVol: null,
      volPremium: null,
      squeezeRisk: 'Unknown',
      deltaHedging: 'Unknown',
      pinRisk: null,
      source: 'Unavailable',
      timestamp: new Date().toISOString(),
      fallback: true, // [t_e29ce620] brak danych to nie "zielony" GEX
    }
    gexCache.set(asset, { data: result, ts: now })
    res.set('X-Cache', 'MISS-FALLBACK')
    res.json(withGexFreshness(result))
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * [t_e29ce620] /gex-health — jedno miejsce, w ktorym widac, czy job GEX zyje.
 * Zwraca swiezosc BTC/ETH + status ostatniego przebiegu gex_live_job.py.
 */
app.get('/gex-health', (req, res) => {
  try {
    const job = readGexJobStatus()
    const assets = {}
    let worst = null
    for (const asset of ['BTC', 'ETH']) {
      let payload = null
      try {
        const lf = path.join(GEX_LIVE_DIR, 'latest.json')
        if (fs.existsSync(lf)) payload = JSON.parse(fs.readFileSync(lf, 'utf-8'))[asset] || null
      } catch (e) {}
      const f = payload ? gexFreshness(payload) : { last_update: null, age_hours: null, is_stale: true, stale_reason: 'brak latest.json', stale_threshold_h: GEX_STALE_HOURS }
      assets[asset] = Object.assign({ netGamma: payload ? payload.netGamma : null, bias: payload ? payload.bias : null, instrumentow: payload ? payload.instrumentow : null }, f)
      if (worst == null || (f.age_hours != null && (worst == null || f.age_hours > worst))) worst = f.age_hours
    }
    const jobFailed = job && job.status && job.status !== 'ok'
    const isStale = Object.values(assets).some(a => a.is_stale) || !!jobFailed
    res.json({
      status: isStale ? (jobFailed ? 'error' : 'stale') : 'ok',
      is_stale: isStale,
      stale_threshold_h: GEX_STALE_HOURS,
      max_age_hours: worst,
      job,
      assets,
      ts: new Date().toISOString(),
      source: path.join(GEX_LIVE_DIR, 'latest.json'),
      definition: `is_stale = fallback=true LUB wiek > ${GEX_STALE_HOURS} h LUB ostatni przebieg joba != ok`,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})



// GET /gex-proxy — GEX proxy from HyperLiquid data (FREE, no external API needed)
// Replaces dead CryptoGlass/CoinGlass GEX with HL-derived market structure analysis
app.get('/gex-proxy', async (req, res) => {
  try {
    const asset = (req.query.asset || 'BTC').toUpperCase()
    if (!['BTC', 'ETH'].includes(asset)) {
      return res.status(400).json({ error: 'asset must be BTC or ETH' })
    }

    // Try cache first
    const cached = gexCache.get('PROXY_' + asset)
    const now = Date.now()
    if (cached && (now - cached.ts) < GEX_TTL_MS) {
      res.set('X-Cache', 'HIT')
      return res.json(cached.data)
    }

    // Parallel fetch: BTC funding, dominance, OI proxy
    const [fundingData, domData, priceData] = await Promise.allSettled([
      fetch('http://localhost:' + PORT + '/hl-funding').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:' + PORT + '/dominance').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:' + PORT + '/price-avg/' + asset).then(r => r.json()).catch(() => null),
      fetch('http://localhost:' + PORT + '/dominance').then(r => r.json()).catch(() => ({}))
    ])

    // --- Funding Rate Analysis ---
    const fundingMap = fundingData.status === 'fulfilled' ? (fundingData.value || {}) : {}
    const fundingRate = parseFloat(fundingMap[asset] || fundingMap[asset === 'BTC' ? 'BTC' : 'WBTC'] || 0)
    const fundingSign = fundingRate > 0.0001 ? 1 : fundingRate < -0.0001 ? -1 : 0

    // --- Dominance Analysis ---
    let dominanceBias = 0
    let spotDom = 50
    const dom = domData.status === 'fulfilled' ? (domData.value || {}) : {}
    if (dom.dominance) {
      spotDom = parseFloat(dom.dominance.spot?.dominance || 50)
      if (spotDom > 55) dominanceBias = 1
      else if (spotDom < 40) dominanceBias = -1
      else dominanceBias = 0
    }

    // --- Price from price-avg ---
    let currentPrice = null
    let priceChange24h = 0
    const priceResp = priceData.status === 'fulfilled' ? priceData.value : null
    if (priceResp && priceResp.futuresAvg) {
      currentPrice = priceResp.futuresAvg
    }

    // --- Derive GEX-equivalent metrics from HL data ---
    // Funding > 0 = long holders paying shorts = positive gamma environment
    // Funding < 0 = shorts paying longs = negative gamma environment
    const fundingBps = Math.round(fundingRate * 10000 * 100) / 100  // in bps
    const netGammaProxy = fundingRate > 0 ? fundingRate * 1e6 * 0.5 : fundingRate * 1e6 * 0.5
    const callGamma = fundingSign >= 0 ? Math.abs(netGammaProxy) * 1.2 : Math.abs(netGammaProxy) * 0.5
    const putGamma = fundingSign <= 0 ? -Math.abs(netGammaProxy) * 1.2 : -Math.abs(netGammaProxy) * 0.5

    // --- Directional Bias ---
    // Combine: funding direction + dominance + price momentum
    let bias = 'NEUTRAL'
    let deltaHedging = 'Balanced'
    let squeezeRisk = 'Neutral'
    let volPremium = null
    let impliedVol = null

    const compositeScore = fundingSign + dominanceBias + (priceChange24h > 2 ? 1 : priceChange24h < -2 ? -1 : 0)
    if (compositeScore >= 2) {
      bias = 'BULLISH'
      deltaHedging = 'Long Bias'
      squeezeRisk = Math.abs(fundingBps) > 10 ? 'Low Long Squeeze' : 'Neutral'
    } else if (compositeScore <= -2) {
      bias = 'BEARISH'
      deltaHedging = 'Short Bias'
      squeezeRisk = Math.abs(fundingBps) > 10 ? 'Low Short Squeeze' : 'Neutral'
    } else if (compositeScore > 0) {
      bias = 'MILDLY_BULLISH'
    } else if (compositeScore < 0) {
      bias = 'MILDLY_BEARISH'
    }

    // --- Support/Resistance from price + funding magnitude ---
    let support = null, resistance = null, breakout = null
    if (currentPrice) {
      const atrEst = currentPrice * 0.02  // rough 2% ATR estimate
      if (bias === 'BULLISH' || bias === 'MILDLY_BULLISH') {
        support = Math.round((currentPrice - atrEst * 1.5) / 100) * 100
        resistance = Math.round((currentPrice + atrEst * 2) / 100) * 100
        breakout = Math.round((currentPrice + atrEst * 0.5) / 100) * 100
      } else if (bias === 'BEARISH' || bias === 'MILDLY_BEARISH') {
        resistance = Math.round((currentPrice + atrEst * 1.5) / 100) * 100
        support = Math.round((currentPrice - atrEst * 2) / 100) * 100
        breakout = Math.round((currentPrice - atrEst * 0.5) / 100) * 100
      } else {
        support = Math.round((currentPrice - atrEst) / 100) * 100
        resistance = Math.round((currentPrice + atrEst) / 100) * 100
        breakout = Math.round(currentPrice / 100) * 100
      }
    }

    const result = {
      asset,
      netGamma: Math.round(netGammaProxy * 100) / 100,
      bias,
      callGamma: Math.round(callGamma * 100) / 100,
      putGamma: Math.round(putGamma * 100) / 100,
      callWeighted: fundingSign >= 0 ? 52 + Math.min(Math.abs(fundingBps), 10) : 48 - Math.min(Math.abs(fundingBps), 10),
      putCallRatio: Math.abs(fundingRate) > 0.0001 ? (fundingSign >= 0 ? 0.95 : 1.05) : 1.0,
      currentPrice,
      support,
      resistance,
      breakout,
      impliedVol,
      realizedVol: null,
      volPremium,
      squeezeRisk,
      deltaHedging,
      pinRisk: null,
      source: 'HyperLiquid-Proxy',
      timestamp: new Date().toISOString(),
      _meta: {
        fundingRateBps: fundingBps,
        spotDominance: spotDom,
        priceChange24h: priceChange24h,
        compositeScore
      }
    }

    gexCache.set('PROXY_' + asset, { data: result, ts: now })
    res.set('X-Cache', 'MISS-PROXY')
    res.json(result)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// GEX History endpoint — historical snapshots per day
app.get('/gex-history', async (req, res) => {
  const { asset = 'BTC', days = 14 } = req.query
  try {
    if (!fs.existsSync(GEX_HISTORY_DIR)) {
      return res.json({ asset, history: [] })
    }
    const files = fs.readdirSync(GEX_HISTORY_DIR)
      .filter(f => f.endsWith('.json'))
      .sort()
      .slice(-Math.min(parseInt(days) || 14, 90))

    const history = []
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(GEX_HISTORY_DIR, file), 'utf8'))
        const entry = data[asset.toLowerCase()]
        if (entry) history.push(entry)
      } catch (e) {}
    }
    res.json({ asset, history })
  } catch (e) {
    res.json({ asset, history: [], error: e.message })
  }
})

// CoinGlass Funding Rates (before static!)
app.get('/funding-coinglass', async (req, res) => {
  try {
    const COINGLASS_API_KEY = process.env.COINGLASS_API_KEY || ''
    const cgUrl = 'https://open-api-v4.coinglass.com/api/futures/fundingRate'
    const cgRes = await fetch(cgUrl, { headers: { 'Authorization': COINGLASS_API_KEY } })
    if (!cgRes.ok) return res.status(cgRes.status).json({ error: 'CoinGlass error' })
    const data = await cgRes.json()
    const result = {}
    if (Array.isArray(data)) {
      for (const item of data) {
        if (item.coin && item.fundingRate != null) {
          result[item.coin.toUpperCase()] = { rate: item.fundingRate, nextRate: item.nextFundingRate, exchange: item.exchange || 'multiple' }
        }
      }
    }
    res.json(result)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Normalizacja symbolu: tokeny k* (kPEPE, kBONK...) zachowują małe 'k'
function normSymbol(raw) {
  const s0 = String(raw || '')
  const up = s0.toUpperCase()
  if (s0.length > 1 && s0[0] === 'k') {
    const kForm = 'k' + s0.slice(1).toUpperCase()
    try { if (fs.existsSync(path.join(DATA_DIR, kForm))) return kForm } catch (e) {}
  }
  return up
}

// Live price from WebSocket
app.get('/live/:symbol', (req, res) => {
  const symbol = normSymbol(req.params.symbol)
  const file = path.join(DATA_DIR, symbol, 'live_price.json')
  if (!fs.existsSync(file)) return res.json({})
  try { res.json(JSON.parse(fs.readFileSync(file, 'utf-8'))) } catch { res.json({}) }
})

// === KANDYDACI NA SHORT (16.10) — filtr HIPOTETYCZNY wg playbooka Billa, do weryfikacji ===
// Zapis każdego przebiegu do journal/candidates.jsonl — podstawa do pomiaru wyników.
const CANDIDATE_LOG = path.join(ROOT_DIR, 'data', 'journal', 'candidates.jsonl')
app.get('/candidates/short', async (req, res) => {
  try {
    const base = 'http://localhost:54450'
    const [mb, kr] = await Promise.all([
      fetch(base + '/metrics-bulk').then(r => r.json()),
      fetch(base + '/kronos-predictions').then(r => r.json()).catch(() => ({ predictions: {} })),
    ])
    const preds = kr.predictions || {}
    const tokens = universeList()
    const out = []
    // po 10 równolegle, żeby nie zalać własnego serwera
    for (let i = 0; i < tokens.length; i += 10) {
      await Promise.all(tokens.slice(i, i + 10).map(async sym => {
        try {
          const ind = await fetch(base + '/indicators/' + sym + '?timeframe=3h').then(r => r.ok ? r.json() : null)
          if (!ind || ind.error) return
          const rsi = parseFloat(ind.rsi14)
          if (!(rsi > 65)) return
          if (ind.ichimokuCloud !== 'RED') return
          if (ind.ichimokuTrend !== 'BEARISH') return
          const k3 = preds[sym] && preds[sym]['3h'] ? preds[sym]['3h'].upside : null
          if (k3 == null || !(k3 < 50)) return
          out.push({
            symbol: sym, tf: '3h',
            price: mb.tokens && mb.tokens[sym] && mb.tokens[sym].perp ? mb.tokens[sym].perp.currentPrice : null,
            rsi14: rsi, ichimokuCloud: ind.ichimokuCloud, ichimokuTrend: ind.ichimokuTrend,
            kijun: parseFloat(ind.ichimokuKijun), senkouA: parseFloat(ind.ichimokuSenkouA), senkouB: parseFloat(ind.ichimokuSenkouB),
            kronos3h_upside: k3,
          })
        } catch {}
      }))
    }
    out.sort((a, b) => b.rsi14 - a.rsi14)
    const ts = new Date().toISOString()
    try {
      // każdy przebieg (także zero kandydatów) → do liczenia częstości
      fs.appendFileSync(path.join(ROOT_DIR, 'data', 'journal', 'candidate_runs.jsonl'), JSON.stringify({ ts, checked: tokens.length, count: out.length }) + '\n')
    } catch {}
    try {
      if (out.length) fs.appendFileSync(CANDIDATE_LOG, out.map(c => JSON.stringify({ ts, ...c })).join('\n') + '\n')
    } catch {}
    res.json({
      ts,
      filter: 'RSI14(3h)>65 AND Ichimoku cloud RED AND trend BEARISH AND Kronos3h upside<50 — hipoteza wg playbooka Billa, NIE zweryfikowana',
      tokensChecked: tokens.length,
      count: out.length,
      candidates: out,
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ============================================================
// /candidates/long — Reguła A+B backtest candidate feed
// Reguła A+ (oversold bounce): RSI7(3H) < 35 AND Ichimoku cloud GREEN(1D) AND trend BULLISH(1D)
// Reguła B (momentum continuation): RSI14(1D) 50-65 AND ADX > 25 AND vol > avg20
// ============================================================
app.get('/candidates/long', async (req, res) => {
  try {
    const base = 'http://localhost:54450'
    const [mb, kr] = await Promise.all([
      fetch(base + '/metrics-bulk').then(r => r.json()),
      fetch(base + '/kronos-predictions').then(r => r.json()).catch(() => ({ predictions: {} })),
    ])
    const preds = kr.predictions || {}
    const tokens = universeList()
    const out = []
    for (let i = 0; i < tokens.length; i += 10) {
      await Promise.all(tokens.slice(i, i + 10).map(async sym => {
        try {
          const [ind3h, ind1d] = await Promise.all([
            fetch(base + '/indicators/' + sym + '?timeframe=3h').then(r => r.ok ? r.json() : null).catch(() => null),
            fetch(base + '/indicators/' + sym + '?timeframe=1d').then(r => r.ok ? r.json() : null).catch(() => null),
          ])
          if (!ind3h || !ind1d || ind3h.error || ind1d.error) return
          const rsi7_3h = parseFloat(ind3h.rsi7)
          const rsi14_1d = parseFloat(ind1d.rsi14)
          const adx_1d = parseFloat(ind1d.adx)
          const cloud_1d = ind1d.ichimokuCloud
          const vol_1d = parseFloat(ind1d.currentVolume)
          const avgvol_1d = parseFloat(ind1d.avgVolume)
          const k3 = preds[sym] && preds[sym]['3h'] ? preds[sym]['3h'].upside : null
          const k1d = preds[sym] && preds[sym]['1d'] ? preds[sym]['1d'].upside : null
          // Reguła A: RSI7(3H) < 40 AND Ichimoku GREEN(1D)
          const passesA = (rsi7_3h < 35) && (cloud_1d === 'GREEN') && (ind1d.ichimokuTrend === 'BULLISH')
          // Reguła B: RSI14(1D) 50-65 AND ADX > 25 AND vol > avg
          const passesB = (rsi14_1d >= 50) && (rsi14_1d <= 65) && (adx_1d > 25) && (avgvol_1d > 0) && (vol_1d > avgvol_1d)
          if (!passesA && !passesB) return
          out.push({
            symbol: sym, tf: passesA ? '3h' : '1d',
            rule: passesA ? 'A' : 'B',
            price: mb.tokens && mb.tokens[sym] && mb.tokens[sym].perp ? mb.tokens[sym].perp.currentPrice : null,
            // 3H
            rsi7_3h, ichimokuCloud_3h: ind3h.ichimokuCloud, ichimokuTrend_3h: ind3h.ichimokuTrend,
            // 1D
            rsi14_1d, adx_1d, ichimokuCloud_1d: cloud_1d, ichimokuTrend_1d: ind1d.ichimokuTrend,
            vol_1d, avgvol_1d,
            // Kronos
            kronos3h_upside: k3, kronos1d_upside: k1d,
            // price data
            priceChange1d: mb.tokens && mb.tokens[sym] && mb.tokens[sym].perp ? mb.tokens[sym].perp.priceChange1d : null,
            volume24h: mb.tokens && mb.tokens[sym] && mb.tokens[sym].perp ? mb.tokens[sym].perp.volumeUsd24h : null,
          })
        } catch {}
      }))
    }
    // Sort: A first (oversold), then B (momentum), by symbol
    out.sort((a, b) => {
      if (a.rule !== b.rule) return a.rule === 'A' ? -1 : 1
      return a.symbol.localeCompare(b.symbol)
    })
    const ts = new Date().toISOString()
    try {
      fs.appendFileSync(path.join(ROOT_DIR, 'data', 'journal', 'candidate_runs.jsonl'), JSON.stringify({ ts, filter: 'LONG:A+B', checked: tokens.length, count: out.length }) + '\n')
    } catch {}
    if (out.length) {
      try { fs.appendFileSync(path.join(ROOT_DIR, 'data', 'journal', 'candidates.jsonl'), out.map(c => JSON.stringify({ ts, ...c })).join('\n') + '\n') } catch {}
    }
    res.json({
      ts, filter: 'LONG A+: Reguła A+ (RSI7_3H<35 AND GREEN_1D AND BULLISH_1D) OR Reguła B (RSI14_1D 50-65 AND ADX>25 AND vol>avg20)',
      tokensChecked: tokens.length, count: out.length,
      rules: { A: 'RSI7(3H)<40 AND Ichimoku cloud GREEN(1D)', B: 'RSI14(1D) 50-65 AND ADX>25 AND volume>avg20' },
      candidates: out,
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// Tokens (usunięto martwy /send-to-bill — decyzja 16.10: Bill pobiera dane sam, bez pusha)
app.get('/tokens', (req, res) => {
  res.json(universeList())
})

// GET /summary - quick summary for ALL tokens (for sorting/searching)
// Uses PRE-CALCULATED metrics from cache - FAST!
const summaryCache = { data: [], time: 0 }
app.get('/summary', async (req, res) => {
  const now = Date.now()
  const { refresh } = req.query
  
  // Return cached if fresh (30 sec)
  if (!refresh && summaryCache.data.length > 0 && (now - summaryCache.time) < 30000) {
    return res.json(summaryCache.data)
  }
  
  // Build summary: symbol + basic price/vol from any available source
  // P0 (2026-10-29): filtrujemy po aktywnym uniwersum HL (isDelisted=false).
  // Tokeny wycofane z HL maja zamrozone dane (lag > 24h) i nie powinny wychodzic w screenerze.
  const dirs = fs.readdirSync(DATA_DIR).filter(f =>
    fs.statSync(path.join(DATA_DIR, f)).isDirectory() && f.length <= 10 &&
    isInUniverse(f)
  )
  
  const summary = []
  for (const sym of dirs) {
    try {
      // Try cache first
      const priceData = readCache('price', sym.toUpperCase())
      if (priceData) {
        summary.push({
          symbol: sym.toUpperCase(),
          price: priceData.futuresAvg,
          priceSpot: priceData.spotAvg,
          volume: Object.values(priceData.prices || {}).reduce((sum, p) => sum + (parseFloat(p.volume) || 0), 0),
          sources: priceData.sources
        })
        continue
      }
      
      // Fallback to file read (slower)
      const tokenDir = path.join(DATA_DIR, sym)
      const spotFile = path.join(tokenDir, 'spot', 'binance', '1h', 'data.json')
      const perpFile = path.join(tokenDir, 'perp', 'binance_perp', '1h', 'data.json')
      
      let price = null, volume = 0
      if (fs.existsSync(perpFile)) {
        const data = JSON.parse(fs.readFileSync(perpFile, 'utf-8'))
        const last = data[data.length - 1]
        if (last) { price = last[4]; volume = last[5] }
      } else if (fs.existsSync(spotFile)) {
        const data = JSON.parse(fs.readFileSync(spotFile, 'utf-8'))
        const last = data[data.length - 1]
        if (last) { price = last[4]; volume = last[5] }
      }
      
      summary.push({ 
        symbol: sym.toUpperCase(), 
        price: price ? parseFloat(price) : null, 
        volume: volume ? parseFloat(volume) : 0, 
        sources: { spot: 1, perp: 1 } 
      })
    } catch(e) {}
  }
  
  summaryCache.data = summary
  summaryCache.time = now
  res.json(summary)
})

// GET /sessions-leaders - zwraca winner/loser per session (ostatnie 7 dni) - z cache!
const sessionsLeadersCache = { data: null, time: 0 }
app.get('/sessions-leaders', async (req, res) => {
  // BTC sessions only - simple & fast!
  const now = Date.now()
  if (sessionsLeadersCache.data && (now - sessionsLeadersCache.time) < 3600000) {
    return res.json(sessionsLeadersCache.data)
  }
  
  const days = parseInt(req.query.days) || 7
  const leaders = {}
  
  // Simply calculate BTC sessions
  try {
    const btcFile = path.join(DATA_DIR, 'BTC', 'spot', 'binance', '1h', 'data.json')
    if (!fs.existsSync(btcFile)) {
      return res.json({ leaders, days })
    }
    
    const hourData = JSON.parse(fs.readFileSync(btcFile, 'utf-8'))
    if (!hourData || hourData.length < 24) {
      return res.json({ leaders, days })
    }
    
    // For each day
    for (let d = 0; d < days; d++) {
      const targetDate = new Date(now - d * 24*60*60*1000)
      const dateStr = targetDate.toISOString().slice(0, 10)  // "2026-05-30"
      const dateKey = dateStr.slice(5)  // "05-30"
      
      leaders[dateKey] = {
        Asian: null,
        London: null,
        American: null
      }
      
      // Find candles for this day
      const dayCandles = hourData.filter(c => {
        const ct = new Date(c[0]).toISOString().slice(0, 10)
        return ct === dateStr
      })
      
      if (dayCandles.length < 2) continue
      
      // Asian: 00:00-09:00 UTC
      const asian = dayCandles.filter(c => {
        const h = new Date(c[0]).getUTCHours()
        return h < 9
      })
      if (asian.length >= 2) {
        const open = parseFloat(asian[0]?.[4])
        const close = parseFloat(asian[asian.length - 1]?.[4])
        if (open > 0) leaders[dateKey].Asian = ((close / open) - 1) * 100
      }
      
      // London: 09:00-17:00 UTC
      const london = dayCandles.filter(c => {
        const h = new Date(c[0]).getUTCHours()
        return h >= 9 && h < 17
      })
      if (london.length >= 2) {
        const open = parseFloat(london[0]?.[4])
        const close = parseFloat(london[london.length - 1]?.[4])
        if (open > 0) leaders[dateKey].London = ((close / open) - 1) * 100
      }
      
      // American: 17:00-24:00 UTC
      const american = dayCandles.filter(c => {
        const h = new Date(c[0]).getUTCHours()
        return h >= 17
      })
      if (american.length >= 2) {
        const open = parseFloat(american[0]?.[4])
        const close = parseFloat(american[american.length - 1]?.[4])
        if (open > 0) leaders[dateKey].American = ((close / open) - 1) * 100
      }
    }
  } catch(e) {
    console.log('[SESSIONS] Error:', e.message)
  }
  
  // Cache result
  sessionsLeadersCache.data = { leaders, days }
  sessionsLeadersCache.time = now
  
  res.json({ leaders, days })
})

// Sources
app.get('/sources', (req, res) => {
  // Return cache if exists
  if (sourcesCache) return res.json(sourcesCache)
  
  if (!fs.existsSync(DATA_DIR)) return res.json({})
  const result = {}
  const tokens = universeList()
  
  for (const token of tokens) {
    const tokenDir = path.join(DATA_DIR, token)
    const sources = {}
    
    for (const type of ['spot', 'perp']) {
      const typeDir = path.join(tokenDir, type)
      if (!fs.existsSync(typeDir)) continue
      
      for (const exchange of fs.readdirSync(typeDir)) {
        const exchangeDir = path.join(typeDir, exchange)
        if (!fs.statSync(exchangeDir).isDirectory()) continue
        
        let base = exchange
        // Zachowaj nazwy z _perp (np. binance_perp)
        if (exchange.endsWith('_perp')) {
          // binance_perp, hyperliquid_perp, etc. - zostaw jak jest
        } else {
          base = exchange
        }
        let actualType = type
        if (!sources[base]) sources[base] = {}
        if (!sources[base][actualType]) sources[base][actualType] = {}
        
        for (const tf of fs.readdirSync(exchangeDir)) {
          const tfDir = path.join(exchangeDir, tf)
          if (!fs.statSync(tfDir).isDirectory()) continue
          const filePath = path.join(tfDir, 'data.json')
          if (fs.existsSync(filePath)) {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
            sources[base][actualType][tf] = { records: data.length, lastUpdate: fs.statSync(filePath).mtimeMs }
          }
        }
      }
    }
    result[token] = { sources }
  }
  // Save to cache
  sourcesCache = result
  res.json(result)
})

app.get('/sources/:symbol', (req, res) => {
  const { symbol } = req.params
  const tokenDir = path.join(DATA_DIR, symbol.toUpperCase())
  if (!fs.existsSync(tokenDir)) return res.status(404).json({ error: 'Not found' })
  
  const sources = {}
  for (const type of ['spot', 'perp']) {
    const typeDir = path.join(tokenDir, type)
    if (!fs.existsSync(typeDir)) continue
    for (const exchange of fs.readdirSync(typeDir)) {
      const exchangeDir = path.join(typeDir, exchange)
      if (!fs.statSync(exchangeDir).isDirectory()) continue
      let base = exchange.replace('_perp', '')
      sources[base] = { [type]: {} }
      for (const tf of fs.readdirSync(exchangeDir)) {
        const tfDir = path.join(exchangeDir, tf)
        if (!fs.statSync(tfDir).isDirectory()) continue
        const filePath = path.join(tfDir, 'data.json')
        if (fs.existsSync(filePath)) {
          const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
          sources[base][type][tf] = { 
            records: data.length,
            lastUpdate: fs.statSync(filePath).mtimeMs
          }
        }
      }
    }
  }
            // Read metadata lastUpdate
            let metaLast = 0
            const metaPath = path.join(tokenDir, 'metadata.json')
            if (fs.existsSync(metaPath)) {
              try { metaLast = JSON.parse(fs.readFileSync(metaPath, 'utf-8')).lastUpdate || 0 } catch {}
            }
            res.json({ symbol, sources, lastUpdate: metaLast })
})

app.get('/hl-markets', async (req, res) => {
  try {
    const response = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'meta' })
    })
    res.json(await response.json())
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// === DELISTED - Lista tokenów delistowanych na HL (cache 30 min) ===
// v3.20: Używane przez DatabaseSummary + filtr ScreenerTable
const delistedCache = { tokens: [], timestamp: 0 }
const DELISTED_TTL = 30 * 60 * 1000 // 30 minutes

app.get('/hl/delisted', async (req, res) => {
  try {
    const now = Date.now()
    if (delistedCache.tokens.length > 0 && (now - delistedCache.timestamp) < DELISTED_TTL) {
      return res.json({ tokens: delistedCache.tokens, count: delistedCache.tokens.length, cached: true })
    }
    const response = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'meta' })
    })
    const meta = await response.json()
    const tokens = (meta.universe || [])
      .filter(t => t.isDelisted === true)
      .map(t => t.name)
      .sort()
    delistedCache.tokens = tokens
    delistedCache.timestamp = now
    res.json({ tokens, count: tokens.length, cached: false })
  } catch (e) {
    // Fallback: zwróć ostatni cache nawet expired, albo pustą listę
    if (delistedCache.tokens.length > 0) {
      return res.json({ tokens: delistedCache.tokens, count: delistedCache.tokens.length, cached: true, stale: true })
    }
    res.status(500).json({ error: e.message, tokens: [], count: 0 })
  }
})

// === HL FUNDING - Direct from HL API (cached 5 min)
const hlFundingCache = { data: null, timestamp: 0 }
const HL_FUNDING_TTL = 5 * 60 * 1000 // 5 minutes

app.get('/hl-funding', async (req, res) => {
  try {
    // Check cache
    if (hlFundingCache.data && (Date.now() - hlFundingCache.timestamp) < HL_FUNDING_TTL) {
      return res.json(hlFundingCache.data)
    }
    
    // Pobierz tokeny z /tokens (API)
    const tokensResp = await fetch('http://localhost:54450/tokens')
    const tokenSymbols = await tokensResp.json()  // array of symbols
    const result = {}
    const batchSize = 10
    
    for (let i = 0; i < tokenSymbols.length; i += batchSize) {
      const batch = tokenSymbols.slice(i, i + batchSize)
      const promises = batch.map(async (coin) => {
        try {
          const response = await fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'fundingHistory', coin, startTime: Date.now() - 86400000 * 3 })
          })
          const data = await response.json()
          if (data && data[0]) {
            return { coin, funding: data[0].fundingRate }
          }
          return { coin, funding: null }
        } catch (e) {
          return { coin, funding: null }
        }
      })
      const batchResults = await Promise.all(promises)
      for (const r of batchResults) {
        if (r.funding !== null) {
          result[r.coin] = parseFloat(r.funding)
        }
      }
      if (i + batchSize < tokenSymbols.length) {
        await new Promise(r => setTimeout(r, 50))
      }
    }
    
    // Update cache
    hlFundingCache.data = result
    hlFundingCache.timestamp = Date.now()
    
    res.json(result)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// MARKET CAP - from local file
app.get('/market-cap/:symbol', (req, res) => {
  const symbol = req.params.symbol?.toUpperCase()
  if (!symbol) return res.status(400).json({ error: 'Symbol required' })
  
  const tokenDir = path.join(DATA_DIR, symbol)
  if (!fs.existsSync(tokenDir)) return res.status(404).json({ error: 'Not found' })
  
  const mcFile = path.join(tokenDir, 'market_cap.json')
  if (!fs.existsSync(mcFile)) return res.status(404).json({ error: 'Market cap not found' })
  
  try {
    const data = JSON.parse(fs.readFileSync(mcFile, 'utf-8'))
    res.json(data)
  } catch(e) {
    res.status(500).json({ error: e.message })
  }
})

// LEGACY - CoinGecko (disabled)
app.get('/market-cap-legacy/:symbol', async (req, res) => {
  const symbol = req.params.symbol?.toLowerCase()
  if (!symbol) return res.status(400).json({ error: 'Symbol required' })
  
  // Map commonly known symbols to CoinGecko IDs
  const idMap = {
    'btc': 'bitcoin',
    'eth': 'ethereum',
    'sol': 'solana',
    'fxs': 'frax-share',
    'frax': 'frax',
    'doge': 'dogecoin',
    'xrp': 'ripple',
    'ada': 'cardano',
    'dot': 'polkadot',
    'avax': 'avalanche-2',
    'link': 'chainlink',
    'matic': 'matic-network',
    'arb': 'arbitrum',
    'op': 'optimism',
  }
  
  const coinId = idMap[symbol.toLowerCase()] || symbol.toLowerCase()
  
  try {
    const url = `https://api.coingecko.com/api/v3/coins/${coinId}?localization=false&tickers=false&community_data=false&developer_data=false&market_data=true`
    const response = await fetch(url)
    if (!response.ok) return res.status(response.status).json({ error: 'Not found' })
    
    const data = await response.json()
    const marketData = data.market_data || {}
    
    const result = {
      symbol: symbol.toUpperCase(),
      coinId: coinId,
      marketCap: marketData.market_cap?.usd || 0,
      circulation: marketData.circulating_supply || 0,
      totalSupply: marketData.total_supply || 0,
      price: marketData.current_price?.usd || 0,
      fullyDilutedCap: marketData.fully_diluted_valuation?.usd || 0,
      timestamp: Date.now()
    }
    
    // Zapisz do bazy
    const dataDir = path.join(DATA_DIR, symbol.toUpperCase())
    const capFile = path.join(dataDir, 'market_cap.json')
    fs.writeFileSync(capFile, JSON.stringify(result))
    
    res.json(result)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// UPDATE
app.post('/update', async (req, res) => {
  try {
    const { symbol, source = 'all', timeframe = 'all' } = req.body
    if (!symbol) return res.status(400).json({ error: 'Symbol required' })
    
    // v3.21: Skip delisted tokens - nie pobieramy danych dla tokenów wycofanych z HL
    if (!isInUniverse(symbol)) {
      console.log(`[UPDATE] ${symbol}: skipped — not in universe`)
      return res.json({ skipped: true, reason: 'not_in_universe', symbol, sources: {} })
    }
    
    // === k-Tokens mapping: HL folder name → Binance API symbol ===
    // kSHIB → 1000SHIB (perp), SHIB (spot)
    // kBONK → 1000BONK (perp), BONK (spot)
    // etc.
    const K_TOKEN_MAP = {
      'KSHIB':  { binance_perp: '1000SHIB', binance_spot: 'SHIB' },
      'KBONK':  { binance_perp: '1000BONK', binance_spot: 'BONK' },
      'KFLOKI': { binance_perp: '1000FLOKI', binance_spot: 'FLOKI' },
      'KPEPE':  { binance_perp: '1000PEPE', binance_spot: 'PEPE' },
      'KNEIRO': { binance_perp: 'NEIRO', binance_spot: 'NEIRO' },
      'KLUNC':  { binance_perp: 'LUNC', binance_spot: 'LUNC' },
      'KDOGS':  { binance_perp: 'DOGS', binance_spot: 'DOGS' },
    }
    
    // Get Binance symbol for a given source
    const getBinanceSymbol = (folderName, source) => {
      const mapping = K_TOKEN_MAP[folderName.toUpperCase()]
      if (mapping) {
        if (source === 'binance_perp' && mapping.binance_perp) return mapping.binance_perp
        if (source === 'binance' && mapping.binance_spot) return mapping.binance_spot
      }
      return folderName
    }
    
    // Validate symbol: only letters, numbers, max 10 chars
    const cleanSymbol = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (cleanSymbol.length === 0 || cleanSymbol.length > 10 || !/^[A-Z0-9]+$/.test(cleanSymbol)) {
      return res.status(400).json({ error: 'Invalid symbol format' })
    }
    // Use original symbol for folder path (preserves case like kSHIB), cleanSymbol for API
    const folderSymbol = symbol
    
    const results = {}
    const errors = []
    const sourcesToTry = source === 'all' ? ['binance', 'binance_perp', 'hyperliquid', 'hyperliquid_spot', 'okx', 'bybit', 'bitget'] : [source]
    const timeframes = timeframe === 'all' ? ['15m', '1h', '1d'] : [timeframe]
    
    for (const src of sourcesToTry) {
      // k-token mapping: use correct Binance symbol for this source
      const binanceSymbol = getBinanceSymbol(cleanSymbol, src)
      
      for (const tf of timeframes) {
        try {
          const apiInterval = tf === '15m' ? '15m' : tf === '1h' ? '1h' : tf === '4h' ? '4h' : '1d'
          
          let candles = []
          let dataDir = path.join(DATA_DIR, folderSymbol)
          
          if (src === 'binance') {
            dataDir = path.join(dataDir, 'spot', 'binance', tf)
            
            // === SYNC-STATE: Pobierz last timestamp ===
            const sourceKey = 'binance_spot_' + tf
            let lastTimestamp = 0
            try {
              const syncStateFile = path.join(process.cwd(), 'meta', 'sync-state.json')
              if (fs.existsSync(syncStateFile)) {
                const syncState = JSON.parse(fs.readFileSync(syncStateFile, 'utf-8'))
                lastTimestamp = syncState[sourceKey]?.[folderSymbol]?.lastTimestamp || 0
              }
            } catch (e) {}
            
            // NAPRAWIONE: Użyj last timestamp z NASZYCH DANYCH (nie sync state!)
            // - to pobiera tylko nowe świece
            // - nie pobiera wszystkiego jak startTime=0
            // P0 (2026-10-29): ostatnia swieca musi byc pobrana PONOWNIE, zeby ja domknac.
            // Wczesniej startTime = last[0] + 1 -> zamknieta swieca nigdy nie byla pobierana.
            // Teraz: startTime = last[0] (ostatnia swieca + wszystkie nowe).
            let existingDataPath = path.join(DATA_DIR, folderSymbol, 'spot', 'binance', tf, 'data.json')
            let existingTimestamp = 0
            if (fs.existsSync(existingDataPath)) {
              try {
                const existing = JSON.parse(fs.readFileSync(existingDataPath, 'utf-8'))
                if (existing.length > 0) {
                  existingTimestamp = existing[existing.length - 1][0]  // ostatnia swieca (do nadpisania)
                }
              } catch (e) {}
            }
            const url = existingTimestamp > 0 
              ? `https://api.binance.com/api/v3/klines?symbol=${binanceSymbol}USDT&interval=${apiInterval}&limit=1000&startTime=${existingTimestamp}`
              : `https://api.binance.com/api/v3/klines?symbol=${binanceSymbol}USDT&interval=${apiInterval}&limit=1000`
            const r = await fetch(url)
            candles = await r.json()
          } else if (src === 'binance_perp') {
            // Binance Futures (USDT-M)
            dataDir = path.join(dataDir, 'perp', 'binance_perp', tf)
            
            // === SYNC-STATE: Pobierz last timestamp ===
            const sourceKey = 'binance_perp_' + tf
            let lastTimestamp = 0
            try {
              const syncStateFile = path.join(process.cwd(), 'meta', 'sync-state.json')
              if (fs.existsSync(syncStateFile)) {
                const syncState = JSON.parse(fs.readFileSync(syncStateFile, 'utf-8'))
                lastTimestamp = syncState[sourceKey]?.[folderSymbol]?.lastTimestamp || 0
              }
            } catch (e) {}
            
            // NAPRAWIONE: Użyj last timestamp z NASZYCH DANYCH (nie sync state!)
            // P0 (2026-10-29): ostatnia swieca musi byc pobrana PONOWNIE, zeby ja domknac.
            // Wczesniej startTime = last[0] + 1 -> zamknieta swieca nigdy nie byla pobierana.
            let existingDataPath = path.join(DATA_DIR, folderSymbol, 'perp', 'binance_perp', tf, 'data.json')
            let existingTimestamp = 0
            if (fs.existsSync(existingDataPath)) {
              try {
                const existing = JSON.parse(fs.readFileSync(existingDataPath, 'utf-8'))
                if (existing.length > 0) {
                  existingTimestamp = existing[existing.length - 1][0]  // ostatnia swieca (do nadpisania)
                }
              } catch (e) {}
            }
            const url = existingTimestamp > 0 
              ? `https://fapi.binance.com/fapi/v1/klines?symbol=${binanceSymbol}USDT&interval=${apiInterval}&limit=1000&startTime=${existingTimestamp}`
              : `https://fapi.binance.com/fapi/v1/klines?symbol=${binanceSymbol}USDT&interval=${apiInterval}&limit=1000`
            const r = await fetch(url)
            candles = await r.json()
          } else if (src === 'hyperliquid') {
            dataDir = path.join(dataDir, 'perp', 'hyperliquid', tf)
            // P0 (2026-10-29): HL jest zrodlem wskaznikow (decyzja Artema).
            // candleSnapshot zwraca do 5000 swiec; startTime musi wskazac OKRES,
            // inaczej HL ignoruje go i zwraca najstarsze dostepne dane.
            // - 'full'  : startTime = 0  -> pelna historia dostepna w API (~5000 swiec)
            // - 'recent': startTime = ostatnia znana swieca - 2 okresy -> odswiezenie koncowki
            // Po zapisie: zamkniete swiece sa nadpisywane (merge po ts), wiec forming zostaje oznaczony.
            const hlExistingPath = path.join(DATA_DIR, folderSymbol, 'perp', 'hyperliquid', tf, 'data.json')
            let hlExisting = []
            try {
              if (fs.existsSync(hlExistingPath)) {
                const rawHl = JSON.parse(fs.readFileSync(hlExistingPath, 'utf-8'))
                if (Array.isArray(rawHl)) hlExisting = rawHl
              }
            } catch (e) {}
            const hlTfMs = tf === '15m' ? 900000 : tf === '1h' ? 3600000 : tf === '4h' ? 14400000 : 86400000
            const hlLastTs = hlExisting.length > 0 ? Number(hlExisting[hlExisting.length - 1][0]) : 0
            // Przy pelnej historii prosimy o okno koncowe (obejmuje ostatnie 2 okresy = zamknieta + forming)
            // Przy nowym tokenie: startTime=0 -> HL zwroci pelna dostepna historia
            const hlStartTime = hlLastTs > 0 ? Math.max(0, hlLastTs - 2 * hlTfMs) : 0
            const url = 'https://api.hyperliquid.xyz/info'
            const body = JSON.stringify({ type: 'candleSnapshot', req: { coin: folderSymbol, interval: apiInterval, startTime: hlStartTime, limit: 5000 }})
            const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
            candles = await r.json()
            if (Array.isArray(candles)) {
              candles = candles.map(c => [c.t, parseFloat(c.o), parseFloat(c.h), parseFloat(c.l), parseFloat(c.c), parseFloat(c.v)])
              // Filtruj smieci (np. tokeny wycofane -> pusty/zeros)
              candles = candles.filter(c => c[0] && c[1] > 0 && c[2] > 0 && c[3] > 0 && c[4] > 0)
            } else {
              candles = []
            }
          } else if (src === 'hyperliquid_spot') {
            // HL SPOT candles - only for tokens that have SPOT market on HL
            const hlSpotIndex = HL_SPOT_INDEX_MAP[cleanSymbol]
            if (!hlSpotIndex) {
              console.log(`[UPDATE] ${cleanSymbol}: no HL SPOT market (not in HL_SPOT_INDEX_MAP)`)
              continue
            }
            dataDir = path.join(dataDir, 'spot', 'hyperliquid', tf)
            const url = 'https://api.hyperliquid.xyz/info'
            const body = JSON.stringify({ type: 'candleSnapshot', req: { coin: '@' + hlSpotIndex, interval: apiInterval, startTime: 1774202400000, limit: 1000 }})
            try {
              const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
              const raw = await r.json()
              if (Array.isArray(raw) && raw.length > 0) {
                candles = raw.map(c => [c.t, parseFloat(c.o), parseFloat(c.h), parseFloat(c.l), parseFloat(c.c), parseFloat(c.v)])
                console.log(`[UPDATE] ${cleanSymbol} HL SPOT: got ${candles.length} candles, vol=${raw[raw.length-1]?.v}`)
              } else {
                console.log(`[UPDATE] ${cleanSymbol} HL SPOT: no candles (empty response)`)
                candles = []
              }
            } catch (e) {
              console.log(`[UPDATE] ${cleanSymbol} HL SPOT error: ${e.message}`)
              candles = []
            }
          } else if (['okx', 'bybit', 'bitget'].includes(src)) {
            // CCXT: pobierz z okx, bybit, bitget — zapisz do spot/src/ (np. spot/bybit/) dla SPOT
            dataDir = path.join(dataDir, 'spot', src, tf)
            try {
              const ccxtResult = await fetchCrossExchangeOHLCV(cleanSymbol, tf, 1000)
              const ccxtData = ccxtResult?.sources?.[src]
              if (ccxtData && ccxtData.length > 0) {
                candles = ccxtData.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume])
              }
            } catch (e) {
              console.log('CCXT error:', src, e.message)
              candles = []
            }
          }
          
          if (!Array.isArray(candles) || candles.length === 0) {
            errors.push(src + '_' + tf + ': no data')
            continue
          }
          
          if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true })
          const dataFile = path.join(dataDir, 'data.json')
          let existing = []
          if (fs.existsSync(dataFile)) existing = JSON.parse(fs.readFileSync(dataFile, 'utf-8'))
          
          const existingTimes = new Set(existing.map(c => c[0]))
          let validCandles = []
          
          // === WALIDACJA: Sprawdź czy dane są poprawne ===
          const TF_MS = { '15m': 900000, '1h': 3600000, '3h': 10800000, '4h': 14400000, '1d': 86400000 }
          const tfMs = TF_MS[tf] || 3600000
          for (const c of candles) {
            const [time, open, high, low, close, vol] = c
            // Wymagane: time musi byc liczbą, cena > 0, volume >= 0
            if (!time || typeof time !== 'number') continue
            if (!open || !high || !low || !close) continue
            if (open <= 0 || high <= 0 || low <= 0 || close <= 0) continue
            // High musi być >= Low, High >= Open, High >= Close
            if (high < low || high < open || high < close) continue
            // Low musi być <= Open, <= Close
            if (low > open || low > close) continue
            // Volume musi być >= 0
            if (vol < 0) continue
            // Timestamp nie może być w przyszłości ani zbytdawno
            const now = Date.now()
            if (time > now + 60000) continue  // max 1 min w przyszłości
            if (time < 1609459200000) continue  // przed Jan 2021 = suspicious
            validCandles.push(c)
          }
          
          if (validCandles.length > 0) {
            // P0 (2026-10-29) NAPRAWA: zamknieta swieca musi byc NADPISANA.
            // Wczesniej: uniqueNew = tylko ts ktorego nie ma -> zamknieta swieca zostawala
            // migawka z pierwszych 5-10 min okresu (blad close 0,1-1,8 %, wolumen 11-20 %).
            // Teraz: merge po ts, nowa wersja swiecy wygrywa (ts jako klucz).
            const mergedMap = new Map(existing.map(c => [Number(c[0]), c]))
            let replacedCount = 0
            for (const c of validCandles) {
              const ts = Number(c[0])
              if (mergedMap.has(ts)) {
                const prev = mergedMap.get(ts)
                // Nadpisuj tylko gdy nowa wersja ma wiecej informacji (wiekszy wolumen / inny close)
                const prevVol = parseFloat(prev[5]) || 0
                const newVol = parseFloat(c[5]) || 0
                if (newVol !== prevVol || parseFloat(c[4]) !== parseFloat(prev[4])) {
                  mergedMap.set(ts, c)
                  replacedCount++
                }
              } else {
                mergedMap.set(ts, c)
              }
            }
            const merged = Array.from(mergedMap.values()).sort((a, b) => Number(a[0]) - Number(b[0]))
            // P0 (2026-10-29): oznacz swiece FORMING (jeszcze nie zamknieta).
            // Format: [ts, o, h, l, c, v, forming] — forming: 1 = swieca w trakcie, 0 = zamknieta.
            // (7. element — zaden konsument nie czyta [6], wiec format jest kompatybilny wstecz.)
            const nowMs = Date.now()
            const withFlag = merged.map(c => {
              const ts = Number(c[0])
              const forming = (ts + tfMs) > nowMs ? 1 : 0
              const arr = c.slice(0, 6)
              arr.push(forming)
              return arr
            })
            fs.writeFileSync(dataFile, JSON.stringify(withFlag))
            results[src + '_' + tf] = { new: validCandles.length - replacedCount, replaced: replacedCount, total: withFlag.length }
            
            // === SYNC-STATE: Zapisz lastTimestamp PO zapisie ===
            try {
              const syncStateFile = path.join(process.cwd(), 'meta', 'sync-state.json')
              let syncState = { _comment: 'Sync State - last timestamp per token/timeframe' }
              if (fs.existsSync(syncStateFile)) {
                syncState = JSON.parse(fs.readFileSync(syncStateFile, 'utf-8'))
              }
              if (!syncState[sourceKey]) syncState[sourceKey] = {}
              // Uzyj ostatniego czasu z nowych swiec
              const lastTime = validCandles[validCandles.length - 1][0]
              syncState[sourceKey][folderSymbol] = { lastTimestamp: lastTime, lastUpdate: Date.now() }
              fs.writeFileSync(syncStateFile, JSON.stringify(syncState, null, 2))
            } catch (e) {
              // console.log('SYNC-STATE SAVE ERROR:', e.message)
            }
          } else if (existing.length > 0) {
            // Dane istnieją, ale nie nowe - zapisz że source istnieje
            results[src + '_' + tf] = { new: 0, total: existing.length, existing: true }
          }
        } catch (e) {
          errors.push(src + '_' + tf + ': ' + e.message)
        }
      }
    }
    
    // === P0 (2026-10-29, D2): odswiez plik 3h tego tokena ===
    // Wczesniej plik 3h/data.json byl aktualizowany wylacznie przez pelny cykl
    // update-all (co 60 min) -> pozostawal z 6-elementowymi wpisami (bez flagi
    // forming) nawet po wdrozeniu poprawki. Teraz kazdy /update przelicza 3h
    // z aktualnego pliku 1h, wiec flaga forming jest zawsze aktualna.
    // Wykonujemy PRZED odpowiedzia, aby klient po powrocie z /update mial
    // juz aktualny plik 3h z flaga forming.
    try {
      await aggregateAllSources1hTo3h(folderSymbol)
    } catch (aggErr) {
      console.log('3h aggregate error:', aggErr.message)
    }

    const newAdded = Object.values(results).reduce((sum, r) => sum + (r.new || 0), 0)
    res.json({ symbol, newAdded, sources: results, errors: errors.length > 0 ? errors : undefined })
    
    // === Pobierz OI z Hyperliquid i zapisz historię ===
    try {
      const oiData = await getMetaAndAssetCtxs()
      const universe = oiData[0].universe || []
      const assets = oiData[1] || []
      const idx = universe.findIndex(u => u.name.toUpperCase() === symbol.toUpperCase())
      
      if (idx >= 0 && assets[idx]) {
        const asset = assets[idx]
        const oiRecord = {
          time: Date.now(),
          oi: parseFloat(asset.openInterest || 0),
          price: parseFloat(asset.markPx || asset.prevDayPx || 0)
        }
        
        // Zapisz do pliku OI history
        const oiDir = path.join(DATA_DIR, symbol.toUpperCase(), 'oi_history')
        if (!fs.existsSync(oiDir)) fs.mkdirSync(oiDir, { recursive: true })
        const oiFile = path.join(oiDir, 'data.json')
        
        let oiHistory = []
        if (fs.existsSync(oiFile)) {
          try { oiHistory = JSON.parse(fs.readFileSync(oiFile, 'utf-8')) } catch(e) { oiHistory = [] }
        }
        
        // Dodaj nowy rekord jeśli nie ma takiego samego timestamp
        const lastRecord = oiHistory[oiHistory.length - 1]
        if (!lastRecord || lastRecord.time < oiRecord.time - 60000) {
          oiHistory.push(oiRecord)
          // Bez limitu - zachowaj wszystko
          fs.writeFileSync(oiFile, JSON.stringify(oiHistory))
        }
        
        results.oi = { saved: true, oi: oiRecord.oi }
      }
    } catch (oiErr) {
      console.log('OI fetch error:', oiErr.message)
    }

    // === Pobierz market cap z CoinGecko ===
    try {
      const idMap = {
        'btc': 'bitcoin', 'eth': 'ethereum', 'sol': 'solana',
        'fxs': 'frax-share', 'frax': 'frax', 'doge': 'dogecoin',
        'xrp': 'ripple', 'ada': 'cardano', 'dot': 'polkadot',
        'avax': 'avalanche-2', 'link': 'chainlink', 'matic': 'matic-network',
        'arb': 'arbitrum', 'op': 'optimism'
      }
      const symbolLc = symbol.toLowerCase()
      const coinId = idMap[symbolLc] || symbolLc
      
      const mcUrl = `https://api.coingecko.com/api/v3/coins/${coinId}?localization=false&tickers=false&community_data=false&developer_data=false&market_data=true`
      const mcRes = await fetch(mcUrl)
      if (mcRes.ok) {
        const mcData = await mcRes.json()
        const md = mcData.market_data || {}
        const mcRecord = {
          symbol: symbol.toUpperCase(),
          coinId: coinId,
          marketCap: md.market_cap?.usd || 0,
          circulation: md.circulating_supply || 0,
          totalSupply: md.total_supply || 0,
          price: md.current_price?.usd || 0,
          fullyDilutedCap: md.fully_diluted_valuation?.usd || 0,
          timestamp: Date.now()
        }
        
        const mcDir = path.join(DATA_DIR, symbol.toUpperCase())
        const mcFile = path.join(mcDir, 'market_cap.json')
        const mcHistoryFile = path.join(mcDir, 'market_cap_history.json')
        
        // Read existing history
        let mcHistory = []
        if (fs.existsSync(mcHistoryFile)) {
          try { mcHistory = JSON.parse(fs.readFileSync(mcHistoryFile, 'utf8')) } catch(e) { mcHistory = [] }
        }
        
        // Append only if last record is older than 1 hour
        const lastMc = mcHistory[mcHistory.length - 1]
        if (!lastMc || lastMc.timestamp < mcRecord.timestamp - 3600000) {
          mcHistory.push(mcRecord)
          fs.writeFileSync(mcHistoryFile, JSON.stringify(mcHistory))
        }
        
        // Also save current as single file
        fs.writeFileSync(mcFile, JSON.stringify(mcRecord))
        
        results.market_cap = { saved: true, marketCap: mcRecord.marketCap }
      }
    } catch (mcErr) {
      console.log('Market cap fetch error:', mcErr.message)
    }
    
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// P0 (2026-10-29, D3/D5): kanoniczna seria 3h dla tokenu — zrodlo: perp.hyperliquid.
// Liczona NA BIEZACO z pliku HL 1h (ta sama funkcja co /indicators), dzieki czemu
// /data?tf=3h, /candles?timeframe=3h i /indicators?timeframe=3h widza DOKLADNIE
// ten sam ostatni kubel. Zwraca [ts, o, h, l, c, v, forming].
function getCanonical3hCandles(tokenDir) {
  const oneHourPath = path.join(tokenDir, 'perp', 'hyperliquid', '1h', 'data.json')
  if (!fs.existsSync(oneHourPath)) return null
  let src
  try { src = JSON.parse(fs.readFileSync(oneHourPath, 'utf-8')) } catch { return null }
  if (!Array.isArray(src) || src.length === 0) return null
  return aggregate1hTo3hByTimestamp(src)
}

app.get('/data/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params
    const tokenDir = path.join(DATA_DIR, symbol.toUpperCase())
    if (!fs.existsSync(tokenDir)) return res.status(404).json({ error: 'Not found' })

    // === R1: opcjonalne filtry (dodane 2026-10-29 dla forward testu v3) ===
    // Bez parametrów odpowiedź jest IDENTYCZNA jak dotychczas (wszystkie źródła, wszystkie tf).
    // ?market=perp&source=binance_perp&tf=1h&since=<ms> -> tylko ta seria, tylko ts >= since.
    // P0 (2026-10-29, D5): `timeframe` jest aliasem `tf` (frontend/bil uzywaja obu).
    const { market, source, since } = req.query
    const tfParam = req.query.tf !== undefined && req.query.tf !== '' ? req.query.tf : req.query.timeframe
    const tf = tfParam
    const filtered = !!(market || source || tf || since)

    let sinceMs = null
    if (since !== undefined && since !== null && since !== '') {
      sinceMs = Number(since)
      if (!Number.isFinite(sinceMs) || sinceMs < 0) {
        return res.status(400).json({ error: 'Invalid since (expected epoch milliseconds)' })
      }
    }

    let types = ['spot', 'perp']
    if (market) {
      if (!['spot', 'perp'].includes(market)) return res.status(400).json({ error: 'Invalid market (spot|perp)' })
      types = [market]
    }
    let exchanges = null
    if (source) {
      if (!/^[a-z0-9_]+$/i.test(source)) return res.status(400).json({ error: 'Invalid source' })
      exchanges = [source]
    }
    let tfs = null
    if (tf) {
      if (!['15m', '1h', '3h', '1d'].includes(tf)) return res.status(400).json({ error: 'Invalid tf (15m|1h|3h|1d)' })
      tfs = [tf]
    }

    // P0 (2026-10-29, D5): dla tf=3h bez jawnego market/source serwujemy WYLACZNIE
    // zrodlo kanoniczne = perp.hyperliquid (decyzja Artema 29.10 19:58).
    // Wczesniej /data?timeframe=3h zwracalo m.in. spot.binance.3h -> konsument
    const canonical3h = (tf === '3h') &&
      (!market || market === 'perp') &&
      (!source || source === 'hyperliquid')
    if (canonical3h) {
      types = ['perp']
      exchanges = ['hyperliquid']
    }

    const result = {
      symbol,
      sources: {}
    }

    // Zbierz dane ze wszystkich źródeł (lub tylko z przefiltrowanych)
    for (const type of types) {
      const typeDir = path.join(tokenDir, type)
      if (!fs.existsSync(typeDir)) continue
      result.sources[type] = {}

      const exchangeDirs = exchanges
        ? exchanges.filter(e => fs.existsSync(path.join(typeDir, e)) && fs.statSync(path.join(typeDir, e)).isDirectory())
        : fs.readdirSync(typeDir)

      for (const exchange of exchangeDirs) {
        const exchangeDir = path.join(typeDir, exchange)
        if (!fs.statSync(exchangeDir).isDirectory()) continue
        result.sources[type][exchange] = {}

        const tfDirs = tfs
          ? tfs.filter(t => fs.existsSync(path.join(exchangeDir, t)) && fs.statSync(path.join(exchangeDir, t)).isDirectory())
          : fs.readdirSync(exchangeDir)

        for (const tfName of tfDirs) {
          const tfDir = path.join(exchangeDir, tfName)
          if (!fs.statSync(tfDir).isDirectory()) continue

          const filePath = path.join(tfDir, 'data.json')
          // P0 (D3/D5): dla 3h zrodlo kanoniczne = HL perp policzone na biezaco
          // (identyczne z /indicators) — plik 3h/data.json moze byc nieaktualny
          // lub pochodzic z innego zrodla (spot), co dalo dwie rozne ceny.
          if (canonical3h && tfName === '3h' && type === 'perp' && exchange === 'hyperliquid') {
            const canonical = getCanonical3hCandles(tokenDir)
            if (canonical) {
              // P0 (D3): domykamy spojnosc — /data?tf=3h ma konczyc sie DOKLADNIE
              // tym samym ostatnim ZAMKNIETYM kublem co /indicators?timeframe=3h
              // (wczesniej /data konczyla sie otwartym kublem 21:00, a /indicators
              // liczyl do 18:00 — dwa rozne stany na jednej karcie).
              // Domyslnie dropForming=true; `includeForming=1` zwraca dodatkowo
              // otwarty kubel z flaga forming=1 na 7. pozycji.
              const wantForming = req.query.includeForming === '1' || req.query.includeForming === 'true'
              const series = wantForming
                ? canonical
                : canonical.filter(c => Number(c[6]) !== 1)
              result.sources[type][exchange][tfName] = sinceMs !== null
                ? series.filter(c => Number(c[0]) >= sinceMs)
                : series
              continue
            }
          }
          if (fs.existsSync(filePath)) {
            const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
            if (sinceMs !== null && Array.isArray(data)) {
              // candle format: [ts, o, h, l, c, v, ...] -> ts na pozycji 0
              result.sources[type][exchange][tfName] = data.filter(c => Array.isArray(c) && Number(c[0]) >= sinceMs)
            } else {
              result.sources[type][exchange][tfName] = data
            }
          } else if (filtered) {
            result.sources[type][exchange][tfName] = []
          }
        }
      }
    }

    res.json(result)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Endpoint: Batch indicators — multiple tokens in one request
// GET /indicators/batch?tokens=ARB,ETH,SOL&timeframe=3h
// Returns { results: { SYMBOL: indicatorData }, errors: {}, count, success }
// Processes tokens with small delay between batches to avoid rate limiting
app.get('/indicators/batch', async (req, res) => {
  try {
    const { tokens, timeframe = '3h', delay = 50 } = req.query
    if (!tokens) return res.status(400).json({ error: 'tokens required (e.g. tokens=ARB,ETH,SOL)' })
    
    const tokenList = tokens.split(',').map(t => t.trim().toUpperCase()).filter(Boolean)
    const results = {}
    const errors = {}
    const BASE = 'http://localhost:54450'
    
    // Process in batches of 20 with 50ms delay between each
    const BATCH_SIZE = 20
    for (let i = 0; i < tokenList.length; i += BATCH_SIZE) {
      const batch = tokenList.slice(i, i + BATCH_SIZE)
      await Promise.all(batch.map(async (tok) => {
        try {
          const url = `${BASE}/indicators/${tok}?timeframe=${timeframe}&refresh=1`
          const ctrl = new AbortController()
          const timeout = setTimeout(() => ctrl.abort(), 15000)
          const response = await fetch(url, { signal: ctrl.signal })
          clearTimeout(timeout)
          if (!response.ok) {
            errors[tok] = `HTTP ${response.status}`
            return
          }
          const data = await response.json()
          if (data.error) {
            errors[tok] = data.error
            return
          }
          results[tok] = data
        } catch (e) {
          errors[tok] = e.message
        }
      }))
      // Small delay between batches to avoid overwhelming the engine
      if (i + BATCH_SIZE < tokenList.length) {
        await new Promise(r => setTimeout(r, Number(delay)))
      }
    }
    
    res.json({
      results,
      errors,
      count: tokenList.length,
      success: Object.keys(results).length,
      failed: Object.keys(errors).length
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Endpoint: Get technical indicators for a token (MERGED data)
// Query params: timeframe=15m|1h|1d (default 1h)
app.get('/indicators/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params
    const timeframe = req.query.timeframe || '1h'
    
    // Validate timeframe (include 3h for Ichimoku)
    if (!['15m', '1h', '3h', '1d'].includes(timeframe)) {
      return res.status(400).json({ error: 'Invalid timeframe' })
    }
    
    // Special handling for 3h: aggregate from 1h data
    let actualTimeframe = timeframe
    if (timeframe === '3h') {
      actualTimeframe = '1h'
    }
    
    const dataDir = path.join(__dirname, 'data', symbol.toUpperCase())
    
    if (!fs.existsSync(dataDir)) {
      return res.status(404).json({ error: 'Token not found' })
    }
    
    // Collect candles for INDICATORS
    let candles = []
    
    // PRIMARY: HyperLiquid
    const hlPath = path.join(dataDir, 'perp', 'hyperliquid', actualTimeframe, 'data.json')
    console.log('[INDICATORS] Checking HL path:', hlPath, 'exists?', fs.existsSync(hlPath))
    if (fs.existsSync(hlPath)) {
      const data = JSON.parse(fs.readFileSync(hlPath, 'utf-8'))
      console.log('[INDICATORS] Using HL:', data.length)
      candles = data
    }
    
    // Fallback 1: binance_perp
    if (candles.length < 26) {
      const perpPath = path.join(dataDir, 'perp', 'binance_perp', actualTimeframe, 'data.json')
      console.log('[INDICATORS] Checking perp path:', perpPath, 'exists?', fs.existsSync(perpPath))
      if (fs.existsSync(perpPath)) {
        const data = JSON.parse(fs.readFileSync(perpPath, 'utf-8'))
        console.log('[INDICATORS] Using perp:', data.length)
        candles = data
      }
    }
    
    // Fallback 2: binance_spot
    if (candles.length < 26) {
      const spotPath = path.join(dataDir, 'spot', 'binance', actualTimeframe, 'data.json')
      console.log('[INDICATORS] Checking spot path:', spotPath, 'exists?', fs.existsSync(spotPath))
      if (fs.existsSync(spotPath)) {
        const data = JSON.parse(fs.readFileSync(spotPath, 'utf-8'))
        console.log('[INDICATORS] Fallback to spot:', data.length)
        candles = data
      }
    }
    
    if (candles.length < 26) {
      return res.json({ error: 'Not enough data: ' + candles.length })
    }
    
    // No dedup needed for perp-only
    candles.sort((a, b) => a[0] - b[0])
    
    // Aggregate 1h to 3h if needed
    if (timeframe === '3h' && actualTimeframe === '1h') {
      // P0 (2026-10-29) NAPRAWA: agregacja PO TIMESTAMPIE UTC (kuby 00/03/06/09...),
      // a nie po indeksie (i += 3). Po indeksie kuby byly przesuniete o 14h
      // wzgledem granic UTC -> RSI/Ichimoku 3h nie zgadzaly sie z wykresem.
      // dropForming: pomijamy niedomkniety kubel 3h (ts+3h > now) — inaczej
      // RSI 3h rozni sie o 0.5-4.5 pkt od wartosci z finalnych swiec HL.
      const aggregated = aggregate1hTo3hByTimestamp(candles, { dropForming: true })
      candles = aggregated
      console.log('[INDICATORS] Aggregated 1h -> 3h (UTC buckets):', candles.length)
    }
    
    // ═══ P0 (26.11.2026, t_aa8377bc): forming bar NIE WCHODZI DO WSKAŹNIKÓW — DLA WSZYSTKICH TF
    // Dotąd forming odrzucała wyłącznie gałąź agregacji 3h (dropForming), więc RSI/SMA/EMA
    // 15m/1h/1d liczyły się z niedomkniętej świecy — jej close/high/low zmieniają się do końca
    // interwału, więc score skakał w trakcie świecy i łamał SPEC §2 (score z ZAMKNIĘTEJ świecy).
    // Zmierzone 26.11: 154/179 tokenów miało ostatni bar z forming=1.
    const TF_MS_IND = { '15m': 900000, '1h': 3600000, '1d': 86400000 }
    const indTfMs = TF_MS_IND[actualTimeframe] || 3600000
    const indNow = Date.now()
    const candlesBeforeFormingFilter = candles.length
    candles = candles.filter(c => {
      const ts = Number(c[0])
      if (!Number.isFinite(ts)) return false
      const flagged = c.length > 6 && c[6] !== undefined && c[6] !== null && Number(c[6]) === 1
      const stillOpen = ts + indTfMs > indNow // stare wpisy 6-polowe: brak flagi -> decyduje czas
      return !flagged && !stillOpen
    })
    const formingDropped = candlesBeforeFormingFilter - candles.length
    if (formingDropped > 0) console.log('[INDICATORS] forming odrzucony:', formingDropped, 'TF:', timeframe)
    if (candles.length < 26) {
      return res.json({ error: 'Not enough data after forming filter: ' + candles.length })
    }

    console.log('[INDICATORS] Raw candles:', candles.length)
    
    // Parse OHLCV and filter invalid values
    const closesRaw = candles.map(c => parseFloat(c[4]))
    const closes = closesRaw.filter(x => !isNaN(x) && x > 0)
    console.log('[INDICATORS] closes parsed, input:', closesRaw.length, ', valid:', closes.length)
    if (closes.length < 26) {
      return res.json({ error: 'Not enough valid data: ' + closes.length })
    }
    const highs = candles.map(c => parseFloat(c[2])).filter(x => !isNaN(x) && x > 0)
    const lows = candles.map(c => parseFloat(c[3])).filter(x => !isNaN(x) && x > 0)
    const volumes = candles.map(c => parseFloat(c[5])).filter(x => !isNaN(x) && x >= 0)
    
    // Średni wolumen (100 okresów) - dla VWAP + wolumen
    const avgVolume = volumes.length >= 100 
      ? volumes.slice(-100).reduce((a, b) => a + b, 0) / 100 
      : volumes.reduce((a, b) => a + b, 0) / Math.max(volumes.length, 1)
    
    console.log('[INDICATORS] closes array len:', closes.length, ', sample:', closes.slice(-3))
    
    // Helper do formatowania w zależności od wielkości wartości (dla bardzo małych tokenów jak SHIB)
    const fmt = (val, defPrec = 2) => {
      if (val === undefined || val === null) return '0.00'
      const v = parseFloat(val)
      if (isNaN(v)) return '0.00'
      if (v === 0) return '0.00'
      // Dla bardzo małych wartości (< 0.001) używamy większej precyzji
      if (Math.abs(v) < 0.001) return v.toFixed(8)
      if (Math.abs(v) < 0.01) return v.toFixed(6)
      if (Math.abs(v) < 1) return v.toFixed(4)
      return v.toFixed(defPrec)
    }
    
    const indicators = {}
    
    // VOLUME
    indicators.avgVolume = avgVolume.toFixed(2)
    indicators.currentVolume = volumes[volumes.length - 1]?.toFixed(2) || '0.00'
    
    // TREND - Moving Averages (SMA 12, 36, 98 - all timeframes)
    const sma12 = TI.SMA.calculate({ values: closes, period: 12 })
    const sma36 = TI.SMA.calculate({ values: closes, period: 36 })
    const sma98 = TI.SMA.calculate({ values: closes, period: 98 })
    indicators.sma12 = fmt(sma12[sma12.length - 1])
    indicators.sma36 = fmt(sma36[sma36.length - 1])
    indicators.sma98 = fmt(sma98[sma98.length - 1])
    
    // SMA slope: 3-period % change
    const sma12_slope = sma12.length >= 3 ? ((sma12[sma12.length-1] - sma12[sma12.length-3]) / sma12[sma12.length-3] * 100) : 0
    const sma36_slope = sma36.length >= 3 ? ((sma36[sma36.length-1] - sma36[sma36.length-3]) / sma36[sma36.length-3] * 100) : 0
    const sma98_slope = sma98.length >= 3 ? ((sma98[sma98.length-1] - sma98[sma98.length-3]) / sma98[sma98.length-3] * 100) : 0
    indicators.sma12_slope = parseFloat(sma12_slope.toFixed(4))
    indicators.sma36_slope = parseFloat(sma36_slope.toFixed(4))
    indicators.sma98_slope = parseFloat(sma98_slope.toFixed(4))
    
    // SMA distance: current price vs SMA in %
    const lastPrice = closes[closes.length - 1]
    indicators.sma12_dist = parseFloat(((lastPrice / sma12[sma12.length-1] - 1) * 100).toFixed(4))
    indicators.sma36_dist = parseFloat(((lastPrice / sma36[sma36.length-1] - 1) * 100).toFixed(4))
    indicators.sma98_dist = parseFloat(((lastPrice / sma98[sma98.length-1] - 1) * 100).toFixed(4))
    
    // TREND - EMA
    const ema9 = TI.EMA.calculate({ values: closes, period: 9 })
    const ema21 = TI.EMA.calculate({ values: closes, period: 21 })
    const ema50 = TI.EMA.calculate({ values: closes, period: 50 })
    const ema200 = TI.EMA.calculate({ values: closes, period: 200 })
    console.log('[INDICATORS] EMA9 last:', ema9[ema9.length-1], ', EMA21 last:', ema21[ema21.length-1], ', EMA50 last:', ema50[ema50.length-1], ', EMA200 last:', ema200[ema200.length-1])
    indicators.ema9 = fmt(ema9[ema9.length - 1])
    indicators.ema21 = fmt(ema21[ema21.length - 1])
    indicators.ema50 = fmt(ema50[ema50.length - 1])
    indicators.ema200 = fmt(ema200[ema200.length - 1])
    
    // TREND - WMA
    const wma20 = TI.WMA.calculate({ values: closes, period: 20 })
    const wma50 = TI.WMA.calculate({ values: closes, period: 50 })
    indicators.wma20 = fmt(wma20[wma20.length - 1])
    indicators.wma50 = fmt(wma50[wma50.length - 1])
    
    // TREND - ADX (trend strength)
    const adx = TI.ADX.calculate({ high: highs, low: lows, close: closes, period: 14 })
    indicators.adx = adx[adx.length - 1]?.adx?.toFixed(1)
    indicators.pdi = adx[adx.length - 1]?.pdi?.toFixed(1)
    indicators.mdi = adx[adx.length - 1]?.mdi?.toFixed(1)
    
    // TREND - TRIX
    const trix = TI.TRIX.calculate({ values: closes, period: 15 })
    indicators.trix = trix[trix.length - 1]?.toFixed(4)
    
    // MOMENTUM - RSI (expanded for variant system)
    const rsi7 = TI.RSI.calculate({ values: closes, period: 7 })
    const rsi14 = TI.RSI.calculate({ values: closes, period: 14 })
    const rsi21 = TI.RSI.calculate({ values: closes, period: 21 })
    const rsi28 = TI.RSI.calculate({ values: closes, period: 28 })
    
    indicators.rsi7 = rsi7[rsi7.length - 1]?.toFixed(1)
    indicators.rsi14 = rsi14[rsi14.length - 1]?.toFixed(1)
    indicators.rsi21 = rsi21[rsi21.length - 1]?.toFixed(1)
    indicators.rsi28 = rsi28[rsi28.length - 1]?.toFixed(1)
    
    if (rsi14.length >= 2) {
      indicators.rsiMomentum = (rsi14[rsi14.length - 1] - rsi14[rsi14.length - 2]).toFixed(2)
      indicators.rsiSlope = ((rsi14[rsi14.length - 1] - rsi14[rsi14.length - 10]) / 10).toFixed(3)
    }
    
    if (rsi14.length >= 3) {
      const r1 = rsi14[rsi14.length - 3]
      const r2 = rsi14[rsi14.length - 2]
      const r3 = rsi14[rsi14.length - 1]
      if ((r2 > r1 && r3 < r2) || (r2 < r1 && r3 > r2)) {
        indicators.rsiDirectionChange = true
      }
    }
    
    indicators.rsiSeries = rsi14.slice(-20).map(v => parseFloat(v.toFixed(1)))
    indicators.rsiSeries7 = rsi7.slice(-20).map(v => parseFloat(v.toFixed(1)))
    indicators.rsiSeries21 = rsi21.slice(-20).map(v => parseFloat(v.toFixed(1)))
    
    // TD SEQUENTIAL (Tom DeMark)
    // Buy Setup: 9 consecutive closes < close 4 bars ago
    // Sell Setup: 9 consecutive closes > close 4 bars ago
    if (closes.length >= 9) {
      let buyCount = 0, sellCount = 0
      for (let i = closes.length - 1; i >= 4; i--) {
        if (closes[i] < closes[i - 4]) { buyCount++; sellCount = 0 }
        else if (closes[i] > closes[i - 4]) { sellCount++; buyCount = 0 }
        else { buyCount = 0; sellCount = 0 }
      }
      indicators.tdBuy = buyCount >= 9 ? 9 : buyCount
      indicators.tdSell = sellCount >= 9 ? 9 : sellCount
    }
    
    // RSI Divergence (RSI vs price) — uses indicators.rsiSeries (array)
    indicators.rsiDivergence = null
    if (closes.length >= 20 && indicators.rsiSeries && indicators.rsiSeries.length >= 20) {
      const recentPrice = closes.slice(-20)
      const recentRSI = indicators.rsiSeries.slice(-20)
      const priceSlope = recentPrice[recentPrice.length - 1] - recentPrice[0]
      const rsiSlope = recentRSI[recentRSI.length - 1] - recentRSI[0]
      if (rsiSlope > 0 && priceSlope < 0) indicators.rsiDivergence = 'BULLISH'
      else if (rsiSlope < 0 && priceSlope > 0) indicators.rsiDivergence = 'BEARISH'
    }
    
    // RSI Hidden Divergence — ALWAYS present (null/true/false)
    // Rules: bullish only fires if RSI < 55 (not overbought), bearish only if RSI > 45 (not oversold)
    indicators.rsiHDivBullish = null
    indicators.rsiHDivBearish = null
    if (closes.length >= 10 && rsi14.length >= 10) {
      const priceLast5 = closes.slice(-10, -5)
      const priceRecent5 = closes.slice(-5)
      const rsiLast5 = rsi14.slice(-10, -5)
      const rsiRecent5 = rsi14.slice(-5)
      
      const priceLL = Math.min(...priceLast5), priceLR = Math.min(...priceRecent5)
      const rsiLL = Math.min(...rsiLast5), rsiLR = Math.min(...rsiRecent5)
      const priceHH = Math.max(...priceLast5), priceHR = Math.max(...priceRecent5)
      const rsiHH = Math.max(...rsiLast5), rsiHR = Math.max(...rsiRecent5)
      
      // Current RSI value (most recent)
      const rsiCurrent = rsi14[rsi14.length - 1]
      
      // Bullish: price HL + RSI LL + RSI not overbought
      indicators.rsiHDivBullish = (priceLR > priceLL && rsiLR < rsiLL && rsiCurrent < 55)
      // Bearish: price LH + RSI HH + RSI not oversold
      indicators.rsiHDivBearish = (priceHR < priceHH && rsiHR > rsiHH && rsiCurrent > 45)
    }
    
    // VWAP (Volume Weighted Average Price) with Standard Deviation Bands
    // FIX-VWAP-24H: VWAP zakotwiczony w dobie (24 bary), nie od poczatku historii
    const VWAP_WIN = 24
    const vwapSeries = []
    for (let k = Math.max(0, closes.length - 20); k < closes.length; k++) {
      let pv = 0, vv = 0
      for (let j = Math.max(0, k - VWAP_WIN + 1); j <= k; j++) {
        const tp = (highs[j] + lows[j] + closes[j]) / 3
        const v = volumes[j] || 0
        pv += tp * v
        vv += v
      }
      vwapSeries.push(vv > 0 ? pv / vv : closes[k])
    }
    const vwapCurrent = vwapSeries[vwapSeries.length - 1]
    indicators.vwap = fmt(vwapCurrent)
    indicators.vwapSeries = vwapSeries.map(v => parseFloat(v.toFixed(2)))
    
    // VWAP Standard Deviation Bands
    if (vwapSeries.length > 0) {
        const mean = vwapSeries.reduce((a, b) => a + b, 0) / vwapSeries.length
        const squaredDiffs = vwapSeries.map(v => Math.pow(v - mean, 2))
        const avgVariance = squaredDiffs.reduce((a, b) => a + b, 0) / squaredDiffs.length
        const stdDev = Math.sqrt(avgVariance)
        const currPrice = parseFloat(closes[closes.length - 1])
        
        indicators.vwapUpper1 = fmt(vwapCurrent + stdDev)
        indicators.vwapLower1 = fmt(vwapCurrent - stdDev)
        indicators.vwapUpper2 = fmt(vwapCurrent + 2 * stdDev)
        indicators.vwapLower2 = fmt(vwapCurrent - 2 * stdDev)
        indicators.vwapStdDev = fmt(stdDev)
        
        // VWAP Retest — price bounced from VWAP band
        indicators.vwapRetest = (currPrice > indicators.vwapLower1 && currPrice < vwapCurrent) ? 0.5 : 0
        
        // VWAP Cross — price crossed VWAP
        const prevPrice = parseFloat(closes[closes.length - 2])
        indicators.vwapCrossAbove = (prevPrice < vwapCurrent && currPrice > vwapCurrent) ? 0.8 : 0
        indicators.vwapCrossBelow = (prevPrice > vwapCurrent && currPrice < vwapCurrent) ? -0.8 : 0
    }
    
    // VOLATILITY - ATR
    const atr = TI.ATR.calculate({ high: highs, low: lows, close: closes, period: 14 })
    indicators.atr = fmt(atr[atr.length - 1], 8)
    
    // VOLATILITY - Bollinger Bands
    const bb = TI.BollingerBands.calculate({ values: closes, period: 20, stdDev: 2, multiplier: 2 })
    indicators.bbUpper = fmt(bb[bb.length - 1]?.upper)
    indicators.bbMiddle = fmt(bb[bb.length - 1]?.middle)
    indicators.bbLower = fmt(bb[bb.length - 1]?.lower)
    
    // VOLUME Indicators
    // OBV (On Balance Volume)
    const obv = TI.OBV.calculate({ close: closes, volume: volumes })
    indicators.obv = obv[obv.length - 1]?.toFixed(0)
    
    // OBV Slope (normalized)
    if (closes.length >= 20 && obv.length >= 20) {
      const recentPrice = closes.slice(-20)
      const recentOBV = obv.slice(-20)
      const priceSlope = recentPrice[recentPrice.length - 1] - recentPrice[0]
      const slope = recentOBV[recentOBV.length - 1] - recentOBV[0]
      indicators.obvSlope = slope / Math.abs(parseFloat(indicators.obv)) * 100
      
      // OBV Divergence (bullish = price down, OBV up)
      if (slope > 0 && priceSlope < 0) indicators.obvDivergence = 'BULLISH'
      else if (slope < 0 && priceSlope > 0) indicators.obvDivergence = 'BEARISH'
    }
    
    // ADL (Accumulation/Distribution Line)
    const adl = []
    let prevADL = 0
    for (let i = 0; i < closes.length; i++) {
      const h = highs[i]
      const l = lows[i]
      const c = closes[i]
      const v = volumes[i]
      if (h === l) {
        adl.push(prevADL)
        continue
      }
      const mfm = ((c - l) - (h - c)) / (h - l)
      const mfv = mfm * v
      prevADL += mfv
      adl.push(prevADL)
    }
    indicators.adl = adl[adl.length - 1]?.toFixed(0)
    indicators.adlSlope = adl.length >= 20 ? parseFloat((((adl[adl.length - 1] - adl[adl.length - 20]) / 19)).toFixed(4)) : 0
    
    // ======== NOWE WSKAŹNIKI: MACD, Stochastic, BB Width, Keltner ========
    // MACD (Moving Average Convergence Divergence)
    const macdInput = { values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false }
    const macdResult = TI.MACD.calculate(macdInput)
    const macd = macdResult[macdResult.length - 1]
    indicators.macd = macd?.MACD?.toFixed(2)
    indicators.macdSignal = macd?.signal?.toFixed(2)
    indicators.macdHistogram = macd?.histogram?.toFixed(2)
    
    // Stochastic Oscillator
    const stochInput = { high: highs, low: lows, close: closes, period: 14, signalPeriod: 3, simpleMAOscillator: false, simpleMASignal: false }
    const stochResult = TI.Stochastic.calculate(stochInput)
    const stoch = stochResult[stochResult.length - 1]
    indicators.stochK = stoch?.k?.toFixed(1)
    indicators.stochD = stoch?.d?.toFixed(1)
    
    // Bollinger Band Width (volatility squeeze)
    const bbWidth = ((bb[bb.length - 1]?.upper - bb[bb.length - 1]?.lower) / bb[bb.length - 1]?.middle) * 100
    indicators.bbWidth = bbWidth?.toFixed(2)
    
    console.log('[NOWE] MACD:', indicators.macd, ', StochK:', indicators.stochK, ', BBWidth:', indicators.bbWidth)
    
    // ADL Divergence
    if (closes.length >= 20 && adl.length >= 20) {
      const recentPrice = closes.slice(-20)
      const recentADL = adl.slice(-20)
      const priceSlope = recentPrice[recentPrice.length - 1] - recentPrice[0]
      const adlSlope = recentADL[recentADL.length - 1] - recentADL[0]
      if (adlSlope > 0 && priceSlope < 0) indicators.adlDivergence = 'BULLISH'
      else if (adlSlope < 0 && priceSlope > 0) indicators.adlDivergence = 'BEARISH'
    }
    
    // Force Index
    const force = []
    for (let i = 1; i < closes.length; i++) {
      force.push((closes[i] - closes[i - 1]) * volumes[i])
    }
    // EMA of force (period 13)
    const emaForce = []
    const period = 13
    let multiplier = 2 / (period + 1)
    let avg = force.slice(0, period).reduce((a, b) => a + b, 0) / period
    for (let i = 0; i < force.length; i++) {
      if (i < period - 1) {
        emaForce.push(force.slice(0, i + 1).reduce((a, b) => a + b, 0) / (i + 1))
      } else {
        avg = (force[i] - avg) * multiplier + avg
        emaForce.push(avg)
      }
    }
    indicators.forceIndex = emaForce[emaForce.length - 1]?.toFixed(2)
    
    // Force Index Divergence
    if (closes.length >= 21 && emaForce.length >= 20) {
      const recentPrice = closes.slice(-20)
      const recentForce = emaForce.slice(-20)
      const priceSlope = recentPrice[recentPrice.length - 1] - recentPrice[0]
      const forceSlope = recentForce[recentForce.length - 1] - recentForce[0]
      if (forceSlope > 0 && priceSlope < 0) indicators.forceDivergence = 'BULLISH'
      else if (forceSlope < 0 && priceSlope > 0) indicators.forceDivergence = 'BEARISH'
    }
    
    // PIVOT POINTS (Daily support/resistance)
    if (closes.length >= 25 && highs.length >= 25 && lows.length >= 25) {
      const prevClose = closes[closes.length - 1]
      const prevHigh = highs[highs.length - 1]
      const prevLow = lows[lows.length - 1]
      
      // Classic Pivot Points
      const pp = (prevHigh + prevLow + prevClose) / 3
      const r1 = 2 * pp - prevLow
      const s1 = 2 * pp - prevHigh
      const r2 = pp + (prevHigh - prevLow)
      const s2 = pp - (prevHigh - prevLow)
      
      indicators.pivot = fmt(pp)
      indicators.r1 = fmt(r1)
      indicators.s1 = fmt(s1)
      indicators.r2 = fmt(r2)
      indicators.s2 = fmt(s2)
      const r3 = pp + (prevHigh - prevLow) * 1.5
      const s3 = pp - (prevHigh - prevLow) * 1.5
      indicators.r3 = fmt(r3)
      indicators.s3 = fmt(s3)
      
      // Fibonacci levels
      const range = prevHigh - prevLow
      indicators.fib382 = fmt(pp - range * 0.382)
      indicators.fib618 = fmt(pp - range * 0.618)
      indicators.fib786 = fmt(pp - range * 0.786)
      indicators.fibR382 = fmt(pp + range * 0.382)
      indicators.fibR618 = fmt(pp + range * 0.618)
      
      // Depth (distance from levels, normalized 0-100)
      const currentPrice = closes[closes.length - 1]
      indicators.depthFromS1 = Math.max(0, Math.min(100, 100 - Math.abs(currentPrice - s1) / range * 100))
      indicators.depthFromS2 = Math.max(0, Math.min(100, 100 - Math.abs(currentPrice - s2) / range * 100))
      indicators.depthFromS3 = Math.max(0, Math.min(100, 100 - Math.abs(currentPrice - s3) / range * 100))
      indicators.depthFromR1 = Math.max(0, Math.min(100, 100 - Math.abs(currentPrice - r1) / range * 100))
      indicators.depthFromR2 = Math.max(0, Math.min(100, 100 - Math.abs(currentPrice - r2) / range * 100))
      indicators.depthFromR3 = Math.max(0, Math.min(100, 100 - Math.abs(currentPrice - r3) / range * 100))
      
      // Price vs pivot (normalized position)
      indicators.priceVsPivot = (currentPrice - pp) / range
      indicators.priceVsS1 = (currentPrice - s1) / range
      indicators.priceVsR1 = (currentPrice - r1) / range
    }
    
    // ======== ICHIMOKU CLOUD (manual implementation) ========
    // Ichimoku: Tenkan, Kijun, Senkou A, Senkou B, Chikou
    if (closes.length >= 52 && highs.length >= 52 && lows.length >= 52) {
      // Helper: Highest High / Lowest Low for period
      const hlRange = (arr, period) => {
        const slice = arr.slice(-period)
        const high = Math.max(...slice)
        const low = Math.min(...slice)
        return { high, low }
      }
      
      // Tenkan-sen (Conversion Line) - 9 period
      const tenkan9 = hlRange(highs, 9)
      indicators.ichimokuTenkan = ((tenkan9.high + tenkan9.low) / 2).toFixed(2)
      
      // Kijun-sen (Base Line) - 26 period
      const kijun26 = hlRange(highs, 26)
      indicators.ichimokuKijun = ((kijun26.high + kijun26.low) / 2).toFixed(2)
      
      // Senkou Span A (Leading Span A) - (Tenkan + Kijun) / 2, shifted forward 26
      const tenkanVal = parseFloat(indicators.ichimokuTenkan)
      const kijunVal = parseFloat(indicators.ichimokuKijun)
      indicators.ichimokuSenkouA = ((tenkanVal + kijunVal) / 2).toFixed(2)
      
      // Senkou Span B (Leading Span B) - 52 period, shifted forward 26
      const senkou52 = hlRange(highs, 52)
      indicators.ichimokuSenkouB = ((senkou52.high + senkou52.low) / 2).toFixed(2)
      
      // Chikou Span (Lagging Span) - Close, shifted back 26
      indicators.ichimokuChikou = closes[closes.length - 26]?.toFixed(2)
      
      // Cloud (Kumo) - Tenkan vs Kijun for trend direction
      if (tenkanVal > kijunVal) {
        indicators.ichimokuTrend = 'BULLISH' // Tenkan above Kijun = bullish
      } else if (tenkanVal < kijunVal) {
        indicators.ichimokuTrend = 'BEARISH' // Tenkan below Kijun = bearish
      } else {
        indicators.ichimokuTrend = 'NEUTRAL'
      }
      
      // Cloud color (Senkou A vs Senkou B)
      const senkouA = parseFloat(indicators.ichimokuSenkouA)
      const senkouB = parseFloat(indicators.ichimokuSenkouB)
      if (senkouA > senkouB) {
        indicators.ichimokuCloud = 'GREEN' // Bullish cloud
      } else if (senkouA < senkouB) {
        indicators.ichimokuCloud = 'RED' // Bearish cloud
      } else {
        indicators.ichimokuCloud = 'NEUTRAL'
      }
    }
    
    // ======== SUPERTREND ========
    // Supertrend: ATR-based trend indicator (period 10, multiplier 3)
    if (closes.length >= 11 && highs.length >= 11 && lows.length >= 11) {
      const atrPeriod = 10
      const multiplier = 3
      const atrCalc = TI.ATR.calculate({ high: highs, low: lows, close: closes, period: atrPeriod })
      if (atrCalc.length > 0) {
        const currentATR = atrCalc[atrCalc.length - 1]
        const prevATR = atrCalc[atrCalc.length - 2] || currentATR
        const hl2 = (highs[highs.length - 1] + lows[lows.length - 1]) / 2
        const prevHL2 = (highs[highs.length - 2] + lows[lows.length - 2]) / 2
        
        const upper = hl2 + (multiplier * currentATR)
        const lower = hl2 - (multiplier * currentATR)
        const prevUpper = prevHL2 + (multiplier * prevATR)
        const prevLower = prevHL2 - (multiplier * prevATR)
        
        const close = closes[closes.length - 1]
        
        if (close > upper && close > prevUpper) {
          indicators.supertrend = 'UP'
          indicators.supertrendSignal = 'BUY'
        } else if (close < lower && close < prevLower) {
          indicators.supertrend = 'DOWN'
          indicators.supertrendSignal = 'SELL'
        } else {
          indicators.supertrend = 'RANGE'
          indicators.supertrendSignal = '-'
        }
        indicators.supertrendUpper = upper.toFixed(2)
        indicators.supertrendLower = lower.toFixed(2)
      }
    }
    
    // ======== PARABOLIC SAR ========
    // Parabolic SAR: reversal points (af 0.02, afMax 0.2)
    if (closes.length >= 2 && highs.length >= 2 && lows.length >= 2) {
      let sar = lows[0]
      let trend = highs[0] > lows[0] ? 'UP' : 'DOWN'
      let ep = trend === 'UP' ? highs[0] : lows[0]
      let acceleration = 0.02
      const af = 0.02
      const afMax = 0.2
      
      for (let i = 1; i < closes.length; i++) {
        if (trend === 'UP') {
          sar = sar + acceleration * (ep - sar)
          sar = Math.min(sar, lows[i - 1])
          sar = Math.min(sar, lows[i])
          if (highs[i] > ep) {
            ep = highs[i]
            acceleration = Math.min(acceleration + af, afMax)
          }
          if (lows[i] < sar) {
            trend = 'DOWN'
            sar = ep
            ep = lows[i]
            acceleration = af
          }
        } else {
          sar = sar + acceleration * (ep - sar)
          sar = Math.max(sar, highs[i - 1])
          sar = Math.max(sar, highs[i])
          if (lows[i] < ep) {
            ep = lows[i]
            acceleration = Math.min(acceleration + af, afMax)
          }
          if (highs[i] > sar) {
            trend = 'UP'
            sar = ep
            ep = highs[i]
            acceleration = af
          }
        }
      }
      
      indicators.parabolicSAR = sar.toFixed(4)
      indicators.parabolicTrend = trend
      const close = closes[closes.length - 1]
      if (trend === 'UP' && close < sar) {
        indicators.parabolicSignal = 'SELL'
      } else if (trend === 'DOWN' && close > sar) {
        indicators.parabolicSignal = 'BUY'
      } else {
        indicators.parabolicSignal = '-'
      }
    }
    
    // Diagnostyka P0 (26.11.2026): dowód, że bar formujący nie wszedł do wskaźników.
    indicators._candles_used = candles.length
    indicators._forming_dropped = formingDropped
    indicators._last_candle_ts = candles.length ? Number(candles[candles.length - 1][0]) : null
    indicators._last_candle_closed = true
    res.json(indicators)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Ichimoku History Endpoint - dla backtestow
app.get('/ichimoku-history/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params
    const timeframe = req.query.timeframe || '3h'
    const limitParam = req.query.limit
    const limit = limitParam ? parseInt(limitParam) : null // null = all available
    
    // Validate
    const dataDir = path.join(__dirname, 'data', symbol.toUpperCase())
    if (!fs.existsSync(dataDir)) {
      return res.status(404).json({ error: 'Token not found' })
    }
    
    // Load 1h data
    // P0 (2026-10-29, D4): zrodlo = perp.hyperliquid (decyzja Artema 29.10 19:58),
    // tak samo jak /indicators. Wczesniej endpoint czytal binance_perp — ten sam
    // wskaznik liczony z dwoch roznych zrodel.
    const hlPath = path.join(dataDir, 'perp', 'hyperliquid', '1h', 'data.json')
    let candles = []
    if (fs.existsSync(hlPath)) {
      candles = JSON.parse(fs.readFileSync(hlPath, 'utf-8'))
    }
    if (candles.length < 52) {
      const perpPath = path.join(dataDir, 'perp', 'binance_perp', '1h', 'data.json')
      if (fs.existsSync(perpPath)) {
        candles = JSON.parse(fs.readFileSync(perpPath, 'utf-8'))
      }
    }
    if (candles.length < 52) {
      const spotPath = path.join(dataDir, 'spot', 'binance', '1h', 'data.json')
      if (fs.existsSync(spotPath)) {
        candles = JSON.parse(fs.readFileSync(spotPath, 'utf-8'))
      }
    }
    if (candles.length < 52) {
      return res.status(400).json({ error: 'Not enough data' })
    }
    
    candles.sort((a, b) => a[0] - b[0])
    
    // Aggregate to 3h if needed
    let aggregated = []
    if (timeframe === '3h') {
      // P0 (2026-10-29): po timestampie UTC (jak /indicators), nie po indeksie.
      // dropForming: ostatni punkt historii musi byc ZAMKNIETY kubel — wczesniej
      // historia konczyla sie otwartym kublem (ts 21:00, "zamkniety? False").
      aggregated = aggregate1hTo3hByTimestamp(candles, { dropForming: true })
    } else {
      aggregated = candles
    }
    
    // Calculate Ichimoku for each point in history
    const history = []
    const maxPoints = aggregated.length - 52
    const needed = limit ? Math.min(limit, maxPoints) : maxPoints
    
    for (let i = 52; i < aggregated.length && i < 52 + needed; i++) {
      const subset = aggregated.slice(0, i + 1)
      const highs = subset.map(c => parseFloat(c[2])).filter(x => !isNaN(x))
      const lows = subset.map(c => parseFloat(c[3])).filter(x => !isNaN(x))
      const closes = subset.map(c => parseFloat(c[4])).filter(x => !isNaN(x) && x > 0)
      
      if (highs.length < 52 || lows.length < 52 || closes.length < 52) continue
      
      // RSI calculation (14 period)
      let rsi = null
      if (closes.length >= 15) {
        const rsiPeriod = 14
        const recentCloses = closes.slice(-rsiPeriod - 1)
        let gains = 0, losses = 0
        for (let j = 1; j < recentCloses.length; j++) {
          const diff = recentCloses[j] - recentCloses[j-1]
          if (diff > 0) gains += diff
          else losses -= diff
        }
        const avgGain = gains / rsiPeriod
        const avgLoss = losses / rsiPeriod
        const rs = avgLoss > 0 ? avgGain / avgLoss : 100
        rsi = (100 - (100 / (1 + rs))).toFixed(1)
      }
      
      // Helper
      const hlRange = (arr, period) => {
        const slice = arr.slice(-period)
        return { high: Math.max(...slice), low: Math.min(...slice) }
      }
      
      const tenkan9 = hlRange(highs, 9)
      const kijun26 = hlRange(highs, 26)
      const senkou52 = hlRange(highs, 52)
      
      const tenkanVal = (tenkan9.high + tenkan9.low) / 2
      const kijunVal = (kijun26.high + kijun26.low) / 2
      const senkouA = (tenkanVal + kijunVal) / 2
      const senkouB = (senkou52.high + senkou52.low) / 2
      const chikou = closes[closes.length - 26]
      
      const currentPrice = closes[closes.length - 1]
      const distanceToKijun = currentPrice > 0 ? ((currentPrice - kijunVal) / kijunVal * 100).toFixed(2) : null
      
      history.push({
        time: aggregated[i][0],
        price: currentPrice?.toFixed(2),
        tenkan: tenkanVal.toFixed(2),
        kijun: kijunVal.toFixed(2),
        senkouA: senkouA.toFixed(2),
        senkouB: senkouB.toFixed(2),
        chikou: chikou?.toFixed(2),
        rsi,
        distanceToKijun,
        trend: tenkanVal > kijunVal ? 'BULLISH' : tenkanVal < kijunVal ? 'BEARISH' : 'NEUTRAL',
        cloud: senkouA > senkouB ? 'GREEN' : senkouA < senkouB ? 'RED' : 'NEUTRAL'
      })
    }
    
    const historySlice = limit ? history.slice(-limit) : history
    res.json({ symbol, timeframe, count: history.length, history: historySlice })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Kronos Prediction Endpoint
app.get('/predict/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params
    const timeframe = req.query.timeframe || '1h'
    
    const pythonScript = path.join(__dirname, '..', '..', 'Kronos', 'predict_api.py')
    
    const { spawn } = await import('child_process')
    
    const result = await new Promise((resolve, reject) => {
      const proc = spawn('python3', [pythonScript, symbol, timeframe], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env }
      })
      let output = ''
      proc.stdout.on('data', d => output += d.toString())
      proc.stderr.on('data', d => console.error('Kronos:', d.toString()))
      proc.on('close', code => {
        if (code === 0) resolve(output)
        else reject(new Error('Kronos exit ' + code))
      })
    })
    
    const predictions = JSON.parse(result)
    res.json({ symbol, timeframe, predictions })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// OI z historią - dla screenera
app.get('/oi/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params
    
    // Pobierz aktualne OI z HL
    const data = await getMetaAndAssetCtxs()
    const universe = data[0].universe || []
    const assets = data[1] || []
    const idx = universe.findIndex(u => u.name.toUpperCase() === symbol?.toUpperCase())
    
    let oiNow = null, priceNow = null
    
    if (idx >= 0 && assets[idx]) {
      const asset = assets[idx]
      oiNow = parseFloat(asset.openInterest || 0)
      priceNow = parseFloat(asset.markPx || asset.prevDayPx || 0)
    }
    
    // Wczytaj historię z pliku
    const oiFile = path.join(DATA_DIR, symbol.toUpperCase(), 'oi_history', 'data.json')
    let oiHistory = []
    if (fs.existsSync(oiFile)) {
      oiHistory = JSON.parse(fs.readFileSync(oiFile, 'utf-8'))
    }
    
    // === Rozszerzone metryki OI ===
    const now = Date.now()
    const dayAgoSec = Math.floor(now / 1000) - 24 * 60 * 60
    const weekAgoSec = Math.floor(now / 1000) - 7 * 24 * 60 * 60
    const monthAgoSec = Math.floor(now / 1000) - 30 * 24 * 60 * 60
    
    // OI history (ostatnie 30 dni dla obliczeń) - tylko wpisy z .oi i .time
    const withOI = oiHistory.filter(r => r && r.time && r.oi)
    const last30d = withOI.filter(r => r.time > monthAgoSec)
    const oiArray = last30d.map(r => r.oi)
    const priceArray = last30d.map(r => r.price).filter(p => p > 0)
    
    // Średnia OI
    const avgOI = oiArray.length > 0 ? oiArray.reduce((s, v) => s + v, 0) / oiArray.length : null
    const pctFromAvg = oiNow && avgOI ? ((oiNow - avgOI) / avgOI * 100) : null
    
    // Max/Min OI (30D)
    const maxOI = oiArray.length > 0 ? Math.max(...oiArray) : null
    const minOI = oiArray.length > 0 ? Math.min(...oiArray) : null
    const pctFromMax = maxOI ? ((oiNow - maxOI) / maxOI * 100) : null
    const pctFromMin = minOI ? ((oiNow - minOI) / minOI * 100) : null
    
    // Volatility OI (std deviation / mean)
    let volatility = null
    if (oiArray.length > 1 && avgOI) {
      const squaredDiffs = oiArray.map(v => Math.pow(v - avgOI, 2))
      const variance = squaredDiffs.reduce((s, v) => s + v, 0) / oiArray.length
      const stdDev = Math.sqrt(variance)
      volatility = (stdDev / avgOI) * 100
    }
    
    // Trend OI (prosta regresja na ostatnich 7 dniach)
    let trend = null
    const last7dOI = withOI.filter(r => r.time > weekAgoSec).slice(-20)
    if (last7dOI.length >= 2) {
      const n = last7dOI.length
      const sumX = (n * (n - 1)) / 2
      const sumY = last7dOI.reduce((s, r) => s + r.oi, 0)
      const sumXY = last7dOI.reduce((s, r, i) => s + i * r.oi, 0)
      const sumX2 = (n - 1) * (2 * n - 1) / 3
      const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX)
      const avgY = sumY / n
      trend = avgY > 0 ? (slope / avgY) * 100 : null // % change per period
    }
    
    // Korelacja OI vs Cena
    let correlation = null
    if (oiArray.length >= 5 && priceArray.length === oiArray.length) {
      const n = oiArray.length
      const avgPrice = priceArray.reduce((s, v) => s + v, 0) / n
      
      const num = oiArray.reduce((s, oi, i) => s + (oi - avgOI) * (priceArray[i] - avgPrice), 0)
      const denOi = Math.sqrt(oiArray.reduce((s, oi) => s + Math.pow(oi - avgOI, 2), 0))
      const denPrice = Math.sqrt(priceArray.reduce((s, p) => s + Math.pow(p - avgPrice, 2), 0))
      correlation = (denOi * denPrice > 0) ? num / (denOi * denPrice) : null
    }
    
    // Placeholder dla szczytów/dołków (do rozbudowy)
    const peaks = [] // [{time, oi}, ...]
    const troughs = [] // [{time, oi}, ...]
    
    // Dane do sparkline (ostatnie 30 punktów)
    const sparkline = oiHistory.map(r => ({ time: r.time, oi: r.oi, price: r.price }))
    
    // Sprawdź czy dane są świeże (< 24h)
    const lastRecord = oiHistory[oiHistory.length - 1]
    const isFresh = lastRecord && (now - lastRecord.time) < 24 * 60 * 60 * 1000
    
    res.json({
      symbol,
      oi: oiNow,
      oiUSD: oiNow && priceNow ? oiNow * priceNow : null,
      price: priceNow,
      // Nowe metryki
      avgOI,
      pctFromAvg,
      maxOI,
      minOI,
      pctFromMax,
      pctFromMin,
      volatility,
      trend,
      correlation,
      peaks, // placeholder
      troughs, // placeholder
      sparkline,
      // Legacy (zachowaj dla kompatybilności)
      oi1d: oiNow && withOI.find(r => r.time <= dayAgoSec) ? 
        ((oiNow - withOI.find(r => r.time <= dayAgoSec).oi) / withOI.find(r => r.time <= dayAgoSec).oi * 100) : null,
      oi30d: avgOI && oiNow ? ((oiNow - avgOI) / avgOI * 100) : null,
      isFresh,
      historyCount: withOI.length,
      lastUpdate: lastRecord ? new Date(lastRecord.time).toISOString() : null
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Orderbook metrics - hourly snapshots
// Normalize k-token symbols to UPPERCASE for internal lookups
const OB_SYMBOL_MAP = {
  'kBONK': 'KBONK', 'kFLOKI': 'KFLOKI', 'kLUNC': 'KLUNC',
  'kNEIRO': 'KNEIRO', 'kPEPE': 'KPEPE', 'kSHIB': 'KSHIB'
}
const getObSymbol = (sym) => OB_SYMBOL_MAP[sym] || sym

app.get('/ob/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params
    const obSymbol = getObSymbol(symbol)
    const hourFile = path.join(DATA_DIR, '_orderbook', obSymbol, 'data.json')
    
    if (!fs.existsSync(hourFile)) {
      // Try direct orderbook.json with normalized symbol
      const obFile = path.join(DATA_DIR, obSymbol, 'orderbook.json')
      if (!fs.existsSync(obFile)) {
        return res.json({ error: 'No orderbook data' })
      }
      const ob = JSON.parse(fs.readFileSync(obFile, 'utf-8'))
      const bids = ob.bids || []
      const asks = ob.asks || []
      const bestBid = parseFloat(bids[0]?.px || 0)
      const bestAsk = parseFloat(asks[0]?.px || 0)
      const mid = (bestBid + bestAsk) / 2
      const spread = bestAsk - bestBid
      const imbalance = 50 // Can't calculate without full depth
      return res.json({
        symbol: obSymbol,
        current: { mid, spread, spreadPct: spread/mid*100, bidDepth: 0, askDepth: 0, imbalance },
        historyCount: 0
      })
    }
    const hourData = JSON.parse(fs.readFileSync(hourFile, 'utf-8'))
    const current = hourData[hourData.length - 1] || {}
    const hourAgo = hourData.find(r => r.time < Date.now() - 55*60*1000)
    const imbalance1h = hourAgo ? current.imbalance - hourAgo.imbalance : null
    
    res.json({
      symbol: obSymbol,
      current,
      imbalance1h,
      history: hourData.slice(-24), // last 24 hours
      historyCount: hourData.length
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Full Orderbook History (imbalance) - all records
app.get('/ob-history/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params
    const hourFile = path.join(DATA_DIR, '_orderbook', symbol.toUpperCase(), 'data.json')
    
    if (!fs.existsSync(hourFile)) {
      return res.json({ symbol, sparkline: [], historyCount: 0 })
    }
    
    const hourData = JSON.parse(fs.readFileSync(hourFile, 'utf-8'))
    
    // Create sparkline from all history
    const sparkline = hourData.map(r => ({
      time: r.time,
      imbalance: r.imbalance,
      mid: r.mid
    }))
    
    res.json({
      symbol,
      sparkline,
      historyCount: hourData.length
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// OI dla wszystkich tokenów - z bazy (bez HL API)
app.get('/oi-all', async (req, res) => {
  // DEPRECATED (30.11.2026): surowe serie OI = 95,8 MB / ~13 s. Domyślnie summary
  // per token (~20 KB). Surowa seria nadal dostępna pod /oi-all?full=1
  res.set('Deprecation', 'true')
  res.set('Link', '</api/v1/oi/summary>; rel="successor-version"')
  if (String(req.query.full) !== '1') {
    res.set('Warning', '299 - "GET /oi-all jest przestarzale: tryb summary. Uzyj /api/v1/oi/summary (surowe serie: /oi-all?full=1)"')
    try {
      const s = await oiSummary.getOiSummary({ ttl: 60000 })
      return res.json(s.byToken)
    } catch (e) {
      return res.status(500).json({ error: e.message })
    }
  }
  try {
    const oiDir = path.join(DATA_DIR)
    const results = {}
    
    if (!fs.existsSync(oiDir)) return res.json(results)
    
    const tokens = fs.readdirSync(oiDir).filter(f => {
      const stat = fs.statSync(path.join(oiDir, f))
      return stat.isDirectory()
    })
    
    for (const token of tokens) {
      const oiFile = path.join(oiDir, token, 'oi_history', 'data.json')
      if (!fs.existsSync(oiFile)) continue
      
      const oiHistory = JSON.parse(fs.readFileSync(oiFile, 'utf-8'))
      if (oiHistory.length === 0) continue
      
      // Use last record WITH OI (not orderbook record)
      const lastRecordWithOI = [...oiHistory].reverse().find(r => r && r.oi)
      const lastRecord = oiHistory[oiHistory.length - 1]
      const lastPrice = lastRecord?.price || lastRecord?.last || 0
      const oiNow = lastRecordWithOI?.oi || null
      
      // Oblicz zmiany z historii
      const now = Date.now()
      const dayAgoSec = Math.floor(now / 1000) - 24 * 60 * 60
      const weekAgoSec = Math.floor(now / 1000) - 7 * 24 * 60 * 60
      const monthAgoSec = Math.floor(now / 1000) - 30 * 24 * 60 * 60
      
      // Nowe metryki (takie jak w /oi/:symbol) - tylko z .oi i .time
      const withOI = oiHistory.filter(r => r && r.time && r.oi)
      const last30d = withOI.filter(r => r.time > monthAgoSec)
      const oiArray = last30d.map(r => r.oi)
      const priceArray = last30d.map(r => r.price).filter(p => p > 0)
      
      const avgOI = oiArray.length > 0 ? oiArray.reduce((s, v) => s + v, 0) / oiArray.length : null
      const pctFromAvg = oiNow && avgOI ? ((oiNow - avgOI) / avgOI * 100) : null
      const maxOI = oiArray.length > 0 ? Math.max(...oiArray) : null
      const minOI = oiArray.length > 0 ? Math.min(...oiArray) : null
      
      let volatility = null
      if (oiArray.length > 1 && avgOI) {
        const squaredDiffs = oiArray.map(v => Math.pow(v - avgOI, 2))
        const variance = squaredDiffs.reduce((s, v) => s + v, 0) / oiArray.length
        const stdDev = Math.sqrt(variance)
        volatility = (stdDev / avgOI) * 100
      }
      
      // Trend
      let trend = null
      const last7dOI = withOI.filter(r => r.time > weekAgoSec).slice(-20)
      if (last7dOI.length >= 2) {
        const n = last7dOI.length
        const sumX = (n * (n - 1)) / 2
        const sumY = last7dOI.reduce((s, r) => s + r.oi, 0)
        const sumXY = last7dOI.reduce((s, r, i) => s + i * r.oi, 0)
        const sumX2 = (n - 1) * (2 * n - 1) / 3
        const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX)
        const avgY = sumY / n
        trend = avgY > 0 ? (slope / avgY) * 100 : null
      }
      
      // Correlation
      let correlation = null
      if (oiArray.length >= 5 && priceArray.length === oiArray.length) {
        const n = oiArray.length
        const avgPrice = priceArray.reduce((s, v) => s + v, 0) / n
        const num = oiArray.reduce((s, oi, i) => s + (oi - avgOI) * (priceArray[i] - avgPrice), 0)
        const denOi = Math.sqrt(oiArray.reduce((s, oi) => s + Math.pow(oi - avgOI, 2), 0))
        const denPrice = Math.sqrt(priceArray.reduce((s, p) => s + Math.pow(p - avgPrice, 2), 0))
        correlation = (denOi * denPrice > 0) ? num / (denOi * denPrice) : null
      }
      
      // Sparkline for table
      const sparkline = withOI.map(r => ({ time: r.time, oi: r.oi, price: r.price }))
      
      const yesterday = withOI.find(r => r.time <= dayAgoSec)
      const oi1d = yesterday ? ((lastRecord.oi - yesterday.oi) / yesterday.oi * 100) : null
      
      results[token] = {
        oi: lastRecord.oi,
        oiUSD: lastRecord.oi * lastPrice,
        price: lastPrice,
        // Nowe metryki
        avgOI,
        pctFromAvg,
        maxOI,
        minOI,
        volatility,
        trend,
        correlation,
        sparkline,
        // Legacy
        oi1d,
        oi30d: avgOI && oiNow ? ((oiNow - avgOI) / avgOI * 100) : null,
        isFresh: (now - lastRecord.time) < 24 * 60 * 60 * 1000,
        historyCount: oiHistory.length,
        lastUpdate: new Date(lastRecord.time).toISOString()
      }
    }
    
    res.json(results)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Money Flow - sector OI aggregation (multi-timeframe: 1D, 7D, 30D)
// ─── MONEY FLOW v3 (2026-10-25) — dodane: funding i wolumen per grupa ──────────
// Ten sam model co v2 (ważenie po OI×cena, z-score względem zmienności grupy),
// plus: wolumen USD (świece HL: 1h dla 1d/7d, 1d dla 30d) i funding (średnia ważona OI,
// źródło: endpoint /funding = /hl-funding z Hyperliquid, mapa SYMBOL -> stawka).
const MF_VOL_SRC = { '1d': '1h', '7d': '1h', '30d': '1d' }

function mfLoadCandles(token, tf) {
  const f = path.join(ROOT_DIR, 'data', token, 'perp', 'hyperliquid', tf, 'data.json')
  if (!fs.existsSync(f)) return null
  try {
    const rows = JSON.parse(fs.readFileSync(f, 'utf-8'))
    return rows.filter(r => Array.isArray(r) && r.length >= 6 && r[4] > 0)
      .map(r => ({ t: Number(r[0]), c: Number(r[4]), v: Number(r[5]) }))
      .sort((a, b) => a.t - b.t)
  } catch { return null }
}

// wolumen USD w oknie (t-h, t] — lista świec posortowana rosnąco
function mfVolumeWindow(rec, t, h) {
  if (!rec || rec.length === 0) return null
  let s = 0, n = 0
  for (let i = rec.length - 1; i >= 0; i--) {
    const r = rec[i]
    if (r.t > t) continue
    if (r.t <= t - h) break
    s += r.v * r.c; n++
  }
  return n > 0 ? s : null
}

// funding: pobrany z endpointu /funding (ten sam co dashboard HL); błąd => pusta mapa
async function mfFundingMap() {
  try {
    const r = await fetch('http://127.0.0.1:' + PORT + '/funding')
    const d = await r.json()
    return (d && typeof d === 'object' && !d.error) ? d : {}
  } catch { return {} }
}

// ─── MONEY FLOW v3 (2026-10-25): OI+cena (v2) + wolumen USD + funding ─────────
// ─── SEKTORY (sectors.json) — jedno źródło prawdy (decyzja PM 2026-11-29) ────
// 12 sektorów × 179 tokenów; plik <DATA_DIR>/sectors.json, walidacja względem
// <DATA_DIR>/universe.json przy starcie. Naruszenie => GŁOŚNY błąd (stderr + errors[]).
const MF_SECTORS = loadSectors({ dataDir: path.join(ROOT_DIR, 'data') })
const MF_SECTOR_ERRORS = MF_SECTORS.errors
const MF_UNASSIGNED = MF_SECTORS.unassigned
const MF_GROUPS = MF_SECTORS.groups
if (MF_UNASSIGNED.length) {
  // Amendment PM (30.11): token z universe.json bez sektora NIE wywala silnika —
  // trafia do kosza INNE, flaga „nieprzypisane: N” w UI + dzienny raport listy.
  const rep = writeUnassignedDailyReport({ dataDir: path.join(ROOT_DIR, 'data'), unassigned: MF_UNASSIGNED })
  console.warn('[MONEY-FLOW][SECTORS][WARN] ' + MF_UNASSIGNED.length + ' tokenów bez sektora → kosz INNE: ' + MF_UNASSIGNED.join(', '))
  if (rep.written) console.warn('[MONEY-FLOW][SECTORS][WARN] dzienny raport nieprzypisanych: ' + rep.file)
}
if (MF_SECTOR_ERRORS.length) {
  console.error('==================================================================')
  console.error('[MONEY-FLOW][SECTORS][FATAL] walidacja <DATA_DIR>/sectors.json NIE przeszła — ' + MF_SECTOR_ERRORS.length + ' błędów')
  for (const e of MF_SECTOR_ERRORS) console.error('[MONEY-FLOW][SECTORS][FATAL]   ' + e)
  console.error('[MONEY-FLOW][SECTORS][FATAL] błędy są zwracane w /money-flow → errors[]')
  console.error('==================================================================')
} else {
  const nTok = Object.values(MF_GROUPS).reduce((s, g) => s + g.tokens.length, 0)
  console.log('[MONEY-FLOW][SECTORS] OK: ' + Object.keys(MF_GROUPS).length + ' sektorów / ' + nTok + ' tokenów (źródło: <DATA_DIR>/sectors.json)')
}
const MF_TF = { '1d': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 }
const MF_TOL_MS = 90 * 60 * 1000
const MF_LOOKBACK_MS = 180 * 86400000
const MF_STEP_MS = 3600000
const MF_CACHE_MS = 5 * 60 * 1000
let mfCache = { ts: 0, data: null }
let mfInFlight = null

function mfLoadSeries(token) {
  const f = path.join(ROOT_DIR, 'data', token, 'oi_history', 'data.json')
  if (!fs.existsSync(f)) return null
  let raw
  try { raw = JSON.parse(fs.readFileSync(f, 'utf-8')) } catch { return null }
  const rec = raw
    .filter(r => r && r.time && r.oi > 0 && (r.price || r.last) > 0)
    .map(r => ({ t: Number(r.time), oi: Number(r.oi), p: Number(r.price || r.last) }))
    .sort((a, b) => a.t - b.t)
  return rec.length ? rec : null
}

function mfNearest(rec, t) {
  if (!rec || rec.length === 0) return null
  let lo = 0, hi = rec.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (rec[mid].t < t) lo = mid + 1; else hi = mid
  }
  let best = rec[lo]
  if (lo > 0 && Math.abs(rec[lo - 1].t - t) < Math.abs(best.t - t)) best = rec[lo - 1]
  return Math.abs(best.t - t) <= MF_TOL_MS ? best : null
}

// zmiana grupy OI i ceny między (t-h) a t — tylko tokeny z danymi w obu punktach
function mfDelta(gSeries, t, h) {
  let wSum = 0, wPct = 0, oiNow = 0, oiPast = 0, n = 0
  for (const tok of Object.keys(gSeries)) {
    const a = mfNearest(gSeries[tok], t)
    const b = a ? mfNearest(gSeries[tok], t - h) : null
    if (!a || !b || b.p <= 0 || b.oi <= 0) continue
    const pct = (a.p - b.p) / b.p * 100
    const w = a.oi * a.p
    wSum += w; wPct += w * pct
    oiNow += a.oi * a.p; oiPast += b.oi * b.p
    n++
  }
  if (n === 0 || wSum === 0 || oiPast === 0) return null
  return { n, price: wPct / wSum, oi: (oiNow / oiPast - 1) * 100 }
}

// wolumen USD grupy w oknie h, zmiana vs poprzedni okres tej samej długości
function mfVolDelta(gCandles, t, h, tf) {
  let cur = 0, prev = 0, n = 0
  for (const tok of Object.keys(gCandles)) {
    const c = mfVolumeWindow(gCandles[tok], t, h)
    const p = mfVolumeWindow(gCandles[tok], t - h, h)
    if (c == null || p == null || p <= 0) continue
    cur += c; prev += p; n++
  }
  if (n === 0 || prev === 0) return null
  return { n, volChange: (cur / prev - 1) * 100 }
}

function mfStd(xs) {
  if (xs.length < 2) return 0
  const m = xs.reduce((s, x) => s + x, 0) / xs.length
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length)
}

function mfInterpret(zO, zP) {
  const aO = Math.abs(zO), aP = Math.abs(zP)
  if (aO < 0.5 && aP < 0.5) return { key: 'stabilnie', text: 'Stabilnie', color: '#6e7681' }
  const m = Math.max(aO, aP)
  const strength = m >= 1.5 ? 'silnie' : m >= 0.5 ? 'umiarkowanie' : 'słabo'
  let key, base, color
  if (zO >= 0 && zP >= 0)     { key = 'longs_open'; base = 'Longs open'; color = '#4ade80' }
  else if (zO >= 0 && zP < 0) { key = 'short_sqz';  base = 'Short sqz';  color = '#f87171' }
  else if (zO < 0 && zP >= 0) { key = 'short_cov';  base = 'Short cov';  color = '#fbbf24' }
  else                        { key = 'long_liq';   base = 'Long liq';   color = '#fbbf24' }
  return { key, text: `${base} · ${strength}`, color }
}

// ─── ROTACJA SEKTORÓW (karta t_5858fe89, 30.11.2026) ─────────────────────────
// Warstwa CZYSTO ODCZYTOWA nad istniejącą matematyką przepływów: nic tutaj nie
// zmienia mfDelta / mfNearest / mfLoadSeries / mfVolumeWindow — korzysta wyłącznie
// z gotowych pól categories[g][tf] (zOi, zPrice, priceChange, tokens, share).
//
//  flow_z[TF]  = średnia zOi i zPrice tego horyzontu — TA SAMA definicja co kolumna
//                "flow_z" w UI (src/layers.js → sectorFlowZ), więc etykieta w API
//                i liczba w tabeli nie mogą się rozjechać.
//  rs_vs_core  = priceChange sektora − priceChange CORE (pkt proc.), 1d/7d/30d
//  rotation    = {flow_z_1d, flow_z_7d, flow_z_30d, rs_vs_core_7d, label, rank_inflow, state}
//                label: inflow gdy flow_z_7d >= +1, outflow gdy <= -1, inaczej neutral
//                state: z zOi/zPrice 7d — NEW_LONGS / LONG_LIQ / SHORT_ADD / SHORT_COVER / NEUTRAL
//                rank_inflow: 1 = największy napływ kapitału (flow_z_7d) wśród sektorów
//  summary     = {risk_on_score, top_inflow, top_outflow, note, breadth_note, breadth, regime}
//                risk_on_score = średnia flow_z_7d ważona liczbą tokenów × 25, obcięta do [-100,100]
const MF_CORE_KEY = 'CORE'
const MF_ROT_THRESH = 1.0
const MF_R2 = x => Math.round(x * 100) / 100
const MF_R1 = x => Math.round(x * 10) / 10

function mfFlowZ(cat, tf) {
  const p = cat && cat[tf]
  if (!p) return null
  const zo = Number(p.zOi), zp = Number(p.zPrice)
  if (!Number.isFinite(zo) || !Number.isFinite(zp)) return null
  return (zo + zp) / 2
}

function mfRotState(cat, tf) {
  const p = cat && cat[tf]
  if (!p) return 'NEUTRAL'
  const zo = Number(p.zOi), zp = Number(p.zPrice)
  if (!Number.isFinite(zo) || !Number.isFinite(zp)) return 'NEUTRAL'
  if (zo > 0 && zp > 0) return 'NEW_LONGS'
  if (zo < 0 && zp < 0) return 'LONG_LIQ'
  if (zo > 0 && zp < 0) return 'SHORT_ADD'
  if (zo < 0 && zp > 0) return 'SHORT_COVER'
  return 'NEUTRAL'
}

function mfRotLabel(z) {
  if (!Number.isFinite(z)) return 'neutral'
  if (z >= MF_ROT_THRESH) return 'inflow'
  if (z <= -MF_ROT_THRESH) return 'outflow'
  return 'neutral'
}

function mfSig(z) {
  return Number.isFinite(z) ? (z >= 0 ? '+' : '-') + Math.abs(z).toFixed(1) + 'σ' : 'brak danych'
}

/**
 * Dopisuje do każdego sektora `rs_vs_core` i `rotation` (mutacja categories)
 * i zwraca {summary, sectors}. Zero zmian w istniejących polach przepływów.
 */
function mfBuildRotation(categories) {
  const core = categories[MF_CORE_KEY]
  const rows = Object.keys(categories).map(g => {
    const cat = categories[g]
    const rs = {}
    for (const tf of Object.keys(MF_TF)) {
      const a = Number(cat[tf] && cat[tf].priceChange)
      const b = Number(core && core[tf] && core[tf].priceChange)
      rs[tf] = (Number.isFinite(a) && Number.isFinite(b)) ? MF_R1(a - b) : null
    }
    cat.rs_vs_core = { '1d': rs['1d'], '7d': rs['7d'], '30d': rs['30d'] }
    return {
      key: g, cat,
      z1: mfFlowZ(cat, '1d'), z7: mfFlowZ(cat, '7d'), z30: mfFlowZ(cat, '30d'),
      rs7: rs['7d'],
      w: Array.isArray(cat.tokens) ? cat.tokens.length : 0,
    }
  })

  // rank_inflow: 1 = największy napływ (flow_z_7d malejąco); brak danych => null
  const ordered = rows.filter(r => Number.isFinite(r.z7)).sort((a, b) => b.z7 - a.z7)
  const rank = new Map(ordered.map((r, i) => [r.key, i + 1]))

  for (const r of rows) {
    r.cat.rotation = {
      flow_z_1d: r.z1 == null ? null : MF_R2(r.z1),
      flow_z_7d: r.z7 == null ? null : MF_R2(r.z7),
      flow_z_30d: r.z30 == null ? null : MF_R2(r.z30),
      rs_vs_core_7d: r.rs7,
      label: mfRotLabel(r.z7),
      rank_inflow: rank.has(r.key) ? rank.get(r.key) : null,
      state: mfRotState(r.cat, '7d'),
    }
  }

  // risk_on_score = średnia flow_z_7d ważona liczbą tokenów × 25, obcięta do [-100, 100]
  let wSum = 0, wTot = 0
  for (const r of rows) {
    if (!Number.isFinite(r.z7) || !r.w) continue
    wSum += r.z7 * r.w; wTot += r.w
  }
  const wAvg = wTot > 0 ? wSum / wTot : null
  const riskOn = wAvg == null ? null : Math.max(-100, Math.min(100, MF_R1(wAvg * 25)))

  const inflow = ordered.filter(r => r.cat.rotation.label === 'inflow')
  const outflow = ordered.filter(r => r.cat.rotation.label === 'outflow').reverse()
  const best = ordered.length ? ordered[0] : null
  const worst = ordered.length ? ordered[ordered.length - 1] : null

  let note
  if (inflow.length && outflow.length) {
    note = 'kapitał wychodzi z ' + outflow[0].key + ' (' + mfSig(outflow[0].z7) + ') do ' +
      inflow[0].key + ' (' + mfSig(inflow[0].z7) + ')'
  } else if (inflow.length) {
    note = 'kapitał napływa do ' + inflow[0].key + ' (' + mfSig(inflow[0].z7) +
      '), wyraźnego odpływu nie ma (najsłabiej ' + (worst ? worst.key + ' ' + mfSig(worst.z7) : 'brak danych') + ')'
  } else if (outflow.length) {
    note = 'kapitał wychodzi z ' + outflow[0].key + ' (' + mfSig(outflow[0].z7) +
      '), wyraźnego napływu nie ma (najmocniej ' + (best ? best.key + ' ' + mfSig(best.z7) : 'brak danych') + ')'
  } else if (best && worst) {
    note = 'brak wyraźnej rotacji — wszystkie sektory w paśmie ±1σ (najmocniej ' + best.key + ' ' +
      mfSig(best.z7) + ', najsłabiej ' + worst.key + ' ' + mfSig(worst.z7) + ')'
  } else {
    note = 'brak danych do oceny rotacji (flow_z_7d nieobliczalne)'
  }

  const regime = riskOn == null ? 'brak danych'
    : riskOn >= 25 ? 'risk-on' : riskOn <= -25 ? 'risk-off' : 'mieszany'
  const breadth = {
    inflow: inflow.length, outflow: outflow.length,
    neutral: rows.length - inflow.length - outflow.length, sectors: rows.length,
  }
  const breadthNote = 'napływ ' + breadth.inflow + '/' + breadth.sectors +
    (inflow.length ? ' (' + inflow.map(r => r.key).join(', ') + ')' : '') +
    ' · odpływ ' + breadth.outflow + '/' + breadth.sectors +
    (outflow.length ? ' (' + outflow.map(r => r.key).join(', ') + ')' : '') +
    ' · neutralnie ' + breadth.neutral + '/' + breadth.sectors + ' · rynek ' + regime

  return {
    summary: {
      risk_on_score: riskOn,
      top_inflow: inflow.length ? inflow[0].key : (best ? best.key : null),
      top_outflow: outflow.length ? outflow[0].key : (worst ? worst.key : null),
      note,
      breadth_note: breadthNote,
      breadth,
      regime,
    },
    sectors: rows,
  }
}
async function mfCompute() {
  const series = {}, candles = { '1h': {}, '1d': {} }
  let mfLoadTick = 0
  for (const def of Object.values(MF_GROUPS)) {
    for (const tok of def.tokens) {
      if ((++mfLoadTick % 20) === 0) await new Promise(r => setImmediate(r))
      if (!(tok in series)) { const s = mfLoadSeries(tok); if (s) series[tok] = s }
      for (const tf of ['1h', '1d']) {
        const key = tok + '|' + tf
        if (!(key in candles[tf])) { const c = mfLoadCandles(tok, tf); if (c) candles[tf][tok] = c }
      }
    }
  }
  const funding = await mfFundingMap()

  const now = Date.now()
  const grid = []
  for (let t = now - MF_LOOKBACK_MS; t <= now; t += MF_STEP_MS) grid.push(t)

  const categories = {}
  const oiNotional = {}
  let totalOi = 0

  for (const [g, def] of Object.entries(MF_GROUPS)) {
    const gSeries = {}, gCandles1h = {}, gCandles1d = {}
    def.tokens.forEach(tok => {
      if (series[tok]) gSeries[tok] = series[tok]
      if (candles['1h'][tok]) gCandles1h[tok] = candles['1h'][tok]
      if (candles['1d'][tok]) gCandles1d[tok] = candles['1d'][tok]
    })

    let oiNow = 0, fundW = 0, fundSum = 0, fundN = 0
    Object.keys(gSeries).forEach(tok => {
      const a = mfNearest(gSeries[tok], now)
      if (a) oiNow += a.oi * a.p
    })
    // funding: średnia ważona OI×cena (tokeny z danymi w mapie)
    Object.keys(gSeries).forEach(tok => {
      const f = funding[tok]
      const a = mfNearest(gSeries[tok], now)
      if (f == null || !a) return
      const w = a.oi * a.p
      fundW += w; fundSum += f * w; fundN++
    })
    oiNotional[g] = oiNow
    totalOi += oiNow

    categories[g] = {
      label: def.label,
      tokens: def.tokens,
      coverage: `${Object.keys(gSeries).length}/${def.tokens.length}`,
      fundingAvg: fundN && fundW > 0 ? Math.round(fundSum / fundW * 1e6) / 1e4 : null,
      fundingN: fundN,
    }

    for (const [tf, h] of Object.entries(MF_TF)) {
      const cur = mfDelta(gSeries, now, h)
      const srcCandles = MF_VOL_SRC[tf] === '1d' ? gCandles1d : gCandles1h
      const vol = mfVolDelta(srcCandles, now, h, tf)

      const sP = [], sO = [], sV = []
      let mfTick = 0
      for (const t of grid) {
        if ((++mfTick & 255) === 0) await new Promise(r => setImmediate(r))
        const d = mfDelta(gSeries, t, h)
        if (d) { sP.push(d.price); sO.push(d.oi) }
        const v = mfVolDelta(srcCandles, t, h, tf)
        if (v) sV.push(v.volChange)
      }
      const stdP = mfStd(sP), stdO = mfStd(sO), stdV = mfStd(sV)
      const zO = cur && stdO > 0 ? cur.oi / stdO : 0
      const zP = cur && stdP > 0 ? cur.price / stdP : 0
      const zV = vol && stdV > 0 ? vol.volChange / stdV : 0
      const iv = mfInterpret(zO, zP)
      categories[g][tf] = {
        oiChange: cur ? Math.round(cur.oi * 10) / 10 : 0,
        priceChange: cur ? Math.round(cur.price * 10) / 10 : 0,
        volChange: vol ? Math.round(vol.volChange * 10) / 10 : 0,
        zOi: Math.round(zO * 100) / 100,
        zPrice: Math.round(zP * 100) / 100,
        zVol: Math.round(zV * 100) / 100,
        typical: { oi: Math.round(stdO * 10) / 10, price: Math.round(stdP * 10) / 10, vol: Math.round(stdV * 10) / 10 },
        flow: zO <= -1 ? '← wypływa' : zO >= 1 ? '→ napływa' : '',
        key: iv.key,
        interpretation: iv.text,
        color: iv.color,
      }
    }
  }

  for (const g of Object.keys(categories)) {
    categories[g].share = totalOi > 0 ? Math.round(oiNotional[g] / totalOi * 1000) / 10 : 0
  }

  // rotacja sektorów (karta t_5858fe89) — czysto odczytowo, po policzeniu 1d/7d/30d
  const mfRot = mfBuildRotation(categories)

  return {
    categories,
    updated: new Date().toISOString(),
    sectors_source: path.join(ROOT_DIR, 'data', 'sectors.json'),
    sectors_count: Object.keys(MF_GROUPS).length,
    sectors_tokens: Object.values(MF_GROUPS).reduce((s, g) => s + g.tokens.length, 0),
    unassigned: MF_UNASSIGNED,
    unassigned_count: MF_UNASSIGNED.length,
    errors: MF_SECTOR_ERRORS,
    summary: mfRot.summary,
    method: {
      lookback_days: 180,
      tolerance_min: 90,
      thresholds: 'słabo <0,5σ · umiarkowanie 0,5–1,5σ · silnie >1,5σ (σ = zmienność grupy w tym horyzoncie)',
      horizons: Object.keys(MF_TF),
      volume_source: 'świece HL: 1h (1d, 7d), 1d (30d)',
      funding_source: '/funding (Hyperliquid), średnia ważona OI×cena',
      rotation_model: 'flow_z = (zOi+zPrice)/2 · label ±1σ (7d) · rs_vs_core = priceChange − CORE · risk_on_score = ważona flow_z_7d × 25 (clip ±100)',
    },
  }
}

app.get('/money-flow', async (req, res) => {
  try {
    // migawka precompute (cron */5): zimny start ~16 s → ~5 ms
    if (String(req.query.refresh) !== '1') {
      const snap = readSnapshot('money_flow.json')
      if (snap) return res.json(snap)
    }
    if (!mfCache.data || Date.now() - mfCache.ts > MF_CACHE_MS) {
      // single-flight: jedno przeliczenie na raz (179 tokenów × 3 horyzonty)
      if (!mfInFlight) {
        mfInFlight = (async () => {
          const data = await mfCompute()
          mfCache = { ts: Date.now(), data }
          return data
        })().finally(() => { mfInFlight = null })
      }
      await mfInFlight
    }
    res.json(mfCache.data)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ─── GET /api/v1/rotation (karta t_5858fe89, 30.11.2026) ──────────────────────
// Alias warstwy rotacji dla UI/triage: te same dane co {categories[g].rotation,
// categories[g].rs_vs_core, summary} w /money-flow, tylko spłaszczone do listy
// sektorów posortowanej po rank_inflow. Czyta migawkę precompute (cron */5),
// więc odpowiedź jest rzędu milisekund (bramka H1: < 0.3 s na /money-flow).
//
// Migawka sprzed wdrożenia rotacji nie ma `summary` — wtedy rotację liczymy
// z jej `categories` (ta sama funkcja mfBuildRotation, sekcja sektorów), bez
// ponownego przeliczania 179 tokenów. Dopiero brak migawki = przeliczenie przez
// mfCompute (ścieżka jak w /money-flow, z single-flight).
let mfRotCache = { key: null, data: null }

function mfRotEnsure(data) {
  if (!data || !data.categories) return null
  const first = data.categories[Object.keys(data.categories)[0]]
  if (data.summary && first && first.rotation) return data
  // migawka bez rotacji: liczymy ją z gotowych pól categories (mfBuildRotation
  // mutuje kopię, więc plik/migawka zostają nietknięte)
  const copy = JSON.parse(JSON.stringify(data))
  const rot = mfBuildRotation(copy.categories)
  copy.summary = copy.summary || rot.summary
  return copy
}

function mfRotationPayload(data) {
  data = mfRotEnsure(data)
  if (!data) return null
  const built = data.built_at || data.updated || null
  if (mfRotCache.data && mfRotCache.key === built) return mfRotCache.data
  const cats = data.categories || {}
  const sectors = Object.keys(cats).map(g => {
    const c = cats[g] || {}
    const rot = c.rotation || {}
    const rs = c.rs_vs_core || {}
    const p7 = c['7d'] || {}
    return {
      key: g,
      name: c.label != null ? c.label : g,
      label: rot.label == null ? null : rot.label,                 // inflow | outflow | neutral (flow_z_7d)
      rank_inflow: rot.rank_inflow == null ? null : rot.rank_inflow, // 1 = największy napływ
      state: rot.state == null ? null : rot.state,                 // NEW_LONGS | LONG_LIQ | SHORT_ADD | SHORT_COVER | NEUTRAL
      flow_z_1d: rot.flow_z_1d == null ? null : rot.flow_z_1d,
      flow_z_7d: rot.flow_z_7d == null ? null : rot.flow_z_7d,
      flow_z_30d: rot.flow_z_30d == null ? null : rot.flow_z_30d,
      rs_vs_core_1d: rs['1d'] == null ? null : rs['1d'],
      rs_vs_core_7d: rs['7d'] == null ? null : rs['7d'],
      rs_vs_core_30d: rs['30d'] == null ? null : rs['30d'],
      oiChange_7d: p7.oiChange == null ? null : p7.oiChange,
      priceChange_7d: p7.priceChange == null ? null : p7.priceChange,
      zOi_7d: p7.zOi == null ? null : p7.zOi,
      zPrice_7d: p7.zPrice == null ? null : p7.zPrice,
      tokens: Array.isArray(c.tokens) ? c.tokens.length : null,
      coverage: c.coverage == null ? null : c.coverage,
      share: c.share == null ? null : c.share,
    }
  }).sort((a, b) => {
    const ra = a.rank_inflow == null ? 1e6 : a.rank_inflow
    const rb = b.rank_inflow == null ? 1e6 : b.rank_inflow
    return (ra - rb) || String(a.key).localeCompare(String(b.key))
  })

  const out = {
    ts: built,
    summary: data.summary || null,
    sectors,
    sectors_count: sectors.length,
    sectors_tokens: data.sectors_tokens == null ? null : data.sectors_tokens,
    unassigned_count: data.unassigned_count == null ? null : data.unassigned_count,
    errors: Array.isArray(data.errors) ? data.errors : [],
    source: '/money-flow',
    built_at: built,
    method: {
      flow_z: 'średnia zOi i zPrice horyzontu — ta sama definicja co kolumna flow_z w UI',
      label: 'inflow gdy flow_z_7d >= +1, outflow gdy <= -1, inaczej neutral',
      rs_vs_core: 'priceChange sektora − priceChange CORE (pkt proc.)',
      state: 'z zOi/zPrice 7d: NEW_LONGS(+O,+P) LONG_LIQ(-O,-P) SHORT_ADD(+O,-P) SHORT_COVER(-O,+P)',
      risk_on_score: 'średnia flow_z_7d ważona liczbą tokenów × 25, obcięta do [-100, 100]',
      rank_inflow: '1 = największy napływ kapitału (flow_z_7d) wśród sektorów',
    },
  }
  mfRotCache = { key: built, data: out }
  return out
}

app.get('/api/v1/rotation', async (req, res) => {
  try {
    let data = null
    if (String(req.query.refresh) !== '1') data = readSnapshot('money_flow.json')
    if (!data || !data.categories) {
      if (!mfCache.data || Date.now() - mfCache.ts > MF_CACHE_MS) {
        if (!mfInFlight) {
          mfInFlight = (async () => {
            const d = await mfCompute()
            mfCache = { ts: Date.now(), data: d }
            return d
          })().finally(() => { mfInFlight = null })
        }
        await mfInFlight
      }
      data = mfCache.data
    }
    const payload = mfRotationPayload(data)
    if (!payload || !payload.sectors.length) {
      return res.status(503).json({ ok: false, error: 'brak danych money-flow', ts: null, summary: null, sectors: [] })
    }
    res.json(payload)
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message })
  }
})
// [ACCEPT-C3 2026-11-30] Legacy scoring SMA98 (pola scalp/swing) USUNIETY.
// Zrodlo prawdy: GET /api/v1/score/batch -> osie {trend, extremity, flow} w -100..+100.
// Trasy zostaja jako 410 Gone, zeby stare wywolania dostawaly jawny komunikat (nie 500/cisze).
const smaScoresGone = (res, what) => res.status(410).json({
  ok: false,
  error: 'gone',
  deprecated: what,
  message: 'Scoring 9 wskaznikow (scalp/swing) usuniety — zastapiony przez /api/v1/score/batch (osie trend/extremity/flow).',
  replaced_by: '/api/v1/score/batch',
})
app.get('/sma-scores/all', (req, res) => smaScoresGone(res, '/sma-scores/all'))
app.get('/sma-scores/:symbol', (req, res) => smaScoresGone(res, '/sma-scores/:symbol'))

// Metrics bulk - zwraca spot + perp + vsBTC dla WSZYSTKICH tokenów
// v3.21: VOL aggregated from ALL sources (binance, bybit, hyperliquid), not just Binance
app.get('/metrics-bulk', async (req, res) => {
  try {
    // migawka precompute (cron */5): ~7 s → ~5 ms
    if (String(req.query.refresh) !== '1') {
      const snap = readSnapshot('metrics_bulk.json')
      if (snap) return res.json(snap)
    }
    const DATA_DIR = path.join(__dirname, 'data')
    // Note: k-tokens (kBONK, kSHIB etc.) are kept here but they have real data in their folders.
    // We process them as regular tokens so k-token lookups work (sources uses lowercase like kBONK).
    // A separate UPPERCASE version (KBONK, KSHIB) may exist with OI-only data - that's normal.
    const SYSTEM_FOLDERS = new Set(['_orderbook', 'dominance', 'oi_history', 'sessions_cache', 'perp', 'spot'])
    const tokens = universeList().filter(f => {
      try { return fs.statSync(path.join(DATA_DIR, f)).isDirectory() } catch { return false }
    })
    
    const results = {}
    const now = Date.now()
    
    // Pobierz BTC dla vsBTC
    let btcPrice = 0
    let btcPrice1hAgo = 0
    let btcPrice7d = 0
    try {
      const btcFile = path.join(DATA_DIR, 'BTC', 'spot', 'binance', '1h', 'data.json')
      if (fs.existsSync(btcFile)) {
        const btcCandles = JSON.parse(fs.readFileSync(btcFile, 'utf-8'))
        btcPrice = parseFloat(btcCandles[btcCandles.length - 1]?.[4]) || 0
        btcPrice1hAgo = parseFloat(btcCandles[btcCandles.length - 2]?.[4]) || 0
        btcPrice7d = btcCandles.length >= 169 ? parseFloat(btcCandles[btcCandles.length - 169]?.[4]) : 0
      }
    } catch {}
    
    // v3.21: List of all possible sources per type
    // Order matters for change24h/price priority: binance first (most reliable)
    // v3.21 update: add okx + bitget to perp, hyperliquid spot already present
    const SPOT_SOURCES = ['binance', 'bybit', 'hyperliquid']
    const PERP_SOURCES = ['binance_perp', 'bybit', 'hyperliquid', 'okx', 'bitget']
    // v3.21: Track per-source VOL totals for DatabaseSummary (VOL row)
    const volBySource = {
      'perp/binance_perp': { sum: 0, count: 0 },
      'perp/bybit':        { sum: 0, count: 0 },
      'perp/hyperliquid':  { sum: 0, count: 0 },
      'perp/okx':          { sum: 0, count: 0 },
      'perp/bitget':       { sum: 0, count: 0 },
      'spot/binance':      { sum: 0, count: 0 },
      'spot/hyperliquid':  { sum: 0, count: 0 },
    }
    
    for (let __i = 0; __i < tokens.length; __i++) {
      const token = tokens[__i]
      // perf 30.11.2026: oddaj sterowanie co 8 tokenów (blokada event loopa ~3-5 s)
      if ((__i & 1) === 0) await new Promise(r => setImmediate(r))
      const result = { symbol: token }
      
      // === SPOT (aggregate ALL sources: binance + hyperliquid) ===
      // v3.21: Read vol from each source, sum together. Use primary source (binance) for price/change.
      let spotCandles = [] // primary candles (for change/price/candleCount/lastUpdate)
      let spotChange24h = null, spotVol24h = 0, spotCurrentPrice = null
      let spotYearlyAvg = 0
      const spotSourceDetails = {} // per-source stats for debugging
      // v3.xx: volRatio = vol24h / EMA20d (exponentially-weighted 20-period avg)
      const calcEma20d = (vols) => {
        if (!vols || vols.length < 20) return null
        const k = 2 / 21
        let ema = vols.slice(0, 20).reduce((a, b) => a + b, 0) / 20
        for (let i = 20; i < vols.length; i++) ema = vols[i] * k + ema * (1 - k)
        return ema
      }
      let spotEma20d = null

      for (const source of SPOT_SOURCES) {
        // Try standard path: token/spot/binance/1h/ and fallback: token/binance_spot/1h/
        let spotFile = path.join(DATA_DIR, token, 'spot', source, '1h', 'data.json')
        if (!fs.existsSync(spotFile) && source === 'binance') {
          spotFile = path.join(DATA_DIR, token, 'binance_spot', '1h', 'data.json')
        }
        if (!fs.existsSync(spotFile)) continue
        try {
          const candles = JSON.parse(fs.readFileSync(spotFile, 'utf-8'))
          if (candles.length < 24) continue
          
          // Primary source (binance first) used for change24h, currentPrice, lastUpdate
          if (spotCandles.length === 0) spotCandles = candles
          
          const currentPrice = parseFloat(candles[candles.length - 1]?.[4]) || 0
          const prevClose = parseFloat(candles[candles.length - 24]?.[4]) || 0
          const change24h = prevClose > 0 ? ((currentPrice - prevClose) / prevClose) * 100 : null
          
          // Aggregate vol24h across sources
          let vol24h = 0
          for (let i = Math.max(0, candles.length - 24); i < candles.length; i++) {
            vol24h += (parseFloat(candles[i]?.[5]) || 0) * (parseFloat(candles[i]?.[4]) || 0)
          }
          spotVol24h += vol24h
          // v3.21: per-source tracking for DatabaseSummary VOL row
          const spotSourceKey = 'spot/' + source
          if (volBySource[spotSourceKey] && vol24h > 0) {
            volBySource[spotSourceKey].sum += vol24h
            volBySource[spotSourceKey].count++
          }
          
          // yearlyAvg per source (sum USD vol across all candles / days)
          let totalVol = 0
          for (let i = 0; i < candles.length; i++) {
            totalVol += (parseFloat(candles[i]?.[5]) || 0) * (parseFloat(candles[i]?.[4]) || 0)
          }
          const daysOfData = Math.max(1, Math.floor(candles.length / 24))
          spotYearlyAvg += totalVol / daysOfData / 365
          
          spotSourceDetails[source] = { vol24h, change24h, currentPrice, candleCount: candles.length }
        } catch {}
      }
      
      // Use primary source (first found) values for change24h and currentPrice
      if (spotCandles.length >= 24) {
        spotCurrentPrice = parseFloat(spotCandles[spotCandles.length - 1]?.[4]) || 0
        const prevClose = parseFloat(spotCandles[spotCandles.length - 24]?.[4]) || 0
        spotChange24h = prevClose > 0 ? ((spotCurrentPrice - prevClose) / prevClose) * 100 : null
      } else {
        spotVol24h = null
        spotYearlyAvg = 0
        spotEma20d = null
      }
      // v3.xx: EMA-20d volume — aggregate candle volumes from ALL sources, consistent 20-period window
      let allSpotVols = []
      for (const source of SPOT_SOURCES) {
        let sf = path.join(DATA_DIR, token, 'spot', source, '1h', 'data.json')
        if (!fs.existsSync(sf) && source === 'binance') sf = path.join(DATA_DIR, token, 'binance_spot', '1h', 'data.json')
        if (!fs.existsSync(sf)) continue
        try {
          const cs = JSON.parse(fs.readFileSync(sf, 'utf-8'))
          for (let i = 0; i < Math.min(20, cs.length); i++) {
            allSpotVols[i] = (allSpotVols[i] || 0) + (parseFloat(cs[cs.length - 1 - i]?.[5]) || 0)
          }
        } catch {}
      }
      spotEma20d = calcEma20d(allSpotVols)
      const spotVolRatio = spotEma20d > 0 ? parseFloat((spotVol24h / spotEma20d).toFixed(2)) : (spotYearlyAvg > 0 ? (spotVol24h / spotYearlyAvg) : null)
      
      // === PERP (aggregate ALL sources: binance_perp + bybit + hyperliquid) ===
      let perpCandles = [] // primary for change/price
      let perpChange24h = null, perpVol24h = 0
      let perpYearlyAvg = 0
      let perpEma20d = null
      const perpSourceDetails = {}
      
      for (const source of PERP_SOURCES) {
        const perpFile = path.join(DATA_DIR, token, 'perp', source, '1h', 'data.json')
        if (!fs.existsSync(perpFile)) continue
        try {
          const candles = JSON.parse(fs.readFileSync(perpFile, 'utf-8'))
          if (candles.length < 24) continue
          
          if (perpCandles.length === 0) perpCandles = candles
          
          const currentPrice = parseFloat(candles[candles.length - 1]?.[4]) || 0
          const prevClose = parseFloat(candles[candles.length - 24]?.[4]) || 0
          const change24h = prevClose > 0 ? ((currentPrice - prevClose) / prevClose) * 100 : null
          
          let vol24h = 0
          for (let i = Math.max(0, candles.length - 24); i < candles.length; i++) {
            vol24h += (parseFloat(candles[i]?.[5]) || 0) * (parseFloat(candles[i]?.[4]) || 0)
          }
          perpVol24h += vol24h
          // v3.21: per-source tracking for DatabaseSummary VOL row
          const perpSourceKey = 'perp/' + source
          if (volBySource[perpSourceKey] && vol24h > 0) {
            volBySource[perpSourceKey].sum += vol24h
            volBySource[perpSourceKey].count++
          }
          
          let totalVol = 0
          for (let i = 0; i < candles.length; i++) {
            totalVol += (parseFloat(candles[i]?.[5]) || 0) * (parseFloat(candles[i]?.[4]) || 0)
          }
          const daysOfData = Math.max(1, Math.floor(candles.length / 24))
          perpYearlyAvg += totalVol / daysOfData / 365
          
          perpSourceDetails[source] = { vol24h, change24h, currentPrice, candleCount: candles.length }
        } catch {}
      }
      
      if (perpCandles.length >= 24) {
        const perpCurrentPrice = parseFloat(perpCandles[perpCandles.length - 1]?.[4]) || 0
        const prevClose = parseFloat(perpCandles[perpCandles.length - 24]?.[4]) || 0
        perpChange24h = prevClose > 0 ? ((perpCurrentPrice - prevClose) / prevClose) * 100 : null
      } else {
        perpVol24h = null
        perpYearlyAvg = 0
        perpEma20d = null
      }
      // v3.xx: EMA-20d perp volume — aggregate candle volumes from ALL sources, consistent 20-period window
      let allPerpVols = []
      for (const source of PERP_SOURCES) {
        const pf = path.join(DATA_DIR, token, 'perp', source, '1h', 'data.json')
        if (!fs.existsSync(pf)) continue
        try {
          const cs = JSON.parse(fs.readFileSync(pf, 'utf-8'))
          for (let i = 0; i < Math.min(20, cs.length); i++) {
            allPerpVols[i] = (allPerpVols[i] || 0) + (parseFloat(cs[cs.length - 1 - i]?.[5]) || 0)
          }
        } catch {}
      }
      perpEma20d = calcEma20d(allPerpVols)
      const perpVolRatio = perpEma20d > 0 ? parseFloat((perpVol24h / perpEma20d).toFixed(2)) : (perpYearlyAvg > 0 ? (perpVol24h / perpYearlyAvg) : null)
      
      // === vsBTC RELATIVE (token performance vs BTC) ===
      let vsBtc1h = null
      let vsBtc7d = null
      
      // Use spotCandles if available, otherwise fall back to perpCandles (for tokens without spot market like BSV)
      const priceCandles = spotCandles.length >= 2 ? spotCandles : perpCandles
      const priceCandles7d = spotCandles.length >= 169 ? spotCandles : perpCandles
      
      // Get token change 1h
      let tokenChange1h = null
      if (priceCandles.length >= 2) {
        const priceNow = parseFloat(priceCandles[priceCandles.length - 1]?.[4]) || 0
        const price1hAgo = parseFloat(priceCandles[priceCandles.length - 2]?.[4]) || 0
        if (priceNow > 0 && price1hAgo > 0) {
          tokenChange1h = ((priceNow / price1hAgo) - 1) * 100
        }
      }
      
      // Get BTC change 1h
      let btcChange1h = null
      if (btcPrice > 0 && btcPrice1hAgo > 0) {
        btcChange1h = ((btcPrice / btcPrice1hAgo) - 1) * 100
      }
      
      // vsBTC 1h = token change - BTC change (relative performance)
      if (tokenChange1h !== null && btcChange1h !== null) {
        vsBtc1h = tokenChange1h - btcChange1h
      }
      
      // vsBTC 7d: compare 7-day relative changes
      const candles7dNeeded = 169
      if (priceCandles7d.length >= candles7dNeeded) {
        const price7dAgo = parseFloat(priceCandles7d[priceCandles7d.length - 169]?.[4]) || 0
        const priceNow = parseFloat(priceCandles7d[priceCandles7d.length - 1]?.[4]) || 0
        let tokenChange7d = null
        if (priceNow > 0 && price7dAgo > 0) {
          tokenChange7d = ((priceNow / price7dAgo) - 1) * 100
        }
        
        // Get BTC 7d change
        let btcChange7d = null
        if (btcPrice7d > 0 && btcPrice > 0) {
          btcChange7d = ((btcPrice / btcPrice7d) - 1) * 100
        }
        
        if (tokenChange7d !== null && btcChange7d !== null) {
          vsBtc7d = tokenChange7d - btcChange7d
        }
      }
      
      // === HL (HyperLiquid perp) ===
      const hlFile = path.join(DATA_DIR, token, 'perp', 'hyperliquid', '1h', 'data.json')
      let hlCurrentPrice = null
      let hlLastTs = null
      if (fs.existsSync(hlFile)) {
        try {
          const hlCandles = JSON.parse(fs.readFileSync(hlFile, 'utf-8'))
          hlCurrentPrice = parseFloat(hlCandles[hlCandles.length - 1]?.[4]) || null
          hlLastTs = hlCandles[hlCandles.length - 1]?.[0] || null
        } catch {}
      }
      
      // === Build result ===
      result.spot = {
        currentPrice: spotCurrentPrice,
        change24h: spotChange24h,
        vol24h: spotVol24h || null,
        yearlyAvg: spotYearlyAvg || null,
        volRatio: spotVolRatio,
        sources: Object.keys(spotSourceDetails)  // v3.21: which sources contributed
      }
      result.perp = {
        currentPrice: perpCandles.length > 0 ? parseFloat(perpCandles[perpCandles.length - 1]?.[4]) || null : null,
        change24h: perpChange24h,
        vol24h: perpVol24h || null,
        yearlyAvg: perpYearlyAvg || null,
        volRatio: perpVolRatio,
        sources: Object.keys(perpSourceDetails)  // v3.21: which sources contributed
      }
      result.hl = {
        currentPrice: hlCurrentPrice
      }
      result.vsBtc1h = vsBtc1h
      result.vsBtc7d = vsBtc7d
      result.candleCount = spotCandles.length
      // v4: fallback na perp / HL 1h — tokeny HL-only (PONS, USELESS) nie mają spot
      result.lastUpdate = spotCandles[spotCandles.length - 1]?.[0] || perpCandles[perpCandles.length - 1]?.[0] || hlLastTs || null
      // v3.21: Flag if token has data but zero vol across all sources
      result.zeroVol = (spotVol24h === 0 || spotVol24h === null) && (perpVol24h === 0 || perpVol24h === null)
      
      results[token] = result
      
      // Also store mixed-case alias for k-tokens (filesystem: KBONK, sources: kBONK)
      // Only add alias if the current result has data (prevents KBONK null from overwriting kBONK data)
      // v4: alias tylko gdy lowercase-nazwa jest w universe (KAS/KAITO to prawdziwe tokeny HL, nie k-tokeny)
      if (token.startsWith('K') && token.length > 1 && result.spot?.currentPrice != null && isInUniverse('k' + token.slice(1))) {
        results['k' + token.slice(1)] = result  // KBONK → kBONK, KSHIB → kSHIB
      }
    }
    
    // v3.21: Build summary with per-source VOL averages for DatabaseSummary
    const volSummary = {}
    for (const [sourceKey, agg] of Object.entries(volBySource)) {
      volSummary[sourceKey] = agg.count > 0 ? agg.sum / agg.count : null
    }
    // HL total = perp/hyperliquid + spot/hyperliquid
    const hlPerpAvg = volBySource['perp/hyperliquid'].count > 0 ? volBySource['perp/hyperliquid'].sum / volBySource['perp/hyperliquid'].count : null
    const hlSpotAvg = volBySource['spot/hyperliquid'].count > 0 ? volBySource['spot/hyperliquid'].sum / volBySource['spot/hyperliquid'].count : null
    volSummary['hl'] = (hlPerpAvg != null || hlSpotAvg != null) 
      ? ((hlPerpAvg || 0) + (hlSpotAvg || 0)) / ((hlPerpAvg ? 1 : 0) + (hlSpotAvg ? 1 : 0))
      : null
    // binance spot is just spot/binance
    volSummary['binance_spot'] = volBySource['spot/binance'].count > 0 ? volBySource['spot/binance'].sum / volBySource['spot/binance'].count : null
    
    res.json({ tokens: results, summary: { volBySource: volSummary } })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// === Timer: Auto-snapshot HL co 15 minut ===
async function autoSnapshotHL() {
  try {
    const oiData = await getMetaAndAssetCtxs()
    const universe = oiData[0]?.universe || []
    
    const assets = oiData[1] || []
    
    let saved = 0
    // Pobierz OI + Cena + Wolumen + CANDLES dla WSZYSTKICH tokenow z bazie
    for (const asset of universe) {
      const symbol = asset.name
      const idx = universe.findIndex(u => u.name === symbol)
      if (!isInUniverse(symbol) || idx < 0 || !assets[idx]) continue
      
      const a = assets[idx]
      // 1. Zapisz OI
      const oiRec = {
        time: Date.now(),
        oi: parseFloat(a.openInterest || 0),
        price: parseFloat(a.markPx || a.prevDayPx || 0),
        volume24h: parseFloat(a.volume || 0)
      }
      const oiDir = path.join(DATA_DIR, symbol, 'oi_history')
      if (!fs.existsSync(oiDir)) fs.mkdirSync(oiDir, { recursive: true })
      const oiFile = path.join(oiDir, 'data.json')
      let oiHistory = []
      if (fs.existsSync(oiFile)) {
        try { oiHistory = JSON.parse(fs.readFileSync(oiFile, 'utf-8')) } catch {}
      }
      oiHistory.push(oiRec)
      if (oiHistory.length > 10000) oiHistory = oiHistory.slice(-10000)
      fs.writeFileSync(oiFile, JSON.stringify(oiHistory))
      
      // 2. Pobierz CANDLES z HL
      for (const tf of ['15m', '1h', '1d']) {
        try {
          const tfDir = path.join(DATA_DIR, symbol, 'perp', 'hyperliquid', tf)
          if (!fs.existsSync(tfDir)) fs.mkdirSync(tfDir, { recursive: true })
          const dataFile = path.join(tfDir, 'data.json')
          
          const body = JSON.stringify({ 
            type: 'candleSnapshot', 
            req: { coin: symbol, interval: tf, startTime: Date.now() - 90*24*60*60*1000, limit: 1000 }
          })
          const r = await fetch('https://api.hyperliquid.xyz/info', { 
            method: 'POST', 
            headers: { 'Content-Type': 'application/json' }, 
            body 
          })
          const candles = await r.json()
          if (!Array.isArray(candles) || candles.length === 0) continue
          
          let existing = []
          if (fs.existsSync(dataFile)) {
            try { existing = JSON.parse(fs.readFileSync(dataFile, 'utf-8')) } catch {}
          }
          const existingTimes = new Set(existing.map(c => c[0]))
          const newCandles = candles.filter(c => !existingTimes.has(c.t))
          if (newCandles.length > 0) {
            const merged = [...existing, ...newCandles.map(c => [c.t, parseFloat(c.o), parseFloat(c.h), parseFloat(c.l), parseFloat(c.c), parseFloat(c.v)])].sort((a, b) => a[0] - b[0])
            fs.writeFileSync(dataFile, JSON.stringify(merged))
            saved++
          }
        } catch {}
      }
    }
    console.log('HL Auto-snapshot: OI + candles for', universe.length, 'tokens, saved:', saved)
  } catch (e) {
    console.log('Auto-snapshot error:', e.message)
  }
}

// autoSnapshotHL teraz w Update All
// === Timer: OI History (teraz w Update All) ===
async function saveOIHistoryAll() {
  let saved = 0
  let eligible = 0
  try {
    const oiData = await getMetaAndAssetCtxs()
    const universe = oiData[0]?.universe || []
    
    const assets = oiData[1] || []
    
    for (const asset of universe) {
      const symbol = asset.name
      const idx = universe.findIndex(u => u.name === symbol)
      if (isInUniverse(symbol) && idx >= 0 && assets[idx]) {
        eligible++
        const a = assets[idx]
        const oiRec = {
          time: Date.now(),
          oi: parseFloat(a.openInterest || 0),
          price: parseFloat(a.markPx || a.prevDayPx || 0)
        }
        const oiDir = path.join(DATA_DIR, symbol, 'oi_history')
        if (!fs.existsSync(oiDir)) fs.mkdirSync(oiDir, { recursive: true })
        const oiFile = path.join(oiDir, 'data.json')
        
        let oiHistory = []
        if (fs.existsSync(oiFile)) {
          try { oiHistory = JSON.parse(fs.readFileSync(oiFile, 'utf-8')) } catch {}
        }
        const lastRec = oiHistory[oiHistory.length - 1]
        if (!lastRec || lastRec.time < oiRec.time - 60000) {
          oiHistory.push(oiRec)
          // Bez limitu - zachowaj wszystko
          fs.writeFileSync(oiFile, JSON.stringify(oiHistory))
          saved++
        }
      }
    }
    console.log('OI History snapshot saved for', universe.length, 'tokens')
    // `count` = pokrycie (ile tokenow przetworzono); `saved` = nowe rekordy.
    // Dedupe 60 s sprawia, ze dwa snapshoty pod rzad dadza saved=0 — to NIE blad.
    return { count: eligible, tokens: eligible, saved, method: 'hyperliquid/metaAndAssetCtxs',
      note: `nowych rekordow OI: ${saved} z ${eligible} tokenow w uniwersum (dedupe 60 s)` }
  } catch (e) {
    console.log('OI snapshot error:', e.message)
    throw e // R1: status kolektora musi zobaczyc blad (wczesniej wyjatek byl polykany)
  }
}

// saveOIHistoryAll teraz w Update All
// === Timer: Market Cap (teraz w Update All)
async function saveMarketCapAll() {
  console.log('[MarketCap] Starting...')
  const idMap = {
    'btc': 'bitcoin', 'eth': 'ethereum', 'sol': 'solana',
    'fxs': 'frax-share', 'frax': 'frax', 'doge': 'dogecoin',
    'xrp': 'ripple', 'ada': 'cardano', 'dot': 'polkadot',
    'avax': 'avalanche-2', 'link': 'chainlink', 'matic': 'matic-network',
    'arb': 'arbitrum', 'op': 'optimism'
  }
  
  try {
    // Get ONLY tokens with HL data (active HyperLiquid tokens)
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const tokens = fs.readdirSync(DATA_DIR).filter(f => 
      fs.statSync(path.join(DATA_DIR, f)).isDirectory() &&
      /^[A-Z0-9]+$/.test(f) &&
      f.length <= 10 &&
      // k-tokens: include them but strip 'k' prefix for Binance symbol
      !['dominance','USDC','USDT','DAI','FRAX'].includes(f) &&
      // MUST have HL perp data to be included
      fs.existsSync(path.join(DATA_DIR, f, 'perp', 'hyperliquid', '1h', 'data.json'))
    )
    
    let updated = 0
    for (const token of tokens) {
      const coinId = idMap[token.toLowerCase()] || token.toLowerCase()
      try {
        const url = `https://api.coingecko.com/api/v3/coins/${coinId}?localization=false&tickers=false&community_data=false&developer_data=false&market_data=true`
        const res = await fetch(url)
        // Rate limiting - wait 0.5s between requests (192 tokens = ~1.5 min)
        await new Promise(r => setTimeout(r, 500))
        if (!res.ok) continue
        
        const data = await res.json()
        const md = data.market_data || {}
        const mcRecord = {
          symbol: token,
          coinId: coinId,
          marketCap: md.market_cap?.usd || 0,
          circulation: md.circulating_supply || 0,
          totalSupply: md.total_supply || 0,
          price: md.current_price?.usd || 0,
          fullyDilutedCap: md.fully_diluted_valuation?.usd || 0,
          timestamp: Date.now()
        }
        
        const mcDir = path.join(DATA_DIR, token)
        const mcFile = path.join(mcDir, 'market_cap.json')
        const mcHistoryFile = path.join(mcDir, 'market_cap_history.json')
        
        // Save current
        fs.writeFileSync(mcFile, JSON.stringify(mcRecord))
        
        // Append to history
        let mcHistory = []
        if (fs.existsSync(mcHistoryFile)) {
          try { mcHistory = JSON.parse(fs.readFileSync(mcHistoryFile, 'utf8')) } catch(e) { mcHistory = [] }
        }
        
        const lastMc = mcHistory[mcHistory.length - 1]
        if (!lastMc || lastMc.timestamp < mcRecord.timestamp - 3600000) {
          mcHistory.push(mcRecord)
          fs.writeFileSync(mcHistoryFile, JSON.stringify(mcHistory))
          updated++
        }
      } catch(e) {
        // Skip failed tokens
      }
    }
    console.log('Market cap history saved for', updated, 'tokens')
    return { tokens: tokens.length, updated, method: 'coingecko/coins-id (legacy per-token)',
      note: 'sciezka per-token: ~190 requestow x 0.5 s, CoinGecko potrafi dac 429 (dlatego /snapshot/marketcap uzywa bulk)' }
  } catch (e) {
    console.log('Market cap snapshot error:', e.message)
  }
}

// saveMarketCapAll teraz w Update All

// Continuous WS for real-time data - ALL tokens with spot data
let wsAttempt = 0
function startWS() {
  // Get all tokens that have spot data
  const allTokens = []
  try {
    const dirs = fs.readdirSync(DATA_DIR).filter(f => {
      try {
        return fs.statSync(path.join(DATA_DIR, f)).isDirectory() && 
               fs.existsSync(path.join(DATA_DIR, f, 'spot'))
      } catch { return false }
    })
    allTokens.push(...dirs)
  } catch {}
  
  console.log('Starting HL WebSocket for', allTokens.length, 'tokens...')
  ws = new WebSocket(WS_URL)
  
  ws.on('open', () => {
    console.log('WS Connected!')
    // Reset licznika backoff dopiero po utrzymaniu połączenia 10 s (nie od razu przy open)
    setTimeout(() => { if (ws.readyState === 1) wsAttempt = 0 }, 10000)
    // Heartbeat HL: ping co 50 s, inaczej HL zrywa cichą sesję (kod 1006). Czyszczony w close.
    if (ws._hbTimer) clearInterval(ws._hbTimer)
    ws._hbTimer = setInterval(() => {
      try { if (ws.readyState === 1) ws.send(JSON.stringify({method: 'ping'})) } catch {}
    }, 50000)

    // Subscribe to all tokens - BBO, Trades, Orderbook
    for (const coin of allTokens) {
      ws.send(JSON.stringify({method:'subscribe',subscription:{type:'bbo',coin}}))
      ws.send(JSON.stringify({method:'subscribe',subscription:{type:'trades',coin}}))
      ws.send(JSON.stringify({method:'subscribe',subscription:{type:'l2Book',coin}}))
    }
    
    // === CANDLE SUBSCRIPTIONS (KROK 1) ===
    // Tylko top tokens żeby nie przekroczyć limitu 1000
    const topCoins = allTokens.slice(0, 50)
    const intervals = ['1m', '15m', '1h', '1d']
    for (const coin of topCoins) {
      for (const interval of intervals) {
        ws.send(JSON.stringify({
          method: 'subscribe',
          subscription: { type: 'candle', coin, interval }
        }))
      }
    }
    console.log('WS Candle subscriptions:', topCoins.length * intervals.length)

    // NOTE: allMids subscription is on DEDICATED WS (startSpaghettiWS) to avoid rate limit
  })

  ws.on('message', async (data) => {
    try {
      const msg = JSON.parse(data)
      const ch = msg.channel
      if (!ch) return

      // allMids is handled by startSpaghettiWS (dedicated WS) — not here

      // BBO - best bid/offer (live price!)
      if (ch === 'bbo') {
        const {coin, bbo, time} = msg.data || {}
        if (!coin || !bbo) return
        const bid = bbo[0], ask = bbo[1]
       fs.writeFileSync(path.join(DATA_DIR, coin, 'live_price.json'), JSON.stringify({time, bid: bid?.px, ask: ask?.px, bidSz: bid?.sz, askSz: ask?.sz}))
      }
      
      // === CANDLE STREAMING (KROK 2) ===
      if (ch === 'candle') {
        // Format: {"t":start,"T":end,"s":"BTC","i":"1m","o":..,"c":..,"h":..,"l":..,"v":..,"n":..}
        const c = msg.data
        if (!c || !c.s || !c.t) return  // need symbol and time
        
        const coin = c.s
        const interval = c.i || '1m'
        const key = `${coin}_${interval}`
        
        if (!global.liveCandles) global.liveCandles = {}
        global.liveCandles[key] = {
          time: c.t,
          open: parseFloat(c.o),
          high: parseFloat(c.h),
          low: parseFloat(c.l),
          close: parseFloat(c.c),
          volume: parseFloat(c.v),
          source: 'ws'
        }
      }
      
      // L2Book - full order book
      if (ch === 'l2Book') {
        const {coin, levels, time} = msg.data || {}
        if (!coin || !levels || !levels.length) return
        // levels is array of [bidLevel, askLevel] pairs
        let bids = levels.slice(0,10).map(l => l[0] || {}).filter(l => l.px).map(l => ({px: l.px, sz: l.sz}))
        let asks = levels.slice(-10).map(l => l[1] || {}).filter(l => l.px).map(l => ({px: l.px, sz: l.sz}))
        
        // Fallback to Binance if HL returns empty orderbook
        if (!bids.length || !asks.length) {
          try {
            const binRes = await fetch(`https://api.binance.com/api/v3/depth?symbol=${coin}USDT&limit=20`)
            if (binRes.ok) {
              const binData = await binRes.json()
              bids = binData.bids.map(([px, sz]) => ({ px, sz }))
              asks = binData.asks.map(([px, sz]) => ({ px, sz }))
            }
          } catch {}
        }
        
        const ob = {time, bids, asks}
        fs.writeFileSync(path.join(DATA_DIR, coin, 'orderbook.json'), JSON.stringify(ob))
      }
    } catch {}
  })
  
  ws.on('close', (code, reason) => {
    if (ws._hbTimer) { clearInterval(ws._hbTimer); ws._hbTimer = null }
    // Backoff wykładniczy (limit HL: 30 nowych połączeń/min). Reset po 10 s utrzymanego połączenia.
    wsAttempt = (wsAttempt || 0) + 1
    const delay = Math.min(60000, 5000 * Math.pow(2, Math.min(wsAttempt - 1, 4)))
    console.log('WS closed code=' + code + ' reason=' + (reason ? reason.toString() : '') + ', reconnecting in ' + (delay/1000) + 's (attempt ' + wsAttempt + ')')
    setTimeout(startWS, delay)
  })
  
  ws.on('error', (e) => console.log('WS error:', e.message))
}

// WS HL wyłączony (decyzja Artema 16.10): flapowanie (kod 1006), dane idą z REST/świec.
// Włączenie awaryjne: env HL_WS=1 przy starcie.
const HL_WS_ENABLED = process.env.HL_WS === '1'
if (HL_WS_ENABLED) startWS()

// === DEDICATED HL WS FOR SPAGHETTI (allMids only, avoids 651-sub rate limit) ===
let spaghettiHlWs = null
function startSpaghettiWS() {
  console.log('[SPAGHETTI-HL] Starting dedicated allMids WS...')
  spaghettiHlWs = new WebSocket(WS_URL)
  spaghettiHlWs.on('open', () => {
    console.log('[SPAGHETTI-HL] Connected, subscribing to allMids (only sub on this conn)')
    spaghettiHlWs.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'allMids' } }))
  })
  spaghettiHlWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data)
      if (msg.channel === 'allMids' && msg.data) {
        const payload = { type: 'allMids', data: msg.data, timestamp: Date.now() }
        lastAllMids = payload
        let sent = 0
        for (const client of spaghettiClients) {
          if (client.readyState === WebSocket.OPEN) {
            try { client.send(JSON.stringify(payload)); sent++ } catch(e) {}
          }
        }
        if (sent > 0) console.log('[SPAGHETTI] broadcast allMids to', sent, 'clients')
      }
    } catch(e) { console.log('[SPAGHETTI-HL] msg parse error:', e.message) }
  })
  spaghettiHlWs.on('close', () => {
    console.log('[SPAGHETTI-HL] Closed, reconnecting in 5s...')
    setTimeout(startSpaghettiWS, 5000)
  })
  spaghettiHlWs.on('error', (e) => console.log('[SPAGHETTI-HL] Error:', e.message))
}
if (HL_WS_ENABLED) startSpaghettiWS()
// /flush-test duplicate removed (active one at /flush-test near line 4572)

// === TOP PERFORMERS: Price change for all tokens ===
app.get('/top-performers', async (req, res) => {
  try {
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;
    
    const timeframes = {
      '1h': { label: '1H', ago: hour },
      '4h': { label: '4H', ago: 4 * hour },
      '1d': { label: '1D', ago: day },
      '7d': { label: '7D', ago: 7 * day }
    };
    
    const allTokens = [];
    const dataDir = DATA_DIR;
    const dirs = fs.readdirSync(dataDir).filter(d => {
      return fs.existsSync(path.join(dataDir, d, 'perp', 'hyperliquid', '1h', 'data.json'));
    });
    
    for (const dir of dirs) {
      try {
        const dataFile = path.join(dataDir, dir, 'perp', 'hyperliquid', '1h', 'data.json');
        const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
        
        if (data.length < 2) continue;
        
        const latest = data[data.length - 1];
        const currentPrice = latest[4];
        const currentTime = latest[0];
        
        const changes = {};
        for (const [tf, config] of Object.entries(timeframes)) {
          const agoTime = currentTime - config.ago;
          let pastPrice = null;
          for (let i = data.length - 1; i >= 0; i--) {
            if (data[i][0] <= agoTime) {
              pastPrice = data[i][4];
              break;
            }
          }
          if (pastPrice && pastPrice > 0) {
            changes[tf] = ((currentPrice - pastPrice) / pastPrice) * 100;
          } else {
            changes[tf] = null;
          }
        }
        
        allTokens.push({
          symbol: dir,
          price: currentPrice,
          changes
        });
      } catch(e) {}
    }
    
    allTokens.sort((a, b) => {
      const changeA = a.changes['1d'] ?? a.changes['4h'] ?? 0;
      const changeB = b.changes['1d'] ?? b.changes['4h'] ?? 0;
      return changeB - changeA;
    });
    
    res.json({ tokens: allTokens, count: allTokens.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

const server = app.listen(PORT, async () => {
  console.log('HL Server:', PORT)
  setupSpaghettiWS(server)

  // GEX history scraper — every 6 hours + immediate run on start
  console.log('[GEX] Starting history scraper (every 6h)')
  setInterval(scrapeGexHistory, 6 * 60 * 60 * 1000)
  scrapeGexHistory()

  // Periodic spaghetti broadcast (safety net: HL WS reconnects every 5s, clients may miss windows)
  setInterval(() => {
    if (!lastAllMids || spaghettiClients.size === 0) return
    let sent = 0
    for (const client of spaghettiClients) {
      if (client.readyState === WebSocket.OPEN) {
        try { client.send(JSON.stringify(lastAllMids)); sent++ } catch(e) {}
      }
    }
    if (sent > 0) console.log('[SPAGHETTI] periodic broadcast to', sent, 'clients')
  }, 1000)
  
  // Build sources cache in background
  setTimeout(() => {
    console.log('[SOURCES] Building cache...')
    try {
      if (!fs.existsSync(DATA_DIR)) return
      const result = {}
      const allTokens = fs.readdirSync(DATA_DIR).filter(f => {
        try { return fs.statSync(path.join(DATA_DIR,f)).isDirectory() && fs.existsSync(path.join(DATA_DIR,f,'perp','hyperliquid','1h','data.json')) } catch { return false }
      })
      for (const token of allTokens) {
        const td = path.join(DATA_DIR,token), srcs={}
        for (const tp of ['spot','perp']) {
          const td2 = path.join(td,tp)
          if (!fs.existsSync(td2)) continue
          for (const ex of fs.readdirSync(td2)) {
            const ed = path.join(td2,ex)
            if (!fs.statSync(ed).isDirectory()) continue
            if (!srcs[ex]) srcs[ex]={}
            if (!srcs[ex][tp]) srcs[ex][tp]={}
            for (const tf of fs.readdirSync(ed)) {
              const tfd = path.join(ed,tf)
              if (!fs.statSync(tfd).isDirectory()) continue
              const fp = path.join(tfd,'data.json')
              if (fs.existsSync(fp)) {
                const d = JSON.parse(fs.readFileSync(fp,'utf-8'))
                srcs[ex][tp][tf] = {records:d.length, lastUpdate:fs.statSync(fp).mtimeMs}
              }
            }
          }
        }
        result[token] = {sources:srcs}
      }
      sourcesCache = result
      console.log('[SOURCES] Cache built:', Object.keys(result).length, 'tokens')
    } catch(e) { console.log('[SOURCES] Error:', e.message) }
  }, 3000)
  const topTokens = ['BTC','ETH','SOL','BNB','ADA','XRP','DOGE','AVAX','APT','ARB','ATOM','LINK','UNI','FIL','NEAR','MATIC','OP','FTM','ETC','PEPE','WBTC','LDO','HBAR','FIL','APT','SAND','MANA','AXS','GALA','AAVE','MKR','SNX','CRV','LDO','IMX','RNDR','INJ','RUNE','ENS','1INCH','CHZ','KCS','GRT','STX','KAVA','ZEC','XMR','DASH','ZIL','MINA','COMP','BAT','ankr','sxp','iost','ftt','lecake','woo','sun','cspr','ftn','imx','aqt','gxs','bee','jup']
  
  // Warmup disabled
  // setTimeout(async () => {
  //   for (const sym of topTokens.slice(0, 30)) {
  //     try {
  //       const res = await fetch('http://localhost:' + PORT + '/price-avg/' + sym)
  //       if (res.ok) await res.json()
  //       console.log('[PRELOAD] Cached:', sym)
  //     } catch(e) {}
  //   }
  //   console.log('[PRELOAD] Done caching', Math.min(30, topTokens.length), 'tokens')
  // }, 5000) // Start after 5s (let server stabilize)
})

// === CANDLES API - zwróć świece dla wykresu ===
// P0 (2026-10-29, D6): endpoint respektuje timeframe (lub interval) ZAMIAST ignorowac
// parametr i zawsze zwracac szereg 1h. Zrodlo: perp.hyperliquid (decyzja Artema
// 29.10 19:58) — wczesniej wykresy pokazywaly swiece SPOT Binance.
const CANDLES_TF_SUPPORTED = ['15m', '1h', '3h', '1d']
const CANDLES_TF_KNOWN = ['1m', '5m', '15m', '1h', '3h', '4h', '1d']

app.get('/candles/:symbol', async (req, res) => {
  try {
    const symbol = normSymbol(req.params.symbol)
    // `interval` i `timeframe` sa rowneznacze (frontend uzywa `timeframe`,
    // externalne narzedzia uzywaja `interval`).
    const tfRaw = req.query.timeframe || req.query.interval || '1h'
    const timeframe = String(tfRaw).toLowerCase()
    const limit = parseInt(req.query.limit) || 100
    // Karta (2026-10-29, D6 pkt 4): ostatni element MOIEE byc niedomkniety, ale
    // OZNACZONY flaga forming=1, zeby frontend nie rysowal go jak zamknietej
    // swiecy. Domyslnie go zwracamy (z flaga); `includeForming=0` go wytnie.
    const includeForming = !(req.query.includeForming === '0' || req.query.includeForming === 'false')

    if (!CANDLES_TF_KNOWN.includes(timeframe)) {
      return res.status(422).json({
        error: `Unsupported interval '${tfRaw}'`,
        supported: CANDLES_TF_SUPPORTED,
        hint: 'Uzyj /candles/{SYMBOL}?timeframe=15m|1h|3h|1d'
      })
    }
    if (!CANDLES_TF_SUPPORTED.includes(timeframe)) {
      return res.status(422).json({
        error: `Interval '${timeframe}' is known but not collected`,
        supported: CANDLES_TF_SUPPORTED
      })
    }

    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const symbolDir = symbol
    const tokenDir = path.join(DATA_DIR, symbolDir)

    let candles = []
    if (timeframe === '3h') {
      // Kanoniczna seria 3h (HL perp, liczona na biezaco z HL 1h) — identyczna
      // z /data?tf=3h i /indicators?timeframe=3h (D3: jeden stan dla wszystkich).
      const canonical = getCanonical3hCandles(tokenDir)
      if (canonical) candles = canonical
    } else {
      const hlPath = path.join(tokenDir, 'perp', 'hyperliquid', timeframe, 'data.json')
      if (fs.existsSync(hlPath)) {
        candles = JSON.parse(fs.readFileSync(hlPath, 'utf-8'))
      } else {
        // Brak HL — ostatnia deska ratunku: binance_perp (nie spot — HL jest zrodlem).
        const perpPath = path.join(tokenDir, 'perp', 'binance_perp', timeframe, 'data.json')
        if (fs.existsSync(perpPath)) {
          candles = JSON.parse(fs.readFileSync(perpPath, 'utf-8'))
        }
      }
    }

    if (!candles || candles.length === 0) {
      return res.status(404).json({ error: 'No data for ' + symbol + ' ' + timeframe })
    }
    
    // === POLĄCZ WS + REST: Dodaj LIVE z WebSocket do ostatniej świecy ===
    try {
      if (global.liveCandles) {
        const tfMap = { '15m': '15m', '1h': '1h', '1d': '1d', '1m': '1m' }
        const key = `${symbol}_${tfMap[timeframe] || timeframe}`
        const live = global.liveCandles[key]
        if (live && live.time) {
          // Convert live candle to same format [time, open, high, low, close, volume, forming]
          const liveCandle = [
            live.time,
            live.open,
            live.high,
            live.low,
            live.close,
            live.volume,
            1  // forming — swieca z WS jest z definicji w trakcie
          ]
          // Replace LAST candle with LIVE if newer
          const lastTime = candles.length > 0 ? candles[candles.length - 1][0] : 0
          if (live.time > lastTime) {
            candles[candles.length - 1] = liveCandle
            console.log('[WS+REST] Merged live candle for', symbol, timeframe, 'at', new Date(live.time))
          }
        }
      }
    } catch (e) {
      console.log('[WS+REST] Merge error:', e.message)
    }

    // Oznacz swiece FORMING (7. element) i opcjonalnie je wytnij.
    // Karta (P0 2026-10-29): "Forming bar moze zostac, ale musi byc oznaczony /
    // odróżnialny". Frontend ma pole `forming` do odróżnienia niedomknietej swiecy.
    const TF_MS_C = { '15m': 900000, '1h': 3600000, '3h': 10800000, '1d': 86400000 }
    const tfMsC = TF_MS_C[timeframe] || 3600000
    const nowC = Date.now()
    candles = candles.map(c => {
      const arr = c.slice(0, 6)
      // 7. element (jesli jest) ma pierwszenstwo — flaga zapisana przez kolektor.
      // W przeciwnym razie wyliczamy z timestampu.
      const hasFlag = c.length > 6 && c[6] !== undefined && c[6] !== null
      const forming = hasFlag ? (Number(c[6]) === 1 ? 1 : 0) : ((Number(c[0]) + tfMsC) > nowC ? 1 : 0)
      arr.push(forming)
      return arr
    })
    if (!includeForming) {
      candles = candles.filter(c => Number(c[6]) !== 1)
    }

    // Take last N candles
    const recent = candles.slice(-limit)

    // Format for TradingView
    const chartData = recent.map(c => ({
      time: Math.floor(c[0] / 1000),
      open: c[1],
      high: c[2],
      low: c[3],
      close: c[4],
      volume: c[5],
      forming: Number(c[6]) === 1 ? 1 : 0
    }))

    res.json(chartData)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// sessions cache per symbol (TTL 1 hour) + FILE CACHE
const sessionsSymbolCache = {}

app.get('/sessions/:symbol', async (req, res) => {
  const now = Date.now()
  const symbol = normSymbol(req.params.symbol)
  const daysParam = parseInt(req.query.days) || 7  // USE days param!
  const force = req.query.force === 'true'  // Force refresh
  
  // Check memory cache first (skip if force)
  const cacheKey = symbol + '_' + daysParam
  if (!force && sessionsSymbolCache[cacheKey] && (now - sessionsSymbolCache[cacheKey].time) < 3600000) {
    return res.json(sessionsSymbolCache[cacheKey].data)
  }
  
  // Try FILE CACHE on disk (skip if force)
  const fileCacheDir = path.join(DATA_DIR, symbol, 'sessions_cache')
  const fileCache = path.join(fileCacheDir, daysParam + '.json')
  if (!force && fs.existsSync(fileCache)) {
    try {
      const cached = JSON.parse(fs.readFileSync(fileCache, 'utf-8'))
      const cacheAge = now - cached.timestamp
      if (cacheAge < 86400000) {  // < 24 hours old = use it!
        sessionsSymbolCache[cacheKey] = { data: cached.data, time: now }
        return res.json(cached.data)
      }
    } catch(e) {}
  }
  
  try {
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    
    // Try binance first, then kraken
    let hourFile = path.join(DATA_DIR, symbol, 'spot', 'binance', '1h', 'data.json')
    let source = 'binance'
    if (!fs.existsSync(hourFile)) {
      hourFile = path.join(DATA_DIR, symbol, 'spot', 'kraken', '1h', 'data.json')
      source = 'kraken'
    }
    
    if (!fs.existsSync(hourFile)) {
      return res.json({ error: 'No candle data for ' + symbol })
    }
    
    const hourData = JSON.parse(fs.readFileSync(hourFile, 'utf-8'))
    const totalDays = hourData.length
    
    // Grupuj po dniach
    const byDay = {}
    for (const c of hourData) {
      const day = new Date(c[0]).toISOString().slice(0, 10)
      if (!byDay[day]) byDay[day] = []
      byDay[day].push(c)
    }
    
    // Use daysParam from URL!
    const dayKeys = Object.keys(byDay).sort().slice(-Math.min(daysParam, 90))
    const sessions = []
    
    for (const day of dayKeys) {
      const candles = byDay[day]
      let asianUp = 0, asianDown = 0
      let londonUp = 0, londonDown = 0
      let americanUp = 0, americanDown = 0
      
      for (const c of candles) {
        const h = new Date(c[0]).getUTCHours()
        const change = c[4] - c[1]
        
        if (h < 9) {
          if (change > 0) asianUp++
          else if (change < 0) asianDown++
        } else if (h < 17) {
          if (change > 0) londonUp++
          else if (change < 0) londonDown++
        } else {
          if (change > 0) americanUp++
          else if (change < 0) americanDown++
        }
      }
      
      sessions.push({
        date: day.slice(5),
        Asian: asianUp > asianDown ? '↑' : asianDown > asianUp ? '↓' : '→',
        London: londonUp > londonDown ? '↑' : londonDown > londonUp ? '↓' : '→',
        American: americanUp > americanDown ? '↑' : americanDown > americanUp ? '↓' : '→'
      })
    }
    
    const result = { sessions, days: totalDays }
    
    // Save to FILE CACHE
    sessionsSymbolCache[cacheKey] = { data: result, time: now }
    try {
      if (!fs.existsSync(fileCacheDir)) fs.mkdirSync(fileCacheDir, { recursive: true })
      fs.writeFileSync(fileCache, JSON.stringify({ data: result, timestamp: now }))
    } catch(e) { /* ignore disk errors */ }
    
    res.json(result)
  } catch (e) {
    res.json({ error: e.message })
  }
})

// MARKET CAP HISTORY - zwróć historię market cap dla symbolu
app.get('/market-cap-history/:symbol', async (req, res) => {
  try {
    const symbol = normSymbol(req.params.symbol)
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const mcHistoryFile = path.join(DATA_DIR, symbol, 'market_cap_history.json')
    
    if (!fs.existsSync(mcHistoryFile)) {
      return res.json({ symbol, history: [] })
    }
    
    const history = JSON.parse(fs.readFileSync(mcHistoryFile, 'utf8'))
    const days = parseInt(req.query.days) || 30
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000)
    
    const filtered = history.filter(h => h.timestamp > cutoff)
    res.json({ symbol, history: filtered })
  } catch (e) {
    res.json({ error: e.message })
  }
})

// TOTAL MARKET CAP HISTORY - zwróć historię dla wszystkich tokenów
app.get('/total-market-history', async (req, res) => {
  try {
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const dirs = fs.readdirSync(DATA_DIR).filter(f => {
      return fs.statSync(path.join(DATA_DIR, f)).isDirectory() &&
             fs.existsSync(path.join(DATA_DIR, f, 'market_cap_history.json'))
    })
    
    const days = parseInt(req.query.days) || 30
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000)
    
    // Read all histories, aggregate by timestamp (hourly)
    const hourlyData = {}
    
    for (const dir of dirs) {
      const hf = path.join(DATA_DIR, dir, 'market_cap_history.json')
      if (!fs.existsSync(hf)) continue
      
      const history = JSON.parse(fs.readFileSync(hf, 'utf8'))
      for (const rec of history) {
        if (rec.timestamp < cutoff) continue
        // Round to hour
        const hour = Math.floor(rec.timestamp / 3600000) * 3600000
        if (!hourlyData[hour]) hourlyData[hour] = { ts: hour, total: 0, tokens: {} }
        hourlyData[hour].total += rec.marketCap || 0
        hourlyData[hour].tokens[dir] = rec.marketCap || 0
      }
    }
    
    const result = Object.values(hourlyData).sort((a, b) => a.ts - b.ts)
    res.json({ periods: result.length, days, history: result })
  } catch (e) {
    res.json({ error: e.message })
  }
})

// MARKET CHART DATA - wykres ALT vs TOTAL % change
app.get('/market-chart', async (req, res) => {
  try {
    const days = parseFloat(req.query.days) || 30
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000)
    
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const dirs = fs.readdirSync(DATA_DIR).filter(f => 
      fs.statSync(path.join(DATA_DIR, f)).isDirectory() &&
      fs.existsSync(path.join(DATA_DIR, f, 'market_cap_history.json'))
    )
    
    const hourlyData = {}
    for (const dir of dirs) {
      const hf = path.join(DATA_DIR, dir, 'market_cap_history.json')
      if (!fs.existsSync(hf)) continue
      const history = JSON.parse(fs.readFileSync(hf, 'utf8'))
      for (const rec of history) {
        if (rec.timestamp < cutoff) continue
        const hour = Math.floor(rec.timestamp / 3600000) * 3600000
        if (!hourlyData[hour]) hourlyData[hour] = { ts: hour, alt: 0, total: 0 }
        const mc = rec.marketCap || 0
        if (dir !== 'BTC' && dir !== 'ETH') hourlyData[hour].alt += mc
        hourlyData[hour].total += mc
      }
    }
    
    const periods = Object.values(hourlyData).sort((a, b) => a.ts - b.ts)
    if (periods.length < 2) return res.json({ error: 'Not enough data' })
    
    const firstAlt = periods[0].alt
    const firstTotal = periods[0].total
    const lastAlt = periods[periods.length - 1].alt
    const lastTotal = periods[periods.length - 1].total
    
    const chartData = periods.map(p => ({
      ts: p.ts,
      alt: firstAlt > 0 ? ((p.alt - firstAlt) / firstAlt * 100) : 0,
      total: firstTotal > 0 ? ((p.total - firstTotal) / firstTotal * 100) : 0
    }))
    
    res.json({
      days, periods: chartData.length,
      alt: { pct: ((lastAlt - firstAlt) / firstAlt * 100), value: lastAlt },
      total: { pct: ((lastTotal - firstTotal) / firstTotal * 100), value: lastTotal },
      chart: chartData
    })
  } catch (e) {
    res.json({ error: e.message })
  }
})

// OI CHART - wykres Open Interest (ALT vs TOTAL)
app.get('/oi-chart', async (req, res) => {
  try {
    const days = parseFloat(req.query.days) || 7
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000)
    
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const allTokens = fs.readdirSync(DATA_DIR).filter(f => 
      fs.statSync(path.join(DATA_DIR, f)).isDirectory() &&
      fs.existsSync(path.join(DATA_DIR, f, 'oi_history', 'data.json'))
    )
    
    // Step 1: Find top 10 by OI value (excluding BTC, ETH)
    const tokenValues = []
    for (const t of allTokens) {
      if (t === 'BTC' || t === 'ETH') continue
      const oiFile = path.join(DATA_DIR, t, 'oi_history', 'data.json')
      const oiData = JSON.parse(fs.readFileSync(oiFile, 'utf8'))
      const last = oiData[oiData.length - 1]
      if (last && last.oi && last.price) {
        tokenValues.push({ token: t, value: last.oi * last.price })
      }
    }
    tokenValues.sort((a, b) => b.value - a.value)
    const top10 = new Set(tokenValues.slice(0, 10).map(t => t.token))
    
    // Step 2: Aggregate by hour for each line
    const hourlyData = {}
    for (const token of allTokens) {
      const oiFile = path.join(DATA_DIR, token, 'oi_history', 'data.json')
      const oiHistory = JSON.parse(fs.readFileSync(oiFile, 'utf8'))
      
      for (const rec of oiHistory) {
        if (rec.time < cutoff || !rec.oi || !rec.price) continue
        const hour = Math.floor(rec.time / 3600000) * 3600000
        const oiValue = rec.oi * rec.price
        
        if (!hourlyData[hour]) hourlyData[hour] = { ts: hour, btc: 0, eth: 0, top10: 0, others: 0 }
        
        if (token === 'BTC') hourlyData[hour].btc += oiValue
        else if (token === 'ETH') hourlyData[hour].eth += oiValue
        else if (top10.has(token)) hourlyData[hour].top10 += oiValue
        else hourlyData[hour].others += oiValue
      }
    }
    
    const periods = Object.values(hourlyData).sort((a, b) => a.ts - b.ts)
    if (periods.length < 2) return res.json({ error: 'Not enough data', periods: periods.length })
    
    const first = periods[0]
    const last = periods[periods.length - 1]
    
    const calcPct = (curr, start) => start > 0 ? ((curr - start) / start * 100) : 0
    
    const chartData = periods.map(p => ({
      ts: p.ts,
      btc: calcPct(p.btc, first.btc),
      eth: calcPct(p.eth, first.eth),
      top10: calcPct(p.top10, first.top10),
      others: calcPct(p.others, first.others)
    }))
    
    res.json({
      days,
      periods: chartData.length,
      lines: {
        btc: { pct: calcPct(last.btc, first.btc), value: last.btc },
        eth: { pct: calcPct(last.eth, first.eth), value: last.eth },
        top10: { pct: calcPct(last.top10, first.top10), value: last.top10 },
        others: { pct: calcPct(last.others, first.others), value: last.others }
      },
      chart: chartData
    })
  } catch (e) {
    res.json({ error: e.message })
  }
})

// === CRYPTO INDICES - normalized % change for Total Market, BTC, ETH ===
app.get('/crypto-indices', async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 30
    const source = req.query.source || 'hl'
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000)

    // Use our HyperLiquid-tracked market cap data (CoinGecko-sourced)
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data')
// ROOT_DIR: katalog bazowy aplikacji (produkcja: <REPO>, lokalnie: repo)
const ROOT_DIR = process.env.ROOT_DIR || __dirname

    // Find all tokens with market_cap_history
    const dirs = fs.readdirSync(DATA_DIR).filter(f => {
      try {
        return fs.statSync(path.join(DATA_DIR, f)).isDirectory() &&
               fs.existsSync(path.join(DATA_DIR, f, 'market_cap_history.json'))
      } catch { return false }
    })

    if (dirs.length === 0) {
      return res.json({ error: 'No market cap data found', indices: [], timestamp: Date.now() })
    }

    // Aggregate by 4-hour buckets for smoother data (sparse mc data)
    const BUCKET_MS = 4 * 3600000
    const bucketData = {}
    for (const dir of dirs) {
      const hf = path.join(DATA_DIR, dir, 'market_cap_history.json')
      if (!fs.existsSync(hf)) continue
      let history
      try { history = JSON.parse(fs.readFileSync(hf, 'utf8')) } catch { continue }
      for (const rec of history) {
        if (!rec.timestamp || rec.timestamp < cutoff) continue
        const bucket = Math.floor(rec.timestamp / BUCKET_MS) * BUCKET_MS
        if (!bucketData[bucket]) bucketData[bucket] = { ts: bucket, total: 0, btc: 0, eth: 0 }
        const mc = rec.marketCap || 0
        bucketData[bucket].total += mc
        if (dir === 'BTC') bucketData[bucket].btc += mc
        else if (dir === 'ETH') bucketData[bucket].eth += mc
      }
    }

    const periods = Object.values(bucketData).sort((a, b) => a.ts - b.ts)
    if (periods.length < 2) {
      return res.json({ error: 'Not enough data points', indices: [], timestamp: Date.now() })
    }

    // Find first period where each metric has meaningful data (> 0)
    // This handles sparse/mixed data where not all tokens have data in every bucket
    let refTotal = null, refBtc = null, refEth = null
    for (const p of periods) {
      if (refTotal === null && p.total > 0) refTotal = p
      if (refBtc === null && p.btc > 0) refBtc = p
      if (refEth === null && p.eth > 0) refEth = p
      if (refTotal !== null && refBtc !== null && refEth !== null) break
    }

    // Fallback: use first period if any metric is missing a reference
    refTotal = refTotal || periods[0]
    refBtc = refBtc || periods.find(p => p.btc > 0) || periods[0]
    refEth = refEth || periods.find(p => p.eth > 0) || periods[0]

    const history = periods.map(p => ({
      time: p.ts,
      total: refTotal.total > 0 ? 100 + ((p.total - refTotal.total) / refTotal.total) * 100 : 100,
      btc: refBtc.btc > 0 ? 100 + ((p.btc - refBtc.btc) / refBtc.btc) * 100 : 100,
      eth: refEth.eth > 0 ? 100 + ((p.eth - refEth.eth) / refEth.eth) * 100 : 100,
    }))

    // Map to component field names: total2 = BTC, total3 = ETH
    const indices = history.map(h => ({
      time: h.time,
      total: h.total,
      total2: h.btc,
      total3: h.eth,
    }))

    res.json({ indices, history: indices, timestamp: Date.now(), days, source })
  } catch (e) {
    res.json({ error: e.message, indices: [], timestamp: Date.now() })
  }
})

// === SPAGHETTI HISTORICAL (price/OI/volume % change vs BTC, server-side) ===
let spaghettiCache = {}
const SPAGHETTI_CACHE_TTL = 60 * 1000 // 1 min


// === SPAGHETTI v2: price/oi/volume % vs BTC ===
// === SPAGHETTI v3: price/oi/volume % vs BTC, HL tokens only ===
app.get('/spaghetti-data', async (req, res) => {
  try {
    const metric = req.query.metric || 'price'
    const tf = req.query.tf || '1d'
    const cacheKey = 'ts_' + metric + '_' + tf
    if (spaghettiCache[cacheKey] && Date.now() - spaghettiCache[cacheKey].ts < SPAGHETTI_CACHE_TTL) {
      return res.json(spaghettiCache[cacheKey].data)
    }
    const tfMs = { '1h': 3600000, '4h': 14400000, '1d': 86400000, '7d': 604800000 }[tf] || 86400000
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data')
// ROOT_DIR: katalog bazowy aplikacji (produkcja: <REPO>, lokalnie: repo)
const ROOT_DIR = process.env.ROOT_DIR || __dirname
    const allTokens = universeList().filter(f => {
      try { return fs.statSync(path.join(DATA_DIR, f)).isDirectory() && fs.existsSync(path.join(DATA_DIR, f, 'perp', 'hyperliquid', '1h', 'data.json')) } catch { return false }
    })
    const now = Date.now()
    const cutoff = now - tfMs
    const POINTS = 24 // number of time-series points

    // Returns { times: [...ms], values: [...% change from start]}
    const getPriceSeries = (token) => {
      try {
        const fp = path.join(DATA_DIR, token, 'oi_history', 'data.json')
        const raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
        if (!raw || raw.length < 3) return null
        const inRange = raw.filter(r => r && r.time && r.time >= cutoff && (r.price || r.last))
        if (inRange.length < 3) return null
        const basePrice = parseFloat(inRange[0].price ?? inRange[0].last) || 0
        if (basePrice <= 0) return null
        const times = inRange.map(r => r.time)
        const values = inRange.map(r => ((parseFloat(r.price ?? r.last) || 0) - basePrice) / basePrice * 100)
        // Downsample to POINTS
        const step = Math.max(1, Math.floor(times.length / POINTS))
        const t2 = [], v2 = []
        for (let i = 0; i < times.length; i += step) { t2.push(times[i]); v2.push(values[i]) }
        return { times: t2, values: v2 }
      } catch { return null }
    }

    const getOISeries = (token) => {
      try {
        const fp = path.join(DATA_DIR, token, 'oi_history', 'data.json')
        const raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
        if (!raw || raw.length < 3) return null
        const withOI = raw.filter(r => r && r.time && r.time >= cutoff && r.oi)
        if (withOI.length < 3) return null
        const baseOI = parseFloat(withOI[0].oi) || 0
        if (baseOI <= 0) return null
        const times = withOI.map(r => r.time)
        const values = withOI.map(r => ((parseFloat(r.oi) || 0) - baseOI) / baseOI * 100)
        const step = Math.max(1, Math.floor(times.length / POINTS))
        const t2 = [], v2 = []
        for (let i = 0; i < times.length; i += step) { t2.push(times[i]); v2.push(values[i]) }
        return { times: t2, values: v2 }
      } catch { return null }
    }

    const getVolSeries = (token) => {
      const src = 'hyperliquid'
      const tfDir = tf === '7d' ? '1d' : (tf === '4h' ? '4h' : '1h')
      const fp = path.join(DATA_DIR, token, 'perp', src, tfDir, 'data.json')
      if (!fs.existsSync(fp)) return null
      try {
        const raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
        if (!raw || raw.length < 3) return null
        const inRange = raw.filter(r => r && r[0] >= cutoff && r[5] > 0)
        if (inRange.length < 3) return null
        const baseVol = parseFloat(inRange[0][5]) || 0
        if (baseVol <= 0) return null
        const times = inRange.map(r => r[0])
        const values = inRange.map(r => ((parseFloat(r[5]) || 0) - baseVol) / baseVol * 100)
        const step = Math.max(1, Math.floor(times.length / POINTS))
        const t2 = [], v2 = []
        for (let i = 0; i < times.length; i += step) { t2.push(times[i]); v2.push(values[i]) }
        return { times: t2, values: v2 }
      } catch { return null }
    }

    const allSeries = []
    for (const token of allTokens) {
      try {
        let series = null
        if (metric === 'price') series = getPriceSeries(token)
        else if (metric === 'oi') series = getOISeries(token)
        else if (metric === 'volume') series = getVolSeries(token)
        if (!series || series.values.length < 3) continue
        const endVal = series.values[series.values.length - 1]
        allSeries.push({ token, times: series.times, values: series.values, endVal })
      } catch {}
    }

    // Sort by |endVal| descending — most dramatic lines first
    allSeries.sort((a, b) => Math.abs(b.endVal) - Math.abs(a.endVal))

    const isPrice = metric === 'price'
    // For price: BTC series as reference (beta = 0 line)
    // BTC shows its own % change, others show relative to BTC
    const btcSeries = allSeries.find(s => s.token === 'BTC')
    const btcEnd = btcSeries ? btcSeries.endVal : 0

    const response = {
      metric, tf,
      btcEnd,
      series: allSeries.map(s => ({
        token: s.token,
        times: s.times,
        values: isPrice ? s.values.map(v => v - btcEnd) : s.values,
        endVal: isPrice ? s.endVal - btcEnd : s.endVal
      })),
      timestamp: now
    }
    spaghettiCache[cacheKey] = { data: response, ts: now }
    res.json(response)
  } catch (e) {
    console.error('spaghetti-data error:', e)
    res.json({ error: e.message })
  }
})

app.get('/dominance/history', async (req, res) => {
  try {
    const historyFile = './data/dominance/data.json';
    if (!fs.existsSync(historyFile)) return res.json([]);
    const data = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    res.json(data);
  } catch(e) {
    res.json([]);
  }
});

app.get('/dominance', async (req, res) => {
  // Oblicza BTC Dominance (Spot + Futures) z naszej bazy
  try {
    const now = Date.now();
    
    // === FUTURES: OI z oi_history ===
    const futuresDirs = fs.readdirSync('./data').filter(d => fs.existsSync(`./data/${d}/oi_history/data.json`));
    let futuresTotal = 0;
    let btcFutures = 0;
    const futuresTokens = [];
    
    for (const dir of futuresDirs) {
      try {
        const data = JSON.parse(fs.readFileSync(`./data/${dir}/oi_history/data.json`, 'utf8'));
        if (data.length > 0) {
          const latest = data[data.length - 1];
          // Skip null values
          const oi = latest.oi;
          const price = latest.price;
          if (oi == null || price == null || oi <= 0 || price <= 0) continue;
          const oiUSD = oi * price;
          futuresTotal += oiUSD;
          if (dir === 'BTC') btcFutures = oiUSD;
          futuresTokens.push({token: dir, usd: oiUSD});


app.get('/divergence', async (req, res) => {
  // Cross-exchange divergence: HL vs Binance
  // Przykład: /divergence?symbol=BTC
  try {
    const hlSymbol = req.query.symbol || 'BTC';
    
    // Mapping HL -> Binance symbol
    const symbolMap = {
      'BTC': 'BTCUSDT', 'ETH': 'ETHUSDT', 'SOL': 'SOLUSDT',
      'AVAX': 'AVAXUSDT', 'ARB': 'ARBUSDT', 'OP': 'OPUSDT',
      'MATIC': 'MATICUSDT', 'LINK': 'LINKUSDT', 'DOGE': 'DOGEUSDT'
    };
    
    const binSymbol = symbolMap[hlSymbol];
    if (!binSymbol) {
      return res.json({ 
        symbol: hlSymbol, 
        error: 'Not supported on Binance',
        hl_price: null, 
        binance_price: null, 
        divergence_pct: null,
        signal: 'N/A'
      });
    }
    
    // Fetch HL mid-price + Binance ticker (parallel)
    const [hlRes, binRes] = await Promise.all([
      fetch(`https://api.hyperliquid.xyz/info?type=midPrice&coin=${hlSymbol}`, { signal: AbortSignal.timeout(5000) }),
      fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${binSymbol}`, { signal: AbortSignal.timeout(5000) })
    ]);
    
    const hlData = await hlRes.json();
    const binData = await binRes.json();
    
    const hlPrice = parseFloat(hlData.midPrice || hlData);
    const binPrice = parseFloat(binData.price);
    
    if (isNaN(hlPrice) || isNaN(binPrice) || hlPrice <= 0 || binPrice <= 0) {
      return res.status(500).json({ error: 'Failed to parse prices' });
    }
    
    const divergencePct = ((hlPrice - binPrice) / binPrice) * 100;
    const signal = Math.abs(divergencePct) > 0.15 ? 'ALERT' : (Math.abs(divergencePct) > 0.05 ? 'WATCH' : 'NORMAL');
    
    res.json({
      symbol: hlSymbol,
      binance_symbol: binSymbol,
      hl_price: hlPrice,
      binance_price: binPrice,
      divergence_pct: parseFloat(divergencePct.toFixed(3)),
      signal,
      timestamp: Date.now()
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
        }
      } catch(e) {}
    }
    
    // === SPOT: 24h volume z candles ===
    const spotDirs = fs.readdirSync('./data').filter(d => fs.existsSync(`./data/${d}/spot/binance/1h/data.json`));
    let spotTotal = 0;
    let btcSpot = 0;
    const spotTokens = [];
    
    for (const dir of spotDirs) {
      try {
        const data = JSON.parse(fs.readFileSync(`./data/${dir}/spot/binance/1h/data.json`, 'utf8'));
        if (data.length >= 24) {
          // Sum last 24 candles (24h)
          let vol24h = 0;
          for (let i = data.length - 24; i < data.length; i++) {
            vol24h += data[i][5] * data[i][4]; // volume * close
          }
          spotTotal += vol24h;
          if (dir === 'BTC') btcSpot = vol24h;
          spotTokens.push({token: dir, usd: vol24h});
        }
      } catch(e) {}
    }
    
    // Safe division - handle zero totals
    const futuresDominance = futuresTotal > 0 ? btcFutures / futuresTotal : null;
    const spotDominance = spotTotal > 0 ? btcSpot / spotTotal : null;
    
    // Zapisz do historii (co godzinę)
    const historyDir = './data/dominance';
    if (!fs.existsSync(historyDir)) fs.mkdirSync(historyDir);
    const historyFile = `${historyDir}/data.json`;
    let history = [];
    if (fs.existsSync(historyFile)) {
      try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch(e) {}
    }
    history.push({time: now, spot: spotDominance, futures: futuresDominance});
    if (history.length > 720) history = history.slice(-720);
    fs.writeFileSync(historyFile, JSON.stringify(history));
    
    res.json({
      spot: {
        dominance: (spotDominance * 100).toFixed(2),
        btcUSD: btcSpot,
        totalUSD: spotTotal,
        tokenCount: spotTokens.length,
        top: spotTokens.sort((a,b) => b.usd - a.usd).slice(0,5).map(t => ({token: t.token, usd: t.usd}))
      },
      futures: {
        dominance: futuresDominance != null ? (futuresDominance * 100).toFixed(2) : 'null',
        btcUSD: btcFutures,
        totalUSD: futuresTotal,
        tokenCount: futuresTokens.length,
        top: futuresTokens.sort((a,b) => b.usd - a.usd).slice(0,5).map(t => ({token: t.token, usd: t.usd}))
      },
      timestamp: now
    });
  } catch(e) {
    res.status(500).json({error: e.message});
  }
});

app.get('/total-cap', async (req, res) => {
  try {
    const dirs = fs.readdirSync('./data').filter(d => fs.existsSync(`./data/${d}/market_cap.json`));
    let total = 0;
    const bySymbol = [];
    
    for (const dir of dirs) {
      try {
        const data = JSON.parse(fs.readFileSync(`./data/${dir}/market_cap.json`, 'utf8'));
        if (data.marketCap) {
          total += data.marketCap;
          bySymbol.push({ symbol: dir, marketCap: data.marketCap, price: data.price });
        }
      } catch(e) {}
    }
    
    bySymbol.sort((a, b) => b.marketCap - a.marketCap);
    
    res.json({
      total: total,
      tokens: dirs.length,
      top: bySymbol.slice(0, 10),
      timestamp: Date.now()
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
})

app.get('/market/stats2', async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 365  // domyślnie rok
    
    // Pobierz tokeny z bazy
    const tokens = fs.readdirSync(DATA_DIR).filter(f => {
      const stat = fs.statSync(path.join(DATA_DIR, f))
      return stat.isDirectory()
    })
    
    // Funkcja: oblicz sesję z cen (Asian: 00-09, London: 09-17, American: 17-04 UTC)
    function calculateSession(candles) {
      if (!candles || candles.length === 0) return null
      
      let asianUp = 0, asianDown = 0
      let londonUp = 0, londonDown = 0  
      let americanUp = 0, americanDown = 0
      
      for (let i = 0; i < candles.length; i++) {
        const [ts, open, high, low, close] = candles[i]
        const change = close - open
        const hour = new Date(ts).getUTCHours()
        
        // Asian: 00:00-08:59 UTC
        if (hour < 9) {
          if (change > 0) asianUp++
          else if (change < 0) asianDown++
        }
        // London: 09:00-16:59 UTC
        else if (hour < 17) {
          if (change > 0) londonUp++
          else if (change < 0) londonDown++
        }
        // American: 17:00-23:59 UTC
        else {
          if (change > 0) americanUp++
          else if (change < 0) americanDown++
        }
      }
      
      const result = {}
      result.Asian = asianUp > asianDown ? '↑' : asianDown > asianUp ? '↓' : '→'
      result.London = londonUp > londonDown ? '↑' : londonDown > londonUp ? '↓' : '→'
      result.American = americanUp > americanDown ? '↑' : americanDown > americanUp ? '↓' : '→'
      return result
    }
    
    // Pobierz dane i oblicz sesje dla każdego tokena
    const tokenSessions = {}
    for (const token of tokens) {
      const priceFile = path.join(DATA_DIR, token, 'spot', 'binance', '1d', 'data.json')
      if (!fs.existsSync(priceFile)) continue
      
      const priceData = JSON.parse(fs.readFileSync(priceFile, 'utf-8'))
      if (!priceData || priceData.length === 0) continue
      
      // Użyj ostatnich `days` dni (lub mniej jeśli mniej available)
      const recentData = priceData.slice(-Math.min(days, priceData.length))
      tokenSessions[token] = calculateSession(recentData)
    }
    
    // Porównaj każdy token z BTC
    const btc = tokenSessions['BTC']
    if (!btc) return res.json({ error: 'No BTC data' })
    
    let better = 0, worse = 0, equal = 0
    let totalChange = 0, totalBtcChange = 0
    
    for (const token of Object.keys(tokenSessions)) {
      if (token === 'BTC') continue
      const sess = tokenSessions[token]
      if (!sess) continue
      
      // Score: ↑=+1, ↓=-1, →=0
      const tokenScore = (sess.Asian === '↑' ? 1 : sess.Asian === '↓' ? -1 : 0) +
                     (sess.London === '↑' ? 1 : sess.London === '↓' ? -1 : 0) +
                     (sess.American === '↑' ? 1 : sess.American === '↓' ? -1 : 0)
      const btcScore = (btc.Asian === '↑' ? 1 : btc.Asian === '↓' ? -1 : 0) +
                    (btc.London === '↑' ? 1 : btc.London === '↓' ? -1 : 0) +
                    (btc.American === '↑' ? 1 : btc.American === '↓' ? -1 : 0)
      
      totalChange += tokenScore
      totalBtcChange += btcScore
      
      if (tokenScore > btcScore) better++
      else if (tokenScore < btcScore) worse++
      else equal++
    }
    
    // Średnia zmiana
    const tokenCount = Object.keys(tokenSessions).length - 1
    const avgChange = tokenCount > 0 ? (totalChange / tokenCount).toFixed(2) : '0'
    const avgChange30d = tokenCount > 0 ? (totalBtcChange / tokenCount).toFixed(2) : '0'  // vs BTC
    const avgChangeTrend = parseFloat(avgChange) > parseFloat(avgChange30d) ? '↓' : parseFloat(avgChange) < parseFloat(avgChange30d) ? '↑' : '→'
    
    const bullPercent = tokenCount > 0 ? Math.round(better / tokenCount * 100) : 0
    const bearPercent = tokenCount > 0 ? Math.round(worse / tokenCount * 100) : 0
    const sentiment = better > worse ? 'Bull' : worse > better ? 'Bear' : 'Neutral'
    
    // Session trends - oblicz dla WSZYSTKICH timeframe'ów (7, 30, 90, 365)
    const sessionTrendsByPeriod = {}
    for (const period of [7, 30, 90, 365]) {
      const periodTrends = { Asian: {up:0, down:0}, London: {up:0, down:0}, American: {up:0, down:0} }
      for (const token of Object.keys(tokenSessions)) {
        const s = tokenSessions[token]
        if (!s) continue
        for (const sn of ['Asian', 'London', 'American']) {
          if (s[sn] === '↑') periodTrends[sn].up++
          else if (s[sn] === '↓') periodTrends[sn].down++
        }
      }
      // Get dominant for each session
      const periodResult = {}
      for (const sn of ['Asian', 'London', 'American']) {
        const up = periodTrends[sn].up, down = periodTrends[sn].down
        periodResult[sn] = up > down ? '↑' : down > up ? '↓' : '→'
      }
      sessionTrendsByPeriod[period] = periodResult
    }
    
    // Default: 7d trends (użytkownik chciał 7d)
    const sessionTrends = sessionTrendsByPeriod[7]
    
    // Daily trends - prawdziwe sesje z hourly data (ostatnie 7 dni)
    const dailyTrends = []
    const hourFile = path.join(DATA_DIR, 'BTC', 'spot', 'binance', '1h', 'data.json')
    if (fs.existsSync(hourFile)) {
      const hourData = JSON.parse(fs.readFileSync(hourFile, 'utf-8'))
      
      // Grupuj po dniach (yyyy-mm-dd)
      const byDay = {}
      for (const c of hourData) {
        const day = new Date(c[0]).toISOString().slice(0, 10) // yyyy-mm-dd
        if (!byDay[day]) byDay[day] = []
        byDay[day].push(c)
      }
      
      // Weź ostatnie 7 dni
      const days = Object.keys(byDay).sort().slice(-7)
      
      for (const day of days) {
        const candles = byDay[day]
        let asianUp = 0, asianDown = 0
        let londonUp = 0, londonDown = 0
        let americanUp = 0, americanDown = 0
        
        for (const c of candles) {
          const h = new Date(c[0]).getUTCHours()
          const change = c[4] - c[1]
          
          if (h < 9) { // Asian: 00:00-08:59
            if (change > 0) asianUp++
            else if (change < 0) asianDown++
          } else if (h < 17) { // London: 09:00-16:59
            if (change > 0) londonUp++
            else if (change < 0) londonDown++
          } else { // American: 17:00-23:59
            if (change > 0) americanUp++
            else if (change < 0) americanDown++
          }
        }
        
        const result = { date: day.slice(5) }
        result.Asian = asianUp > asianDown ? '↑' : asianDown > asianUp ? '↓' : '→'
        result.London = londonUp > londonDown ? '↑' : londonDown > londonUp ? '↓' : '→'
        result.American = americanUp > americanDown ? '↑' : americanDown > americanUp ? '↓' : '→'
        
        dailyTrends.push(result)
      }
    }
    
    // Bull/Bear sessions - na podstawie sumy NETTO (↑ - ↓)
    const netScores = {}
    for (const token of Object.keys(tokenSessions)) {
      const s = tokenSessions[token]
      if (!s) continue
      netScores[token] = (s.Asian === '↑' ? 1 : s.Asian === '↓' ? -1 : 0) +
                         (s.London === '↑' ? 1 : s.London === '↓' ? -1 : 0) +
                         (s.American === '↑' ? 1 : s.American === '↓' ? -1 : 0)
    }
    
    const values = Object.values(netScores).filter(v => v !== undefined)
    const avgNet = values.length > 0 ? values.reduce((a,b)=>a+b,0) / values.length : 0
    
    // Bull: session z najwyższym NETTO, Bear: najniższym
    const sessionNetScore = (sess) => (sess.Asian === '↑' ? 1 : sess.Asian === '↓' ? -1 : 0) + (sess.London === '↑' ? 1 : sess.London === '↓' ? -1 : 0) + (sess.American === '↑' ? 1 : sess.American === '↓' ? -1 : 0)
    
    // Zbuduj listę sesji z wynikami
    const sessionResults = {
      Asian: { up: 0, down: 0, score: 0 },
      London: { up: 0, down: 0, score: 0 },
      American: { up: 0, down: 0, score: 0 }
    }
    for (const token of Object.keys(tokenSessions)) {
      const s = tokenSessions[token]
      if (!s) continue
      for (const sname of ['Asian', 'London', 'American']) {
        if (s[sname] === '↑') { sessionResults[sname].up++; sessionResults[sname].score++ }
        else if (s[sname] === '↓') { sessionResults[sname].down--; sessionResults[sname].score-- }
      }
    }
    
    const dominatingSession = Object.entries(sessionResults).sort((a,b) => b[1].score - a[1].score)[0][0]
    const dominatePercent = tokenCount > 0 ? Math.round(sessionResults[dominatingSession].up / tokenCount * 100) : 0
    const dominateAvgChange = sessionResults[dominatingSession].score.toString()
    
    const dominatingBearSession = Object.entries(sessionResults).sort((a,b) => a[1].score - b[1].score)[0][0]
    const dominateBearPercent = tokenCount > 0 ? Math.round(Math.abs(sessionResults[dominatingBearSession].down) / tokenCount * 100) : 0
    const dominateBearAvgChange = sessionResults[dominatingBearSession].score.toString()
    
    res.json({
      total: tokenCount,
      requestedDays: days,
      availableDays: Math.min(days, 1005),
      betterThanBTC: better,
      worseThanBTC: worse,
      equalToBTC: equal,
      btcScore: totalBtcChange,
      dominatingSession,
      dominatePercent,
      dominateAvgChange,
      sessionTrends,
      sessionTrendsByPeriod,  // wszystkie okresy
      dailyTrends,  // per day results
      dominatingBearSession,
      dominateBearPercent,
      dominateBearAvgChange,
      avgChange,
      avgChange30d,
      avgChangeTrend,
      sentiment,
      bullPercent,
      bearPercent,
      timestamp: new Date().toISOString(),
      dataSource: 'database:BTC/spot/binance/1h'
    })
  } catch (e) { res.json({ error: e.message }) }
})
// === MARKET CAP GROUPS API - zwraca aggregate market cap dla grup ===
app.get('/market-cap-groups', async (req, res) => {
  try {
    const days = parseFloat(req.query.days) || 7
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000)
    
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const allTokens = fs.readdirSync(DATA_DIR).filter(f => 
      fs.statSync(path.join(DATA_DIR, f)).isDirectory() &&
      fs.existsSync(path.join(DATA_DIR, f, 'market_cap.json'))
    )
    
    // Group definitions (static for now)
    const btcSet = new Set(['BTC'])
    const ethSet = new Set(['ETH'])
    const top10Tokens = ['SOL', 'BNB', 'XRP', 'ADA', 'AVAX', 'DOT', 'LINK', 'UNI', 'MATIC', 'DOGE']
    const top10Set = new Set(top10Tokens)
    
    // Aggregate current values
    let current = { btc: 0, eth: 0, top10: 0, others: 0 }
    let count = { btc: 0, eth: 0, top10: 0, others: 0 }
    
    for (const token of allTokens) {
      const mcFile = path.join(DATA_DIR, token, 'market_cap.json')
      let mc = 0
      try {
        const mcData = JSON.parse(fs.readFileSync(mcFile, 'utf8'))
        mc = mcData.marketCap || 0
      } catch(e) { continue }
      
      if (!mc || mc === 0) continue
      
      if (btcSet.has(token)) { current.btc += mc; count.btc++ }
      else if (ethSet.has(token)) { current.eth += mc; count.eth++ }
      else if (top10Set.has(token)) { current.top10 += mc; count.top10++ }
      else { current.others += mc; count.others++ }
    }
    
    const totalMC = current.btc + current.eth + current.top10 + current.others
    
    res.json({
      days,
      total: totalMC,
      lines: {
        btc: { value: current.btc, pct: totalMC > 0 ? (current.btc/totalMC)*100 : 0 },
        eth: { value: current.eth, pct: totalMC > 0 ? (current.eth/totalMC)*100 : 0 },
        top10: { value: current.top10, pct: totalMC > 0 ? (current.top10/totalMC)*100 : 0 },
        others: { value: current.others, pct: totalMC > 0 ? (current.others/totalMC)*100 : 0 }
      },
      count,
      timestamp: Date.now()
    })
  } catch (e) { res.json({ error: e.message }) }
})

// === VOLUME GROUPS API - zwraca aggregate volume dla grup ===
app.get('/volume-groups', async (req, res) => {
  try {
    const days = parseFloat(req.query.days) || 7
    const tf = '1h'
    
    const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
    const allTokens = fs.readdirSync(DATA_DIR).filter(f => 
      fs.statSync(path.join(DATA_DIR, f)).isDirectory()
    )
    
    const btcSet = new Set(['BTC'])
    const ethSet = new Set(['ETH'])
    const top10Tokens = ['SOL', 'BNB', 'XRP', 'ADA', 'AVAX', 'DOT', 'LINK', 'UNI', 'MATIC', 'DOGE']
    const top10Set = new Set(top10Tokens)
    
    let current = { btc: 0, eth: 0, top10: 0, others: 0 }
    
    for (const token of allTokens) {
      const candlesFile = path.join(DATA_DIR, token, 'spot', 'binance', tf, 'data.json')
      if (!fs.existsSync(candlesFile)) continue
      
      try {
        const candles = JSON.parse(fs.readFileSync(candlesFile, 'utf8'))
        if (!candles || candles.length === 0) continue
        
        // Sum last 24h volume
        let vol24h = 0
        const now = Date.now()
        for (let i = candles.length - 1; i >= 0 && i >= candles.length - 24; i--) {
          const c = candles[i]
          if (c[0] > now - 25*60*60*1000) {
            vol24h += (c[5] || 0) * (c[4] || 0)
          }
        }
        
        if (vol24h === 0) continue
        
        if (btcSet.has(token)) current.btc += vol24h
        else if (ethSet.has(token)) current.eth += vol24h
        else if (top10Set.has(token)) current.top10 += vol24h
        else current.others += vol24h
      } catch(e) { continue }
    }
    
    const totalVol = current.btc + current.eth + current.top10 + current.others
    
    res.json({
      days,
      total: totalVol,
      lines: {
        btc: { value: current.btc, pct: totalVol > 0 ? (current.btc/totalVol)*100 : 0 },
        eth: { value: current.eth, pct: totalVol > 0 ? (current.eth/totalVol)*100 : 0 },
        top10: { value: current.top10, pct: totalVol > 0 ? (current.top10/totalVol)*100 : 0 },
        others: { value: current.others, pct: totalVol > 0 ? (current.others/totalVol)*100 : 0 }
      },
      timestamp: Date.now()
    })
  } catch (e) { res.json({ error: e.message }) }
})

// === HL DATA PROXY - REMOVED 2026-07-25 ===
// These endpoints pointed to :54451 which is not running.
// /hl-all, /hl-data/:symbol, /hl-data-all - DEAD CODE removed.
// If needed in future, implement from local /hyperliquid/ data instead.

// Import CCXT for multi-exchange
import { fetchCrossExchangeTicker, fetchCrossExchangeOHLCV } from './src/utils/ccxtExchange.js'

// AGGREGATED endpoint - HL + inne giełdy
async function fetchAggregatedData(symbol, dataDir) {
  const result = { symbol, timestamp: Date.now(), hl: {}, exchanges: {} }
  try {
    const priceFile = path.join(dataDir, symbol, 'live_price.json')
    const oiFile = path.join(dataDir, symbol, 'oi_history/data.json')
    let price = null, bid = null, ask = null, oi = null
    if (fs.existsSync(priceFile)) {
      const p = JSON.parse(fs.readFileSync(priceFile))
      bid = parseFloat(p.bid); ask = parseFloat(p.ask); price = (bid + ask) / 2
    }
    if (fs.existsSync(oiFile)) {
      const oiData = JSON.parse(fs.readFileSync(oiFile))
      oi = oiData[oiData.length - 1]?.oi
    }
    result.hl = { price, bid, ask, oi }
  } catch (e) { result.hl = { error: e.message } }
  try {
    const ccxtData = await fetchCrossExchangeTicker(symbol)
    result.exchanges = ccxtData.sources
  } catch (e) { result.exchanges = { error: e.message } }
  return result
}

app.get('/aggregated/:symbol', async (req, res) => {
  const { symbol } = req.params
  if (!symbol) return res.status(400).json({ error: 'Symbol required' })
  try { res.json(await fetchAggregatedData(symbol, DATA_DIR)) } catch (e) { res.status(500).json({ error: e.message }) }
})

// NEW: Aggregated average prices endpoint (with Unified Cache!)
app.get('/price-avg/:symbol', async (req, res) => {
  const { symbol } = req.params
  const cacheKey = symbol.toUpperCase()
  
  // Check cache first
  const cached = readCache('price', cacheKey)
  if (cached) {
    return res.json(cached)
  }
  
  try {
    const data = await fetchAggregatedData(symbol, DATA_DIR)
    const result = { symbol, timestamp: Date.now() }
    
    // Calculate futures average (all perp/market sources)
    const futuresPrices = []
    const spotPrices = []
    
    for (const [exchange, exData] of Object.entries(data.exchanges || {})) {
      if (exData?.price) {
        if (exchange.includes('_spot')) {
          spotPrices.push(exData.price)
        } else {
          futuresPrices.push(exData.price)
        }
      }
    }
    
    // Add HL as futures if available
    if (data.hl?.price) futuresPrices.push(data.hl.price)
    
    result.futuresAvg = futuresPrices.length > 0 
      ? futuresPrices.reduce((a,b) => a+b, 0) / futuresPrices.length 
      : null
    result.spotAvg = spotPrices.length > 0 
      ? spotPrices.reduce((a,b) => a+b, 0) / spotPrices.length 
      : null
    result.spread = result.futuresAvg && result.spotAvg 
      ? ((result.futuresAvg - result.spotAvg) / result.spotAvg * 100).toFixed(2) + '%' 
      : null
    result.sources = { futures: futuresPrices.length, spot: spotPrices.length }
    result.prices = data.exchanges || {}
    
    // Save to cache
    writeCache('price', cacheKey, result)
    
    res.json(result)
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/generate-report', async (req, res) => {
  const jobId = 'job-' + Date.now()
  reportStatus = { jobId, total: 186, current: 0, currentToken: '', status: 'running' }
  res.json({ jobId, total: 186, current: 0, currentToken: '', status: 'running' })
  fetch('http://localhost:54450/generate-report').catch(() => {})
})


// ============================================================
// NEW /generate-report — FIXED v2.1 — Artem's PM fix
// ============================================================
// Bugs fixed:
// 1. superScore normalization (was always 100)
// 2. entryZone/TP ATR calculation (was same price)
// 3. Dashboard section restored (was completely missing)
// 4. trendChange/trend/signals/stochastic/macd/ichimoku added per token
// ============================================================

let lastGeneratedReport = null
let lastGeneratedTime = 0
const CACHE_TTL_MS = 5 * 60 * 1000

// Max possible raw score for normalization (9 indicators * max 1.5 per variant)
const MAX_RAW_SCORE = 9 * 1.5

function calcSignalScore(symbol, ind, price, bbStats, rsiStats, smaStats, vwapStats, pivotStats, tdStats, obvStats, adlStats, psarStats) {
  if (!ind || !ind.sma12) return { buyScore: 0, sellScore: 0, netScore: 0, rawScores: {} }

  let buyScore = 0, sellScore = 0, rawScores = {}

  const bbV = calcBBVariants(ind, price)
  rawScores.BB = bbV.C4_PositionPercent
  const bbMult = bbStats[symbol + '_C1_UpperShort_1h']?.mult ?? 1.0
  if (bbV.C1_UpperShort < 0) sellScore += bbV.C1_UpperShort * bbMult
  if (bbV.C2_LowerLong > 0) buyScore += bbV.C2_LowerLong * bbMult
  buyScore += bbV.C4_PositionPercent * bbMult

  const rsiV = calcRSIVariants(ind)
  rawScores.RSI = rsiV.signal
  buyScore += rsiV.RSI_40 * (rsiStats[symbol + '_RSI_40_1h']?.mult ?? 1.0)
  sellScore += rsiV.RSI_45 * (rsiStats[symbol + '_RSI_45_1h']?.mult ?? 1.0)
  buyScore += rsiV.RSI_55 * (rsiStats[symbol + '_RSI_55_1h']?.mult ?? 1.0)
  sellScore += rsiV.RSI_60 * (rsiStats[symbol + '_RSI_60_1h']?.mult ?? 1.0)

  const smaV = calcSMAVariants(ind, price)
  rawScores.SMA = smaV.signal
  buyScore += smaV.SMA_12_Golden * (smaStats[symbol + '_SMA_12_Golden_1h']?.mult ?? 1.0)
  sellScore += smaV.SMA_12_Death * (smaStats[symbol + '_SMA_12_Death_1h']?.mult ?? 1.0)
  buyScore += smaV.SMA_36_Golden * (smaStats[symbol + '_SMA_36_Golden_1h']?.mult ?? 1.0)

  const vwapV = calcVWAPVariants(ind, price)
  rawScores.VWAP = vwapV.signal
  buyScore += vwapV.VWAP_Cross_Above * (vwapStats[symbol + '_VWAP_Cross_Above_1h']?.mult ?? 1.0)
  sellScore += vwapV.VWAP_Cross_Below * (vwapStats[symbol + '_VWAP_Cross_Below_1h']?.mult ?? 1.0)
  buyScore += vwapV.VWAP_Retest_Upper * (vwapStats[symbol + '_VWAP_Retest_Upper_1h']?.mult ?? 1.0)
  sellScore += vwapV.VWAP_Retest_Lower * (vwapStats[symbol + '_VWAP_Retest_Lower_1h']?.mult ?? 1.0)

  const pivotV = calcPivotVariants(ind, price)
  rawScores.PIVOT = pivotV.signal
  buyScore += pivotV.PIVOT_S1_Touch * (pivotStats[symbol + '_PIVOT_S1_Touch_1h']?.mult ?? 1.0)
  sellScore += pivotV.PIVOT_R1_Touch * (pivotStats[symbol + '_PIVOT_R1_Touch_1h']?.mult ?? 1.0)

  const tdV = calcTDVariants(ind)
  rawScores.TD = tdV.signal
  buyScore += tdV.tdBuySignal * (tdStats[symbol + '_TD_Buy_9_1h']?.mult ?? 1.0)
  sellScore += tdV.tdSellSignal * (tdStats[symbol + '_TD_Sell_9_1h']?.mult ?? 1.0)

  const obvV = calcOBVVariants(ind)
  rawScores.OBV = obvV.signal
  buyScore += obvV.obvUp * (obvStats[symbol + '_OBV_Up_1h']?.mult ?? 1.0)
  sellScore += obvV.obvDown * (obvStats[symbol + '_OBV_Down_1h']?.mult ?? 1.0)

  const adlV = calcADLVariants(ind)
  rawScores.ADL = adlV.signal
  buyScore += adlV.adlUp * (adlStats[symbol + '_ADL_Up_1h']?.mult ?? 1.0)
  sellScore += adlV.adlDown * (adlStats[symbol + '_ADL_Down_1h']?.mult ?? 1.0)

  const psarV = calcPSARVariants(ind)
  rawScores.PSAR = psarV.signal
  buyScore += psarV.psarBuy * (psarStats[symbol + '_PSAR_Buy_1h']?.mult ?? 1.0)
  sellScore += psarV.psarSell * (psarStats[symbol + '_PSAR_Sell_1h']?.mult ?? 1.0)

  return { buyScore, sellScore, netScore: buyScore + sellScore, rawScores }
}

function calcBBVariants(ind, price) {
  const bbUpper = parseFloat(ind.bbUpper), bbLower = parseFloat(ind.bbLower)
  if (!bbUpper || !bbLower || !price || bbUpper === bbLower) return { C1_UpperShort: 0, C2_LowerLong: 0, C3_MiddleNeutral: 0, C4_PositionPercent: 0, percentB: 50 }
  const range = bbUpper - bbLower, percentB = range > 0 ? ((price - bbLower) / range) * 100 : 50
  return { C1_UpperShort: percentB > 80 ? -1 : 0, C2_LowerLong: percentB < 20 ? 1 : 0, C3_MiddleNeutral: (percentB >= 40 && percentB <= 60) ? 0.2 : 0, C4_PositionPercent: (percentB - 50) / 50, percentB }
}

function calcRSIVariants(ind) {
  const rsi14 = parseFloat(ind.rsi14) || 50, signal = (rsi14 - 50) / 50
  return { signal, RSI_40: rsi14 < 40 ? 1 : 0, RSI_45: (rsi14 >= 40 && rsi14 < 45) ? 0.5 : (rsi14 > 55 && rsi14 <= 60) ? -0.5 : 0, RSI_55: (rsi14 > 45 && rsi14 <= 55) ? 0.3 : 0, RSI_60: rsi14 > 60 ? -1 : 0 }
}

function calcSMAVariants(ind, price) {
  const sma12 = parseFloat(ind.sma12) || 0, sma36 = parseFloat(ind.sma36) || 0, sma98 = parseFloat(ind.sma98) || 0, curr = price || 0
  if (!curr) return { signal: 0, SMA_12_Golden: 0, SMA_12_Death: 0, SMA_36_Golden: 0 }
  const SMA_12_Golden = (curr > sma12 && sma12 > sma36) ? 1 : 0, SMA_12_Death = (curr < sma12 && sma12 < sma36) ? -1 : 0, SMA_36_Golden = (sma36 > sma98) ? 1 : 0
  return { signal: (SMA_12_Golden - Math.abs(SMA_12_Death)) * 0.5 + SMA_36_Golden * 0.5, SMA_12_Golden, SMA_12_Death, SMA_36_Golden }
}

function calcVWAPVariants(ind, price) {
  const vwap = parseFloat(ind.vwap) || 0, vwapUpper1 = parseFloat(ind.vwapUpper1) || 0, vwapLower1 = parseFloat(ind.vwapLower1) || 0
  const vwapCrossAbove = ind.vwapCrossAbove ? 1 : 0, vwapCrossBelow = ind.vwapCrossBelow ? -1 : 0
  const vwapRetestUpper = (vwapUpper1 > 0 && price > vwapUpper1) ? 1 : 0, vwapRetestLower = (vwapLower1 > 0 && price < vwapLower1) ? -1 : 0
  const signal = (price > vwap ? 1 : price < vwap ? -1 : 0) * 0.5 + vwapCrossAbove - Math.abs(vwapCrossBelow) * 0.5
  return { signal, VWAP_Cross_Above: vwapCrossAbove, VWAP_Cross_Below: vwapCrossBelow, VWAP_Retest_Upper: vwapRetestUpper, VWAP_Retest_Lower: vwapRetestLower }
}

function calcPivotVariants(ind, price) {
  const r1 = parseFloat(ind.r1) || 0, s1 = parseFloat(ind.s1) || 0
  if (!r1 || !s1 || !price) return { signal: 0, PIVOT_S1_Touch: 0, PIVOT_R1_Touch: 0 }
  const distToR1 = Math.abs((price - r1) / r1 * 100), distToS1 = Math.abs((price - s1) / s1 * 100)
  const PIVOT_S1_Touch = distToS1 < 2 ? 1 : 0, PIVOT_R1_Touch = distToR1 < 2 ? -1 : 0
  return { signal: (PIVOT_S1_Touch - Math.abs(PIVOT_R1_Touch)) * 0.5, PIVOT_S1_Touch, PIVOT_R1_Touch }
}

function calcTDVariants(ind) {
  const tdBuy = parseInt(ind.tdBuy) || 0, tdSell = parseInt(ind.tdSell) || 0
  const tdBuySignal = tdBuy >= 9 ? 1 : tdBuy >= 5 ? 0.5 : 0, tdSellSignal = tdSell >= 9 ? -1 : tdSell >= 5 ? -0.5 : 0
  return { signal: (tdBuySignal - Math.abs(tdSellSignal)) * 0.5, tdBuySignal, tdSellSignal, tdBuy, tdSell }
}

function calcOBVVariants(ind) {
  const obv = parseInt(ind.obv) || 0, obvSlope = parseFloat(ind.obvSlope) || 0
  const obvUp = obv > 0 && obvSlope > 0 ? 1 : 0, obvDown = obv < 0 && obvSlope < 0 ? -1 : 0
  return { signal: (obvUp - Math.abs(obvDown)) * 0.5, obvUp, obvDown }
}

function calcADLVariants(ind) {
  const adl = parseInt(ind.adl) || 0, adlSlope = parseFloat(ind.adlSlope) || 0
  const adlUp = adl > 0 && adlSlope > 0 ? 1 : 0, adlDown = adl < 0 && adlSlope < 0 ? -1 : 0
  return { signal: (adlUp - Math.abs(adlDown)) * 0.5, adlUp, adlDown }
}

function calcPSARVariants(ind) {
  const psarSig = ind.parabolicSignal, psarBuy = psarSig === 'BUY' ? 1 : 0, psarSell = psarSig === 'SELL' ? -1 : 0
  return { signal: (psarBuy - Math.abs(psarSell)) * 0.5, psarBuy, psarSell }
}

// === TREND CHANGE (from old report) ===
function calcTrendChange(ind, currentPrice) {
  if (!ind) return { changeScore: 0, direction: null, signals: [], bbPosition: null }
  let score = 0
  const signals = []
  const curr = currentPrice || 0
  const rsi = parseFloat(ind.rsi) || 50

  if (rsi > 60) { score += 5; signals.push('RSI >60') }
  else if (rsi < 40) { score += 5; signals.push('RSI <40') }
  if (ind.rsiDivergence === 'BULLISH') { score += 5; signals.push('RSI DIV+') }
  if (ind.rsiDivergence === 'BEARISH') { score += 5; signals.push('RSI DIV-') }
  if (ind.obvDivergence === 'BULLISH') { score += 5; signals.push('OBV DIV+') }
  if (ind.obvDivergence === 'BEARISH') { score += 5; signals.push('OBV DIV-') }

  const stochK = parseFloat(ind.stochK)
  if (stochK < 20) { score += 2; signals.push('STOCH OS') }
  else if (stochK > 80) { score += 2; signals.push('STOCH OB') }

  const bbu = parseFloat(ind.bbUpper), bbl = parseFloat(ind.bbLower)
  let bbPosition = null
  if (bbu && bbl && curr) {
    bbPosition = (curr - bbl) / (bbu - bbl) * 100
    if (bbPosition < 15) { score += 3; signals.push('BB dolna') }
    else if (bbPosition > 85) { score += 3; signals.push('BB górna') }
  }

  const r1 = parseFloat(ind.r1) || 0, s1 = parseFloat(ind.s1) || 0
  if (r1 && s1 && curr) {
    const distToR1 = Math.abs((curr - r1) / r1 * 100), distToS1 = Math.abs((curr - s1) / s1 * 100)
    if (distToR1 < 2) { score += 3; signals.push('PIVOT-opór') }
    else if (distToS1 < 2) { score += 3; signals.push('PIVOT-wsparcie') }
  }

  let direction = null
  if (ind.rsiDivergence === 'BULLISH' || ind.obvDivergence === 'BULLISH' || rsi < 30 || (stochK < 20)) direction = 'LONG'
  if (ind.rsiDivergence === 'BEARISH' || ind.obvDivergence === 'BEARISH' || rsi > 70 || (stochK > 80)) direction = direction === 'LONG' ? 'FLAT' : 'SHORT'

  return { changeScore: score, direction: direction || 'FLAT', signals: signals.join(', '), bbPosition: bbPosition?.toFixed(1) }
}

// === TREND STRENGTH (from old report) ===
function calcTrendStrength(ind, currentPrice) {
  if (!ind) return { trendScore: 0, direction: null, signals: [] }
  let score = 0
  const signals = []
  const curr = currentPrice || 0

  const sma21 = parseFloat(ind.sma21 || ind.sma20), sma50 = parseFloat(ind.sma50), sma200 = parseFloat(ind.sma200)
  if (curr > sma21 && sma21 > sma50 && sma50 > sma200) { score += 10; signals.push('SMA up') }
  else if (curr < sma21 && sma21 < sma50 && sma50 < sma200) { score -= 10; signals.push('SMA down') }
  else if (curr > sma21 && sma21 > sma50) { score += 5; signals.push('SMA 21>50') }
  else if (curr < sma21 && sma21 < sma50) { score -= 5; signals.push('SMA 21<50') }
  if (sma50 > 0 && sma200 > 0 && sma50 > sma200) { score += 5; signals.push('Golden') }
  if (sma50 > 0 && sma200 > 0 && sma50 < sma200) { score -= 5; signals.push('Death') }

  const adlVal = parseInt(ind.adl || 0)
  if (adlVal > 0) { score += 5; signals.push('ADL+') }
  else if (adlVal < 0) { score -= 5; signals.push('ADL-') }

  if (ind.parabolicSignal === 'BUY') { score += 5; signals.push('PSAR+') }
  if (ind.parabolicSignal === 'SELL') { score -= 5; signals.push('PSAR-') }

  if (ind.tdBuy >= 5) { score += 2; signals.push(`TD+${ind.tdBuy}`) }
  if (ind.tdSell >= 5) { score -= 2; signals.push(`TD-${ind.tdSell}`) }

  const direction = score > 5 ? 'LONG' : score < -5 ? 'SHORT' : 'FLAT'
  return { trendScore: score, direction, signals: signals.join(', ') }
}

// === SIGNAL GENERATION (from old report) ===
function generateSignals(symbol, ind1h, ind3h, ind1d, price, rsiStats, bbStats) {
  const signals = []
  const rsi1h = parseFloat(ind1h?.rsi) || 50
  const rsi3h = parseFloat(ind3h?.rsi) || 50

  // Kijun zone signal (signature edge from old report)
  const kijun3h = parseFloat(ind3h?.ichimokuKijun) || 0
  if (kijun3h > 0 && price > 0) {
    const distPct = Math.abs((price - kijun3h) / kijun3h * 100)
    if (distPct < 0.5) {
      signals.push({
        signalId: `kijun_zone_long_3h_${symbol}`,
        token: symbol,
        timeframe: '3h',
        type: 'zone',
        direction: 'long',
        confidence: rsiStats[symbol + '_RSI_40_1h']?.mult ? Math.round((rsiStats[symbol + '_RSI_40_1h'].mult / 2) * 100) : 67,
        edge: 'Kijun-RSI-3H',
        description: `Price within ±0.5% of Kijun (${kijun3h.toFixed(4)})`,
        data: { kijunValue: kijun3h, currentPrice: price, distancePct: distPct.toFixed(2), inZone: true },
        validUntil: new Date(Date.now() + 4 * 3600000).toISOString()
      })
    }
  }

  // RSI divergence
  if (ind1h?.rsiDivergence === 'BULLISH') {
    signals.push({
      signalId: `rsi_divergence_bullish_1h_${symbol}`,
      token: symbol,
      timeframe: '1h',
      type: 'divergence',
      direction: 'long',
      confidence: 70,
      edge: 'RSI-Divergence',
      description: 'RSI bullish divergence on 1h',
      data: { indicator: 'RSI', timeframe: '1h', signal: 'BULLISH' },
      validUntil: new Date(Date.now() + 4 * 3600000).toISOString()
    })
  }
  if (ind1h?.rsiDivergence === 'BEARISH') {
    signals.push({
      signalId: `rsi_divergence_bearish_1h_${symbol}`,
      token: symbol,
      timeframe: '1h',
      type: 'divergence',
      direction: 'short',
      confidence: 70,
      edge: 'RSI-Divergence',
      description: 'RSI bearish divergence on 1h',
      data: { indicator: 'RSI', timeframe: '1h', signal: 'BEARISH' },
      validUntil: new Date(Date.now() + 4 * 3600000).toISOString()
    })
  }

  // BB squeeze breakout (signature edge)
  const bbUpper = parseFloat(ind1h?.bbUpper) || 0, bbLower = parseFloat(ind1h?.bbLower) || 0
  if (bbUpper && bbLower && price) {
    const range = bbUpper - bbLower
    const percentB = (price - bbLower) / range * 100
    const bbMult = bbStats[symbol + '_C1_UpperShort_1h']?.mult ?? 1.0
    if (percentB > 90 && bbMult >= 1.5) {
      signals.push({
        signalId: `bb_squeeze_breakout_1h_${symbol}`,
        token: symbol,
        timeframe: '1h',
        type: 'breakout',
        direction: 'short',
        confidence: Math.round(bbMult * 50),
        edge: 'BB-Squeeze',
        description: `BB upper touch + squeeze (BB mult: ${bbMult})`,
        data: { bbUpper, bbLower, percentB: percentB.toFixed(1), range: range.toFixed(4) },
        validUntil: new Date(Date.now() + 2 * 3600000).toISOString()
      })
    }
    if (percentB < 10 && bbMult >= 1.5) {
      signals.push({
        signalId: `bb_squeeze_bounce_1h_${symbol}`,
        token: symbol,
        timeframe: '1h',
        type: 'bounce',
        direction: 'long',
        confidence: Math.round(bbMult * 50),
        edge: 'BB-Squeeze',
        description: `BB lower bounce + squeeze (BB mult: ${bbMult})`,
        data: { bbUpper, bbLower, percentB: percentB.toFixed(1), range: range.toFixed(4) },
        validUntil: new Date(Date.now() + 2 * 3600000).toISOString()
      })
    }
  }

  return signals
}

function computeBreakdown(tfScores) {
  const indicators = ['BB', 'RSI', 'SMA', 'VWAP', 'PIVOT', 'TD', 'OBV', 'ADL', 'PSAR'], breakdown = {}
  for (const ind of indicators) {
    const vals = Object.values(tfScores).map(s => s.rawScores?.[ind]).filter(v => v !== undefined)
    breakdown[ind] = vals.length > 0 ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length + 1) * 50) : 50
  }
  return breakdown
}

function applySortAndTop(report, sortMode, top) {
  report.tokens.sort((a, b) => {
    if (sortMode === 'scalp') return b.superScoreScalp - a.superScoreScalp
    if (sortMode === 'swing') return b.superScoreSwing - a.superScoreSwing
    return b.superScore - a.superScore
  })
  report.tokens = report.tokens.slice(0, top)
  report.tokens.forEach((t, i) => { t.rank = i + 1 })
  report.sortMode = sortMode
}

app.get('/generate-report', async (req, res) => {
  try {
    const sortMode = req.query.sort || 'combined'
    const top = parseInt(req.query.top) || 20

    if (lastGeneratedReport && (Date.now() - lastGeneratedTime) < CACHE_TTL_MS) {
      const cached = JSON.parse(JSON.stringify(lastGeneratedReport))
      applySortAndTop(cached, sortMode, top)
      return res.json(cached)
    }

    const DATA_DIR = path.join(__dirname, 'data')
    const REPORT_DIR = path.join(__dirname, 'reports')
    if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true })

    const dirs = fs.readdirSync(DATA_DIR).filter(d => {
      const hlFile = path.join(DATA_DIR, d, 'perp', 'hyperliquid', '1h', 'data.json')
      return fs.existsSync(hlFile) && d.length <= 10 && /^[A-Z0-9]+$/.test(d)
    })

    // Fetch dashboard data in parallel
    const [dom, domHistory, oiChart, sessionsHistory, topPerformers, metricsBulk, funding, gex] = await Promise.all([
      fetch('http://localhost:' + PORT + '/dominance').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:' + PORT + '/dominance/history').then(r => r.json()).catch(() => []),
      fetch('http://localhost:' + PORT + '/oi-chart?days=7').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:' + PORT + '/sessions-leaders?days=7').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:' + PORT + '/top-performers?days=7').then(r => r.json()).catch(() => []),
      fetch('http://localhost:' + PORT + '/metrics-bulk').then(r => r.json()).catch(() => ({})),
      fetch('http://localhost:' + PORT + '/hl-funding').then(r => r.json()).catch(() => []),
      fetch('http://localhost:' + PORT + '/gex-proxy').then(r => r.json()).catch(() => ({}))
    ])

    // Load stats modules
    const [bbMod, rsiMod, smaMod, vwapMod, pivotMod, tdMod, obvMod, adlMod, psarMod] = await Promise.all([
      import('./src/bb-stats.js'), import('./src/rsi-stats.js'), import('./src/sma-stats.js'),
      import('./src/vwap-stats.js'), import('./src/pivot-stats.js'), import('./src/td-stats.js'),
      import('./src/obv-stats.js'), import('./src/adl-stats.js'), import('./src/psar-stats.js')
    ])
    const bbStats = bbMod.bbStats || bbMod, rsiStats = rsiMod.rsiStats || rsiMod

    const results = []
    for (const sym of dirs) {
      reportStatus.current++
      reportStatus.currentToken = sym

      try {
        const [ind15m, ind1h, ind3h, ind1d] = await Promise.all([
          fetch('http://localhost:' + PORT + '/indicators/' + sym + '?timeframe=15m').then(r => r.json()).catch(() => ({})),
          fetch('http://localhost:' + PORT + '/indicators/' + sym + '?timeframe=1h').then(r => r.json()).catch(() => ({})),
          fetch('http://localhost:' + PORT + '/indicators/' + sym + '?timeframe=3h').then(r => r.json()).catch(() => ({})),
          fetch('http://localhost:' + PORT + '/indicators/' + sym + '?timeframe=1d').then(r => r.json()).catch(() => ({}))
        ])

        const tokenMetrics = metricsBulk.tokens?.[sym] || {}
        const price = tokenMetrics.hl?.currentPrice || tokenMetrics.perp?.currentPrice || 0
        const priceChange24h = tokenMetrics.perp?.change24h || 0
        const volume24h = tokenMetrics.perp?.vol24h || 0
        const volRatio = tokenMetrics.perp?.volRatio || 1
        const atr = parseFloat(ind1h?.atr) || parseFloat(ind1d?.atr) || 0

        const tfData = { '15m': ind15m, '1h': ind1h, '3h': ind3h, '1d': ind1d }
        const tfScores = {}
        for (const [tf, ind] of Object.entries(tfData)) {
          if (!ind || !ind.sma12) continue
          tfScores[tf] = calcSignalScore(sym, ind, price, bbStats, rsiStats, {}, {}, {}, {}, {}, {}, {})
        }

        const scalpBuy  = Math.max(0, ...Object.entries(tfScores).filter(([k]) => ['15m','1h','3h'].includes(k)).map(([,s]) => s.buyScore).filter(v => v !== undefined))
        const scalpSell = Math.min(0, ...Object.entries(tfScores).filter(([k]) => ['15m','1h','3h'].includes(k)).map(([,s]) => s.sellScore).filter(v => v !== undefined))
        const swingBuy  = Math.max(0, ...Object.entries(tfScores).filter(([k]) => ['1h','3h','1d'].includes(k)).map(([,s]) => s.buyScore).filter(v => v !== undefined))
        const swingSell = Math.min(0, ...Object.entries(tfScores).filter(([k]) => ['1h','3h','1d'].includes(k)).map(([,s]) => s.sellScore).filter(v => v !== undefined))

        const scalpNet = scalpBuy + scalpSell, swingNet = swingBuy + swingSell
        const scalpDir = scalpNet > 0.1 ? 'long' : scalpNet < -0.1 ? 'short' : 'neutral'
        const swingDir = swingNet > 0.1 ? 'long' : swingNet < -0.1 ? 'short' : 'neutral'
        const netDirection = (scalpNet + swingNet) / 2

        // FIX 1: Normalize scores against max possible score (not raw abs*100)
        // Max possible score is roughly 9 indicators * 1.5 multiplier = 13.5
        const MAX_THEORETICAL = 4.0
        const superScoreScalp = Math.min(100, Math.max(0, Math.round(Math.abs(scalpNet) / MAX_THEORETICAL * 100)))
        const superScoreSwing = Math.min(100, Math.max(0, Math.round(Math.abs(swingNet) / MAX_THEORETICAL * 100)))
        const superScore = Math.min(100, Math.max(0, Math.round(Math.abs(netDirection) / MAX_THEORETICAL * 100)))

        const direction = netDirection > 0.1 ? 'long' : netDirection < -0.1 ? 'short' : 'neutral'
        const breakdown = computeBreakdown(tfScores)
        const volatilityBand = volRatio > 2 ? 'expanded' : volRatio < 0.7 ? 'compressed' : 'normal'
        const marketContext = { price, priceChange24h: parseFloat(priceChange24h.toFixed(2)), volume24h, volumeVs7d: parseFloat(volRatio.toFixed(2)), fundingRate: 0, openInterest: 0, volatilityBand }

        // FIX 2: ATR-based entry zones and TP/SL (not same price!)
        // Entry zone = price ± ATR (real range, not ±0.5%)
        // TP = entry zone high + 2*ATR (scalp) or entry zone high + 3*ATR (swing)
        // SL = entry zone low - 0.5*ATR (buffer)
        const atrVal = atr > 0 ? atr : price * 0.01 // fallback to 1% if no ATR
        const entryLow = price > 0 ? (price - atrVal * 0.5).toFixed(price > 1000 ? 0 : 4) : null
        const entryHigh = price > 0 ? (price + atrVal * 0.5).toFixed(price > 1000 ? 0 : 4) : null

        const scalpTP_long = price > 0 ? (price + atrVal * 2.0).toFixed(price > 1000 ? 0 : 4) : null
        const scalpSL_long = price > 0 ? (price - atrVal * 1.0).toFixed(price > 1000 ? 0 : 4) : null
        const scalpTP_short = price > 0 ? (price - atrVal * 2.0).toFixed(price > 1000 ? 0 : 4) : null
        const scalpSL_short = price > 0 ? (price + atrVal * 1.0).toFixed(price > 1000 ? 0 : 4) : null
        const swingTP_long = price > 0 ? (price + atrVal * 3.0).toFixed(price > 1000 ? 0 : 4) : null
        const swingSL_long = price > 0 ? (price - atrVal * 1.5).toFixed(price > 1000 ? 0 : 4) : null
        const swingTP_short = price > 0 ? (price - atrVal * 3.0).toFixed(price > 1000 ? 0 : 4) : null
        const swingSL_short = price > 0 ? (price + atrVal * 1.5).toFixed(price > 1000 ? 0 : 4) : null

        const scalpTP = scalpDir === 'long' ? scalpTP_long : scalpTP_short
        const scalpSL = scalpDir === 'long' ? scalpSL_long : scalpSL_short
        const swingTP = swingDir === 'long' ? swingTP_long : swingTP_short
        const swingSL = swingDir === 'long' ? swingSL_long : swingSL_short

        // RR ratio: (TP - entry) / (entry - SL)
        const scalpRR = scalpSL && scalpTP && price > 0 ? parseFloat(((parseFloat(scalpTP) - price) / (price - parseFloat(scalpSL))).toFixed(2)) : 0
        const swingRR = swingSL && swingTP && price > 0 ? parseFloat(((parseFloat(swingTP) - price) / (price - parseFloat(swingSL))).toFixed(2)) : 0

        const triggerParts = []
        if (breakdown.BB !== 50) triggerParts.push(breakdown.BB > 50 ? 'BB upper' : 'BB lower')
        if (breakdown.RSI !== 50) triggerParts.push(breakdown.RSI > 50 ? 'RSI overbought' : 'RSI oversold')
        if (breakdown.SMA !== 50) triggerParts.push(breakdown.SMA > 50 ? 'SMA bullish' : 'SMA bearish')
        const triggerText = triggerParts.length > 0 ? triggerParts.slice(0, 2).join(' + ') : 'mixed signals'

        // FIX 3: Proper tradeSetup structure
        const tradeSetup = {
          scalp: {
            direction: scalpDir,
            confidence: superScoreScalp,
            entryZone: entryLow && entryHigh && entryLow !== entryHigh ? entryLow + '-' + entryHigh : null,
            entryType: 'buy_limit',
            trigger: triggerText + ' on 3H',
            tp: scalpTP,
            sl: scalpSL,
            tp2: scalpDir === 'long' && scalpTP ? (price > 0 ? (price + atrVal * 3.0).toFixed(price > 1000 ? 0 : 4) : null) : null,
            rrRatio: scalpRR,
            atr: parseFloat(atrVal.toFixed(4)),
            validUntil: new Date(Date.now() + 4 * 3600000).toISOString()
          },
          swing: {
            direction: swingDir,
            confidence: superScoreSwing,
            entryZone: entryLow && entryHigh && entryLow !== entryHigh ? entryLow + '-' + entryHigh : null,
            entryType: 'buy_limit',
            trigger: 'SMA cross + ADX trend',
            tp: swingTP,
            sl: swingSL,
            tp2: swingDir === 'long' && swingTP ? (price > 0 ? (price + atrVal * 4.5).toFixed(price > 1000 ? 0 : 4) : null) : null,
            rrRatio: swingRR,
            atr: parseFloat(atrVal.toFixed(4)),
            validUntil: new Date(Date.now() + 24 * 3600000).toISOString()
          }
        }

        // Trend Change (3h + 1d)
        const change3h = calcTrendChange(ind3h, price)
        const change1d = calcTrendChange(ind1d, price)
        const changeScore = change3h.changeScore + change1d.changeScore * 2
        const changeDirection = change1d.direction || change3h.direction
        const changeSignals = [...(change3h.signals ? [change3h.signals] : []), ...(change1d.signals ? [change1d.signals] : [])].filter(s => s)

        // Trend (3h + 1d)
        const trend3h = calcTrendStrength(ind3h, price)
        const trend1d = calcTrendStrength(ind1d, price)
        const trendScore = trend3h.trendScore + trend1d.trendScore * 2
        const trendDirection = trend1d.direction || trend3h.direction
        const trendSignals = [...(trend3h.signals ? [trend3h.signals] : []), ...(trend1d.signals ? [trend1d.signals] : [])].filter(s => s)

        // Signals
        const signals = generateSignals(sym, ind1h, ind3h, ind1d, price, rsiStats, bbStats)

        // Stochastic per TF
        const stochastic = {
          '15m': { k: parseFloat(ind15m?.stochK) || 0, d: parseFloat(ind15m?.stochD) || 0 },
          '1h': { k: parseFloat(ind1h?.stochK) || 0, d: parseFloat(ind1h?.stochD) || 0 },
          '1d': { k: parseFloat(ind1d?.stochK) || 0, d: parseFloat(ind1d?.stochD) || 0 }
        }

        // MACD
        const macd = {
          macd: parseFloat(ind1h?.macd) || 0,
          signal: parseFloat(ind1h?.macdSignal) || 0,
          histogram: parseFloat(ind1h?.macdHistogram) || 0
        }

        // Ichimoku per TF
        const getIchimokuData = (ind) => ({
          tenkan: parseFloat(ind?.ichimokuTenkan) || 0,
          kijun: parseFloat(ind?.ichimokuKijun) || 0,
          senkouA: parseFloat(ind?.ichimokuSenkouA) || 0,
          senkouB: parseFloat(ind?.ichimokuSenkouB) || 0,
          chikou: parseFloat(ind?.ichimokuChikou) || 0,
          trend: ind?.ichimokuTrend || 'N/A',
          cloud: ind?.ichimokuCloud || 'N/A'
        })

        // Orderbook
        let orderbook = {}
        try {
          const ob = await fetch('http://localhost:' + PORT + '/ob/' + sym).then(r => r.json()).catch(() => ({}))
          orderbook = {
            imbalance: ob?.current?.imbalance || 0,
            bidDepth: ob?.current?.bidDepth || 0,
            askDepth: ob?.current?.askDepth || 0,
            spread: ob?.current?.spread || 0
          }
        } catch (e) {}

        // Stats
        const kijunVal = parseFloat(ind1h?.ichimokuKijun) || 0
        const rsiVal = parseFloat(ind1h?.rsi) || 50
        const distToKijun = kijunVal > 0 ? ((price - kijunVal) / kijunVal * 100).toFixed(2) : 'N/A'
        const rsiBreak = rsiVal < 30 ? 'OVERSOLD' : rsiVal > 70 ? 'OVERBOUGHT' : 'NEUTRAL'

        // Build old-style signed score (Bill's requirement)
        const oldStyleScore = Math.round(netDirection * 10)

        results.push({
          symbol: sym,
          price: parseFloat(price),
          score: oldStyleScore,
          superScore,
          superScoreScalp,
          superScoreSwing,
          direction,
          // Bill's signed scores per TF
          score15m: Math.round((tfScores['15m']?.netScore || 0) * 10),
          score1h: Math.round((tfScores['1h']?.netScore || 0) * 10),
          score1d: Math.round((tfScores['1d']?.netScore || 0) * 10),
          // RSI per TF
          rsi15m: parseFloat(ind15m?.rsi) || 0,
          rsi1h: rsiVal,
          rsi1d: parseFloat(ind1d?.rsi) || 0,
          rsiDivergence: ind1h?.rsiDivergence || null,
          // ADX + EMA
          adx1h: parseFloat(ind1h?.adx) || 0,
          ema21: parseFloat(ind1h?.ema21) || 0,
          // Breakdown (Bill's requirement)
          breakdown,
          // Trend change / trend (Bill's requirement)
          trendChange: {
            score: changeScore,
            direction: changeDirection,
            signals: changeSignals.join(', '),
            bbPosition: change3h.bbPosition
          },
          trend: {
            score: trendScore,
            direction: trendDirection,
            signals: trendSignals.join(', ')
          },
          // Signals array (Bill's requirement)
          signals,
          // Orderbook
          orderbook,
          // Ichimoku
          ichimoku15m: getIchimokuData(ind15m),
          ichimoku1h: getIchimokuData(ind1h),
          ichimoku1d: getIchimokuData(ind1d),
          // MACD + Stochastic
          macd,
          stochastic,
          // Stats
          stats: { distToKijun, rsiBreak, rsi1h: rsiVal.toFixed(1), atr },
          // Trade setups (Bill's requirement)
          tradeSetups: signals.length > 0 ? signals.filter(s => s.confidence > 50).map(sig => ({
            setupId: sig.signalId + '-' + new Date().toISOString().slice(0, 10),
            token: sym,
            strategy: sig.edge,
            timeframe: sig.timeframe,
            direction: sig.direction,
            entry: {
              type: 'buy_limit',
              price: sig.direction === 'long' ? entryHigh : entryLow,
              trigger: sig.type + ' on ' + sig.timeframe,
              logic: sig.description
            },
            stopLoss: {
              price: sig.direction === 'long' ? scalpSL_long : scalpSL_short,
              distancePct: atrVal > 0 ? ((atrVal / price) * 100).toFixed(2) : '1.0',
              logic: 'below_kijun_and_atr_distance'
            },
            tp: sig.direction === 'long' ? scalpTP_long : scalpTP_short,
            rrRatio: scalpRR,
            confidence: sig.confidence,
            edge: sig.edge,
            validUntil: sig.validUntil
          })) : [],
          // tradeSetup shorthand
          tradeSetup,
          // Market context
          marketContext
        })
      } catch (e) { console.log('ERROR for', sym, ':', e.message) }
    }

    results.sort((a, b) => {
      if (sortMode === 'scalp') return b.superScoreScalp - a.superScoreScalp
      if (sortMode === 'swing') return b.superScoreSwing - a.superScoreSwing
      return b.superScore - a.superScore
    })

    const topResults = results.slice(0, top)

    // FIX 3: FULL DASHBOARD RESTORED (Bill's requirement)
    const report = {
      generatedAt: new Date().toISOString(),
      dashboard: {
        dominance: dom,
        dominanceHistory: domHistory,
        oiChart,
        sessionsHistory,
        topPerformers,
        metricsBulk,
        funding,
        gex
      },
      sortMode,
      tokens: topResults.map((t, i) => ({ rank: i + 1, ...t })),
      metadata: { totalTokens: dirs.length, version: '2.1' }
    }

    lastGeneratedReport = JSON.parse(JSON.stringify(report))
    lastGeneratedTime = Date.now()

    const localDate = new Date(); localDate.setHours(localDate.getHours() + 2)
    const filename = 'agent-report-' + localDate.toISOString().slice(0, 10) + '.json'
    const filepath = path.join(REPORT_DIR, filename)
    fs.writeFileSync(filepath, JSON.stringify(report, null, 2))

    console.log('[REPORT v2.1] DONE! Saved:', filename, '| tokens:', results.length, '| dashboard: OK')
    reportStatus = { status: 'done', current: dirs.length, total: dirs.length, filename }
    res.json(report)
  } catch (e) { res.status(500).json({ error: e.message }) }
})


app.get('/report-refresh', async (req, res) => {

  if (lastGeneratedReport) {
    const fresh = JSON.parse(JSON.stringify(lastGeneratedReport))
    fresh.generatedAt = new Date().toISOString()
    fresh.metadata.forcedRefresh = true
    return res.json(fresh)
  }
  res.json({ error: 'No report in cache yet. Use /generate-report first.' })
})


// Endpoint: List reports
app.get('/report-status', (req, res) => {
  res.json(reportStatus)
})

app.get('/reports', (req, res) => {
  try {
    const REPORT_DIR = path.join(__dirname, 'reports')
    if (!fs.existsSync(REPORT_DIR)) return res.json([])
    const files = fs.readdirSync(REPORT_DIR).filter(f => f.endsWith('.json')).sort().reverse()
    const reports = files.map(f => {
      const stats = fs.statSync(path.join(REPORT_DIR, f))
      return { filename: f, size: stats.size, created: stats.mtime.toISOString() }
    })
    res.json(reports)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Endpoint: Download report
app.get('/reports/:filename', (req, res) => {
  try {
    const REPORT_DIR = path.join(__dirname, 'reports')
    const filepath = path.join(REPORT_DIR, req.params.filename)
    if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'Not found' })
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Content-Disposition', 'attachment; filename=' + req.params.filename)
    fs.createReadStream(filepath).pipe(res)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// === Continuous Background Update: 1 token co minute ===

// === WebSocket Manager: DISABLED (file missing) ===
//import('./ws-manager.js').then(m => {
//  m.default.init(['BTC','ETH','SOL','AVAX','BNB','XRP','ADA','LINK','DOGE','MATIC'])
//}).catch(e => console.log('WS init error:', e.message))

// === Snapshot WS prices to history (co 15 min) ===
// NOTE: OI history is saved by saveOIHistoryAll() via Update All (proper {time, oi, price} format)
// This function only updates live_price.json which is handled separately
async function snapshotWSLivePrices() {
  try {
    const dirs = fs.readdirSync(DATA_DIR).filter(f => fs.statSync(path.join(DATA_DIR, f)).isDirectory())
    let saved = 0
    for (const symbol of dirs) {
      const liveFile = path.join(DATA_DIR, symbol, 'live_price.json')
      if (!fs.existsSync(liveFile)) continue
      try {
        const live = JSON.parse(fs.readFileSync(liveFile, 'utf-8'))
        if (!live.time || !live.bid) continue
        // live_price.json already exists and is updated by WS handler
        // OI history is saved separately by saveOIHistoryAll() in Update All
        saved++
      } catch {}
    }
    console.log('WS live snapshot checked for', saved, 'tokens')
  } catch (e) {
    console.log('WS snapshot error:', e.message)
  }
}

// Start snapshot every 15 min
setInterval(snapshotWSLivePrices, 15 * 60 * 1000)
snapshotWSLivePrices()

// === ORDERBOOK HOURLY SNAPSHOT ===
async function snapshotOrderbookHourly() {
  console.log('[ORDERBOOK] Starting snapshot...')
  const MAX_TIME = 120000 // 2 min max
  const startTime = Date.now()
  try {
    // Get all HL tokens
    const dirs = fs.readdirSync(DATA_DIR).filter(f => {
      try {
        return fs.statSync(path.join(DATA_DIR, f)).isDirectory() &&
               fs.existsSync(path.join(DATA_DIR, f, 'perp', 'hyperliquid', '1h', 'data.json'))
      } catch { return false }
    })
    
    const obDir = path.join(DATA_DIR, '_orderbook')
    if (!fs.existsSync(obDir)) fs.mkdirSync(obDir, { recursive: true })
    
    let saved = 0
    let failedHL = 0
    let fetchedBinance = 0
    
    for (const symbol of dirs) {
      const obFile = path.join(DATA_DIR, symbol, 'orderbook.json')
      
      // Try to get fresh orderbook from Binance first (for tokens without HL data)
      let needsBinance = false
      if (!fs.existsSync(obFile)) {
        needsBinance = true
      } else {
        try {
          const ob = JSON.parse(fs.readFileSync(obFile, 'utf-8'))
          // If orderbook is empty or older than 5 minutes, fetch from Binance
          const fileAge = Date.now() - (ob.time || 0)
          if (!ob.bids?.length || !ob.asks?.length || fileAge > 300000) {
            needsBinance = true
          }
        } catch {
          needsBinance = true
        }
      }
      
      // Fetch from Binance if needed
      if (needsBinance) {
        try {
          const binRes = await fetch(`https://api.binance.com/api/v3/depth?symbol=${symbol}USDT&limit=20`)
          if (binRes.ok) {
            const binData = await binRes.json()
            if (binData.bids?.length && binData.asks?.length) {
              const ob = {
                time: Date.now(),
                bids: binData.bids.map(([px, sz]) => ({ px, sz })),
                asks: binData.asks.map(([px, sz]) => ({ px, sz }))
              }
              fs.writeFileSync(obFile, JSON.stringify(ob))
              fetchedBinance++
            }
          }
        } catch {}
      }
      
      // Now process the orderbook file
      if (!fs.existsSync(obFile)) continue
      
      try {
        let ob = JSON.parse(fs.readFileSync(obFile, 'utf-8'))
        
        // Fallback to Binance if HL orderbook is empty
        if (!ob.bids || !ob.asks || !ob.bids.length || !ob.asks.length) {
          failedHL++
          try {
            const binRes = await fetch(`https://api.binance.com/api/v3/depth?symbol=${symbol}USDT&limit=20`)
            if (binRes.ok) {
              const binData = await binRes.json()
              ob = {
                bids: binData.bids.map(([px, sz]) => ({ px, sz })),
                asks: binData.asks.map(([px, sz]) => ({ px, sz }))
              }
              fetchedBinance++
            }
          } catch {}
        }
        
        if (!ob.bids || !ob.asks || !ob.bids.length || !ob.asks.length) continue
        
        // Calculate mid price
        const bestBid = parseFloat(ob.bids[0]?.px || 0)
        const bestAsk = parseFloat(ob.asks[0]?.px || 0)
        if (!bestBid || !bestAsk) continue
        
        const mid = (bestBid + bestAsk) / 2
        const spread = bestAsk - bestBid
        const spreadPct = (spread / mid) * 100
        
        // Calculate depth within 1% of mid
        const depthRange = mid * 0.01
        let bidDepth = 0, askDepth = 0
        for (const b of ob.bids) {
          const px = parseFloat(b.px)
          const sz = parseFloat(b.sz)
          if (px >= mid - depthRange) bidDepth += sz * px
        }
        for (const a of ob.asks) {
          const px = parseFloat(a.px)
          const sz = parseFloat(a.sz)
          if (px <= mid + depthRange) askDepth += sz * px
        }
        
        const imbalance = (bidDepth + askDepth) > 0 ? (bidDepth / (bidDepth + askDepth) * 100) : 50
        
        const hourDir = path.join(obDir, symbol)
        if (!fs.existsSync(hourDir)) fs.mkdirSync(hourDir, { recursive: true })
        
        const rec = {
          time: Date.now(),
          mid,
          spread,
          spreadPct,
          bidDepth,
          askDepth,
          imbalance
        }
        
        const hourFile = path.join(hourDir, 'data.json')
        let hourData = []
        if (fs.existsSync(hourFile)) {
          try { hourData = JSON.parse(fs.readFileSync(hourFile, 'utf-8')) } catch {}
        }
        hourData.push(rec)
        // Keep all history (no limit)
        fs.writeFileSync(hourFile, JSON.stringify(hourData))
        saved++
      } catch {}
      
      // Timeout check - stop after 2 minutes
      if (Date.now() - startTime > MAX_TIME) {
        console.log('[ORDERBOOK] Timeout after 2 minutes, stopping...')
        break
      }
    }
    console.log('OB hourly snapshot saved for', saved, 'tokens', fetchedBinance > 0 ? `(${fetchedBinance} from Binance)` : '')
    return { saved, tokens: dirs.length, fetchedBinance, method: 'depth->imbalance (/data/_orderbook)' }
  } catch (e) {
    console.log('OB snapshot error:', e.message)
  }
}

// snapshotOrderbookHourly teraz w Update All

// === CANDLE AUTO-FLUSH (KROK 3): Live candles → Disk co 5 min ===
const flushLiveCandles = () => {
  if (!global.liveCandles) return
  const count = Object.keys(global.liveCandles).length
  if (count === 0) return
  console.log('[FLUSH] Flushing', count, 'live candles to disk')
  for (const [key, data] of Object.entries(global.liveCandles)) {
    try {
      const [coin, interval] = key.split('_')
      if (!coin) continue
      const dir = path.join(DATA_DIR, coin)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive:true})
      fs.writeFileSync(path.join(dir, 'live_candle.json'), JSON.stringify(data))
    } catch (e) {}
  }
}
// Flush co 5 min
setInterval(flushLiveCandles, 5 * 60 * 1000)
console.log('Candle flush scheduled every 5 min')

// Manual test flush endpoint
app.get('/flush-test', (req, res) => {
  flushLiveCandles()
  const count = global.liveCandles ? Object.keys(global.liveCandles).length : 0
  res.json({flushed: count, sample: global.liveCandles?.BTC_1m || null})
})

// === TOP PERFORMERS: Price change for all tokens ===
app.get('/top-performers', async (req, res) => {
  try {
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;
    
    const timeframes = {
      '1h': { label: '1H', ago: hour },
      '4h': { label: '4H', ago: 4 * hour },
      '1d': { label: '1D', ago: day },
      '7d': { label: '7D', ago: 7 * day }
    };
    
    const allTokens = [];
    const dataDir = DATA_DIR;
    const dirs = fs.readdirSync(dataDir).filter(d => {
      return fs.existsSync(path.join(dataDir, d, 'perp', 'hyperliquid', '1h', 'data.json'));
    });
    
    for (const dir of dirs) {
      try {
        const dataFile = path.join(dataDir, dir, 'perp', 'hyperliquid', '1h', 'data.json');
        const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
        
        if (data.length < 2) continue;
        
        const latest = data[data.length - 1];
        const currentPrice = latest[4]; // close
        const currentTime = latest[0];
        
        const changes = {};
        for (const [tf, config] of Object.entries(timeframes)) {
          const agoTime = currentTime - config.ago;
          // Find closest candle to agoTime
          let pastPrice = null;
          for (let i = data.length - 1; i >= 0; i--) {
            if (data[i][0] <= agoTime) {
              pastPrice = data[i][4]; // close
              break;
            }
          }
          if (pastPrice && pastPrice > 0) {
            changes[tf] = ((currentPrice - pastPrice) / pastPrice) * 100;
          } else {
            changes[tf] = null;
          }
        }
        
        allTokens.push({
          symbol: dir,
          price: currentPrice,
          changes
        });
      } catch(e) {}
    }
    
    // Sort by 24h change (or 1d as fallback)
    allTokens.sort((a, b) => {
      const changeA = a.changes['1d'] ?? a.changes['4h'] ?? 0;
      const changeB = b.changes['1d'] ?? b.changes['4h'] ?? 0;
      return changeB - changeA;
    });
    
    res.json({ tokens: allTokens, count: allTokens.length });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

console.log('WS live snapshot scheduled every 15 min')

// === UPDATE ALL WORKER (old duplicate - IGNORE, moved to top) ===

// === COINGLASS FUNDING RATES ===
const COINGLASS_API_KEY = process.env.COINGLASS_API_KEY || ''

app.get('/funding-coinglass', async (req, res) => {
  try {
    // CoinGlass funding rates API
    const cgUrl = 'https://open-api-v4.coinglass.com/api/futures/fundingRate'
    const cgRes = await fetch(cgUrl, {
      headers: { 'Authorization': COINGLASS_API_KEY }
    })
    
    if (!cgRes.ok) {
      return res.status(cgRes.status).json({ error: 'CoinGlass API error' })
    }
    
    const data = await cgRes.json()
    
    // Format: { BTC: { fundingRate: 0.0001, nextFunding: ... }, ETH: ... }
    const result = {}
    if (Array.isArray(data)) {
      for (const item of data) {
        if (item.coin && item.fundingRate != null) {
          result[item.coin.toUpperCase()] = {
            rate: item.fundingRate,
            nextRate: item.nextFundingRate,
            exchange: item.exchange || 'multiple'
          }
        }
      }
    }
    
    res.json(result)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})
var scannerJobs = {}

var scannerJobs = {}

app.post('/scanner/start', async (req, res) => {
  try {
    const {
      volHours = 24,
      avgDays = 30,
      rsiTF = 'live1h',
      rsiMax = 40,
      rsiMin = 30,         // oversold threshold
      volMin = 200,         // vol spike minimum (%)
      volMax = 5000,        // max vol to filter out garbage spikes
      market = 'perp',      // 'perp' | 'spot' | 'both'
      limit = 20,
      mode = 'oversold'     // 'oversold' | 'overbought' | 'both'
    } = req.body

    const jobId = 'job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)

    // Get active HL tokens from API
    let activeTokens = []
    try {
      const tokensRes = await fetch('http://localhost:' + PORT + '/tokens')
      activeTokens = await tokensRes.json()
    } catch {}

    const activeSet = new Set(activeTokens)

    // Determine which data subdirs to scan based on market param
    // Structure on VPS:
    //   perp market: {SYM}/perp/hyperliquid/1h/data.json
    //   spot market: {SYM}/spot/binance/1h/data.json  OR {SYM}/spot/bybit/1h/data.json
    const marketScanDirs = market === 'spot'
      ? [{ dir: 'spot', subDir: 'binance' }, { dir: 'spot', subDir: 'bybit' }]
      : market === 'perp'
        ? [{ dir: 'perp', subDir: 'hyperliquid' }]
        : [{ dir: 'perp', subDir: 'hyperliquid' }, { dir: 'spot', subDir: 'binance' }, { dir: 'spot', subDir: 'bybit' }]

    // Find tokens that have data for the selected market
    const hlTokens = fs.readdirSync(DATA_DIR).filter(f => {
      if (!activeSet.has(f)) return false
      // Must have at least one valid market+subDir combo
      return marketScanDirs.some(({ dir, subDir }) => {
        try {
          const dirPath = path.join(DATA_DIR, f, dir, subDir, '1h')
          return fs.statSync(dirPath).isDirectory()
        } catch { return false }
      })
    })

    scannerJobs[jobId] = {
      status: 'running', progress: 0, total: hlTokens.length, current: 0, currentToken: '', results: [],
      params: { volHours, avgDays, rsiTF, rsiMax, rsiMin, volMin, volMax, market, mode, limit }
    }

    res.json({ jobId, status: 'running', message: 'Scanner started' })

    // Run scanner in background
    ;(async () => {
      try {
        console.log('[SCANNER] Background job started for jobId:', jobId)
        const job = scannerJobs[jobId]
        const results = []
        console.log('[SCANNER] Starting with', hlTokens.length, 'tokens, mode:', mode, 'market:', market)

        for (let i = 0; i < hlTokens.length; i++) {
          const sym = hlTokens[i]
          job.current = i + 1
          job.currentToken = sym
          job.progress = Math.round((i / hlTokens.length) * 100)

          try {
            // Get RSI — live from Binance or cached from VPS indicators
            let rsi = null
            if (rsiTF.startsWith('live')) {
              const interval = rsiTF.replace('live', '')
              const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}USDT&interval=${interval}&limit=100`)
              if (r.ok) {
                const klines = await r.json()
                const closes = klines.map(k => parseFloat(k[4]))
                const rsiVals = TI.RSI.calculate({ values: closes, period: 14 })
                rsi = rsiVals[rsiVals.length - 1]
              }
            } else {
              // Use cache from /indicators endpoint
              try {
                const indRes = await fetch(`http://localhost:${PORT}/indicators/${sym}?timeframe=${rsiTF}`)
                if (indRes.ok) {
                  const ind = await indRes.json()
                  rsi = parseFloat(ind.rsi14) || null
                }
              } catch (e) { /* skip */ }
            }

            if (rsi === null) continue

            // RSI filter based on mode
            if (mode === 'oversold' && (rsi < rsiMin || rsi > rsiMax)) continue
            if (mode === 'overbought' && (rsi < rsiMax || rsi < rsiMin)) continue
            if (mode === 'both' && rsi >= rsiMin && rsi <= rsiMax) continue

            // Get volume data — find first available market dir with data
            // Use .some() to iterate: return false = continue, return true = stop
            let volData = null
            marketScanDirs.some(({ dir: m, subDir }) => {
              const volDir = path.join(DATA_DIR, sym, m, subDir, '1h')
              const volFile = path.join(volDir, 'data.json')
              if (!fs.existsSync(volFile)) return false // continue to next market dir
              try {
                const candles = JSON.parse(fs.readFileSync(volFile, 'utf-8'))
                const now = Date.now()
                const volStart = now - (volHours * 3600000)
                const avgStart = now - (avgDays * 86400000)

                const volPeriod = candles.filter(c => c[0] >= volStart)
                const avgPeriod = candles.filter(c => c[0] >= avgStart)

                if (volPeriod.length === 0) return false // continue to next market dir

                const curVol = volPeriod.reduce((s, c) => s + parseFloat(c[5] || 0), 0)
                const avgVol = avgPeriod.length > 0
                  ? avgPeriod.reduce((s, c) => s + parseFloat(c[5] || 0), 0) / avgPeriod.length
                  : curVol
                const volRatio = (curVol / avgVol) * 100

                const price = parseFloat(candles[candles.length - 1][4])
                const priceChangePct = avgPeriod.length > 1
                  ? ((price - parseFloat(avgPeriod[0][4])) / parseFloat(avgPeriod[0][4])) * 100
                  : 0

                volData = { curVol, avgVol, volRatio, price, priceChangePct, market: m, candleCount: volPeriod.length }
                return true // found data, stop iterating
              } catch (e) { return false }
            })

            if (!volData) continue
            const { volRatio, price, priceChangePct, market: mkt, curVol } = volData

            // Vol filter
            if (volRatio < volMin || volRatio > volMax) continue

            // Memecoin classification — heuristics
            const isMemecoin = /^(FOGO|BOME|PNUT|kPEPE|kNEIRO|MON|SHIB|WIF|PEPE|BOME)/.test(sym) || sym.length > 8

            // For memecoins: require MUCH higher vol spike to be interesting
            // (they pump on nothing all the time)
            if (isMemecoin && volRatio < 500) continue

            results.push({
              symbol: sym,
              rsi: parseFloat(rsi.toFixed(1)),
              vol: Math.round(volRatio),
              price: parseFloat(price.toFixed(6)),
              priceChange: parseFloat(priceChangePct.toFixed(1)),
              market: mkt,
              isMemecoin,
              curVolUSD: Math.round(curVol)
            })
          } catch (e) { /* skip token */ }
        }

        // Sort: oversold = by RSI asc (most oversold first), overbought = by RSI desc
        if (mode === 'oversold' || mode === 'both') {
          results.sort((a, b) => a.rsi - b.rsi)
        } else {
          results.sort((a, b) => b.rsi - a.rsi)
        }

        job.results = results.slice(0, limit)
        job.status = 'done'
        job.progress = 100
        console.log('[SCANNER] Done. Results:', job.results.length)
      } catch (e) {
        const job = scannerJobs[jobId]
        if (job) { job.status = 'error'; job.error = e.message }
        console.error('[SCANNER] Error:', e.message)
      }
    })()
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get('/scanner/status/:jobId', (req, res) => {
  const job = scannerJobs[req.params.jobId]
  if (!job) return res.status(404).json({ error: 'Job not found' })
  res.json({ jobId: req.params.jobId, status: job.status, progress: job.progress, currentToken: job.currentToken, resultsCount: job.results.length })
})

app.get('/scanner/results/:jobId', (req, res) => {
  const job = scannerJobs[req.params.jobId]
  if (!job) return res.status(404).json({ error: 'Job not found' })
  if (job.status !== 'done') return res.json({ status: job.status, progress: job.progress, results: [] })
  res.json({ status: 'done', results: job.results })
})


app.get('/funding', async (req, res) => {
  try {
    const response = await fetch('http://localhost:' + PORT + '/hl-funding');
    const data = await response.json();
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// GET /screener — synchronous scanner endpoint (returns JSON, not HTML)
app.get('/screener', async (req, res) => {
  try {
    const {
      market = 'perp',
      exchange = 'hyperliquid',
      rsiMax = 40,
      rsiMin = 0,
      volRatio = 2,
      limit = 20,
      mode = 'oversold'
    } = req.query

    const rsiMaxNum = parseFloat(rsiMax)
    const rsiMinNum = parseFloat(rsiMin) || 0
    const volRatioNum = parseFloat(volRatio) * 100  // e.g. 2 -> 200%
    const limitNum = Math.min(parseInt(limit) || 20, 100)

    // Get active HL tokens
    let activeTokens = []
    try {
      const tokensRes = await fetch('http://localhost:' + PORT + '/tokens')
      activeTokens = await tokensRes.json()
    } catch {}

    const activeSet = new Set(activeTokens)

    // Determine scan dirs
    const marketScanDirs = market === 'spot'
      ? [{ dir: 'spot', subDir: exchange === 'hyperliquid' ? 'binance' : exchange }]
      : market === 'perp'
        ? [{ dir: 'perp', subDir: exchange }]
        : [
            { dir: 'perp', subDir: 'hyperliquid' },
            { dir: 'spot', subDir: 'binance' },
            { dir: 'spot', subDir: 'bybit' }
          ]

    // List tokens with data
    const scanTokens = fs.readdirSync(DATA_DIR).filter(f => {
      if (!activeSet.has(f)) return false
      return marketScanDirs.some(({ dir, subDir }) => {
        try {
          const dirPath = path.join(DATA_DIR, f, dir, subDir, '1h')
          return fs.statSync(dirPath).isDirectory()
        } catch { return false }
      })
    })

    const results = []
    const volHours = 24
    const avgDays = 30

    for (const sym of scanTokens) {
      try {
        // Get RSI from /indicators cache (1h timeframe)
        let rsi = null
        try {
          const indRes = await fetch('http://localhost:' + PORT + '/indicators/' + sym + '?timeframe=1h')
          if (indRes.ok) {
            const ind = await indRes.json()
            rsi = parseFloat(ind.rsi14) || null
          }
        } catch {}

        if (rsi === null || isNaN(rsi)) continue

        // Apply RSI filter
        if (mode === 'oversold' && (rsi < rsiMinNum || rsi > rsiMaxNum)) continue
        if (mode === 'overbought' && (rsi < rsiMinNum || rsi > rsiMaxNum)) continue

        // Get volume data
        let volData = null
        marketScanDirs.some(({ dir: m, subDir }) => {
          const volDir = path.join(DATA_DIR, sym, m, subDir, '1h')
          const volFile = path.join(volDir, 'data.json')
          if (!fs.existsSync(volFile)) return false
          try {
            const candles = JSON.parse(fs.readFileSync(volFile, 'utf-8'))
            const now = Date.now()
            const volStart = now - (volHours * 3600000)
            const avgStart = now - (avgDays * 86400000)

            const volPeriod = candles.filter(c => c[0] >= volStart)
            const avgPeriod = candles.filter(c => c[0] >= avgStart)

            if (volPeriod.length === 0) return false

            const curVol = volPeriod.reduce((s, c) => s + parseFloat(c[5] || 0), 0)
            const avgVol = avgPeriod.length > 0
              ? avgPeriod.reduce((s, c) => s + parseFloat(c[5] || 0), 0) / avgPeriod.length
              : curVol
            const volRatioCalc = (curVol / avgVol) * 100

            const price = parseFloat(candles[candles.length - 1][4])
            const priceChangePct = avgPeriod.length > 1
              ? ((price - parseFloat(avgPeriod[0][4])) / parseFloat(avgPeriod[0][4])) * 100
              : 0

            volData = { curVol, avgVol, volRatio: volRatioCalc, price, priceChangePct, market: m, candleCount: volPeriod.length }
            return true
          } catch { return false }
        })

        if (!volData) continue
        if (volData.volRatio < volRatioNum) continue

        const { volRatio: vr, price, priceChangePct, market: mkt, curVol } = volData

        // signal_score: oversold score = (1 - rsi/100) * volume_weight
        // Higher score = more oversold + stronger vol spike
        const rsiScore = mode === 'oversold' ? (100 - rsi) / 100 : (rsi - 0) / 100
        const volScore = Math.min(vr / 500, 1)  // cap at 500% vol
        const signal_score = Math.round((rsiScore * 0.7 + volScore * 0.3) * 100) / 100

        results.push({
          symbol: sym,
          rsi: parseFloat(rsi.toFixed(1)),
          vol: Math.round(vr),
          price: parseFloat(price.toFixed(6)),
          priceChange: parseFloat(priceChangePct.toFixed(1)),
          market: mkt,
          signal_score,
          curVolUSD: Math.round(curVol)
        })
      } catch {}
    }

    // Sort by signal_score desc (most interesting first for oversold)
    results.sort((a, b) => b.signal_score - a.signal_score)

    res.json({
      count: results.length,
      returned: Math.min(limitNum, results.length),
      params: { market, exchange, rsiMax: rsiMaxNum, rsiMin: rsiMinNum, volRatio: volRatioNum, mode },
      results: results.slice(0, limitNum)
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})


// Setup Dynamic Scoring and Model Routes
setupScoringRoutes(app)

// Setup Observacje Routes (SPEC-OBSERWACJE-FEED)
setupObservationsRoutes(app)

// Kontrakt /api/v1/ (SPEC-REDESIGN-SCREENER §4) — GET / = JSON katalogu,
// GET /api/v1/state = regime/breadth/freshness/engines/gaps
setupStateRoutes(app)
setupScoreRoutes(app)
setupDecisionsRoutes(app)
setupIchimokuRsiRoutes(app)
setupBollingerConfirmRoutes(app)
setupTriageRoutes(app)
setupCalibrationRoutes(app)  // T4: /api/v1/reports/triage/calibration  // TRIAGE: /api/v1/triage{,/candidates,/health} — tylko odczyt triage.sqlite
setupArbiterRoutes(app)  // ARBITER: /api/v1/reports/arbiter{,/summary}
setupLevelsRoutes(app)  // POZIOMY: /api/v1/levels — tylko odczyt levels.json (D/W/M/Q/Y + pivoty)

// R1: POST /snapshot/{oi,marketcap,orderbook,funding} — tanie, per zrodlo
// (cron co 15 min / co godzine), trwaly status w <DATA_DIR>/update_status.json
setupSnapshotRoutes(app, { oi: saveOIHistoryAll, orderbook: snapshotOrderbookHourly })

app.use(express.static(DIST_DIR))

// SPA fallback
app.use((req, res) => {
  // R0 (SPEC §4): NIE ma martwego fallbacku SPA. Nieznana trasa = jawny JSON 404.
  // UI zyje na porcie 3000 (nginx → <REPO>/dist), API tylko odpowiada.
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({
      error: 'not_found', path: req.path, see: '/',
      source: 'hl-screener-api', ts: new Date().toISOString(),
    })
  }
  res.status(404).json({
    error: 'not_found', path: req.path,
    hint: 'API nie serwuje HTML. UI: port 3000. Katalog endpointow: /',
    ts: new Date().toISOString(),
  })
})

// Endpoint: Generate and save report to file


// Pre-filter: quick ADL+RSI check on all tokens, writes filtered list to system-state
async function runPreFilter() {
  try {
    const DATA_DIR = path.join(ROOT_DIR, 'data')
    const STATE_PATH = process.env.SYSTEM_STATE_PATH || path.join(DATA_DIR, 'system-state.json')
    
    const tokens = fs.readdirSync(DATA_DIR).filter(d => {
      try {
        return fs.statSync(path.join(DATA_DIR, d)).isDirectory() && 
               fs.existsSync(path.join(DATA_DIR, d, 'perp', 'hyperliquid', '1h', 'data.json'))
      } catch { return false }
    })
    
    const filtered = []
    
    for (const token of tokens) {
      try {
        const filePath = path.join(DATA_DIR, token, 'perp', 'hyperliquid', '1h', 'data.json')
        const raw = fs.readFileSync(filePath, 'utf8')
        const candles = JSON.parse(raw)
        if (!Array.isArray(candles) || candles.length < 30) continue
        
        const closes = candles.slice(-30).map(c => c[4])
        const highs = candles.slice(-30).map(c => c[2])
        const lows = candles.slice(-30).map(c => c[3])
        const volumes = candles.slice(-30).map(c => c[5])
        
        const rsiVals = TI.RSI.calculate({ values: closes, period: 14 })
        const rsi = rsiVals[rsiVals.length - 1]
        
        let adl = 0, prevADL = 0
        for (let i = 0; i < closes.length; i++) {
          const h = highs[i], l = lows[i], c = closes[i], v = volumes[i]
          if (h === l) { adl = prevADL; continue }
          const mfm = ((c - l) - (h - c)) / (h - l)
          const mfv = mfm * v
          prevADL += mfv
          adl = prevADL
        }
        
        const adlVal = parseFloat(adl.toFixed(0))
        const adlAbs = Math.abs(adlVal)
        const adlDirection = adlVal > 0 ? 'UP' : adlVal < 0 ? 'DOWN' : 'NEUTRAL'
        
        const isFiltered = adlAbs > 5000 || adlDirection !== 'NEUTRAL' || rsi < 35 || rsi > 65
        
        if (isFiltered) {
          filtered.push({
            symbol: token,
            adl: adlVal,
            adlDir: adlDirection,
            rsi: parseFloat(rsi?.toFixed(1)) || null,
            filteredBy: 
              (adlAbs > 5000 ? 'ADL_high' : '') ||
              (adlDirection !== 'NEUTRAL' ? 'ADL_direction' : '') ||
              (rsi < 35 ? 'RSI_oversold' : '') ||
              (rsi > 65 ? 'RSI_overbought' : '')
          })
        }
      } catch(e) { /* skip bad tokens */ }
    }
    
    filtered.sort((a, b) => Math.abs(b.adl) - Math.abs(a.adl))
    
    const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
    state.pre_filtered = {
      timestamp: new Date().toISOString(),
      total_checked: tokens.length,
      filtered_count: filtered.length,
      tokens: filtered.slice(0, 25)
    }
    state.updated = new Date().toISOString()
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2))
    
    console.log('[PRE-FILTER]', new Date().toISOString(), 'checked:', tokens.length, 'filtered:', filtered.length)
  } catch(e) {
    console.error('[PRE-FILTER ERROR]', e.message)
  }
}

setInterval(runPreFilter, 15 * 60 * 1000)
setTimeout(runPreFilter, 5000) // run 5 sec after startup
