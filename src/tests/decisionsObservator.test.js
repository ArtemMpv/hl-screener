/**
 * decisionsObservator.test.js — zakładka „Decyzje" = executor obserwatora (karta t_7475affc).
 *
 * Testujemy CZYSTE funkcje z layers.js, których używa DecisionsView:
 *  • podział wierszy paper_positions na otwarte/zamknięte,
 *  • podsumowanie „Zamknięte" (n, win_rate, sum PnL, avg R) liczone WYŁĄCZNIE
 *    z paper_positions — nigdy z paper_dbs (archiwum silników),
 *  • listę silników archiwum z /api/v1/paper/stats,
 *  • etykietę odnogi (leg).
 * Kształty danych = prawdziwe wiersze GET /api/paper/positions?status=all
 * (SHORT: tp1 < entry; otwarte mają pnl_pct = null i exit_reason „OPEN:…”;
 *  „rest" po TP1 ma tp1_ts ustawione).
 *
 * Dodatkowo strażnik źródła: komponent MUSI startować z silnikiem 'observator'.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  paperOpenRows, paperClosedRows, paperClosedSummary, archiveEnginesFromStats, paperLegLabel,
  paperSumsFromStats,
} from '../layers'

/* ── prawdziwe wiersze paper_positions (30.11.2026) ── */
const openPons = {
  id: 6, obs_id: 3246, token: 'PONS', tf: '1h', side: 'SHORT',
  entry: 0.11989, sl: 0.12343, tp1: 0.11336, tp2: 0.1023045, size_pct: 0.4,
  opened_ts: 1796054400000, closed_ts: null, exit_price: null,
  exit_reason: 'OPEN:entry=v2;act=1796050800000', pnl_pct: null,
  mfe_pct: 3.594962, mae_pct: -1.084327, r_multiple: null, hold_h: null, leg: 'entry',
}
const openXtenRest = {
  id: 2, obs_id: 3255, token: 'XTEN', tf: '1h', side: 'SHORT',
  entry: 0.14668, sl: 0.14668, tp1: null, tp2: null, size_pct: 0.5,
  opened_ts: 1796040000000, closed_ts: null, exit_price: null,
  exit_reason: 'OPEN:entry=v2;act=1796032800000;tp1=1', pnl_pct: null,
  mfe_pct: 26.970275, mae_pct: -1.308972, r_multiple: null, hold_h: null, leg: 'rest',
}
const closedXtenTp1 = {
  id: 4, obs_id: 3264, token: 'XTEN', tf: '1h', side: 'SHORT',
  entry: 0.14668, sl: 0.1312, tp1: 0.1312, tp2: null, size_pct: 0.5,
  opened_ts: 1796047200000, closed_ts: 1796050800000, exit_price: 0.1312,
  exit_reason: 'tp1;entry=v2', pnl_pct: 10.4636, r_multiple: 1.8447,
  mfe_pct: 26.970275, mae_pct: -1.308972, hold_h: 1, leg: 'tp1',
}
const closedMantaBe = {
  id: 7, obs_id: 3266, token: 'MANTA', tf: '1h', side: 'LONG',
  entry: 0.03453, sl: 0.0335, tp1: 0.0357, tp2: 0.0369, size_pct: 0.5,
  opened_ts: 1796030000000, closed_ts: 1796050000000, exit_price: 0.03453,
  exit_reason: 'be;entry=v2', pnl_pct: -0.18, r_multiple: -0.15,
  mfe_pct: 1.2, mae_pct: -0.9, hold_h: 5, leg: 'rest',
}

/* ── prawdziwy /api/v1/paper/stats (paper_dbs = ARCHIWUM, nie obserwator) ── */
const stats = {
  open: 4, closed: 2, win_rate: 50, pf: 116.2622, avg_r: 0.9144, avg_hold_h: 0.5,
  total_rows: 6, pnl_sum_pct: 10.3736,
  paper_dbs: {
    dbs: [
      { db: 'forward_3h/v3h.sqlite', col: 'net_pct', closed: 9, pnl_sum_pct: -6.2346 },
      { db: 'forward_lilben/lb.sqlite', col: 'net_pct', closed: 28, pnl_sum_pct: 28.2091 },
      { db: 'forward_v31/v31.sqlite', col: 'net_pct', closed: 1133, pnl_sum_pct: -116.1709 },
      { db: 'forward_v32/v32.sqlite', col: 'net_pct', closed: 170, pnl_sum_pct: 36.5418 },
      { db: 'forward_v33/v33.sqlite', col: 'net_pct', closed: 89, pnl_sum_pct: 72.338 },
    ],
    closed: 1429, sum_pnl_pct: 14.6834,
  },
  sum_pnl_pct: 14.6834,
}

describe('paper_positions — podział otwarte / zamknięte', () => {
  const rows = [openPons, openXtenRest, closedXtenTp1, closedMantaBe]

  it('otwarte = brak closed_ts (także „rest" po TP1, który nadal żyje)', () => {
    expect(paperOpenRows(rows).map(r => r.token)).toEqual(['PONS', 'XTEN'])
  })

  it('zamknięte = closed_ts != null', () => {
    expect(paperClosedRows(rows).map(r => r.id)).toEqual([4, 7])
  })

  it('nie wywala się na null/nie-array', () => {
    expect(paperOpenRows(null)).toEqual([])
    expect(paperClosedRows(undefined)).toEqual([])
  })
})

describe('podsumowanie „Zamknięte" — liczone z paper_positions', () => {
  const rows = [openPons, openXtenRest, closedXtenTp1, closedMantaBe]

  it('n, win_rate, sum PnL, avg R z wierszy zamkniętych (otwarte pomijane)', () => {
    const s = paperClosedSummary(rows)
    expect(s.n).toBe(2)
    expect(s.wins).toBe(1)                       // XTEN +10,4636% wygrywa, MANTA −0,18% nie
    expect(s.winRate).toBeCloseTo(50, 10)
    expect(s.sumPnl).toBeCloseTo(10.4636 - 0.18, 10)
    expect(s.avgR).toBeCloseTo((1.8447 - 0.15) / 2, 10)
  })

  it('NIE bierze nic z paper_dbs (archiwum: 1429 zamkniętych / +14,68%)', () => {
    const s = paperClosedSummary(rows)
    expect(s.n).toBe(2)
    expect(s.n).not.toBe(stats.paper_dbs.closed)
    expect(s.sumPnl).not.toBeCloseTo(stats.paper_dbs.sum_pnl_pct, 2)
  })

  it('brak zamkniętych → null (UI rysuje „—"), nigdy 0', () => {
    const s = paperClosedSummary([openPons, openXtenRest])
    expect(s).toEqual({ n: 0, wins: 0, winRate: null, sumPnl: null, avgR: null })
  })

  it('wiersz bez pnl_pct przy zamknięciu nie psuje sumy ani R', () => {
    const broken = { ...closedXtenTp1, pnl_pct: null, r_multiple: null }
    const s = paperClosedSummary([broken, closedMantaBe])
    expect(s.n).toBe(2)
    expect(s.sumPnl).toBeCloseTo(-0.18, 10)
    expect(s.avgR).toBeCloseTo(-0.15, 10)
    expect(s.winRate).toBe(0)   // żaden zamknięty wiersz nie ma pnl > 0 (XTEN bez pnl, MANTA −0,18)
  })

  it('avg R = null, gdy żaden zamknięty wiersz nie ma r_multiple', () => {
    const s = paperClosedSummary([{ ...closedMantaBe, r_multiple: null }])
    expect(s.avgR).toBeNull()
    expect(s.sumPnl).toBeCloseTo(-0.18, 10)
  })
})

describe('archiwum silników z /api/v1/paper/stats', () => {
  it('mapuje paper_dbs.dbs → silniki, sortuje po liczbie zamkniętych', () => {
    const a = archiveEnginesFromStats(stats)
    expect(a.map(x => x.engine)).toEqual(['v31', 'v32', 'v33', 'lilben', '3h'])
    const lil = a.find(x => x.engine === 'lilben')
    expect(lil.closed).toBe(28)
    expect(lil.pnlSumPct).toBeCloseTo(28.2091, 4)
    expect(lil.db).toBe('forward_lilben/lb.sqlite')
  })

  it('brak paper_dbs → pusta lista (widok obserwatora działa dalej)', () => {
    expect(archiveEnginesFromStats(null)).toEqual([])
    expect(archiveEnginesFromStats({})).toEqual([])
    expect(archiveEnginesFromStats({ paper_dbs: { dbs: null } })).toEqual([])
  })
})

describe('leg pozycji na karcie', () => {
  it('entry / tp1 / rest / tp2 z czytelnym opisem', () => {
    expect(paperLegLabel(openPons)).toBe('entry')
    expect(paperLegLabel(closedXtenTp1)).toBe('tp1')
    expect(paperLegLabel(openXtenRest)).toBe('rest (po TP1)')
    expect(paperLegLabel({ leg: 'tp2' })).toBe('tp2')
    expect(paperLegLabel(null)).toBe('entry')
  })
})

describe('strażnik źródła w komponencie', () => {
  it('DecisionsView startuje z silnikiem obserwatora i czyta paper_positions', () => {
    const p = fileURLToPath(new URL('../components/DecisionsView.jsx', import.meta.url))
    const code = readFileSync(p, 'utf8')
    expect(code).toMatch(/useState\(SRC_OBS\)/)                       // domyślny filtr = obserwator
    expect(code).toMatch(/\/api\/paper\/positions\?status=all/)        // źródło pozycji
    expect(code).toMatch(/Pozycje obserwatora \(paper\)/)              // nagłówek z żywego UI
    expect(code).not.toMatch(/engine=lilben/)                          // brak domyślnego lilbena
    expect(code).toMatch(/paperClosedSummary/)                         // sumy z paper_positions
  })
})

/* Karta t_84b77d4f — trzy NAZWANE sumy paper tradingu.
 * Regresja, którą ten blok blokuje: na wierzchu dashboardu stało `sum_pnl_pct`
 * = suma po WSZYSTKICH bazach silników (+14,68 %), podczas gdy żywy tor paper
 * miał −17,21 %. Znak wyniku brał się z archiwum, nie z toru. */
describe('sumy paper tradingu: żywy tor vs archiwum silników (t_84b77d4f)', () => {
  const st = {
    closed: 37, pnl_sum_pct: -18.7075, track: 'all',
    live_track_pnl_pct: -18.7075,
    live_track: { label: 'zywy tor paper (auto + artem_reviewed)', closed: 37 },
    historical_engines_pnl_pct: 28.2091,
    sum_pnl_pct_all_engines_historical: 14.6834,
    historical_engines: { label: 'suma po wszystkich silnikach, w tym archiwalnych', closed: 1429, dead_engines: ['3h', 'v31', 'v32', 'v33'] },
    pnl_definitions: { live_track_pnl_pct: 'zywy tor paper' },
    paper_dbs: { closed: 1429, sum_pnl_pct_all_engines_historical: 14.6834, historical_engines_pnl_pct: 28.2091, dbs: [] },
  }

  it('żywy tor bierze live_track_pnl_pct, NIE archiwalnej sumy', () => {
    const s = paperSumsFromStats(st)
    expect(s.livePnlPct).toBeCloseTo(-18.7075, 10)
    expect(s.livePnlPct).not.toBeCloseTo(14.6834, 2)
    expect(s.liveClosed).toBe(37)
  })

  it('trzy sumy są rozdzielone i każda ma etykietę', () => {
    const s = paperSumsFromStats(st)
    expect(s.historicalPnlPct).toBeCloseTo(28.2091, 10)
    expect(s.allEnginesHistoricalPnlPct).toBeCloseTo(14.6834, 10)
    expect(s.historicalLabel).toContain('wszystkich silnikach')
    expect(s.deadEngines).toEqual(['3h', 'v31', 'v32', 'v33'])
  })

  it('stary backend bez live_track_pnl_pct → fallback na pnl_sum_pct (executor)', () => {
    const s = paperSumsFromStats({ track: 'all', pnl_sum_pct: -18.7075, paper_dbs: {} })
    expect(s.livePnlPct).toBeCloseTo(-18.7075, 10)
  })

  it('pole sum_pnl_pct (suma po bazach silników) NIGDY nie trafia na wierzch', () => {
    const s = paperSumsFromStats({ sum_pnl_pct: 14.6834, track: 'all', paper_dbs: { sum_pnl_pct: 14.6834 } })
    expect(s.livePnlPct).toBeNull()
  })

  it('brak stats → same null-e, bez wyjątku', () => {
    const s = paperSumsFromStats(undefined)
    expect(s.livePnlPct).toBeNull()
    expect(s.historicalPnlPct).toBeNull()
    expect(s.allEnginesHistoricalPnlPct).toBeNull()
    expect(s.deadEngines).toEqual([])
  })
})
