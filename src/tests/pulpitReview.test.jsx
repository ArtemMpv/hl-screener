/**
 * pulpitReview.test.js — karta t_4591b29c.
 *
 * Dowód, że kolumna PRZEGLĄD w tabeli TOP i kropka w mini-wierszach per silnik
 * faktycznie renderują stan przeglądu PM z `paper_orders` (review_status),
 * a `null` (setup nigdy nie był w kolejce) to kreska, nie fałszywa etykieta.
 *
 * Renderujemy PRAWDZIWE komponenty (renderToStaticMarkup) — bez zgadywania.
 */
import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SetupsBlock, EngineMiniBlock } from '../components/PulpitView'

const row = (id, token, review, extra = {}) => ({
  id, token, tf: '1h', direction: 'LONG', engine: 'ichimoku_rsi', engines: ['ichimoku_rsi'],
  unknown_engine: false, state: 'CZEKA', score: 70, score_final: 70, score_q: 70,
  rr: 2, entry: 1, entry_trigger: 1, sl: 0.9, tp1: 1.2, tp2: 1.4, kind: 'plan',
  obs_status: 'podglad', ts: Date.now() - 600000, age_min: 10,
  review_status: review, review_ts: review ? 1796130050770 : null,
  review_order_id: review ? 38 : null,
  levels_override: null, warnings: [], ...extra,
})

const setups = {
  ok: true,
  state: 'CZEKA',
  window_h: 72,
  fetched_at: Date.now() - 3000,
  counts: { pool: 125, with_engine: 118, skipped_no_engine: 7, ranked: 88, top: 3, by_engine: {} },
  freshness: { newest_ts: 1796131508000, newest_age_min: 41 },
  top: [
    row(4022, 'INJ', 'pending_review'),
    row(4141, 'BTC', 'approved'),
    row(4798, 'DASH', null),
  ],
  by_engine: {},
}

describe('SetupsBlock — kolumna PRZEGLĄD (stan przeglądu PM)', () => {
  const html = renderToStaticMarkup(<SetupsBlock setups={setups} priceByToken={{}} />)

  it('nagłówek tabeli ma kolumnę PRZEGLĄD obok STAN (15 kolumn, layout nietknięty)', () => {
    const ths = [...html.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map(m => m[1])
    expect(ths).toContain('STAN')
    expect(ths).toContain('PRZEGLĄD')
    expect(ths.indexOf('PRZEGLĄD')).toBe(ths.indexOf('STAN') + 1)
    // A13/A14 (07.12): tabela ma kolumny AGENT + RR / WEJŚCIE / SL / TP1 / TP2
    // (poziomy z kontraktu agenta).
    // karta t_d361a7b2 (10.12): doszła kolumna TRIGGER — trigger i limit to
    // DWA różne pola (wejście warunkowe vs wejście limit), wiec 18 kolumn.
    expect(ths.length).toBe(18)
    expect(ths).toContain('AGENT')
    expect(ths).toContain('RR')
    expect(ths).toContain('WEJŚCIE')
    expect(ths).toContain('TRIGGER')
    expect(ths).toContain('SL')
    expect(ths).toContain('TP1')
    expect(ths).toContain('TP2')
    // TRIGGER musi byc OSOBNA kolumna, nie to samo co WEJŚCIE
    expect(ths.indexOf('TRIGGER')).toBe(ths.indexOf('WEJŚCIE') + 1)
  })

  it('pending_review → DO PRZEGLĄDU, approved → UZBROJONE, brak wpisu → —', () => {
    expect(html).toContain('DO PRZEGLĄDU')
    expect(html).toContain('UZBROJONE')
    expect(html).toContain('data-review-status="pending_review"')
    expect(html).toContain('data-review-status="approved"')
    // trzeci wiersz (bez wpisu w paper_orders) nie ma badge'a, tylko kreskę
    expect((html.match(/data-testid="setup-review"/g) || []).length).toBe(3)
    expect((html.match(/data-review-status=/g) || []).length).toBe(2)
  })

  it('tooltip mówi CO PM kliknął: token, obs id, status, czas, order id', () => {
    expect(html).toMatch(/INJ 1h · obs #4022 · status: pending_review \(DO PRZEGLĄDU\)/)
    expect(html).toContain('order #38')
  })

  it('znacznik świeżości listy jest w nagłówku bloku (odświeżono + licznik zmian)', () => {
    expect(html).toContain('data-testid="setupy-fresh"')
    expect(html).toContain('odświeżono')
    expect(html).toContain('data-testid="setupy-change-count"')
    expect(html).toContain('bez zmian od ostatniego odświeżenia')
  })
})

describe('EngineMiniBlock — kropka stanu przeglądu w mini-wierszach per silnik', () => {
  it('kropka tylko dla setupów z wpisem w kolejce (kolor = status)', () => {
    const rows = [row(4022, 'INJ', 'pending_review'), row(4798, 'DASH', null)]
    const html = renderToStaticMarkup(<EngineMiniBlock engineKey="ichimoku_rsi" rows={rows} />)
    expect((html.match(/data-testid="mini-review-ichimoku_rsi-4022"/g) || []).length).toBe(1)
    expect(html).toContain('data-review-status="pending_review"')
    expect(html).not.toContain('mini-review-ichimoku_rsi-4798')
  })
})