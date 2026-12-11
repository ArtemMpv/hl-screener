import { describe, it, expect } from 'vitest'
import {
  TIMEFRAMES,
  EXCHANGES,
  MAX_DAYS,
  getDataPath,
  getMetadataPath,
} from '../database.js'

describe('database.js - constants', () => {
  it('should have all timeframes', () => {
    expect(TIMEFRAMES).toContain('1m')
    expect(TIMEFRAMES).toContain('5m')
    expect(TIMEFRAMES).toContain('15m')
    expect(TIMEFRAMES).toContain('1h')
    expect(TIMEFRAMES).toContain('4h')
    expect(TIMEFRAMES).toContain('1d')
  })

  it('should have all exchanges', () => {
    expect(EXCHANGES).toContain('binance')
    expect(EXCHANGES).toContain('bybit')
    expect(EXCHANGES).toContain('gate')
    expect(EXCHANGES).toContain('hyperliquid')
  })

  it('should have reasonable MAX_DAYS', () => {
    expect(MAX_DAYS['1m']).toBe(7)
    expect(MAX_DAYS['1h']).toBe(365)
    expect(MAX_DAYS['1d']).toBe(1825)
  })
})

describe('database.js - getDataPath', () => {
  it('should generate correct path structure', () => {
    const p = getDataPath('BTC', 'binance', 'spot', '1h')
    
    expect(p).toContain('BTC')
    expect(p).toContain('binance_spot')
    expect(p).toContain('1h')
    expect(p).toContain('data.json')
  })

  it('should normalize token to uppercase', () => {
    const p = getDataPath('eth', 'binance', 'spot', '1d')
    expect(p).toContain('ETH')
  })
})

describe('database.js - getMetadataPath', () => {
  it('should return metadata.json path', () => {
    const p = getMetadataPath('BTC')
    expect(p).toContain('metadata.json')
  })
})