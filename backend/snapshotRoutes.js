import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * snapshotRoutes.js — autonomiczny kolektor snapshotow makro + TRWALY status.
 *
 * Problem (R1, zbadane 25.11 na VPS): makro-panele (OI, market cap, orderbook,
 * funding) odswiezaly sie tylko wewnatrz `POST /update-all` (przycisk CRYPTO START,
 * ~kilka minut, pelna historia 177 tokenow), a status zyl wylacznie w pamieci
 * (`updateAllStatus` w <REPO>/server.js) => po restarcie node `lastRun: null`.
 *
 * Ten modul daje:
 *   1. TRWALY status w <DATA_DIR>/update_status.json (atomowy zapis tmp+rename),
 *      czytany przez `GET /update-all-status` i `GET /api/v1/state` (sources[]),
 *   2. tanie endpointy per zrodlo: POST /snapshot/{oi,marketcap,orderbook,funding},
 *   3. wpisy crona co 15 min (oi, marketcap) i co godzine (orderbook, funding).
 *
 * ZASADY:
 *  - modul NIE zmienia logiki silnikow tradingowych (.py) ani scoringu,
 *  - nie duplikuje pelnego odswiezenia: `POST /update-all` zostaje bez zmian
 *    funkcyjnych (dostaje tylko pomiar statusu),
 *  - brak danych = `null` + powod, NIGDY "-",
 *  - kazdy przebieg ma mutex (cron nie nalozy dwoch snapshotow tego samego zrodla).
 */
import fs from 'fs'
import path from 'path'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const STATUS_PATH = process.env.UPDATE_STATUS_PATH || path.join(DATA_DIR, 'update_status.json')
const FUNDING_PATH = process.env.FUNDING_SNAPSHOT_PATH || path.join(DATA_DIR, 'funding_snapshot.json')
const STATUS_VERSION = 1
const SELF = 'hl-screener-api/snapshotRoutes@1.0.0'
const STALE_FACTOR = 2 // ok gdy age <= 2 x interval_min (identycznie jak engineSnapshot())

/** Rejestr zrodel makro. `interval_min` = rytm crona; prog `stale` = 2x. */
export const SOURCE_DEFS = [
  {
    name: 'oi', label: 'OI (open interest)', interval_min: 15, cron: '*/15 * * * *',
    desc: 'saveOIHistoryAll(): metaAndAssetCtxs -> /data/<T>/oi_history/data.json (jeden call HL)',
  },
  {
    name: 'marketcap', label: 'Market cap', interval_min: 15, cron: '*/15 * * * *',
    desc: 'CoinGecko /coins/markets (bulk, 2 requesty) -> /data/<T>/market_cap{,_history}.json',
  },
  {
    name: 'orderbook', label: 'Orderbook', interval_min: 60, cron: '5 * * * *',
    desc: 'snapshotOrderbookHourly(): depth/imbalance -> /data/_orderbook/<T>/data.json',
  },
  {
    name: 'funding', label: 'Funding', interval_min: 60, cron: '5 * * * *',
    desc: 'HL fundingHistory per token -> /data/funding_snapshot.json (CoinGlass v4 = 404, nieuzywany)',
  },
]

// ------------------------------------------------------------------ helpers
const nowMs = () => Date.now()
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString())
const r1 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 10) / 10)

function readJsonSafe(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback }
}

function emptyStatus() {
  const sources = {}
  for (const d of SOURCE_DEFS) {
    sources[d.name] = {
      last_ok: null, last_start: null, last_error: null, last_error_ts: null,
      duration_s: null, count: null, method: null, interval_min: d.interval_min, runs: 0,
    }
  }
  return {
    version: STATUS_VERSION,
    source: SELF,
    last_start: null, last_ok: null, last_error: null, duration_s: null,
    running: false, updated_at: null,
    sources,
  }
}

/**
 * Odczyt trwalego statusu. Tolerancyjny: brak pliku / stary format => uzupelniony
 * pusty szkielet (status 'brak danych' po stronie /api/v1/state).
 */
export function readUpdateStatus() {
  const skeleton = emptyStatus()
  const raw = readJsonSafe(STATUS_PATH, null)
  if (!raw || typeof raw !== 'object') {
    return { status: skeleton, path: STATUS_PATH, exists: false, missing_reason: `brak pliku ${STATUS_PATH}` }
  }
  const out = { ...skeleton, ...raw, sources: { ...skeleton.sources } }
  for (const d of SOURCE_DEFS) {
    const cur = (raw.sources && raw.sources[d.name]) || {}
    out.sources[d.name] = { ...skeleton.sources[d.name], ...cur, interval_min: d.interval_min }
  }
  // Zabezpieczenie: jesli proces padl w trakcie UPDATE ALL, w pliku zostaje
  // `running: true` na zawsze. Po 90 min bez zamkniecia traktujemy przebieg
  // jako przerwany (status nie moze klamac — to byl powod R1).
  if (out.running && out.last_start) {
    const startedMs = Date.parse(out.last_start)
    if (!isNaN(startedMs) && nowMs() - startedMs > 90 * 60000) {
      out.running = false
      out.interrupted = true
      out.last_error = out.last_error || {
        ts: out.last_start,
        message: 'przebieg przerwany (restart procesu w trakcie) — brak zamkniecia po 90 min',
      }
    }
  }
  return { status: out, path: STATUS_PATH, exists: true, missing_reason: null }
}

/** Atomowy zapis (tmp + rename) — restart node nie moze wyzerowac statusu. */
function writeUpdateStatus(status) {
  try {
    fs.mkdirSync(path.dirname(STATUS_PATH), { recursive: true })
    const tmp = `${STATUS_PATH}.tmp`
    status.updated_at = iso(nowMs())
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2))
    fs.renameSync(tmp, STATUS_PATH)
    return true
  } catch (e) {
    console.error('[SNAPSHOT] zapis statusu nieudany:', e.message)
    return false
  }
}

/** Mutacja + zapis na bazie aktualnego pliku (nie na stanie z pamieci procesu). */
function mutate(fn) {
  const { status } = readUpdateStatus()
  fn(status)
  writeUpdateStatus(status)
  return status
}

/** Normalizacja wyniku runnera: {count, method, note} z roznych ksztaltow zwrotek. */
function normalizeResult(res) {
  if (res == null) return { count: null, method: null, note: null }
  if (typeof res === 'number') return { count: res, method: null, note: null }
  const count = res.count ?? res.saved ?? res.updated ?? null
  return { count: count == null ? null : Number(count), method: res.method || null, note: res.note || null }
}

// ------------------------------------------------------------------ update-all (pomiar)
export function recordUpdateAllStart() {
  return mutate((s) => {
    s.last_start = iso(nowMs())
    s.running = true
  })
}

export function recordUpdateAllEnd({ ok, error = null, durationMs = null }) {
  return mutate((s) => {
    s.running = false
    if (ok) {
      s.last_ok = iso(nowMs())
      s.last_error = null
      s.duration_s = durationMs == null ? null : Math.round(durationMs / 100) / 10
    } else {
      s.last_error = { ts: iso(nowMs()), message: String(error || 'nieznany blad').slice(0, 500) }
    }
  })
}

// ------------------------------------------------------------------ runners
const inFlight = new Set()

/**
 * Uruchamia JEDEN snapshot zrodla: mutex, pomiar czasu, wpis do statusu.
 * `runner` = async () => ({count, method, note}) albo {saved}/{updated}.
 */
export async function runSource(name, runner) {
  const def = SOURCE_DEFS.find((d) => d.name === name)
  if (!def) return { name, ok: false, error: `nieznane zrodlo: ${name}` }
  if (inFlight.has(name)) {
    console.log(`[SNAPSHOT] ${name}: pominiety — poprzedni przebieg trwa`)
    return { name, ok: false, skipped: true, error: 'already_running' }
  }
  if (typeof runner !== 'function') return { name, ok: false, error: 'brak runnera (modul nie dostal funkcji z server.js)' }

  inFlight.add(name)
  const t0 = nowMs()
  const startedIso = iso(t0)
  mutate((s) => {
    s.sources[name].last_start = startedIso
    s.sources[name].runs = (s.sources[name].runs || 0) + 1
  })

  let payload = null
  let error = null
  try {
    payload = await runner()
  } catch (e) {
    error = e && e.message ? e.message : String(e)
  } finally {
    // KRYTYCZNE: mutex musi byc zwolniony, inaczej po pierwszym przebiegu
    // dane zrodlo zostaje zablokowane na zawsze ("already_running").
    inFlight.delete(name)
  }
  const durationS = Math.round((nowMs() - t0) / 100) / 10
  const norm = normalizeResult(payload)

  mutate((s) => {
    const src = s.sources[name]
    src.duration_s = durationS
    src.count = norm.count
    if (norm.method) src.method = norm.method
    if (!error) {
      src.last_ok = iso(nowMs())
      src.last_error = null
      src.last_error_ts = null
    } else {
      src.last_error = error.slice(0, 500)
      src.last_error_ts = iso(nowMs())
    }
    if (norm.note) src.note = String(norm.note).slice(0, 300)
  })

  console.log(`[SNAPSHOT] ${name}: ${error ? 'ERROR ' + error : 'OK'} (${durationS}s, count=${norm.count})`)
  return { name, ok: !error, duration_s: durationS, count: norm.count, method: norm.method,
    note: norm.note, error, skipped: false }
}

// ---- marketcap: bulk CoinGecko (2 requesty zamiast ~190 pojedynczych -> brak 429)
function tokenDirsWithPerp() {
  let entries
  try { entries = fs.readdirSync(DATA_DIR, { withFileTypes: true }) } catch { return [] }
  return entries
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
    .map((d) => d.name)
    .filter((t) => {
      try { return fs.existsSync(path.join(DATA_DIR, t, 'perp', 'hyperliquid', '1h', 'data.json')) } catch { return false }
    })
}

/**
 * fetch JSON z retry na 429/5xx (CoinGecko public potrafi 429 przy burstach).
 * Inne 4xx leca od razu — retry nic nie da.
 */
async function fetchJson(url, timeoutMs = 25000, { attempts = 3, backoff = [5000, 15000, 30000] } = {}) {
  let lastErr = null
  for (let a = 0; a < attempts; a++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const r = await fetch(url, { signal: ctrl.signal })
      if (r.ok) return await r.json()
      lastErr = new Error(`HTTP ${r.status}`)
      if (r.status !== 429 && r.status < 500) throw lastErr
    } catch (e) {
      lastErr = e
      const msg = String(e && e.message)
      if (/^HTTP 4/.test(msg) && !msg.includes('429')) throw e
    } finally {
      clearTimeout(timer)
    }
    if (a < attempts - 1) await new Promise((r) => setTimeout(r, backoff[a] || 30000))
  }
  throw lastErr || new Error('fetch failed')
}

/**
 * Snapshot market cap: JEDEN bulk request na strone (250 coinow) zamiast 190 calli
 * po 0.5 s. Zmierzone 26.11: per-coin sciezka dawala 429 (24/67 plikow swiezych),
 * bulk zwraca 200 dla 250 coinow.
 */
export async function snapshotMarketCapBulk({ pages = 3, gapMs = 1500 } = {}) {
  const tokens = tokenDirsWithPerp()
  const tokensSet = new Map(tokens.map((t) => [t.toUpperCase(), t]))
  const bySymbol = new Map()
  const t0 = nowMs()
  let fetchedPages = 0, httpErrors = 0

  for (let page = 1; page <= pages; page++) {
    const url = 'https://api.coingecko.com/api/v3/coins/markets' +
      `?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}&sparkline=false` +
      '&price_change_percentage=24h'
    try {
      const rows = await fetchJson(url)
      if (!Array.isArray(rows) || !rows.length) break
      fetchedPages++
      for (const row of rows) {
        const sym = String(row.symbol || '').toUpperCase()
        if (sym) bySymbol.set(sym, row)
      }
    } catch (e) {
      httpErrors++
      if (page === 1) throw new Error(`CoinGecko /coins/markets: ${e.message}`)
    }
    if (page < pages) await new Promise((r) => setTimeout(r, gapMs)) // rate limit friendly (CoinGecko 429 przy <1 s)
  }

  let saved = 0, historyAppended = 0
  const missing = []
  for (const [up, token] of tokensSet) {
    // k-tokeny (kPEPE) nie maja wlasnego wpisu w CoinGecko — dopasuj bez prefiksu 'k'
    const row = bySymbol.get(up) || (up.startsWith('K') && bySymbol.get(up.slice(1)))
    if (!row) { missing.push(token); continue }
    try {
      const rec = {
        symbol: token,
        coinId: row.id || null,
        marketCap: row.market_cap || 0,
        circulation: row.circulating_supply || 0,
        totalSupply: row.total_supply || 0,
        price: row.current_price || 0,
        fullyDilutedCap: row.fully_diluted_valuation || 0,
        change24hPct: row.price_change_percentage_24h ?? null,
        timestamp: nowMs(),
        source: 'coingecko/coins-markets',
      }
      const mcFile = path.join(DATA_DIR, token, 'market_cap.json')
      const mcHistFile = path.join(DATA_DIR, token, 'market_cap_history.json')
      fs.writeFileSync(mcFile, JSON.stringify(rec))
      saved++

      let hist = readJsonSafe(mcHistFile, [])
      if (!Array.isArray(hist)) hist = []
      const last = hist[hist.length - 1]
      if (!last || last.timestamp < rec.timestamp - 3600000) {
        hist.push(rec)
        fs.writeFileSync(mcHistFile, JSON.stringify(hist))
        historyAppended++
      }
    } catch { /* pojedynczy token nie moze wywalic calego snapshotu */ }
  }

  return {
    count: saved,
    method: `coingecko/coins-markets (bulk, ${fetchedPages} str., ${httpErrors} bledow HTTP)`,
    note: `tokenow z perpem: ${tokens.length}, zapisanych: ${saved}, bez mapowania CG: ${missing.length}` +
      (missing.length ? ` (np. ${missing.slice(0, 8).join(', ')})` : '') +
      `, wpisow do historii: ${historyAppended}, ${Math.round((nowMs() - t0) / 100) / 10}s`,
  }
}

// ---- funding: HL fundingHistory per token, zapis trwaly na dysk
/**
 * Snapshot funding: Hyperliquid `fundingHistory` (bez klucza, bez kwot).
 * UWAGA (zbadane 26.11): CoinGlass v4 `/api/futures/fundingRate` zwraca 404
 * ("Endpoint not found") — sciezka CoinGlass jest martwa, dlatego zrodlem jest HL.
 */
export async function snapshotFunding({ batchSize = 10, gapMs = 60, deadlineMs = 120000 } = {}) {
  const tokens = tokenDirsWithPerp()
  const t0 = nowMs()
  const rates = {}
  let failed = 0

  for (let i = 0; i < tokens.length; i += batchSize) {
    if (nowMs() - t0 > deadlineMs) break
    const batch = tokens.slice(i, i + batchSize)
    await Promise.all(batch.map(async (coin) => {
      try {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 12000)
        let body
        try {
          const r = await fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'fundingHistory', coin, startTime: nowMs() - 86400000 * 3 }),
            signal: ctrl.signal,
          })
          body = r.ok ? await r.json() : null
        } finally { clearTimeout(timer) }
        if (Array.isArray(body) && body[0] && body[0].fundingRate != null) {
          rates[coin] = parseFloat(body[0].fundingRate)
        } else { failed++ }
      } catch { failed++ }
    }))
    if (i + batchSize < tokens.length) await new Promise((r) => setTimeout(r, gapMs))
  }

  const payload = {
    ts: nowMs(),
    ts_iso: iso(nowMs()),
    source: 'hyperliquid/fundingHistory',
    requested: tokens.length,
    count: Object.keys(rates).length,
    failed,
    rates,
  }
  fs.writeFileSync(FUNDING_PATH, JSON.stringify(payload))
  return {
    count: payload.count,
    method: 'hyperliquid/fundingHistory',
    note: `tokenow: ${tokens.length}, pobranych: ${payload.count}, bez danych: ${failed}, plik: ${FUNDING_PATH}`,
  }
}

export function readFundingSnapshot() {
  const raw = readJsonSafe(FUNDING_PATH, null)
  if (!raw) return { data: null, path: FUNDING_PATH, missing_reason: `brak pliku ${FUNDING_PATH}` }
  return { data: raw, path: FUNDING_PATH, missing_reason: null }
}

// ------------------------------------------------------------------ routes
const ENDPOINTS = SOURCE_DEFS.map((d) => ({
  method: 'POST', path: `/snapshot/${d.name}`, desc: `${d.label} — jeden snapshot (cron ${d.cron})`,
}))

export function setupSnapshotRoutes(app, deps = {}) {
  const runners = {
    oi: deps.oi,
    orderbook: deps.orderbook,
    // marketcap/funding obsluguje modul (bulk / HL) — legacy saveMarketCapAll zostaje w /update-all
    marketcap: deps.marketcap || snapshotMarketCapBulk,
    funding: deps.funding || snapshotFunding,
  }

  app.get('/snapshot', (req, res) => {
    const { status, path: p, exists, missing_reason } = readUpdateStatus()
    res.json({
      source: SELF,
      status_path: p,
      status_exists: exists,
      missing_reason,
      sources: SOURCE_DEFS.map((d) => ({
        ...d,
        last_ok: status.sources[d.name].last_ok,
        count: status.sources[d.name].count,
        duration_s: status.sources[d.name].duration_s,
        note: status.sources[d.name].note || null,
      })),
      endpoints: ENDPOINTS,
      ts: iso(nowMs()),
    })
  })

  app.get('/snapshot/status', (req, res) => {
    const { status, path: p, exists, missing_reason } = readUpdateStatus()
    res.json({ ...status, status_path: p, status_exists: exists, missing_reason, ts: iso(nowMs()) })
  })

  app.get('/snapshot/funding', (req, res) => {
    const { data, missing_reason } = readFundingSnapshot()
    if (!data) return res.status(404).json({ error: 'brak_snapshotu', missing_reason, ts: iso(nowMs()) })
    res.json(data)
  })

  for (const def of SOURCE_DEFS) {
    app.post(`/snapshot/${def.name}`, async (req, res) => {
      try {
        const r = await runSource(def.name, runners[def.name])
        const code = r.skipped ? 409 : (r.ok ? 200 : 500)
        res.status(code).json({
          ...r,
          source: SELF,
          interval_min: def.interval_min,
          cron: def.cron,
          last_ok: readUpdateStatus().status.sources[def.name].last_ok,
          ts: iso(nowMs()),
        })
      } catch (e) {
        res.status(500).json({ error: 'snapshot_failed', name: def.name, message: e.message, ts: iso(nowMs()) })
      }
    })
  }
}

export { STATUS_PATH, FUNDING_PATH, DATA_DIR, STALE_FACTOR, r1 }
