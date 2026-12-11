#!/usr/bin/env node
/**
 * run_update_all.mjs — standalone runner AUTO-UPDATE-ALL (karta t_878fa573)
 *
 * Powod wydzielenia: AUTO-UPDATE-ALL siedzial w procesie `hl-server` jako
 * setInterval(60 min). Kazdy restart serwisu zerowal licznik, wiec pelna
 * synchronizacja historii (179 tokenow, ~520 s) prawie nigdy sie nie wykonywala
 * (zmierzone 12 restartow w 9 h; ostatni `last_ok` z 2026-11-29 22:06).
 *
 * Teraz: cron `43 * * * *` -> ten skrypt -> POST /update-all + polling
 * /update-all-status. Worker (runUpdateAllWorker, deduplikacja/OHLC/agregacja 3h
 * w runPostProcessing) zostaje w serwerze bez zmian — nie duplikujemy logiki.
 *
 * Uzycie:
 *   node <REPO>/tools/run_update_all.mjs            # trigger + czekaj na koniec
 *   node <REPO>/tools/run_update_all.mjs --status   # tylko odczyt statusu (bez triggera)
 *   node <REPO>/tools/run_update_all.mjs --check    # health + status, bez triggera
 *   node <REPO>/tools/run_update_all.mjs --no-wait  # tylko trigger
 *
 * Zmienne srodowiskowe:
 *   HL_API            (domyslnie http://127.0.0.1:54450)
 *   UPDATE_STATUS_JSON(domyslnie <DATA_DIR>/update_status.json)
 *   MAX_WAIT_S        (domyslnie 1100 — miesci sie w `timeout 1200` z crona)
 *   POLL_MS           (domyslnie 10000)
 *
 * Kody wyjscia:
 *   0 = przebieg zakonczony OK
 *   3 = pominiety (przebieg juz trwa)
 *   4 = timeout oczekiwania (przebieg dalej trwa po MAX_WAIT_S)
 *   5 = serwer niedostepny / API nie odpowiada poprawnie
 *   6 = przebieg zakonczony bledem (last_error)
 */

import fs from 'node:fs'
import path from 'node:path'

const BASE = process.env.HL_API || 'http://127.0.0.1:54450'
const STATUS_JSON = process.env.UPDATE_STATUS_JSON || path.join(DATA_DIR, 'update_status.json')
const MAX_WAIT_S = Number(process.env.MAX_WAIT_S || 1100)
const POLL_MS = Number(process.env.POLL_MS || 10000)

// ── Wspólny lock dwukierunkowy (karta t_5887397e) ──────────────────────
// problem: pełny przebieg trwa 746 s (12,5 min), a kolektor przyrostowy
// chodzi w oknach :02/:17/:32/:47. Cron o :43 zawsze wchodzi w okno :47.
// Jeden plik locka honorowany przez OBIE strony:
//   owner=update_all          -> kolektor pomija ten przebieg,
//   owner=collect_incremental -> ten runner nie triggeruje (exit 3).
// TTL 20 min: starszy lock uznajemy za zastany i przejmujemy.
const SYNC_LOCK = process.env.SYNC_LOCK || path.join(DATA_DIR, '.sync.lock')
const COLLECT_LOCK = process.env.COLLECT_LOCK || path.join(DATA_DIR, '.collect_incremental.lock')
const LOCK_TTL_MIN = Number(process.env.SYNC_LOCK_TTL_MIN || 20)
const OWNER = 'update_all'

const argv = new Set(process.argv.slice(2))
const MODE_STATUS = argv.has('--status')
const MODE_CHECK = argv.has('--check')
const NO_WAIT = argv.has('--no-wait')

const T0 = Date.now()
const log = (...a) => console.log(`[${new Date().toISOString()}] [update-all-cron]`, ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function readStatusFile() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_JSON, 'utf-8'))
  } catch {
    return null
  }
}

async function api(pathname, opts = {}, timeoutMs = 20000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(BASE + pathname, { ...opts, signal: ctrl.signal })
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = { raw: text.slice(0, 400) } }
    return { status: res.status, ok: res.ok, body }
  } finally {
    clearTimeout(timer)
  }
}

function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true } catch { return false }
}

// Odczyt locka; przy nieczytelnym JSON bierzemy mtime jako `started`.
function readLock(file) {
  try {
    const raw = fs.readFileSync(file, 'utf-8')
    try { return JSON.parse(raw) } catch { return { started: fs.statSync(file).mtimeMs, unreadable: true } }
  } catch {
    return null
  }
}

// Zwraca {acquired:true} albo {acquired:false, reason, owner, age_min, lock}.
function acquireSyncLock() {
  const now = Date.now()
  const cur = readLock(SYNC_LOCK)
  if (cur) {
    const started = Number(cur.started || 0)
    const ageMin = (now - started) / 60000
    const owner = cur.owner || 'unknown'
    const badStart = !Number.isFinite(started) || started <= 0
    const stale = badStart || ageMin >= LOCK_TTL_MIN ||
      (owner === 'collect_incremental' && cur.pid && !pidAlive(cur.pid))
    if (!stale) {
      return {
        acquired: false,
        owner,
        age_min: Number(ageMin.toFixed(1)),
        lock: cur,
        reason: owner === 'collect_incremental' ? 'kolektor w toku' : 'przebieg juz trwa',
      }
    }
    log(`lock: przejmuje zastany ${SYNC_LOCK} (owner=${owner}, age=${ageMin.toFixed(1)} min, ttl=${LOCK_TTL_MIN} min)`)
  }
  try {
    fs.mkdirSync(path.dirname(SYNC_LOCK), { recursive: true })
    fs.writeFileSync(SYNC_LOCK, JSON.stringify({
      owner: OWNER, pid: process.pid, started: now, action: 'auto-update-all',
      host: process.env.HOSTNAME || '',
    }))
    return { acquired: true, lock: readLock(SYNC_LOCK) }
  } catch (e) {
    // Brak prawa zapisu nie blokuje przebiegu (jak w kolektorze).
    log(`lock: ostrzezenie, nie mozna zapisac ${SYNC_LOCK}: ${e.message}`)
    return { acquired: true, lock: null, warn: 'lock_write_failed' }
  }
}

// Usuwa lock tylko gdy należy do TEGO procesu (nie ruszamy cudzego).
function releaseSyncLock() {
  const cur = readLock(SYNC_LOCK)
  if (cur && cur.owner === OWNER && Number(cur.pid) === process.pid) {
    try { fs.unlinkSync(SYNC_LOCK) } catch { /* ignore */ }
  }
}

// Stary jednokierunkowy lock kolektora — honorowany nadal (zgodnosc wstecz).
function collectIncrementalRunning() {
  const l = readLock(COLLECT_LOCK)
  if (!l) return null
  const ageMin = (Date.now() - Number(l.started || 0)) / 60000
  if (ageMin < LOCK_TTL_MIN && l.pid && pidAlive(l.pid)) {
    return { pid: l.pid, age_min: Number(ageMin.toFixed(1)) }
  }
  return null
}

function fmtStatus(s, file) {
  const out = {
    http_running: s?.running ?? null,
    last_start: s?.last_start ?? null,
    last_ok: s?.last_ok ?? null,
    last_error: s?.last_error ?? null,
    duration_s: s?.duration_s ?? null,
    progress: s?.progress ?? null,
    total: s?.total ?? null,
    updated: s?.updated ?? null,
    file_running: file?.running ?? null,
    file_last_ok: file?.last_ok ?? null,
    file_updated_at: file?.updated_at ?? null,
  }
  return out
}

async function health() {
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await api('/health', {}, 10000)
      if (r.ok) return true
      log(`health: HTTP ${r.status} (proba ${i}/3)`)
    } catch (e) {
      log(`health: ${e.message} (proba ${i}/3)`)
    }
    await sleep(3000)
  }
  return false
}

async function main() {
  if (!(await health())) {
    log(`BLAD: ${BASE}/health nie odpowiada — serwer niedostepny, przebieg nie startuje`)
    return 5
  }

  const pre = await api('/update-all-status')
  if (!pre.ok) {
    log(`BLAD: /update-all-status HTTP ${pre.status}`)
    return 5
  }
  const preFile = readStatusFile()

  if (MODE_STATUS || MODE_CHECK) {
    log('status:', JSON.stringify(fmtStatus(pre.body, preFile)))
    log(MODE_CHECK ? 'check OK (bez triggera)' : 'status OK (bez triggera)')
    return 0
  }

  if (pre.body?.running) {
    log('POMINIETO: przebieg juz trwa (running=true, last_start=' + (pre.body.last_start || '?') + ')')
    return 3
  }

  // Lock: najpierw stary lock kolektora, potem wspolny lock dwukierunkowy.
  const coll = collectIncrementalRunning()
  if (coll) {
    log(`POMINIETO: pominiety: kolektor w toku (lock ${COLLECT_LOCK}, pid=${coll.pid}, age=${coll.age_min} min) — zero triggera`)
    return 3
  }
  const lock = acquireSyncLock()
  if (!lock.acquired) {
    log(`POMINIETO: ${lock.reason} — shared lock owner=${lock.owner}, age=${lock.age_min} min, zero triggera`)
    return 3
  }
  log(`lock: zajety ${SYNC_LOCK} (owner=${OWNER}, pid=${process.pid})`)

  const startedIso = new Date().toISOString()
  log(`START trigger POST /update-all (poprzedni last_ok=${preFile?.last_ok || 'brak'}, duration_s=${preFile?.duration_s ?? '?'})`)

  let trigger
  try {
    trigger = await api('/update-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'cron:43', runner: 'run_update_all.mjs' }),
    }, 30000)
  } catch (e) {
    releaseSyncLock()
    log(`BLAD: POST /update-all nie powiodl sie: ${e.message}`)
    return 5
  }

  if (!trigger.ok) {
    releaseSyncLock()
    log(`BLAD: POST /update-all HTTP ${trigger.status} body=${JSON.stringify(trigger.body).slice(0, 300)}`)
    return 5
  }
  if (trigger.body?.error) {
    releaseSyncLock()
    log(`POMINIETO: ${trigger.body.error}`)
    return 3
  }
  log('trigger przyjety:', JSON.stringify(trigger.body).slice(0, 300))

  if (NO_WAIT) {
    log(`--no-wait: koncze bez oczekiwania na wynik (lock ${SYNC_LOCK} zostaje — przebieg trwa w serwerze, TTL ${LOCK_TTL_MIN} min)`)
    return 0
  }

  const deadline = Date.now() + MAX_WAIT_S * 1000
  let lastProgress = -1
  let sawRunning = false
  while (Date.now() < deadline) {
    await sleep(POLL_MS)
    let st
    try {
      st = await api('/update-all-status', {}, 25000)
    } catch (e) {
      log(`poll: ${e.message}`)
      continue
    }
    if (!st.ok) {
      log(`poll: HTTP ${st.status}`)
      continue
    }
    const s = st.body || {}
    if (s.running) sawRunning = true
    const progress = Number(s.progress || 0)
    const total = Number(s.total || 0)
    if (progress !== lastProgress && total > 0) {
      lastProgress = progress
      log(`postep ${progress}/${total} (updated=${s.updated ?? '?'})`)
    }
    if (!s.running) break
  }

  const post = await api('/update-all-status')
  const postFile = readStatusFile()
  const s = post.body || {}
  const summary = fmtStatus(s, postFile)
  log('wynik:', JSON.stringify(summary))

  if (s.running) {
    // Przebieg zyje dalej w procesie hl-server — lock ZOSTAJE (inaczej kolejny
    // runner zaczalby drugi przebieg). Wygasa po TTL.
    log(`TIMEOUT: przebieg dalej trwa po ${MAX_WAIT_S}s (cron ma timeout 1200); lock ${SYNC_LOCK} zostawiony, wygasa po ${LOCK_TTL_MIN} min`)
    return 4
  }

  const lastOkMs = postFile?.last_ok ? Date.parse(postFile.last_ok) : NaN
  const startedMs = Date.parse(startedIso)
  const okFresh = Number.isFinite(lastOkMs) && lastOkMs >= startedMs - 60000

  if (!okFresh) {
    releaseSyncLock()
    log(`BLAD: last_ok nie odswiezyl sie po przebiegu (last_ok=${postFile?.last_ok || 'brak'}, last_error=${JSON.stringify(postFile?.last_error || null)})`)
    return 6
  }

  releaseSyncLock()
  log(`lock: zwolniony ${SYNC_LOCK}`)

  log(`OK: przebieg zakonczony, czas runnera ${((Date.now() - T0) / 1000).toFixed(1)}s,`
    + ` duration_s=${postFile?.duration_s ?? '?'}, tokeny=${s.progress ?? '?'}/${s.total ?? '?'}, updated=${s.updated ?? '?'},`
    + ` last_ok=${postFile.last_ok}${sawRunning ? '' : ' (uwaga: serwer nie zglosil running w trakcie pollingu — przebieg mogl byc krotszy niz POLL_MS)'}`)
  return 0
}

let code = 1
try {
  code = await main()
} catch (e) {
  log(`WYJATEK: ${e?.stack || e?.message || e}`)
  code = 1
}
log(`exit=${code}`)
process.exit(code)
