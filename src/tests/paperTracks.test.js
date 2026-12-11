/**
 * paperTracks.test.js — DWIE ŚCIEŻKI paper tradingu (karta t_c718addd).
 *
 * Testujemy CZYSTE funkcje z `layers.js`, których używa DecisionsView:
 * filtrowanie po ścieżce, etykiety, porównanie statystyk (auto vs
 * artem_reviewed), poziomów do zatwierdzenia i RR z poziomów.
 * Kształty wejściowe = prawdziwe odpowiedzi API:
 *   GET /api/paper/positions?track=…   → rows[].track, by_track.tracks[]
 *   GET /api/v1/paper/stats            → tracks[], delta liczona w UI
 *   GET /api/v1/paper/review           → orders[].plan / .review_levels
 */
import { describe, it, expect } from 'vitest'
import {
  PAPER_TRACKS, PAPER_ORDER_STATUS_LABEL, paperTrackOf, paperTrackLabel,
  paperTrackShort, filterByTrack, paperTrackComparison, reviewLevels,
  rrFromLevels,
} from '../layers'

const autoRow = { id: 1, token: 'ETH', side: 'LONG', track: 'auto', closed_ts: null }
const revRow = { id: 2, token: 'SOL', side: 'SHORT', track: 'artem_reviewed', closed_ts: null }
const legacyRow = { id: 3, token: 'BTC', side: 'LONG', closed_ts: 1 }   // sprzed migracji
const agentRow = { id: 4, token: 'GRASS', side: 'SHORT', track: 'agent', closed_ts: null }

describe('etykiety i przypisanie ścieżki', () => {
  it('rozpoznaje dwie ścieżki i traktuje brak kolumny jako auto', () => {
    expect(PAPER_TRACKS).toEqual(['auto', 'artem_reviewed', 'agent'])
    expect(paperTrackOf(autoRow)).toBe('auto')
    expect(paperTrackOf(revRow)).toBe('artem_reviewed')
    expect(paperTrackOf(legacyRow)).toBe('auto')
    expect(paperTrackOf({ track: 'ARTEM_REVIEWED' })).toBe('artem_reviewed')
    expect(paperTrackOf({ track: 'cokolwiek' })).toBe('auto')
    expect(paperTrackOf(null)).toBe('auto')
  })

  it('etykiety są czytelne i rozróżnialne', () => {
    expect(paperTrackLabel('auto')).toContain('baseline')
    expect(paperTrackLabel('artem_reviewed')).toContain('post-only')
    expect(paperTrackShort('artem_reviewed')).toBe('PM')
    // A19: tor `agent` — agent LLM jako autor zlecenia (paper)
    expect(paperTrackOf({ track: 'agent' })).toBe('agent')
    expect(paperTrackOf({ track: 'AGENT' })).toBe('agent')
    expect(paperTrackLabel('agent')).toContain('agent')
    expect(paperTrackShort('agent')).toBe('AGENT')
    expect(paperTrackShort(undefined)).toBe('AUTO')
  })

  it('każdy status zlecenia ma polską etykietę', () => {
    for (const st of ['pending_review', 'approved', 'pending_fill', 'filled',
      'rejected', 'cancelled', 'expired']) {
      expect(PAPER_ORDER_STATUS_LABEL[st], st).toBeTruthy()
    }
  })
})

describe('filtr listy pozycji', () => {
  const rows = [autoRow, revRow, legacyRow, agentRow]

  it('filtruje po ścieżce, a brak/„all" zwraca wszystko', () => {
    expect(filterByTrack(rows, 'auto').map(r => r.id)).toEqual([1, 3])
    expect(filterByTrack(rows, 'artem_reviewed').map(r => r.id)).toEqual([2])
    expect(filterByTrack(rows, 'agent').map(r => r.id)).toEqual([4])
    expect(filterByTrack(rows, 'all')).toHaveLength(4)
    expect(filterByTrack(rows, undefined)).toHaveLength(4)
    expect(filterByTrack(null, 'auto')).toEqual([])
  })
})

describe('porównanie ścieżek (auto vs artem_reviewed)', () => {
  // Kształt 1:1 z /api/v1/paper/stats → `tracks[]`
  const stats = {
    track: 'all',
    tracks: [
      { track: 'auto', open: 2, closed: 4, win_rate: 50, avg_r: 0.8,
        pnl_sum_pct: 3.5, pf: 1.6, avg_hold_h: 12.5,
        fees_sum_pct: 0.36, funding_sum_pct: 0.04 },
      { track: 'artem_reviewed', open: 1, closed: 3, win_rate: 66.67,
        avg_r: 1.4, pnl_sum_pct: 7.25, pf: 2.4, avg_hold_h: 20,
        fees_sum_pct: 0.27, funding_sum_pct: 0.03 },
    ],
    orders: { pending_review: 2, filled: 1, rejected: 1 },
    review_queue_enabled: true,
  }

  it('zwraca dwa wiersze i delty (PM − auto)', () => {
    const c = paperTrackComparison(stats)
    expect(c.rows.map(r => r.track)).toEqual(['auto', 'artem_reviewed'])
    expect(c.rows[1].win_rate).toBeCloseTo(66.67, 2)
    expect(c.delta.win_rate).toBeCloseTo(16.67, 2)
    expect(c.delta.avg_r).toBeCloseTo(0.6, 4)
    expect(c.delta.pnl_sum_pct).toBeCloseTo(3.75, 4)
    expect(c.delta.closed).toBe(-1)
    expect(c.orders.pending_review).toBe(2)
    expect(c.review_queue_enabled).toBe(true)
  })

  it('zero to nie „brak": ścieżka bez pozycji ma liczby zerowe, nie null', () => {
    const c = paperTrackComparison({
      tracks: [{ track: 'auto', open: 0, closed: 0, win_rate: null,
        avg_r: null, pnl_sum_pct: 0, pf: null }],
    })
    expect(c.rows).toHaveLength(2)
    const rev = c.rows.find(r => r.track === 'artem_reviewed')
    expect(rev.closed).toBe(0)
    expect(rev.pnl_sum_pct).toBe(0)
    expect(rev.win_rate).toBeNull()
    // delta z niepoliczalną metryką = null (nie zmyślone 0)
    expect(c.delta.win_rate).toBeNull()
    expect(c.delta.pnl_sum_pct).toBe(0)
  })

  it('brak bloku tracks nie wywala UI', () => {
    const c = paperTrackComparison({})
    expect(c.rows).toHaveLength(2)
    expect(c.rows.every(r => r.closed === 0)).toBe(true)
    expect(c.review_queue_enabled).toBe(true)
  })
})

describe('poziomy do zatwierdzenia i RR', () => {
  const order = {
    id: 7, side: 'LONG', entry: null, sl: null, tp1: null, tp2: null,
    plan: { entry: 100, sl: 97, tp1: 106, tp2: 110 },
    review_levels: { entry: 99, sl: 96, tp1: null, tp2: null },
  }

  it('korekta PM (review_levels) wygrywa nad planem, pole po polu', () => {
    expect(reviewLevels(order)).toEqual({ entry: 99, sl: 96, tp1: 106, tp2: 110 })
  })

  it('zatwierdzone w zleceniu wygrywa nad planem, gdy brak korekty', () => {
    expect(reviewLevels({
      ...order, review_levels: {}, entry: 98, sl: 95,
    })).toEqual({ entry: 98, sl: 95, tp1: 106, tp2: 110 })
  })

  it('brak poziomów = null, nie zmyślona liczba', () => {
    expect(reviewLevels({})).toEqual({ entry: null, sl: null, tp1: null, tp2: null })
    expect(reviewLevels(null)).toEqual({ entry: null, sl: null, tp1: null, tp2: null })
  })

  it('RR liczy się z TP1, a bez TP1 z TP2', () => {
    expect(rrFromLevels('LONG', { entry: 100, sl: 97, tp1: 106 })).toBeCloseTo(2, 6)
    expect(rrFromLevels('LONG', { entry: 100, sl: 97, tp1: null, tp2: 110 })).toBeCloseTo(10 / 3, 6)
    expect(rrFromLevels('SHORT', { entry: 50, sl: 52, tp1: 45 })).toBeCloseTo(2.5, 6)
  })

  it('geometria po złej stronie = null (nie da się zatwierdzić „na siłę")', () => {
    expect(rrFromLevels('LONG', { entry: 100, sl: 103, tp1: 106 })).toBeNull()
    expect(rrFromLevels('LONG', { entry: 100, sl: 97, tp1: 95 })).toBeNull()
    expect(rrFromLevels('SHORT', { entry: 50, sl: 48, tp1: 45 })).toBeNull()
    expect(rrFromLevels('LONG', { entry: null, sl: 97, tp1: 106 })).toBeNull()
    expect(rrFromLevels('LONG', { entry: 100, sl: 100, tp1: 106 })).toBeNull()
  })
})
