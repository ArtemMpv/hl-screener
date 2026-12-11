/**
 * Screener Table - Token, Price, 24h%, Vol (SPOT/PERP), Today vs 1y (SPOT/PERP)
 * Rozwijane wiersze z 3 kolumnami timeframe (15m, 1h, 1d)
 */
import { API_BACKEND } from './config'
import { getTDScore, tdStats, getTDMultiplier } from './td-stats'
import { getPSARScore, psarStats, getPSARMultiplier } from './psar-stats'
import { getADLScore, adlStats, getADLMultiplier } from './adl-stats'
import { getBBMultiplier, bbStats } from './bb-stats'
import { getRSIMultiplier, rsiStats, getRSIVariantStats } from './rsi-stats'
import { getSMAMultiplier, smaStats } from './sma-stats'
import { getVWAPMultiplier, vwapStats } from './vwap-stats'
import { getPIVOTMultiplier, pivotStats } from './pivot-stats'
import { getOBVMultiplier, obvStats } from './obv-stats'

import { useMemo, useState, useEffect, useRef } from 'react'
import TradingViewWidget from './components/TradingViewWidget'
// import CandleChart from './components/CandleChart'
import { aggregateAllVariantsWithConfig, calcTFScoreWithConfig, DEFAULT_SCORING_CONFIG, calcThreeAxes } from './scoringEngine.js'
import { publishScalpSwing } from './marketRegistry'
import { planLegs, fmtFundingPct, fmtPrice, fmtPosInRange, fmtDistAtr, LEVEL_PERIODS,
  groupPaperByToken, paperCellLabel, paperSortRank, paperDetailFields, paperTooltip } from './layers'
  
  const API = () => window.location.origin?.replace(':3000',':54450') || `${API_BACKEND}`

// Lista tokenów: z /sources (= universe HL), nie z hardkodu

// ===== HELPER: Oblicz score z wskaźnika (używany w kolumnie Technicals i rozwiniętym wierszu)
const calcScore = (ind, currentPrice, timeframe = '1h', symbol = '') => {
  if (!ind || (!ind.sma12 && !ind.sma36)) return { buy: 0, sell: 0, total: 0 }
  let buy = 0, sell = 0
  const curr = currentPrice || 0
  
  // Wagi zależne od timeframe (SMA zamiast EMA, bez ADX)
  const w = {
    '15m': { rsi: 2.5, vwap: 2.5, bb: 1.5, sma21: 1.5, sma50: 0.75, sma200: 0.25, adl: 1.5 },
    '1h': { rsi: 2.5, vwap: 2.5, bb: 1.5, sma21: 1.5, sma50: 0.75, sma200: 0.25, adl: 1.5 },
    '3h': { rsi: 2.5, vwap: 2.5, bb: 1.5, sma21: 1, sma50: 1, sma200: 0.5, adl: 1.5 },
    '1d': { rsi: 2, vwap: 2, bb: 2, sma21: 1.5, sma50: 1, sma200: 0.5, adl: 2 },
    '1d+': { rsi: 1.5, vwap: 1.5, bb: 2, sma21: 1, sma50: 1, sma200: 2, adl: 2 },
  }
  const wg = w[timeframe] || w['1h']
  
  // ADX - USUNIĘTY (nieskuteczny w krypto)
  
  // SMA (zastępuje EMA)
  const sma21 = parseFloat(ind.sma12 || ind.sma36), sma50 = parseFloat(ind.sma50), sma200 = parseFloat(ind.sma360)
  
  // Waga TF dla crossovera (domyślna +3 dla wszystkich TF)
  // ponytail: defer until needed - per-token stats history not available yet
  const crossoverWeight = 3
  
  // Pozycja ceny względem SMA (kierunek trendu)
  if (curr > sma21 && sma21 > sma50 && sma50 > sma200) {
    // Silny BULL: cena > SMA21 > SMA50 > SMA200
    buy += 5
    // Crossover bonus (SMA50 > SMA200)
    buy += crossoverWeight
  } else if (curr < sma21 && sma21 < sma50 && sma50 < sma200) {
    // Silny BEAR: cena < SMA21 < SMA50 < SMA200
    sell += 5
    // Crossover bonus (SMA50 < SMA200)
    sell += crossoverWeight
  } else if (sma50 > sma200) {
    // BULL: SMA50 > SMA200 (golden cross)
    buy += crossoverWeight
  } else if (sma50 < sma200) {
    // BEAR: SMA50 < SMA200 (death cross)
    sell += crossoverWeight
  } else {
    // Między SMA - kontynuacja
    const d21 = curr > 0 && sma21 > 0 ? ((curr - sma21)/sma21*100) : 0
    if (d21 > 0) buy += Math.min(Math.abs(d21)*wg.sma21/2, wg.sma21); else sell += Math.min(Math.abs(d21)*wg.sma21/2, wg.sma21)
  }
  
  // RSI z wagą TF (wyższy TF = więcej punktów)
  const tfWeightsRSI = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 }
  const rsiWeight = tfWeightsRSI[timeframe] || 2
  const rsi = parseFloat(ind.rsi)
  
  // RSI < 30 = silny oversold (skuteczność ~54-58%)
  if (rsi < 30) buy += 4 * rsiWeight
  // RSI > 70 = silny overbought (skuteczność ~45-48%)
  else if (rsi > 70) sell += 1 * rsiWeight
  else if (rsi < 40) buy += 2 * rsiWeight
  else if (rsi > 60) sell += 1 * rsiWeight
  else if (rsi > 50) buy += 0.3; else sell += 0.3
  
  // RSI Divergence - BULLISH = bardzo silne (74%!), BEARISH = słabe (26%)
  // ponytail: defer until needed - per-token stats history not available yet
  if (ind.rsiDivergence === 'BULLISH') buy += 10 * rsiWeight
  if (ind.rsiDivergence === 'BEARISH') sell += 1 * rsiWeight
  
  // VWAP + wolumen (statystyki: VWAP+vol = 60-100%)
  const vwap = parseFloat(ind.vwap), dv = ((curr - vwap)/vwap*100)
  const currVol = parseFloat(ind.currentVolume) || 0
  const avgVol = parseFloat(ind.avgVolume) || 1
  const volRatio = currVol / avgVol
  
  // VWAP + wysoki wolumen (>2x) = bardzo silny sygnał
  if (volRatio > 1.7) {
    // Silny sygnał (60-100% skuteczność)
    if (dv > 0) buy += 8; else sell += 8
  } else {
    // Słaby sygnał (~53% skuteczność)
    if (dv > 0) buy += Math.min(dv*wg.vwap/2, wg.vwap); else sell += Math.min(Math.abs(dv)*wg.vwap/2, wg.vwap)
  }
  
  // BB VARIANTS — Faza 1 (C1-C4, A1-A3, B1-B5, D1-D2) + backward compat
  // Każdy wariant → sygnał ciągły -1.0 do +1.0; + = LONG, - = SHORT
  const tfWeightsBB = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 }
  const bbWeight = tfWeightsBB[timeframe] || 2
  const bbu = parseFloat(ind.bbUpper) || 0, bbl = parseFloat(ind.bbLower) || 0
  const bbm = parseFloat(ind.bbMiddle) || 0, bbWidth = parseFloat(ind.bbWidth) || 0
  const range = bbu - bbl
  const pos = range > 0 ? Math.min(Math.max((curr - bbl) / range * 100, 0), 100) : 50

  // GRUPA C — POZYCJA CENY W PASMACH (priorytet 1)
  if (pos > 80) sell += 3 * bbWeight
  else if (pos > 60) sell += 1 * bbWeight
  else if (pos < 20) buy += 3 * bbWeight
  else if (pos < 40) buy += 1 * bbWeight

  // GRUPA A — SQUEEZE (bbWidth < 3 = squeeze)
  const isSqueeze = bbWidth < 3
  if (isSqueeze) { buy += 1 * bbWeight; sell += 1 * bbWeight }

  // GRUPA B — BREAKOUT (cena poza pasmami)
  if (pos < 0) buy += 5 * bbWeight
  else if (pos > 100) sell += 5 * bbWeight

  // GRUPA D — BANDWIDTH (głęboki squeeze)
  if (isSqueeze && bbWidth < 2) { buy += 1 * bbWeight; sell += 1 * bbWeight }
  
  // Pivots - poziomy S/R (tylko 15m i 1h mają sens)
  // Tylko TF 15m i 1h - pivot obliczany z dziennego zamknięcia
  const tfWeightsPivot = { '15m': 1, '1h': 1, '3h': 0, '1d': 0 }
  const pivotWeight = tfWeightsPivot[timeframe] || 0
  
  if (pivotWeight > 0) {
    const pp = parseFloat(ind.pivot), r1 = parseFloat(ind.r1), s1 = parseFloat(ind.s1)
    const r2 = parseFloat(ind.r2), s2 = parseFloat(ind.s2), r3 = parseFloat(ind.r3), s3 = parseFloat(ind.s3)
    
    if (curr && s3 && curr > s3) {
      // Cena przy S3 = silne wsparzenie = BUY
      buy += 3 * pivotWeight
    } else if (curr && s2 && curr > s2 && curr < s3) {
      buy += 2 * pivotWeight
    } else if (curr && s1 && curr > s1 && curr < s2) {
      buy += 1 * pivotWeight
    }
    
    if (curr && r3 && curr < r3) {
      // Cena przy R3 = silny opór = SELL
      sell += 3 * pivotWeight
    } else if (curr && r2 && curr < r2 && curr > r3) {
      sell += 2 * pivotWeight
    } else if (curr && r1 && curr < r1 && curr > r2) {
      sell += 1 * pivotWeight
    }
  }
  
  // Divergences (zawsze 5)
  if (ind.rsiDivergence === 'BULLISH') buy += 5; if (ind.rsiDivergence === 'BEARISH') sell += 5
  if (ind.obvDivergence === 'BULLISH') buy += 5; if (ind.obvDivergence === 'BEARISH') sell += 5
  if (ind.adlDivergence === 'BULLISH') buy += 5; if (ind.adlDivergence === 'BEARISH') sell += 5

  
  // TD Sequential (~42% średnia - niska skuteczność!)
  // Tylko setup 9 jest wart uwagi
  // Mnożnik per-token na podstawie statystyk
  const tfWeightsTD = { '15m': 1, '1h': 1, '3h': 2, '1d': 3 }
  const tdWeight = tfWeightsTD[timeframe] || 1
  const tokenMult = getTDScore(symbol) // per-token multiplier: 0.5-3x
  if (ind.tdBuy >= 9) buy += 3 * tdWeight * tokenMult
  if (ind.tdSell >= 9) sell += 3 * tdWeight * tokenMult
  
  // Pivot Points - czy jesteśmy blisko wsparcia/oporu?
  const pp = parseFloat(ind.pivot), r1 = parseFloat(ind.r1), s1 = parseFloat(ind.s1)
  if (curr && pp) {
    const distR1 = (r1 - curr) / curr * 100
    const distS1 = (curr - s1) / curr * 100
    if (distR1 < 1) sell += 2; else if (distR1 < 2) sell += 1
    if (distS1 < 1) buy += 2; else if (distS1 < 2) buy += 1
  }
  
  // ADL (akumulacja/dystrybucja) - najskuteczniejszy wskaźnik
  const adlVal = parseInt(ind.adl || 0)
  const adlMult = getADLScore(symbol)
  if (adlVal > 0) buy += 5 * adlMult; else if (adlVal < 0) sell += 5 * adlMult
  
  return { buy, sell, total: Math.round((buy - sell)*10)/10 }
}

// ===== HELPER: Oblicz score ZMIANY TRENDU (dla sortowania "Zmiana Trendu")
// Timeframe: 3h, używamy RSI, BB, Parabolic SAR, OBV, Stochastic, SMA

// === BB VARIANTS (Group C - Position in Bands) ===
// C1: Upper 20% = SHORT, C2: Lower 20% = LONG, C3: Middle = NEUTRAL, C4: Continuous %B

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

const calcTrendChange = (ind, currentPrice, symbol = '') => {
  if (!ind || !ind.sma12 && !ind.sma36) return { changeScore: 0, direction: null, signals: [] }
  let score = 0
  const signals = []
  const curr = currentPrice || parseFloat(ind.sma12 || ind.sma36) || 0
  
  // RSI - oversold/overbought
  const rsi = parseFloat(ind.rsi)
  if (rsi < 30) { score += 3; signals.push('RSI OS') }
  else if (rsi > 70) { score += 3; signals.push('RSI OB') }
  else if (rsi < 40) { score += 1; signals.push('RSI <40') }
  else if (rsi > 60) { score += 1; signals.push('RSI >60') }
  
  // RSI Divergence
  if (ind.rsiDivergence === 'BULLISH') { score += 5; signals.push('RSI DIV+') }
  if (ind.rsiDivergence === 'BEARISH') { score += 5; signals.push('RSI DIV-') }
  
  // OBV Divergence (tylko odwrócenie)
  if (ind.obvDivergence === 'BULLISH') { score += 5; signals.push('OBV DIV+') }
  if (ind.obvDivergence === 'BEARISH') { score += 5; signals.push('OBV DIV-') }
  
  // ADL - USUNIĘTY z Zmiana (to kierunek, nie odwrócenie)
  
  // Parabolic SAR - USUNIĘTY z Zmiana (to kierunek, nie odwrócenie)
  

  
  // Stochastic
  const stochK = parseFloat(ind.stochK)
  if (stochK < 20) { score += 2; signals.push('STOCH OS') }
  else if (stochK > 80) { score += 2; signals.push('STOCH OB') }
  
  // Bollinger Bands - czy przy granicach?
  let posBB = 50
  const bbu = parseFloat(ind.bbUpper), bbl = parseFloat(ind.bbLower), bbm = parseFloat(ind.bbMiddle)
  if (bbu && bbl && curr) {
    const range = bbu - bbl
    if (range !== 0) {
      posBB = (curr - bbl) / range * 100
      // Przełamanie BB - najwyższy priorytet
      if (posBB < 0) { score += 5; signals.push('BB BREAK ↓') }
      else if (posBB > 100) { score += 5; signals.push('BB BREAK ↑') }
      else if (posBB < 15) { score += 3; signals.push('BB dolna') }
      else if (posBB > 85) { score += 3; signals.push('BB górna') }
      else if (posBB < 25) { score += 1; signals.push('BB <25%') }
      else if (posBB > 75) { score += 1; signals.push('BB >75%') }
    }
  }
  
  // Pivots - blisko oporu/wsparcia = potencjał odwrócenia
  // Tylko 15m i 1h mają sens
  const pp = parseFloat(ind.pivot), r1 = parseFloat(ind.r1), s1 = parseFloat(ind.s1)
  if (pp && curr) {
    const distToR1 = r1 ? Math.abs((curr - r1) / r1 * 100) : 999
    const distToS1 = s1 ? Math.abs((curr - s1) / s1 * 100) : 999
    const distToPP = Math.abs((curr - pp) / pp * 100)
    
    // Blisko oporu (R1) = potencjał spadku
    if (distToR1 < 2) { score += 3; signals.push('PIVOT-opór blisko') }
    // Blisko wsparcia (S1) = potencjał wzrostu
    else if (distToS1 < 2) { score += 3; signals.push('PIVOT-wsparcie blisko') }
    // Blisko PP = niepewność
    else if (distToPP < 1) { score += 1; signals.push('PIVOT-PP blisko') }
  }
  
  // Kierunek: + = buy (cena w górę), - = sell (cena w dół)
  let direction = null
  if (ind.rsiDivergence === 'BULLISH' || ind.obvDivergence === 'BULLISH' || 
      ind.parabolicSignal === 'BUY' || (rsi < 30) || (stochK < 20) || 
      (bbu && bbl && curr && curr < bbl * 1.1)) {
    direction = 'LONG'  // sygnał na wzrost
  }
  if (ind.rsiDivergence === 'BEARISH' || ind.obvDivergence === 'BEARISH' || 
      ind.parabolicSignal === 'SELL' || (rsi > 70) || (stochK > 80) ||
      (bbu && bbl && curr && curr > bbu * 0.9)) {
    direction = direction === 'LONG' ? 'FLAT' : 'SHORT'  // sygnał na spadek
  }
  
  return { changeScore: score, direction, signals: signals.join(', ') }
}

// ===== HELPER: Oblicz SIŁĘ TRENDU (dla kolumny "Trend")
// Używa: SMA, ADL, Parabolic SAR - czyli co napędza cenę w górę/dół
const calcTrendStrength = (ind, currentPrice, symbol = '') => {
  if (!ind || (!ind.sma12 && !ind.sma36)) return { trendScore: 0, direction: null, signals: [] }
  let score = 0
  const signals = []
  const curr = currentPrice || parseFloat(ind.sma12 || ind.sma36) || 0
  
  // SMA pozycja - kierunek trendu
  const sma21 = parseFloat(ind.sma12 || ind.sma36), sma50 = parseFloat(ind.sma50), sma200 = parseFloat(ind.sma360)
  if (curr > sma21 && sma21 > sma50 && sma50 > sma200) {
    score += 10; signals.push('SMA up')
  } else if (curr < sma21 && sma21 < sma50 && sma50 < sma200) {
    score -= 10; signals.push('SMA down')
  } else if (curr > sma21 && sma21 > sma50) {
    score += 5; signals.push('SMA 21>50')
  } else if (curr < sma21 && sma21 < sma50) {
    score -= 5; signals.push('SMA 21<50')
  }
  
  // Golden/Death Cross
  if (sma50 > 0 && sma200 > 0 && sma50 > sma200 && curr > sma21) { score += 5; signals.push('Golden') }
  if (sma50 > 0 && sma200 > 0 && sma50 < sma200 && curr < sma21) { score -= 5; signals.push('Death') }
  
  // ADL kierunek (akumulacja = trend w górę)
  const adlVal = parseInt(ind.adl || 0)
  const adlMult = getADLScore(symbol)
  if (adlVal > 0) { score += 5 * adlMult; signals.push('ADL+') }
  else if (adlVal < 0) { score -= 5 * adlMult; signals.push('ADL-')
  }
  
  // Parabolic SAR kierunek
  const psarMult = getPSARScore(symbol)
  if (ind.parabolicSignal === 'BUY') { score += 5 * psarMult; signals.push('PSAR+') }
  if (ind.parabolicSignal === 'SELL') { score -= 5 * psarMult; signals.push('PSAR-')
  }
  
  // TD Sequential kierunek
  const tfWeightsTD = { '15m': 1, '1h': 1, '3h': 2, '1d': 3 }
  const tdWeight = tfWeightsTD['3h']
  const tokenMult = getTDScore(symbol)
  if (ind.tdBuy >= 5) { score += 2 * tdWeight * tokenMult; signals.push(`TD+${ind.tdBuy}`) }
  if (ind.tdSell >= 5) { score -= 2 * tdWeight * tokenMult; signals.push(`TD-${ind.tdSell}`) }
  
  // Kierunek końcowy
  let direction = score > 5 ? 'LONG' : score < -5 ? 'SHORT' : 'FLAT'
  
  return { trendScore: score, direction, signals: signals.join(', ') }
}

const styles = {
  tableWrap: { overflowX: 'visible', padding: '0 10px', width: '100%', minWidth: '1400px' },
  table: { width: '100%', minWidth: '1400px', borderCollapse: 'collapse', fontSize: '12px' },
  th: { textAlign: 'left', padding: '8px 6px', borderBottom: '1px solid #30363d', color: '#8b949e', fontWeight: '500', whiteSpace: 'nowrap' },
  td: { padding: '8px 6px', borderBottom: '1px solid #21262d' },
  row: { background: '#0d1117', cursor: 'pointer' },
  rowExpanded: { background: '#161b22' },
  empty: { padding: '40px', textAlign: 'center', color: '#8b949e' },
}

// === TRIAGE DRILL-DOWN (SPEC-TRIAGE-SYGNALOW §5, sekcje A-E) ===
// Panel w rozwinietym wierszu: struktura w jezyku Billa, kontekst tokenu,
// kontekst rynku, historia + trafnosc per etap, "dlaczego nie ma alertu".
function TriageDrillPanel({ symbol, marketContext, snapshotUtc }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)

  useEffect(() => {
    let alive = true
    setData(null); setErr(null)
    fetch(`${API()}/triage/drill?token=${encodeURIComponent(symbol)}`)
      .then(r => r.ok ? r.json() : Promise.reject('HTTP ' + r.status))
      .then(d => { if (alive) setData(d) })
      .catch(e => { if (alive) setErr(String(e && e.message ? e.message : e)) })
    return () => { alive = false }
  }, [symbol])

  const tier = data?.tier || '—'
  const tierColor = tier === 'T2' ? '#f85149' : tier === 'T1' ? '#d29922' : '#8b949e'
  const SECTIONS = [
    ['A', 'Struktura — odczyt w języku Billa'],
    ['B', 'Kontekst tokenu'],
    ['C', 'Kontekst rynku'],
    ['D', 'Historia i trafność per etap'],
    ['E', 'Dlaczego nie ma alertu'],
  ]

  return (
    <div style={{marginTop: '8px', border: '1px solid #30363d', borderRadius: '6px',
                 padding: '8px 10px', background: '#0d1117'}}>
      <div style={{display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', marginBottom: '6px'}}>
        <strong style={{color: '#00d9ff'}}>TRIAGE — kontekst sygnału</strong>
        {data && (
          <>
            <span style={{padding: '1px 7px', borderRadius: '4px', fontSize: '11px', fontWeight: 'bold',
                          color: tierColor, background: tierColor + '22', border: `1px solid ${tierColor}55`}}>
              {tier} · score_q {data.score_q != null ? data.score_q : '—'}/100
            </span>
            {data.side && (
              <span style={{fontSize: '11px', fontWeight: 'bold', color: data.side === 'LONG' ? '#7ee787' : '#f85149'}}>
                {data.side} {data.tf || ''}
              </span>
            )}
            {(data.triggers || []).map(tr => (
              <span key={tr} style={{padding: '1px 6px', borderRadius: '3px', fontSize: '10px',
                                     fontWeight: 'bold', color: '#f0883e', background: '#f0883e22'}}>{tr}</span>
            ))}
            {data.beta_only && (
              <span style={{fontSize: '10px', color: '#d29922'}}>beta rynku — T2 zablokowane</span>
            )}
            <span style={{fontSize: '10px', color: '#8b949e'}}>
              progi 40/75: {data.thresholds?.status || 'unverified'} · Telegram: WYŁĄCZONY (bramka kalibracyjna)
            </span>
          </>
        )}
        {snapshotUtc && <span style={{fontSize: '10px', color: '#484f58'}}>snapshot {snapshotUtc}</span>}
      </div>
      {data?.components && (
        <div style={{fontSize: '10px', color: '#8b949e', marginBottom: '6px'}}>
          składniki: struktura {data.components.structure}/25 · warstwy {data.components.layers}/20 ·
          {' '}ekstremum {data.components.extreme}/15 · TF {data.components.tf}/15 ·
          {' '}geometria {data.components.geometry}/15 · kontekst {data.components.context}/10
          {marketContext ? ` · rynek context_score ${marketContext.score}/10` : ''}
        </div>
      )}
      {err && <div style={{color: '#f85149', fontSize: '11px'}}>triage: {err}</div>}
      {!data && !err && <div style={{color: '#8b949e', fontSize: '11px'}}>triage: liczę…</div>}
      {data && (
        <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px'}}>
          {SECTIONS.map(([k, title]) => (
            <div key={k} style={{gridColumn: (k === 'A' || k === 'E') ? '1 / -1' : 'auto',
                                 background: '#161b22', border: '1px solid #21262d',
                                 borderRadius: '4px', padding: '6px 8px'}}>
              <div style={{fontSize: '10px', color: '#8b949e', fontWeight: 'bold', marginBottom: '3px'}}>
                {k}. {title}
              </div>
              {(data.sections?.[k] || []).map((line, i) => (
                <div key={i} style={{fontSize: '11px', fontFamily: 'monospace', lineHeight: '1.45',
                                     color: (k === 'E' && tier !== 'T2') ? '#d29922' : '#e6edf3'}}>{line}</div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// SPIECIE (t_e71e552f): kolumna `obs` = liczba obserwacji na tokenie; klik prowadzi
// do sekcji OBSERWACJE z filtrem na token. Klucze tokenow bywaja w roznej wielkosci
// (HIP-3: kPEPE vs KPEPE), dlatego szukamy po obu wariantach.
const obsLookup = (map, sym) => {
  if (!map || !sym) return null
  return map[sym] || map[String(sym).toUpperCase()] || map[String(sym).toLowerCase()] || null
}


// ── KOLUMNY KARTY UI 2/2 (30.11.2026) ─────────────────────────────────────
// Osie score (trend/extremity/flow) przychodza z JEDNEGO batcha
// `/api/v1/score/batch`; kolor: >= +25 zielony, <= -25 czerwony, inaczej szary.
const axisColor = (v) => (v >= 25 ? '#3fb950' : v <= -25 ? '#f85149' : '#8b949e')
const axisBg = (v) => (v >= 25 ? '#23863622' : v <= -25 ? '#da363322' : '#21262d')

function AxisCell({ v, title, hint }) {
  const n = Number(v)
  if (v == null || !Number.isFinite(n)) {
    return <span style={{ color: '#6e7681', fontSize: '11px' }} title={title}>—</span>
  }
  const c = axisColor(n)
  return (
    <span title={title} style={{
      padding: '2px 6px', borderRadius: 4, background: axisBg(n), color: c,
      fontWeight: 700, fontSize: '11px', border: `1px solid ${c}44`, fontFamily: 'monospace',
    }}>
      {hint || ''}{n > 0 ? '+' : ''}{n.toFixed(1)}
    </span>
  )
}

const MISS = <span style={{ color: '#6e7681', fontSize: '11px' }}>—</span>

function SectorCell({ sector, label }) {
  if (!sector) return <span style={{ color: '#6e7681', fontSize: '10px', fontStyle: 'italic' }} title="token bez sektora w /money-flow">INNE</span>
  return <span title={label || sector} style={{ fontSize: '10px', color: '#c9d1d9', fontFamily: 'monospace' }}>{sector}</span>
}

function PriceCell({ price }) {
  const s = fmtPrice(price)
  return s ? <span style={{ fontFamily: 'monospace', fontSize: '11px', color: '#e6edf3' }}>{s}</span> : MISS
}

function FundingCell({ rate }) {
  const s = fmtFundingPct(rate)
  if (!s) return MISS
  const n = Number(rate)
  const c = n > 0 ? '#3fb950' : n < 0 ? '#f85149' : '#8b949e'
  return <span title={`funding ${s} za 1h (z /hl-funding)`} style={{ fontFamily: 'monospace', fontSize: '10px', color: c }}>{s}</span>
}

/** PLAN (↑/↓): strona (near_side), trigger, d_near w ATR. actionable=false => — */
function PlanCell({ plan }) {
  if (!plan) return MISS
  if (plan.actionable !== true) {
    return <span title={plan.plan_reason || 'plan niewykonalny (actionable=false)'} style={{ color: '#6e7681', fontSize: '11px' }}>—</span>
  }
  const legs = planLegs(plan)
  const col = legs.side === 'LONG' ? '#3fb950' : '#f85149'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.25 }}>
      <span style={{ color: col, fontWeight: 700, fontSize: '11px' }}>
        {legs.arrow} {legs.side} <span style={{ color: '#8b949e', fontWeight: 400, fontSize: '9px' }}>{plan.tf}</span>
      </span>
      <span style={{ color: '#c9d1d9', fontFamily: 'monospace', fontSize: '10px' }}>{fmtPrice(legs.trigger) || '—'}</span>
      <span style={{ color: '#8b949e', fontSize: '9px' }}>
        {plan.d_near == null ? '' : `${Number(plan.d_near).toFixed(2)} ATR`}
      </span>
    </div>
  )
}

function RrCell({ plan }) {
  const v = Number(plan?.rr_best)
  if (!plan || !Number.isFinite(v)) return MISS
  return (
    <span title={`rr_best z planu ${plan.tf}`} style={{
      fontFamily: 'monospace', fontSize: '11px', fontWeight: 700,
      color: v >= 1.5 ? '#3fb950' : v >= 1 ? '#d29922' : '#8b949e',
    }}>{v.toFixed(2)}</span>
  )
}

/** BB: najnowszy POTWIERDZONY sygnal, max 1 na token: „↓ 3h” */
function BbCell({ bb }) {
  if (!bb) return MISS
  const up = String(bb.side || '').toUpperCase() === 'LONG'
  return (
    <span title={`BB confirmed · ${bb.side} · ${bb.tf} · pctB ${Number(bb.pct_b ?? 0).toFixed(2)}`}
      style={{ fontFamily: 'monospace', fontSize: '11px', fontWeight: 700, color: up ? '#3fb950' : '#f85149' }}>
      {up ? '↑' : '↓'} {bb.tf}
    </span>
  )
}

/**
 * POZIOMY (karta t_9d29ffc9) — kolumna OPISOWA przy PLAN / RR.
 *
 * Wartość = `pos_in_range` kubla D / W / M (0 = dołek kubla, 1 = szczyt).
 * Tooltip: `dist_open_atr` każdego okresu (np. „dist_open_atr_M −6,05 ATR”).
 *
 * ZASADY: to POZIOM ODNIESIENIA, nie sygnał — nic z tego nie wchodzi do score.
 * Brak okresu w pliku (26 tokenów nie ma `Y`) => `—`. Puste NIGDY nie jest „0”.
 */
function LevelsCell({ levels }) {
  if (!levels) return MISS
  const shown = ['D', 'W', 'M']
  const segs = shown.map(per => {
    const pos = fmtPosInRange(levels[per]?.pos_in_range)
    return `${per} ${pos ?? '—'}`
  })
  const anyData = shown.some(per => fmtPosInRange(levels[per]?.pos_in_range) != null)
  if (!anyData) return MISS
  const tip = LEVEL_PERIODS.map(per => {
    const p = levels[per]
    if (!p) return `${per}: — (brak historii kubla)`
    const pos = fmtPosInRange(p.pos_in_range) ?? '—'
    const atr = fmtDistAtr(p.dist_open_atr)
    return `${per}: pos_in_range ${pos}${atr != null ? ` · dist_open_atr ${atr} ATR` : ''}`
  }).join('\n')
    + `\npoziom odniesienia (nie sygnał) · cena = close zamkniętej 1d · as_of ${levels.as_of || '—'}`
  return (
    <span data-testid="levels-cell" title={tip} style={{ fontFamily: 'monospace', fontSize: '10px', color: '#c9d1d9' }}>
      {segs.join(' · ')}
    </span>
  )
}

/**
 * Pivoty 3h/1d (12 najbliższych cenie) — pokazywane w ROZWINIĘTYM wierszu tabeli.
 * Pola: kind, price, touches, last_touch_utc, dist_atr_tf. To warstwa opisowa.
 */
function LevelsPivotsPanel({ symbol, levels }) {
  if (!levels) {
    return (
      <div data-testid="levels-panel" style={{ color: '#6e7681', fontSize: '11px', marginBottom: '8px' }}>
        POZIOMY: brak wpisu dla {symbol} w /api/v1/levels — —
      </div>
    )
  }
  const pv = levels.pivots || {}
  const cellTf = (tf) => {
    const list = Array.isArray(pv[tf]) ? pv[tf] : []
    return (
      <div style={{ minWidth: '260px' }}>
        <div style={{ fontSize: '10px', color: '#8b949e', marginBottom: '3px' }}>
          PIVOTY {tf} — {list.length} najbliższych cenie
        </div>
        {list.length === 0 ? (
          <span style={{ color: '#6e7681', fontSize: '11px' }}>—</span>
        ) : (
          <table style={{ borderCollapse: 'collapse', fontSize: '10px', fontFamily: 'monospace' }}>
            <tbody>
              {list.map((p, i) => {
                const up = String(p.kind || '').toLowerCase() === 'high'
                return (
                  <tr key={`${tf}-${i}-${p.price}`}>
                    <td style={{ padding: '1px 6px 1px 0', color: up ? '#f85149' : '#3fb950', fontWeight: 700 }}>
                      {up ? '▲ high' : '▼ low'}
                    </td>
                    <td style={{ padding: '1px 6px', color: '#c9d1d9' }}>{fmtPrice(p.price) ?? '—'}</td>
                    <td style={{ padding: '1px 6px', color: p.touches ? '#d29922' : '#6e7681' }}>
                      {p.touches == null ? '—' : `${p.touches}×`}
                    </td>
                    <td style={{ padding: '1px 6px', color: '#8b949e' }}>
                      {p.last_touch_utc ? String(p.last_touch_utc).slice(0, 10) : '—'}
                    </td>
                    <td style={{ padding: '1px 0 1px 6px', color: (p.dist_atr_tf ?? 0) < 0 ? '#8b949e' : '#8b949e' }}>
                      {fmtDistAtr(p.dist_atr_tf) != null ? `${fmtDistAtr(p.dist_atr_tf)} ATR` : '—'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    )
  }
  return (
    <div data-testid="levels-panel" style={{ marginBottom: '10px' }}>
      <div style={{ fontSize: '11px', color: '#00d9ff', fontWeight: 700, marginBottom: '4px' }}>
        POZIOMY — warstwa opisowa (poziom odniesienia, NIE sygnał) · as_of {levels.as_of || '—'}
        {levels.price != null ? ` · cena ${fmtPrice(levels.price) || '—'}` : ''}
      </div>
      <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap', marginBottom: '6px' }}>
        {cellTf('1d')}
        {cellTf('3h')}
      </div>
      <div style={{ fontSize: '10px', color: '#8b949e', fontFamily: 'monospace' }}>
        pos_in_range D/W/M/Q/Y:{' '}
        {LEVEL_PERIODS.map(per => `${per} ${fmtPosInRange(levels[per]?.pos_in_range) ?? '—'}`).join(' · ')}
      </div>
    </div>
  )
}

/**
 * TRIAGE: selektor z `/api/v1/triage` (karta t_878218c4).
 * Kolumna pokazuje samą selekcję: T2 (czerwony) / T1 (żółty) / STALE (fiolet).
 * T0 = tło rynku (483/541 kandydatów) → „—”, żeby nie zaśmiecać kolumny.
 */
function TriageCell({ triage }) {
  if (!triage || !triage.tier) {
    return <span data-testid="triage-placeholder" title="brak kandydata TRIAGE dla tego tokena w ostatnim przebiegu ingest (/api/v1/triage)" style={{ color: '#6e7681', fontSize: '11px' }}>—</span>
  }
  const tier = triage.tier
  const scoreTxt = triage.score_q != null ? ` · score_q ${triage.score_q}/100` : ''
  if (tier !== 'T2' && tier !== 'T1' && tier !== 'STALE') {
    return <span data-testid="triage-t0" title={`triage ${tier}${scoreTxt} — poza selekcją (T0 = tło rynku)`} style={{ color: '#6e7681', fontSize: '11px' }}>—</span>
  }
  const col = tier === 'T2' ? '#f85149' : tier === 'T1' ? '#d29922' : '#a371f7'
  // Powód STALE (karta t_e86bd958): PM ma widzieć, DLACZEGO setup zniknął
  // (np. „plan_unieważniony: 1h SHORT NO_PLAN: rr_v2 1.39 < 1.5”) — nie tylko że zniknął.
  const why = tier === 'STALE'
    ? (triage.tier_reason || triage.plan_freshness?.reason || null)
    : null
  const tip = `triage ${tier}${scoreTxt}`
    + (triage.side || triage.tf ? ` · ${triage.side || ''} ${triage.tf || ''}` : '')
    + (triage.engine ? ` · ${triage.engine}` : '')
    + (triage.rank_reason ? ` · ${triage.rank_reason}` : '')
    + (why ? ` · ${why}` : '')
    + (triage.ts_iso ? ` · przebieg ${triage.ts_iso}` : '')
  return <span data-testid="triage-cell" title={tip} style={{ color: col, fontWeight: 700, fontSize: '10px' }}>{tier}</span>
}

/**
 * PAPER: czy token ma pozycję paper (karta t_046b9fdd).
 * „OPEN” (zielone) · „DZIŚ +10,46%” (zamknięta dziś, kolor od znaku) · „—”.
 * `data-paper-state` = open|closed — po tym liczymy wiersze w weryfikacji UI.
 */
function PaperCell({ rec }) {
  const label = paperCellLabel(rec)
  if (!label) {
    return <span data-testid="paper-cell" data-paper-state="none"
      title={paperTooltip(rec)} style={{ color: '#6e7681', fontSize: '11px' }}>—</span>
  }
  const isOpen = label === 'OPEN'
  const pnl = Number(rec?.primary?.pnl_pct)
  const ok = Number.isFinite(pnl) ? pnl > 0 : true
  const col = isOpen ? '#3fb950' : (ok ? '#7ee787' : '#f85149')
  const bg = isOpen ? '#23863622' : (ok ? '#7ee78718' : '#f8514918')
  return (
    <span data-testid="paper-cell" data-paper-state={isOpen ? 'open' : 'closed'}
      title={paperTooltip(rec)}
      style={{ color: col, background: bg, border: `1px solid ${col}44`, borderRadius: '4px',
               padding: '1px 5px', fontSize: '10px', fontWeight: 700, whiteSpace: 'nowrap' }}>
      {isOpen ? '● OPEN' : label}
    </span>
  )
}

/**
 * Szczegóły pozycji paper w rozwiniętym wierszu: entry/sl/tp1/tp2/size/MFE/MAE/hold/exit.
 * Pokazuje wszystkie wiersze tokena (otwarte + zamknięte dziś), nie tylko `primary`.
 */
function PaperDetailPanel({ rec, symbol }) {
  if (!rec || !rec.primary) {
    return (
      <div data-testid="paper-detail-empty" style={{ fontSize: '11px', color: '#8b949e', marginBottom: '6px' }}>
        PAPER: brak pozycji na {symbol}
      </div>
    )
  }
  const rows = [...rec.open, ...rec.closedToday]
  return (
    <div data-testid="paper-detail" style={{ marginBottom: '10px' }}>
      <div style={{ color: '#3fb950', fontSize: '11px', fontWeight: 700, marginBottom: '4px' }}>
        PAPER — pozycje na {symbol} (otwarte {rec.open.length} · zamknięte dziś {rec.closedToday.length})
      </div>
      {rows.map((r, i) => (
        <div key={r.id ?? i} style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', fontSize: '11px',
             padding: '3px 6px', marginBottom: '2px', borderRadius: '4px',
             background: r.closed_ts == null ? '#23863614' : '#21262d' }}>
          <span style={{ color: r.closed_ts == null ? '#7ee787' : '#8b949e', fontWeight: 700 }}>
            {r.closed_ts == null ? '● OPEN' : 'zamknięta'}
          </span>
          {paperDetailFields(r).map(f => (
            <span key={f.label} style={{ color: '#8b949e' }}>
              {f.label} <b style={{ color: '#e6edf3' }}>{f.value}</b>
            </span>
          ))}
        </div>
      ))}
    </div>
  )
}

function ScreenerTable({ tokens, filter = 'all', sortBy, sortAsc, onSort, scoringConfig = DEFAULT_SCORING_CONFIG, obsCounts = {}, onObsClick = null, paperRows = [] }) {
  const [expandedRow, setExpandedRow] = useState(null)
  const [indicatorsCache, setIndicatorsCache] = useState({})
  const [loadingIndicators, setLoadingIndicators] = useState({})
  const [candlesCache, setCandlesCache] = useState({})
  const [loadingCandles, setLoadingCandles] = useState({})
  const [chartTimeframe, setChartTimeframe] = useState('1h')
  const [technicalsData, setTechnicalsData] = useState({})
  const [oiData, setOiData] = useState({})
  const [loadingOi, setLoadingOi] = useState({})
  const [predictionData, setPredictionData] = useState({})
  const [loadingPrediction, setLoadingPrediction] = useState({})
  const [divergenceCache, setDivergenceCache] = useState({})
  const [loadingDivergence, setLoadingDivergence] = useState({})
  const [kronosPredictions, setKronosPredictions] = useState({})
  // === TRIAGE (SPEC-TRIAGE-SYGNALOW §5): mapa score_q / triage_tier per token ===
  // Snapshot generuje {REPO}/triage/run_triage.py (cron), frontend tylko czyta.
  const [triageMap, setTriageMap] = useState({})
  const [triageMeta, setTriageMeta] = useState(null)
  // === PAPER (karta t_046b9fdd): mapa pozycji per token z JEDNEGO payloadu ===
  // `paperRows` = paperLayer.rows z App.jsx (/api/paper/positions?status=all,
  // odświeżane co 60 s). Zero zapytań per token.
  const paperMap = useMemo(() => groupPaperByToken(paperRows, Date.now()), [paperRows])
  useEffect(() => {
    let alive = true
    fetch(`${API()}/triage/latest`)
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (!alive || !d) return
        const m = {}
        for (const row of (d.rows || [])) m[row.token] = row
        setTriageMap(m)
        setTriageMeta({
          utc: d.utc, context: d.context, counts: d.counts,
          thresholds: d.thresholds, telegram_enabled: d.telegram_enabled
        })
      })
      .catch(() => {})
    return () => { alive = false }
  }, [])
  
  // Dynamiczne przeliczanie scoringu w pamięci przy zmianie suwaków w ModelScoringView
  useEffect(() => {
    if (!scoringConfig) return
    setTechnicalsData(prev => {
      const updated = { ...prev }
      let changed = false
      for (const [sym, data] of Object.entries(updated)) {
        if (data && data.allIndicators) {
          const sc = aggregateAllVariantsWithConfig(data.allIndicators, 'scalp', sym, data.price || 0, scoringConfig)
          const sw = aggregateAllVariantsWithConfig(data.allIndicators, 'swing', sym, data.price || 0, scoringConfig)
          updated[sym] = {
            ...data,
            score: sc.total,
            scalpScore: sc.total,
            swingScore: sw.total,
            scalpBuy: sc.buy,
            scalpSell: sc.sell,
            swingBuy: sw.buy,
            swingSell: sw.sell,
          }
          changed = true
        }
      }
      return changed ? updated : prev
    })
  }, [scoringConfig])

  // Fetch Kronos predictions from API (loaded once)
  useEffect(() => {
    const fetchKronos = async () => {
      try {
        const res = await fetch(API() + '/kronos-predictions')
        if (res.ok) {
          const data = await res.json()
          setKronosPredictions(data.predictions || {})
        }
      } catch (e) {
        console.error('Kronos predictions error:', e)
      }
    }
    fetchKronos()
  }, [])
  
  const [sessionsCache, setSessionsCache] = useState({})
  const [loadingSessions, setLoadingSessions] = useState({})
  const [obHistoryCache, setObHistoryCache] = useState({})
  const [loadingObHistory, setLoadingObHistory] = useState({})
  const [tvOverrides, setTvOverrides] = useState(() => {
    try { return JSON.parse(localStorage.getItem('tvSymbolOverrides') || '{}') } catch { return {} }
  })
  const [tvIntervals, setTvIntervals] = useState(() => {
    try { return JSON.parse(localStorage.getItem('tvIntervalOverrides') || '{}') } catch { return {} }
  })
  const [tvIchimoku, setTvIchimoku] = useState(() => {
    try { return JSON.parse(localStorage.getItem('tvIchimokuOverrides') || '{}') } catch { return {} }
  })
  const [editingTvSymbol, setEditingTvSymbol] = useState(null)
  const [tvInputValue, setTvInputValue] = useState('')
  const fetchingRef = useRef(false)
  const loadingPhaseRef = useRef(null)
  
  // Fetch prediction for a token/timeframe
  const fetchPrediction = async (symbol, tf) => {
    const key = symbol + '-' + tf
    if (loadingPrediction[key]) return
    setLoadingPrediction(prev => ({...prev, [key]: true}))
    try {
      const res = await fetch(API() + '/predict/' + symbol.toUpperCase() + '?timeframe=' + tf)
      if (res.ok) {
        const data = await res.json()
        setPredictionData(prev => ({...prev, [key]: data.predictions}))
      }
    } catch (e) {
      console.error('Prediction error:', e)
    }
    setLoadingPrediction(prev => ({...prev, [key]: false}))
  }

  // Fetch sessions for a token
  const fetchSessions = async (symbol) => {
    if (loadingSessions[symbol]) return
    setLoadingSessions(prev => ({...prev, [symbol]: true}))
    try {
      const res = await fetch(API() + '/sessions/' + symbol.toUpperCase() + '?days=7')
      if (res.ok) {
        const data = await res.json()
        setSessionsCache(prev => ({...prev, [symbol]: data.sessions}))
      }
    } catch (e) { console.error('Sessions error:', e) }
    setLoadingSessions(prev => ({...prev, [symbol]: false}))
  }

  // Fetch OB history for a token
  const fetchObHistory = async (symbol) => {
    const key = symbol.toUpperCase()
    if (loadingObHistory[key]) return
    setLoadingObHistory(prev => ({...prev, [key]: true}))
    try {
      const res = await fetch(API() + '/ob-history/' + key)
      if (res.ok) {
        const data = await res.json()
        setObHistoryCache(prev => ({...prev, [key]: data.sparkline}))
      }
    } catch (e) {
      console.error('OB History error:', e)
    }
    setLoadingObHistory(prev => ({...prev, [key]: false}))
  }
  
  // ── SCORE Z SERWERA (natychmiast, bez czekania na pętlę 716 żądań) ──
  // Cron `scoring/refresh.mjs --changed-only` trzyma score w `score_cache`.
  // Tu tylko czytamy gotowe liczby i malujemy tabelę. Stara pętla niżej nadal
  // dociąga w tle pozostałe kolumny (ZMIANA, TREND) — nie blokuje score.
  const pollBatch = async (symbols) => {
    if (!symbols || symbols.length === 0) return
    try {
      const url = `${API()}/api/v1/score/batch?tokens=` + encodeURIComponent(symbols.join(','))
      const r = await fetch(url)
      if (!r.ok) return
      const d = await r.json()
      const rows = d.rows || {}
      if (Object.keys(rows).length === 0) return
      setTechnicalsData(prev => {
        const next = { ...prev }
        for (const [sym, row] of Object.entries(rows)) {
          const cur = next[sym] || {}
          next[sym] = {
            ...cur,
            axes: {
              trend: row.trend ?? null,
              extremity: row.extremity ?? null,
              flow: row.flow ?? null,
            },
            score: row.scalp,
            scalpScore: row.scalp,
            swingScore: row.swing,
            scoreTs: row.ts || null,
            scoreStale: !!row.stale,
            scoreStaleTfs: row.stale_tfs || [],
            fromBatch: true,
            _enriched: cur._enriched === true,
          }
        }
        return next
      })
    } catch { /* brak batcha = zostaje stara ścieżka */ }
  }

  useEffect(() => {
    const syms = (tokens || []).filter(t => t.hasData).map(t => t.symbol)
    if (syms.length === 0) return
    let alive = true
    pollBatch(syms)
    const id = setInterval(() => { if (alive) pollBatch(syms) }, 30000)
    return () => { alive = false; clearInterval(id) }
  }, [tokens])

  // Używamy useRef do przechowywania danych (trwałe między re-renderami)
  const technicalsCache = useRef({})
  
  // Use tokens directly in useEffect instead of tokenData
  useEffect(() => {
    // Resetuj ref przy nowym tokens (np. po odświeżeniu strony)
    fetchingRef.current = false
    loadingPhaseRef.current = null
    
    const tokensWithData = tokens?.filter(t => t.hasData) || []
    
    // DEBUG: pokaz tokens prop na stronie
    const dbg = document.getElementById('debug-tokens-count')
    if (dbg) dbg.textContent = `tokens prop: ${tokens?.length} | hasData=true: ${tokensWithData.length} | filter: '${filter}'`
    
    if (!tokensWithData.length) return

    // Fetch OI data for all tokens — ALWAYS run, even if technicals are cached
    const fetchAllOi = () => {
      const results = {}
      for (const t of tokensWithData) {
        if (t.oi) results[t.symbol] = t.oi
      }
      setOiData(results)
    }
    fetchAllOi()

    // Sprawdź czy mamy już wszystkie dane (skip jeśli tak)
    const cached = technicalsCache.current
    // Score z batcha nie wystarcza — reszta kolumn wymaga pełnego wzbogacenia.
    const allCached = tokensWithData.every(t => cached[t.symbol] && cached[t.symbol]._enriched === true)
    if (allCached) return
    
    // === FAZA 1: TECHNICALS ===
    const fetchTechnicals = async () => {
      if (fetchingRef.current) return
      fetchingRef.current = true
      loadingPhaseRef.current = 'technicals'
      
      const results = { ...technicalsCache.current }
      const prices = {}
      
      // Pobierz wszystkie indicators
      for (const t of tokensWithData) {
        if (results[t.symbol] && results[t.symbol]._enriched === true) continue
        try {
          // Dodaj timeout 10s na każdy request
          const fetchWithTimeout = (url, ms = 10000) => {
            return Promise.race([
              fetch(url),
              new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), ms))
            ])
          }
          
          const [tf15m, tf1h, tf3h, tf1d] = await Promise.all([
            fetchWithTimeout(API() + '/indicators/' + t.symbol.toUpperCase() + '?timeframe=15m').catch(() => ({ ok: false })),
            fetchWithTimeout(API() + '/indicators/' + t.symbol.toUpperCase() + '?timeframe=1h').catch(() => ({ ok: false })),
            fetchWithTimeout(API() + '/indicators/' + t.symbol.toUpperCase() + '?timeframe=3h').catch(() => ({ ok: false })),
            fetchWithTimeout(API() + '/indicators/' + t.symbol.toUpperCase() + '?timeframe=1d').catch(() => ({ ok: false }))
          ])
          
          const ind15m = tf15m.ok ? await tf15m.json().catch(() => null) : null
          const ind1h = tf1h.ok ? await tf1h.json().catch(() => null) : null
          const ind3h = tf3h.ok ? await tf3h.json().catch(() => null) : null
          const ind1d = tf1d.ok ? await tf1d.json().catch(() => null) : null
          
          // Zachowaj indicators do dalszych faz
          prices[t.symbol] = { ind15m, ind1h, ind3h, ind1d, price: t.metrics?.hl?.currentPrice || t.metrics?.spot?.currentPrice || 0 }
          
          // Dispatch progress status
          const idx = tokensWithData.indexOf(t)
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('screener-status', {
              detail: { status: `📊 TECHNICALS: ${idx + 1}/${tokensWithData.length} | ${t.symbol}` }
            }))
          }
          
          if (ind15m || ind1h || ind3h || ind1d) {
            // === ALL VARIANTS SCORING — wszystkie 9 wskaźników ===
            // Zbierz warianty dla każdego TF i każdego wskaźnika
            // Format: {bb: {'15m': {...}, '1h': {...}}, rsi: {'15m': {...}}, ...}
            const allIndicatorResults = {}
            const allPrices = {}
            
            // FIX 16.10: blok używał niezadeklarowanych inds/priceList/tfList (ReferenceError
            // połykany przez catch → puste kolumny Scalp/Swing). Podpinam dane już pobrane wyżej.
            const inds = [ind15m, ind1h, ind3h, ind1d]
            const tfList = ['15m', '1h', '3h', '1d']
            const priceList = [0, 1, 2, 3].map(() => prices[t.symbol]?.price || 0)

            for (let i = 0; i < 4; i++) {
              if (!inds[i]) continue
              const ind = inds[i]
              const price = priceList[i]
              const tf = tfList[i]
              
              // BB variants
              const bbV = calcBBVariants(ind, price)
              if (Object.keys(bbV).length > 0) {
                allIndicatorResults.bb = allIndicatorResults.bb || {}
                allIndicatorResults.bb[tf] = { ...(allIndicatorResults.bb[tf] || {}), ...bbV }
              }
              // Save raw indicator data (RSI raw values, SMA raw values, etc.) per TF for later recalculation
              allIndicatorResults._raw = allIndicatorResults._raw || {}
              allIndicatorResults._raw[tf] = { ...ind }
              
              // RSI variants
              const rsiV = calcRSIVariants(ind)
              if (Object.keys(rsiV).length > 0) {
                allIndicatorResults.rsi = allIndicatorResults.rsi || {}
                allIndicatorResults.rsi[tf] = { ...(allIndicatorResults.rsi[tf] || {}), ...rsiV }
              }
              
              // SMA variants
              const smaV = calcSMAVariants(ind, price)
              if (Object.keys(smaV).length > 0) {
                allIndicatorResults.sma = allIndicatorResults.sma || {}
                allIndicatorResults.sma[tf] = { ...(allIndicatorResults.sma[tf] || {}), ...smaV }
              }
              
              // VWAP variants
              const vwapV = calcVWAPVariants(ind, price)
              if (Object.keys(vwapV).length > 0) {
                allIndicatorResults.vwap = allIndicatorResults.vwap || {}
                allIndicatorResults.vwap[tf] = { ...(allIndicatorResults.vwap[tf] || {}), ...vwapV }
              }
              
              // TD variants
              const tdV = calcTDVariants(ind)
              if (Object.keys(tdV).length > 0) {
                allIndicatorResults.td = allIndicatorResults.td || {}
                allIndicatorResults.td[tf] = { ...(allIndicatorResults.td[tf] || {}), ...tdV }
              }
              
              // OBV variants
              const obvV = calcOBVVariants(ind)
              if (Object.keys(obvV).length > 0) {
                allIndicatorResults.obv = allIndicatorResults.obv || {}
                allIndicatorResults.obv[tf] = { ...(allIndicatorResults.obv[tf] || {}), ...obvV }
              }
              
              // ADL variants
              const adlV = calcADLVariants(ind)
              if (Object.keys(adlV).length > 0) {
                allIndicatorResults.adl = allIndicatorResults.adl || {}
                allIndicatorResults.adl[tf] = { ...(allIndicatorResults.adl[tf] || {}), ...adlV }
              }
              
              // PSAR variants
              const psarV = calcPSARVariants(ind, price)
              if (Object.keys(psarV).length > 0) {
                allIndicatorResults.psar = allIndicatorResults.psar || {}
                allIndicatorResults.psar[tf] = { ...(allIndicatorResults.psar[tf] || {}), ...psarV }
              }
              
              // PIVOT variants
              const pivotV = calcPIVOTVariants(ind, price)
              if (Object.keys(pivotV).length > 0) {
                allIndicatorResults.pivot = allIndicatorResults.pivot || {}
                allIndicatorResults.pivot[tf] = { ...(allIndicatorResults.pivot[tf] || {}), ...pivotV }
              }
              
              // Store price per TF
              if (price) allPrices[tf] = price
            }
            
            // Aggregate all indicators for Scalp (15m+1h) and Swing (3h+1d)
            // Use SAME calcTFScore logic as expanded row — buy/sell separation
            const priceForScoring = allPrices['1h'] || allPrices['15m'] || 0
            const activeCfg = scoringConfig || DEFAULT_SCORING_CONFIG
            const scalpResult = aggregateAllVariantsWithConfig(allIndicatorResults, 'scalp', t.symbol, priceForScoring, activeCfg)
            const swingResult = aggregateAllVariantsWithConfig(allIndicatorResults, 'swing', t.symbol, priceForScoring, activeCfg)
            
            // Score matches expanded row calcTFScore (buy - sell)
            const scalpScore = scalpResult ? scalpResult.total : 0
            const swingScore = swingResult ? swingResult.total : 0
            
            if (t.symbol === 'TURBO' || t.symbol === 'BTC' || t.symbol === 'ETH') {
              console.log(`[DEBUG ${t.symbol}] FINAL: scalpScore=${scalpScore} swingScore=${swingScore}`, { scalpResult, swingResult })
            }
            
            // Oblicz 3 ortogonalne osie (Trend, Extremity, Flow)
            const indForAxes = allIndicatorResults?.['1h'] || allIndicatorResults?.['3h'] || allIndicatorResults?.['15m'] || {}
            const axes = calcThreeAxes(indForAxes, priceForScoring)
            
            results[t.symbol] = {
              score: scalpScore,
              scalpScore: scalpScore,
              swingScore: swingScore,
              axes: axes,
              trendScore: axes?.trend ?? 0,
              extremityScore: axes?.extremity ?? 0,
              flowScore: axes?.flow ?? 0,
              scalpBuy: scalpResult?.buy || 0,
              scalpSell: scalpResult?.sell || 0,
              swingBuy: swingResult?.buy || 0,
              swingSell: swingResult?.sell || 0,
              scoreDetails: {},
              allIndicators: allIndicatorResults,
              price: priceForScoring,
            }
            // SPIECIE: te same liczby, ktore widac w wierszu RYNEK, sa dostepne
            // w rozwinieciu obserwacji (bez ponownego liczenia).
            publishScalpSwing(t.symbol, scalpScore, swingScore)
          }
        } catch (e) { console.error('[SCALP/SWING catch]', t.symbol, e && e.message, e && e.stack && e.stack.split('\n').slice(0,3).join(' | ')) }
      }
      
      // Zapisz tymczasowo
      technicalsCache.current = { ...results }
      setTechnicalsData({ ...results })
      
      // === FAZA 2: ZMIANA ===
      loadingPhaseRef.current = 'zmiana'
      try {
        for (const t of tokensWithData) {
          try {
            const p = prices[t.symbol]
            if (!p) {
              // Even without indicators, try to show change from metrics
              const change = t.metrics?.hl?.change24h || t.metrics?.perp?.change24h || 0
              if (!results[t.symbol]) results[t.symbol] = { score: 0 }
              results[t.symbol].changeScore = change
              results[t.symbol].changeDirection = change > 0 ? 'LONG' : change < 0 ? 'SHORT' : 'NEUTRAL'
              continue
            }
            if (!results[t.symbol]) results[t.symbol] = { score: 0 }
            
            const change3h = calcTrendChange(p.ind3h || {}, p.price, t.symbol)
            const change1d = calcTrendChange(p.ind1d || {}, p.price, t.symbol)
            results[t.symbol].changeScore = change3h.changeScore + change1d.changeScore * 2
            results[t.symbol].changeDirection = change1d.direction || change3h.direction
            results[t.symbol].changeSignals = (typeof change3h.signals === 'string' ? change3h.signals : '') + 
              (typeof change1d.signals === 'string' ? '*' + change1d.signals : '')
            
            // [BUNDLED] ZMIANA dispatch moved to end of phase
          } catch (e) {
            console.error('Error in ZMIANA for', t.symbol, e)
            // Skip this token, continue with next
          }
        }
      } catch (e) {
        console.error('Error in ZMIANA phase:', e)
      }
      
      // Save after Zmiana
      technicalsCache.current = { ...results }
      setTechnicalsData({ ...results })
      
      // === FAZA 3: TREND ===
      loadingPhaseRef.current = 'trend'
      for (const t of tokensWithData) {
        const p = prices[t.symbol]
        if (!p) {
          // Even without indicators, set a neutral trend
          if (!results[t.symbol]) results[t.symbol] = { score: 0 }
          results[t.symbol].trendScore = 0
          results[t.symbol].trendDirection = 'NEUTRAL'
          continue
        }
        if (!results[t.symbol]) results[t.symbol] = { score: 0 }
        
        const trend3h = calcTrendStrength(p.ind3h || {}, p.price, t.symbol)
        const trend1d = calcTrendStrength(p.ind1d || {}, p.price, t.symbol)
        results[t.symbol].trendScore = trend3h.trendScore + trend1d.trendScore * 2
        results[t.symbol].trendDirection = trend1d.direction || trend3h.direction
        results[t.symbol].trendSignals = (typeof trend3h.signals === 'string' ? trend3h.signals : '') + 
          (typeof trend1d.signals === 'string' ? '*' + trend1d.signals : '')
        
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('screener-status', { 
            detail: { status: `📈 TREND: Done (${tokensWithData.length} tokens)` } 
          }))
        }
      }
      
      for (const t of tokensWithData) {
        if (results[t.symbol]) results[t.symbol]._enriched = true
      }
      technicalsCache.current = { ...results }
      setTechnicalsData({ ...results })
      loadingPhaseRef.current = null
      fetchingRef.current = false
    }
    
    // DoD karty UI 2/2: tabela NIE odpytuje per token. Osie score przychodza z jednego
    // batcha (pollBatch wyzej), OI z /api/v1/oi/summary, sektory z /money-flow, plan/BB
    // z /ichimoku-rsi/plans i /bollinger-confirm. Szczegoly wskaznikow (rozwiniecie
    // wiersza) dociaga dopiero `toggleRow` — na zadanie, po kliknieciu.
    // fetchTechnicals()
  }, [tokens])
  
  // Add technicals to tokenData
  
  if (!tokens || tokens.length === 0) {
    return <div style={styles.empty}>No data. Click START.</div>
  }

  // Add technicals scores to tokens
  const tokenData = tokens.filter(t => t.hasData).map(t => ({
    ...t,
    technicals: technicalsData[t.symbol] || null,
    oi: oiData[t.symbol] || null
  })).filter(t => {
    // Apply filter
    if (filter === 'all') return true
    if (filter === 'hl') return !t.symbol?.startsWith('xyz:')  // Pokaż tylko tokeny NIE z prefixem xyz: (akcje/stocki)
    if (filter === 'binance') return t.sources?.some(s => s.includes('binance'))
    if (filter === 'active') return t.hasData && t.metrics && t.oi && t.oi.oi > 0
    if (filter === 'valid') return t.hasData && t.metrics && t.technicals
    return true
  })
  
  const sorted = [...tokenData].sort((a, b) => {
    let valA, valB
    switch (sortBy) {
      case 'symbol':
        valA = a.symbol || ''
        valB = b.symbol || ''
        return sortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA)
      case 'currentPrice':
        valA = a.metrics?.spot?.currentPrice || 0
        valB = b.metrics?.spot?.currentPrice || 0
        return sortAsc ? valA - valB : valB - valA
      case 'change24h':
        // Sort by spot change24h (not used for vsBTC which uses vsBtc1h)
        valA = a.metrics?.spot?.change24h || 0
        valB = b.metrics?.spot?.change24h || 0
        return sortAsc ? valA - valB : valB - valA
      case 'vol24h':
        valA = (a.metrics?.spot?.vol24h || 0) + (a.metrics?.perp?.vol24h || 0)
        valB = (b.metrics?.spot?.vol24h || 0) + (b.metrics?.perp?.vol24h || 0)
        return sortAsc ? valA - valB : valB - valA
      case 'volRatio':
        // Volume Spike Spot - sort: spikes first, then by direction (up=bullish, down=bearish)
        {
          const rA = a.metrics?.spot?.volRatio || 0
          const rB = b.metrics?.spot?.volRatio || 0
          const cA = a.metrics?.spot?.change24h || 0
          const cB = b.metrics?.spot?.change24h || 0
          // Score: isSpike * 10000 + isUp * 1000 + ratio
          const scoreA = (rA > 2.5 || rA < 0.35 ? 1 : 0) * 10000 + (cA > 0 ? 1 : 0) * 1000 + rA
          const scoreB = (rB > 2.5 || rB < 0.35 ? 1 : 0) * 10000 + (cB > 0 ? 1 : 0) * 1000 + rB
          return sortAsc ? scoreA - scoreB : scoreB - scoreA
        }
      case 'volRatioPerp':
        // Volume Spike Perp - sort: spikes first, then by direction (up=bullish, down=bearish)
        {
          const rA = a.metrics?.perp?.volRatio || 0
          const rB = b.metrics?.perp?.volRatio || 0
          const cA = a.metrics?.perp?.change24h || 0
          const cB = b.metrics?.perp?.change24h || 0
          const scoreA = (rA > 2.5 || rA < 0.35 ? 1 : 0) * 10000 + (cA > 0 ? 1 : 0) * 1000 + rA
          const scoreB = (rB > 2.5 || rB < 0.35 ? 1 : 0) * 10000 + (cB > 0 ? 1 : 0) * 1000 + rB
          return sortAsc ? scoreA - scoreB : scoreB - scoreA
        }
      case 'technicals':
        valA = a.technicals?.score || 0
        valB = b.technicals?.score || 0
        return sortAsc ? valA - valB : valB - valA
      case 'scalp':
        valA = a.technicals?.scalpScore || 0
        valB = b.technicals?.scalpScore || 0
        return sortAsc ? valA - valB : valB - valA
      case 'swing':
        valA = a.technicals?.swingScore || 0
        valB = b.technicals?.swingScore || 0
        return sortAsc ? valA - valB : valB - valA
      case 'oiPct':
        // OI % - sort by pctFromAvg
        valA = a.oi?.pctFromAvg ?? 0
        valB = b.oi?.pctFromAvg ?? 0
        return sortAsc ? valA - valB : valB - valA
      case 'oi':
        valA = a.oi?.pctFromAvg ?? 0
        valB = b.oi?.pctFromAvg ?? 0
        return sortAsc ? valA - valB : valB - valA
      case 'oiVol':
        // OI Vol - sort by raw OI value
        valA = a.oi?.oi || 0
        valB = b.oi?.oi || 0
        return sortAsc ? valA - valB : valB - valA
      case 'obImbal':
        valA = a.ob?.imbalance ?? 50
        valB = b.ob?.imbalance ?? 50
        return sortAsc ? valA - valB : valB - valA

      case 'vsBtc1h':
        valA = a.metrics?.vsBtc1h || 0
        valB = b.metrics?.vsBtc1h || 0
        return sortAsc ? valA - valB : valB - valA
      case 'vsBtc7d':
        valA = a.metrics?.vsBtc7d || 0
        valB = b.metrics?.vsBtc7d || 0
        return sortAsc ? valA - valB : valB - valA
      case 'trendChange':
        // Sort by ZMIANA TRENDU score (3h + 1d)
        valA = a.technicals?.changeScore || 0
        valB = b.technicals?.changeScore || 0
        return sortAsc ? valA - valB : valB - valA
      case 'trend':
        // Sort by TREND (Oś 1: -100 do +100)
        valA = a.technicals?.axes?.trend ?? a.technicals?.trendScore ?? 0
        valB = b.technicals?.axes?.trend ?? b.technicals?.trendScore ?? 0
        return sortAsc ? valA - valB : valB - valA
      case 'flow':
        valA = a.technicals?.axes?.flow ?? 0
        valB = b.technicals?.axes?.flow ?? 0
        return sortAsc ? valA - valB : valB - valA
      case 'price':
        valA = a.price || 0
        valB = b.price || 0
        return sortAsc ? valA - valB : valB - valA
      case 'planScore':
        valA = a.plan?.plan_score ?? -1e9
        valB = b.plan?.plan_score ?? -1e9
        return sortAsc ? valA - valB : valB - valA
      case 'rr':
        valA = a.plan?.rr_best ?? -1e9
        valB = b.plan?.rr_best ?? -1e9
        return sortAsc ? valA - valB : valB - valA
      case 'extremity':
        // Sort by EXTREMITY (Oś 2: <-75 strefa Lil Bena)
        valA = a.technicals?.axes?.extremity ?? a.technicals?.extremityScore ?? 0
        valB = b.technicals?.axes?.extremity ?? b.technicals?.extremityScore ?? 0
        return sortAsc ? valA - valB : valB - valA
      case 'kronos3h':
        valA = typeof kronosPredictions[a.symbol]?.['3h']?.change_pct === 'number' ? kronosPredictions[a.symbol]['3h'].change_pct : -9999
        valB = typeof kronosPredictions[b.symbol]?.['3h']?.change_pct === 'number' ? kronosPredictions[b.symbol]['3h'].change_pct : -9999
        return sortAsc ? valA - valB : valB - valA
      case 'kronos1d':
        valA = typeof kronosPredictions[a.symbol]?.['1d']?.change_pct === 'number' ? kronosPredictions[a.symbol]['1d'].change_pct : -9999
        valB = typeof kronosPredictions[b.symbol]?.['1d']?.change_pct === 'number' ? kronosPredictions[b.symbol]['1d'].change_pct : -9999
        return sortAsc ? valA - valB : valB - valA
      case 'kronos3d':
        valA = typeof kronosPredictions[a.symbol]?.['3d']?.change_pct === 'number' ? kronosPredictions[a.symbol]['3d'].change_pct : -9999
        valB = typeof kronosPredictions[b.symbol]?.['3d']?.change_pct === 'number' ? kronosPredictions[b.symbol]['3d'].change_pct : -9999
        return sortAsc ? valA - valB : valB - valA
      case 'kronos7d':
        valA = typeof kronosPredictions[a.symbol]?.['7d']?.change_pct === 'number' ? kronosPredictions[a.symbol]['7d'].change_pct : -9999
        valB = typeof kronosPredictions[b.symbol]?.['7d']?.change_pct === 'number' ? kronosPredictions[b.symbol]['7d'].change_pct : -9999
        return sortAsc ? valA - valB : valB - valA
      case 'paper': {
        // PAPER: otwarte na górze (ranga 0), potem zamknięte dziś (1), reszta (2).
        // W obrębie tej samej rangi: świeższe otwarcie / większy PnL wyżej.
        const recA = paperMap[a.symbol] || paperMap[String(a.symbol || '').toUpperCase()]
        const recB = paperMap[b.symbol] || paperMap[String(b.symbol || '').toUpperCase()]
        const rA = paperSortRank(recA), rB = paperSortRank(recB)
        if (rA !== rB) return sortAsc ? rB - rA : rA - rB
        const openedA = Number(recA?.primary?.opened_ts || 0)
        const openedB = Number(recB?.primary?.opened_ts || 0)
        if (rA === 0 && openedA !== openedB) return sortAsc ? openedA - openedB : openedB - openedA
        const pnlA = Number(recA?.primary?.pnl_pct || 0)
        const pnlB = Number(recB?.primary?.pnl_pct || 0)
        return sortAsc ? pnlA - pnlB : pnlB - pnlA
      }
      default:
        return 0
    }
  })

  const fmtPrice = (p) => {
    if (!p) return '-'
    const n = parseFloat(p)
    if (isNaN(n)) return '-'
    if (n >= 1000) return n.toFixed(0)
    if (n >= 1) return n.toFixed(2)
    if (n >= 0.01) return n.toFixed(4)
    return n.toFixed(6)
  }
  
  const fmtVol = (v) => {
    if (!v) return '-'
    const n = parseFloat(v)  
    if (isNaN(n)) return '-'
    return n > 1e9 ? (n/1e9).toFixed(2) + 'B' : n > 1e6 ? (n/1e6).toFixed(1) + 'M' : n > 1e3 ? (n/1e3).toFixed(1) + 'K' : n.toFixed(0)
  }

  // volRatio = multiplier vs EMA 20d (e.g. 3.2 = 3.2x)
  // Anomaly: spike > 2.5x or drop < 0.35x (Bill Hwang thresholds)
  const fmtRatio = (r) => {
    if (r == null || r <= 0) return '-'
    if (r >= 100) return r.toFixed(0) + 'x'
    return r.toFixed(1) + 'x'
  }

  // Vol spike dot + direction
  const volSpikeDot = (ratio, change) => {
    if (ratio == null) return null
    const isAnomaly = ratio > 2.5 || ratio < 0.35
    const isSpike = ratio > 2.5
    const isExtremeSpike = ratio > 4
    const isDrop = ratio < 0.35
    const isExtremeDrop = ratio < 0.15
    const priceUp = change > 0
    const priceDn = change < 0

    let dot, color
    if (isExtremeSpike && priceUp) { dot = '💥'; color = '#7ee787' }
    else if (isExtremeSpike && priceDn) { dot = '💥'; color = '#f85149' }
    else if (isSpike && priceUp) { dot = '●'; color = '#7ee787' }
    else if (isSpike && priceDn) { dot = '●'; color = '#f85149' }
    else if (isExtremeDrop && priceDn) { dot = '●'; color = '#58a6ff' }
    else if (isExtremeDrop && priceUp) { dot = '●'; color = '#58a6ff' }
    else if (isDrop) { dot = '●'; color = '#58a6ff' }
    else { dot = '○'; color = '#8b949e' }

    const arrow = priceUp ? '↑' : priceDn ? '↓' : ''
    return { dot, arrow, color }
  }

  const toggleRow = async (symbol) => {
    if (expandedRow === symbol) {
      setExpandedRow(null)
      return
    }
    setExpandedRow(symbol)
    
    // Fetch sessions when expanding
    if (!sessionsCache[symbol] && !loadingSessions[symbol]) {
      fetchSessions(symbol)
    }
    
    // Fetch OB history when expanding
    if (!obHistoryCache[symbol.toUpperCase()] && !loadingObHistory[symbol.toUpperCase()]) {
      fetchObHistory(symbol)
    }

    if (!indicatorsCache[symbol] && !loadingIndicators[symbol]) {
      setLoadingIndicators(prev => ({...prev, [symbol]: true}))
      try {
        const [tf15m, tf1h, tf3h, tf1d] = await Promise.all([
          fetch(API() + '/indicators/' + symbol.toUpperCase() + '?timeframe=15m'),
          fetch(API() + '/indicators/' + symbol.toUpperCase() + '?timeframe=1h'),
          fetch(API() + '/indicators/' + symbol.toUpperCase() + '?timeframe=3h'),
          fetch(API() + '/indicators/' + symbol.toUpperCase() + '?timeframe=1d')
        ])
        
        const ind15m = tf15m.ok ? await tf15m.json() : null
        const ind1h = tf1h.ok ? await tf1h.json() : null
        const ind3h = tf3h.ok ? await tf3h.json() : null
        const ind1d = tf1d.ok ? await tf1d.json() : null
        const allIndicators = { '15m': ind15m, '1h': ind1h, '3h': ind3h, '1d': ind1d }
        if (ind15m || ind1h || ind3h || ind1d) {
          setIndicatorsCache(prev => ({...prev, [symbol]: allIndicators}))
        }
      } catch (e) {
        console.error('Indicator fetch error:', e)
      } finally {
        setLoadingIndicators(prev => ({...prev, [symbol]: false}))
      }
    }
    
    // Load candles data for minichart
    const cacheKey = symbol + '-' + chartTimeframe
    if (!candlesCache[cacheKey] && !loadingCandles[cacheKey]) {
      setLoadingCandles(prev => ({...prev, [cacheKey]: true}))
      try {
        const resp = await fetch(API() + '/candles/' + symbol.toUpperCase() + '?timeframe=' + chartTimeframe)
        const data = resp.ok ? await resp.json() : null
        if (Array.isArray(data)) {
          setCandlesCache(prev => ({...prev, [cacheKey]: data}))
        }
      } catch (e) {
        console.error('Candles fetch error:', e)
      } finally {
        setLoadingCandles(prev => ({...prev, [cacheKey]: false}))
      }
    }
  }

  // Change chart timeframe and fetch new data
  const changeChartTimeframe = async (tf) => {
    if (tf === chartTimeframe) return
    
    setChartTimeframe(tf)
    const cacheKey = expandedRow + '-' + tf
    
    // If not cached yet, fetch it
    if (!candlesCache[cacheKey] && !loadingCandles[cacheKey]) {
      setLoadingCandles(prev => ({...prev, [cacheKey]: true}))
      try {
        const resp = await fetch(API() + '/candles/' + expandedRow.toUpperCase() + '?timeframe=' + tf)
        const data = resp.ok ? await resp.json() : null
        if (Array.isArray(data)) {
          setCandlesCache(prev => ({...prev, [cacheKey]: data}))
        }
      } catch (e) {
        console.error('Candles fetch error:', e)
      } finally {
        setLoadingCandles(prev => ({...prev, [cacheKey]: false}))
      }
    }
  }

  // === SCORING — DELEGACJA DO RDZENIA ===
  // Logika sumowania wariantów żyje wyłącznie w src/scoringCore.js (przez scoringEngine).
  // Wcześniej komponent miał własną kopię (~180 linii) z innymi mnożnikami, przez co
  // kolumna Scalp/Swing w tabeli nie zgadzała się z rozbiciem w rozwiniętym wierszu.
  // Parytet z pomiarem historycznym: tools/parity/score_snapshot.mjs → 0,0000.
  const activeScoreCfg = scoringConfig || DEFAULT_SCORING_CONFIG
  const calcTFScore = (ind, price, symbol, timeframe = '1h') =>
    calcTFScoreWithConfig(ind, price, symbol, timeframe, activeScoreCfg)
  const aggregateAllVariants = (allIndicators, type, symbol, price) =>
    aggregateAllVariantsWithConfig(allIndicators, type, symbol, price, activeScoreCfg)

  // Sub-component: pojedynczy TF box z rozwijaną listą wariantów
  const NewSystemTFBox = ({ tf, label, color, score, details }) => {
    const [expanded, setExpanded] = useState(false)
    const formattedScore = score >= 0 ? `+${score.toFixed(2)}` : score.toFixed(2)
    const scoreColor = score > 0 ? '#238636' : score < 0 ? '#da3633' : '#8b949e'

    // Buy/sell totals from details
    const buyTotal = details.reduce((s, d) => s + (d.score > 0 ? d.score : 0), 0)
    const sellTotal = details.reduce((s, d) => s + (d.score < 0 ? Math.abs(d.score) : 0), 0)

    // Grupuj warianty po wskaźniku
    const grouped = {}
    for (const d of details) {
      if (!grouped[d.indicator]) grouped[d.indicator] = []
      grouped[d.indicator].push(d)
    }

    return (
      <div style={{ background: '#21262d', borderRadius: '6px', border: `1px solid ${color}`, padding: '8px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2px' }}>
          <span style={{ color, fontWeight: 'bold', fontSize: '11px' }}>{label}</span>
          <span style={{ color: scoreColor, fontWeight: 'bold', fontSize: '11px' }}>{formattedScore}</span>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
          <span style={{ color: '#7ee787', fontSize: '9px' }}>▲ {buyTotal.toFixed(2)}</span>
          <span style={{ color: '#f85149', fontSize: '9px' }}>▼ {sellTotal.toFixed(2)}</span>
        </div>
        <div style={{ fontSize: '9px', color: '#30363d', marginBottom: '4px', textAlign: 'center' }}>────────</div>
        <div style={{ fontSize: '10px', color: '#8b949e', cursor: 'pointer', textAlign: 'center' }}
             onClick={() => setExpanded(!expanded)}>
          {expanded ? '▲ ukryj' : '▼ rozwiń'}
        </div>
        {expanded && (
          <div style={{ marginTop: '6px', fontSize: '9px', maxHeight: '200px', overflowY: 'auto' }}>
            {Object.entries(grouped).map(([indicator, variants]) => (
              <div key={indicator} style={{ marginBottom: '4px' }}>
                <strong style={{ color: '#58a6ff' }}>{indicator}</strong>
                {variants.map((v, i) => {
                  const scoreStr = v.score >= 0 ? `+${v.score.toFixed(2)}` : v.score.toFixed(2)
                  return (
                    <div key={i} style={{ paddingLeft: '8px', color: v.score > 0 ? '#7ee787' : v.score < 0 ? '#f85149' : '#8b949e' }}>
                      {v.variant}: {scoreStr} (×{v.mult.toFixed(2)})
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  // Funkcja renderująca całą sekcję Nowy System
  const renderNewSystemPanel = (tfData15m, tfData1h, tfData3h, tfData1d, price, symbol) => {
    const tfDataMap = {
      '15m': tfData15m,
      '1h': tfData1h,
      '3h': tfData3h,
      '1d': tfData1d,
    }

    const tfScores = {}
    const tfDetails = {}

    for (const [tf, ind] of Object.entries(tfDataMap)) {
      if (ind) {
        const result = calcTFScore(ind, price, symbol, tf)
        tfScores[tf] = result.total
        tfDetails[tf] = result.details
      } else {
        tfScores[tf] = 0
        tfDetails[tf] = []
      }
    }

    // Scalp = 15m + 1h | Swing = 3h + 1d
    const scalpScore = (tfScores['15m'] || 0) + (tfScores['1h'] || 0)
    const swingScore = (tfScores['3h'] || 0) + (tfScores['1d'] || 0)

    const scalpFormatted = scalpScore >= 0 ? `+${scalpScore.toFixed(2)}` : scalpScore.toFixed(2)
    const swingFormatted = swingScore >= 0 ? `+${swingScore.toFixed(2)}` : swingScore.toFixed(2)
    const scalpColor = scalpScore > 0 ? '#238636' : scalpScore < 0 ? '#da3633' : '#30363d'
    const swingColor = swingScore > 0 ? '#238636' : swingScore < 0 ? '#da3633' : '#30363d'

    return (
      <div style={{ marginTop: '12px', padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #30363d' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
          <strong style={{ color: '#58a6ff', fontSize: '13px' }}>📊 NOWY SYSTEM (WARIANTY)</strong>
          <span style={{ fontSize: '10px', color: '#8b949e' }}>(kliknij TF aby rozwinąć)</span>
        </div>

        {/* Krotki horyzont (15m+1h) / dlugi horyzont (3h+1d) — suma wariantow.
            Nazwy „Scalp/Swing" wycofane z UI (karta UI 2/2, 30.11.2026). */}
        <div style={{ display: 'flex', gap: '12px', marginBottom: '12px' }}>
          <span style={{ padding: '4px 12px', background: scalpColor, borderRadius: '4px', color: '#fff', fontWeight: 'bold', fontSize: '12px' }}>
            KRÓTKI (15m+1h): {scalpFormatted}
          </span>
          <span style={{ padding: '4px 12px', background: swingColor, borderRadius: '4px', color: '#fff', fontWeight: 'bold', fontSize: '12px' }}>
            DŁUGI (3h+1d): {swingFormatted}
          </span>
        </div>

        {/* TF boxes */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: '8px' }}>
          {[
            { tf: '15m', label: '⏱️ 15m', color: '#f0883a' },
            { tf: '1h', label: '⏱️ 1h', color: '#58a6ff' },
            { tf: '3h', label: '⏱️ 3h', color: '#a371f7' },
            { tf: '1d', label: '📅 1d', color: '#7ee787' },
          ].map(({ tf, label, color }) => (
            <NewSystemTFBox
              key={tf}
              tf={tf}
              label={label}
              color={color}
              score={tfScores[tf]}
              details={tfDetails[tf]}
            />
          ))}
        </div>
      </div>
    )
  }

  // Funkcja renderująca panel dla jednego timeframe'u
  const renderTimeframePanel = (tf, ind, color, label, currentPrice, symbol = '') => {
    if (!ind || (!ind.sma12 && !ind.sma36 && !ind.sma98)) {
      return (
        <div style={{padding: '8px', background: '#21262d', borderRadius: '6px', border: '1px solid ' + color}}>
          <div style={{color: color, fontWeight: 'bold', marginBottom: '6px', textAlign: 'center'}}>{label}</div>
          <div style={{color: '#8b949e', fontSize: '10px', textAlign: 'center'}}>Brak danych</div>
        </div>
      )
    }
    
    // ROZBUDOWANY SYSTEM SCORINGU - WSZYSTKIE WSKAźNIKI
    let buyScore = 0
    let sellScore = 0
    const details = []
    const currPrice = currentPrice || parseFloat(ind.sma12 || ind.sma36) || parseFloat(ind.sma50) || 0 // fallback
    
    // === 1. SMA (kierunek trendu) ===
    const sma21 = parseFloat(ind.sma12 || ind.sma36)
    const sma50 = parseFloat(ind.sma50)
    const sma200 = parseFloat(ind.sma360)
    
    // Waga TF dla crossovera (domyślna +3 dla wszystkich TF)
    // ponytail: defer until needed - per-token stats history not available yet
    const crossoverWeight = 3
    
    // Pozycja ceny względem SMA (kierunek trendu)
    if (currPrice > sma21 && sma21 > sma50 && sma50 > sma200) {
      // Silny BULL: cena > SMA21 > SMA50 > SMA200
      buyScore += 5
      // Crossover bonus
      buyScore += crossoverWeight
      details.push(`SMA-BULL+5+${crossoverWeight}(c>S21>S50>S200)`)
    } else if (currPrice < sma21 && sma21 < sma50 && sma50 < sma200) {
      // Silny BEAR: cena < SMA21 < SMA50 < SMA200
      sellScore += 5
      // Crossover bonus
      sellScore += crossoverWeight
      details.push(`SMA-BEAR+5+${crossoverWeight}(c<S21<S50<S200)`)
    } else if (sma50 > sma200) {
      // BULL: SMA50 > SMA200 (golden cross)
      buyScore += crossoverWeight
      details.push(`SMA-GOLDEN+${crossoverWeight}(S50>S200)`)
    } else if (sma50 < sma200) {
      // BEAR: SMA50 < SMA200 (death cross)
      sellScore += crossoverWeight
      details.push(`SMA-DEATH+${crossoverWeight}(S50<S200)`)
      details.push('SMA-DEATH+3(S50<S200)')
    } else {
      // Między SMA - kontynuacja
      const diffS21 = currPrice > 0 && sma21 > 0 ? ((currPrice - sma21)/sma21*100) : 0
      if (diffS21 > 0) { buyScore += Math.min(Math.abs(diffS21)*0.5, 1); details.push(`S21↑+${Math.min(Math.abs(diffS21)*0.5,1).toFixed(1)}`) }
      else { sellScore += Math.min(Math.abs(diffS21)*0.5, 1); details.push(`S21↓+${Math.min(Math.abs(diffS21)*0.5,1).toFixed(1)}`) }
    }
    
    // === 3. RSI (momentum) ===
    const rsiVal = parseFloat(ind.rsi)
    if (rsiVal < 30) { buyScore += 2; details.push('RSI+2(OS)') } // oversold
    else if (rsiVal > 70) { sellScore += 2; details.push('RSI-2(OB)') } // overbought
    else if (rsiVal < 40) { buyScore += 1; details.push('RSI+1') }
    else if (rsiVal > 60) { sellScore += 1; details.push('RSI-1') }
    else if (rsiVal > 50) { buyScore += 0.3; details.push('RSI↑+0.3') }
    else { sellScore += 0.3; details.push('RSI↓+0.3') }
    
    // === 4. RSI DIVERGENCE ===
    if (ind.rsiDivergence === 'BULLISH') { buyScore += 5; details.push('RSI-DIV+5') }
    if (ind.rsiDivergence === 'BEARISH') { sellScore += 5; details.push('RSI-DIV-5') }
    
    // === 5. VWAP (cena sprawiedliwa) ===
    const vwap = parseFloat(ind.vwap)
    const diffVwap = ((currPrice - vwap) / vwap) * 100
    if (diffVwap > 0) { buyScore += Math.min(diffVwap * 2, 2); details.push(`VWAP↑+${Math.min(diffVwap*2,2).toFixed(1)}`) }
    else { sellScore += Math.min(Math.abs(diffVwap) * 2, 2); details.push(`VWAP↓+${Math.min(Math.abs(diffVwap)*2,2).toFixed(1)}`) }
    
    
    // === 7. BB (pozycja w kanale + Squeeze) z wagą TF ===
    const tfWeightsBB = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 }
    const bbWeight = tfWeightsBB[tf] || 2
    
    const bbU = parseFloat(ind.bbUpper)
    const bbL = parseFloat(ind.bbLower)
    const bbM = parseFloat(ind.bbMiddle)
    const posBB = bbU !== bbL ? (currPrice - bbL) / (bbU - bbL) * 100 : 50
    // BB Squeeze (BB width < 3% = konsolidacja przed breakout)
    const bbWidth = bbM > 0 && bbU !== bbL ? ((bbU - bbL) / bbM * 100) : 0
    const isSqueeze = bbWidth < 3
    
    // Najpierw sprawdź czy cena przełamuje BB (poza kanałem)
    if (posBB < 0 || posBB > 100) {
      // Przełamanie - BUY jeśli poniżej, SELL jeśli powyżej
      if (posBB < 0) {
        buyScore += 5 * bbWeight  // Silniejsze przy przełamaniu w dół
        details.push(`BB-BREAK-${Math.abs(posBB).toFixed(0)}%↓`)
      } else {
        sellScore += 5 * bbWeight  // Silniejsze przy przełamaniu w górę
        details.push(`BB-BREAK+${(posBB-100).toFixed(0)}%↑`)
      }
    } else if (isSqueeze) {
      // Squeeze = konsolidacja, nie wiemy kierunku
      buyScore += 1 * bbWeight
      sellScore += 1 * bbWeight
      details.push(`BB-SQUEEZE(${bbWidth.toFixed(1)}%⚡)`)
    } else if (posBB < 20) { 
      // Odbicie od dolnej = BYCZE
      buyScore += 3 * bbWeight
      details.push(`BB-LOWER+${3*bbWeight}(${posBB.toFixed(0)}%)`)
    } else if (posBB > 80) { 
      // Odbicie od górnej = NIEDŹWIEDZIE
      sellScore += 3 * bbWeight
      details.push(`BB-UPPER+${3*bbWeight}(${posBB.toFixed(0)}%)`)
    } else if (posBB < 40) { buyScore += 1 * bbWeight; details.push(`BB-Lw+${bbWeight}`) }
    else if (posBB > 60) { sellScore += 1 * bbWeight; details.push(`BB-Uw+${bbWeight}`) }
    
    // === PIVOTS (tylko 15m i 1h) ===
    const tfWeightsPivot = { '15m': 1, '1h': 1, '3h': 0, '1d': 0 }
    const pivotWeight = tfWeightsPivot[tf] || 0
    if (pivotWeight > 0) {
      const pp = parseFloat(ind.pivot), r1 = parseFloat(ind.r1), s1 = parseFloat(ind.s1)
      const r2 = parseFloat(ind.r2), s2 = parseFloat(ind.s2), r3 = parseFloat(ind.r3), s3 = parseFloat(ind.s3)
      
      if (currPrice && s3 && currPrice > s3) { buyScore += 3 * pivotWeight; details.push('PIVOT-S3+3') }
      else if (currPrice && s2 && currPrice > s2 && currPrice < s3) { buyScore += 2 * pivotWeight; details.push('PIVOT-S2+2') }
      else if (currPrice && s1 && currPrice > s1 && currPrice < s2) { buyScore += 1 * pivotWeight; details.push('PIVOT-S1+1') }
      
      if (currPrice && r3 && currPrice < r3) { sellScore += 3 * pivotWeight; details.push('PIVOT-R3+3') }
      else if (currPrice && r2 && currPrice < r2 && currPrice > r3) { sellScore += 2 * pivotWeight; details.push('PIVOT-R2+2') }
      else if (currPrice && r1 && currPrice < r1 && currPrice > r2) { sellScore += 1 * pivotWeight; details.push('PIVOT-R1+1') }
    }
    
    // === TD Sequential (~42% - niska skuteczność) ===
    // Symbol passed via global for now
    const tokenSym = window.currentTokenSymbol || ''
    const tfWeightsTD = { '15m': 1, '1h': 1, '3h': 2, '1d': 3 }
    const tdWeight = tfWeightsTD[tf] || 1
    const tokenMult = getTDScore(tokenSym)
    if (ind.tdBuy >= 9) { buyScore += 3 * tdWeight * tokenMult; details.push(`TD-BUY9+${(3*tdWeight*tokenMult).toFixed(1)}`) }
    if (ind.tdSell >= 9) { sellScore += 3 * tdWeight * tokenMult; details.push(`TD-SELL9+${(3*tdWeight*tokenMult).toFixed(1)}`) }
    
    // === 8. OBV (direction + divergence) ===
    const obvVal = parseInt(ind.obv || 0)
    if (obvVal > 0) { buyScore += 3; details.push('OBV+3(kierunek)') }
    else if (obvVal < 0) { sellScore += 3; details.push('OBV-3(kierunek)') }
    if (ind.obvDivergence === 'BULLISH') { buyScore += 5; details.push('OBV+DIV+5') }
    if (ind.obvDivergence === 'BEARISH') { sellScore += 5; details.push('OBV-DIV-5') }
    
    // === 9. ADL (akumulacja/dystrybucja) - NAJSKUTECZNIEJSZY! ===
    const adlVal = parseInt(ind.adl || 0)
    const adlMult = getADLScore(tokenSym)
    if (adlVal > 0) { buyScore += 5 * adlMult; details.push(`ADL+${(5*adlMult).toFixed(1)}(akumulacja)`) }
    else if (adlVal < 0) { sellScore += 5 * adlMult; details.push(`ADL-${(5*adlMult).toFixed(1)}(dystrybucja)`) }
    // ADL divergence
    if (ind.adlDivergence === 'BULLISH') { buyScore += 5; details.push('ADL+DIV+5') }
    if (ind.adlDivergence === 'BEARISH') { sellScore += 5; details.push('ADL-DIV-5') }
    
    // === PSAR ===
    const psarMult = getPSARScore(tokenSym)
    if (ind.parabolicSignal === 'BUY') { buyScore += 3 * psarMult; details.push(`PSAR+${(3*psarMult).toFixed(1)}`) }
    if (ind.parabolicSignal === 'SELL') { sellScore += 3 * psarMult; details.push(`PSAR-${(3*psarMult).toFixed(1)}`) }
    

    
    // === SUMA ===
    const totalScore = Math.round((buyScore - sellScore) * 10) / 10
    let summarySignal = '—'
    let signalColor = '#30363d'
    if (totalScore >= 3) {
      summarySignal = `🐂 BUY +${totalScore.toFixed(1)}`
      signalColor = '#238636'
    } else if (totalScore <= -3) {
      summarySignal = `🐻 SELL ${totalScore.toFixed(1)}`
      signalColor = '#da3633'
    } else if (totalScore > 0) {
      summarySignal = `🐂 +${totalScore.toFixed(1)}`
      signalColor = '#238636'
    } else if (totalScore < 0) {
      summarySignal = `🐻 ${totalScore.toFixed(1)}`
      signalColor = '#da3633'
    } else {
      summarySignal = '—'
    }
    
    // Debug: pokaż szczegóły punktacji
    const scoreDetails = `net: ${totalScore.toFixed(1)} | ${details.join(', ')}`
    
    return (
      <div style={{padding: '8px', background: '#21262d', borderRadius: '6px', border: '1px solid ' + color}}>
        <div style={{color: color, fontWeight: 'bold', marginBottom: '6px', textAlign: 'center'}}>{label}</div>
        <div style={{fontSize: '10px', lineHeight: '1.6'}}>
          <div style={{textAlign: 'center', marginBottom: '6px'}}>
            <span title={scoreDetails} style={{padding: '3px 8px', borderRadius: '4px', background: signalColor, color: '#fff', fontWeight: 'bold', cursor: 'help'}}>
              {summarySignal}
            </span>
          </div>
          <div><span style={{color: '#8b949e'}}>SMA: </span>{(() => {
            const s21 = parseFloat(ind.sma12 || ind.sma36), s50 = parseFloat(ind.sma50), s200 = parseFloat(ind.sma360)
            const curr = currentPrice || s21
            // Sprawdź pozycję
            if (curr > s21 && s21 > s50 && s50 > s200) {
              return <span style={{color: '#7ee787', fontWeight: 'bold'}}>BULL (c&gt;S21&gt;S50&gt;S200)</span>
            } else if (curr < s21 && s21 < s50 && s50 < s200) {
              return <span style={{color: '#f85149', fontWeight: 'bold'}}>BEAR (c&lt;S21&lt;S50&lt;S200)</span>
            } else if (s50 > s200) {
              return <span style={{color: '#7ee787'}}>Golden Cross</span>
            } else if (s50 < s200) {
              return <span style={{color: '#f85149'}}>Death Cross</span>
            } else {
              return <span style={{color: '#8b949e'}}>Kontynuacja</span>
            }
          })()}</div>
          <div><span style={{color: '#8b949e'}}>RSI: </span>{(() => {
            const r = parseFloat(ind.rsi)
            const div = ind.rsiDivergence || ind.obvDivergence || ind.adlDivergence
            let rsiText
            if (r < 30) rsiText = <span style={{color: '#7ee787', fontWeight: 'bold'}}>OS {r.toFixed(0)}</span>
            else if (r > 70) rsiText = <span style={{color: '#f85149', fontWeight: 'bold'}}>OB {r.toFixed(0)}</span>
            else if (r > 50) rsiText = <span style={{color: '#7ee787'}}>Wzrost {r.toFixed(0)}</span>
            else rsiText = <span style={{color: '#f85149'}}>Spadek {r.toFixed(0)}</span>
            return <span>{rsiText}{div && <span style={{color: div === 'BULLISH' ? '#7ee787' : '#f85149', fontWeight: 'bold', marginLeft: '4px'}}>{div}</span>}</span>
          })()}</div>
          <div><span style={{color: '#8b949e'}}>VWAP: </span>{(() => {
            const v = parseFloat(ind.vwap)
            const curr = currentPrice || v
            const diff = curr > 0 ? ((curr - v) / v * 100) : 0
            const dir = diff >= 0 ? '+' : ''
            const currVol = parseFloat(ind.currentVolume) || 0
            const avgVol = parseFloat(ind.avgVolume) || 1
            const volRatio = currVol / avgVol
            const volText = volRatio > 1.7 ? <span style={{color: '#f0883a', fontWeight: 'bold', marginLeft: '4px'}}>🔥{volRatio.toFixed(1)}x</span> : null
            if (Math.abs(diff) > 1) {
              return <span>{diff >= 0 ? <span style={{color: '#7ee787', fontWeight: 'bold'}}>Kupujący</span> : <span style={{color: '#f85149', fontWeight: 'bold'}}>Sprzedający</span>} {dir}{Math.abs(diff).toFixed(1)}%{volText}</span>
            }
            return <span style={{color: '#8b949e'}}>Balans {dir}{Math.abs(diff).toFixed(1)}%{volText}</span>
          })()}</div>
          <div><span style={{color: '#8b949e'}}>BB: </span>{(() => {
            const up = parseFloat(ind.bbUpper), lo = parseFloat(ind.bbLower), mid = parseFloat(ind.bbMiddle)
            const curr = currentPrice || up
            const pos = up !== lo ? (curr - lo) / (up - lo) * 100 : 50
            const width = mid > 0 && up !== lo ? (up - lo) / mid * 100 : 0
            const isSqueeze = width < 3
            let label, color
            if (isSqueeze) { label = 'SQUEEZE'; color = '#f0883a' }
            else if (pos > 80) { label = 'Opor'; color = '#f85149' }
            else if (pos < 20) { label = 'Wsparcie'; color = '#7ee787' }
            else { label = 'Środek'; color = '#d29922' }
            return <span style={{color, fontWeight: 'bold'}}>{label} {isSqueeze ? '⚡' : Math.round(pos)+'%'} ({width.toFixed(0)}%)</span>
          })()}</div>
          {/* PIVOT POINTS */}
          {ind.pivot && <div><span style={{color: '#8b949e'}}>Pivots: </span>
            <span style={{color: '#a371f7'}}>
              R2: {fmtPrice(ind.r2)} R1: {fmtPrice(ind.r1)} | PP: {fmtPrice(ind.pivot)} | S1: {fmtPrice(ind.s1)} S2: {fmtPrice(ind.s2)}
            </span>
          </div>}
          {/* PSAR - Parabolic SAR */}
          {(ind.psar && ind.psar !== '-' && parseFloat(ind.psar)) && <div><span style={{color: '#8b949e'}}>PSAR: </span>
            {(() => {
              const psar = parseFloat(ind.psar)
              const trend = ind.psarTrend || ind.parabolicSignal || 'UP'
              const curr = currentPrice || psar
              const above = curr > psar
              const color = (trend === 'UP' && above) ? '#7ee787' : (trend === 'DOWN' && !above) ? '#f85149' : '#d29922'
              const label = (trend === 'UP' && above) ? '🐂 BUY' : (trend === 'DOWN' && !above) ? '🐻 SELL' : (trend === 'UP') ? '⚠️ Near' : '⚠️ Near'
              return <span style={{color, fontWeight: 'bold'}}>{label} ({fmtPrice(psar)})</span>
            })()}
          </div>}
          
          {/* TD Sequential */}
          {(ind.tdBuy > 0 || ind.tdSell > 0) && <div><span style={{color: '#8b949e'}}>TD Seq: </span>
            {(() => {
              const stats = tdStats[symbol?.toUpperCase()]
              const wr = typeof stats === 'object' && stats !== null ? stats.wr : stats
              const statColor = wr >= 60 ? '#7ee787' : wr >= 55 ? '#d29922' : wr >= 50 ? '#f0883a' : '#8b949e'
              return <span style={{fontSize: '10px', marginRight: '4px', color: statColor}}>{wr || '?'}%</span>
            })()}
            {ind.tdBuy >= 9 && <span style={{color: '#7ee787', fontWeight: 'bold'}}>BUY 9</span>}
            {ind.tdBuy > 0 && ind.tdBuy < 9 && <span style={{color: '#7ee787'}}>BUY {ind.tdBuy}</span>}
            {ind.tdSell >= 9 && <span style={{color: '#f85149', fontWeight: 'bold'}}>SELL 9</span>}
            {ind.tdSell > 0 && ind.tdSell < 9 && <span style={{color: '#f85149'}}>SELL {ind.tdSell}</span>}
            {ind.tdBuy === 0 && ind.tdSell === 0 && <span style={{color: '#d29922'}}>—</span>}
          </div>}

          {/* PARABOLIC SAR */}
          {ind.parabolicSAR && <div><span style={{color: '#8b949e'}}>Parabolic: </span>
            {(() => {
              const stats = psarStats[symbol?.toUpperCase()]
              const wr = typeof stats === 'object' && stats !== null ? stats.wr : stats
              const statColor = wr >= 60 ? '#7ee787' : wr >= 55 ? '#d29922' : wr >= 50 ? '#f0883a' : '#8b949e'
              return <span style={{fontSize: '10px', marginRight: '4px', color: statColor}}>{wr || '?'}%</span>
            })()}
            <span style={{color: ind.parabolicTrend === 'UP' ? '#7ee787' : '#f85149', fontWeight: 'bold'}}>
              {ind.parabolicTrend === 'UP' ? '↑' : '↓'} SAR: {ind.parabolicSAR}
            </span>
            {ind.parabolicSignal === 'BUY' && <span style={{color: '#7ee787', fontWeight: 'bold', marginLeft: '4px'}}>KUPUJ!</span>}
            {ind.parabolicSignal === 'SELL' && <span style={{color: '#f85149', fontWeight: 'bold', marginLeft: '4px'}}>SPRZEDAJ!</span>}
          </div>}
          <div><span style={{color: '#8b949e'}}>OBV: </span>{(() => {
            const val = parseInt(ind.obv || 0)
            const div = ind.obvDivergence
            if (div === 'BULLISH') return <span style={{color: '#7ee787', fontWeight: 'bold'}}>BULLISH {fmtVol(val)}</span>
            if (div === 'BEARISH') return <span style={{color: '#f85149', fontWeight: 'bold'}}>BEARISH {fmtVol(val)}</span>
            return <span style={{color: '#58a6ff'}}>{fmtVol(val)}</span>
          })()}</div>
          <div><span style={{color: '#8b949e'}}>ADL: </span>{(() => {
            const val = parseInt(ind.adl || 0)
            const div = ind.adlDivergence
            if (div === 'BULLISH') return <span style={{color: '#7ee787', fontWeight: 'bold'}}>Akumulacja {fmtVol(val)}</span>
            if (div === 'BEARISH') return <span style={{color: '#f85149', fontWeight: 'bold'}}>Dystrybucja {fmtVol(val)}</span>
            return <span style={{color: '#58a6ff'}}>{fmtVol(val)}</span>
          })()}</div>

        </div>
      </div>
    )
  }

  return (
    <div style={styles.tableWrap}>
      <div id="debug-tokens-count" style={{position:'fixed',bottom:5,left:5,background:'#000',color:'#0f0',padding:'4px 8px',fontSize:'11px',zIndex:9999,fontFamily:'monospace'}}>DEBUG: loading...</div>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('symbol')}>Token ↕</th>
            <th style={{...styles.th, fontSize: '10px'}} title="sektor z /money-flow (12 sektorow)">SEKTOR</th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('price')}>CENA ↕</th>
            <th style={{...styles.th, fontSize: '10px'}} title="liczba obserwacji na tokenie — klik w liczbe: pokaz w sekcji OBSERWACJE">obs</th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('change24h')}>24h % ↕</th>
            <th style={{...styles.th, cursor: 'pointer', background: sortBy === 'trend' ? '#238636' : '', color: '#3fb950', fontWeight: 'bold'}} onClick={() => onSort('trend')} title="Oś Trendu: [-100..+100] (EMA50 vs ATR)">Trend ↕</th>
            <th style={{...styles.th, cursor: 'pointer', background: sortBy === 'extremity' ? '#238636' : '', color: '#a371f7', fontWeight: 'bold'}} onClick={() => onSort('extremity')} title="Oś Extremity: [-100..+100] (BB %B + RSI). ≤ -75: Sweet Spot Lil Bena">Extremity ↕</th>
            <th style={{...styles.th, cursor: 'pointer', background: sortBy === 'flow' ? '#238636' : '', color: '#58a6ff', fontWeight: 'bold'}} onClick={() => onSort('flow')} title="Oś Flow: [-100..+100] (przepływ OI/cena/vol)">Flow ↕</th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('vol24h')}>Vol $ ↕</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '11px'}} onClick={() => onSort('volRatio')}>VspkS ↕</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '11px'}} onClick={() => onSort('volRatioPerp')}>VspkP ↕</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '11px'}} onClick={() => onSort('oiPct')}>OI % ↕</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '11px'}} onClick={() => onSort('oiVol')}>OI Vol</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '11px'}} onClick={() => onSort('obImbal')}>OB Imbal</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '11px'}} onClick={() => onSort('vsBtc1h')}>vs BTC 1h</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '11px'}} onClick={() => onSort('vsBtc7d')}>vs BTC 7d</th>
            <th style={{...styles.th, fontSize: '10px'}} title="funding za 1h z /hl-funding">FUNDING</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '10px', color: '#58a6ff'}} onClick={() => onSort('planScore')} title="najlepszy plan tokena: strona (near_side), trigger, d_near w ATR; actionable=false => —">PLAN (↑/↓)</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '10px'}} onClick={() => onSort('rr')} title="rr_best z planu">RR</th>
            <th style={{...styles.th, fontSize: '10px'}} title="POZIOMY (opisowo): pos_in_range kubla D/W/M (0 = dołek, 1 = szczyt); tooltip = dist_open_atr per okres. Poziom odniesienia, nie sygnał — 0 wpływu na score. Klik w wiersz = 12 najbliższych pivotów 3h/1d.">POZIOMY</th>
            <th style={{...styles.th, fontSize: '10px'}} title="najnowszy potwierdzony sygnał Bollingera (max 1 na token)">BB</th>
            <th style={{...styles.th, fontSize: '10px'}} title="triage — selektor z /api/v1/triage: T2 / T1 / STALE (T0 = tło rynku → —)">TRIAGE</th>
            <th style={{...styles.th, cursor: 'pointer', fontSize: '10px', color: '#3fb950',
              background: sortBy === 'paper' ? '#238636' : ''}} onClick={() => onSort('paper')}
              title="PAPER: OPEN = pozycja otwarta · DZIŚ +X% = zamknięta dziś · — = brak. Klik sortuje: otwarte na górze. Tooltip i rozwinięcie wiersza = entry/sl/tp1/tp2/size/MFE/MAE/hold/exit">PAPER ↕</th>
            <th style={{...styles.th, cursor: 'pointer', background: '#7c3aed', color: '#fff', fontSize: '10px'}} onClick={() => onSort('kronos3h')}>K-3h</th>
            <th style={{...styles.th, cursor: 'pointer', background: '#7c3aed', color: '#fff', fontSize: '10px'}} onClick={() => onSort('kronos1d')}>K-1d</th>
            <th style={{...styles.th, cursor: 'pointer', background: '#7c3aed', color: '#fff', fontSize: '10px'}} onClick={() => onSort('kronos3d')}>K-3d</th>
            <th style={{...styles.th, cursor: 'pointer', background: '#7c3aed', color: '#fff', fontSize: '10px'}} onClick={() => onSort('kronos7d')}>K-7d</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map(t => {
            const spot = t.metrics?.spot || {}
            const perp = t.metrics?.perp || {}
            const spotRatio = spot?.volRatio ?? 0
            const perpRatio = perp?.volRatio ?? 0
            const isExpanded = expandedRow === t.symbol
            const ind = indicatorsCache[t.symbol]
            const isLoadingInd = loadingIndicators[t.symbol]
            const oiData = t.oi || {}
            const axes = t.technicals?.axes || {}
            
            return (
              <><tr key={t.symbol} style={styles.row} onClick={() => toggleRow(t.symbol)}>
                <td style={{...styles.td, fontWeight: 'bold', color: '#00d9ff'}}>
                  {t.symbol} {isExpanded ? '▼' : '▶'}
                  {(() => {
                    const tr = triageMap[t.symbol] || triageMap[t.symbol?.toUpperCase()]
                    if (!tr) return null
                    const c = tr.tier === 'T2' ? '#f85149' : tr.tier === 'T1' ? '#d29922' : '#484f58'
                    const bg = tr.tier === 'T2' ? '#f8514922' : tr.tier === 'T1' ? '#d2992222' : '#21262d'
                    return (
                      <span title={`triage: score_q ${tr.score_q}/100 · ${tr.tier} · warstwy: ${(tr.layers || []).join(', ') || '—'} · triggery: ${(tr.triggers || []).join(',') || 'brak'}`}
                        style={{marginLeft: '6px', padding: '1px 5px', borderRadius: '3px', fontSize: '10px',
                                fontWeight: 'bold', color: c, background: bg, border: `1px solid ${c}44`}}>
                        {tr.tier} {tr.score_q}
                      </span>
                    )
                  })()}
                </td>
                {/* SEKTOR (z /money-flow) + CENA */}
                <td style={styles.td}><SectorCell sector={t.sector} label={t.sectorLabel} /></td>
                <td style={styles.td}><PriceCell price={t.price} /></td>
                <td style={{...styles.td, textAlign: 'center', fontSize: '11px'}}
                  onClick={e => {
                    e.stopPropagation()
                    const c = obsLookup(obsCounts, t.symbol)
                    if (c && c.all > 0 && onObsClick) onObsClick(t.symbol)
                  }}>
                  {(() => {
                    const c = obsLookup(obsCounts, t.symbol)
                    if (!c || !c.all) return <span style={{ color: '#484f58' }}>·</span>
                    const prop = c.propozycje || 0
                    const col = prop ? '#7ee787' : '#d29922'
                    return (
                      <span title={`${c.all} obserwacji na ${t.symbol} (etap 5–6: ${prop}) — klik: pokaz w OBSERWACJE`}
                        style={{ cursor: 'pointer', padding: '1px 6px', borderRadius: '8px', fontWeight: 'bold',
                                 color: col, border: `1px solid ${prop ? '#238636' : '#9e6a03'}`,
                                 background: prop ? '#23863622' : '#9e6a0318' }}>👁 {c.all}</span>
                    )
                  })()}
                </td>
                <td style={{...styles.td, color: (spot?.change24h ?? perp?.change24h ?? 0) > 0 ? '#7ee787' : (spot?.change24h ?? perp?.change24h ?? 0) < 0 ? '#f85149' : '#8b949e'}}>
                  {(spot?.change24h ?? perp?.change24h) != null ? (spot?.change24h ?? perp?.change24h).toFixed(2) + '%' : '-'}
                </td>
                {/* OSIE SCORE — z jednego batcha /api/v1/score/batch */}
                <td style={styles.td}><AxisCell v={axes?.trend} title="Oś Trend [-100..+100] (EMA50 vs ATR), z /api/v1/score/batch" /></td>
                <td style={styles.td}><AxisCell v={axes?.extremity} title="Oś Extremity [-100..+100] (BB %B + RSI). ≤ -75: Sweet Spot Lil Bena" hint={axes?.extremity != null && axes.extremity <= -75 ? '🎯 ' : ''} /></td>
                <td style={styles.td}><AxisCell v={axes?.flow} title="Oś Flow [-100..+100] (przepływ OI/cena/vol), z /api/v1/score/batch" /></td>
                <td style={styles.td}>
                  <div style={{color: '#d29922'}}>{fmtVol(spot?.vol24h)}</div>
                  <div style={{color: '#58a6ff', fontSize: '11px'}}>{fmtVol(perp?.vol24h)}</div>
                </td>
                <td style={{...styles.td, fontSize: '11px', textAlign: 'center', color: '#d29922'}}>
                  {spot?.vol24h ? fmtVol(spot.vol24h) : '-'}
                </td>
                <td style={{...styles.td, fontSize: '11px', textAlign: 'center', color: '#58a6ff'}}>
                  {perp?.vol24h ? fmtVol(perp.vol24h) : '-'}
                </td>
                <td style={{...styles.td, fontSize: '11px', textAlign: 'center'}}>
                  {t.oi?.oi ? (
                    <span style={{color: t.oi.pctFromAvg != null ? (t.oi.pctFromAvg >= 0 ? '#7ee787' : '#f85149') : '#8b949e', fontWeight: 'bold'}}>
                      {t.oi.pctFromAvg != null ? (t.oi.pctFromAvg >= 0 ? '+' : '') + t.oi.pctFromAvg.toFixed(0) + '%' : '--'}
                    </span>
                  ) : (
                    <span style={{color: '#8b949e'}}>—</span>
                  )}
                </td>
                <td style={{...styles.td, fontSize: '11px', textAlign: 'center'}}>
                  {t.oi?.volatility != null ? (
                    <span style={{color: t.oi.volatility < 5 ? '#7ee787' : t.oi.volatility < 15 ? '#d29922' : '#f85149'}}>
                      {t.oi.volatility.toFixed(0)}%
                    </span>
                  ) : (
                    <span style={{color: '#8b949e'}}>—</span>
                  )}
                </td>
                <td style={{...styles.td, fontSize: '11px', textAlign: 'center'}}>
                  {t.ob?.imbalance != null ? (
                    <span style={{color: t.ob.imbalance > 52 ? '#7ee787' : t.ob.imbalance < 48 ? '#f85149' : '#8b949e', fontWeight: 'bold'}}>
                      {t.ob.imbalance > 50 ? '🟢' : t.ob.imbalance < 50 ? '🔴' : '⚖️'} {t.ob.imbalance.toFixed(1)}
                    </span>
                  ) : (
                    <span style={{color: '#8b949e'}}>—</span>
                  )}
                </td>

                <td style={{...styles.td, fontSize: '11px', textAlign: 'center'}}>
                  {(() => {
                    const vs1 = t.metrics?.vsBtc1h || 0
                    if (!vs1) return <span style={{color: '#8b949e'}}>—</span>
                    const color1 = vs1 > 0 ? '#7ee787' : '#f85149'
                    const label1 = vs1 > 0 ? '🟢' : '🔴'
                    return <span style={{color: color1, fontWeight: 'bold'}}>{label1} {vs1 > 0 ? '+' : ''}{vs1.toFixed(1)}%</span>
                  })()}
                </td>
                <td style={{...styles.td, fontSize: '11px', textAlign: 'center'}}>
                  {(() => {
                    const vs7 = t.metrics?.vsBtc7d || 0
                    if (!vs7) return <span style={{color: '#8b949e'}}>—</span>
                    const color7 = vs7 > 0 ? '#7ee787' : '#f85149'
                    const label7 = vs7 > 0 ? '🟢' : '🔴'
                    return <span style={{color: color7, fontWeight: 'bold'}}>{label7} {vs7 > 0 ? '+' : ''}{vs7.toFixed(1)}%</span>
                  })()}
                </td>
                {/* WARSTWY DECYZYJNE: FUNDING · PLAN · RR · BB · TRIAGE */}
                <td style={{...styles.td, textAlign: 'center'}}><FundingCell rate={t.fundingRate} /></td>
                <td style={styles.td}><PlanCell plan={t.plan} /></td>
                <td style={{...styles.td, textAlign: 'center'}}><RrCell plan={t.plan} /></td>
                <td style={styles.td}><LevelsCell levels={t.levels} /></td>
                <td style={{...styles.td, textAlign: 'center'}}><BbCell bb={t.bb} /></td>
                <td style={{...styles.td, textAlign: 'center'}}><TriageCell triage={t.triage} /></td>
                {/* PAPER: pozycja otwarta / zamknięta dziś (karta t_046b9fdd) */}
                <td style={{...styles.td, textAlign: 'center'}}>
                  <PaperCell rec={paperMap[t.symbol] || paperMap[String(t.symbol || '').toUpperCase()]} />
                </td>
                {/* Kronos Predictions */}
                <td style={{...styles.td, textAlign: 'center', fontSize: '10px'}}>
                  {typeof kronosPredictions[t.symbol]?.['3h']?.change_pct === 'number' ? (
                    <span style={{color: kronosPredictions[t.symbol]['3h'].change_pct > 0 ? '#7ee787' : '#f85149', fontWeight: 'bold'}}>
                      {(kronosPredictions[t.symbol]['3h'].change_pct > 0 ? '+' : '') + kronosPredictions[t.symbol]['3h'].change_pct.toFixed(1)}%
                    </span>
                  ) : <span style={{color: '#8b949e'}}>—</span>}
                </td>
                <td style={{...styles.td, textAlign: 'center', fontSize: '10px'}}>
                  {typeof kronosPredictions[t.symbol]?.['1d']?.change_pct === 'number' ? (
                    <span style={{color: kronosPredictions[t.symbol]['1d'].change_pct > 0 ? '#7ee787' : '#f85149', fontWeight: 'bold'}}>
                      {(kronosPredictions[t.symbol]['1d'].change_pct > 0 ? '+' : '') + kronosPredictions[t.symbol]['1d'].change_pct.toFixed(1)}%
                    </span>
                  ) : <span style={{color: '#8b949e'}}>—</span>}
                </td>
                <td style={{...styles.td, textAlign: 'center', fontSize: '10px'}}>
                  {typeof kronosPredictions[t.symbol]?.['3d']?.change_pct === 'number' ? (
                    <span style={{color: kronosPredictions[t.symbol]['3d'].change_pct > 0 ? '#7ee787' : '#f85149', fontWeight: 'bold'}}>
                      {(kronosPredictions[t.symbol]['3d'].change_pct > 0 ? '+' : '') + kronosPredictions[t.symbol]['3d'].change_pct.toFixed(1)}%
                    </span>
                  ) : <span style={{color: '#8b949e'}}>—</span>}
                </td>
                <td style={{...styles.td, textAlign: 'center', fontSize: '10px'}}>
                  {typeof kronosPredictions[t.symbol]?.['7d']?.change_pct === 'number' ? (
                    <span style={{color: kronosPredictions[t.symbol]['7d'].change_pct > 0 ? '#7ee787' : '#f85149', fontWeight: 'bold'}}>
                      {(kronosPredictions[t.symbol]['7d'].change_pct > 0 ? '+' : '') + kronosPredictions[t.symbol]['7d'].change_pct.toFixed(1)}%
                    </span>
                  ) : <span style={{color: '#8b949e'}}>—</span>}
                </td>
              </tr>
              {isExpanded && (
                <tr key={t.symbol + '-detail'} style={styles.rowExpanded}>
                  <td colSpan={27} style={{...styles.td, padding: '12px', minWidth: '1200px'}}>
                    <PaperDetailPanel rec={paperMap[t.symbol] || paperMap[String(t.symbol || '').toUpperCase()]} symbol={t.symbol} />
                    <LevelsPivotsPanel symbol={t.symbol} levels={t.levels} />
                    {isLoadingInd ? (
                      <div style={{color: '#8b949e'}}>Loading indicators...</div>
                    ) : ind ? (
                      <div>
                        <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px'}}>
                          <strong style={{color: '#00d9ff'}}>{t.symbol}</strong>
                          <button 
                            onClick={() => {
                              window.dispatchEvent(new CustomEvent('analyzeToken', { detail: {
                                symbol: t.symbol,
                                metrics: t.metrics,
                                technicals: t.technicals,
                                oi: t.oi,
                                indicators: ind
                              }}))
                            }}
                            style={{
                              background: '#58a6ff', color: '#fff', border: 'none', borderRadius: '4px', 
                              padding: '6px 12px', fontWeight: 'bold', cursor: 'pointer'
                            }}
                          >
                            📋 Report
                          </button>
                        </div>
                        <TriageDrillPanel symbol={t.symbol} marketContext={triageMeta?.context} snapshotUtc={triageMeta?.utc} />
                        <strong style={{color: '#00d9ff'}}>WSKAŹNIKI + WYKRES</strong>
                        
                        {/* CROSS-EXCHANGE DIVERGENCE */}
                        {(() => {
                          const div = divergenceCache[t.symbol.toUpperCase()]
                          if (loadingDivergence[t.symbol.toUpperCase()]) return <span style={{color: '#8b949e', fontSize: '11px', marginLeft: '12px'}}>🔄 HL vs Binance...</span>
                          if (!div || div.error) return <span style={{color: '#8b949e', fontSize: '11px', marginLeft: '12px'}}>🌐 HL↔Bin: N/A</span>
                          if (div.divergence_pct === null) return null
                          const d = parseFloat(div.divergence_pct)
                          const color = Math.abs(d) > 0.15 ? '#f85149' : Math.abs(d) > 0.05 ? '#d29922' : '#7ee787'
                          const bgColor = Math.abs(d) > 0.15 ? '#f8514922' : Math.abs(d) > 0.05 ? '#d2992222' : '#7ee78722'
                          const sign = d >= 0 ? '+' : ''
                          return (
                            <span title={`HL: $${div.hl_price?.toLocaleString()} | Binance: $${div.binance_price?.toLocaleString()} | ${div.signal}`}
                                  style={{marginLeft: '12px', padding: '2px 8px', background: bgColor, borderRadius: '4px', fontSize: '11px', color: color, fontWeight: 'bold'}}>
                              🌐 HL↔Bin: {sign}{d.toFixed(3)}% ({div.signal})
                            </span>
                          )
                        })()}
                        
                        {/* TIMEFRAMES - 4 columns at top */}
                        <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: '8px', marginTop: '8px'}}>
                          {/* 15m */}
                          {renderTimeframePanel('15m', ind['15m'], '#f0883a', '⏱️ 15m', t.metrics?.hl?.currentPrice || t.metrics?.spot?.currentPrice, t.symbol)}
                          
                          {/* 1h */}
                          {renderTimeframePanel('1h', ind['1h'], '#58a6ff', '⏱️ 1h', t.metrics?.hl?.currentPrice || t.metrics?.spot?.currentPrice, t.symbol)}
                          
                          {/* 3h */}
                          {renderTimeframePanel('3h', ind['3h'], '#a371f7', '⏱️ 3h', t.metrics?.hl?.currentPrice || t.metrics?.spot?.currentPrice, t.symbol)}
                          
                          {/* 1d */}
                          {renderTimeframePanel('1d', ind['1d'], '#7ee787', '📅 1d', t.metrics?.hl?.currentPrice || t.metrics?.spot?.currentPrice, t.symbol)}
                        </div>

                        {/* === NOWY SYSTEM === */}
                        {renderNewSystemPanel(
                          ind['15m'],
                          ind['1h'],
                          ind['3h'],
                          ind['1d'],
                          t.metrics?.hl?.currentPrice || t.metrics?.spot?.currentPrice,
                          t.symbol
                        )}

                        {/* CHART - full width below */}
                        <div style={{marginTop: '12px'}}>
                          <div style={{display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px'}}>
                            <span style={{fontSize: '11px', color: '#8b949e'}}>TV Symbol:</span>
                            {editingTvSymbol === t.symbol ? (
                              <>
                                <input
                                  value={tvInputValue}
                                  onChange={e => setTvInputValue(e.target.value)}
                                  onKeyDown={e => {
                                    if (e.key === 'Enter') {
                                      const next = {...tvOverrides, [t.symbol]: tvInputValue.trim()}
                                      setTvOverrides(next)
                                      localStorage.setItem('tvSymbolOverrides', JSON.stringify(next))
                                      setEditingTvSymbol(null)
                                    }
                                    if (e.key === 'Escape') setEditingTvSymbol(null)
                                  }}
                                  placeholder={t.symbol}
                                  style={{background: '#21262d', border: '1px solid #58a6ff', borderRadius: '4px', color: '#e6edf3', padding: '2px 8px', fontSize: '11px', width: '180px'}}
                                  autoFocus
                                />
                                <button onClick={() => {
                                  const next = {...tvOverrides, [t.symbol]: tvInputValue.trim()}
                                  setTvOverrides(next)
                                  localStorage.setItem('tvSymbolOverrides', JSON.stringify(next))
                                  setEditingTvSymbol(null)
                                }} style={{background: '#238636', border: 'none', borderRadius: '4px', color: '#fff', padding: '2px 8px', fontSize: '11px', cursor: 'pointer'}}>Save</button>
                                <button onClick={() => setEditingTvSymbol(null)} style={{background: '#21262d', border: '1px solid #30363d', borderRadius: '4px', color: '#8b949e', padding: '2px 8px', fontSize: '11px', cursor: 'pointer'}}>Cancel</button>
                              </>
                            ) : (
                              <>
                                <span style={{fontSize: '11px', color: tvOverrides[t.symbol] ? '#7ee787' : '#d29922', fontFamily: 'monospace'}}>
                                  {tvOverrides[t.symbol] || 'auto'}
                                </span>
                                <button onClick={() => { setEditingTvSymbol(t.symbol); setTvInputValue(tvOverrides[t.symbol] || '') }} style={{background: '#21262d', border: '1px solid #30363d', borderRadius: '4px', color: '#58a6ff', padding: '2px 8px', fontSize: '11px', cursor: 'pointer'}}>✏️ Edit</button>
                                {tvOverrides[t.symbol] && (
                                  <button onClick={() => {
                                    const next = {...tvOverrides}
                                    delete next[t.symbol]
                                    setTvOverrides(next)
                                    localStorage.setItem('tvSymbolOverrides', JSON.stringify(next))
                                  }} style={{background: '#21262d', border: '1px solid #30363d', borderRadius: '4px', color: '#f85149', padding: '2px 8px', fontSize: '11px', cursor: 'pointer'}}>Reset</button>
                                )}
                              </>
                            )}
                            {/* Interval buttons */}
                            <div style={{display: 'flex', alignItems: 'center', gap: '4px', marginTop: '4px', marginLeft: '0px'}}>
                              <span style={{fontSize: '10px', color: '#8b949e'}}>TF:</span>
                              {['15', '60', '180', '240', 'D'].map(ival => {
                                const labels = {15: '15m', 60: '1H', 180: '3H', 240: '4H', D: '1D'}
                                const active = tvIntervals[t.symbol] === ival
                                return (
                                  <button key={ival} onClick={() => {
                                    const next = {...tvIntervals, [t.symbol]: ival}
                                    setTvIntervals(next)
                                    localStorage.setItem('tvIntervalOverrides', JSON.stringify(next))
                                  }} style={{background: active ? '#238636' : '#21262d', border: active ? '1px solid #2ea043' : '1px solid #30363d', borderRadius: '4px', color: active ? '#fff' : '#8b949e', padding: '1px 6px', fontSize: '10px', cursor: 'pointer'}}>
                                    {labels[ival]}
                                  </button>
                                )
                              })}
                              {tvIntervals[t.symbol] && (
                                <button onClick={() => {
                                  const next = {...tvIntervals}
                                  delete next[t.symbol]
                                  setTvIntervals(next)
                                  localStorage.setItem('tvIntervalOverrides', JSON.stringify(next))
                                }} style={{background: '#21262d', border: '1px solid #30363d', borderRadius: '4px', color: '#f85149', padding: '1px 6px', fontSize: '10px', cursor: 'pointer'}}>×</button>
                              )}
                              {/* Ichimoku toggle */}
                              <span style={{fontSize: '10px', color: '#8b949e', marginLeft: '8px'}}>☁️:</span>
                              <button onClick={() => {
                                const next = {...tvIchimoku, [t.symbol]: !tvIchimoku[t.symbol]}
                                setTvIchimoku(next)
                                localStorage.setItem('tvIchimokuOverrides', JSON.stringify(next))
                              }} style={{background: tvIchimoku[t.symbol] ? '#238636' : '#21262d', border: tvIchimoku[t.symbol] ? '1px solid #2ea043' : '1px solid #30363d', borderRadius: '4px', color: tvIchimoku[t.symbol] ? '#fff' : '#8b949e', padding: '1px 6px', fontSize: '10px', cursor: 'pointer'}}>
                                {tvIchimoku[t.symbol] ? 'ON' : 'OFF'}
                              </button>
                            </div>
                          </div>
                          <TradingViewWidget
                            key={'tv-' + t.symbol + '-' + expandedRow}
                            symbol={t.symbol}
                            height={350}
                            width={1100}
                            customTvSymbol={tvOverrides[t.symbol] || null}
                            savedInterval={tvIntervals[t.symbol] || null}
                            savedIchimoku={tvIchimoku[t.symbol] || false}
                          />
                        </div>
                        
                        
                        {/* OI SPARKLINE - only sparkline, no chart */}
                        {t.oi?.sparkline && t.oi.sparkline.length > 0 && (
                          <div style={{marginTop: '12px', paddingTop: '12px', borderTop: '1px solid #30363d'}}>
                            <strong style={{color: '#58a6ff'}}>📊 OI HISTORY</strong>
                            
                            {/* OI Sparkline */}
                            <div style={{height: '50px', background: '#0d1117', borderRadius: '4px', position: 'relative', overflow: 'hidden', marginTop: '8px'}}>
                              <svg width="1100" height="50" style={{display: 'block'}}>
                                <defs>
                                  <linearGradient id="oiGrad-{symbol}" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor="#58a6ff" stopOpacity="0.4"/>
                                    <stop offset="100%" stopColor="#58a6ff" stopOpacity="0"/>
                                  </linearGradient>
                                </defs>
                                {(() => {
                                  const data = t.oi.sparkline
                                  const values = data.map(d => d.oi)
                                  const min = Math.min(...values)
                                  const max = Math.max(...values)
                                  const range = max - min || 1
                                  const width = 1100
                                  const height = 50
                                  const points = data.map((d, i) => {
                                    const x = (i / (data.length - 1)) * width
                                    const y = height - ((d.oi - min) / range) * height
                                    return `${x},${y}`
                                  }).join(' ')
                                  const areaPoints = `0,${height} ${points} ${width},${height}`
                                  return (
                                    <>
                                      <polygon points={areaPoints} fill={`url(#oiGrad-${t.symbol})`} />
                                      <polyline points={points} fill="none" stroke="#58a6ff" strokeWidth="1.5" />
                                    </>
                                  )
                                })()}
                              </svg>
                            </div>
                            {/* OI Stats */}
                            <div style={{display: 'flex', gap: '8px', marginTop: '8px', fontSize: '10px'}}>
                              <div style={{padding: '4px 8px', background: '#21262d', borderRadius: '4px'}}>
                                <span style={{color: '#8b949e'}}>Max: </span>
                                <span style={{color: '#f85149', fontWeight: 'bold'}}>{t.oi.maxOI?.toFixed(0) || '--'}</span>
                              </div>
                              <div style={{padding: '4px 8px', background: '#21262d', borderRadius: '4px'}}>
                                <span style={{color: '#8b949e'}}>Avg: </span>
                                <span style={{color: '#d29922', fontWeight: 'bold'}}>{t.oi.avgOI?.toFixed(0) || '--'}</span>
                              </div>
                              <div style={{padding: '4px 8px', background: '#21262d', borderRadius: '4px'}}>
                                <span style={{color: '#8b949e'}}>Min: </span>
                                <span style={{color: '#7ee787', fontWeight: 'bold'}}>{t.oi.minOI?.toFixed(0) || '--'}</span>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* OB HISTORY - Order Book Imbalance History */}
                        {obHistoryCache[t.symbol.toUpperCase()] && obHistoryCache[t.symbol.toUpperCase()].length > 0 && (
                          <div style={{marginTop: '12px', paddingTop: '12px', borderTop: '1px solid #30363d'}}>
                            <strong style={{color: '#f778ba'}}>📊 OB IMBALANCE HISTORY</strong>
                            
                            {/* OB Sparkline */}
                            <div style={{height: '50px', background: '#0d1117', borderRadius: '4px', position: 'relative', overflow: 'hidden', marginTop: '8px'}}>
                              <svg width="1100" height="50" style={{display: 'block'}}>
                                <defs>
                                  <linearGradient id="obGrad-{symbol}" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor="#f778ba" stopOpacity="0.4"/>
                                    <stop offset="100%" stopColor="#f778ba" stopOpacity="0"/>
                                  </linearGradient>
                                </defs>
                                {(() => {
                                  const data = obHistoryCache[t.symbol.toUpperCase()]
                                  const values = data.map(d => d.imbalance)
                                  const min = Math.min(...values)
                                  const max = Math.max(...values)
                                  const range = max - min || 1
                                  const width = 1100
                                  const height = 50
                                  const points = data.map((d, i) => {
                                    const x = (i / (data.length - 1)) * width
                                    const y = height - ((d.imbalance - min) / range) * height
                                    return `${x},${y}`
                                  }).join(' ')
                                  const areaPoints = `0,${height} ${points} ${width},${height}`
                                  return (
                                    <>
                                      <polygon points={areaPoints} fill={`url(#obGrad-${t.symbol})`} />
                                      <polyline points={points} fill="none" stroke="#f778ba" strokeWidth="1.5" />
                                      {/* 50% line */}
                                      <line x1="0" y1={height/2} x2={width} y2={height/2} stroke="#444" strokeWidth="0.5" strokeDasharray="2,2" />
                                    </>
                                  )
                                })()}
                              </svg>
                            </div>
                            {/* OB Stats */}
                            <div style={{display: 'flex', gap: '8px', marginTop: '8px', fontSize: '10px'}}>
                              <div style={{padding: '4px 8px', background: '#21262d', borderRadius: '4px'}}>
                                <span style={{color: '#8b949e'}}>Max: </span>
                                <span style={{color: '#f85149', fontWeight: 'bold'}}>{Math.max(...(obHistoryCache[t.symbol.toUpperCase()] || []).map(d => d.imbalance)).toFixed(1)}%</span>
                              </div>
                              <div style={{padding: '4px 8px', background: '#21262d', borderRadius: '4px'}}>
                                <span style={{color: '#8b949e'}}>Avg: </span>
                                <span style={{color: '#d29922', fontWeight: 'bold'}}>{(obHistoryCache[t.symbol.toUpperCase()].reduce((a,b) => a + b.imbalance, 0) / obHistoryCache[t.symbol.toUpperCase()].length).toFixed(1)}%</span>
                              </div>
                              <div style={{padding: '4px 8px', background: '#21262d', borderRadius: '4px'}}>
                                <span style={{color: '#8b949e'}}>Min: </span>
                                <span style={{color: '#7ee787', fontWeight: 'bold'}}>{Math.min(...(obHistoryCache[t.symbol.toUpperCase()] || []).map(d => d.imbalance)).toFixed(1)}%</span>
                              </div>
                            </div>
                          </div>
                        )}
                        
                      </div>
                    ) : (
                      <div style={{padding: '12px', background: '#161b22', borderRadius: '6px'}}>
                        <div style={{color: '#f85149', marginBottom: '4px', fontWeight: 'bold'}}>⚠ No indicators data</div>
                        <div style={{color: '#8b949e', fontSize: '11px', marginBottom: '8px'}}>
                          Indicators fetch failed. Spróbuj Retry lub sprawdź konsolę przeglądarki (F12).
                        </div>
                        <button 
                          onClick={() => {
                            delete indicatorsCache[t.symbol]
                            toggleRow(t.symbol)
                          }}
                          style={{
                            background: '#238636', color: '#fff', border: 'none', borderRadius: '4px',
                            padding: '4px 12px', fontSize: '11px', fontWeight: '600', cursor: 'pointer'
                          }}
                        >
                          🔄 Retry
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              )}
              </>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
export { ScreenerTable }

// === RSI VARIANTS ===
// A1: RSI above/below threshold, A2: RSI divergence, B1: RSI above 50, etc.
// === CIĄGŁA SKALA SYGNAŁÓW: bez limitu, wartości mogą wyjść poza ±1 ===
// Formuła bazowa: (50 - rsi) / 50 → RSI 0 = +1.0 (max LONG), RSI 100 = -1.0 (max SHORT)
// Wartości NIE są clampowane — mogą wyjść poza ±1 przy ekstremalnych odczytach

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

// === SMA VARIANTS ===
// Position of price relative to SMAs, crossovers, distance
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

// === VWAP VARIANTS ===
// VWAP position, crossovers, bands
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

// === TD VARIANTS ===
// TD Sequential — continuous (0-9 count → 0 to +1/-1 signal)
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

// === OBV VARIANTS ===
// OBV direction and momentum — continuous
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

// === ADL VARIANTS ===
// ADL direction, divergence, momentum — continuous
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

// === PSAR VARIANTS ===
// PSAR trend and signals — continuous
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

// === PIVOT VARIANTS ===
// Pivot point analysis — continuous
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

// === AGGREGATE ALL VARIANTS ===
