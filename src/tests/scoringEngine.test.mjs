import { describe, it, expect } from 'vitest'
import {
  DEFAULT_SCORING_CONFIG,
  SCORING_PRESETS,
  calcTFScoreWithConfig,
  aggregateAllVariantsWithConfig,
  evaluateToken,
} from '../scoringEngine.js'

describe('scoringEngine unit tests', () => {
  it('should have valid default config and presets', () => {
    expect(DEFAULT_SCORING_CONFIG).toBeDefined()
    expect(DEFAULT_SCORING_CONFIG.indicators.bb).toBe(1.0)
    expect(DEFAULT_SCORING_CONFIG.indicators.rsi).toBe(1.0)
    expect(SCORING_PRESETS.momentum).toBeDefined()
    expect(SCORING_PRESETS.reversal).toBeDefined()
  })

  it('should calculate TF score correctly with mock indicators', () => {
    const mockInd = {
      bbUpper: 105,
      bbMiddle: 100,
      bbLower: 95,
      bbWidth: 10,
      rsi7: 25,
      rsi14: 28,
      rsi21: 30,
      rsi28: 32,
      rsiMomentum: 2,
      sma21: 98,
      sma50: 96,
      sma200: 90,
      vwap: 99,
      currentVolume: 2000,
      avgVolume: 1000,
    }

    const res = calcTFScoreWithConfig(mockInd, 96, 'BTC', '1h', DEFAULT_SCORING_CONFIG)
    expect(res).toBeDefined()
    expect(typeof res.total).toBe('number')
    expect(typeof res.buy).toBe('number')
    expect(typeof res.sell).toBe('number')
    expect(res.details.length).toBeGreaterThan(0)
  })

  it('should respect custom weight changes (e.g. disabling BB by setting to 0)', () => {
    const mockInd = {
      bbUpper: 105,
      bbMiddle: 100,
      bbLower: 95,
      bbWidth: 10,
      rsi7: 25,
      rsi14: 28,
    }

    const customConfig = {
      ...DEFAULT_SCORING_CONFIG,
      indicators: {
        ...DEFAULT_SCORING_CONFIG.indicators,
        bb: 0.0,
      },
    }

    const res = calcTFScoreWithConfig(mockInd, 94, 'BTC', '1h', customConfig)
    const bbDetails = res.details.filter(d => d.indicator === 'BB')
    expect(bbDetails.length).toBe(0)
  })

  it('should evaluate token with Scalp and Swing signals', () => {
    const allIndicators = {
      _raw: {
        '15m': { rsi7: 20, rsi14: 22, bbUpper: 110, bbLower: 90, bbMiddle: 100 },
        '1h': { rsi7: 25, rsi14: 28, bbUpper: 110, bbLower: 90, bbMiddle: 100 },
        '3h': { rsi7: 30, rsi14: 32, bbUpper: 110, bbLower: 90, bbMiddle: 100 },
        '1d': { rsi7: 35, rsi14: 38, bbUpper: 110, bbLower: 90, bbMiddle: 100 },
      },
    }

    const evalRes = evaluateToken(allIndicators, 'BTC', 92, DEFAULT_SCORING_CONFIG)
    expect(evalRes.symbol).toBe('BTC')
    expect(typeof evalRes.scalpScore).toBe('number')
    expect(typeof evalRes.swingScore).toBe('number')
    expect(evalRes.signals).toBeDefined()
  })
})
