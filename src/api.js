/**
 * API Client - pobieranie danych z wielu giełd
 * 
 * Źródła danych (sources):
 * - binance (spot + perp)
 * - bybit (spot + perp) 
 * - gate (spot)
 * - cryptocompare (spot - historical)
 * - hyperliquid (perp only)
 * 
 * Zasada aktualizacji:
 * - UPDATE sprawdza lastUpdate w metadanych
 * - Jeśli dane > 15 minut - pobiera nowe
 * - Zapisuje do bazy (nigdy nie zastępuje starych)
 */

export const API = () => 'http://' + window.location.hostname + ':54450'

/** Stałe - zamiast importu z database.js */
const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d']
const EXCHANGES = ['binance', 'bybit', 'gate', 'hyperliquid']

/** Mapowanie timeframe'ów API na interwały (w minutach) */
const INTERVALS = {
  '1m': '1m',
  '5m': '5m', 
  '15m': '15m',
  '1h': '1h',
  '4h': '4h',
  '1d': '1d',
}

/**
 * Pobierz dane z Binance
 * @param {string} symbol - Symbol (BTCUSDT)
 * @param {string} interval - Timeframe
 * @param {number} limit - Ile świec pobrać
 * @returns {Promise<number[][]>} [timestamp, open, high, low, close, volume]
 */
export async function fetchBinance(symbol, interval = '1h', limit = 100) {
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol.toUpperCase()}&interval=${interval}&limit=${limit}`
  
  try {
    const res = await fetch(url)
    if (!res.ok) return []
    
    const data = await res.json()
    
    // Binance zwraca: [openTime, open, high, low, close, volume, closeTime, ...]
    // Konwertuj do: [timestamp, open, high, low, close, volume]
    return data.map(c => [
      c[0],           // timestamp (openTime)
      parseFloat(c[1]), // open
      parseFloat(c[2]), // high
      parseFloat(c[3]), // low
      parseFloat(c[4]), // close
      parseFloat(c[5]), // volume
    ])
  } catch (e) {
    console.error('Binance fetch error:', e.message)
    return []
  }
}

/**
 * Pobierz dane z Hyperliquid API
 * @param {string} symbol - Symbol (np. BTC)
 * @param {string} interval - Timeframe
 * @param {number} limit - Ile świec
 * @returns {Promise<number[][]>}
 */
export async function fetchHyperliquid(symbol, interval = '1h', limit = 100) {
  const url = 'https://api.hyperliquid.xyz/info'
  
  try {
    // Najpierw pobierz metadane
    const metaRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' })
    })
    
    if (!metaRes.ok) return []
    
    // Pobierz historię cen (Hyperliquid używa innego formatu)
    const historyRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'candleHistory',
        coin: symbol.toUpperCase(),
        interval: interval === '1h' ? '1h' : '4h',
        startTime: Date.now() - (limit * 60 * 60 * 1000)
      })
    })
    
    if (!historyRes.ok) return []
    
    const history = await historyRes.json()
    return history.map(c => [c[0], parseFloat(c[1]), parseFloat(c[2]), parseFloat(c[3]), parseFloat(c[4]), c[5] || 0])
  } catch (e) {
    console.error('Hyperliquid fetch error:', e.message)
    return []
  }
}

/**
 * Pobierz dane z CryptoCompare API (historia)
 * @param {string} symbol - Symbol (BTC)
 * @param {string} currency - Waluta (USD)
 * @param {number} limit - Ile dni wstecz
 * @returns {Promise<number[][]>}
 */
export async function fetchCryptoCompare(symbol, currency = 'USD', limit = 365) {
  const url = `https://min-api.cryptocompare.com/data/v2/histoday?fsym=${symbol.toUpperCase()}&tsym=${currency}&limit=${limit}&allData=false`
  
  try {
    const res = await fetch(url)
    if (!res.ok) return []
    
    const json = await res.json()
    const data = json?.Data?.Data || []
    
    // CryptoCompare: [time, open, high, low, close, volume]
    return data.map(c => [
      c.time * 1000,  // convert to ms
      c.open,
      c.high,
      c.low,
      c.close,
      c.volumefrom || c.volume || 0
    ])
  } catch (e) {
    console.error('CryptoCompare fetch error:', e.message)
    return []
  }
}

/**
 * Sprawdź czy dane są świeże (> 15 min temu)
 * @param {Object} metadata - Token metadata
 * @returns {boolean} Czy potrzebują aktualizacji
 */
export function needsUpdate(metadata) {
  if (!metadata || !metadata.lastUpdate) return true
  
  const ageMs = Date.now() - metadata.lastUpdate
  const ageMinutes = ageMs / (1000 * 60)
  
  return ageMinutes > 15
}

/**
 * Pobierz dane z giełdy
 * @param {string} exchange - binance|hyperliquid|bybit|gate
 * @param {string} symbol - Symbol
 * @param {string} interval - Timeframe
 * @param {number} limit - Limit
 * @returns {Promise<number[][]>}
 */
export async function fetchData(exchange, symbol, interval = '1h', limit = 100) {
  switch (exchange) {
    case 'binance':
      return fetchBinance(symbol, interval, limit)
    case 'hyperliquid':
      return fetchHyperliquid(symbol, interval, limit)
    case 'bybit':
      // ponytail: defer until needed - HL + Binance only for now
      return []
    case 'gate':
      // ponytail: defer until needed - HL + Binance only for now
      default:
        return []
  }
}

/**
 * Pobierz wszystkie aktywne tokeny z Hyperliquid
 * @returns {Promise<string[]>} Lista symboli
 */
export async function getHyperliquidTokens() {
  const url = 'https://api.hyperliquid.xyz/info'
  
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' })
    })
    
    if (!res.ok) return []
    
    const data = await res.json()
    return (data?.assets || []).map(a => a.name)
  } catch {
    return []
  }
}

/**
 * Pobierz listę popularnych tokenów (USD pairs)
 * @returns {string[]} Lista symboli
 */
export async function getPopularTokens() {
  // Top tokens na Binance
  const topTokens = [
    'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT',
    'ADAUSDT', 'DOGEUSDT', 'AVAXUSDT', 'DOTUSDT', 'MATICUSDT',
    'LINKUSDT', 'LTCUSDT', 'UNIUSDT', 'ATOMUSDT', 'ETCUSDT',
  ]
  
  return topTokens
}