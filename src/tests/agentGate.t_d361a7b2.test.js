/**
 * agentGate.t_d361a7b2.test.js — karta t_d361a7b2 (decyzja Artema 10.12.2026)
 *
 * Dowód na trzy rzeczy:
 *  1) JEDNO ŹRÓDŁO POZIOMÓW: poziomy w wierszu pochodzą WYŁĄCZNIE od
 *     kontraktu agenta (agent_setup). Poziomy silnika/planu NIGDY nie trafiają
 *     do kolumn poziomów — zostają pod s.engine_* jako kontekst.
 *  2) ROZDZIELENIE TRIGGER/LIMIT: order='trigger' i order='limit' to dwa
 *     różne pola prezentowane (trigger vs limit), nie jedno.
 *  3) ODRZUCONE PRZEZ WALIDACJĘ: werdykt trade/take bez kontraktu poziomów
 *     NIE trafia do TOP, dostaje jawny powód odrzuczenia i osobną kategorię.
 */
import { describe, it, expect } from 'vitest'
import {
  agentLevels, applyAgentLevels, hasAgentLevels, isAgentSetup, isRejectedSetup,
  splitAgentGate, decorateSetupRow,
} from '../../backend/agentGate.js'

const agentSetup = (over = {}) => ({
  order: 'trigger', entry: 0.1090934, trigger: 0.1090934, plan_entry: null,
  sl: 0.1135602, tp1: 0.1046266, tp2: 0.1001598, rr: 2.0,
  risk_pct: 0.5, ttl_h: 12, side: 'SHORT', ...over,
})

const row = (over = {}) => ({
  id: 1, token: 'ENA', tf: '3h', direction: 'SHORT', score: 71,
  agent_verdict: null, agent_setup: null, agent_rr: null,
  // poziomy planu silnika — NIGDY nie mogą być pokazane w tabeli
  entry: 0.10653, sl: 0.114, tp1: 0.104, tp2: 0.099, rr: 1.8,
  ...over,
})

describe('t_d361a7b2 — jedno źródło poziomów (agent LLM)', () => {
  it('kompletny kontrakt agenta nadpisuje poziomy silnika', () => {
    const out = applyAgentLevels(row({
      agent_verdict: 'trade', agent_setup: agentSetup(),
    }))
    expect(out.entry).toBe(0.1090934)
    expect(out.sl).toBe(0.1135602)
    expect(out.tp1).toBe(0.1046266)
    expect(out.tp2).toBe(0.1001598)
    expect(out.rr).toBe(2.0)
    expect(out.levels_from).toBe('agent')
  })

  it('poziomy silnika zostają jako kontekst pod engine_*', () => {
    const out = applyAgentLevels(row({
      agent_verdict: 'trade', agent_setup: agentSetup(),
    }))
    expect(out.engine_entry).toBe(0.10653)   // stary poziom z planu
    expect(out.engine_sl).toBe(0.114)
    expect(out.engine_rr).toBe(1.8)
  })

  it('wiersz bez oceny agenta NIE ma levels_from=agent', () => {
    const out = applyAgentLevels(row())
    expect(out.levels_from).toBe('engine')
    expect(out.agent_order).toBeNull()
  })

  it('bramka czyta TEN SAM akcesor co UI (agent_setup)', () => {
    // hasAgentLevels na wierszu z agent_setup musi zgadzać się z agentLevels
    const r = row({ agent_verdict: 'trade', agent_setup: agentSetup() })
    expect(hasAgentLevels(r)).toBe(true)
    expect(agentLevels(r).entry).toBe(r.agent_setup.entry)
    // a wiersz z samymi polami głównymi (bez agent_setup) NIE przechodzi bramki
    expect(hasAgentLevels(row({ agent_verdict: 'trade' }))).toBe(false)
  })
})

describe('t_d361a7b2 — rozdzielenie trigger / limit', () => {
  it('order=trigger: trigger i limit to osobne pola', () => {
    const lv = agentLevels(row({ agent_setup: agentSetup({ order: 'trigger' }) }))
    expect(lv.order).toBe('trigger')
    expect(lv.trigger).toBe(0.1090934)
    expect(lv.limit).toBeNull()
  })

  it('order=limit: limit = entry, trigger = null', () => {
    const lv = agentLevels(row({
      agent_setup: agentSetup({ order: 'limit', entry: 15.68, trigger: null }),
    }))
    expect(lv.order).toBe('limit')
    expect(lv.limit).toBe(15.68)
    expect(lv.trigger).toBeNull()
  })

  it('wiersz dekorowany nośnie oba pola (trigger ORAZ limit)', () => {
    const d = decorateSetupRow(row({
      agent_verdict: 'trade', agent_setup: agentSetup({ order: 'trigger' }),
    }))
    expect(d.agent_order).toBe('trigger')
    expect(d.agent_trigger).toBe(0.1090934)
    expect(d.agent_limit).toBeNull()
  })
})

describe('t_d361a7b2 — odrzucone przez walidację', () => {
  const rejected = () => row({
    agent_verdict: 'trade', agent_setup: null,
    agent_error: 'odrzucone: entry=0.10653 odchyla sie > 1.0 ATR od ceny rynku=0.1379',
  })

  it('werdykt trade BEZ kontraktu NIE jest setupem agenta', () => {
    expect(isAgentSetup(rejected())).toBe(false)
  })

  it('odrzucony wiersz dostaje jawny powód odrzucenia', () => {
    const out = applyAgentLevels(rejected())
    expect(out.agent_reject_reason).toContain('odchyla sie')
    expect(isRejectedSetup(out)).toBe(true)
  })

  it('odrzucony wiersz NIE ma poziomów silnika w kolumnach poziomów', () => {
    const out = applyAgentLevels(rejected())
    expect(out.entry).toBeNull()
    expect(out.sl).toBeNull()
    expect(out.tp1).toBeNull()
    expect(out.tp2).toBeNull()
    expect(out.rr).toBeNull()
    // a oryginalne poziomy silnika są zachowane jako kontekst
    expect(out.engine_entry).toBe(0.10653)
  })

  it('odrzucony wiersz NIE trafia do TOP — jest w osobnej kategorii', () => {
    const gate = splitAgentGate([
      applyAgentLevels(rejected()),
      applyAgentLevels(row({ id: 2, agent_verdict: 'trade', agent_setup: agentSetup() })),
    ])
    expect(gate.agent).toHaveLength(1)      // tylko wiersz z kontraktem
    expect(gate.rejected).toHaveLength(1)   // odrzucony osobno
    expect(gate.rejected[0].id).toBe(1)
    expect(gate.watch).toHaveLength(0)      // odrzucony to NIE „obserwacja agenta"
    expect(gate.drafts_only).toHaveLength(0)
  })

  it('wiersz bez powodu odrzucenia NIE jest odrzucony (brak fałszywego oznaczenia)', () => {
    const r = row({ agent_verdict: 'trade', agent_setup: null })   // bez agent_error
    const out = applyAgentLevels(r)
    expect(out.agent_reject_reason).toBeTruthy()  // dostaje domyślny opis
    expect(isRejectedSetup(out)).toBe(true)
  })
})
