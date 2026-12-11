// tools/parity/legacyScore.mjs
//
// WIERNY PORT legacy silnika scoringu z src/ScreenerTable.jsx:
//   - calc*Variants        (ScreenerTable.jsx linie ~198-470, scope top-level)
//   - calcTFScore          (ScreenerTable.jsx linie ~1169-1324, wnętrze komponentu)
//   - aggregateAllVariants (ScreenerTable.jsx linie ~1329-1355, wnętrze komponentu)
//
// src/ScreenerTable.jsx NIE jest importowany (JSX) — kod przepisany ręcznie 1:1.
// Mnożniki per-token pochodzą z PRAWDZIWYCH modułów src/*-stats.js (bez modyfikacji).
//
// Różnice względem NOWEGO silnika (src/scoringEngine.js):
//   1. mnożniki per-token (getXXMultiplier) zamiast wag 1.0 z konfiguracji,
//   2. RSI: kierunek z realnych statystyk (getRSIVariantStats); wariant z wr<50 jest POMIJANY,
//      a brak wpisu => fallback na znak wartości; mapowanie wariantów R7/R8 -> 'Div' (nie 'MA_Cross'),
//   3. BB: warianty z ScreenerTable.jsx (C2_LowerLong / C4_PositionPercent mają ODWROCONY znak
//      względem src/indicator-scoring-backend.js),
//   4. wagi TF {15m:1, 1h:2, 3h:3, 1d:5} — identyczne z DEFAULT_SCORING_CONFIG.

import { getBBMultiplier } from '../../src/bb-stats.js';
import { getRSIMultiplier, getRSIVariantStats } from '../../src/rsi-stats.js';
import { getSMAMultiplier } from '../../src/sma-stats.js';
import { getVWAPMultiplier } from '../../src/vwap-stats.js';
import { getTDMultiplier } from '../../src/td-stats.js';
import { getOBVMultiplier } from '../../src/obv-stats.js';
import { getADLMultiplier } from '../../src/adl-stats.js';
import { getPSARMultiplier } from '../../src/psar-stats.js';
import { getPIVOTMultiplier } from '../../src/pivot-stats.js';

const calcBBVariants = (ind, currentPrice) => {
  if (!ind || !ind.bbUpper || !ind.bbLower || !currentPrice) return {}

  const price = parseFloat(currentPrice)
  const bbUpper = parseFloat(ind.bbUpper)
  const bbMiddle = parseFloat(ind.bbMiddle)
  const bbLower = parseFloat(ind.bbLower)
  const bbWidth = parseFloat(ind.bbWidth) || 1

  // Calculate %B position (0-100 scale)
  const range = bbUpper - bbLower
  const percentB = range > 0 ? ((price - bbLower) / range) * 100 : 50

  // %B CIĄGŁA SKALA: (50 - percentB) / 50 = bez limitu (mean-reversion)
  // percentB=100 → -1.0 (cena przy górnym bandzie = SHORT)
  // percentB=0 → +1.0 (cena przy dolnym bandzie = LONG)
  // percentB=50 → 0.0 (środek = neutral)
  const C4_signal = (50 - percentB) / 50

  // C1: Górna część bandu (80-100) = SHORT sygnał (ciągły przy wyjściu z bandu)
  // percentB=80 → -0.6, percentB=100 → -1.0, percentB<80 → 0 (brak sygnału lub lekki LONG)
  const C1_signal = (80 - percentB) / 20

  // C2: Dolna część bandu (0-20) = LONG sygnał (mean-reversion: kup na dole)
  // percentB=20 → 0, percentB=0 → +1.0
  const C2_signal = (20 - percentB) / 20

  // C3: Środkowa strefa (40-60) = lekki sygnał przeciwny do kierunku (konsolidacja)
  // percentB=50 → ±0.2 (max), percentB=40 lub 60 → 0
  const distFromMiddle = Math.abs(percentB - 50)
  const C3_signal = distFromMiddle < 10 ? (10 - distFromMiddle) / 50 : 0

  return {
    C1_UpperShort: C1_signal,
    C2_LowerLong: C2_signal,
    C3_MiddleNeutral: C3_signal,
    C4_PositionPercent: C4_signal,
    percentB: percentB,
  }
}

const calcRSIVariants = (ind) => {
  if (!ind) return {}
  const rsi7 = parseFloat(ind.rsi7) || 50
  const rsi14 = parseFloat(ind.rsi14) || 50
  const rsi21 = parseFloat(ind.rsi21) || 50
  const rsi28 = parseFloat(ind.rsi28) || 50
  const rsiMom = parseFloat(ind.rsiMomentum) || 0
  const rsiSlope = parseFloat(ind.rsiSlope) || 0
  const rsiHDivBull = ind.rsiHDivBullish ? 1 : 0
  const rsiHDivBear = ind.rsiHDivBearish ? -1 : 0
  const rsiExplicitBull = ind.rsiDivergence === 'BULLISH' ? 1 : 0
  const rsiExplicitBear = ind.rsiDivergence === 'BEARISH' ? -1 : 0

  // FORMULA CIĄGŁA: (50 - rsi) / 50 — bez clamp, wartości mogą wyjść poza ±1
  // R1: Klasyczny RSI (overbought/oversold) — ciągła wersja
  const R1_signal = (50 - rsi14) / 50

  // R2: Kierunek — powyżej/poniżej 50 (ciągły przy przejściu)
  const R2_above50 = (rsi14 - 50) / 50

  // R3: Sygnał niedźwiedzi (RSI > 50 = -1..0, RSI < 50 = 0..+1)
  const R3_bearish = -(rsi14 - 50) / 50

  // R4: Sygnał byczy (RSI < 50 = 0..+1, RSI > 50 = 0..-1)
  const R4_bullish = (rsi14 - 50) / 50

  // R5: Momentum — ciągła wersja (ujemny = niedźwiedni, dodatni = byczy)
  const R5_momentum = rsiMom / 10

  // R6: Silny momentum (>10 lub <-10 = ekstremum)
  const R6_momentumStrong = rsiMom / 15

  // R7: Wielooknowe RSI w linii ( RSI7 > RSI14 > RSI21 > 50 → byczo)
  // Wartość = jak blisko jest linii trendu (0.2 = blisko, 1.0 = idealna linia)
  const rsiBullScore = (rsi7 > rsi14 ? (rsi7 - rsi14) / 20 : 0) +
                        (rsi14 > rsi21 ? (rsi14 - rsi21) / 20 : 0) +
                        (rsi21 > 50 ? (rsi21 - 50) / 50 : 0)
  const R7_alignedBull = rsiBullScore

  // R8: Wielooknowe RSI w linii niedźwiedzia
  const rsiBearScore = (rsi7 < rsi14 ? (rsi14 - rsi7) / 20 : 0) +
                        (rsi14 < rsi21 ? (rsi21 - rsi14) / 20 : 0) +
                        (rsi21 < 50 ? (50 - rsi21) / 50 : 0)
  const R8_alignedBear = -rsiBearScore

  // R9: Nachylenie RSI (ciągłe)
  const R9_slope = rsiSlope / 5

  // R10: Silne nachylenie
  const R10_slopeStrong = rsiSlope / 10

  // R11: Ukryta dywergencja bycza — 1 jeśli jest, 0 jeśli nie ma
  const R11_hiddenBullish = rsiHDivBull === 1 ? 1 : 0

  // R14: Ukryta dywergencja niedźwiedzia — -1 jeśli jest, 0 jeśli nie ma
  const R14_hiddenBearish = rsiHDivBear === -1 ? -1 : 0

  // R15: Jawna dywergencja bycza — 1 jeśli jest, 0 jeśli nie ma
  const R15_explicitBullish = rsiExplicitBull === 1 ? 1 : 0

  // R16: Jawna dywergencja niedźwiedzia — -1 jeśli jest, 0 jeśli nie ma
  const R16_explicitBearish = rsiExplicitBear === -1 ? -1 : 0

  // R12: Średnie RSI ze wszystkich okresów (ciągła pozycja)
  const R12_avgRsi = (rsi7 + rsi14 + rsi21 + rsi28) / 4
  const R13_position = (50 - R12_avgRsi) / 50

  return {
    R1_Signal: R1_signal,        // ciągły: -1..+1
    R2_Above50: R2_above50,      // ciągły
    R3_Bearish: R3_bearish,      // ciągły
    R4_Bullish: R4_bullish,       // ciągły
    R5_Momentum: R5_momentum,     // ciągły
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
  }
}

const calcSMAVariants = (ind, price) => {
  if (!ind || !price) return {}
  const p = parseFloat(price)
  const sma12 = parseFloat(ind.sma12) || p
  const sma36 = parseFloat(ind.sma36) || p
  const sma98 = parseFloat(ind.sma98) || p
  const sma12_slope = parseFloat(ind.sma12_slope) || 0
  const sma36_slope = parseFloat(ind.sma36_slope) || 0
  const sma12_dist = parseFloat(ind.sma12_dist) || 0
  const sma36_dist = parseFloat(ind.sma36_dist) || 0

  // CIĄGŁA SKALA: dystans od SMA jako % ceny — bez clamp
  // S1-S3: Cena vs SMA (jak daleko od każdej SMA)
  const S1_aboveSma12 = (p - sma12) / (sma12 * 0.02) // ±2% = ±1
  const S2_aboveSma36 = (p - sma36) / (sma36 * 0.02)
  const S3_aboveSma98 = (p - sma98) / (sma98 * 0.02)

  // S4: Strefa między SMA12 a SMA36 — ciągła wartość
  // Blisko SMA12 (cena > sma12) = dodatni, Blisko SMA36 (cena < sma36) = ujemny
  const S4_inSmaZone = sma36 !== sma12
    ? (p - sma36) / (sma12 - sma36)
    : 0

  // S5-S7: Dystans od SMA jako nachylenie (ciągły)
  const S5_distFrom12 = sma12_dist / 2
  const S6_distFrom36 = sma36_dist / 2
  const S7_distStrong = sma12_dist / 5

  // S8: Średni dystans od wszystkich SMA (ciągły)
  const avgDist = (sma12_dist + sma36_dist) / 2
  const S8_avgDist = avgDist / 3

  // S9-S12: Crossovery (ciągła siła przy przecięciu)
  // Clamp: duże różnice przy silnych trendach psują scoring
  const S9_crossUp = Math.max(-10, Math.min(10, (p - sma12) / (sma12 * 0.005)))
  const S10_crossDown = Math.max(-10, Math.min(10, (sma12 - p) / (sma12 * 0.005)))
  const S11_goldenCross = Math.max(-10, Math.min(10, (sma12 - sma36) / (sma36 * 0.01)))
  const S12_deathCross = Math.max(-10, Math.min(10, (sma36 - sma12) / (sma36 * 0.01)))

  // S13-S15: Nachylenia SMA (ciągłe)
  const S13_slope12 = sma12_slope / 0.5
  const S14_slope36 = sma36_slope / 0.5
  const S15_slopesAgree = sma12_slope > 0 && sma36_slope > 0
    ? 0.5 : sma12_slope < 0 && sma36_slope < 0 ? -0.5
    : sma12_slope > 0 && sma36_slope < 0 ? 0.2 : -0.2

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
  }
}

const calcVWAPVariants = (ind, price) => {
  if (!ind || !price) return {}
  const p = parseFloat(price)
  const vwap = parseFloat(ind.vwap) || p
  const vwapUpper1 = parseFloat(ind.vwapUpper1) || p
  const vwapLower1 = parseFloat(ind.vwapLower1) || p
  const vwapUpper2 = parseFloat(ind.vwapUpper2) || p
  const vwapLower2 = parseFloat(ind.vwapLower2) || p
  // vwapStdDev może być bardzo małe (np. 0.1 dla BTC 15m) → używamy % ceny zamiast raw std dev
  const vwapStd = parseFloat(ind.vwapStdDev) || Math.abs(p * 0.002)
  const vwapRetest = ind.vwapRetest || false
  const vwapCrossAbove = ind.vwapCrossAbove || false
  const vwapCrossBelow = ind.vwapCrossBelow || false

  // V1: Direction — distance above/below VWAP as % of price (±0.02 = ±2% = ±1)
  const V1_aboveVwap = (p - vwap) / (p * 0.02)

  // V4: VWAP distance as % of price — continuous
  const V4_distFromVwap = (p - vwap) / (p * 0.02)

  // V5: Near VWAP — continuous strength (1.0 = at VWAP, 0 = 2% away)
  const V5_veryClose = Math.max(0, 1 - Math.abs(p - vwap) / (p * 0.04))

  // V8: Cross up strength — continuous by % distance after cross
  const V8_crossUp = vwapCrossAbove ? (p - vwap) / (p * 0.02) : 0

  // V9: Cross down strength — continuous by % distance after cross
  const V9_crossDown = vwapCrossBelow ? (vwap - p) / (p * 0.02) : 0

  // V10: Retest strength — continuous by proximity to VWAP
  const V10_retest = vwapRetest ? Math.max(0, 1 - Math.abs(p - vwap) / (p * 0.06)) : 0

  // V2: Upper band zone — continuous position 0→1 as price moves from VWAP to upper band
  const V2_inUpperBand = p >= vwapUpper1 ? 1 : p <= vwap ? -0.5 : (p - vwap) / (vwapUpper1 - vwap) * 0.5 - 0.5

  // V3: Lower band zone — continuous position 0→1 as price moves from VWAP to lower band
  const V3_inLowerBand = p <= vwapLower1 ? 1 : p >= vwap ? -0.5 : (vwap - p) / (vwap - vwapLower1) * 0.5 - 0.5

  // V6: Upper band pressure — continuous -1 to 0 as price approaches upper band from below
  const V6_upperBand = p >= vwapUpper1 ? -1 : p <= vwapUpper2 ? 0 : -(p - vwapUpper2) / (vwapUpper1 - vwapUpper2)

  // V7: Lower band support — continuous 0 to 1 as price approaches lower band from above
  const V7_lowerBand = p <= vwapLower1 ? 1 : p >= vwapLower2 ? 0 : (vwapLower2 - p) / (vwapLower2 - vwapLower1)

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
  }
}

const calcTDVariants = (ind) => {
  if (!ind) return {}
  const tdBuy = parseInt(ind.tdBuy) || 0
  const tdSell = parseInt(ind.tdSell) || 0

  // T1: Buy count normalized 0→+1 as tdBuy grows 0→9
  const T1_buyCount = Math.min(Math.max(tdBuy, 0), 9) / 9

  // T2: Sell count normalized 0→-1 as tdSell grows 0→9
  const T2_sellCount = -Math.min(Math.max(tdSell, 0), 9) / 9

  // T3: Buy exhaustion — continuous 0→+1 as tdBuy approaches 9, drops to 0 after
  const T3_buyExhausted = tdBuy >= 9 ? Math.min(1, (tdBuy - 8) * 2) : tdBuy >= 7 ? 0.5 : 0

  // T4: Sell exhaustion — continuous 0→-1 as tdSell approaches 9
  const T4_sellExhausted = tdSell >= 9 ? -Math.min(1, (tdSell - 8) * 2) : tdSell >= 7 ? -0.5 : 0

  // T5: Strong buy pressure — continuous 0→+1 for tdBuy 6-9
  const T5_buyStrong = tdBuy >= 6 ? (tdBuy - 5) / 4 : tdBuy >= 4 ? (tdBuy - 4) / 4 : 0

  // T6: Strong sell pressure — continuous 0→-1 for tdSell 6-9
  const T6_sellStrong = tdSell >= 6 ? -(tdSell - 5) / 4 : tdSell >= 4 ? -(tdSell - 4) / 4 : 0

  // T7: Net TD direction — continuous from -1 to +1
  const total = tdBuy + tdSell
  const T7_netTd = total === 0 ? 0 : (tdBuy - tdSell) / Math.max(total, 9)

  // T8: Early bull — continuous 0→+0.5 building up 4-9
  const T8_earlyBull = tdBuy >= 4 && tdBuy < 9 ? (tdBuy - 4) / 10 : 0

  // T9: Early bear — continuous 0→-0.5 building up 4-9
  const T9_earlyBear = tdSell >= 4 && tdSell < 9 ? -(tdSell - 4) / 10 : 0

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
  }
}

const calcOBVVariants = (ind) => {
  if (!ind) return {}
  const obv = parseFloat(ind.obv) || 0
  const obvSlope = parseFloat(ind.obvSlope) || 0

  // O1: OBV direction — continuous slope intensity
  const O1_obvUp = obvSlope / (Math.abs(obvSlope) + 1)

  // O2: Strong OBV direction — steeper threshold
  const O2_obvStrongUp = obvSlope / (Math.abs(obvSlope) + 2)

  // O3: OBV momentum — continuous intensity
  const O3_momentum = obvSlope / (Math.abs(obvSlope) + 3)

  // O4-O5: OBV divergence — continuous by strength if present, else 0
  const O4_explicitBullish = ind.obvDivergence === 'BULLISH' ? 1 : 0
  const O5_explicitBearish = ind.obvDivergence === 'BEARISH' ? -1 : 0

  return {
    O1_ObvUp: O1_obvUp,
    O2_ObvStrongUp: O2_obvStrongUp,
    O3_Momentum: O3_momentum,
    O4_ExplicitBullish: O4_explicitBullish,
    O5_ExplicitBearish: O5_explicitBearish,
  }
}

const calcADLVariants = (ind) => {
  if (!ind) return {}
  const adl = parseFloat(ind.adl) || 0
  const adlSlope = parseFloat(ind.adlSlope) || 0

  // A1: ADL direction — continuous slope intensity
  const A1_adlUp = adlSlope / (Math.abs(adlSlope) + 1)

  // A2: Strong ADL direction — steeper threshold
  const A2_adlStrongUp = adlSlope / (Math.abs(adlSlope) + 5)

  // A3: ADL momentum — continuous intensity
  const A3_momentum = adlSlope / (Math.abs(adlSlope) + 8)

  // A4-A5: ADL divergence
  const A4_explicitBullish = ind.adlDivergence === 'BULLISH' ? 1 : 0
  const A5_explicitBearish = ind.adlDivergence === 'BEARISH' ? -1 : 0

  return {
    A1_AdlUp: A1_adlUp,
    A2_AdlStrongUp: A2_adlStrongUp,
    A3_Momentum: A3_momentum,
    A4_ExplicitBullish: A4_explicitBullish,
    A5_ExplicitBearish: A5_explicitBearish,
  }
}

const calcPSARVariants = (ind, price) => {
  if (!ind || !price) return {}
  const p = parseFloat(price)
  const psar = parseFloat(ind.parabolicSAR) || p
  const psarTrend = ind.parabolicTrend  // 'up' or 'down'
  const psarSignal = ind.parabolicSignal  // 'long' or 'short'

  const dist = Math.abs(p - psar) / p
  const proximity = Math.max(0, 1 - dist / 0.01)  // 0-1 how close to PSAR (1% = 0)

  // P1: Trend up strength — directional magnitude
  const P1_trendUp = psarTrend === 'up' ? Math.max(0.3, 1 - dist * 50) : -Math.max(0.3, 1 - dist * 50)

  // P2: Trend down strength — directional magnitude
  const P2_trendDown = psarTrend === 'down' ? -Math.max(0.3, 1 - dist * 50) : Math.max(0.3, 1 - dist * 50)

  // P3: Long signal strength — continuous
  const P3_longSignal = psarSignal === 'long' ? (0.5 + proximity * 0.5) : psarTrend === 'up' ? proximity * 0.3 : 0

  // P4: Short signal strength — continuous
  const P4_shortSignal = psarSignal === 'short' ? -(0.5 + proximity * 0.5) : psarTrend === 'down' ? -proximity * 0.3 : 0

  // P5: Above PSAR — continuous distance
  const P5_abovePsar = (p - psar) / (psar || 1)

  // P6: Very close to PSAR — continuous proximity
  const P6_veryClose = Math.max(0, 1 - dist / 0.002)

  return {
    P1_TrendUp: P1_trendUp,
    P2_TrendDown: P2_trendDown,
    P3_LongSignal: P3_longSignal,
    P4_ShortSignal: P4_shortSignal,
    P5_AbovePsar: P5_abovePsar,
    P6_VeryClose: P6_veryClose,
  }
}

const calcPIVOTVariants = (ind, price) => {
  if (!ind || !price) return {}
  const p = parseFloat(price)
  const pivot = parseFloat(ind.pivot) || p
  const r1 = parseFloat(ind.r1) || p
  const r2 = parseFloat(ind.r2) || p
  const r3 = parseFloat(ind.r3) || p
  const s1 = parseFloat(ind.s1) || p
  const s2 = parseFloat(ind.s2) || p
  const s3 = parseFloat(ind.s3) || p

  // Pi1: Above pivot — continuous by distance
  const Pi1_abovePivot = (p - pivot) / (pivot || 1)

  // Pi2: Very close to pivot — continuous proximity
  const Pi2_veryClosePivot = Math.max(0, 1 - Math.abs(p - pivot) / (pivot * 0.005))

  // Pi3: Near R1 — continuous -1 to 0 as price approaches R1
  const distR1 = Math.abs(p - r1) / r1
  const Pi3_nearR1 = distR1 < 0.01 ? -Math.max(0, 1 - distR1 / 0.01) : 0

  // Pi4: Near R2 — continuous -1 to 0 as price approaches R2
  const distR2 = Math.abs(p - r2) / r2
  const Pi4_nearR2 = distR2 < 0.02 ? -Math.max(0, 1 - distR2 / 0.02) : 0

  // Pi5: Near/at R3 — continuous -1 when at/above R3
  const Pi5_atR3 = p >= r3 ? -1 : p >= r2 ? -(p - r2) / (r3 - r2) : 0

  // Pi6: Near S1 — continuous 0 to 1 as price approaches S1
  const distS1 = Math.abs(p - s1) / s1
  const Pi6_nearS1 = distS1 < 0.01 ? Math.max(0, 1 - distS1 / 0.01) : 0

  // Pi7: Near S2 — continuous 0 to 1 as price approaches S2
  const distS2 = Math.abs(p - s2) / s2
  const Pi7_nearS2 = distS2 < 0.02 ? Math.max(0, 1 - distS2 / 0.02) : 0

  // Pi8: Near/at S3 — continuous 0 to 1 when at/below S3
  const Pi8_atS3 = p <= s3 ? 1 : p <= s2 ? (s2 - p) / (s2 - s3) : 0

  // Pi9: Range position — continuous -1 (oversold) to +1 (overbought) within range
  const range = r1 - s1
  const Pi9_inRange = range > 0 ? ((p - s1) / range) * 2 - 1 : 0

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
  }
}

// ---- calcTFScore (port 1:1 z ScreenerTable.jsx ~1169) ----
export function legacyCalcTFScore(ind, price, symbol, timeframe = '1h') {
  if (!ind) return { buy: 0, sell: 0, total: 0, details: [] }
  let buy = 0, sell = 0
  const details = []
  const p = parseFloat(price) || 0
  void p

  // === BB variants (C1-C4 + A1-A3 + B1-B5 + D1-D2) ===
  const bbV = calcBBVariants(ind, price)
  const bbMult = typeof getBBMultiplier === 'function' ? getBBMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(bbV)) {
    if (key === 'percentB' || typeof val !== 'number') continue
    const score = val * bbMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'BB', variant: key, signal: val, mult: bbMult, score })
  }

  // === RSI variants ===
  const rsiV = calcRSIVariants(ind)
  const rsiMult = typeof getRSIMultiplier === 'function' ? getRSIMultiplier(symbol) : 1.0

  const variantKeyMap = {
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
  }

  for (const [key, val] of Object.entries(rsiV)) {
    if (key === 'R12_AvgRsi' || typeof val !== 'number') continue

    let direction = null
    const mappedVariant = variantKeyMap[key]
    if (mappedVariant) {
      const variantStats = getRSIVariantStats(symbol, mappedVariant, timeframe)
      if (variantStats) {
        // Decyzja A (16.10): wariant bez przewagi (wr < 50%) dostaje wagę 0.
        if (variantStats.wr < 50) continue
        direction = variantStats.direction
      }
    }

    // Fallback: jeśli variant nie istnieje w stats, użyj starej logiki (sign of val)
    if (!direction) {
      direction = val >= 0 ? 'BUY' : 'SELL'
    }

    const score = val * rsiMult
    if (direction === 'BUY') {
      buy += Math.abs(score)
    } else {
      sell += Math.abs(score)
    }
    details.push({ indicator: 'RSI', variant: key, signal: val, mult: rsiMult, score, direction })
  }

  // === SMA variants ===
  const smaV = calcSMAVariants(ind, price)
  const smaMult = typeof getSMAMultiplier === 'function' ? getSMAMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(smaV)) {
    if (typeof val !== 'number') continue
    const score = val * smaMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'SMA', variant: key, signal: val, mult: smaMult, score })
  }

  // === VWAP variants ===
  const vwapV = calcVWAPVariants(ind, price)
  const vwapMult = typeof getVWAPMultiplier === 'function' ? getVWAPMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(vwapV)) {
    if (typeof val !== 'number') continue
    const score = val * vwapMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'VWAP', variant: key, signal: val, mult: vwapMult, score })
  }

  // === TD variants ===
  const tdV = calcTDVariants(ind)
  const tdMult = typeof getTDMultiplier === 'function' ? getTDMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(tdV)) {
    if (typeof val !== 'number') continue
    const score = val * tdMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'TD', variant: key, signal: val, mult: tdMult, score })
  }

  // === OBV variants ===
  const obvV = calcOBVVariants(ind)
  const obvMult = typeof getOBVMultiplier === 'function' ? getOBVMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(obvV)) {
    if (typeof val !== 'number') continue
    const score = val * obvMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'OBV', variant: key, signal: val, mult: obvMult, score })
  }

  // === ADL variants ===
  const adlV = calcADLVariants(ind)
  const adlMult = typeof getADLMultiplier === 'function' ? getADLMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(adlV)) {
    if (typeof val !== 'number') continue
    const score = val * adlMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'ADL', variant: key, signal: val, mult: adlMult, score })
  }

  // === PSAR variants ===
  const psarV = calcPSARVariants(ind, price)
  const psarMult = typeof getPSARMultiplier === 'function' ? getPSARMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(psarV)) {
    if (typeof val !== 'number') continue
    const score = val * psarMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'PSAR', variant: key, signal: val, mult: psarMult, score })
  }

  // === PIVOT variants ===
  const pivotV = calcPIVOTVariants(ind, price)
  const pivotMult = typeof getPIVOTMultiplier === 'function' ? getPIVOTMultiplier(symbol) : 1.0
  for (const [key, val] of Object.entries(pivotV)) {
    if (typeof val !== 'number') continue
    const score = val * pivotMult
    if (score > 0) buy += score
    else if (score < 0) sell += Math.abs(score)
    details.push({ indicator: 'PIVOT', variant: key, signal: val, mult: pivotMult, score })
  }

  const total = Math.round((buy - sell) * 100) / 100
  return { buy: Math.round(buy * 100) / 100, sell: Math.round(sell * 100) / 100, total, details }
}

// ---- aggregateAllVariants (port 1:1 z ScreenerTable.jsx ~1329) ----
export function legacyAggregateAllVariants(allIndicators, type, symbol, price) {
  if (!allIndicators) return { buy: 0, sell: 0, total: 0 }
  const relevantTfs = type === 'scalp' ? ['15m', '1h'] : ['3h', '1d']
  let totalBuy = 0, totalSell = 0
  const tfW = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 }
  let weightedTotal = 0
  for (const tf of relevantTfs) {
    const ind = allIndicators._raw && allIndicators._raw[tf]
    if (!ind) continue
    const result = legacyCalcTFScore(ind, price, symbol, tf)
    const w = tfW[tf] || 1
    totalBuy += result.buy * w
    totalSell += result.sell * w
    weightedTotal += result.total * w
  }
  const total = Math.round(weightedTotal * 100) / 100
  return { buy: Math.round(totalBuy * 100) / 100, sell: Math.round(totalSell * 100) / 100, total }
}
