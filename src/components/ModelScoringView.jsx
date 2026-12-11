import React, { useState, useMemo, useEffect } from 'react'
import { THREE_AXES_PRESETS, calcProfileScore } from '../scoringEngine.js'

/* ─────────────────────────────────────────────────────────────────────────────
 * ModelScoringView — zakładka „Model" (3 ortogonalne osie).
 *
 * AUDYT 2026-12-01 (karta t_28e4915d) — trzy naprawy:
 *  1. „Podgląd na Żywo" liczył osie z `t.technicals`, gdzie po batchu siedzą
 *     WYŁĄCZNIE osie (bez EMA/BB/RSI/wolumenu) → calcThreeAxes zwracał same 0.
 *     Teraz czytamy gotowe osie z JEDNEGO źródła prawdy: `/api/v1/score/batch`
 *     (dokładnie te liczby, które widzi Tabela tokenów w kolumnach
 *     Trend/Extremity/Flow). Zero przeliczania po stronie UI.
 *  2. Lista tokenów = `/tokens` (= /root/data/universe.json, 179), a nie
 *     cały zbiór z bazy (196 z historycznymi/delistowanymi spoza uniwersum).
 *  3. „Zapisz Profil (API)" leciało na /api/scoring/config (wymaga `indicators`
 *     z 9-wskaźnikowego configu) → HTTP 400. Teraz własny endpoint
 *     `/api/scoring/axes-profile` (profile + weights + thresholds).
 *
 * Backtest wag: endpoint /api/backtest/run jest WYŁĄCZONY (501) — zwracał
 * metryki wyliczone ze wzoru bez danych historycznych. UI nie ma już przycisku.
 * ──────────────────────────────────────────────────────────────────────────── */

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const r1 = (v) => Math.round(v * 10) / 10
const withSign = (v) => (v > 0 ? '+' : '') + v

// Progi zakładki „Model" (3 osie). UWAGA: `scoringConfig.thresholds` przychodzi
// z 9-wskaźnikowego configu (/api/scoring/config → scalpLong/swingShort/…), więc
// BRAKUJE tu kluczy lilBenExtremity/trendGate/flowSpike — dlatego zawsze
// dokładamy własne defaulty i przy zapisie wysyłamy WYŁĄCZNIE te trzy klucze.
const AXES_THRESHOLD_DEFAULTS = { lilBenExtremity: -75, trendGate: 40, flowSpike: 50 }
const pickAxesThresholds = (t) => ({
  lilBenExtremity: num(t?.lilBenExtremity) ?? AXES_THRESHOLD_DEFAULTS.lilBenExtremity,
  trendGate: num(t?.trendGate) ?? AXES_THRESHOLD_DEFAULTS.trendGate,
  flowSpike: num(t?.flowSpike) ?? AXES_THRESHOLD_DEFAULTS.flowSpike,
})

export function ModelScoringView({
  scoringConfig = {},
  onChangeConfig,
  tokens = [],
  onApplyToTable,
}) {
  const [presetId, setPresetId] = useState(scoringConfig.profile || 'REVERSAL')
  const [saveStatus, setSaveStatus] = useState(null)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState(null)

  // ── Podgląd na żywo: jedno źródło prawdy (score/batch) + uniwersum (/tokens)
  const [universe, setUniverse] = useState([])
  const [axesRows, setAxesRows] = useState({})
  const [preview, setPreview] = useState({ state: 'loading', error: null })

  const currentPreset = THREE_AXES_PRESETS[presetId] || THREE_AXES_PRESETS.REVERSAL
  const weights = scoringConfig.weights || currentPreset.weights
  const thresholds = pickAxesThresholds(scoringConfig.thresholds)

  // API przez relatywne ścieżki ('' → ten sam origin; nginx :3000 proxy /api → :54450)
  const API_URL = () => ''

  const handleWeightChange = (axis, val) => {
    const n = parseFloat(val) || 0
    const rounded = Math.round(n * 10) / 10
    setPresetId('CUSTOM')
    onChangeConfig({
      ...scoringConfig,
      profile: 'CUSTOM',
      name: 'Profil Własny (Custom 3 Osie)',
      weights: { ...weights, [axis]: rounded },
      thresholds: { ...(scoringConfig.thresholds || {}), ...thresholds },
    })
  }

  const handleThresholdChange = (key, val) => {
    const n = parseInt(val, 10) || 0
    onChangeConfig({
      ...scoringConfig,
      // zachowujemy klucze 9-wskaźnikowego configu (scalpLong/…), dokładamy tylko nasz próg
      thresholds: { ...(scoringConfig.thresholds || {}), [key]: n },
    })
  }

  const selectPreset = (id) => {
    setPresetId(id)
    const p = THREE_AXES_PRESETS[id]
    if (p) {
      onChangeConfig({
        profile: p.id,
        name: p.name,
        weights: { ...p.weights },
        thresholds: { ...(scoringConfig.thresholds || {}), ...thresholds },
      })
    }
  }

  // ── Odczyt zapisanego profilu 3 osi (informacyjnie, nie nadpisuje UI) ──────
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const r = await fetch(API_URL() + '/api/scoring/axes-profile')
        if (!r.ok) return
        const d = await r.json()
        if (alive && d?.config?.updatedAt) setSavedAt(d.config.updatedAt)
      } catch { /* brak zapisanego profilu = nic nie pokazujemy */ }
    })()
    return () => { alive = false }
  }, [])

  // ── Podgląd: /tokens (uniwersum 179) + /api/v1/score/batch (osie) ──────────
  useEffect(() => {
    let alive = true
    ;(async () => {
      setPreview({ state: 'loading', error: null })
      try {
        let syms = []
        try {
          // UWAGA: uniwersum jest pod `/tokens` (bez prefiksu /api) — nginx :3000
          // proxuje CAŁĄ resztę na :54450, więc `/api/tokens` daje 404 not_found.
          const r = await fetch(API_URL() + '/tokens')
          if (r.ok) {
            const arr = await r.json()
            if (Array.isArray(arr)) syms = arr.map(s => String(s || '').toUpperCase()).filter(Boolean)
          }
        } catch { /* fallback niżej */ }
        if (syms.length === 0) {
          syms = (tokens || []).map(t => String(t.symbol || '').toUpperCase()).filter(Boolean)
        }
        if (syms.length === 0) {
          if (alive) setPreview({ state: 'error', error: 'brak listy tokenów (ani /tokens, ani props)' })
          return
        }
        const r2 = await fetch(API_URL() + '/api/v1/score/batch?tokens=' + encodeURIComponent(syms.join(',')))
        if (!r2.ok) throw new Error('score/batch HTTP ' + r2.status)
        const d = await r2.json()
        const rows = d.rows || {}
        if (!alive) return
        setUniverse(syms)
        setAxesRows(rows)
        if (Object.keys(rows).length === 0) {
          setPreview({ state: 'error', error: 'score/batch nie zwrócił żadnego wiersza' })
        } else {
          setPreview({ state: 'ok', error: null })
        }
      } catch (e) {
        if (alive) setPreview({ state: 'error', error: e.message })
      }
    })()
    return () => { alive = false }
  }, [tokens])

  const saveToServer = async () => {
    setSaving(true)
    setSaveStatus('Zapisywanie...')
    try {
      const res = await fetch(API_URL() + '/api/scoring/axes-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile: presetId,
          name: currentPreset?.name || scoringConfig.name || null,
          weights: {
            trend: num(weights.trend) ?? 0,
            extremity: num(weights.extremity) ?? 0,
            flow: num(weights.flow) ?? 0,
          },
          thresholds: pickAxesThresholds(thresholds),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.ok) {
        setSavedAt(data.config?.updatedAt || new Date().toISOString())
        setSaveStatus('✅ Zapisano profil 3 osi na serwerze (/root/data/axes-profile.json)')
      } else {
        setSaveStatus('❌ Błąd zapisu (HTTP ' + res.status + '): ' + (data.error || res.statusText))
      }
    } catch (e) {
      setSaveStatus('❌ Błąd połączenia: ' + e.message)
    } finally {
      setSaving(false)
    }
    setTimeout(() => setSaveStatus(null), 6000)
  }

  // ── Rankingi na żywo z gotowych osi (bez przeliczania wskaźników) ─────────
  const liveRankings = useMemo(() => {
    const priceBy = {}
    for (const t of tokens || []) {
      const k = String(t.symbol || '').toUpperCase()
      if (!k) continue
      priceBy[k] = t.metrics?.hl?.currentPrice ?? t.metrics?.spot?.currentPrice ?? null
    }
    const syms = universe.length > 0 ? universe : Object.keys(axesRows)
    const scored = []
    for (const sym of syms) {
      const row = axesRows[sym]
      if (!row) continue
      const trend = num(row.trend)
      const extremity = num(row.extremity)
      const flow = num(row.flow)
      if (trend == null && extremity == null && flow == null) continue
      const axes = { trend: trend ?? 0, extremity: extremity ?? 0, flow: flow ?? 0 }
      scored.push({
        symbol: sym,
        price: priceBy[sym] ?? null,
        trend: r1(axes.trend),
        extremity: r1(axes.extremity),
        flow: r1(axes.flow),
        composite: calcProfileScore(axes, weights),
      })
    }
    const reversals = [...scored].sort((a, b) => a.extremity - b.extremity)
    const trends = [...scored].sort((a, b) => b.trend - a.trend)
    return {
      total: scored.length,
      reversals: reversals.slice(0, 5),
      trends: trends.slice(0, 5),
    }
  }, [universe, axesRows, tokens, weights])

  return (
    <div style={uiStyles.container}>
      {/* Top Banner & Profile Selection */}
      <div style={uiStyles.headerCard}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '18px', color: '#58a6ff' }}>
              🎛️ Model Scoringowy: 3 Ortogonalne Osie & Profile Reżimowe
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: '12px', color: '#8b949e' }}>
              Reforma matematyczna: zastąpienie 9 skorelowanych wskaźników 3 niezależnymi osiami:
              Trend (EMA/ATR), Extremity (BB %B + RSI) oraz Flow (Wolumen Z-Score).
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button style={uiStyles.btnActionGreen} onClick={onApplyToTable}>
              ⚡ Zastosuj i Przejdź do Tabeli
            </button>
            <button
              style={saving ? uiStyles.btnActionGray : uiStyles.btnActionBlue}
              onClick={saveToServer}
              disabled={saving}
              title="Zapisuje profil 3 osi do /root/data/axes-profile.json (POST /api/scoring/axes-profile)"
            >
              💾 Zapisz Profil (API)
            </button>
            <button style={uiStyles.btnActionGray} onClick={() => selectPreset('REVERSAL')}>
              🎯 Reset do Lil Ben (Reversal)
            </button>
          </div>
        </div>

        {saveStatus && (
          <div style={{
            marginTop: '10px',
            padding: '8px 12px',
            borderRadius: '4px',
            background: '#1f242c',
            border: '1px solid #30363d',
            fontSize: '12px',
            color: saveStatus.includes('✅') ? '#7ee787' : '#f85149',
          }}>
            {saveStatus}
          </div>
        )}

        {/* Profile Presets bar */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '16px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', color: '#8b949e', fontWeight: 600 }}>Profile Modelu (OOS):</span>
          {Object.entries(THREE_AXES_PRESETS).map(([id, p]) => (
            <button
              key={id}
              onClick={() => selectPreset(id)}
              style={presetId === id ? uiStyles.presetBtnActive : uiStyles.presetBtn}
            >
              {id === 'REVERSAL' && '🎯 '}
              {id === 'MOMENTUM' && '🚀 '}
              {id === 'BREAKOUT' && '⚡ '}
              {p.name}
            </button>
          ))}
          {presetId === 'CUSTOM' && (
            <span style={{ fontSize: '11px', background: '#388bfd33', color: '#58a6ff', padding: '4px 8px', borderRadius: '4px', border: '1px solid #388bfd' }}>
              ✏️ Tryb Własny (Custom)
            </span>
          )}
        </div>

        {THREE_AXES_PRESETS[presetId] && (
          <div style={{ marginTop: '8px', fontSize: '11px', color: '#7d8590', fontStyle: 'italic' }}>
            Zastosowanie: {THREE_AXES_PRESETS[presetId].desc}
          </div>
        )}
      </div>

      {/* 3-Column Grid */}
      <div style={uiStyles.grid}>
        {/* Kolumna 1: Wagi 3 Osi */}
        <div style={uiStyles.card}>
          <h3 style={uiStyles.cardTitle}>📐 Wagi 3 Niezależnych Osi (-1.0 do +1.0)</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            {/* Oś 1: Trend */}
            <div style={uiStyles.sliderRow}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                <div>
                  <span style={{ fontWeight: 600, fontSize: '13px', color: '#3fb950' }}>Oś 1: TREND</span>
                  <div style={{ fontSize: '10px', color: '#8b949e' }}>Pęd ceny: (Close - EMA50) / ATR14 znormalizowany tanh</div>
                </div>
                <span style={{ fontWeight: 700, fontSize: '13px', color: weights.trend >= 0 ? '#3fb950' : '#f85149', fontFamily: 'monospace' }}>
                  {weights.trend >= 0 ? '+' : ''}{weights.trend.toFixed(1)}
                </span>
              </div>
              <input
                type="range"
                min="-1.0"
                max="1.0"
                step="0.1"
                value={weights.trend}
                onChange={(e) => handleWeightChange('trend', e.target.value)}
                style={uiStyles.slider}
              />
            </div>

            {/* Oś 2: Extremity */}
            <div style={uiStyles.sliderRow}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                <div>
                  <span style={{ fontWeight: 600, fontSize: '13px', color: '#a371f7' }}>Oś 2: EXTREMITY (Lil Ben)</span>
                  <div style={{ fontSize: '10px', color: '#8b949e' }}>Rozciągnięcie procy: 0.6*BB%B + 0.4*RSI. Ujemne = wyprzedanie</div>
                </div>
                <span style={{ fontWeight: 700, fontSize: '13px', color: weights.extremity < 0 ? '#d2a8ff' : '#58a6ff', fontFamily: 'monospace' }}>
                  {weights.extremity >= 0 ? '+' : ''}{weights.extremity.toFixed(1)}
                </span>
              </div>
              <input
                type="range"
                min="-1.0"
                max="1.0"
                step="0.1"
                value={weights.extremity}
                onChange={(e) => handleWeightChange('extremity', e.target.value)}
                style={uiStyles.slider}
              />
            </div>

            {/* Oś 3: Flow */}
            <div style={uiStyles.sliderRow}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                <div>
                  <span style={{ fontWeight: 600, fontSize: '13px', color: '#58a6ff' }}>Oś 3: FLOW</span>
                  <div style={{ fontSize: '10px', color: '#8b949e' }}>Z-Score wolumenu & anomalia kapitałowa CVD</div>
                </div>
                <span style={{ fontWeight: 700, fontSize: '13px', color: '#58a6ff', fontFamily: 'monospace' }}>
                  {weights.flow >= 0 ? '+' : ''}{weights.flow.toFixed(1)}
                </span>
              </div>
              <input
                type="range"
                min="-1.0"
                max="1.0"
                step="0.1"
                value={weights.flow}
                onChange={(e) => handleWeightChange('flow', e.target.value)}
                style={uiStyles.slider}
              />
            </div>
          </div>
        </div>

        {/* Kolumna 2: Progi Geometrii & Bramki */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={uiStyles.card}>
            <h3 style={uiStyles.cardTitle}>🎯 Progi Kwalifikacji Sygnałów</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <label style={uiStyles.inputLabel}>Lil Ben Sweet Spot — Extremity (≤):</label>
                <input
                  type="number"
                  value={thresholds.lilBenExtremity ?? -75}
                  onChange={(e) => handleThresholdChange('lilBenExtremity', e.target.value)}
                  style={uiStyles.numberInput}
                />
                <div style={{ fontSize: '10px', color: '#a371f7', marginTop: '2px' }}>
                  Wartości poniżej -75 oznaczają skrajne wyprzedanie (wysoki Win Rate dla sweepu)
                </div>
              </div>
              <div>
                <label style={uiStyles.inputLabel}>Trend Continuation — Trend (≥):</label>
                <input
                  type="number"
                  value={thresholds.trendGate ?? 40}
                  onChange={(e) => handleThresholdChange('trendGate', e.target.value)}
                  style={uiStyles.numberInput}
                />
              </div>
              <div>
                <label style={uiStyles.inputLabel}>Volume Spike — Flow (≥):</label>
                <input
                  type="number"
                  value={thresholds.flowSpike ?? 50}
                  onChange={(e) => handleThresholdChange('flowSpike', e.target.value)}
                  style={uiStyles.numberInput}
                />
              </div>
            </div>
          </div>

          {/* Backtest — WYŁĄCZONY (audyt 2026-12-01) */}
          <div style={uiStyles.card}>
            <h3 style={uiStyles.cardTitle}>🧪 Backtest Silnika — WYŁĄCZONY</h3>
            <div style={{ fontSize: 11, color: '#8b949e', lineHeight: 1.5 }}>
              <div style={{ color: '#f0883e', fontWeight: 600, marginBottom: 4 }}>
                ⛔ Endpoint <code>/api/backtest/run</code> zwraca <code>501 Not Implemented</code>.
              </div>
              Poprzednia wersja liczyła „Wyniki" ze wzoru na bazie samych wag —
              bez ani jednej świecy historycznej. To była fabrykacja, nie pomiar.
              <div style={{ marginTop: 6 }}>
                Realna skuteczność: <code>/api/v1/ichimoku-rsi/plans</code> (plan_log)
                i <code>/root/data/observations/obs.sqlite</code>.
              </div>
            </div>
          </div>
        </div>

        {/* Kolumna 3: Live Preview 3 Osi — dane z /api/v1/score/batch */}
        <div style={uiStyles.card}>
          <h3 style={uiStyles.cardTitle}>
            ⚡ Podgląd na Żywo ({universe.length || liveRankings.total} tokenów)
          </h3>
          <div style={{ fontSize: 10, color: '#6e7681', marginBottom: 10 }}>
            Źródło: <code>/api/v1/score/batch</code> × uniwersum <code>/tokens</code> ({universe.length}) · z osiami: {liveRankings.total}
            {preview.state === 'loading' && ' · wczytywanie…'}
            {preview.state === 'error' && (
              <span style={{ color: '#f85149' }}> · błąd: {preview.error}</span>
            )}
          </div>

          {/* Top Reversals */}
          <div style={{ marginBottom: '14px' }}>
            <div style={{ fontSize: '11px', fontWeight: 600, color: '#a371f7', marginBottom: '4px' }}>
              🎯 Top Lil Ben Reversals (Extremity ≤ {thresholds.lilBenExtremity ?? -75}):
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              {liveRankings.reversals.map(t => {
                const isSweet = t.extremity <= (thresholds.lilBenExtremity ?? -75)
                return (
                  <div key={t.symbol} style={uiStyles.miniRankRow}>
                    <span style={{ fontWeight: 600, color: '#c9d1d9' }}>
                      {isSweet ? '🎯 ' : ''}{t.symbol}
                    </span>
                    <div style={{ display: 'flex', gap: '8px', fontFamily: 'monospace' }}>
                      <span style={{ color: isSweet ? '#d2a8ff' : '#8b949e', fontWeight: 700 }}>
                        Ext: {withSign(t.extremity)}
                      </span>
                      <span style={{ color: '#58a6ff' }}>
                        Flow: {withSign(t.flow)}
                      </span>
                    </div>
                  </div>
                )
              })}
              {liveRankings.reversals.length === 0 && (
                <div style={{ fontSize: 11, color: '#6e7681' }}>brak danych</div>
              )}
            </div>
          </div>

          {/* Top Trends */}
          <div>
            <div style={{ fontSize: '11px', fontWeight: 600, color: '#3fb950', marginBottom: '4px' }}>
              🚀 Top Momentum Trend (Trend ≥ {thresholds.trendGate ?? 40}):
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              {liveRankings.trends.map(t => (
                <div key={t.symbol} style={uiStyles.miniRankRow}>
                  <span style={{ fontWeight: 600, color: '#c9d1d9' }}>{t.symbol}</span>
                  <div style={{ display: 'flex', gap: '8px', fontFamily: 'monospace' }}>
                    <span style={{ color: '#3fb950', fontWeight: 700 }}>
                      Trend: {withSign(t.trend)}
                    </span>
                    <span style={{ color: '#8b949e' }}>
                      Ext: {withSign(t.extremity)}
                    </span>
                  </div>
                </div>
              ))}
              {liveRankings.trends.length === 0 && (
                <div style={{ fontSize: 11, color: '#6e7681' }}>brak danych</div>
              )}
            </div>
          </div>

          {savedAt && (
            <div style={{ marginTop: 12, fontSize: 10, color: '#6e7681' }}>
              Zapisany profil 3 osi: {new Date(savedAt).toLocaleString('pl-PL')}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const uiStyles = {
  container: {
    padding: '20px',
    maxWidth: '1440px',
    margin: '0 auto',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    color: '#c9d1d9',
  },
  headerCard: {
    background: '#161b22',
    border: '1px solid #30363d',
    borderRadius: '8px',
    padding: '16px 20px',
    marginBottom: '20px',
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
    gap: '20px',
  },
  card: {
    background: '#161b22',
    border: '1px solid #30363d',
    borderRadius: '8px',
    padding: '16px',
  },
  cardTitle: {
    margin: '0 0 14px',
    fontSize: '14px',
    color: '#f0f6fc',
    fontWeight: 600,
    borderBottom: '1px solid #21262d',
    paddingBottom: '8px',
  },
  sliderRow: {
    padding: '6px 0',
  },
  slider: {
    width: '100%',
    height: '6px',
    borderRadius: '3px',
    background: '#21262d',
    accentColor: '#58a6ff',
    cursor: 'pointer',
  },
  presetBtn: {
    padding: '6px 12px',
    background: '#21262d',
    border: '1px solid #30363d',
    borderRadius: '6px',
    color: '#c9d1d9',
    fontSize: '12px',
    cursor: 'pointer',
    fontWeight: 500,
  },
  presetBtnActive: {
    padding: '6px 12px',
    background: '#1f6feb',
    border: '1px solid #388bfd',
    borderRadius: '6px',
    color: '#ffffff',
    fontSize: '12px',
    cursor: 'pointer',
    fontWeight: 600,
  },
  btnActionGreen: {
    padding: '8px 14px',
    background: '#238636',
    border: 'none',
    borderRadius: '6px',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  btnActionBlue: {
    padding: '8px 14px',
    background: '#1f6feb',
    border: 'none',
    borderRadius: '6px',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  btnActionGray: {
    padding: '8px 14px',
    background: '#21262d',
    border: '1px solid #30363d',
    borderRadius: '6px',
    color: '#c9d1d9',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  btnActionPurple: {
    padding: '8px 14px',
    background: '#8957e5',
    border: 'none',
    borderRadius: '6px',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  inputLabel: {
    display: 'block',
    fontSize: '11px',
    color: '#8b949e',
    marginBottom: '4px',
  },
  numberInput: {
    width: '100%',
    background: '#0d1117',
    border: '1px solid #30363d',
    borderRadius: '4px',
    padding: '6px 8px',
    color: '#c9d1d9',
    fontSize: '13px',
    fontFamily: 'monospace',
    boxSizing: 'border-box',
  },
  selectInput: {
    flex: 1,
    background: '#0d1117',
    border: '1px solid #30363d',
    borderRadius: '4px',
    padding: '6px 8px',
    color: '#c9d1d9',
    fontSize: '12px',
  },
  miniRankRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '4px 8px',
    background: '#0d1117',
    borderRadius: '4px',
    fontSize: '11px',
  },
}