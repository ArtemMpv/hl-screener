/**
 * paperColumn.test.js — kolumna PAPER w tabeli tokenów (karta t_046b9fdd).
 *
 * Testujemy CZYSTE funkcje z layers.js, których używa ScreenerTable:
 * grupowanie po tokenie, etykieta komórki, ranga sortowania, pola tooltipa/panelu.
 * Kształty danych = prawdziwe wiersze z GET /api/paper/positions?status=all
 * (SHORT: tp1 < entry, otwarte mają pnl_pct = null, exit_reason „OPEN:…”).
 */
import { describe, it, expect } from 'vitest'
import {
  paperTokenKey, groupPaperByToken, paperCellState, paperCellLabel,
  paperSortRank, paperDetailFields, paperTooltip, fmtPaperPct, fmtPaperPx, fmtPaperNum,
} from '../layers'

// 30.11.2026, 18:00 czasu lokalnego — punkt odniesienia dla „dziś”
const NOW = new Date(2026, 10, 30, 18, 0, 0).getTime()
const H = 3600 * 1000

const openPump = {
  id: 3, token: 'PUMP', tf: '1h', side: 'SHORT',
  entry: 0.0026575, sl: 0.002685, tp1: 0.002577, tp2: 0.002567, size_pct: 0.6667,
  opened_ts: NOW - 5 * H, closed_ts: null, exit_price: null,
  exit_reason: 'OPEN:entry=v2;act=1796047200000', pnl_pct: null,
  mfe_pct: 2.878645, mae_pct: -0.169332, r_multiple: null, hold_h: null,
}
const openXtenRest = {
  id: 2, token: 'XTEN', tf: '1h', side: 'SHORT',
  entry: 0.14668, sl: 0.14668, tp1: null, tp2: null, size_pct: 0.5,
  opened_ts: NOW - 6 * H, closed_ts: null, exit_price: null,
  exit_reason: 'OPEN:entry=v2;act=1796032800000;tp1=1', pnl_pct: null,
  mfe_pct: 26.970275, mae_pct: -1.308972, r_multiple: null, hold_h: null, leg: 'rest',
}
const closedXtenTp1 = {
  id: 4, token: 'XTEN', tf: '1h', side: 'SHORT',
  entry: 0.14668, sl: 0.1312, tp1: 0.1312, tp2: null, size_pct: 0.5,
  opened_ts: NOW - 11 * H, closed_ts: NOW - 2 * H, exit_price: 0.1312,
  exit_reason: 'tp1;entry=v2', pnl_pct: 10.4636, r_multiple: 1.8447,
  mfe_pct: 26.970275, mae_pct: -1.308972, hold_h: 1,
}
// zamknięta WCZORAJ — nie może trafić do „DZIŚ”
const closedYesterday = {
  id: 1, token: 'OLD', tf: '1h', side: 'LONG',
  entry: 10, sl: 9.8, tp1: 10.4, tp2: 11, size_pct: 1,
  opened_ts: NOW - 40 * H, closed_ts: NOW - 24 * H, exit_pct: null,
  exit_reason: 'sl', pnl_pct: -2.0, r_multiple: -1, mfe_pct: 0.5, mae_pct: -2.0, hold_h: 16,
}

const ROWS = [openPump, openXtenRest, closedXtenTp1, closedYesterday]

describe('paperTokenKey', () => {
  it('wielkie litery i bez prefiksu xyz: (join z tabelą tokenów)', () => {
    expect(paperTokenKey('xten')).toBe('XTEN')
    expect(paperTokenKey('xyz:TSLA')).toBe('TSLA')
    expect(paperTokenKey(null)).toBe('')
  })
})

describe('groupPaperByToken', () => {
  const map = groupPaperByToken(ROWS, NOW)

  it('grupuje po tokenie: 3 tokeny z pozycjami', () => {
    expect(Object.keys(map).sort()).toEqual(['OLD', 'PUMP', 'XTEN'])
  })

  it('XTEN: 1 otwarta (rest) + 1 zamknięta dziś — obie w jednym rekordzie', () => {
    expect(map.XTEN.open).toHaveLength(1)
    expect(map.XTEN.open[0].id).toBe(2)
    expect(map.XTEN.closedToday).toHaveLength(1)
    expect(map.XTEN.closedToday[0].id).toBe(4)
    expect(map.XTEN.all).toHaveLength(2)
  })

  it('primary = otwarta, gdy token ma i otwartą, i zamkniętą', () => {
    expect(map.XTEN.primary.id).toBe(2)
    expect(map.PUMP.primary.id).toBe(3)
  })

  it('zamknięta wczoraj nie jest „dziś” → token OLD bez primary', () => {
    expect(map.OLD.closedToday).toHaveLength(0)
    expect(map.OLD.primary).toBe(null)
  })

  it('puste/śmieciowe wejście nie wywala funkcji', () => {
    expect(groupPaperByToken(null, NOW)).toEqual({})
    expect(groupPaperByToken([{ token: null }], NOW)).toEqual({})
  })
})

describe('paperCellLabel / paperCellState', () => {
  const map = groupPaperByToken(ROWS, NOW)

  it('otwarta → „OPEN”', () => {
    expect(paperCellState(map.PUMP)).toBe('open')
    expect(paperCellLabel(map.PUMP)).toBe('OPEN')
  })

  it('otwarta ma priorytet nad zamkniętą dziś (XTEN → OPEN, nie DZIŚ)', () => {
    expect(paperCellLabel(map.XTEN)).toBe('OPEN')
  })

  it('zamknięta dziś → „DZIŚ +10,46%” (przecinek i znak)', () => {
    const closedOnly = groupPaperByToken([closedXtenTp1], NOW)
    expect(paperCellState(closedOnly.XTEN)).toBe('closed')
    expect(paperCellLabel(closedOnly.XTEN)).toBe('DZIŚ +10,46%')
  })

  it('brak pozycji → null (UI rysuje „—”)', () => {
    expect(paperCellState(undefined)).toBe(null)
    expect(paperCellLabel(map.OLD)).toBe(null)
  })

  it('zamknięta na minusie ma prawdziwy minus U+2212', () => {
    const map2 = groupPaperByToken([{ ...closedXtenTp1, pnl_pct: -2.5 }], NOW)
    expect(paperCellLabel(map2.XTEN)).toBe('DZIŚ −2,50%')
  })
})

describe('paperSortRank — otwarte na górze', () => {
  it('0 = otwarte, 1 = zamknięte dziś, 2 = brak', () => {
    const map = groupPaperByToken(ROWS, NOW)
    expect(paperSortRank(map.PUMP)).toBe(0)
    expect(paperSortRank(map.XTEN)).toBe(0)
    expect(paperSortRank(map.OLD)).toBe(2)
    const closedOnly = groupPaperByToken([closedXtenTp1], NOW)
    expect(paperSortRank(closedOnly.XTEN)).toBe(1)
  })

  it('sortowanie po randze stawia otwarte przed resztą', () => {
    const map = groupPaperByToken(ROWS, NOW)
    const symbols = ['OLD', 'XTEN', 'PUMP']
    const sorted = symbols.sort((a, b) => paperSortRank(map[a]) - paperSortRank(map[b]))
    expect(sorted.slice(0, 2).sort()).toEqual(['PUMP', 'XTEN'])
    expect(sorted[2]).toBe('OLD')
  })
})

describe('paperDetailFields — entry/sl/tp1/tp2/size/MFE/MAE/hold/exit', () => {
  const labels = paperDetailFields(openPump).map(f => f.label)

  it('zawiera wszystkie pola wymagane przez kartę', () => {
    for (const need of ['entry', 'sl', 'tp1', 'tp2', 'size', 'MFE', 'MAE', 'hold', 'wynik']) {
      expect(labels).toContain(need)
    }
  })

  it('otwarta: wartości z API, wynik „otwarta”, PnL „—” (pnl_pct = null)', () => {
    const f = Object.fromEntries(paperDetailFields(openPump).map(x => [x.label, x.value]))
    expect(f.entry).toBe('0.0026575')
    expect(f.sl).toBe('0.002685')
    expect(f.tp1).toBe('0.002577')
    expect(f.size).toBe('0.6667%')
    expect(f.MFE).toBe('+2,88%')
    expect(f.MAE).toBe('−0,17%')
    expect(f.wynik).toBe('otwarta')
    expect(f.PnL).toBe('—')
    expect(f.hold).toBe('—')
  })

  it('zamknięta: hold_h, exit_reason bez metadanych, R i PnL', () => {
    const f = Object.fromEntries(paperDetailFields(closedXtenTp1).map(x => [x.label, x.value]))
    expect(f.hold).toBe('1 h')
    expect(f.wynik).toBe('tp1')          // „tp1;entry=v2” → „tp1”
    expect(f.PnL).toBe('+10,46%')
    expect(f.R).toBe('1,84')
  })

  it('XTEN rest bez tp1 → „TP1 ✓ (rest)”, nie 0', () => {
    const f = Object.fromEntries(paperDetailFields(openXtenRest).map(x => [x.label, x.value]))
    expect(f.tp1).toBe('TP1 ✓ (rest)')
    expect(f.tp2).toBe('—')
  })

  it('fmtPaperNum(null) → null (brak R rysuje „—”)', () => {
    expect(fmtPaperNum(null)).toBe(null)
  })

  it('ujemne R ma prawdziwy minus U+2212 (BE −0,02, nie „-0,02”)', () => {
    const be = { ...closedXtenTp1, exit_reason: 'be', pnl_pct: -0.09, r_multiple: -0.0234 }
    const f = Object.fromEntries(paperDetailFields(be).map(x => [x.label, x.value]))
    expect(f.R).toBe('−0,02')
    expect(f.wynik).toBe('be')
  })

  it('null → pusta lista', () => {
    expect(paperDetailFields(null)).toEqual([])
  })
})

describe('paperTooltip', () => {
  it('skleja pola i dopisuje liczbę dodatkowych otwartych', () => {
    const map = groupPaperByToken([openPump, openXtenRest, { ...openXtenRest, id: 99, leg: null }], NOW)
    const tip = paperTooltip(map.XTEN)
    expect(tip).toContain('entry 0.14668')
    expect(tip).toContain('MFE +26,97%')
    expect(tip).toContain('+1 otwartych')
  })

  it('brak pozycji → wyraźna informacja', () => {
    expect(paperTooltip(undefined)).toMatch(/brak pozycji/)
  })
})

describe('formatowanie', () => {
  it('fmtPaperPct: znak + przecinek, null dla braku', () => {
    expect(fmtPaperPct(10.4636)).toBe('+10,46%')
    expect(fmtPaperPct(-1.308972)).toBe('−1,31%')
    expect(fmtPaperPct(null)).toBe(null)
  })

  it('fmtPaperPx: 2.84975 nie zaokrągla się do 2.850', () => {
    expect(fmtPaperPx(2.84975)).toBe('2.84975')
    expect(fmtPaperPx(0.0026575)).toBe('0.0026575')
    expect(fmtPaperPx(0)).toBe(null)
  })
})
