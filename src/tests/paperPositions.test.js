/**
 * paperPositions.test.js — klocek POZYCJE na Pulpicie (karta t_b0192fc2).
 * Testujemy CZYSTE funkcje z layers.js — te same, których używa PulpitView.
 * Dane wejściowe = prawdziwe kształty z GET /api/paper/positions (SHORT tp1<entry,
 * otwarte z pnl_pct=null, exit_reason z metadanymi po „;”).
 */
import { describe, it, expect } from 'vitest'
import {
  isPositionOpen, isClosedToday, startOfDayMs, livePnlPct, pctToTp1, exitReasonLabel,
} from '../layers'

const openShort = {
  id: 3, token: 'PUMP', tf: '1h', side: 'SHORT',
  entry: 0.0026575, sl: 0.002685, tp1: 0.002577, tp2: 0.002567,
  opened_ts: 1796047200000, closed_ts: null, exit_price: null,
  exit_reason: 'OPEN:entry=v2;act=1796047200000', pnl_pct: null,
  mfe_pct: 2.878645, mae_pct: -0.169332, r_multiple: null,
}
const closedShort = {
  id: 4, token: 'XTEN', tf: '1h', side: 'SHORT',
  entry: 0.14668, sl: 0.1312, tp1: 0.1312, tp2: null,
  opened_ts: 1796047200000, closed_ts: 1796050800000, exit_price: 0.1312,
  exit_reason: 'tp1;entry=v2', pnl_pct: 10.4636, r_multiple: 1.8447,
  mfe_pct: 26.970275, mae_pct: -1.308972,
}
const openLong = {
  id: 9, token: 'LIT', tf: '1h', side: 'LONG',
  entry: 100, sl: 98, tp1: 104, tp2: 110,
  opened_ts: 1796047200000, closed_ts: null, exit_reason: 'OPEN:entry=v2',
}

describe('isPositionOpen / isClosedToday', () => {
  it('otwarta = brak closed_ts (mimo exit_reason „OPEN:…”)', () => {
    expect(isPositionOpen(openShort)).toBe(true)
    expect(isPositionOpen(closedShort)).toBe(false)
    expect(isPositionOpen(null)).toBe(false)
  })

  it('zamknięte dziś liczone od lokalnego początku dnia', () => {
    const now = new Date(2026, 10, 30, 18, 0, 0).getTime() // 30.11.2026 18:00 lokalnie
    const today = new Date(2026, 10, 30, 9, 0, 0).getTime()
    const yesterday = new Date(2026, 10, 29, 23, 30, 0).getTime()
    expect(startOfDayMs(now)).toBe(new Date(2026, 10, 30, 0, 0, 0).getTime())
    expect(isClosedToday({ closed_ts: today }, now)).toBe(true)
    expect(isClosedToday({ closed_ts: yesterday }, now)).toBe(false)
    expect(isClosedToday({ closed_ts: null }, now)).toBe(false)
    expect(isClosedToday(openShort, now)).toBe(false)
  })
})

describe('livePnlPct — PnL z żywej ceny', () => {
  it('SHORT zarabia, gdy cena spada', () => {
    // entry 0.0026575 → cena 0.002577 = TP1 → +3.03%
    expect(livePnlPct(openShort, 0.002577)).toBeCloseTo(3.030, 2)
    expect(livePnlPct(openShort, 0.0027)).toBeLessThan(0)
  })

  it('LONG zarabia, gdy cena rośnie', () => {
    expect(livePnlPct(openLong, 104)).toBeCloseTo(4, 6)
    expect(livePnlPct(openLong, 96)).toBeCloseTo(-4, 6)
  })

  it('brak/zepsuta cena lub entry → null (UI: brak danych, nie 0)', () => {
    expect(livePnlPct(openShort, null)).toBeNull()
    expect(livePnlPct(openShort, 0)).toBeNull()
    expect(livePnlPct({ ...openShort, entry: null }, 1)).toBeNull()
    expect(livePnlPct(null, 1)).toBeNull()
  })
})

describe('pctToTp1 — ile % zostało do TP1', () => {
  it('SHORT: dodatnie, gdy TP1 jeszcze przed nami', () => {
    const r = pctToTp1(openShort, 0.00262)         // cena nad TP1
    expect(r.base).toBe('price')
    expect(r.pct).toBeGreaterThan(0)               // trzeba jeszcze spaść
    expect(r.pct).toBeCloseTo(((0.00262 - 0.002577) / 0.00262) * 100, 6)
  })

  it('SHORT: ujemne, gdy cena już za TP1', () => {
    expect(pctToTp1(openShort, 0.0025).pct).toBeLessThan(0)
  })

  it('LONG: dodatnie, gdy TP1 powyżej ceny; ujemne po minięciu', () => {
    expect(pctToTp1(openLong, 100).pct).toBeCloseTo(4, 6)
    expect(pctToTp1(openLong, 106).pct).toBeLessThan(0)
  })

  it('brak ceny → baza = entry (dystans z wejścia)', () => {
    const r = pctToTp1(openShort, null)
    expect(r.base).toBe('entry')
    expect(r.pct).toBeCloseTo(((0.0026575 - 0.002577) / 0.0026575) * 100, 6)
  })

  it('brak tp1 (pozycja „rest” po TP1) → null', () => {
    expect(pctToTp1({ ...openShort, tp1: null }, 0.0026)).toBeNull()
  })
})

describe('exitReasonLabel — wynik bez metadanych', () => {
  it('„tp1;entry=v2” → „tp1”', () => {
    expect(exitReasonLabel(closedShort)).toBe('tp1')
  })
  it('otwarta pozycja nie ma wyniku', () => {
    expect(exitReasonLabel(openShort)).toBeNull()
  })
  it('pusty powód → null', () => {
    expect(exitReasonLabel({ closed_ts: 1, exit_reason: '' })).toBeNull()
  })
})
