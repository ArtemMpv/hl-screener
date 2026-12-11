// CCXT Multi-Exchange Data Fetcher for HL Screener
import ccxt from 'ccxt'

// Mapowanie symboli HL na CCXT symbole
export const SYMBOL_MAP = {
  'BTC': 'BTC/USDT:USDT',
  'ETH': 'ETH/USDT:USDT',
  'SOL': 'SOL/USDT:USDT',
  'ARB': 'ARB/USDT:USDT',
  'AVAX': 'AVAX/USDT:USDT', 
  'OP': 'OP/USDT:USDT',
  'NEAR': 'NEAR/USDT:USDT',
  'INJ': 'INJ/USDT:USDT',
  'LDO': 'LDO/USDT:USDT',
  'APT': 'APT/USDT:USDT',
  'MATIC': 'MATIC/USDT:USDT',
  'ATOM': 'ATOM/USDT:USDT',
  'FIL': 'FIL/USDT:USDT',
  'LINK': 'LINK/USDT:USDT',
  'UNI': 'UNI/USDT:USDT',
  'XRP': 'XRP/USDT:USDT',
  'ADA': 'ADA/USDT:USDT',
  'DOGE': 'DOGE/USDT:USDT',
  'DOT': 'DOT/USDT:USDT',
}

// Single exchange instances (reuse for rate limiting)
const binanceSpot = new ccxt.binance({
  enableRateLimit: true,
  options: { defaultType: 'spot' }
})

const okxSpot = new ccxt.okx({
  enableRateLimit: true,
  options: { defaultType: 'spot' }
})

const bybitSpot = new ccxt.bybit({
  enableRateLimit: true,
  options: { defaultType: 'spot' }
})

const gateSpot = new ccxt.gate({
  enableRateLimit: true,
  options: { defaultType: 'spot' }
})

const bybit = new ccxt.bybit({
  enableRateLimit: true,
  options: { defaultType: 'swap', defaultSettleCurrency: 'USDT' }
})

const okx = new ccxt.okx({
  enableRateLimit: true,
  options: { defaultType: 'swap', defaultSettleCurrency: 'USDT' }
})

const binanceFutures = new ccxt.binance({
  enableRateLimit: true,
  options: { defaultType: 'swap', defaultSettleCurrency: 'USDT' }
})

const bitget = new ccxt.bitget({
  enableRateLimit: true,
  options: { defaultType: 'swap', defaultSettleCurrency: 'USDT' }
})

const gate = new ccxt.gate({
  enableRateLimit: true,
  options: { defaultType: 'swap', defaultSettleCurrency: 'USDT' }
})

/**
 * Pobierz ticker (price, volume) z wielu giełd równolegle
 */
export async function fetchCrossExchangeTicker(symbol) {
  const ccxtSymbol = SYMBOL_MAP[symbol] || `${symbol}/USDT:USDT`
  const result = { symbol, timestamp: Date.now(), sources: {} }
  
  const [bnSpot, okxSpotT, bySpot, gtSpot, bybitT, okxT, bnFutT, bitgetT, gateT] = await Promise.allSettled([
    binanceSpot.fetchTicker(ccxtSymbol),
    okxSpot.fetchTicker(ccxtSymbol),
    bybitSpot.fetchTicker(ccxtSymbol),
    gateSpot.fetchTicker(ccxtSymbol),
    bybit.fetchTicker(ccxtSymbol),
    okx.fetchTicker(ccxtSymbol),
    binanceFutures.fetchTicker(ccxtSymbol),
    bitget.fetchTicker(ccxtSymbol),
    gate.fetchTicker(ccxtSymbol),
  ])
  
  if (bnSpot.status === 'fulfilled') result.sources.binance_spot = { price: bnSpot.value.last, volume: bnSpot.value.quoteVolume }
  if (okxSpotT.status === 'fulfilled') result.sources.okx_spot = { price: okxSpotT.value.last, volume: okxSpotT.value.quoteVolume }
  if (bySpot.status === 'fulfilled') result.sources.bybit_spot = { price: bySpot.value.last, volume: bySpot.value.quoteVolume }
  if (gtSpot.status === 'fulfilled') result.sources.gate_spot = { price: gtSpot.value.last, volume: gtSpot.value.quoteVolume }
  if (bybitT.status === 'fulfilled') result.sources.bybit = { price: bybitT.value.last, volume: bybitT.value.quoteVolume }
  if (okxT.status === 'fulfilled') result.sources.okx = { price: okxT.value.last, volume: okxT.value.quoteVolume }
  if (bnFutT.status === 'fulfilled') result.sources.binance_perp = { price: bnFutT.value.last, volume: bnFutT.value.quoteVolume }
  if (bitgetT.status === 'fulfilled') result.sources.bitget = { price: bitgetT.value.last, volume: bitgetT.value.quoteVolume }
  if (gateT.status === 'fulfilled') result.sources.gate = { price: gateT.value.last, volume: gateT.value.quoteVolume }
  
  return result
}

/**
 * Pobierz OHLCV z wielu giełd
 */
export async function fetchCrossExchangeOHLCV(symbol, timeframe = '1h', limit = 100) {
  const ccxtSymbol = SYMBOL_MAP[symbol] || `${symbol}/USDT:USDT`
  const tfMap = { '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d' }
  const tf = tfMap[timeframe] || '1h'
  const result = { symbol, timeframe, sources: {} }
  
  const mapOHLCV = (data) => data.map(c => ({ time: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] }))
  
  const [bybitOHLCV, okxOHLCV, binanceOHLCV, bitgetOHLCV] = await Promise.allSettled([
    bybit.fetchOHLCV(ccxtSymbol, tf, null, limit),
    okx.fetchOHLCV(ccxtSymbol, tf, null, limit),
    binanceFutures.fetchOHLCV(ccxtSymbol, tf, null, limit),
    bitget.fetchOHLCV(ccxtSymbol, tf, null, limit),
  ])
  
  if (bybitOHLCV.status === 'fulfilled') result.sources.bybit = mapOHLCV(bybitOHLCV.value)
  if (okxOHLCV.status === 'fulfilled') result.sources.okx = mapOHLCV(okxOHLCV.value)
  if (binanceOHLCV.status === 'fulfilled') result.sources.binance_perp = mapOHLCV(binanceOHLCV.value)
  if (bitgetOHLCV.status === 'fulfilled') result.sources.bitget = mapOHLCV(bitgetOHLCV.value)
  
  return result
}

export default {
  SYMBOL_MAP,
  fetchCrossExchangeTicker,
  fetchCrossExchangeOHLCV,
}