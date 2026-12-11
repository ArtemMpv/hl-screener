/**
 * macroAxesAggregator.js — oblicza globalne statystyki 3 Osi dla uniwersum tokenów.
 */
export function aggregateMarketAxes(tokens = []) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return {
      count: 0,
      avgTrend: 0,
      avgExtremity: 0,
      avgFlow: 0,
      lilBenOversoldCount: 0,
      momentumCount: 0,
      breakoutCount: 0,
    }
  }

  let sumTrend = 0
  let sumExtremity = 0
  let sumFlow = 0
  let validCount = 0
  let lilBenOversold = 0
  let momentum = 0
  let breakout = 0

  for (const t of tokens) {
    const ax = t.axes || t.scoringAxes
    if (!ax) continue
    const tr = Number(ax.trend) || 0
    const ex = Number(ax.extremity) || 0
    const fl = Number(ax.flow) || 0

    sumTrend += tr
    sumExtremity += ex
    sumFlow += fl
    validCount++

    if (ex <= -75) lilBenOversold++
    if (tr >= 40) momentum++
    if (fl >= 50) breakout++
  }

  const count = validCount || 1
  return {
    count: validCount,
    avgTrend: Math.round((sumTrend / count) * 100) / 100,
    avgExtremity: Math.round((sumExtremity / count) * 100) / 100,
    avgFlow: Math.round((sumFlow / count) * 100) / 100,
    lilBenOversoldCount: lilBenOversold,
    momentumCount: momentum,
    breakoutCount: breakout,
  }
}
