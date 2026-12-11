import { API } from './api'

function calc24hMetrics(candles, tf) {
  if (!candles || candles.length < 2) return { change24h: 0, vol24h: 0 }
  
  // Get lookback periods
  const periods = { '15m': 96, '1h': 24, '4h': 6, '1d': 1 } // 24h worth of candles
  const period = periods[tf] || 24
  
  if (candles.length < period) return { change24h: 0, vol24h: 0 }
  
  const lastIdx = candles.length - 1
  const prevIdx = Math.max(0, lastIdx - period)
  
  const lastClose = parseFloat(candles[lastIdx][4]) // close
  const prevClose = parseFloat(candles[prevIdx][4])
  
  // Sum volume over period
  let vol24h = 0
  for (let i = prevIdx; i <= lastIdx; i++) {
    const v = parseFloat(candles[i][5] || 0) * parseFloat(candles[i][4] || 0)
    vol24h += v
  }
  
  const change24h = prevClose > 0 ? ((lastClose - prevClose) / prevClose) * 100 : 0
  
  return { change24h, vol24h }
}

function calc7dMetrics(candles, tf) {
  if (!candles || candles.length < 2) return { change7d: 0 }
  
  const periods = { '15m': 7*96, '1h': 7*24, '4h': 7*6, '1d': 7 }
  const period = periods[tf] || 7*24
  
  if (candles.length < period) return { change7d: 0 }
  
  const lastIdx = candles.length - 1
  const prevIdx = Math.max(0, lastIdx - period)
  const prevClose = parseFloat(candles[prevIdx][4])
  const lastClose = parseFloat(candles[lastIdx][4])
  
  return { change7d: prevClose > 0 ? ((lastClose - prevClose) / prevClose) * 100 : 0 }
}

function calc30dMetrics(candles, tf) {
  if (!candles || candles.length < 2) return { change30d: 0 }
  
  const periods = { '15m': 30*96, '1h': 30*24, '4h': 30*6, '1d': 30 }
  const period = periods[tf] || 30*24
  
  if (candles.length < period) return { change30d: 0 }
  
  const lastIdx = candles.length - 1
  const prevIdx = Math.max(0, lastIdx - period)
  const prevClose = parseFloat(candles[prevIdx][4])
  const lastClose = parseFloat(candles[lastIdx][4])
  
  return { change30d: prevClose > 0 ? ((lastClose - prevClose) / prevClose) * 100 : 0 }
}

export async function fetchMergedMetrics(symbol) {
  try {
    const res = await fetch(API() + '/data/' + symbol.toUpperCase())
    if (!res.ok) return { spot: null, perp: null }
    
    const data = await res.json()
    
    // Get BTC 1h data for comparison
    let btcChange1h = 0
    let btcChange7d = 0
    let btcChange30d = 0
    try {
      const btcRes = await fetch(API() + '/data/BTC')
      if (btcRes.ok) {
        const btcData = await btcRes.json()
        const btcSpot1h = btcData.sources?.spot?.binance?.['1h'] || []
        const btcSpot1d = btcData.sources?.spot?.binance?.['1d'] || []
        
        const btc1h = calc24hMetrics(btcSpot1h, '1h')
        btcChange1h = btc1h.change24h
        
        const btc7d = calc7dMetrics(btcSpot1d || btcSpot1h, '1d')
        btcChange7d = btc7d.change7d
        
        const btc30d = calc30dMetrics(btcSpot1d || btcSpot1h, '1d')
        btcChange30d = btc30d.change30d
      }
    } catch (e) { /* BTC unavailable */ }
    
    // Get binance 1h spot data for 24h metrics
    const binanceSpot1h = data.sources?.spot?.binance?.['1h'] || data.sources?.binance?.spot?.['1h'] || []
    const metrics24h = calc24hMetrics(binanceSpot1h, '1h')
    
    // Get current price
    const currentPrice = binanceSpot1h.length > 0 ? parseFloat(binanceSpot1h[binanceSpot1h.length - 1][4]) : null
    
    // Get 7d change
    const binanceSpot1d = data.sources?.spot?.binance?.['1d'] || []
    const metric7d = calc7dMetrics(binanceSpot1d || binanceSpot1h, '1d')
    
    // Get binance 1h perp data
    const binancePerp1h = data.sources?.perp?.binance_perp?.['1h'] || data.sources?.perp?.hyperliquid?.['1h'] || []
    const perpMetrics24h = calc24hMetrics(binancePerp1h, '1h')
    
    // Calculate EMA 20d of volume (Bill Hwang: yearly avg = bad for crypto)
    function calcEMA20d(candles) {
      if (!candles || candles.length < 20) return null
      const vols = candles.map(c => parseFloat(c[5] || 0) * parseFloat(c[4] || 0))
      const k = 2 / (20 + 1)
      let ema = vols.slice(0, 20).reduce((a, b) => a + b, 0) / 20
      for (let i = 20; i < vols.length; i++) {
        ema = vols[i] * k + ema * (1 - k)
      }
      return ema
    }
    
    const spotEma20d = calcEMA20d(binanceSpot1h)
    const perpEma20d = calcEMA20d(binancePerp1h)
    
    // Add metrics to spot
    const spot = {
      change24h: metrics24h.change24h,
      change7d: metric7d.change7d,
      vol24h: metrics24h.vol24h,
      currentPrice,
      yearlyAvg: spotEma20d,
      volRatio: spotEma20d > 0 ? metrics24h.vol24h / spotEma20d : null // multiplier: 3.2 = 3.2x vs EMA 20d
    }
    
    // Add metrics to perp
    const perp = {
      change24h: perpMetrics24h.change24h,
      vol24h: perpMetrics24h.vol24h,
      yearlyAvg: perpEma20d,
      volRatio: perpEma20d > 0 ? perpMetrics24h.vol24h / perpEma20d : null
    }
    
    // vs BTC calculations
    const vsBtc1h = btcChange1h !== 0 ? (metrics24h.change24h || 0) - btcChange1h : 0
    const vsBtc7d = btcChange7d !== 0 ? (metric7d.change7d || 0) - btcChange7d : 0
    
    return { spot, perp, vsBtc: vsBtc1h, vsBtc1h, vsBtc7d }
  } catch (e) {
    console.error('fetchMergedMetrics error:', e)
    return { spot: null, perp: null }
  }
}