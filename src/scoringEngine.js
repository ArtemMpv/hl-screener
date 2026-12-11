/**
 * scoringEngine.js — Klientowy silnik scoringowy dla HL Screenera.
 *
 * Zaktualizowany wg specyfikacji: REFORMA-SCORINGU-3-OSIE-2026-11-27.md
 * 3 ortogonalne osie (Trend, Extremity, Flow) + 3 presety OOS Modelu.
 * Kompatybilny wstecznie z ScreenerTable i legacy helperami.
 */

import {
  calcTFScoreCore,
  aggregateAllVariantsCore,
  DEFAULT_TF_WEIGHTS,
  TF_GROUPS,
  calcThreeAxes,
  MODEL_PRESETS,
  calcProfileScore,
} from './scoringCore.js'

export { calcThreeAxes, MODEL_PRESETS, calcProfileScore, DEFAULT_TF_WEIGHTS, TF_GROUPS }

// ---- PRESETS (3 OSIE ORTOGONALNE) ----
export const THREE_AXES_PRESETS = {
  REVERSAL: {
    id: 'REVERSAL',
    name: 'Reversal / Range (Lil Ben)',
    desc: 'Likwidacje, sweepy, odbicia od band — ujemne Extremity i absorpcja Flow',
    weights: { trend: -0.2, extremity: -0.7, flow: 0.4 },
  },
  MOMENTUM: {
    id: 'MOMENTUM',
    name: 'Momentum / Trend',
    desc: 'Kontynuacja po pull-backu, breakouty z silnym potwierdzeniem trendu',
    weights: { trend: 0.6, extremity: 0.2, flow: 0.4 },
  },
  BREAKOUT: {
    id: 'BREAKOUT',
    name: 'Breakout / Volatility',
    desc: 'Przebicia konsolidacji, nagłe impulsy wolumenowe i anomalia Flow',
    weights: { trend: 0.3, extremity: 0.0, flow: 0.8 },
  },
}

export const SCORING_PRESETS = {
  default: {
    id: 'default',
    name: 'Nasz model v1 (Zrównoważony, 3 osie)',
    description: 'Bieżący profil produkcyjny — równe wagi wskaźników (1.0) i standardowe wagi interwałów (15m=1, 1h=2, 3h=3, 1d=5).',
    indicators: { bb: 1.0, rsi: 1.0, sma: 1.0, vwap: 1.0, td: 1.0, obv: 1.0, adl: 1.0, psar: 1.0, pivot: 1.0 },
    timeframes: { '15m': 1.0, '1h': 2.0, '3h': 3.0, '1d': 5.0 },
    thresholds: { scalpLong: 15, scalpShort: -15, swingLong: 25, swingShort: -25 },
  },
  momentum: {
    id: 'momentum',
    name: 'Momentum Trend (Wybicia i Wolumen)',
    description: 'Wzmocniony RSI (1.5x), SMA (1.5x), OBV (1.5x) oraz VWAP (1.2x).',
    indicators: { bb: 0.8, rsi: 1.5, sma: 1.5, vwap: 1.2, td: 0.6, obv: 1.5, adl: 1.2, psar: 1.0, pivot: 0.6 },
    timeframes: { '15m': 1.2, '1h': 2.5, '3h': 3.0, '1d': 4.0 },
    thresholds: { scalpLong: 20, scalpShort: -20, swingLong: 30, swingShort: -30 },
  },
  reversal: {
    id: 'reversal',
    name: 'Mean Reversion (Wyczerpanie Ruchu)',
    description: 'Maksymalny nacisk na odchylenia Bollingera (2.0x), RSI (1.8x), Pivoty (1.5x).',
    indicators: { bb: 2.0, rsi: 1.8, sma: 0.5, vwap: 1.0, td: 1.5, obv: 0.6, adl: 0.6, psar: 0.8, pivot: 1.5 },
    timeframes: { '15m': 1.0, '1h': 2.0, '3h': 3.0, '1d': 4.0 },
    thresholds: { scalpLong: 18, scalpShort: -18, swingLong: 28, swingShort: -28 },
  },
}

export const DEFAULT_SCORING_CONFIG = SCORING_PRESETS.default
export const DEFAULT_TIMEFRAME_WEIGHTS = {
  '15m': 1,
  '1h': 2,
  '3h': 3,
  '1d': 5,
}

/**
 * Score pojedynczego interwału wg konfiguracji (deleguje do rdzenia).
 */
export function calcTFScoreWithConfig(ind, price, symbol, timeframe, config = DEFAULT_SCORING_CONFIG) {
  const weights = (config && config.indicators) || {}
  const allZero = Object.keys(weights).length > 0 && Object.values(weights).every(w => w === 0)
  if (allZero) return { buy: 0, sell: 0, total: 0, details: [] }
  return calcTFScoreCore(ind, price, symbol, timeframe, config)
}

/**
 * Agregat scalp (15m+1h) / swing (3h+1d) wg konfiguracji (deleguje do rdzenia).
 */
export function aggregateAllVariantsWithConfig(allIndicators, type, symbol, price, config = DEFAULT_SCORING_CONFIG) {
  const r = aggregateAllVariantsCore(allIndicators, type, symbol, price, config)
  return { buy: r.buy, sell: r.sell, total: r.total, perTf: r.perTf }
}

/**
 * Oblicza syntetyczny score 3 osi dla pojedynczego tokenu na podstawie danych rynkowych.
 */
export function calculateClientScore(tokenData, config = {}) {
  if (!tokenData) return { scalp: 0, swing: 0, total: 0, axes: { trend: 0, extremity: 0, flow: 0 } }

  const p = tokenData.price || tokenData.close || 0
  const axes = calcThreeAxes(tokenData, p)
  const profile = config.profile || 'MOMENTUM'
  const preset = THREE_AXES_PRESETS[profile] || THREE_AXES_PRESETS.MOMENTUM
  const composite = calcProfileScore(axes, config.weights || preset.weights)

  return {
    scalp: composite,
    swing: composite,
    total: composite,
    trend: axes.trend,
    extremity: axes.extremity,
    flow: axes.flow,
    axes,
  }
}

export function evaluateToken(allIndicators, symbol, price, config = DEFAULT_SCORING_CONFIG) {
  const scalp = aggregateAllVariantsWithConfig(allIndicators, 'scalp', symbol, price, config)
  const swing = aggregateAllVariantsWithConfig(allIndicators, 'swing', symbol, price, config)
  return {
    symbol,
    scalpScore: scalp.total,
    swingScore: swing.total,
    signals: [],
  }
}

export const calcCompositeScore = calcProfileScore

export default {
  THREE_AXES_PRESETS,
  SCORING_PRESETS,
  DEFAULT_SCORING_CONFIG,
  DEFAULT_TIMEFRAME_WEIGHTS,
  calcTFScoreWithConfig,
  aggregateAllVariantsWithConfig,
  evaluateToken,
  calcThreeAxes,
  calculateClientScore,
  calcProfileScore,
  calcCompositeScore,
}
