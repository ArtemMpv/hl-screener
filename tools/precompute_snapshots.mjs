#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// Precompute snapshotów (perf, 30.11.2026)
//
// /money-flow (zimny start ~16-18 s), /metrics-bulk (~5-6 s) i OI summary
// (parsowanie 131,5 MB plików oi_history) liczyły się na żądanie albo w procesie
// serwera (blokada event loopa → 7,8 s przestoju co 15 min).
//
// Ten skrypt liczy wszystko POZA serwerem i zapisuje migawki:
//   <DATA_DIR>/cache/oi_summary.json    { built_at, count, tokens[] }
//   <DATA_DIR>/cache/money_flow.json    { built_at, ...odpowiedź /money-flow }
//   <DATA_DIR>/cache/metrics_bulk.json  { built_at, ...odpowiedź /metrics-bulk }
// Endpointy serwują plik, jeśli jest młodszy niż 10 min (inaczej liczą jak dotąd).
//
// OI summary: liczone W TYM PROCESIE przez import tego samego modułu co serwer
// (backend/oiSummaryRoutes.js) — zero duplikacji matematyki, zero obciążenia serwera.
// money-flow / metrics-bulk: HTTP na localhost z `?refresh=1` — też zero duplikacji
// (te funkcje żyją w server.js), ale ich koszt nadal siedzi w procesie serwera.
//
// Cron: */5 * * * * cd <REPO> && timeout 600 /usr/bin/node tools/precompute_snapshots.mjs
// ─────────────────────────────────────────────────────────────────────────────
import fsp from 'fs/promises'
import path from 'path'
import { refreshOiSummary } from '../backend/oiSummaryRoutes.js'

const PORT = process.env.PORT || 54450
const BASE = 'http://127.0.0.1:' + PORT
const ROOT_DIR = process.env.ROOT_DIR || path.resolve(__dirname, '..')
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT_DIR, 'data')
const CACHE_DIR = process.env.CACHE_DIR || path.join(DATA_DIR, 'cache')
const LOCK = path.join(CACHE_DIR, '.precompute.lock')
const LOCK_STALE_MS = 15 * 60 * 1000

const JOBS = [
  { name: 'money_flow', path: '/money-flow?refresh=1', timeoutMs: 240000 },
  { name: 'metrics_bulk', path: '/metrics-bulk?refresh=1', timeoutMs: 240000 },
]

const log = (...a) => console.log(new Date().toISOString(), '[PRECOMPUTE]', ...a)

async function acquireLock() {
  try {
    const st = await fsp.stat(LOCK)
    if (Date.now() - st.mtimeMs < LOCK_STALE_MS) return false // ktoś liczy
    await fsp.unlink(LOCK).catch(() => {})
  } catch { /* brak locka */ }
  await fsp.writeFile(LOCK, String(process.pid)).catch(() => {})
  return true
}
const releaseLock = () => fsp.unlink(LOCK).catch(() => {})

// 1) OI summary — w tym procesie, ten sam moduł co serwer
async function runOiSummary() {
  const t0 = Date.now()
  try {
    const d = await refreshOiSummary({ dataDir: DATA_DIR })
    log(`oi_summary: OK ${((Date.now() - t0) / 1000).toFixed(1)}s, ${d.count} tokenów (parsed ${d._stats?.parsed}, reused ${d._stats?.reused}, missing ${d._stats?.missing})`)
    return d.count > 0
  } catch (e) {
    log(`oi_summary: FAIL ${((Date.now() - t0) / 1000).toFixed(1)}s — ${e.message}`)
    return false
  }
}

// 2) money-flow / metrics-bulk — HTTP do serwera (te same trasy co UI)
async function runHttpJob(job) {
  const t0 = Date.now()
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), job.timeoutMs)
  try {
    const r = await fetch(BASE + job.path, { signal: ac.signal })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const data = await r.json()
    if (!data || typeof data !== 'object') throw new Error('pusta odpowiedź')
    const errs = Array.isArray(data.errors) ? data.errors : []
    if (errs.length) log(`${job.name}: UWAGA errors[] = ${JSON.stringify(errs).slice(0, 300)}`)

    const payload = { built_at: new Date().toISOString(), ...data }
    const body = JSON.stringify(payload)
    await fsp.mkdir(CACHE_DIR, { recursive: true })
    const out = path.join(CACHE_DIR, job.name + '.json')
    const tmp = out + '.tmp.' + process.pid
    await fsp.writeFile(tmp, body)
    await fsp.rename(tmp, out)
    log(`${job.name}: OK ${((Date.now() - t0) / 1000).toFixed(1)}s, ${(body.length / 1024).toFixed(1)} KB`)
    return true
  } catch (e) {
    log(`${job.name}: FAIL ${((Date.now() - t0) / 1000).toFixed(1)}s — ${e.message}`)
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  await fsp.mkdir(CACHE_DIR, { recursive: true })
  if (!(await acquireLock())) { log('inny przebieg trwa — pomijam'); return 0 }
  let ok = 0
  try {
    if (await runOiSummary()) ok++
    for (const job of JOBS) if (await runHttpJob(job)) ok++
  } finally {
    await releaseLock()
  }
  const total = 1 + JOBS.length
  log(`gotowe: ${ok}/${total}`)
  return ok === total ? 0 : 1
}

main().then(code => process.exit(code)).catch(e => { log('FATAL', e.message); process.exit(2) })
