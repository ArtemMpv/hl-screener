import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * planFreshness.js — BRAMKA SWIEZOSCI PLANU (karta t_e86bd958).
 *
 * PROBLEM (zmierzone 30.11.2026, przyklad MON 1h SHORT):
 *   - triage run 42 (19:25) czytal `plan_log` run 42 (19:10) -> MON 1h SHORT,
 *     plan_dn_state='WAIT', rr_dn 1.99 -> T2, score_q 64;
 *   - silnik w run 43 (20:10) TEN SAM setup odrzucil: plan_dn_state='NO_PLAN',
 *     plan_dn_reason='rr_v2 1.39 < 1.5 (tp1 0.00858)';
 *   - `run_triage.py` chodzi o :25, `engine.py` o :10 — przez ~60 minut API
 *     serwowalo kandydatow zbudowanych z przebiegu, ktory silnik juz uniewaznil.
 *   Efekt: Pulpit pokazywal setup, ktorego system nie zamierza grac.
 *
 * REGULA (wlasciciel reguly = triage/triage_ingest.py, ta sama tresc):
 * kandydat jest swiezy tylko wtedy, gdy NAJNOWSZY przebieg zrodla nadal trzyma
 * plan w stanie WAIT po stronie kandydata:
 *   - ichimoku_rsi  : plan_log MAX(run_id), plan_up_state (LONG) /
 *                     plan_dn_state (SHORT) == 'WAIT',
 *   - forward_lilben: plans stage=3 (czeka na trigger) i expires_ms > now.
 *     (w lb.sqlite nie ma `cancelled_pen`; anulowanie P1c = stage 0)
 *
 * Ten modul NIE liczy progow i NIE zmienia strategii — tylko ocenia, czy plan
 * zyje, i nadaje tier STALE z powodem. Wlaczone WYLACZNIE przy odczycie
 * (read-only, zero zapisow do baz silnikow).
 */
import fs from 'fs'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'

const DATA_DIR = process.env.DATA_DIR || process.env.OBS_DATA_DIR || path.join(__dirname, '..', 'data')
const ICHI_DB = process.env.PLAN_FRESHNESS_ICHI_DB
  || path.join(DATA_DIR, 'ichimoku_rsi', 'ichimoku_rsi.sqlite')
const LB_DB = process.env.PLAN_FRESHNESS_LB_DB
  || path.join(DATA_DIR, 'forward_lilben', 'lb.sqlite')

export const PLAN_INVALID_TIER = 'STALE'
export const PLAN_INVALID_SOURCE = 'plan_freshness'
export const PLAN_INVALID_PREFIX = 'plan_unieważniony'

const PLAN_STATE_WAIT = 'WAIT'
const LILBEN_STAGE_OPEN = 3
const MEMO_TTL_MS = Number(process.env.PLAN_FRESHNESS_TTL_MS || 10000)

function statKey(p) {
  try {
    const st = fs.statSync(p)
    return `${p}|${st.size}|${Math.round(st.mtimeMs)}`
  } catch {
    return `${p}|missing`
  }
}

/** Klucz cache snapshotu: bramka zalezy od OBU baz zrodlowych, nie tylko triage. */
export function planFreshnessKey() {
  return `${statKey(ICHI_DB)}#${statKey(LB_DB)}`
}

function openRo(p) {
  if (!fs.existsSync(p)) return null
  try {
    return new DatabaseSync(p, { readOnly: true })
  } catch {
    return null
  }
}

let _memo = { key: null, ts: 0, value: null }

/**
 * Stany planow z NAJNOWSZEGO przebiegu `plan_log`.
 * @returns {{ok: boolean, plan_run: number|null, states: Map<string, object>}}
 */
export function readPlanStates() {
  const db = openRo(ICHI_DB)
  if (!db) return { ok: false, plan_run: null, states: new Map() }
  try {
    const runRow = db.prepare('SELECT MAX(run_id) AS r FROM plan_log').get()
    const run = runRow?.r == null ? null : Number(runRow.r)
    if (run == null) return { ok: false, plan_run: null, states: new Map() }
    const rows = db
      .prepare(
        `SELECT token, tf, plan_up_state, plan_dn_state, plan_up_reason, plan_dn_reason
           FROM plan_log WHERE run_id = ?`
      )
      .all(run)
    const states = new Map()
    for (const r of rows) {
      const key = `${String(r.token).toUpperCase()}|${r.tf}`
      const st = {
        up: r.plan_up_state,
        dn: r.plan_dn_state,
        up_reason: r.plan_up_reason,
        dn_reason: r.plan_dn_reason,
      }
      const old = states.get(key)
      // Duplikaty (token, tf) w przebiegu: wygrywa wiersz z WAIT.
      const stHasWait = st.up === PLAN_STATE_WAIT || st.dn === PLAN_STATE_WAIT
      const oldHasWait = !!old
        && (old.up === PLAN_STATE_WAIT || old.dn === PLAN_STATE_WAIT)
      if (!old || (stHasWait && !oldHasWait)) states.set(key, st)
    }
    return { ok: true, plan_run: run, states }
  } catch {
    return { ok: false, plan_run: null, states: new Map() }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/**
 * Plany Lil Bena: (token|tf|SIDE) -> {live, why}.
 * @returns {{ok: boolean, live: Map<string, object>}}
 */
export function readLilbenLive(nowMs = Date.now()) {
  const db = openRo(LB_DB)
  if (!db) return { ok: false, live: new Map() }
  let rows
  try {
    rows = db.prepare('SELECT token, tf, side, stage, context_json FROM plans').all()
  } catch {
    return { ok: false, live: new Map() } // brak tabeli `plans` (tryb positions)
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
  const live = new Map()
  for (const r of rows) {
    const key = `${String(r.token).toUpperCase()}|${r.tf}|${String(r.side || '').toUpperCase()}`
    let exp = null
    try {
      exp = (JSON.parse(r.context_json || '{}') || {}).expires_ms
    } catch {
      exp = null
    }
    let verdict
    if (r.stage !== LILBEN_STAGE_OPEN) {
      verdict = { live: false, why: `plan Lil Bena stage=${r.stage} (nie czeka na trigger)` }
    } else if (exp != null && Number(exp) <= nowMs) {
      const mins = ((nowMs - Number(exp)) / 60000).toFixed(0)
      verdict = { live: false, why: `plan Lil Bena wygasl ${mins} min temu (expires_ms)` }
    } else {
      verdict = { live: true, why: null }
    }
    const old = live.get(key)
    if (!old || (verdict.live && !old.live)) live.set(key, verdict)
  }
  return { ok: true, live }
}

function readSources(nowMs) {
  const key = planFreshnessKey()
  if (_memo.value && _memo.key === key && Date.now() - _memo.ts < MEMO_TTL_MS) {
    return _memo.value
  }
  const ichi = readPlanStates()
  const lilben = readLilbenLive(nowMs)
  const value = { ichi, lilben, checked_at: new Date().toISOString() }
  _memo = { key, ts: Date.now(), value }
  return value
}

function ichimokuVerdict(ichi, c) {
  const key = `${String(c.token).toUpperCase()}|${c.tf}`
  const st = ichi.states.get(key)
  if (!st) {
    return {
      live: false,
      why: `brak wiersza ${c.token}/${c.tf} w plan_log run ${ichi.plan_run}`,
    }
  }
  const side = String(c.side || '').toUpperCase()
  const state = side === 'LONG' ? st.up : st.dn
  if (state === PLAN_STATE_WAIT) return { live: true, why: null }
  const reason = side === 'LONG' ? st.up_reason : st.dn_reason
  return {
    live: false,
    why: `${c.tf} ${side} ${state}: ${reason || 'bez powodu'}`,
  }
}

function lilbenVerdict(lilben, c) {
  if (!lilben.ok) return { live: true, why: null } // fail-open: brak danych
  const key = `${String(c.token).toUpperCase()}|${c.tf}|${String(c.side || '').toUpperCase()}`
  const v = lilben.live.get(key)
  if (!v) {
    return { live: false, why: `brak planu Lil Bena ${c.token}/${c.tf}/${c.side} w lb.sqlite` }
  }
  return v
}

function enginesOf(c) {
  return String(c.engine || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Oznacz kandydatow martwym planem: tier -> STALE + powod.
 *
 * Nie mutuje wejscia (zwraca plytkie kopie). `score_q` ZOSTAJE — PM ma widziec,
 * ze setup mial np. 64/100 i byl T2, a zginal bo plan nie jest juz WAIT.
 *
 * @param {Array<object>} cands kandydaci z `candidates` (po rowToCandidate)
 * @param {{nowMs?: number}} [opts]
 * @returns {{candidates: Array<object>, freshness: object}}
 */
export function annotateCandidates(cands, opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const src = readSources(nowMs)
  const freshness = {
    checked_at: src.checked_at,
    plan_run: src.ichi.plan_run,
    ichimoku_ok: src.ichi.ok,
    lilben_ok: src.lilben.ok,
    checked: 0,
    invalid: 0,
    reasons: {},
    skipped: null,
  }
  if (!src.ichi.ok && !src.lilben.ok) {
    freshness.skipped = 'brak zrodel planu do sprawdzenia (fail-open)'
    return { candidates: cands.map((c) => ({ ...c })), freshness }
  }

  const out = cands.map((c) => {
    const engines = enginesOf(c)
    const verdicts = []
    if (engines.includes('ichimoku_rsi') && src.ichi.ok) {
      verdicts.push({ source: 'ichimoku_rsi', ...ichimokuVerdict(src.ichi, c) })
    }
    if (engines.includes('forward_lilben') && src.lilben.ok) {
      verdicts.push({ source: 'forward_lilben', ...lilbenVerdict(src.lilben, c) })
    }
    if (!verdicts.length) return { ...c } // kandydat bez planu (np. samo BB)

    freshness.checked += 1
    if (verdicts.some((v) => v.live)) return { ...c } // co najmniej 1 plan zywy

    const reason = verdicts.map((v) => v.why).filter(Boolean).join('; ')
    const tiers = new Set()
    for (const v of verdicts) tiers.add(v.source)
    const next = {
      ...c,
      tier: PLAN_INVALID_TIER,
      tier_reason: `${PLAN_INVALID_PREFIX}: ${reason}`,
      plan_freshness: {
        state: 'INVALID',
        reason,
        plan_run: src.ichi.plan_run,
        sources: [...tiers],
      },
      stale_sources: [...new Set([...(c.stale_sources || []), PLAN_INVALID_SOURCE])],
    }
    freshness.invalid += 1
    freshness.reasons[reason] = (freshness.reasons[reason] || 0) + 1
    return next
  })
  return { candidates: out, freshness }
}
