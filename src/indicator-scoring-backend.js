'use strict';

// ============================================================
// PORTED SCORING ENGINE — Node.js version of ScreenerTable.jsx calc*
// ============================================================

// ---- BB Variants (Group C) ----
function calcBBVariants(ind, currentPrice) {
  if (!ind || !ind.bbUpper || !ind.bbLower || !currentPrice) return {};
  const price = parseFloat(currentPrice);
  const bbUpper = parseFloat(ind.bbUpper);
  const bbMiddle = parseFloat(ind.bbMiddle);
  const bbLower = parseFloat(ind.bbLower);
  const bbWidth = parseFloat(ind.bbWidth) || 1;

  const range = bbUpper - bbLower;
  const percentB = range > 0 ? ((price - bbLower) / range) * 100 : 50;

  // C4: %B CIĄGŁA SKALA: (50 - percentB) / 50 — mean-reversion (bez limitu)
  // percentB=100 → -1.0 (cena przy górnym bandzie = SHORT)
  // percentB=0 → +1.0 (cena przy dolnym bandzie = LONG)
  // percentB=50 → 0.0 (środek = neutral)
  const C4_signal = (50 - percentB) / 50;

  // C1: Górna część bandu (80-100) = SHORT sygnał (ciągły przy wyjściu z bandu)
  // percentB=80 → -0.6, percentB=100 → -1.0
  const C1_signal = (80 - percentB) / 20;

  // C2: Dolna część bandu (0-20) = LONG sygnał (mean-reversion: kup na dole)
  // percentB=20 → 0, percentB=0 → +1.0
  const C2_signal = (20 - percentB) / 20;
  const distFromMiddle = Math.abs(percentB - 50);
  const C3_signal = distFromMiddle < 10 ? (10 - distFromMiddle) / 50 : 0;

  return {
    C1_UpperShort: C1_signal,
    C2_LowerLong: C2_signal,
    C3_MiddleNeutral: C3_signal,
    C4_PositionPercent: C4_signal,
    percentB: percentB,
  };
}

// ---- RSI Variants ----
function calcRSIVariants(ind) {
  if (!ind) return {};
  const rsi7 = parseFloat(ind.rsi7) || 50;
  const rsi14 = parseFloat(ind.rsi14) || 50;
  const rsi21 = parseFloat(ind.rsi21) || 50;
  const rsi28 = parseFloat(ind.rsi28) || 50;
  const rsiMom = parseFloat(ind.rsiMomentum) || 0;
  const rsiSlope = parseFloat(ind.rsiSlope) || 0;
  const rsiHDivBull = ind.rsiHDivBullish ? 1 : 0;
  const rsiHDivBear = ind.rsiHDivBearish ? -1 : 0;
  const rsiExplicitBull = ind.rsiDivergence === 'BULLISH' ? 1 : 0;
  const rsiExplicitBear = ind.rsiDivergence === 'BEARISH' ? -1 : 0;

  const R1_signal = (50 - rsi14) / 50;
  const R2_above50 = (rsi14 - 50) / 50;
  const R3_bearish = -(rsi14 - 50) / 50;
  const R4_bullish = (rsi14 - 50) / 50;
  const R5_momentum = rsiMom / 10;
  const R6_momentumStrong = rsiMom / 15;
  const rsiBullScore = (rsi7 > rsi14 ? (rsi7 - rsi14) / 20 : 0) +
                        (rsi14 > rsi21 ? (rsi14 - rsi21) / 20 : 0) +
                        (rsi21 > 50 ? (rsi21 - 50) / 50 : 0);
  const R7_alignedBull = rsiBullScore;
  const rsiBearScore = (rsi7 < rsi14 ? (rsi14 - rsi7) / 20 : 0) +
                        (rsi14 < rsi21 ? (rsi21 - rsi14) / 20 : 0) +
                        (rsi21 < 50 ? (50 - rsi21) / 50 : 0);
  const R8_alignedBear = -rsiBearScore;
  const R9_slope = rsiSlope / 5;
  const R10_slopeStrong = rsiSlope / 10;
  const R11_hiddenBullish = rsiHDivBull === 1 ? 1 : 0;
  const R14_hiddenBearish = rsiHDivBear === -1 ? -1 : 0;
  const R15_explicitBullish = rsiExplicitBull === 1 ? 1 : 0;
  const R16_explicitBearish = rsiExplicitBear === -1 ? -1 : 0;
  const R12_avgRsi = (rsi7 + rsi14 + rsi21 + rsi28) / 4;
  const R13_position = (50 - R12_avgRsi) / 50;

  return {
    R1_Signal: R1_signal,
    R2_Above50: R2_above50,
    R3_Bearish: R3_bearish,
    R4_Bullish: R4_bullish,
    R5_Momentum: R5_momentum,
    R6_MomentumStrong: R6_momentumStrong,
    R7_AlignedBull: R7_alignedBull,
    R8_AlignedBear: R8_alignedBear,
    R9_Slope: R9_slope,
    R10_SlopeStrong: R10_slopeStrong,
    R11_HiddenBullish: R11_hiddenBullish,
    R14_HiddenBearish: R14_hiddenBearish,
    R15_ExplicitBullish: R15_explicitBullish,
    R16_ExplicitBearish: R16_explicitBearish,
    R12_AvgRsi: R12_avgRsi,
    R13_Position: R13_position,
  };
}

// ---- SMA Variants ----
function calcSMAVariants(ind, price) {
  if (!ind || !price) return {};
  const p = parseFloat(price);
  const sma12 = parseFloat(ind.sma12) || p;
  const sma36 = parseFloat(ind.sma36) || p;
  const sma98 = parseFloat(ind.sma98) || p;
  const sma12_slope = parseFloat(ind.sma12_slope) || 0;
  const sma36_slope = parseFloat(ind.sma36_slope) || 0;
  const sma12_dist = parseFloat(ind.sma12_dist) || 0;
  const sma36_dist = parseFloat(ind.sma36_dist) || 0;

  const S1_aboveSma12 = (p - sma12) / (sma12 * 0.02);
  const S2_aboveSma36 = (p - sma36) / (sma36 * 0.02);
  const S3_aboveSma98 = (p - sma98) / (sma98 * 0.02);
  const S4_inSmaZone = sma36 !== sma12 ? (p - sma36) / (sma12 - sma36) : 0;
  const S5_distFrom12 = sma12_dist / 2;
  const S6_distFrom36 = sma36_dist / 2;
  const S7_distStrong = sma12_dist / 5;
  const avgDist = (sma12_dist + sma36_dist) / 2;
  const S8_avgDist = avgDist / 3;
  const S9_crossUp = Math.max(-10, Math.min(10, (p - sma12) / (sma12 * 0.005)));
  const S10_crossDown = Math.max(-10, Math.min(10, (sma12 - p) / (sma12 * 0.005)));
  const S11_goldenCross = Math.max(-10, Math.min(10, (sma12 - sma36) / (sma36 * 0.01)));
  const S12_deathCross = Math.max(-10, Math.min(10, (sma36 - sma12) / (sma36 * 0.01)));
  const S13_slope12 = sma12_slope / 0.5;
  const S14_slope36 = sma36_slope / 0.5;
  const S15_slopesAgree = sma12_slope > 0 && sma36_slope > 0
    ? 0.5 : sma12_slope < 0 && sma36_slope < 0 ? -0.5
    : sma12_slope > 0 && sma36_slope < 0 ? 0.2 : -0.2;

  return {
    S1_AboveSma12: S1_aboveSma12,
    S2_AboveSma36: S2_aboveSma36,
    S3_AboveSma98: S3_aboveSma98,
    S4_InSmaZone: S4_inSmaZone,
    S5_DistFrom12: S5_distFrom12,
    S6_DistFrom36: S6_distFrom36,
    S7_DistStrong: S7_distStrong,
    S8_AvgDist: S8_avgDist,
    S9_CrossUp: S9_crossUp,
    S10_CrossDown: S10_crossDown,
    S11_GoldenCross: S11_goldenCross,
    S12_DeathCross: S12_deathCross,
    S13_Slope12: S13_slope12,
    S14_Slope36: S14_slope36,
    S15_SlopesAgree: S15_slopesAgree,
  };
}

// ---- VWAP Variants ----
function calcVWAPVariants(ind, price) {
  if (!ind || !price) return {};
  const p = parseFloat(price);
  const vwap = parseFloat(ind.vwap) || p;
  const vwapUpper1 = parseFloat(ind.vwapUpper1) || p;
  const vwapLower1 = parseFloat(ind.vwapLower1) || p;
  const vwapUpper2 = parseFloat(ind.vwapUpper2) || p;
  const vwapLower2 = parseFloat(ind.vwapLower2) || p;
  const vwapStd = parseFloat(ind.vwapStdDev) || Math.abs(p * 0.002);
  const vwapRetest = ind.vwapRetest || false;
  const vwapCrossAbove = ind.vwapCrossAbove || false;
  const vwapCrossBelow = ind.vwapCrossBelow || false;

  const V1_aboveVwap = (p - vwap) / (p * 0.02);
  const V4_distFromVwap = (p - vwap) / (p * 0.02);
  const V5_veryClose = Math.max(0, 1 - Math.abs(p - vwap) / (p * 0.04));
  const V8_crossUp = vwapCrossAbove ? (p - vwap) / (p * 0.02) : 0;
  const V9_crossDown = vwapCrossBelow ? (vwap - p) / (p * 0.02) : 0;
  const V10_retest = vwapRetest ? Math.max(0, 1 - Math.abs(p - vwap) / (p * 0.06)) : 0;
  const V2_inUpperBand = p >= vwapUpper1 ? 1 : p <= vwap ? -0.5 : (p - vwap) / (vwapUpper1 - vwap) * 0.5 - 0.5;
  const V3_inLowerBand = p <= vwapLower1 ? 1 : p >= vwap ? -0.5 : (vwap - p) / (vwap - vwapLower1) * 0.5 - 0.5;
  const V6_upperBand = p >= vwapUpper1 ? -1 : p <= vwapUpper2 ? 0 : -(p - vwapUpper2) / (vwapUpper1 - vwapUpper2);
  const V7_lowerBand = p <= vwapLower1 ? 1 : p >= vwapLower2 ? 0 : (vwapLower2 - p) / (vwapLower2 - vwapLower1);

  return {
    V1_AboveVwap: V1_aboveVwap,
    V2_InUpperBand: V2_inUpperBand,
    V3_InLowerBand: V3_inLowerBand,
    V4_DistFromVwap: V4_distFromVwap,
    V5_VeryClose: V5_veryClose,
    V6_UpperBand: V6_upperBand,
    V7_LowerBand: V7_lowerBand,
    V8_CrossUp: V8_crossUp,
    V9_CrossDown: V9_crossDown,
    V10_Retest: V10_retest,
  };
}

// ---- TD Variants ----
function calcTDVariants(ind) {
  if (!ind) return {};
  const tdBuy = parseInt(ind.tdBuy) || 0;
  const tdSell = parseInt(ind.tdSell) || 0;

  const T1_buyCount = Math.min(Math.max(tdBuy, 0), 9) / 9;
  const T2_sellCount = -Math.min(Math.max(tdSell, 0), 9) / 9;
  const T3_buyExhausted = tdBuy >= 9 ? Math.min(1, (tdBuy - 8) * 2) : tdBuy >= 7 ? 0.5 : 0;
  const T4_sellExhausted = tdSell >= 9 ? -Math.min(1, (tdSell - 8) * 2) : tdSell >= 7 ? -0.5 : 0;
  const T5_buyStrong = tdBuy >= 6 ? (tdBuy - 5) / 4 : tdBuy >= 4 ? (tdBuy - 4) / 4 : 0;
  const T6_sellStrong = tdSell >= 6 ? -(tdSell - 5) / 4 : tdSell >= 4 ? -(tdSell - 4) / 4 : 0;
  const total = tdBuy + tdSell;
  const T7_netTd = total === 0 ? 0 : (tdBuy - tdSell) / Math.max(total, 9);
  const T8_earlyBull = tdBuy >= 4 && tdBuy < 9 ? (tdBuy - 4) / 10 : 0;
  const T9_earlyBear = tdSell >= 4 && tdSell < 9 ? -(tdSell - 4) / 10 : 0;

  return {
    T1_BuyCount: T1_buyCount,
    T2_SellCount: T2_sellCount,
    T3_BuyExhausted: T3_buyExhausted,
    T4_SellExhausted: T4_sellExhausted,
    T5_BuyStrong: T5_buyStrong,
    T6_SellStrong: T6_sellStrong,
    T7_NetTd: T7_netTd,
    T8_EarlyBull: T8_earlyBull,
    T9_EarlyBear: T9_earlyBear,
  };
}

// ---- OBV Variants ----
function calcOBVVariants(ind) {
  if (!ind) return {};
  const obvSlope = parseFloat(ind.obvSlope) || 0;
  const O1_obvUp = obvSlope / (Math.abs(obvSlope) + 1);
  const O2_obvStrongUp = obvSlope / (Math.abs(obvSlope) + 2);
  const O3_momentum = obvSlope / (Math.abs(obvSlope) + 3);
  const O4_explicitBullish = ind.obvDivergence === 'BULLISH' ? 1 : 0;
  const O5_explicitBearish = ind.obvDivergence === 'BEARISH' ? -1 : 0;

  return {
    O1_ObvUp: O1_obvUp,
    O2_ObvStrongUp: O2_obvStrongUp,
    O3_Momentum: O3_momentum,
    O4_ExplicitBullish: O4_explicitBullish,
    O5_ExplicitBearish: O5_explicitBearish,
  };
}

// ---- ADL Variants ----
function calcADLVariants(ind) {
  if (!ind) return {};
  const adlSlope = parseFloat(ind.adlSlope) || 0;
  const A1_adlUp = adlSlope / (Math.abs(adlSlope) + 1);
  const A2_adlStrongUp = adlSlope / (Math.abs(adlSlope) + 5);
  const A3_momentum = adlSlope / (Math.abs(adlSlope) + 8);
  const A4_explicitBullish = ind.adlDivergence === 'BULLISH' ? 1 : 0;
  const A5_explicitBearish = ind.adlDivergence === 'BEARISH' ? -1 : 0;

  return {
    A1_AdlUp: A1_adlUp,
    A2_AdlStrongUp: A2_adlStrongUp,
    A3_Momentum: A3_momentum,
    A4_ExplicitBullish: A4_explicitBullish,
    A5_ExplicitBearish: A5_explicitBearish,
  };
}

// ---- PSAR Variants ----
function calcPSARVariants(ind, price) {
  if (!ind || !price) return {};
  const p = parseFloat(price);
  const psar = parseFloat(ind.parabolicSAR) || p;
  const psarTrend = ind.parabolicTrend;
  const psarSignal = ind.parabolicSignal;

  const dist = Math.abs(p - psar) / p;
  const proximity = Math.max(0, 1 - dist / 0.01);
  const P1_trendUp = psarTrend === 'up' ? Math.max(0.3, 1 - dist * 50) : -Math.max(0.3, 1 - dist * 50);
  const P2_trendDown = psarTrend === 'down' ? -Math.max(0.3, 1 - dist * 50) : Math.max(0.3, 1 - dist * 50);
  const P3_longSignal = psarSignal === 'long' ? (0.5 + proximity * 0.5) : psarTrend === 'up' ? proximity * 0.3 : 0;
  const P4_shortSignal = psarSignal === 'short' ? -(0.5 + proximity * 0.5) : psarTrend === 'down' ? -proximity * 0.3 : 0;
  const P5_abovePsar = (p - psar) / (psar || 1);
  const P6_veryClose = Math.max(0, 1 - dist / 0.002);

  return {
    P1_TrendUp: P1_trendUp,
    P2_TrendDown: P2_trendDown,
    P3_LongSignal: P3_longSignal,
    P4_ShortSignal: P4_shortSignal,
    P5_AbovePsar: P5_abovePsar,
    P6_VeryClose: P6_veryClose,
  };
}

// ---- PIVOT Variants ----
function calcPIVOTVariants(ind, price) {
  if (!ind || !price) return {};
  const p = parseFloat(price);
  const pivot = parseFloat(ind.pivot) || p;
  const r1 = parseFloat(ind.r1) || p;
  const r2 = parseFloat(ind.r2) || p;
  const r3 = parseFloat(ind.r3) || p;
  const s1 = parseFloat(ind.s1) || p;
  const s2 = parseFloat(ind.s2) || p;
  const s3 = parseFloat(ind.s3) || p;

  const Pi1_abovePivot = (p - pivot) / (pivot || 1);
  const Pi2_veryClosePivot = Math.max(0, 1 - Math.abs(p - pivot) / (pivot * 0.005));
  const distR1 = Math.abs(p - r1) / r1;
  const Pi3_nearR1 = distR1 < 0.01 ? -Math.max(0, 1 - distR1 / 0.01) : 0;
  const distR2 = Math.abs(p - r2) / r2;
  const Pi4_nearR2 = distR2 < 0.02 ? -Math.max(0, 1 - distR2 / 0.02) : 0;
  const Pi5_atR3 = p >= r3 ? -1 : p >= r2 ? -(p - r2) / (r3 - r2) : 0;
  const distS1 = Math.abs(p - s1) / s1;
  const Pi6_nearS1 = distS1 < 0.01 ? Math.max(0, 1 - distS1 / 0.01) : 0;
  const distS2 = Math.abs(p - s2) / s2;
  const Pi7_nearS2 = distS2 < 0.02 ? Math.max(0, 1 - distS2 / 0.02) : 0;
  const Pi8_atS3 = p <= s3 ? 1 : p <= s2 ? (s2 - p) / (s2 - s3) : 0;
  const range = r1 - s1;
  const Pi9_inRange = range > 0 ? ((p - s1) / range) * 2 - 1 : 0;

  return {
    Pi1_AbovePivot: Pi1_abovePivot,
    Pi2_ClosePivot: Pi2_veryClosePivot,
    Pi3_NearR1: Pi3_nearR1,
    Pi4_NearR2: Pi4_nearR2,
    Pi5_AtR3: Pi5_atR3,
    Pi6_NearS1: Pi6_nearS1,
    Pi7_NearS2: Pi7_nearS2,
    Pi8_AtS3: Pi8_atS3,
    Pi9_InRange: Pi9_inRange,
  };
}

// ---- calcTFScore ----
// ⚠️ DEPRECATED (26.11.2026) — NIE UŻYWAĆ.
// To czwarta, osierocona kopia logiki sumowania (bez mnożników per token
// i bez polityki statystyk RSI). Kanoniczna implementacja żyje w
// `src/scoringCore.js` (`calcTFScoreCore`) i tam należy kierować nowy kod.
// Ta funkcja NIE jest już importowana w repo; zostawiona wyłącznie dlatego,
// że nie ustalono jeszcze, czy nie sięga po nią plik na VPS.
function calcTFScore(ind, price, symbol, timeframe) {
  if (!ind) return { buy: 0, sell: 0, total: 0, details: [] };
  let buy = 0, sell = 0;
  const details = [];
  const p = parseFloat(price) || 0;
  const tfW = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 };
  const w = tfW[timeframe] || 2;
  void w; // suppress unused warning

  // BB
  const bbV = calcBBVariants(ind, price);
  const bbMult = 1.0;
  for (const [key, val] of Object.entries(bbV)) {
    if (key === 'percentB' || typeof val !== 'number') continue;
    const score = val * bbMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'BB', variant: key, signal: val, mult: bbMult, score });
  }

  // RSI
  const rsiV = calcRSIVariants(ind);
  const rsiMult = 1.0;
  for (const [key, val] of Object.entries(rsiV)) {
    if (key === 'R12_AvgRsi' || typeof val !== 'number') continue;
    // Kierunek wynika ZE ZNAKU sygnału (jak w silniku legacy) — nie z mapy statystyk.
    const direction = val >= 0 ? 'BUY' : 'SELL';
    const score = val * rsiMult;
    if (direction === 'BUY') buy += Math.abs(score);
    else sell += Math.abs(score);
    details.push({ indicator: 'RSI', variant: key, signal: val, mult: rsiMult, score, direction });
  }

  // SMA
  const smaV = calcSMAVariants(ind, price);
  const smaMult = 1.0;
  for (const [key, val] of Object.entries(smaV)) {
    if (typeof val !== 'number') continue;
    const score = val * smaMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'SMA', variant: key, signal: val, mult: smaMult, score });
  }

  // VWAP
  const vwapV = calcVWAPVariants(ind, price);
  const vwapMult = 1.0;
  for (const [key, val] of Object.entries(vwapV)) {
    if (typeof val !== 'number') continue;
    const score = val * vwapMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'VWAP', variant: key, signal: val, mult: vwapMult, score });
  }

  // TD
  const tdV = calcTDVariants(ind);
  const tdMult = 1.0;
  for (const [key, val] of Object.entries(tdV)) {
    if (typeof val !== 'number') continue;
    const score = val * tdMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'TD', variant: key, signal: val, mult: tdMult, score });
  }

  // OBV
  const obvV = calcOBVVariants(ind);
  const obvMult = 1.0;
  for (const [key, val] of Object.entries(obvV)) {
    if (typeof val !== 'number') continue;
    const score = val * obvMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'OBV', variant: key, signal: val, mult: obvMult, score });
  }

  // ADL
  const adlV = calcADLVariants(ind);
  const adlMult = 1.0;
  for (const [key, val] of Object.entries(adlV)) {
    if (typeof val !== 'number') continue;
    const score = val * adlMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'ADL', variant: key, signal: val, mult: adlMult, score });
  }

  // PSAR
  const psarV = calcPSARVariants(ind, price);
  const psarMult = 1.0;
  for (const [key, val] of Object.entries(psarV)) {
    if (typeof val !== 'number') continue;
    const score = val * psarMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'PSAR', variant: key, signal: val, mult: psarMult, score });
  }

  // PIVOT
  const pivotV = calcPIVOTVariants(ind, price);
  const pivotMult = 1.0;
  for (const [key, val] of Object.entries(pivotV)) {
    if (typeof val !== 'number') continue;
    const score = val * pivotMult;
    if (score > 0) buy += score;
    else if (score < 0) sell += Math.abs(score);
    details.push({ indicator: 'PIVOT', variant: key, signal: val, mult: pivotMult, score });
  }

  const total = Math.round((buy - sell) * 100) / 100;
  return {
    buy: Math.round(buy * 100) / 100,
    sell: Math.round(sell * 100) / 100,
    total,
    details: details.filter(d => Math.abs(d.score) > 0.01),
  };
}

// ---- aggregateAllVariants ----
function aggregateAllVariants(allIndicators, type, symbol, price) {
  if (!allIndicators) return { buy: 0, sell: 0, total: 0 };
  const relevantTfs = type === 'scalp' ? ['15m', '1h'] : ['3h', '1d'];
  let totalBuy = 0, totalSell = 0;
  for (const tf of relevantTfs) {
    const ind = {};
    for (const [indName, indData] of Object.entries(allIndicators)) {
      if (indName === '_raw') continue;
      if (indData && indData[tf]) ind[indName] = indData[tf];
    }
    if (allIndicators._raw && allIndicators._raw[tf]) {
      Object.assign(ind, allIndicators._raw[tf]);
    }
    const result = calcTFScore(ind, price, symbol, tf);
    totalBuy += result.buy;
    totalSell += result.sell;
  }
  const total = Math.round((totalBuy - totalSell) * 100) / 100;
  return {
    buy: Math.round(totalBuy * 100) / 100,
    sell: Math.round(totalSell * 100) / 100,
    total,
  };
}

export {
  calcBBVariants, calcRSIVariants, calcSMAVariants,
  calcVWAPVariants, calcTDVariants, calcOBVVariants,
  calcADLVariants, calcPSARVariants, calcPIVOTVariants,
  calcTFScore, aggregateAllVariants,
};
