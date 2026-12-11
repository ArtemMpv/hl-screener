/**
 * sideChart.test.js — testy CZYSTEJ warstwy panelu bocznego (karta t_bc647a5f).
 *
 * Sprawdzamy to, co może zepsuć wykres po cichu:
 *  - świece dla Lightweight Charts (sekundy, rosnąco, bez duplikatów ts),
 *  - mapowanie poziomów z API na linie (Entry/Trigger, limit, SL, TP1, TP2),
 *  - brak poziomu = brak linii (ZERO wymyślonych liczb),
 *  - dystans do ceny w %.
 */
import { describe, it, expect } from 'vitest'
import {
  toChartCandles, toChartVolumes, buildLevelLines, toChartMarkers, distPct, fmtPx,
  localRr, geometryOk, clampLevel, fmtRr,
} from '../components/SideChartPanel'

// data.json: [ts(ms), o, h, l, c, v, forming]
const CANDLES = [
  [1764561600000, 100, 105, 99, 104, 12.5, 0],
  [1764565200000, 104, 108, 103, 107, 9.1, 0],
  [1764568800000, 107, 107, 101, 102, 20.0, 0],
]

describe('toChartCandles', () => {
  it('zamienia ms na sekundy i zachowuje OHLC', () => {
    const out = toChartCandles(CANDLES)
    expect(out).toHaveLength(3)
    expect(out[0]).toEqual({ time: 1764561600, open: 100, high: 105, low: 99, close: 104 })
  })

  it('sortuje rosnąco po czasie (LWC wymaga asc)', () => {
    const out = toChartCandles([CANDLES[2], CANDLES[0], CANDLES[1]])
    expect(out.map(c => c.time)).toEqual([1764561600, 1764565200, 1764568800])
  })

  it('deduplikuje ts — zostaje OSTATNI wpis (kolektor dopisuje bar)', () => {
    const out = toChartCandles([...CANDLES, [1764568800000, 107, 120, 100, 119, 33, 0]])
    expect(out).toHaveLength(3)
    expect(out[2].close).toBe(119)
  })

  it('odrzuca śmieci: krótkie wiersze, ceny <= 0, NaN', () => {
    const out = toChartCandles([
      [1764561600000, 1, 2, 3],            // za krótki
      [1764561600000, 0, 5, 0, 4, 1],      // open/low <= 0
      [1764561600000, 'x', 5, 1, 4, 1],    // open nie-liczba
      null,
      [1764561600000, 10, 11, 9, 10.5, 2],
    ])
    expect(out).toHaveLength(1)
    expect(out[0].close).toBe(10.5)
  })

  it('obsługuje brak danych bez wybuchu', () => {
    expect(toChartCandles(null)).toEqual([])
    expect(toChartCandles([])).toEqual([])
  })

  it('wolumen: kolor wg świecy (zielona/czerwona)', () => {
    const v = toChartVolumes(CANDLES)
    expect(v).toHaveLength(3)
    expect(v[0].value).toBe(12.5)
    expect(v[0].color).toContain('63,185,80')     // close 104 > open 100
    expect(v[2].color).toContain('248,81,73')     // close 102 < open 107
  })
})

describe('buildLevelLines', () => {
  const payload = {
    price_now: 104,
    levels: { entry_trigger: 105.5, entry_limit: 104.2, entry: 104.2, sl: 99.5, tp1: 112, tp2: 120, tp: 112 },
    targets: [{ price: 112, rr: 1.5 }, { price: 120, rr: 3 }],
  }

  it('daje komplet linii w kolejności entry → limit → SL → TP1 → TP2', () => {
    const lines = buildLevelLines(payload)
    expect(lines.map(l => l.key)).toEqual(['entry', 'entry_limit', 'sl', 'tp1', 'tp2'])
    expect(lines.map(l => l.value)).toEqual([105.5, 104.2, 99.5, 112, 120])
  })

  it('entry = trigger z API (nie liczy własnego)', () => {
    const lines = buildLevelLines({ levels: { entry_trigger: 105.5, entry: 1 } })
    expect(lines[0].value).toBe(105.5)
  })

  it('brak poziomu = brak linii (żadnych wymyślonych wartości)', () => {
    const lines = buildLevelLines({ levels: { sl: 99.5 } })
    expect(lines.map(l => l.key)).toEqual(['sl'])
  })

  it('SL bierze invalidation, gdy nie ma sl', () => {
    const lines = buildLevelLines({ levels: { invalidation: 97 } })
    expect(lines).toHaveLength(1)
    expect(lines[0].key).toBe('sl')
    expect(lines[0].value).toBe(97)
  })

  it('TP z targets[], gdy API nie podało tp1/tp2', () => {
    const lines = buildLevelLines({ targets: [{ price: 110 }, { price: 118 }] })
    expect(lines.map(l => l.key)).toEqual(['tp1', 'tp2'])
    expect(lines.map(l => l.value)).toEqual([110, 118])
  })

  it('ta sama cena dwóch poziomów = JEDNA linia (np. entry == trigger)', () => {
    const lines = buildLevelLines({ levels: { entry_trigger: 104, entry: 104, sl: 99 } })
    expect(lines.map(l => l.key)).toEqual(['entry', 'sl'])
  })

  it('payload bez levels/targets = pusta lista (nie wybucha)', () => {
    expect(buildLevelLines(null)).toEqual([])
    expect(buildLevelLines({})).toEqual([])
  })
})

describe('toChartMarkers', () => {
  const candles = toChartCandles(CANDLES)

  it('mapuje obserwację i dotknięcie triggera na markery LWC', () => {
    const m = toChartMarkers([
      { ts: 1764561600000, type: 'observation' },
      { ts: 1764565200000, type: 'trigger_touch' },
    ], candles)
    expect(m).toHaveLength(2)
    expect(m[0]).toMatchObject({ time: 1764561600, position: 'belowBar', shape: 'circle' })
    expect(m[1]).toMatchObject({ time: 1764565200, position: 'aboveBar' })
  })

  it('ts poza zakresem świec jest przycinany do krawędzi', () => {
    const m = toChartMarkers([{ ts: 1, type: 'observation' }], candles)
    expect(m[0].time).toBe(1764561600)
  })

  it('brak świec lub markerów = pusta lista', () => {
    expect(toChartMarkers([{ ts: 1, type: 'observation' }], [])).toEqual([])
    expect(toChartMarkers(null, candles)).toEqual([])
  })
})

describe('distPct / fmtPx', () => {
  it('dystans poziomu do ceny w %', () => {
    expect(distPct(110, 100)).toBeCloseTo(10, 9)
    expect(distPct(90, 100)).toBeCloseTo(-10, 9)
  })

  it('brak ceny lub poziomu = null (UI pokaże "brak danych")', () => {
    expect(distPct(null, 100)).toBeNull()
    expect(distPct(100, 0)).toBeNull()
    expect(distPct(100, null)).toBeNull()
  })

  it('fmtPx nie gubi precyzji małych cen', () => {
    expect(fmtPx(2.84975)).toBe('2.84975')
    expect(fmtPx(0.0001234567)).toBe('0.0001235')
    expect(fmtPx(0)).toBeNull()
  })
})

/* ── korekta PM: R:R na żywo + walidacja geometrii (drag na wykresie) ── */

describe('localRr (R:R na żywo przy przeciąganiu linii)', () => {
  it('LONG: (tp-entry)/(entry-sl)', () => {
    expect(localRr('LONG', 100, 95, 115)).toBeCloseTo(3, 9)     // 15/5
    expect(localRr('LONG', 100, 90, 130)).toBeCloseTo(3, 9)     // 30/10
  })

  it('SHORT: |tp-entry|/|entry-sl|', () => {
    expect(localRr('SHORT', 100, 105, 90)).toBeCloseTo(2, 9)    // 10/5
  })

  it('geometria odwrócona = null (nie zmyślamy R:R)', () => {
    expect(localRr('LONG', 100, 105, 90)).toBeNull()            // SL nad wejściem dla LONG
    expect(localRr('SHORT', 100, 95, 110)).toBeNull()
    expect(localRr('LONG', 100, 100, 120)).toBeNull()           // zerowe ryzyko
  })

  it('braki w danych = null', () => {
    expect(localRr('LONG', 100, null, 120)).toBeNull()
    expect(localRr('LONG', 100, 95, undefined)).toBeNull()
    expect(localRr(null, 100, 95, 120)).toBeCloseTo(4, 9)       // brak kierunku = traktuj jak LONG
  })

  it('fmtRr: 2 miejsca, przecinek PL, null dla śmieci', () => {
    expect(fmtRr(3.6543)).toBe('3,65')
    expect(fmtRr(0)).toBeNull()
    expect(fmtRr(null)).toBeNull()
  })
})

describe('geometryOk (bramka zapisu korekty)', () => {
  it('LONG poprawny: sl < entry < tp1 <= tp2', () => {
    expect(geometryOk('LONG', 100, 95, 110, 120)).toBe(true)
    expect(geometryOk('LONG', 100, 95, 110, 110)).toBe(true)     // TP1 == TP2 dozwolone
  })

  it('LONG: SL nad wejściem / TP pod wejściem / odwrócona drabinka = false', () => {
    expect(geometryOk('LONG', 100, 101, 110, 120)).toBe(false)
    expect(geometryOk('LONG', 100, 95, 99, 120)).toBe(false)
    expect(geometryOk('LONG', 100, 95, 120, 110)).toBe(false)    // TP2 bliżej niż TP1
  })

  it('SHORT poprawny: tp2 <= tp1 < entry < sl', () => {
    expect(geometryOk('SHORT', 100, 105, 90, 80)).toBe(true)
    expect(geometryOk('SHORT', 100, 105, 90, 95)).toBe(false)    // TP2 dalej niż TP1 = odwrócona drabinka
  })

  it('bez entry/sl nie oceniamy (null) — UI nie blokuje zapisu na ślepo', () => {
    expect(geometryOk('LONG', null, 95, 110)).toBeNull()
    expect(geometryOk('LONG', 100, 0, 110)).toBeNull()
  })
})

/* ── klampowanie przeciąganej linii (żeby korekta zawsze była zapisywalna) ── */

describe('clampLevel (drag nie może zepsuć geometrii)', () => {
  const LONG = { entry: 100, sl: 95, tp1: 110, tp2: 120 }
  const SHORT = { entry: 100, sl: 105, tp1: 90, tp2: 80 }

  it('LONG: SL nie przejdzie nad wejście', () => {
    expect(clampLevel('sl', 101, LONG, 'LONG')).toBeLessThan(100)
    expect(clampLevel('sl', 90, LONG, 'LONG')).toBeCloseTo(90, 6)      // w dół bez limitu
  })

  it('SHORT: SL nie przejdzie pod wejście', () => {
    expect(clampLevel('sl', 99, SHORT, 'SHORT')).toBeGreaterThan(100)
    expect(clampLevel('sl', 130, SHORT, 'SHORT')).toBeCloseTo(130, 6)
  })

  it('TP1 nie przejdzie na złą stronę wejścia ani za TP2', () => {
    expect(clampLevel('tp1', 95, LONG, 'LONG')).toBeGreaterThan(100)   // nie pod wejście
    expect(clampLevel('tp1', 130, LONG, 'LONG')).toBeLessThanOrEqual(120) // nie za TP2
    expect(clampLevel('tp1', 105, LONG, 'LONG')).toBeCloseTo(105, 6)   // w widełkach bez zmian
  })

  it('TP2 trzyma drabinkę (TP2 dalej niż TP1)', () => {
    expect(clampLevel('tp2', 105, LONG, 'LONG')).toBeCloseTo(110, 6)   // za blisko wejścia
    expect(clampLevel('tp2', 140, LONG, 'LONG')).toBeCloseTo(140, 6)   // dalej = OK
    expect(clampLevel('tp2', 95, SHORT, 'SHORT')).toBeCloseTo(90, 6)   // SHORT: TP2 nie bliżej niż TP1
    expect(clampLevel('tp2', 70, SHORT, 'SHORT')).toBeCloseTo(70, 6)   // dalej = OK
  })

  it('entry zostaje między SL a TP1', () => {
    const v = clampLevel('entry', 130, LONG, 'LONG')
    expect(v).toBeLessThan(110)
    const w = clampLevel('entry', 90, LONG, 'LONG')
    expect(w).toBeGreaterThan(95)
  })

  it('śmieci => null (UI nie przesuwa linii w kosmos)', () => {
    expect(clampLevel('sl', null, LONG, 'LONG')).toBeNull()
    expect(clampLevel('sl', -5, LONG, 'LONG')).toBeNull()
    expect(clampLevel('sl', 'abc', LONG, 'LONG')).toBeNull()
  })

  it('po klampowaniu geometria jest ZAWSZE poprawna', () => {
    for (const dir of ['LONG', 'SHORT']) {
      const base = dir === 'LONG' ? { ...LONG } : { ...SHORT }
      for (const key of ['entry', 'sl', 'tp1', 'tp2']) {
        for (const raw of [1, 50, 99, 100, 101, 200]) {
          const next = { ...base, [key]: clampLevel(key, raw, base, dir) }
          if (key === 'entry') next.entry_trigger = next.entry
          expect(geometryOk(dir, next.entry, next.sl, next.tp1, next.tp2)).toBe(true)
        }
      }
    }
  })
})
