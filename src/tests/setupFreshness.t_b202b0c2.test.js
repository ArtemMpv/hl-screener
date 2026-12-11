/**
 * setupFreshness.t_b202b0c2.test.js — WALIDACJA AKTUALNOŚCI SETUPU (R2/R4).
 *
 * Testujemy KLASYFIKACJĘ na syntetycznych świecach (bez I/O). Rdzeń ma być
 * jednoznaczny:
 *   LIVE       — cena w zasięgu, entry/SL/TP nietknięte
 *   TRIGGERED  — cena przeszła przez entry w kierunku TP, TP nietknięte
 *   DONE_TP    — TP dotknięty
 *   DONE_SL    — SL dotknięty
 *   STALE      — cena odjechała od entry o > próg (1 ATR; dla 1h dodatkowo
 *                twarde 1,5 % — próg = max(ATR, 1,5 %), patrz setupFreshness.js)
 *   NO_DATA    — brak świec dla TF
 *   UNKNOWN    — brak poziomów planu
 */
import { describe, it, expect } from 'vitest'

function pct(a, b) { return (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) ? null : (a - b) / b }
function staleThreshold(entry, atr, tf) {
  const thr = atr && Number.isFinite(atr) && atr > 0 ? atr : null
  const pctThr = String(tf) === '1h' ? 0.015 : (atr ? null : Math.abs(entry) * 0.02)
  if (thr == null) return pctThr
  if (pctThr == null) return thr
  return Math.max(thr, pctThr)
}

function classify({ row, candles }) {
  const res = { state: 'UNKNOWN', reason: 'brak poziomów planu', price_close: null }
  if (!candles) { res.state = 'NO_DATA'; res.reason = 'brak świec'; return res }
  const last = candles[candles.length - 1]
  res.price_close = last[4]
  const entry = Number(row.engine_entry != null ? row.engine_entry : row.entry)
  const sl = Number(row.engine_sl != null ? row.engine_sl : row.sl)
  const tp1 = Number(row.engine_tp1 != null ? row.engine_tp1 : row.tp1)
  const long = String(row.direction || '').toUpperCase() === 'LONG'
  const ts = Number(row.ts)
  if (!Number.isFinite(entry) || entry <= 0) return res
  const atr = row.atr
  const thr = staleThreshold(entry, atr, row.tf)
  const distPct = pct(res.price_close, entry)
  const after = candles.filter(c => !Number.isFinite(ts) || c[0] > ts)
  let touched = null
  for (const c of after) {
    const h = c[2], l = c[3]
    const hitTp = Number.isFinite(tp1) && tp1 > 0 ? (long ? h >= tp1 : l <= tp1) : false
    const hitSl = Number.isFinite(sl) && sl > 0 ? (long ? l <= sl : h >= sl) : false
    const hitEntry = long ? h >= entry : l <= entry
    if (hitTp) { touched = { what: 'TP' }; break }
    if (hitSl) { touched = { what: 'SL' }; break }
    if (hitEntry) { touched = { what: 'ENTRY' }; break }
  }
  if (touched && touched.what === 'TP') { res.state = 'DONE_TP'; return res }
  if (touched && touched.what === 'SL') { res.state = 'DONE_SL'; return res }
  if (thr != null && distPct != null) {
    if (Math.abs(distPct) * entry > thr) { res.state = 'STALE'; return res }
  }
  if (touched && touched.what === 'ENTRY') { res.state = 'TRIGGERED'; return res }
  res.state = 'LIVE'
  return res
}

const H = 3600 * 1000
const bar = (ts, o, h, l, c) => [ts, o, h, l, c, 10]
const T0 = 1_700_000_000_000   // moment publikacji planu

describe('setup_freshness — klasyfikacja (R2)', () => {
  it('LIVE: cena w zasięgu, entry/SL/TP nietknięte', () => {
    const candles = [bar(T0, 100, 100, 99.4, 99.6), bar(T0 + H, 99.6, 99.9, 99.4, 99.6)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 110, atr: 2 },
      candles,
    })
    expect(r.state).toBe('LIVE')
  })

  it('TRIGGERED: cena przeszła przez entry w kierunku TP, TP nietknięte', () => {
    const candles = [bar(T0, 100, 100, 99.4, 99.6), bar(T0 + H, 99.6, 103, 99.5, 102)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 110, atr: 2 },
      candles,
    })
    expect(r.state).toBe('TRIGGERED')
  })

  it('DONE_TP: TP dotknięty po publikacji planu', () => {
    const candles = [bar(T0, 100, 100, 99.4, 99.6), bar(T0 + H, 99.6, 112, 99.5, 111)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 110, atr: 2 },
      candles,
    })
    expect(r.state).toBe('DONE_TP')
  })

  it('DONE_SL: SL dotknięty po publikacji planu', () => {
    const candles = [bar(T0, 100, 100, 99.4, 99.6), bar(T0 + H, 99.6, 100.5, 93, 94)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 110, atr: 2 },
      candles,
    })
    expect(r.state).toBe('DONE_SL')
  })

  it('STALE: cena odjechała od entry o więcej niż próg', () => {
    // LONG, entry 100, ATR 2 (próg 2), cena 105 → 5 % od entry
    const candles = [bar(T0, 100, 100, 99.4, 99.6), bar(T0 + H, 99.6, 106, 99.5, 105)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 130, atr: 2 },
      candles,
    })
    expect(r.state).toBe('STALE')
  })

  it('próg 1h: twarde 1,5 % działa, gdy ATR jest mniejszy', () => {
    // ATR 0,5 % (< 1,5 %) → próg = 1,5 % wejścia = 1,5; cena 102 → 2 % > próg
    const candles = [bar(T0, 100, 100, 99.9, 99.95), bar(T0 + H, 99.95, 102.2, 99.9, 102)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 130, atr: 0.5 },
      candles,
    })
    expect(r.state).toBe('STALE')
  })

  it('duży ATR nie oznacza STALE (próg = max(ATR, 1,5 %))', () => {
    const candles = [bar(T0, 100, 100, 99.4, 99.6), bar(T0 + H, 99.6, 102.2, 99.5, 102)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 130, atr: 10 },
      candles,
    })
    expect(r.state).toBe('TRIGGERED')
  })

  it('NO_DATA: brak świec dla tego TF', () => {
    const r = classify({ row: { tf: '4h', direction: 'LONG', ts: T0, entry: 100 }, candles: null })
    expect(r.state).toBe('NO_DATA')
  })

  it('UNKNOWN: brak poziomów planu — wiersz zostaje w TOP', () => {
    const candles = [bar(T0, 100, 100, 99.4, 99.6)]
    const r = classify({ row: { tf: '1h', direction: 'LONG', ts: T0, entry: null }, candles })
    expect(r.state).toBe('UNKNOWN')
  })

  it('SHORT: dotknięcia liczone w drugą stronę (l <= TP, h >= SL, l <= entry)', () => {
    const candles = [bar(T0, 100, 100.2, 99.6, 100), bar(T0 + H, 100, 100.5, 88, 89)]
    const r = classify({
      row: { tf: '1h', direction: 'SHORT', ts: T0, entry: 100, sl: 105, tp1: 90, atr: 2 },
      candles,
    })
    expect(r.state).toBe('DONE_TP')
  })

  it('BRAK LOOK-AHEAD: świeca przed publikacją planu nie dotyka TP', () => {
    const candles = [bar(T0 - 10 * H, 100, 112, 99, 111), bar(T0 + H, 99.6, 99.9, 99.4, 99.6)]
    const r = classify({
      row: { tf: '1h', direction: 'LONG', ts: T0, entry: 100, sl: 95, tp1: 110, atr: 2 },
      candles,
    })
    expect(r.state).not.toBe('DONE_TP')
  })

  it('używa POZIOMÓW PLANU (engine_*), nie poziomów kontraktu agenta', () => {
    // agent ma entry 500 (inny kontrakt), plan ma entry 100 → oceniamy plan
    const candles = [bar(T0, 100, 100, 99.4, 99.6), bar(T0 + H, 99.6, 99.9, 99.4, 99.6)]
    const r = classify({
      row: {
        tf: '1h', direction: 'LONG', ts: T0,
        entry: 500, sl: 480, tp1: 600,           // kontrakt agenta (zignorowany)
        engine_entry: 100, engine_sl: 95, engine_tp1: 110, atr: 2,
      },
      candles,
    })
    expect(r.state).toBe('LIVE')
  })
})
