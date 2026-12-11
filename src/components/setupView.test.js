/**
 * setupView.test.js — testy czystych funkcji widoku setupu (karta t_62ec8d6b).
 *
 * Sprawdzają to, co widok LICZY sam: statystykę historii setupów i podsumowanie
 * płynności. Reszta (bloki, wykres, formularz PM) to dane wyłącznie z API,
 * weryfikowane na żywej instancji.
 */
import { describe, it, expect } from 'vitest'
import { historyStats, distPctTo, nearestPivots, liqSummary } from './SetupView'

const row = (id, outcome, outcome_r, extra = {}) => ({
  id, token: 'TRB', tf: '1h', direction: 'SHORT', ts: 1000 + id, outcome, outcome_r, ...extra,
})

describe('historyStats', () => {
  it('liczy tylko wiersze tego tokenu i wyklucza bieżący setup', () => {
    const rows = [
      row(1, 'tp', 2.0),
      row(2, 'sl', -1.0),
      row(3, null, null),                       // otwarty
      row(4, 'tp', 2.0, { token: 'GRAM' }),     // inny token
    ]
    const s = historyStats(rows, { token: 'TRB', excludeId: 1 })
    expect(s.n).toBe(2)
    expect(s.resolved).toBe(1)
    expect(s.open).toBe(1)
    expect(s.tp).toBe(0)
    expect(s.sl).toBe(1)
    expect(s.wr).toBe(0)
    expect(s.sumR).toBe(-1)
  })

  it('WR = tp / rozliczone, suma R tylko z wierszy z outcome_r', () => {
    const rows = [row(1, 'tp', 2), row(2, 'tp', 3), row(3, 'sl', -1), row(4, 'wygasla_ttl', null)]
    const s = historyStats(rows, { token: 'TRB' })
    expect(s.resolved).toBe(4)
    expect(s.tp).toBe(2)
    expect(s.wygasla_ttl).toBe(1)
    expect(s.wr).toBeCloseTo(0.5, 6)
    expect(s.sumR).toBe(4)
    expect(s.avgR).toBeCloseTo(4 / 3, 6)
    expect(s.last.map(r => r.id)).toEqual([4, 3, 2, 1])   // najnowsze pierwsze
  })

  it('filtr trójki (tf + kierunek) działa, a brak danych daje null (nie zero)', () => {
    const rows = [row(1, 'tp', 2), row(2, 'tp', 2, { tf: '15m' }), row(3, 'tp', 2, { direction: 'LONG' })]
    const s = historyStats(rows, { token: 'TRB', tf: '15m', direction: 'SHORT' })
    expect(s.n).toBe(1)
    expect(historyStats([], { token: 'X' }).wr).toBeNull()
    expect(historyStats([], { token: 'X' }).sumR).toBeNull()
  })
})

describe('distPctTo / nearestPivots', () => {
  it('znak odległości: poziom nad ceną = dodatni', () => {
    expect(distPctTo(110, 100)).toBeCloseTo(10, 6)
    expect(distPctTo(90, 100)).toBeCloseTo(-10, 6)
    expect(distPctTo(null, 100)).toBeNull()
    expect(distPctTo(100, 0)).toBeNull()
  })

  it('bierze najbliższe pivoty po |dist_atr_tf| i toleruje brak danych', () => {
    const pivots = [
      { price: 1, dist_atr_tf: -3 },
      { price: 2, dist_atr_tf: 0.2 },
      { price: 3, dist_atr_tf: -1 },
    ]
    expect(nearestPivots(pivots, 2).map(p => p.price)).toEqual([2, 3])
    expect(nearestPivots(null)).toEqual([])
  })
})

describe('liqSummary', () => {
  const entry = {
    price: 100,
    atr14_1d: 5,
    profiles: { VP_30D: { VPOC: 99, VAH: 110, VAL: 90, n_candles: 30 } },
    poi: [
      { price: 120, dist_atr_1d: 4, strength: 2 },
      { price: 101, dist_atr_1d: 0.2, strength: 4 },
    ],
    naked_pocs: [{ price: 80, age_days: 9, vol: 1 }, { price: 105, age_days: 30, vol: 2 }],
  }

  it('liczy dystanse do VPOC/VAH/VAL i flagę value area', () => {
    const s = liqSummary(entry, 100)
    expect(s.windows).toHaveLength(1)
    expect(s.windows[0].dVPOC).toBeCloseTo(-1, 6)
    expect(s.windows[0].dVAH).toBeCloseTo(10, 6)
    expect(s.windows[0].inValueArea).toBe(true)
  })

  it('sortuje POI po |dist_atr_1d| i naked POC po odległości od ceny', () => {
    const s = liqSummary(entry, 100)
    expect(s.poi[0].price).toBe(101)
    expect(s.naked[0].price).toBe(105)
  })

  it('brak wpisu płynności => null (nie zmyślamy zer)', () => {
    expect(liqSummary(null, 100)).toBeNull()
  })
})
