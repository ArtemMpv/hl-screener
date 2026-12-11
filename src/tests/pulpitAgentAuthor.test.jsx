/**
 * pulpitAgentAuthor.test.jsx — A14-AGENT-AUTHOR-UI-2026-12-07
 *
 * Dowód wizualny kontraktu „autor = agent" (decyzja Artema 07.12, E3):
 *  - nagłówek TOP mówi, że to setupy AGENTA;
 *  - wiersz z werdyktem agenta pokazuje badge autora AGENT;
 *  - wiersz bez werdyktu ma badge „szkic" i NIE jest w top;
 *  - sekcja „SZKIC SILNIKA (BEZ AGENTA)" pokazuje wiersze bez agenta;
 *  - pokrycie agenta jest widoczne w nagłówku.
 */
import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SetupsBlock } from '../components/PulpitView'

const base = (over = {}) => ({
  id: 1, token: 'INJ', tf: '1h', direction: 'LONG', engine: 'ichimoku_rsi',
  engines: ['ichimoku_rsi'], unknown_engine: false, state: 'CZEKA',
  score: 70, score_final: 70, score_q: 70, rr: 2, kind: 'plan',
  obs_status: 'podglad', ts: Date.now() - 600000, age_min: 10,
  review_status: null, review_ts: null, review_order_id: null,
  levels_override: null, warnings: [], ...over,
})

const agentRow = (over = {}) => base({
  agent_verdict: 'trade',
  agent_setup: { entry: 1.0, sl: 0.9, tp1: 1.2, tp2: 1.4, rr: 2, side: 'LONG' },
  agent_rr: 2, entry: 1, sl: 0.9, tp1: 1.2, tp2: 1.4,
  author: 'agent', decision_source: 'agent_llm', is_agent_setup: true, levels_from: 'agent',
  ...over,
})

const draftRow = (over = {}) => base({
  id: 99, token: 'DASH', agent_verdict: null, agent_setup: null, agent_rr: null,
  author: 'engine', decision_source: 'engine_draft', is_agent_setup: false, levels_from: 'engine',
  ...over,
})

const setups = {
  ok: true, state: 'CZEKA', window_h: 72, fetched_at: Date.now() - 3000,
  counts: { pool: 125, with_engine: 118, skipped_no_engine: 7, ranked: 88, top: 2, by_engine: {} },
  freshness: { newest_ts: Date.now(), newest_age_min: 41 },
  top: [agentRow({ id: 4022 }), agentRow({ id: 4141, token: 'BTC' })],
  engine_drafts: [draftRow()],
  agent_coverage: {
    ranked_total: 12, agent_setups: 2, engine_drafts: 10, coverage_pct: 16.7, author: 'agent',
  },
  by_engine: {},
}

describe('Pulpit — TOP to setupy agenta, autor = agent', () => {
  const html = renderToStaticMarkup(<SetupsBlock setups={setups} priceByToken={{}} />)

  it('nagłówek TOP deklaruje, że to setupy agenta', () => {
    expect(html).toContain('SETUPY AGENTA')
    expect(html).not.toContain('SETUPY OBSERWATORA (wszystkie silniki)')
  })

  it('pokrycie agenta jest widoczne (mierzalne, nie deklaratywne)', () => {
    expect(html).toContain('data-testid="setups-agent-coverage"')
    expect(html).toContain('16.7%')
    expect(html).toContain('2/12')
  })

  it('wiersz z werdyktem agenta ma badge autora AGENT', () => {
    expect(html).toContain('data-testid="setup-agent-4022"')
    expect(html).toContain('data-verdict="trade"')
    // autor = agent (atrybut z bramki backendowej A13)
    expect(html).toContain('data-author="agent"')
  })

  it('szkic silnika trafia do OSOBNEJ sekcji, nie do TOP', () => {
    expect(html).toContain('data-testid="setups-engine-drafts"')
    expect(html).toContain('SZKCIC SILNIKA (BEZ AGENTA)')
    expect(html).toContain('data-testid="setup-draft-row-99"')
    expect(html).toContain('szkic (kolejka)')
  })

  it('autor jest spójny: agent w top, engine w szkicach', () => {
    expect(html).toContain('data-testid="setup-draft-row-99"')
    // token DASH (szkic) nie występuje w tabeli TOP jako autor agent
    const topPart = html.split('data-testid="setups-engine-drafts"')[0]
    expect(topPart).not.toContain('setup-draft-row-99')
  })
})
