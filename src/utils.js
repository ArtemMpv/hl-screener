/**
 * Utility functions for HL Screener
 */

// Fetch merged SPOT + FUTURES metrics for a symbol
import { API_BACKEND } from './config'
export async function fetchMergedMetrics(symbol) {
  const API = () => `${API_BACKEND}`
  
  try {
    // Get both spot and perp data in parallel
    const [spotRes, perpRes] = await Promise.all([
      fetch(API() + '/data/' + symbol + '?type=spot'),
      fetch(API() + '/data/' + symbol + '?type=perp')
    ])
    
    const spot = spotRes.ok ? await spotRes.json() : null
    const perp = perpRes.ok ? await perpRes.json() : null
    
    if (!spot && !perp) return null
    
    // Get latest candle from spot
    const spotLatest = spot?.sources?.spot?.binance?.['1h']?.slice(-1)[0]
    const perpLatest = perp?.sources?.perp?.bybit?.['1h']?.slice(-1)[0] || perp?.sources?.perp?.hyperliquid?.['1h']?.slice(-1)[0]
    
    if (!spotLatest && !perpLatest) return null
    
    const currentPrice = spotLatest?.[4] || perpLatest?.[4] || 0
    const openPrice = spotLatest?.[1] || perpLatest?.[1] || currentPrice
    
    // 24h change
    const change24h = currentPrice > 0 ? ((currentPrice - openPrice) / openPrice * 100) : 0
    
    // Volume (last 24h)
    const spotVol = spot?.sources?.spot?.binance?.['1h']?.slice(-24)?.reduce((sum, c) => sum + (c[5] || 0), 0) || 0
    const perpVol = perp?.sources?.perp?.bybit?.['1h']?.slice(-24)?.reduce((sum, c) => sum + (c[5] || 0), 0) || 0
    
    return {
      symbol,
      currentPrice,
      change24h,
      spot: {
        currentPrice: spotLatest?.[4] || 0,
        openPrice: spotLatest?.[1] || 0,
        high24h: spotLatest?.[2] || 0,
        low24h: spotLatest?.[3] || 0,
        vol24h: spotVol * currentPrice
      },
      perp: {
        currentPrice: perpLatest?.[4] || 0,
        openPrice: perpLatest?.[1] || 0,
        high24h: perpLatest?.[2] || 0,
        low24h: perpLatest?.[3] || 0,
        vol24h: perpVol * currentPrice
      }
    }
  } catch (e) {
    console.error('fetchMergedMetrics error:', e)
    return null
  }
}

// Format number with K/M/B suffix
export function fmtNum(n) {
  if (!n) return '0'
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return n.toFixed(2)
}