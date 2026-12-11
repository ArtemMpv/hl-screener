/**
 * setupFreshnessReal.t_b202b0c2.test.js — REALNY moduł backend/setupFreshness.js
 * na fixture świec z dysku (karta t_b202b0c2).
 *
 * Uwaga: moduł czyta DATA_DIR przy imporcie, więc fixture musi powstać PRZED
 * dynamic import (zmienna środowiskowa ustawiona w beforeAll).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const H = 3600 * 1000
const T0 = 1_700_000_000_000
let TMP = ''
let mod = null

function writeCandles(token, tf, rows) {
  const dir = path.join(TMP, token, 'perp', 'hyperliquid', tf)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(rows))
}

beforeAll(async () => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'setupfresh-'))
  process.env.OBS_DATA_DIR = TMP
  // SOL 1h: 40 świec bazowych (do ATR) + 2 po publikacji planu
  const base = []
  for (let i = 0; i < 40; i++) {
    const ts = T0 - (40 - i) * H
    base.push([ts, 100, 101, 99, 100, 10, 0])
  }
  writeCandles('SOL', '1h', [
    ...base,
    [T0, 100, 100.2, 99.6, 99.8, 10, 0],       // zamknięta w chwili publikacji
    [T0 + H, 99.8, 99.9, 99.4, 99.6, 10, 0],   // po publikacji — cena w zasięgu
  ])
  // SOL 1h z TP dotkniętym
  writeCandles('TPT', '1h', [
    ...base,
    [T0, 100, 100.2, 99.6, 99.8, 10, 0],
    [T0 + H, 99.8, 112, 99.5, 111, 10, 0],
  ])
  // SOL 1h — forming bar na końcu (formująca się świeca NIE liczy się)
  writeCandles('FRM', '1h', [
    ...base,
    [T0, 100, 100.2, 99.6, 99.8, 10, 0],
    [T0 + H, 99.8, 99.9, 99.4, 99.6, 10, 0],   // ostatnia ZAMKNIĘTA
    [T0 + 2 * H, 99.6, 200, 1, 199, 10, 1],    // forming → odrzucona
  ])
  mod = await import('../../backend/setupFreshness.js')
})

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
})

const row = (over = {}) => ({
  id: 1, token: 'SOL', tf: '1h', direction: 'LONG', ts: T0,
  entry: 100, sl: 95, tp1: 110, atr: 2, ...over,
})

describe('setupFreshness.js — realny moduł na fixture (R2/R4)', () => {
  it('LIVE: cena w zasięgu, entry nietknięte', () => {
    const r = mod.evaluateSetupFreshness(row())
    expect(r.state).toBe('LIVE')
    expect(r.price_source).toBe('close_1h')
    expect(r.price_close).toBeCloseTo(99.6, 6)
  })

  it('DONE_TP: TP dotknięty po publikacji planu', () => {
    const r = mod.evaluateSetupFreshness(row({ token: 'TPT' }))
    expect(r.state).toBe('DONE_TP')
  })

  it('NO_DATA: brak pliku świec dla TF', () => {
    const r = mod.evaluateSetupFreshness(row({ token: 'BRAK', tf: '4h' }))
    expect(r.state).toBe('NO_DATA')
  })

  it('forming bar jest odrzucona — cena bierze się z ostatniej ZAMKNIĘTEJ świecy', () => {
    const r = mod.evaluateSetupFreshness(row({ token: 'FRM' }))
    // forming close = 199, ale zamknięta = 99.6
    expect(r.price_close).toBeCloseTo(99.6, 6)
    expect(r.state).not.toBe('DONE_TP')
  })

  it('price_source: „live_forming" gdy cena planu odbiega > 0,5 % od close', () => {
    const r = mod.evaluateSetupFreshness(row({ market_price: 120 }))
    expect(r.price_source).toBe('live_forming')
    expect(Math.abs(r.plan_price_dev_pct)).toBeGreaterThan(0.005)
  })

  it('FRESH_EXCLUDED_FROM_TOP obejmuje DONE_TP/DONE_SL/STALE/NO_DATA', () => {
    expect(mod.FRESH_EXCLUDED_FROM_TOP).toEqual(['DONE_TP', 'DONE_SL', 'STALE', 'NO_DATA'])
  })

  it('annotateSetupFreshness dopina stan do każdego wiersza', () => {
    const rows = [row(), row({ token: 'TPT' }), row({ token: 'BRAK', tf: '4h' })]
    mod.annotateSetupFreshness(rows)
    expect(rows.map(r => r.setup_freshness.state)).toEqual(['LIVE', 'DONE_TP', 'NO_DATA'])
  })
})
