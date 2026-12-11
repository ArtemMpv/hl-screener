/**
 * agentGate.test.js — A13-AGENT-ONLY-TOP-2026-12-07
 *
 * Dowód, że bramka „autor = agent" działa na czystych danych:
 *  - wiersz BEZ werdyktu agenta nie może trafić do TOP;
 *  - wiersz z werdyktem trade, ale BEZ kompletu poziomów, też nie;
 *  - wiersz z werdyktem trade + entry/SL/TP1 jest setupem agenta;
 *  - autor = agent tylko tam, gdzie jest werdykt;
 *  - poziomy w wierszu TOP pochodzą od agenta (levels_from='agent').
 */
import { describe, it, expect } from 'vitest'
import {
  hasAgentLevels, isAgentSetup, setupAuthor, decisionSource,
  splitAgentGate, decorateSetupRow, TOP_PRESENTATION_CONTRACT,
} from '../../backend/agentGate.js'

const agentSetup = (over = {}) => ({
  entry: 0.0722, sl: 0.0755, tp1: 0.07, tp2: 0.065, rr: 1.57,
  side: 'SHORT', order: 'trigger', ...over,
})

const row = (over = {}) => ({
  id: 1, token: 'CC', tf: '3h', direction: 'SHORT', score: 71,
  agent_verdict: null, agent_setup: null, agent_rr: null,
  ...over,
})

describe('agentGate — bramka „autor = agent"', () => {
  it('wiersz bez werdyktu agenta NIE jest setupem agenta', () => {
    expect(isAgentSetup(row())).toBe(false)
    expect(setupAuthor(row())).toBe('engine')
    expect(decisionSource(row())).toBe('engine_draft')
  })

  it('werdykt trade BEZ poziomów nie wystarcza — bramka wymaga kontraktu', () => {
    const r = row({ agent_verdict: 'trade', agent_setup: null })
    expect(isAgentSetup(r)).toBe(false)
    expect(setupAuthor(r)).toBe('agent')          // autor tak, setup nie
    expect(decisionSource(r)).toBe('agent_llm')
  })

  it('werdykt trade + komplet entry/SL/TP1 = setup agenta', () => {
    const r = row({ agent_verdict: 'trade', agent_setup: agentSetup() })
    expect(isAgentSetup(r)).toBe(true)
    expect(hasAgentLevels(r.agent_setup)).toBe(true)
    expect(setupAuthor(r)).toBe('agent')
    expect(decisionSource(r)).toBe('agent_llm')
  })

  it('brak któregokolwiek poziomu wyklucza wiersz z TOP', () => {
    for (const miss of ['entry', 'sl', 'tp1']) {
      const st = agentSetup()
      delete st[miss]
      expect(isAgentSetup(row({ agent_verdict: 'trade', agent_setup: st }))).toBe(false)
    }
  })

  it('watch/comment nie jest setupem, ale autor to agent', () => {
    const r = row({ agent_verdict: 'comment', agent_setup: agentSetup() })
    expect(isAgentSetup(r)).toBe(false)
    expect(setupAuthor(r)).toBe('agent')
    expect(decisionSource(r)).toBe('agent_llm_watch')
  })

  it('skip = agent, ale nie setup', () => {
    const r = row({ agent_verdict: 'skip' })
    expect(isAgentSetup(r)).toBe(false)
    expect(setupAuthor(r)).toBe('agent')
    expect(decisionSource(r)).toBe('agent_llm_skip')
  })

  it('splitAgentGate: trzy kategorie — setup / watch / szkic', () => {
    const rows = [
      row({ id: 1, agent_verdict: 'trade', agent_setup: agentSetup() }),
      row({ id: 2 }),
      row({ id: 3, agent_verdict: 'comment', agent_setup: agentSetup() }),
      row({ id: 4, agent_verdict: 'trade', agent_setup: agentSetup() }),
    ]
    const g = splitAgentGate(rows)
    // 1) setupy agenta -> TOP
    expect(g.agent.map(r => r.id)).toEqual([1, 4])
    // 2) agent ocenił, ale nie jako setup (watch) -> osobna kategoria
    expect(g.watch.map(r => r.id)).toEqual([3])
    // 3) brak werdyktu -> szkic silnika (autor = silnik)
    expect(g.drafts_only.map(r => r.id)).toEqual([2])
    // kompatybilność: .drafts = wszystko poza setupami
    expect(g.drafts.map(r => r.id)).toEqual([2, 3])
  })

  it('watch NIE jest szkicem silnika — agent juz go ocenil', () => {
    const rows = [
      row({ id: 5, agent_verdict: 'watch' }),
      row({ id: 6, agent_verdict: 'skip' }),
      row({ id: 7, agent_verdict: 'trade' }),        // werdykt bez poziomow
    ]
    const g = splitAgentGate(rows)
    expect(g.watch.map(r => r.id)).toEqual([5, 6, 7])
    expect(g.drafts_only.map(r => r.id)).toEqual([])
  })

  it('szkic = agent w ogole nie ocenil (autor = silnik)', () => {
    const g = splitAgentGate([row({ id: 8 })])
    expect(g.drafts_only.map(r => r.id)).toEqual([8])
    expect(g.watch).toEqual([])
  })

  it('decorateSetupRow: autor/decision_source/is_agent_setup/levels_from', () => {
    const a = decorateSetupRow(row({ agent_verdict: 'trade', agent_setup: agentSetup() }))
    expect(a.author).toBe('agent')
    expect(a.decision_source).toBe('agent_llm')
    expect(a.is_agent_setup).toBe(true)
    expect(a.levels_from).toBe('agent')

    const d = decorateSetupRow(row())
    expect(d.author).toBe('engine')
    expect(d.decision_source).toBe('engine_draft')
    expect(d.is_agent_setup).toBe(false)
    expect(d.levels_from).toBe('engine')
  })

  it('kontrakt prezentacji: autor=agent, poziomy=agent', () => {
    expect(TOP_PRESENTATION_CONTRACT.author).toBe('agent')
    expect(TOP_PRESENTATION_CONTRACT.levels_from).toBe('agent')
  })
})
