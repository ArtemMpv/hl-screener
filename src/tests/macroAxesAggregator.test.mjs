import { describe, it, expect } from 'vitest'
import { aggregateMarketAxes } from '../utils/macroAxesAggregator.js'

describe('aggregateMarketAxes', () => {
  it('calculates mean axes and regime counts correctly', () => {
    const sampleTokens = [
      { symbol: 'BTC', axes: { trend: 50, extremity: -80, flow: 20 } },
      { symbol: 'ETH', axes: { trend: -30, extremity: -76, flow: -10 } },
      { symbol: 'SOL', axes: { trend: 60, extremity: 20, flow: 55 } },
      { symbol: 'DOGE', axes: { trend: -10, extremity: 10, flow: 0 } }
    ]

    const res = aggregateMarketAxes(sampleTokens)
    expect(res.count).toBe(4)
    expect(res.avgTrend).toBe(17.5)
    expect(res.avgExtremity).toBe(-31.5)
    expect(res.avgFlow).toBe(16.25)
    expect(res.lilBenOversoldCount).toBe(2) // BTC i ETH <= -75
    expect(res.momentumCount).toBe(2)       // BTC i SOL >= 40
    expect(res.breakoutCount).toBe(1)       // SOL >= 50
  })

  it('handles empty or missing axes safely', () => {
    const res = aggregateMarketAxes([])
    expect(res.count).toBe(0)
    expect(res.avgTrend).toBe(0)
    expect(res.avgExtremity).toBe(0)
    expect(res.lilBenOversoldCount).toBe(0)
  })
})
