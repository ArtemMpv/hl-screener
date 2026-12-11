/**
 * agentGate.js — A12-AGENT-AUTHOR-GATE-2026-12-07
 *
 * Bramka: setup prezentowany w TOP ma AUTORA = AGENT LLM, a nie silnik
 * i nie selektor. Silnik/selektor to WEJŚCIE (plan, geometria, score) —
 * nie autor. Autor = agent, bo to on wydaje werdykt i kontrakt setupu
 * (entry/SL/TP1/TP2/RR/TTL), a decyzja Artema (07.12, E3) jest twarda:
 * „setup w TOP = tylko wynik agenta. Silnik bez werdyktu = wiersz
 * w 'Szkic silnika', nie w TOP. Brak werdyktu ≠ domyślne tak."
 *
 * Moduł jest CZYSTY (bez bazy, bez I/O) — testowalny w vitest.
 */

const VERDICT_SETUP = new Set(['trade', 'take'])

function num(v) {
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Jedno źródło poziomów (karta t_d361a7b2, decyzja Artema 10.12.2026).
 *
 * Wszystkie poziomy w tabeli pochodzą WYŁĄCZNIE od agenta LLM
 * (llm_trader_calls.setup_json). Silnik/selektor to WEJŚCIE (plan, geometria,
 * score) — nigdy autor poziomów prezentowanych w tabeli.
 *
 * `agentLevels(row)` to JEDYNY akcesor poziomów: backend przepisuje nim pola
 * główne wiersza (`entry/sl/tp1/tp2/rr`), UI renderuje z tych samych pól.
 * Bramka (`hasAgentLevels`) czyta TEN SAM akcesor — bramka i UI nie mogą się
 * rozjeżdżać.
 */
export function agentLevels(row) {
  const st = (row && row.agent_setup) || null
  if (!st || typeof st !== 'object') return null
  const entry = num(st.entry)
  const sl = num(st.sl)
  const tp1 = num(st.tp1)
  if (entry == null || sl == null || tp1 == null) return null
  const order = String(st.order || '').toLowerCase() === 'limit' ? 'limit' : 'trigger'
  return {
    entry,
    sl,
    tp1,
    tp2: num(st.tp2),
    rr: num(st.rr),
    order,
    // trigger = poziom warunkowy (wejście warunkowe); limit = cena wejścia
    trigger: order === 'trigger' ? (num(st.trigger) != null ? num(st.trigger) : entry) : null,
    limit: order === 'limit' ? entry : null,
  }
}

/**
 * PRZEPISUJE poziomy wiersza z kontraktu agenta (karta t_d361a7b2).
 *
 * Wejście (silnik/selektor: plan, geometria, score) NIGDY nie jest autorem
 * poziomów prezentowanych w tabeli. Po przepisaniu:
 *   - wiersz z kompletem agentowych  → `entry/sl/tp1/tp2/rr` = kontrakt agenta
 *   - wiersz odrzucony przez walidację → poziomy = null + jawny powód
 *   - wiersz bez oceny agenta → poziomy zostają te z planu (to szkic silnika,
 *     nie wiersz tabeli TOP)
 *
 * Funkcja CZYSTA (bez bazy, bez I/O) — testowalna w vitest.
 */
export function applyAgentLevels(row) {
  if (!row) return row
  const out = { ...row }
  // poziomy silnika jako KONTEKST (agent_gate: nigdy nie w kolumnach poziomów)
  out.engine_entry = out.entry
  out.engine_sl = out.sl
  out.engine_tp1 = out.tp1
  out.engine_tp2 = out.tp2
  out.engine_rr = out.rr
  out.agent_order = null
  out.agent_trigger = null
  out.agent_limit = null
  out.agent_reject_reason = null
  out.levels_from = 'engine'

  const lv = agentLevels(out)
  if (lv) {
    out.entry = lv.entry
    out.sl = lv.sl
    out.tp1 = lv.tp1
    out.tp2 = lv.tp2
    if (lv.rr != null) out.rr = lv.rr
    out.levels_from = 'agent'
    out.agent_order = lv.order
    out.agent_trigger = lv.trigger
    out.agent_limit = lv.limit
    return out
  }

  out.levels_from = out.agent_setup ? 'agent_partial' : 'engine'
  // werdykt trade/take bez kompletu poziomów = odrzucenie przez walidację
  const v = String(out.agent_verdict || '').toLowerCase()
  if (v === 'trade' || v === 'take') {
    const err = String(out.agent_error || '').trim()
    out.agent_reject_reason = err
      ? err
      : 'brak kontraktu poziomów w wywołaniu agenta (setup_json pusty)'
    // poziomy silnika NIGDY nie trafiają do kolumn poziomów — wiersz odrzucony
    // nie ma kompletu agentowych, więc nie ma żadnych poziomów
    out.entry = null
    out.sl = null
    out.tp1 = null
    out.tp2 = null
    out.rr = null
  }
  return out
}

/**
 * Czy kontrakt agenta ma komplet poziomów (entry/SL/TP1)?
 * Przyjmuje wiersz (używa row.agent_setup) albo sam kontrakt (setup).
 */
export function hasAgentLevels(src) {
  if (!src || typeof src !== 'object') return false
  if ('agent_setup' in src) return agentLevels(src) != null
  return num(src.entry) != null && num(src.sl) != null && num(src.tp1) != null
}

/**
 * Czy wiersz jest gotowym setupem agenta (werdykt take/trade + poziomy)?
 * Tylko taki wiersz może być w TOP.
 */
export function isAgentSetup(row) {
  if (!row) return false
  const v = String(row.agent_verdict || '').toLowerCase()
  if (!VERDICT_SETUP.has(v)) return false
  // karta t_d361a7b2: bramka czyta TEN SAM akcesor poziomów co UI/backend
  // (agentLevels → row.agent_setup). Bramka i prezentacja nie mogą się rozjeżdżać.
  return hasAgentLevels(row)
}

/**
 * Czy wiersz to ODRZUCONE wywołanie agenta: werdykt trade/take, ale agent
 * nie zwrócił kontraktu poziomów (pusty setup_json) — bramka walidacji
 * odrzuciła setup. Taki wiersz NIE trafia do TOP i musi mieć jawny powód.
 */
export function isRejectedSetup(row) {
  if (!row) return false
  const v = String(row.agent_verdict || '').toLowerCase()
  if (!VERDICT_SETUP.has(v)) return false
  if (hasAgentLevels(row)) return false
  return String(row.agent_reject_reason || '').trim().length > 0
}

/**
 * Kto jest autorem wiersza:
 *  - 'agent'  — agent LLM wydał werdykt (take/trade/comment) => autor setupu
 *  - 'engine' — brak werdyktu => to tylko szkic silnika (nie autor)
 */
export function setupAuthor(row) {
  if (!row) return 'engine'
  const v = String(row.agent_verdict || '').toLowerCase()
  return v ? 'agent' : 'engine'
}

/** Skąd pochodzi decyzja prezentowana w wierszu. */
export function decisionSource(row) {
  if (!row) return 'engine_draft'
  const v = String(row.agent_verdict || '').toLowerCase()
  if (v === 'trade' || v === 'take') return 'agent_llm'
  if (v === 'comment' || v === 'watch') return 'agent_llm_watch'
  if (v === 'skip') return 'agent_llm_skip'
  return 'engine_draft'
}

/**
 * Bramka: dzieli ranking na dwie listy.
 *  - agent : setupy agenta (take/trade + komplet poziomów) -> TOP
 *  - drafts: wszystko inne (szkic silnika, watch, skip) -> „Szkic silnika”
 *
 * Kolejność w obu listach jest kolejnością wejściową (ranking backendu).
 */
export function splitAgentGate(rows) {
  const agent = []
  const watch = []
  const drafts = []
  const rejected = []
  const rest = [] // wszystko poza setupami, w kolejnosci wejsciowej
  for (const r of rows || []) {
    if (isAgentSetup(r)) { agent.push(r); continue }
    rest.push(r)
    // karta t_d361a7b2: ODRZUCONE wywołanie agenta (werdykt trade/take bez
    // kontraktu poziomów) to ODRĘBNA kategoria — nie „obserwacja agenta",
    // nie szkic. Wymaga jawnego powodu odrzucenia.
    if (isRejectedSetup(r)) { rejected.push(r); continue }
    // A15-AGENT-WATCH-VS-DRAFT-2026-12-07: agent OCENIL, ale to NIE jest
    // kompletny setup (comment/watch/skip albo trade bez poziomow) → kategoria
    // „obserwacja agenta”. Szkic = agent w ogole nie ocenil (autor = silnik).
    const v = String(r?.agent_verdict || '').toLowerCase()
    if (v) watch.push(r)
    else drafts.push(r)
  }
  // .drafts = wszystko poza setupami (watch + szkice + odrzucone) — kompatybilnosc z P8
  // .drafts_only = tylko szkice silnika (BRAK werdyktu)
  return { agent, watch, rejected, drafts: rest, drafts_only: drafts }
}

/**
 * Buduje wiersz prezentacyjny z jednoznacznym autorem i źródłem decyzji.
 * Nie zmienia poziomów — one pochodzą WYŁĄCZNIE z kontraktu agenta.
 */
export function decorateSetupRow(row) {
  if (!row) return row
  const agent = isAgentSetup(row)
  const author = setupAuthor(row)
  const source = decisionSource(row)
  const lv = agentLevels(row)
  return {
    ...row,
    author,
    decision_source: source,
    is_agent_setup: agent,
    // karta t_d361a7b2: poziomy prezentowane w tabeli = poziomy agenta.
    // Wiersz odrzucony (werdykt bez kontraktu) NIE dostaje poziomów silnika.
    levels_from: agent ? 'agent' : (isRejectedSetup(row) ? 'rejected' : (row.agent_setup ? 'agent_partial' : 'engine')),
    // jawne rozdzielenie trigger / limit — dwa różne pola, nie jedno
    agent_order: lv ? lv.order : null,
    agent_trigger: lv ? lv.trigger : null,
    agent_limit: lv ? lv.limit : null,
    agent_rejected: !agent && isRejectedSetup(row),
    agent_reject_reason: agent ? null : (row.agent_reject_reason || null),
  }
}

/** Kontrakt prezentacji wiersza TOP. */
export const TOP_PRESENTATION_CONTRACT = Object.freeze({
  author: 'agent',
  levels_from: 'agent',
  required_agent_fields: ['agent_verdict', 'agent_setup', 'agent_rr'],
})
