import React, { useMemo } from 'react'
import { aggregateMarketAxes } from '../utils/macroAxesAggregator.js'
import { calcThreeAxes } from '../scoringEngine.js'

const C = {
  bg: '#161b22', line: '#30363d', txt: '#c9d1d9', dim: '#8b949e',
  purple: '#a371f7', green: '#3fb950', red: '#f85149', blue: '#58a6ff', warn: '#d29922'
}

export function MarketAxesCard({ tokens = [] }) {
  const stats = useMemo(() => {
    const tokensWithAxes = (tokens || []).map(t => {
      if (t.axes) return t
      if (t.scoringAxes) return { ...t, axes: t.scoringAxes }
      if (t.indicators) {
        try {
          const axes = calcThreeAxes(t.indicators, t.price || t.lastPrice || 0)
          return { ...t, axes }
        } catch {
          return t
        }
      }
      return t
    })
    return aggregateMarketAxes(tokensWithAxes)
  }, [tokens])

  const exColor = stats.avgExtremity <= -50 ? C.purple : stats.avgExtremity >= 50 ? C.red : C.dim
  const trColor = stats.avgTrend > 15 ? C.green : stats.avgTrend < -15 ? C.red : C.dim

  return (
    <div style={{
      background: C.bg, border: `1px solid ${C.line}`, borderRadius: 6,
      padding: '12px 16px', marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 10,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid #21262d', paddingBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ color: C.dim, fontSize: 11, fontWeight: 600, letterSpacing: 0.5 }}>PANORAMA 3 OSI RYNKU (170 TOKENÓW)</span>
          <span style={{ fontSize: 10, color: C.dim, background: '#21262d', padding: '2px 6px', borderRadius: 4 }}>
            próba: {stats.count} tokenów
          </span>
        </div>
        {stats.lilBenOversoldCount > 0 && (
          <div style={{ fontSize: 11, color: C.purple, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
            <span>🎯 LIL BEN SWEET SPOT:</span>
            <span>{stats.lilBenOversoldCount} {stats.lilBenOversoldCount === 1 ? 'token' : 'tokeny'} (Extremity ≤ -75)</span>
          </div>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
        {/* Extremity */}
        <div style={{ background: '#0d1117', padding: '8px 12px', borderRadius: 6, border: '1px solid #21262d' }}>
          <div style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase' }}>OŚ EXTREMITY (WYPRZEDANIE / WYKUP)</div>
          <div style={{ fontSize: 18, fontWeight: 700, color: exColor, marginTop: 4 }}>
            {stats.avgExtremity > 0 ? `+${stats.avgExtremity}` : stats.avgExtremity}
          </div>
          <div style={{ fontSize: 11, color: C.dim, marginTop: 2 }}>
            {stats.avgExtremity <= -50 ? 'Rynek mocno wyprzedany (strefa odbić)' : stats.avgExtremity >= 50 ? 'Rynek przegrzany / wykupiony' : 'Stan neutralny'}
          </div>
        </div>

        {/* Trend */}
        <div style={{ background: '#0d1117', padding: '8px 12px', borderRadius: 6, border: '1px solid #21262d' }}>
          <div style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase' }}>OŚ TRENDU (EMA50 vs ATR)</div>
          <div style={{ fontSize: 18, fontWeight: 700, color: trColor, marginTop: 4 }}>
            {stats.avgTrend > 0 ? `+${stats.avgTrend}` : stats.avgTrend}
          </div>
          <div style={{ fontSize: 11, color: C.dim, marginTop: 2 }}>
            {stats.avgTrend > 15 ? 'Globalny trend wzrostowy' : stats.avgTrend < -15 ? 'Globalny trend spadkowy' : 'Konsolidacja / brak trendu'}
          </div>
        </div>

        {/* Flow */}
        <div style={{ background: '#0d1117', padding: '8px 12px', borderRadius: 6, border: '1px solid #21262d' }}>
          <div style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase' }}>OŚ FLOW (CVD & VOL Z-SCORE)</div>
          <div style={{ fontSize: 18, fontWeight: 700, color: stats.avgFlow > 10 ? C.blue : C.dim, marginTop: 4 }}>
            {stats.avgFlow > 0 ? `+${stats.avgFlow}` : stats.avgFlow}
          </div>
          <div style={{ fontSize: 11, color: C.dim, marginTop: 2 }}>
            {stats.avgFlow > 10 ? 'Aktywny napływ wolumenu' : 'Wolumen w normie / pasywny'}
          </div>
        </div>

        {/* Rozkład reżimów */}
        <div style={{ background: '#0d1117', padding: '8px 12px', borderRadius: 6, border: '1px solid #21262d', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 4 }}>
          <div style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase' }}>ROZKŁAD REŻIMÓW</div>
          <div style={{ display: 'flex', gap: 10, fontSize: 11, marginTop: 2 }}>
            <span style={{ color: C.purple }}>Reversal: <b>{stats.lilBenOversoldCount}</b></span>
            <span style={{ color: C.green }}>Momentum: <b>{stats.momentumCount}</b></span>
            <span style={{ color: C.blue }}>Breakout: <b>{stats.breakoutCount}</b></span>
          </div>
        </div>
      </div>
    </div>
  )
}

export default MarketAxesCard
