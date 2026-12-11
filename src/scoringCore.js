'use strict';

// ═══════════════════════════════════════════════════════════════════════
// RDZEŃ SCORINGU — JEDYNE ŹRÓDŁO PRAWDY dla HL Screenera.
//
// Formuła:
//   score_wariantu = sygnał × waga_konfiguracji(wskaźnik) × mnożnik_tokenu(wskaźnik, symbol)
//   score_TF       = buy/sell rozdzielone znakiem (patrz wyjątek RSI)
//   Scalp = 15m + 1h        Swing = 3h + 1d     (wagi TF z konfiguracji)
//
// KROK 1: Pruning szumu wariantów (filtr jakościowy):
//   • RSI: warianty o słabej próbie (wr < 50%) są pomijane (waga 0).
//   • Możliwość włączenia progów minimalnych w config.filters.
//
// KROK 2: Optymalizacja wydajności gorącej pętli:
//   • usunięcie Object.entries/Object.keys w wewnętrznych pętlach kalkulacji,
//   • bezpośrednie iterowanie for..in i sumowanie punktów bez zbędnych alokacji.
//
// KROK 3: Filtr reżimu BTC:
//   • opcjonalne skorygowanie scoringu tokenów (z wyjątkiem BTC) o reżim rynkowy BTC
//     gdy aktywny jest config.btcRegime.enabled.
// ═══════════════════════════════════════════════════════════════════════

import {
  calcBBVariants, calcRSIVariants, calcSMAVariants, calcVWAPVariants,
  calcTDVariants, calcOBVVariants, calcADLVariants, calcPSARVariants, calcPIVOTVariants,
} from './indicator-scoring-backend.js';

import { getBBMultiplier } from './bb-stats.js';
import { getRSIMultiplier, getRSIVariantStats } from './rsi-stats.js';
import { getSMAMultiplier } from './sma-stats.js';
import { getVWAPMultiplier } from './vwap-stats.js';
import { getTDMultiplier } from './td-stats.js';
import { getOBVMultiplier } from './obv-stats.js';
import { getADLMultiplier } from './adl-stats.js';
import { getPSARMultiplier } from './psar-stats.js';
import { getPIVOTMultiplier } from './pivot-stats.js';

// KANONICZNA matematyka 3 osi — JEDNO źródło prawdy (karta t_481e93a8).
// Ten sam plik importuje serwer przez scoring/axes.mjs, więc nie ma już
// dwóch rozjeżdżających się implementacji trend/extremity/flow.
import { computeAxes, round2 } from './axes-canonical.mjs';

/** Mapowanie kluczy z `calcRSIVariants` na klucze w `rsi-stats.js`. */
const RSI_VARIANT_KEY_MAP = {
  R11_HiddenBullish: 'Div',
  R14_HiddenBearish: 'Div',
  R15_ExplicitBullish: 'Div',
  R16_ExplicitBearish: 'Div',
  R1_Signal: 'Signal',
  R2_Above50: 'Cross_50',
  R5_Momentum: 'Momentum',
  R6_MomentumStrong: 'Momentum',
  R7_AlignedBull: 'Div',
  R8_AlignedBear: 'Div',
  R9_Slope: 'Momentum',
  R10_SlopeStrong: 'Momentum',
  R13_Position: 'Signal',
};

/** Wagi interwałów domyślne (nadpisywane przez konfigurację). */
export const DEFAULT_TF_WEIGHTS = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 };

/** Które interwały składają się na scalp, a które na swing. */
export const TF_GROUPS = {
  scalp: ['15m', '1h'],
  swing: ['3h', '1d'],
};

/**
 * Mnożnik łączny wariantu: waga z konfiguracji (suwak w zakładce Model)
 * pomnożona przez mnożnik per token zmierzony w backteście.
 * Waga 0 w konfiguracji = wskaźnik wyłączony.
 */
function combinedMult(config, key, tokenMult) {
  const w = config && config.indicators && typeof config.indicators[key] === 'number'
    ? config.indicators[key]
    : 1.0;
  return w * (typeof tokenMult === 'number' ? tokenMult : 1.0);
}

function pickTfWeight(config, tf) {
  const fromCfg = config && config.timeframes && typeof config.timeframes[tf] === 'number'
    ? config.timeframes[tf]
    : null;
  return fromCfg !== null ? fromCfg : (DEFAULT_TF_WEIGHTS[tf] ?? 1);
}

/**
 * Helper akumulacji wariantów (zoptymalizowany pod zero alokacji obiektów).
 */
function accumulateVariants(variantsObj, mult, indName, buyRef, sellRef, details, skipKey) {
  let b = 0;
  let s = 0;
  for (const key in variantsObj) {
    if (key === skipKey) continue;
    const val = variantsObj[key];
    if (typeof val !== 'number' || val === 0) continue;
    const score = val * mult;
    if (score > 0) b += score;
    else s += -score;
    if (details) {
      details.push({ indicator: indName, variant: key, signal: val, mult, score });
    }
  }
  buyRef.val += b;
  sellRef.val += s;
}

/**
 * Score pojedynczego interwału czasowego.
 *
 * @param {object} ind       surowe wskaźniki danego TF (z /indicators)
 * @param {number} price     cena bieżąca
 * @param {string} symbol    token (do mnożników per token)
 * @param {string} timeframe '15m' | '1h' | '3h' | '1d'
 * @param {object} config    konfiguracja scoringu (wagi wskaźników i TF)
 * @returns {{buy:number, sell:number, total:number, details:Array}}
 */
export function calcTFScoreCore(ind, price, symbol, timeframe = '1h', config = null) {
  if (!ind) return { buy: 0, sell: 0, total: 0, details: [] };
  const buyRef = { val: 0 };
  const sellRef = { val: 0 };
  const details = [];
  const sym = symbol;

  // ── 1. Bollinger ───────────────────────────────────────────────────
  const bbMult = combinedMult(config, 'bb', getBBMultiplier(sym));
  if (bbMult !== 0) {
    const bbV = calcBBVariants(ind, price);
    accumulateVariants(bbV, bbMult, 'BB', buyRef, sellRef, details, 'percentB');
  }

  // ── 2. RSI (polityka statystyk wariantu) ───────────────────────────
  const rsiMult = combinedMult(config, 'rsi', getRSIMultiplier(sym));
  if (rsiMult !== 0) {
    const rsiV = calcRSIVariants(ind);
    for (const key in rsiV) {
      if (key === 'R12_AvgRsi') continue;
      const val = rsiV[key];
      if (typeof val !== 'number' || val === 0) continue;
      let direction = null;
      const mapped = RSI_VARIANT_KEY_MAP[key];
      if (mapped) {
        const stats = getRSIVariantStats(sym, mapped, timeframe);
        if (stats) {
          if (stats.wr < 50) continue; // KROK 1: wariant bez przewagi statystycznej → waga 0
          direction = stats.direction;
        }
      }
      if (!direction) direction = val >= 0 ? 'BUY' : 'SELL';
      const score = Math.abs(val * rsiMult);
      if (direction === 'BUY') buyRef.val += score;
      else sellRef.val += score;
      details.push({ indicator: 'RSI', variant: key, signal: val, mult: rsiMult, score: val * rsiMult, direction });
    }
  }

  // ── 3. SMA ─────────────────────────────────────────────────────────
  const smaMult = combinedMult(config, 'sma', getSMAMultiplier(sym));
  if (smaMult !== 0) {
    const smaV = calcSMAVariants(ind, price);
    accumulateVariants(smaV, smaMult, 'SMA', buyRef, sellRef, details);
  }

  // ── 4. VWAP ────────────────────────────────────────────────────────
  const vwapMult = combinedMult(config, 'vwap', getVWAPMultiplier(sym));
  if (vwapMult !== 0) {
    const vwapV = calcVWAPVariants(ind, price);
    accumulateVariants(vwapV, vwapMult, 'VWAP', buyRef, sellRef, details);
  }

  // ── 5. TD Sequential ───────────────────────────────────────────────
  const tdMult = combinedMult(config, 'td', getTDMultiplier(sym));
  if (tdMult !== 0) {
    const tdV = calcTDVariants(ind);
    accumulateVariants(tdV, tdMult, 'TD', buyRef, sellRef, details);
  }

  // ── 6. OBV ─────────────────────────────────────────────────────────
  const obvMult = combinedMult(config, 'obv', getOBVMultiplier(sym));
  if (obvMult !== 0) {
    const obvV = calcOBVVariants(ind);
    accumulateVariants(obvV, obvMult, 'OBV', buyRef, sellRef, details);
  }

  // ── 7. ADL ─────────────────────────────────────────────────────────
  const adlMult = combinedMult(config, 'adl', getADLMultiplier(sym));
  if (adlMult !== 0) {
    const adlV = calcADLVariants(ind);
    accumulateVariants(adlV, adlMult, 'ADL', buyRef, sellRef, details);
  }

  // ── 8. Parabolic SAR ───────────────────────────────────────────────
  const psarMult = combinedMult(config, 'psar', getPSARMultiplier(sym));
  if (psarMult !== 0) {
    const psarV = calcPSARVariants(ind, price);
    accumulateVariants(psarV, psarMult, 'PSAR', buyRef, sellRef, details);
  }

  // ── 9. Pivot ───────────────────────────────────────────────────────
  const pivotMult = combinedMult(config, 'pivot', getPIVOTMultiplier(sym));
  if (pivotMult !== 0) {
    const pivotV = calcPIVOTVariants(ind, price);
    accumulateVariants(pivotV, pivotMult, 'PIVOT', buyRef, sellRef, details);
  }

  const buy = buyRef.val;
  const sell = sellRef.val;
  const total = Math.round((buy - sell) * 100) / 100;
  return {
    buy: Math.round(buy * 100) / 100,
    sell: Math.round(sell * 100) / 100,
    total,
    details,
  };
}

/**
 * Agregat dla scalp (15m+1h) albo swing (3h+1d).
 * Czyta surowe wskaźniki z `allIndicators._raw[tf]`, wagi TF z konfiguracji.
 *
 * @returns {{buy:number, sell:number, total:number, perTf:object}}
 */
export function aggregateAllVariantsCore(allIndicators, type, symbol, price, config = null) {
  if (!allIndicators) return { buy: 0, sell: 0, total: 0, perTf: {} };
  const tfs = TF_GROUPS[type];
  if (!tfs) return { buy: 0, sell: 0, total: 0, perTf: {} };

  let totalBuy = 0;
  let totalSell = 0;
  let weightedTotal = 0;
  const perTf = {};

  for (let i = 0; i < tfs.length; i++) {
    const tf = tfs[i];
    const ind = allIndicators._raw && allIndicators._raw[tf];
    if (!ind) continue;
    const result = calcTFScoreCore(ind, price, symbol, tf, config);
    const w = pickTfWeight(config, tf);
    perTf[tf] = { buy: result.buy, sell: result.sell, total: result.total, weight: w };
    totalBuy += result.buy * w;
    totalSell += result.sell * w;
    weightedTotal += result.total * w;
  }

  let finalTotal = weightedTotal;
  let finalBuy = totalBuy;
  let finalSell = totalSell;

  // ── KROK 3: Filtr reżimu rynkowego BTC ─────────────────────────────
  // Jeśli włączony w configu (`config.btcRegime.enabled`), alty są korygowane trendem BTC.
  if (config && config.btcRegime && config.btcRegime.enabled && symbol && symbol.toUpperCase() !== 'BTC') {
    const btcScore = typeof config.btcRegime.btcScore === 'number' ? config.btcRegime.btcScore : 0;
    if (btcScore < -10) {
      // Silny spadek na BTC → redukcja sygnałów Buy na altach (ochrona przed pułapkami na spadkach)
      const penalty = Math.min(0.5, Math.abs(btcScore) / 200);
      finalBuy = finalBuy * (1 - penalty);
      finalTotal = finalBuy - finalSell;
    } else if (btcScore > 10) {
      // Silny wzrost na BTC → redukcja sygnałów Sell na altach (ochrona przed shortami)
      const penalty = Math.min(0.5, btcScore / 200);
      finalSell = finalSell * (1 - penalty);
      finalTotal = finalBuy - finalSell;
    }
  }

  return {
    buy: Math.round(finalBuy * 100) / 100,
    sell: Math.round(finalSell * 100) / 100,
    total: Math.round(finalTotal * 100) / 100,
    perTf,
  };
}

// ══════════════════════════════════════════════════════════════════════
// REFORMA SCORINGU — 3 ORTOGONALNE OSIE (Trend, Extremity, Flow)
// Pełna specyfikacja: REFORMA-SCORINGU-3-OSIE-2026-11-27.md
// ══════════════════════════════════════════════════════════════════════

/**
 * Adapter: surowe wskaźniki z `/indicators` (shape: ema.ema50, atr.atr14,
 * bb.upper/lower, rsi, volume, volume_sma20, volume_std) → wejście
 * `computeAxes()` z `axes-canonical.mjs`. ZERO własnej matematyki.
 *
 * Reguły normalizacji są 1:1 z `indicatorSet()` w `<REPO>/scoring/refresh.mjs`
 * (ten sam serwer, który wypełnia `score_cache`):
 *   • brak/wyzerowany ATR14 → atr14 = 0 ⇒ computeAxes zwraca trend = 0
 *     (USUNIĘTY fallback „procent od EMA50 ×10”, który dawał inne liczby niż serwer),
 *   • brak EMA50 → ema50 = close ⇒ tanh(0) = 0,
 *   • zdegenerowany kanał BB (upper == lower) → pctB = 0.5 ⇒ 0 z tej części,
 *   • brak RSI14 → 50 (neutralnie, tak jak robi serwer),
 *   • brak statystyk wolumenu → volStd20 = 0 ⇒ flow = 0.
 *
 * @param {object} ind   wskaźniki techniczne jednego TF
 * @param {number} price cena bieżąca
 * @returns {{ trend: number, extremity: number, flow: number }} −100…+100, 2 miejsca
 */
export function calcThreeAxes(ind, price) {
  if (!ind || typeof ind !== 'object') return { trend: 0, extremity: 0, flow: 0 };

  const num = (v) => (v === null || v === undefined || typeof v === 'boolean' ? null : Number(v));
  const fin = (v) => (v !== null && Number.isFinite(v) ? v : null);

  const close = fin(num(price)) ?? fin(num(ind.price)) ?? fin(num(ind.close)) ?? 0;

  const ema50 = fin(num(ind?.ema?.ema50)) ?? fin(num(ind.ema50))
    ?? fin(num(ind?.sma?.sma50)) ?? fin(num(ind.sma50));
  const atr14 = fin(num(ind?.atr?.atr14)) ?? fin(num(ind.atr14))
    ?? (typeof ind.atr === 'number' ? fin(num(ind.atr)) : null);

  const upper = fin(num(ind?.bb?.upper)) ?? fin(num(ind.bb_upper));
  const lower = fin(num(ind?.bb?.lower)) ?? fin(num(ind.bb_lower));
  let pctB = 0.5;
  if (upper !== null && lower !== null && upper !== lower) {
    pctB = (close - lower) / (upper - lower);
    if (!Number.isFinite(pctB)) pctB = 0.5;
  }

  const rsi14 = fin(num(ind.rsi)) ?? fin(num(ind.rsi14));

  const vol = fin(num(ind.volume)) ?? fin(num(ind.vol));
  const volSma20 = fin(num(ind.volume_sma20)) ?? fin(num(ind.sma20_vol)) ?? fin(num(ind.vol_sma20));
  const volStd20 = fin(num(ind.volume_std)) ?? fin(num(ind.std_vol)) ?? fin(num(ind.vol_std));

  const axes = computeAxes({
    close,
    ema50: ema50 ?? close,
    atr14: atr14 ?? 0,
    pctB,
    rsi14: rsi14 ?? 50,
    vol: vol ?? 0,
    volSma20: volSma20 ?? 0,
    volStd20: volStd20 ?? 0,
  });

  return { trend: round2(axes.trend), extremity: round2(axes.extremity), flow: round2(axes.flow) };
}

/**
 * Profile Modelu (Presety OOS wg specyfikacji §4)
 */
export const MODEL_PRESETS = {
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
};

/**
 * Oblicza composite score na podstawie 3 osi i wag profilu.
 */
export function calcProfileScore(axes, weights = MODEL_PRESETS.MOMENTUM.weights) {
  if (!axes) return 0;
  const tW = weights.trend ?? 0.6;
  const eW = weights.extremity ?? 0.2;
  const fW = weights.flow ?? 0.4;
  const raw = (axes.trend * tW) + (axes.extremity * eW) + (axes.flow * fW);
  return Math.round(Math.max(-100, Math.min(100, raw)));
}

export const calcCompositeScore = calcProfileScore;

export default {
  DEFAULT_TF_WEIGHTS,
  TF_GROUPS,
  calcTFScoreCore,
  calcCompositeScore,
  calcThreeAxes,
  MODEL_PRESETS,
  calcProfileScore,
};
