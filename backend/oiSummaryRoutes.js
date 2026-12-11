// ─────────────────────────────────────────────────────────────────────────────
// OI SUMMARY (perf, 30.11.2026)
//
// Problem: GET /oi-all zwracał surowe serie OI (240 plików oi_history = 131,5 MB
// danych → 95,8 MB odpowiedzi, ~13 s). UI zużywa z tego JEDNĄ liczbę (pctFromAvg).
//
// Rozwiązanie: GET /api/v1/oi/summary
//   { built_at, count, tokens: [{ token, oi, oiUSD, price, pctFromAvg,
//                                 d24h_pct, d7d_pct }] }     (~23 KB, ~5,4 KB gzip)
//
// PODZIAŁ PRACY (kluczowy dla latencji):
//   • SZERWER czyta TYLKO migawkę <dataDir>/cache/oi_summary.json (23 KB, ~1 ms)
//     i trzyma ją w pamięci, dopóki nie zmieni się mtime pliku. Żadnego parsowania
//     131 MB w procesie serwera → brak blokowania event loopa.
//   • PRECOMPUTE (osobny proces, cron */5: <REPO>/precompute_snapshots.mjs) woła
//     `refreshOiSummary()` z tego modułu → liczy 179 plików i zapisuje migawkę
//     atomowo (tmp+rename). Ciężka praca dzieje się POZA serwerem.
//
// Matematyka OI jest ta sama co w /oi-all (ostatni rekord z OI, cena z ostatniego
// rekordu z ceną, średnia z 30 dni). UWAGA: legacy /oi-all liczył okna w SEKUNDACH,
// a `time` w oi_history jest w ms — przez to jego avgOI/pctFromAvg dotyczyły całej
// historii, a oi1d zawsze wychodziło null. Tutaj okna są w ms (30d/24h/7d) i to jest
// świadoma, jedyna zmiana liczbowa (patrz docs/API-OI-SUMMARY.md).
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'

const CONCURRENCY = 8
const DAY_MS = 24 * 60 * 60 * 1000

// public: { built_at, count, tokens[], byToken{}, _mtimeMs, _size }
let built = null
let inFlight = null
// token -> { mtimeMs, size, row }
let fileState = new Map()

// 6 cyfr znaczących: 60050 → 60050, 0.000012345678 → 1.23457e-5, 2152470421 → 2152470000
function sig(x, digits = 6) {
  if (x == null || !Number.isFinite(Number(x))) return null
  const v = Number(x)
  if (v === 0) return 0
  const d = digits - 1 - Math.floor(Math.log10(Math.abs(v)))
  const f = Math.pow(10, Math.max(-12, Math.min(20, d)))
  const r = Math.round(v * f) / f
  return Number.isFinite(r) ? r : null
}

function readUniverse(dataDir) {
  try {
    const u = JSON.parse(fs.readFileSync(path.join(dataDir, 'universe.json'), 'utf-8'))
    if (Array.isArray(u)) {
      const list = u.filter(t => typeof t === 'string' && t)
      if (list.length) return list
    }
  } catch { /* fallback niżej */ }
  try {
    return fs.readdirSync(dataDir).filter(f => {
      try { return fs.statSync(path.join(dataDir, f)).isDirectory() } catch { return false }
    })
  } catch { return [] }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  const n = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: n }, async () => {
    for (;;) {
      const i = cursor++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

// ostatni punkt o t <= cutoff (rekordy posortowane rosnąco po t)
function nearestAtOrBefore(rec, cutoff) {
  let lo = 0, hi = rec.length - 1, best = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (rec[mid].t <= cutoff) { best = rec[mid]; lo = mid + 1 } else hi = mid - 1
  }
  return best
}

function computeRow(token, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null
  const pts = rows
    .filter(r => r && Number(r.time) > 0)
    .map(r => ({ t: Number(r.time), oi: Number(r.oi) || 0, p: Number(r.price || r.last) || 0 }))
    .sort((a, b) => a.t - b.t)
  const withOI = pts.filter(p => p.oi > 0)
  if (withOI.length === 0) return null

  let price = 0
  for (let i = pts.length - 1; i >= 0; i--) {
    if (pts[i].p > 0) { price = pts[i].p; break }
  }

  const last = withOI[withOI.length - 1]
  const ref = last.t // okno liczone od ostatniego punktu OI (stabilne przy starych plikach)

  let sum = 0, n = 0
  for (let i = withOI.length - 1; i >= 0; i--) {
    if (withOI[i].t <= ref - 30 * DAY_MS) break
    sum += withOI[i].oi; n++
  }
  const avg = n > 0 ? sum / n : null

  const b24 = nearestAtOrBefore(withOI, ref - DAY_MS)
  const b7 = nearestAtOrBefore(withOI, ref - 7 * DAY_MS)

  // trend (legacy z /oi-all): regresja liniowa po ostatnich 20 punktach z 7 dni, %/punkt
  let trend = null
  const w7 = withOI.filter(p => p.t > ref - 7 * DAY_MS).slice(-20)
  if (w7.length >= 2) {
    const m = w7.length
    const sumX = (m * (m - 1)) / 2
    const sumY = w7.reduce((s, r) => s + r.oi, 0)
    const sumXY = w7.reduce((s, r, i) => s + i * r.oi, 0)
    const sumX2 = (m - 1) * (2 * m - 1) / 3
    const den = m * sumX2 - sumX * sumX
    if (den !== 0) {
      const slope = (m * sumXY - sumX * sumY) / den
      const avgY = sumY / m
      trend = avgY > 0 ? sig((slope / avgY) * 100, 3) : null
    }
  }

  return {
    token,
    oi: sig(last.oi, 8),
    oiUSD: price > 0 ? sig(last.oi * price, 6) : null,
    price: sig(price || null, 6),
    pctFromAvg: avg > 0 ? sig(((last.oi - avg) / avg) * 100, 3) : null,
    d24h_pct: b24 && b24.oi > 0 ? sig(((last.oi - b24.oi) / b24.oi) * 100, 3) : null,
    d7d_pct: b7 && b7.oi > 0 ? sig(((last.oi - b7.oi) / b7.oi) * 100, 3) : null,
    // dodatkowe pole tylko dla legacy-shape /oi-all (kontrakt /api/v1/oi/summary go nie wystawia)
    trend,
  }
}

// Wiersz w kontrakcie /api/v1/oi/summary — DOKŁADNIE 7 pól
export function publicRow(r) {
  return {
    token: r.token,
    oi: r.oi,
    oiUSD: r.oiUSD,
    price: r.price,
    pctFromAvg: r.pctFromAvg,
    d24h_pct: r.d24h_pct,
    d7d_pct: r.d7d_pct,
  }
}

function snapshotPath(dataDir) {
  return path.join(dataDir, 'cache', 'oi_summary.json')
}

async function writeSnapshot(dataDir, out) {
  const dir = path.join(dataDir, 'cache')
  await fsp.mkdir(dir, { recursive: true })
  const target = snapshotPath(dataDir)
  const tmp = path.join(dir, `.oi_summary.json.tmp.${process.pid}`)
  await fsp.writeFile(tmp, JSON.stringify({ built_at: out.built_at, count: out.count, tokens: out.tokens }))
  await fsp.rename(tmp, target)
  const st = await fsp.stat(target)
  return { mtimeMs: st.mtimeMs, size: st.size }
}

function hydrate(raw, st) {
  if (!raw || !Array.isArray(raw.tokens) || raw.tokens.length === 0) return null
  const byToken = {}
  for (const r of raw.tokens) if (r && r.token) byToken[r.token] = r
  return {
    built_at: raw.built_at || null,
    count: raw.tokens.length,
    tokens: raw.tokens,
    byToken,
    _mtimeMs: st ? st.mtimeMs : 0,
    _size: st ? st.size : 0,
  }
}

function loadSnapshot(dataDir) {
  const f = snapshotPath(dataDir)
  let st
  try { st = fs.statSync(f) } catch { return null }
  try { return hydrate(JSON.parse(fs.readFileSync(f, 'utf-8')), st) } catch { return null }
}

/** Pełne przeliczenie 179 plików + zapis migawki. URUCHAMIAJ W PRECOMPUTE (osobny proces!). */
export async function refreshOiSummary({ dataDir, writeFile = true } = {}) {
  if (inFlight) return inFlight
  inFlight = (async () => {
    const tokens = readUniverse(dataDir)
    const nextState = new Map()
    const stats = { tokens: tokens.length, parsed: 0, reused: 0, missing: 0 }

    await mapLimit(tokens, CONCURRENCY, async (token) => {
      const f = path.join(dataDir, token, 'oi_history', 'data.json')
      let st
      try { st = await fsp.stat(f) } catch {
        stats.missing++
        const prev = fileState.get(token)
        if (prev) nextState.set(token, prev)
        return
      }
      const prev = fileState.get(token)
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
        nextState.set(token, prev); stats.reused++; return
      }
      let rows
      try { rows = JSON.parse(await fsp.readFile(f, 'utf-8')) } catch {
        stats.missing++
        if (prev) nextState.set(token, prev)
        return
      }
      const row = computeRow(token, rows)
      if (!row) { stats.missing++; return }
      nextState.set(token, { mtimeMs: st.mtimeMs, size: st.size, row })
      stats.parsed++
    })

    fileState = nextState

    const list = []
    const byToken = {}
    for (const t of tokens) {
      const e = fileState.get(t)
      if (e && e.row) { list.push(e.row); byToken[e.row.token] = e.row }
    }

    const out = {
      built_at: new Date().toISOString(),
      count: list.length,
      tokens: list,
      byToken,
      _stats: stats,
      _mtimeMs: 0,
      _size: 0,
    }

    if (writeFile && out.count > 0) {
      try {
        const st = await writeSnapshot(dataDir, out)
        out._mtimeMs = st.mtimeMs
        out._size = st.size
      } catch (e) {
        console.warn('[OI-SUMMARY] zapis migawki nieudany:', e.message)
      }
    }

    built = out
    return out
  })().finally(() => { inFlight = null })
  return inFlight
}

/**
 * Szybka ścieżka dla serwera: migawka z pamięci, a gdy zmieni się mtime pliku —
 * ponowne wczytanie 23 KB. Zero parsowania oi_history w procesie serwera.
 * `allowCompute` (domyślnie true) liczy w procesie TYLKO gdy nie ma żadnej migawki
 * (pierwsze uruchomienie przed pierwszym precompute).
 */
export function getOiSummary({ dataDir, allowCompute = true } = {}) {
  const candidate = loadSnapshot(dataDir)
  if (candidate) {
    if (built && built._mtimeMs === candidate._mtimeMs && built._size === candidate._size) return Promise.resolve(built)
    built = candidate
    return Promise.resolve(candidate)
  }
  if (built) return Promise.resolve(built) // migawka chwilowo nieczytelna → ostatnie dobre dane
  if (!allowCompute) return Promise.resolve({ built_at: null, count: 0, tokens: [], byToken: {} })
  return refreshOiSummary({ dataDir })
}

export function setupOiSummaryRoutes(app, { dataDir }) {
  app.get('/api/v1/oi/summary', async (req, res) => {
    try {
      const data = String(req.query.refresh) === '1'
        ? await refreshOiSummary({ dataDir })
        : await getOiSummary({ dataDir })
      res.set('Cache-Control', 'public, max-age=30')
      res.json({
        built_at: data.built_at,
        count: data.count,
        tokens: (data.tokens || []).map(publicRow),
      })
    } catch (e) {
      res.status(500).json({ error: e.message })
    }
  })
  return {
    getOiSummary: (opts = {}) => getOiSummary({ dataDir, ...opts }),
    refresh: () => refreshOiSummary({ dataDir }),
  }
}

export default setupOiSummaryRoutes
