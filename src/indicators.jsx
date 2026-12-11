/**
 * Technical Indicators dla HL Screener
 * Używa biblioteki technicalindicators (npm)
 * 
 * npm: technicalindicators
 * repo: github.com/anandanand84/technicalindicators
 */

import * as TI from 'technicalindicators'

/**
 * Calculate OBV with divergence detection
 * @param {number[]} closes
 * @param {number[]} volumes
 * @returns {Object} OBV value and divergence signal
 */
function calculateOBV(closes, volumes) {
  const result = TI.OBV.calculate({ close: closes, volume: volumes })
  if (result.length === 0) return { value: null, divergence: null }
  
  const obv = result[result.length - 1]
  
  // Divergence detection: compare last 20 candles
  const lookback = Math.min(20, result.length - 1)
  const recentOBV = result.slice(-lookback)
  const recentPrice = closes.slice(-lookback)
  
  // Simple linear regression to detect direction
  const obvSlope = recentOBV[recentOBV.length - 1] - recentOBV[0]
  const priceSlope = recentPrice[recentPrice.length - 1] - recentPrice[0]
  
  let divergence = null
  if (obvSlope > 0 && priceSlope < 0) {
    divergence = 'BULLISH'  // OBV up, price down = bullish divergence
  } else if (obvSlope < 0 && priceSlope > 0) {
    divergence = 'BEARISH'  // OBV down, price up = bearish divergence
  }
  
  return { value: obv.toFixed(0), divergence }
}

/**
 * Calculate ADL (Accumulation/Distribution Line)
 * @param {number[]} highs
 * @param {lows} lows
 * @param {number[]} closes
 * @param {number[]} volumes
 * @returns {Object} ADL value and divergence signal
 */
function calculateADL(highs, lows, closes, volumes) {
  // ADL = (((close - low) - (high - close)) / (high - low)) * volume + previous ADL
  const adl = []
  let prevADL = 0
  
  for (let i = 0; i < closes.length; i++) {
    const h = highs[i]
    const l = lows[i]
    const c = closes[i]
    const v = volumes[i]
    
    if (h === l || !h || !l) {
      adl.push(prevADL)
      continue
    }
    
    const moneyFlowMultiplier = ((c - l) - (h - c)) / (h - l)
    const moneyFlowVolume = moneyFlowMultiplier * v
    const currADL = prevADL + moneyFlowVolume
    adl.push(currADL)
    prevADL = currADL
  }
  
  if (adl.length === 0) return { value: null, divergence: null }
  
  const adlValue = adl[adl.length - 1]
  
  // Divergence detection
  const lookback = Math.min(20, adl.length - 1)
  const recentADL = adl.slice(-lookback)
  const recentPrice = closes.slice(-lookback)
  
  const adlSlope = recentADL[recentADL.length - 1] - recentADL[0]
  const priceSlope = recentPrice[recentPrice.length - 1] - recentPrice[0]
  
  let divergence = null
  if (adlSlope > 0 && priceSlope < 0) {
    divergence = 'BULLISH'
  } else if (adlSlope < 0 && priceSlope > 0) {
    divergence = 'BEARISH'
  }
  
  return { value: adlValue.toFixed(0), divergence }
}

/**
 * Calculate Force Index
 * @param {number[]} closes
 * @param {number[]} volumes
 * @returns {Object} Force Index value and divergence signal
 */
function calculateForceIndex(closes, volumes) {
  // Force Index = (close - close_prev) * volume
  const force = []
  
  for (let i = 1; i < closes.length; i++) {
    const priceChange = closes[i] - closes[i - 1]
    const volume = volumes[i]
    force.push(priceChange * volume)
  }
  
  // EMA of force index (period 13)
  const forceValues = force.length > 0 ? force : [0]
  const period = 13
  const emaForce = []
  let multiplier = 2 / (period + 1)
  
  if (forceValues.length > 0) {
    let sum = 0
    for (let i = 0; i < period && i < forceValues.length; i++) {
      sum += forceValues[i]
    }
    let avg = sum / Math.min(period, forceValues.length)
    
    for (let i = 0; i < forceValues.length; i++) {
      if (i < period - 1) {
        // Use SMA for first values
        let s = 0
        for (let j = 0; j <= i; j++) s += forceValues[j]
        emaForce.push(s / (i + 1))
      } else {
        avg = (forceValues[i] - avg) * multiplier + avg
        emaForce.push(avg)
      }
    }
  }
  
  if (emaForce.length === 0) return { value: null, divergence: null }
  
  const forceValue = emaForce[emaForce.length - 1]
  
  // Divergence detection
  const lookback = Math.min(20, emaForce.length - 1, closes.length - 1)
  if (lookback < 5) return { value: forceValue.toFixed(2), divergence: null }
  
  const recentForce = emaForce.slice(-lookback)
  const recentPrice = closes.slice(-lookback)
  
  const forceSlope = recentForce[recentForce.length - 1] - recentForce[0]
  const priceSlope = recentPrice[recentPrice.length - 1] - recentPrice[0]
  
  let divergence = null
  if (forceSlope > 0 && priceSlope < 0) {
    divergence = 'BULLISH'
  } else if (forceSlope < 0 && priceSlope > 0) {
    divergence = 'BEARISH'
  }
  
  return { value: forceValue.toFixed(2), divergence }
}

/**
 * Calculate all indicators from OHLCV data
 * @param {number[][]} candles - [timestamp, open, high, low, close, volume]
 * @returns {Object} All calculated indicators
 */
export function calculateIndicators(candles) {
  if (!candles || candles.length < 26) {
    return getEmptyIndicators()
  }

  const closes = candles.map(c => parseFloat(c[4]))
  const highs = candles.map(c => parseFloat(c[2]))
  const lows = candles.map(c => parseFloat(c[3]))
  const volumes = candles.map(c => parseFloat(c[5]))

  try {
    return {
      // Price data
      price: closes[closes.length - 1],
      priceChange: ((closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2] * 100).toFixed(2),
      
      // Moving Averages
      sma20: SMA(closes, 20),
      sma50: SMA(closes, 50),
      sma200: SMA(closes, 200),
      ema9: EMA(closes, 9),
      ema21: EMA(closes, 21),
      ema50: EMA(closes, 50),
      
      // Trend signals
      trend: getTrendSignal(closes),
      trendFast: getTrendFastSignal(closes),
      
      // Momentum
      rsi: RSI(closes, 14),
      stoch: Stochastic(highs, lows, closes, 14, 3),
      stochRSI: StochRSI(closes, 14, 3, 3),
      roc: ROC(closes, 12),
      
      // Trend strength
      adx: ADX(highs, lows, closes, 14),
      macd: MACD(closes, 12, 26, 9),
      vwap: VWAP(highs, lows, closes, volumes),
      
      // Volatility
      atr: ATR(highs, lows, closes, 14),
      bollinger: BollingerBands(closes, 20, 2, 2),
      
      // Volume
      obv: OBV(closes, volumes),
      mfi: MFI(highs, lows, closes, volumes, 14),
      adl: calculateADL(highs, lows, closes, volumes),
      forceIndex: calculateForceIndex(closes, volumes),
      
      // NEW: Supertrend & Parabolic SAR
      supertrend: Supertrend(highs, lows, closes, 10, 3),
      parabolic: ParabolicSAR(highs, lows, 0.02, 0.2),
      
      // Signals (combined)
      signals: getAllSignals(candles),
    }
  } catch (e) {
    console.error('Indicator calc error:', e.message)
    return getEmptyIndicators()
  }
}

// ============== INDICATOR FUNCTIONS ==============

// Simple Moving Average
function SMA(values, period) {
  const result = TI.SMA.calculate({ values, period })
  return result.length > 0 ? result[result.length - 1].toFixed(2) : null
}

// Exponential Moving Average  
function EMA(values, period) {
  const result = TI.EMA.calculate({ values, period })
  return result.length > 0 ? result[result.length - 1].toFixed(2) : null
}

// Relative Strength Index
function RSI(values, period = 14) {
  const result = TI.RSI.calculate({ values, period })
  return result.length > 0 ? Math.round(result[result.length - 1]) : null
}

// Stochastic Oscillator
function Stochastic(highs, lows, closes, period = 14, smooth = 3) {
  const result = TI.Stochastic.calculate({ high: highs, low: lows, close: closes, period, smoothK: smooth, smoothD: smooth })
  return result.length > 0 ? Math.round(result[result.length - 1].k) : null
}

// Stochastic RSI
function StochRSI(values, rsiPeriod = 14, stochasticPeriod = 3, k = 3, d = 3) {
  const result = TI.StochasticRSI.calculate({ values, rsiPeriod, stochasticPeriod, k, d })
  return result.length > 0 ? Math.round(result[result.length - 1].k) : null
}

// Rate of Change
function ROC(values, period = 12) {
  const result = TI.ROC.calculate({ values, period })
  return result.length > 0 ? result[result.length - 1].toFixed(2) : null
}

// MACD
function MACD(values, fastPeriod = 12, slowPeriod = 26, signalPeriod = 9) {
  const result = TI.MACD.calculate({ values, fastPeriod, slowPeriod, signalPeriod, SimpleMAOscillator: false, SimpleMASignal: false })
  return result.length > 0 ? result[result.length - 1].MACD.toFixed(2) : null
}

// Average True Range
function ATR(highs, lows, closes, period = 14) {
  const result = TI.ATR.calculate({ high: highs, low: lows, close: closes, period })
  return result.length > 0 ? result[result.length - 1].toFixed(2) : null
}

// Bollinger Bands
function BollingerBands(values, period = 20, stdDev = 2, multiplier = 2) {
  const result = TI.BollingerBands.calculate({ values, period, stdDev, multiplier })
  return result.length > 0 ? result[result.length - 1] : null
}

// On Balance Volume
function OBV(closes, volumes) {
  const result = TI.OBV.calculate({ close: closes, volume: volumes })
  return result.length > 0 ? result[result.length - 1].toFixed(0) : null
}

// Money Flow Index
function MFI(highs, lows, closes, volumes, period = 14) {
  const result = TI.MFI.calculate({ high: highs, low: lows, close: closes, volume: volumes, period })
  return result.length > 0 ? Math.round(result[result.length - 1]) : null
}

// Average Directional Index
function ADX(highs, lows, closes, period = 14) {
  const result = TI.ADX.calculate({ high: highs, low: lows, close: closes, period })
  if (result.length > 0) {
    return {
      adx: Math.round(result[result.length - 1].adx),
      pdi: result[result.length - 1].pdi.toFixed(2),
      mdi: result[result.length - 1].mdi.toFixed(2),
    }
  }
  return { adx: null, pdi: null, mdi: null }
}

// VWAP (Volume Weighted Average Price)
function VWAP(highs, lows, closes, volumes) {
  let cumulativeTPV = 0
  let cumulativeVolume = 0
  
  for (let i = 0; i < closes.length; i++) {
    const typicalPrice = (highs[i] + lows[i] + closes[i]) / 3
    cumulativeTPV += typicalPrice * volumes[i]
    cumulativeVolume += volumes[i]
  }
  
  if (cumulativeVolume === 0) return null
  return (cumulativeTPV / cumulativeVolume).toFixed(4)
}

// ============== SIGNAL FUNCTIONS ==============

// Trend signal: bullish/neutral/bearish based on EMA crossover
function getTrendSignal(closes) {
  if (closes.length < 50) return 'N/A'
  const ema9 = TI.EMA.calculate({ values: closes, period: 9 })
  const ema21 = TI.EMA.calculate({ values: closes, period: 21 })
  if (ema9.length < 1 || ema21.length < 1) return 'N/A'
  
  const currEma9 = ema9[ema9.length - 1]
  const currEma21 = ema21[ema21.length - 1]
  const prevEma9 = ema9[ema9.length - 2]
  const prevEma21 = ema21[ema21.length - 2]
  
  // Golden Cross (EMA9 crosses above EMA21)
  if (prevEma9 <= prevEma21 && currEma9 > currEma21) return 'GOLDEN'
  // Death Cross (EMA9 crosses below EMA21)  
  if (prevEma9 >= prevEma21 && currEma9 < currEma21) return 'DEATH'
  
  // Trend direction
  if (currEma9 > currEma21) return 'BULL'
  if (currEma9 < currEma21) return 'BEAR'
  return 'NEUTRAL'
}

// Quick trend signal
function getTrendFastSignal(closes) {
  if (closes.length < 21) return '-'
  const sma20 = TI.SMA.calculate({ values: closes, period: 20 })
  const sma50 = TI.SMA.calculate({ values: closes, period: 50 })
  if (sma20.length < 1 || sma50.length < 1) return '-'
  
  const price = closes[closes.length - 1]
  if (price > sma20[sma20.length - 1]) return '↑'
  if (price < sma20[sma20.length - 1]) return '↓'
  return '-'
}

// Combined signals
function getAllSignals(candles) {
  const closes = candles.map(c => parseFloat(c[4]))
  const highs = candles.map(c => parseFloat(c[2]))
  const lows = candles.map(c => parseFloat(c[3]))
  const volumes = candles.map(c => parseFloat(c[5]))
  
  const signals = []
  
  // RSI signals
  const rsiArr = TI.RSI.calculate({ values: closes, period: 14 })
  if (rsiArr.length > 0) {
    const rsi = rsiArr[rsiArr.length - 1]
    if (rsi < 30) signals.push('OSCILL')
    if (rsi > 70) signals.push('OVER')
  }
  
  // Volume spike
  const mfiArr = TI.MFI.calculate({ high: highs, low: lows, close: closes, volume: volumes, period: 14 })
  if (mfiArr.length > 0 && mfiArr[mfiArr.length - 1] > 80) {
    signals.push('VOLSPIKE')
  }
  
  // MACD signal
  const macdArr = TI.MACD.calculate({ values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 })
  if (macdArr.length > 0 && macdArr[macdArr.length - 1].histogram > 0) {
    signals.push('MACD_BUY')
  }
  
  return signals.length > 0 ? signals.join(',') : '-'
}

// Empty indicators template
// ============== SUPERTREND ==============
/**
 * Supertrend indicator - świetny do trendu i trailing stop
 * @param {number[]} highs
 * @param {number[]} lows
 * @param {number[]} closes
 * @param {number} period - ATR period (default 10)
 * @param {number} multiplier - ATR multiplier (default 3)
 * @returns {Object} { trend, upper, lower, signal }
 */
function Supertrend(highs, lows, closes, period = 10, multiplier = 3) {
  if (!highs || highs.length < period + 1) return { trend: 'N/A', upper: null, lower: null, signal: '-' }
  
  const atr = TI.ATR.calculate({ high: highs, low: lows, close: closes, period })
  if (atr.length === 0) return { trend: 'N/A', upper: null, lower: null, signal: '-' }
  
  const currentATR = atr[atr.length - 1]
  const close = closes[closes.length - 1]
  const hl2 = (highs[highs.length - 1] + lows[lows.length - 1]) / 2
  
  const upper = hl2 + (multiplier * currentATR)
  const lower = hl2 - (multiplier * currentATR)
  
  // Determine trend direction
  let trend = 'N/A'
  let signal = '-'
  
  // Simple trend detection: compare close to previous upper/lower
  if (closes.length >= 2) {
    const prevUpper = ((highs[highs.length - 2] + lows[lows.length - 2]) / 2) + (multiplier * (atr[atr.length - 2] || currentATR))
    const prevLower = ((highs[highs.length - 2] + lows[lows.length - 2]) / 2) - (multiplier * (atr[atr.length - 2] || currentATR))
    
    if (close > upper && close > prevUpper) {
      trend = 'UP'
      signal = 'BUY'
    } else if (close < lower && close < prevLower) {
      trend = 'DOWN'
      signal = 'SELL'
    } else if (close > lower && close < upper) {
      trend = 'RANGE'
      signal = '-'
    }
  }
  
  return {
    trend,
    upper: upper.toFixed(2),
    lower: lower.toFixed(2),
    signal
  }
}

// ============== PARABOLIC SAR ==============
/**
 * Parabolic SAR - punkty zwrotne
 * @param {number[]} highs
 * @param {number[]} lows
 * @param {number} af - acceleration factor (default 0.02)
 * @param {number} afMax - max acceleration (default 0.2)
 * @returns {Object} { sar, trend, signal }
 */
function ParabolicSAR(highs, lows, af = 0.02, afMax = 0.2) {
  if (!highs || highs.length < 2) return { sar: null, trend: 'N/A', signal: '-' }
  
  // Initialize
  let sar = lows[0]
  let trend = highs[0] > lows[0] ? 'UP' : 'DOWN'
  let ep = trend === 'UP' ? highs[0] : lows[0] // extreme point
  let acceleration = af
  
  // Calculate iteratively (simplified version)
  for (let i = 1; i < highs.length; i++) {
    const high = highs[i]
    const low = lows[i]
    
    if (trend === 'UP') {
      sar = sar + acceleration * (ep - sar)
      sar = Math.min(sar, lows[i - 1]) // SAR cannot be above prior low
      sar = Math.min(sar, low)
      
      if (high > ep) {
        ep = high
        acceleration = Math.min(acceleration + af, afMax)
      }
      
      if (low < sar) {
        // Reversal
        trend = 'DOWN'
        sar = ep
        ep = low
        acceleration = af
      }
    } else {
      sar = sar + acceleration * (ep - sar)
      sar = Math.max(sar, highs[i - 1]) // SAR cannot be below prior high
      sar = Math.max(sar, high)
      
      if (low < ep) {
        ep = low
        acceleration = Math.min(acceleration + af, afMax)
      }
      
      if (high > sar) {
        // Reversal
        trend = 'UP'
        sar = ep
        ep = high
        acceleration = af
      }
    }
  }
  
  const close = closes[closes.length - 1]
  let signal = '-'
  
  if (trend === 'UP' && close < sar) {
    signal = 'SELL' // price below SAR = potential reversal down
  } else if (trend === 'DOWN' && close > sar) {
    signal = 'BUY' // price above SAR = potential reversal up
  }
  
  return {
    sar: sar.toFixed(4),
    trend,
    signal
  }
}

function getEmptyIndicators() {
  return {
    price: 0,
    priceChange: 0,
    sma20: null,
    sma50: null,
    sma200: null,
    ema9: null,
    ema21: null,
    ema50: null,
    trend: 'N/A',
    trendFast: '-',
    rsi: null,
    stoch: null,
    stochRSI: null,
    roc: 0,
    adx: { adx: null, pdi: null, mdi: null },
    macd: 0,
    vwap: null,
    atr: 0,
    bollinger: null,
    obv: 0,
    mfi: 0,
    adl: { value: null, divergence: null },
    forceIndex: { value: null, divergence: null },
    signals: '-',
    // New indicators
    supertrend: { trend: 'N/A', upper: null, lower: null, signal: '-' },
    parabolic: { sar: null, trend: 'N/A', signal: '-' },
  }
}