/**
 * convergenceMiddleware.js — Warstwa analityczno-kalibracyjna zbieżności w Screenerze.
 * 
 * Wylicza wskaźnik konfluencji oraz wykryty wzorzec/profil rynkowy:
 * - PATERN_A_CONTINUATION (Pełna zgodność momentum i geometrii)
 * - PATERN_B_REVERSAL_SWEEP (Dywergencja ze sweepem płynności — Lil Ben)
 * - PATERN_C_LAGGING_OR_COUNTER (Konflikt kierunku bez potwierdzenia)
 * - PATERN_NEUTRAL_RANGE (Konsolidacja wokół zera)
 */

export function evaluateConvergence(direction, normalizedScore, options = {}) {
  const dir = String(direction || '').toUpperCase()
  const score = Number(normalizedScore || 0)
  const isSweep = Boolean(options.sweep || options.is_sweep)
  const entryVariant = options.entry_variant || options.entryVariant

  // 1. Patern A: Pełna zgodność trendowa
  if ((dir === 'LONG' && score >= 25) || (dir === 'SHORT' && score <= -25)) {
    return {
      state: 'PELNA_ZGODNOSC',
      label: 'Pełna zgodność (Trend/Continuation)',
      pattern: 'PATERN_A_CONTINUATION',
      badge: '🎯 Trend',
      color: '#3fb950', // zielony
      confluence: Math.min(100, Math.round(Math.abs(score))),
      canEnter: true,
      reason: 'Momentum i wskaźniki w 100% potwierdzają kierunek setupu'
    }
  }

  // 2. Patern B: Reversal Sweep (Lil Ben / SMC Liquidity Hunt)
  if ((dir === 'LONG' && score <= -15 && (isSweep || entryVariant === 'post_sweep_reclaim')) ||
      (dir === 'SHORT' && score >= 15 && (isSweep || entryVariant === 'post_sweep_reclaim'))) {
    return {
      state: 'DYWERGENCJA',
      label: 'Dywergencja (Reversal/Sweep)',
      pattern: 'PATERN_B_REVERSAL_SWEEP',
      badge: '⚡ Sweep Reversal',
      color: '#a371f7', // fioletowy (wysoka wartość oczekiwana)
      confluence: Math.min(100, Math.round(50 + Math.abs(score) * 0.5)),
      canEnter: true,
      reason: 'Polowanie na płynność w strefie skrajnego wyprzedania/wykupienia'
    }
  }

  // 3. Rozbieżność neutralna
  if (score > -20 && score < 20) {
    return {
      state: 'ROZBIEZNOSC_NEUTRALNA',
      label: 'Rozbieżność neutralna (Konsolidacja)',
      pattern: 'PATERN_NEUTRAL_RANGE',
      badge: '⚖️ Neutralny',
      color: '#d29922', // żółty/bursztynowy
      confluence: 50,
      canEnter: false,
      reason: 'Brak wyraźnego biasu ze wskaźników tabeli — rynek w konsolidacji'
    }
  }

  // 4. Sprzeczność / Lagging trap
  return {
    state: 'SPRZECZNY',
    label: 'Sprzeczność (Lagging / Counter-trend)',
    pattern: 'PATERN_C_LAGGING_OR_COUNTER',
    badge: '🚫 Konflikt',
    color: '#f85149', // czerwony
    confluence: Math.max(0, Math.round(50 - Math.abs(score) * 0.5)),
    canEnter: false,
    reason: 'Setup przeciwko silnemu momentum bez potwierdzonego sweepa'
  }
}
