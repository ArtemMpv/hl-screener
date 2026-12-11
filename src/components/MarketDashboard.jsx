/**
 * Market Dashboard - BTC Dominance (Spot + Futures) + placeholders
 */

import { API_BACKEND } from '../config'
import { CryptoIndexChart } from './CryptoIndexChart-Embedded'

import { useState, useEffect, useRef, useLayoutEffect } from 'react'
import { MarketAxesCard } from './MarketAxesCard.jsx'

const API = () => window.location.origin?.replace(':3000',':54450') || `${API_BACKEND}`

function Sparkline({ data }) {
  if (!data || data.length < 2) return null

  const width = 160
  const height = 24

  const min = Math.min(...data)
  const max = Math.max(...data)
  const range = max - min || 1

  const points = data.map((v, i) => {
    const x = (i / (data.length - 1)) * width
    const y = height - ((v - min) / range) * height
    return `${x},${y}`
  }).join(' ')

  const lineColor = data[data.length - 1] >= data[0] ? '#4ade80' : '#f87171'

  return (
    <svg width={width} height={height} style={{ display: 'block', marginTop: '6px' }}>
      <polyline fill="none" stroke={lineColor} strokeWidth="1.5" points={points} />
      <circle cx={width} cy={height - ((data[data.length - 1] - min) / range) * height} r="2.5" fill={lineColor} />
    </svg>
  )
}

function PlaceholderCard({ label }) {
  return (
    <div style={styles.card}>
      <div style={styles.label}>{label}</div>
      <div style={styles.placeholderText}>-</div>
    </div>
  )
}

// OI Chart with 4 lines
function DualLineChart({ chartData }) {
  if (!chartData || chartData.length < 2) return null

  const width = 180
  const height = 60

  const btc = chartData.map(c => c.btc)
  const eth = chartData.map(c => c.eth)
  const top10 = chartData.map(c => c.top10)
  const others = chartData.map(c => c.others)

  const all = [...btc, ...eth, ...top10, ...others]
  const min = Math.min(...all)
  const max = Math.max(...all)
  const range = max - min || 1

  const makeLine = (data) => data.map((v, i) => {
    const x = (i / (data.length - 1)) * width
    const y = height - ((v - min) / range) * height
    return `${x},${y}`
  }).join(' ')

  const lines = [
    { key: 'btc', color: '#f97316', label: 'BTC', data: btc },
    { key: 'eth', color: '#8b5cf6', label: 'ETH', data: eth },
    { key: 'top10', color: '#22c55e', label: 'TOP10', data: top10 },
    { key: 'others', color: '#6b7280', label: 'OTHER', data: others },
  ]

  const getPct = (arr) => {
    if (!arr || arr.length === 0) return '-'
    const last = arr[arr.length - 1]
    // Guard: -100 is a backend sentinel for missing/bad OI data (value=0 causes div/0)
    if (last === -100 || last === 0) return 'N/A'
    return last.toFixed(0) + '%'
  }

  return (
    <div style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
      <svg width={width} height={height}>
        {lines.map(l => {
          // Skip drawing lines that are all zeros or sentinel -100
          const last = l.data[l.data.length - 1]
          if (last === -100 || last === 0) return null
          return (
            <g key={l.key}>
              <polyline fill="none" stroke={l.color} strokeWidth="2" points={makeLine(l.data)} />
              <circle cx={width} cy={height - ((l.data[l.data.length-1]-min)/range)*height} r="3" fill={l.color} />
            </g>
          )
        })}
      </svg>
      <div style={{display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '9px', fontWeight: '600'}}>
        {lines.map(l => (
          <div key={l.key} style={{color: l.color}}>
            {l.label} {getPct(l.data)}
          </div>
        ))}
      </div>
    </div>
  )
}

// Crypto Index Multi-Line Chart - Custom SVG from CoinGecko data
function CryptoIndexCard() {
  const [days, setDays] = useState(30)
  const [source, setSource] = useState('hl') // 'hl' | 'coingecko' | 'binance'
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  
  const sources = [
    { value: 'hl', label: 'Our Data' },
    { value: 'coingecko', label: 'CoinGecko' },
    { value: 'binance', label: 'Binance' },
  ]

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true)
      try {
        // Use our backend proxy to avoid CORS
        const res = await fetch(API() + '/crypto-indices?days=' + days + '&source=' + source)
        const result = await res.json()
        
        if (result.error) throw new Error(result.error)
        
        setData(result)
      } catch (e) {
        console.error('Error:', e)
        setError(e.message)
      } finally {
        setLoading(false)
      }
    }
    
    fetchData()
  }, [days, source])

  // Timeframe selector
  const timeframes = [
    { value: 7, label: '7d' },
    { value: 30, label: '30d' },
    { value: 90, label: '90d' },
    { value: 180, label: '180d' },
    { value: 365, label: '1y' },
  ]

  // Multi-line SVG chart - TradingView style
  const Chart = ({ data, height=140 }) => {
    const svgRef = useRef(null)
    const [width, setWidth] = useState(200)
    
    useEffect(() => {
      if (svgRef.current) {
        const container = svgRef.current.parentElement
        if (container) {
          setWidth(container.clientWidth - 4)
        }
      }
    }, [])
    
    if (!data || data.length < 2) return null
    
    const lines = [
      { key: 'total', color: '#fbbf24', label: 'Total', width: 2 },
      { key: 'total2', color: '#f7931a', label: 'BTC', width: 2 },
      { key: 'total3', color: '#627eea', label: 'ETH', width: 2 },
    ]
    
    // Find min/max for scaling
    const vals = data.flatMap(d => [d.total, d.total2, d.total3])
    const min = Math.min(...vals)
    const max = Math.max(...vals)
    const range = max - min || 10
    const yMin = min - range * 0.15
    const yMax = max + range * 0.15
    
    const getY = (v) => height - ((v - yMin) / (yMax - yMin)) * height
    const getX = (i) => (i / (data.length - 1)) * width
    
    // Grid lines
    const gridLines = []
    const gridCount = 4
    for (let i = 0; i <= gridCount; i++) {
      const y = getY(yMin + ((yMax - yMin) / gridCount) * i)
      gridLines.push(<line key={i} x1="0" y1={y} x2={width} y2={y} stroke="#21262d" strokeWidth="0.5" />)
    }
    
    // Y-axis labels
    const yLabels = []
    for (let i = 0; i <= gridCount; i++) {
      const v = yMin + ((yMax - yMin) / gridCount) * i
      const y = getY(v)
      yLabels.push(
        <text key={i} x={width - 4} y={y + 3} fill="#6e7681" fontSize="7" textAnchor="end">
          {v >= 100 ? (v - 100).toFixed(0) + '%' : v.toFixed(0)}
        </text>
      )
    }
    
    return (
      <svg ref={svgRef} width={width} height={height} style={{display:'block', width: '100%', background: '#0d1117', borderRadius: '4px'}}>
        {/* Grid */}
        {gridLines}
        
        {/* 100% reference line */}
        {min < 100 && max > 100 && (
          <line x1="0" y1={getY(100)} x2={width} y2={getY(100)} stroke="#8b949e" strokeWidth="1" strokeDasharray="4,4" />
        )}
        
        {/* Lines */}
        {lines.map(({key, color, width: lw}) => {
          const pts = data.map((d, i) => {
            const x = getX(i)
            const y = getY(d[key])
            return `${x},${y}`
          }).join(' ')
          return <polyline key={key} fill="none" stroke={color} strokeWidth={lw} strokeLinecap="round" strokeLinejoin="round" points={pts} />
        })}
        
        {/* Y-axis */}
        {yLabels}
        
        {/* Legend at bottom */}
        <g transform={`translate(4, ${height - 8})`}>
          {lines.map(({key, color, label}, i) => (
            <g key={key} transform={`translate(${i * 70}, 0)`}>
              <circle cx="4" cy="0" r="3" fill={color} />
              <text x="10" y="3" fill="#c9d1d9" fontSize="8">{label}</text>
            </g>
          ))}
        </g>
      </svg>
    )
  }

  if (loading) return (
    <div style={styles.card}>
      <div style={styles.label}>📈 CRYPTO INDICES</div>
      <div style={{color:'#6e7681',fontSize:'11px'}}>loading...</div>
    </div>
  )
  
  if (error) return (
    <div style={styles.card}>
      <div style={styles.label}>📈 CRYPTO INDICES</div>
      <div style={{color:'#f87171',fontSize:'10px'}}>{error}</div>
    </div>
  )

  // Get latest change — N/A gdy brak danych (wartości <10 to śmieci/zerowy snapshot, nie "minus 97%")
  const last = data?.history?.[data.history.length - 1]
  const chg = (v) => {
    if (v === null || v === undefined || !isFinite(v)) return null
    if (v <= 0 || v < 10) return null          // brak danych (zerowy/uszkodzony snapshot)
    const d = v - 100
    if (!isFinite(d)) return null
    return d
  }
  const totalChange = chg(last?.total)
  const total2Change = chg(last?.total2)
  const total3Change = chg(last?.total3)
  const chgTxt = (d) => d === null ? 'N/A' : `${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1)}%`
  const chgColor = (d) => d === null ? '#6e7681' : (d >= 0 ? '#4ade80' : '#f87149')

  return (
    <div style={{...styles.card, padding: '4px'}}>
      {/* Header */}
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'6px', flexWrap:'wrap', gap:'4px'}}>
        <div style={{...styles.label, fontSize: '11px'}}>📈 CRYPTO SECTORS</div>
        <div style={{display:'flex',gap:'4px', alignItems:'center'}}>
          {/* Source selector */}
          <select 
            value={source} 
            onChange={(e) => setSource(e.target.value)}
            style={{
              background: '#161b22',
              color: '#c9d1d9',
              border: '1px solid #30363d',
              borderRadius: '3px',
              padding: '2px 4px',
              fontSize: '9px',
              cursor: 'pointer',
            }}
          >
            {sources.map(s => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
          {/* Timeframe */}
          {timeframes.map(tf => (
            <button
              key={tf.value}
              onClick={() => setDays(tf.value)}
              style={{
                background: days === tf.value ? '#238636' : 'transparent',
                color: days === tf.value ? '#fff' : '#6e7681',
                border: '1px solid ' + (days === tf.value ? '#238636' : '#30363d'),
                borderRadius: '3px',
                padding: '2px 6px',
                fontSize: '9px',
                cursor: 'pointer',
              }}
            >
              {tf.label}
            </button>
          ))}
        </div>
      </div>
      
      {/* Current changes */}
      <div style={{display:'flex', justifyContent:'space-between', fontSize:'10px', marginBottom:'6px'}}>
        <span style={{color: chgColor(totalChange)}}>Total {chgTxt(totalChange)}</span>
        <span style={{color: chgColor(total2Change)}}>BTC {chgTxt(total2Change)}</span>
        <span style={{color: chgColor(total3Change)}}>ETH {chgTxt(total3Change)}</span>
      </div>
      
      {/* Chart - full width */}
      <Chart data={data.history} height={140} />
    </div>
  )
}

// GEX Card - BTC + ETH Gamma Exposure from CryptoGamma.io (via /gex-snapshot)
// Collapsible: only fetches when `open` becomes true. Renders header-only when collapsed.
function GexCard({ refreshKey = 0, open = false }) {
  const [btc, setBtc] = useState(null)
  const [eth, setEth] = useState(null)
  const [gexHistory, setGexHistory] = useState({ btc: [], eth: [] })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [updated, setUpdated] = useState(null)
  const [hasFetched, setHasFetched] = useState(false)

  useEffect(() => {
    if (!open) return // Lazy fetch — only when expanded
    let cancelled = false
    setLoading(true)
    setError(null)
    Promise.all([
      fetch(API() + '/gex-snapshot?asset=BTC'),
      fetch(API() + '/gex-snapshot?asset=ETH'),
      fetch(API() + '/gex-history?asset=BTC&days=14'),
      fetch(API() + '/gex-history?asset=ETH&days=14'),
    ]).then(async ([btcRes, ethRes, btcHistRes, ethHistRes]) => {
      if (!btcRes.ok || !ethRes.ok) throw new Error('API error ' + btcRes.status + '/' + ethRes.status)
      const btcData = await btcRes.json()
      const ethData = await ethRes.json()
      const btcHist = btcHistRes.ok ? (await btcHistRes.json()).history || [] : []
      const ethHist = ethHistRes.ok ? (await ethHistRes.json()).history || [] : []
      if (cancelled) return
      setBtc(btcData)
      setEth(ethData)
      setGexHistory({ btc: btcHist, eth: ethHist })
      setUpdated(btcData.timestamp || null)
      setHasFetched(true)
    }).catch(e => { if (!cancelled) setError(e.message) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [refreshKey, open])

  // ---- Mini canvas line chart for GEX history ----

  // ---- Mini canvas line chart for GEX history ----
  function GexHistoryChart({ data, color = '#f97316' }) {
    const canvasRef = useRef(null)
    useEffect(() => {
      const canvas = canvasRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      const dpr = window.devicePixelRatio || 1
      const cssW = canvas.clientWidth || 300
      const cssH = 80
      canvas.width = cssW * dpr
      canvas.height = cssH * dpr
      canvas.style.height = cssH + 'px'
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const W = cssW
      const H = cssH
      ctx.clearRect(0, 0, W, H)

      if (!data || data.length < 2) {
        ctx.fillStyle = '#6e7681'
        ctx.font = '10px monospace'
        ctx.textAlign = 'center'
        ctx.fillText('Not enough history data yet — check back tomorrow', W / 2, H / 2)
        return
      }

      const values = data.map(d => d.netGamma).filter(v => v != null)
      if (!values.length) {
        ctx.fillStyle = '#6e7681'
        ctx.font = '10px monospace'
        ctx.textAlign = 'center'
        ctx.fillText('Not enough history data yet — check back tomorrow', W / 2, H / 2)
        return
      }
      const minV = Math.min(...values)
      const maxV = Math.max(...values)
      const range = (maxV - minV) || 1

      // Grid lines
      ctx.strokeStyle = '#21262d'
      ctx.lineWidth = 0.5
      for (let i = 0; i <= 3; i++) {
        const y = (i / 3) * H
        ctx.beginPath()
        ctx.moveTo(0, y)
        ctx.lineTo(W, y)
        ctx.stroke()
      }

      // Zero line
      const zeroY = H - ((0 - minV) / range) * H
      if (zeroY >= 0 && zeroY <= H) {
        ctx.strokeStyle = '#484f58'
        ctx.lineWidth = 1
        ctx.setLineDash([3, 3])
        ctx.beginPath()
        ctx.moveTo(0, zeroY)
        ctx.lineTo(W, zeroY)
        ctx.stroke()
        ctx.setLineDash([])
      }

      // Area fill under line
      const linePoints = data.map((d, i) => ({
        x: (i / (data.length - 1)) * W,
        y: H - ((d.netGamma - minV) / range) * H,
      }))
      ctx.beginPath()
      linePoints.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, p.y)
        else ctx.lineTo(p.x, p.y)
      })
      const last = linePoints[linePoints.length - 1]
      const first = linePoints[0]
      ctx.lineTo(last.x, H)
      ctx.lineTo(first.x, H)
      ctx.closePath()
      ctx.fillStyle = color + '22' // 13% alpha
      ctx.fill()

      // Line
      ctx.strokeStyle = color
      ctx.lineWidth = 1.5
      ctx.beginPath()
      linePoints.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, p.y)
        else ctx.lineTo(p.x, p.y)
      })
      ctx.stroke()

      // Dots + labels
      ctx.fillStyle = '#c9d1d9'
      ctx.font = '8px monospace'
      ctx.textAlign = 'center'
      linePoints.forEach((p, i) => {
        if (data.length <= 7 || i === 0 || i === linePoints.length - 1) {
          ctx.beginPath()
          ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2)
          ctx.fill()
          const label = data[i].date ? data[i].date.slice(5) : ''
          if (label) ctx.fillText(label, p.x, H - 2)
        }
      })

      // Latest value badge
      const latest = data[data.length - 1]
      const fmtLatest = (n) => n == null ? '—' : Math.abs(n) >= 1e6 ? (n/1e6).toFixed(2)+'M' : Math.abs(n) >= 1e3 ? (n/1e3).toFixed(1)+'K' : n.toFixed(1)
      ctx.fillStyle = (latest.netGamma < 0) ? '#f87171' : '#4ade80'
      ctx.font = 'bold 9px monospace'
      ctx.textAlign = 'right'
      ctx.fillText(fmtLatest(latest.netGamma), W - 4, 10)
    }, [data, color])

    return (
      <canvas
        ref={canvasRef}
        style={{display:'block', width:'100%', height:80, background:'#0d1117', borderRadius:4}}
      />
    )
  }

  // ---- Helpers ----
  const fmt = (n) => n == null ? '—' : Math.abs(n) >= 1e6 ? (n/1e6).toFixed(2)+'M' : Math.abs(n) >= 1e3 ? (n/1e3).toFixed(1)+'K' : n.toFixed(1)
  const fmtPrice = (n) => n == null ? '—' : Math.round(n).toLocaleString()
  const fmtPct = (n) => n == null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(1) + '%'
  const biasColor = (b) => b === 'BULLISH' ? '#4ade80' : b === 'BEARISH' ? '#f87171' : '#fbbf24'
  const biasIcon = (b) => b === 'BULLISH' ? '🟢' : b === 'BEARISH' ? '🔴' : '🟡'
  const gexColor = (v) => v == null ? '#6e7681' : v > 0 ? '#4ade80' : v < 0 ? '#f87171' : '#6e7681'

  // ---- ŚWIEŻOŚĆ GEX (karta t_e29ce620) ----
  // Kontrakt backendu: last_update / age_hours / is_stale / stale_reason / stale_threshold_h.
  // Gdy backend jest starszy niz ten commit, liczymy staleness lokalnie z timestamp
  // i fallback — żeby badge nigdy nie zniknął z powodu braku pola.
  const GEX_STALE_H = 6
  const fmtStamp = (iso) => {
    if (!iso) return null
    const d = new Date(iso)
    if (isNaN(d.getTime())) return String(iso)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }
  const fmtAge = (h) => {
    if (h == null) return 'wiek nieznany'
    if (h < 1) return `${Math.max(1, Math.round(h * 60))} min temu`
    if (h < 48) return `${h.toFixed(1)} h temu`
    return `${(h / 24).toFixed(1)} dni temu`
  }
  const gexStale = (d) => {
    if (!d) return { stale: true, reason: 'brak danych', last: null, age: null }
    const last = d.last_update || d.timestamp || null
    let age = d.age_hours
    if (age == null && last) {
      const t = Date.parse(last)
      if (!isNaN(t)) age = Math.round(((Date.now() - t) / 3600000) * 100) / 100
    }
    const reasons = []
    if (d.fallback === true) reasons.push(`fallback=true (źródło: ${d.source || 'nieznane'})`)
    if (age == null) reasons.push('brak znacznika czasu')
    else if (age > (d.stale_threshold_h || GEX_STALE_H)) reasons.push(`dane starsze niż ${d.stale_threshold_h || GEX_STALE_H} h`)
    if (d.is_stale === true && !reasons.length) reasons.push(d.stale_reason || 'backend oznaczył dane jako nieświeże')
    return { stale: reasons.length > 0, reason: reasons.join('; ') || d.stale_reason || null, last, age }
  }
  const btcFresh = gexStale(btc)
  const ethFresh = gexStale(eth)
  const anyStale = !!(btc || eth) && (btcFresh.stale || ethFresh.stale)

  const StaleBadge = ({ fresh, compact = false }) => {
    if (!fresh.stale) {
      return (
        <span title={`Ostatnia aktualizacja: ${fmtStamp(fresh.last) || '—'}`}
          style={{display:'inline-flex',alignItems:'center',gap:4,fontSize:8,fontWeight:700,color:'#4ade80',
                  background:'rgba(74,222,128,0.12)',border:'1px solid rgba(74,222,128,0.35)',borderRadius:3,padding:'1px 5px'}}>
          ● LIVE
        </span>
      )
    }
    return (
      <span title={fresh.reason || 'dane nieświeże'}
        style={{display:'inline-flex',alignItems:'center',gap:4,fontSize:8,fontWeight:800,color:'#fca5a5',
                background:'rgba(248,113,113,0.16)',border:'1px solid rgba(248,113,113,0.6)',borderRadius:3,padding:'1px 5px'}}>
        ⚠ STALE{compact ? '' : ` · ${fmtStamp(fresh.last) || 'brak daty'}`}
      </span>
    )
  }

  const biasText = (b) => b === 'BEARISH'
    ? 'Amplifying — moves expand, trend follows'
    : b === 'BULLISH'
    ? 'Suppressing — moves contained, range-bound'
    : 'Balanced gamma flow'

  // Compact snapshot row (latest support / resistance / price) so we keep context
  const SnapshotRow = ({ data, color, label }) => (
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:6,fontSize:'9px',marginBottom:4}}>
      <span style={{color: biasColor(data?.bias), fontWeight:700, minWidth:36}}>{data?.bias || '—'} {data?.bias ? biasIcon(data.bias) : ''}</span>
      <span style={{color:'#6e7681'}}>S <span style={{color:'#4ade80',fontFamily:'monospace',fontWeight:600}}>${fmtPrice(data?.support)}</span></span>
      <span style={{color:'#6e7681'}}>R <span style={{color:'#f87171',fontFamily:'monospace',fontWeight:600}}>${fmtPrice(data?.resistance)}</span></span>
      <span style={{color:'#fbbf24',fontFamily:'monospace',fontWeight:600}}>${fmtPrice(data?.currentPrice)}</span>
    </div>
  )

  return (
    <div style={styles.card}>
      {/* Header */}
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom: open ? '6px' : '0px'}}>
        <div style={styles.label}>
          📊 GEX INDEX <span style={{color:'#6e7681',fontSize:'8px',fontWeight:400,marginLeft:4}}>14d history</span>
          {open && (btc || eth) && (
            <span style={{marginLeft:6}}><StaleBadge fresh={anyStale ? (btcFresh.stale ? btcFresh : ethFresh) : btcFresh} /></span>
          )}
        </div>
        <div style={{fontSize:'8px',color:'#6e7681',display:'flex',alignItems:'center',gap:'6px'}}>
          {!open ? (
            <span style={{color:'#58a6ff'}}>click to load</span>
          ) : (
            <>
              <span title={updated ? `Pełny znacznik: ${updated}` : ''}>
                {fmtStamp(btc?.last_update || updated) || '—'}
              </span>
              <span style={{color:'#484f58'}}>↻ 5m</span>
            </>
          )}
        </div>
      </div>
      {!open && null}
      {open && (
        <>
      {/* OSTRZEŻENIE O STALENESS (t_e29ce620) — celowo szeroki, nie do przeoczenia */}
      {anyStale && (
        <div style={{marginBottom:6,padding:'5px 7px',borderRadius:4,
                     background:'rgba(248,113,113,0.14)',border:'1px solid rgba(248,113,113,0.55)',
                     color:'#fecaca',fontSize:9,lineHeight:1.45}}>
          <div style={{fontWeight:800,fontSize:10,color:'#fca5a5',marginBottom:2}}>
            ⚠ GEX NIEŚWIEŻY — nie traktuj tego jako obrazu rynku
          </div>
          {[['BTC', btcFresh], ['ETH', ethFresh]].filter(([, f]) => f.stale).map(([sym, f]) => (
            <div key={sym} style={{fontFamily:'monospace'}}>
              <b>{sym}</b>: ostatnia aktualizacja <b>{fmtStamp(f.last) || 'BRAK DATY'}</b> ({fmtAge(f.age)}) — {f.reason || 'dane nieświeże'}
            </div>
          ))}
          <div style={{color:'#f87171',marginTop:2}}>
            Job <code>gex_live_job.py</code> nie dostarczył świeżego snapshotu Deribit (próg {GEX_STALE_H} h).
          </div>
        </div>
      )}
      {/* Two-column charts: BTC | ETH */}
      <div style={{display:'flex',gap:8,alignItems:'stretch'}}>
        <div style={{flex:1,minWidth:0}}>
          <SnapshotRow data={btc} color="#f97316" label="BTC" />
          <div style={{fontSize:'9px',color:'#6e7681',marginBottom:2,display:'flex',justifyContent:'space-between',alignItems:'center',gap:4}}>
            <span>BTC Net GEX (14d)</span>
            <span style={{display:'inline-flex',alignItems:'center',gap:4}}>
              <StaleBadge fresh={btcFresh} compact />
              <span style={{fontFamily:'monospace',color: gexColor(btc?.netGamma)}}>{btc ? fmt(btc.netGamma) : '—'}</span>
            </span>
          </div>
          <GexHistoryChart data={gexHistory.btc} color="#f97316" />
        </div>
        <div style={{flex:1,minWidth:0}}>
          <SnapshotRow data={eth} color="#8b5cf6" label="ETH" />
          <div style={{fontSize:'9px',color:'#6e7681',marginBottom:2,display:'flex',justifyContent:'space-between',alignItems:'center',gap:4}}>
            <span>ETH Net GEX (14d)</span>
            <span style={{display:'inline-flex',alignItems:'center',gap:4}}>
              <StaleBadge fresh={ethFresh} compact />
              <span style={{fontFamily:'monospace',color: gexColor(eth?.netGamma)}}>{eth ? fmt(eth.netGamma) : '—'}</span>
            </span>
          </div>
          <GexHistoryChart data={gexHistory.eth} color="#8b5cf6" />
        </div>
      </div>
      {btc && (
        <div style={{marginTop:'6px',fontSize:'9px',color:'#8b949e',fontStyle:'italic',borderTop:'1px solid #21262d',paddingTop:'4px'}}>
          {biasText(btc.bias)} · {btc.volPremium != null ? (btc.volPremium > 2 ? 'IV premium — option buyers paying more' : btc.volPremium < -2 ? 'IV discount — option sellers demanding more' : 'Fair value') : '—'}
        </div>
      )}
      <div style={{marginTop:'4px',fontSize:'8px',color:'#484f58',textAlign:'center'}}>
        Source: Deribit options (book summary + Black-76) · aktualizacja co 1 h
        {!anyStale && (btc?.last_update || btc?.timestamp) ? ` · ${fmtStamp(btc.last_update || btc.timestamp)}` : ''}
      </div>
        </>
      )}
    </div>
  )
}

// RSI + Vol Scanner Widget (Async)
function RSIVolScanner() {
  const [results, setResults] = useState(null)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState(0)
  const [currentToken, setCurrentToken] = useState('')
  const [volHours, setVolHours] = useState(24)     // vol window: 2h, 12h, 24h, 48h
  const [avgDays, setAvgDays] = useState(30)         // avg window: 3d, 7d, 30d, 90d, 1y
  const [rsiTF, setRsiTF] = useState('3h')          // RSI: 3h, 1h, 1d
  const [rsiThreshold, setRsiThreshold] = useState(40)
  const [volThreshold, setVolThreshold] = useState(200)
  const [market, setMarket] = useState('perp')        // market: spot, perp, both

  const scan = async () => {
    setLoading(true)
    setProgress(0)
    setCurrentToken('')
    setResults(null)
    
    try {
      // Start scan
      const startRes = await fetch(`${API()}/scanner/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          volHours,
          avgDays,
          rsiTF,
          rsiMax: rsiThreshold,
          volMin: volThreshold,
          market
        })
      })
      const startData = await startRes.json()
      const jobId = startData.jobId
      
      // Poll for status
      const poll = async () => {
        try {
          const statusRes = await fetch(`${API()}/scanner/status/${jobId}`)
          const statusData = await statusRes.json()
          setProgress(statusData.progress || 0)
          setCurrentToken(statusData.currentToken || '')
          
          if (statusData.status === 'done') {
            // Get results
            const resultsRes = await fetch(`${API()}/scanner/results/${jobId}`)
            const resultsData = await resultsRes.json()
            setResults(resultsData.results || [])
            setLoading(false)
          } else if (statusData.status === 'error') {
            setLoading(false)
          } else {
            setTimeout(poll, 1000)
          }
        } catch (e) {
          console.error('Poll error:', e)
          setLoading(false)
        }
      }
      
      setTimeout(poll, 500)
    } catch (e) {
      console.error('Scan error:', e)
      setLoading(false)
    }
  }

  return (
    <div style={{...styles.card, flex: 1.2}}>
      <div style={styles.label}>📊 RSI + VOL SCAN</div>
      
      {/* Controls */}
      <div style={{display:'flex', gap:'4px', flexWrap:'wrap', marginBottom:'6px'}}>
        {/* Vol window (now in hours) */}
        <select value={volHours} onChange={(e) => setVolHours(Number(e.target.value))} style={styles.select}>
          <option value={2}>2h</option>
          <option value={12}>12h</option>
          <option value={24}>24h</option>
          <option value={48}>48h</option>
        </select>
        <span style={{color:'#8b949e',fontSize:'9px'}}>vs</span>
        {/* Avg window (in days) */}
        <select value={avgDays} onChange={(e) => setAvgDays(Number(e.target.value))} style={styles.select}>
          <option value={3}>3d</option>
          <option value={7}>7d</option>
          <option value={30}>30d</option>
          <option value={90}>90d</option>
          <option value={365}>1y</option>
        </select>
        
        {/* RSI TF */}
        <select value={rsiTF} onChange={(e) => setRsiTF(e.target.value)} style={styles.select}>
          <option value="live1h">RSI Live 1h</option>
          <option value="live4h">RSI Live 4h</option>
          <option value="live1d">RSI Live 1d</option>
          <option value="3h">RSI 3h (cache)</option>
          <option value="1h">RSI 1h (cache)</option>
          <option value="1d">RSI 1d (cache)</option>
        </select>
        
        {/* Market */}
        <select value={market} onChange={(e) => setMarket(e.target.value)} style={styles.select}>
          <option value="perp">Perp</option>
          <option value="spot">Spot</option>
          <option value="both">Both</option>
        </select>
      </div>
      
      {/* Thresholds */}
      <div style={{display:'flex', gap:'4px', marginBottom:'6px', fontSize:'9px'}}>
        <span style={{color:'#8b949e'}}>RSI&lt;</span>
        <input 
          type="number" 
          value={rsiThreshold} 
          onChange={(e) => setRsiThreshold(Number(e.target.value))}
          style={styles.input}
        />
        <span style={{color:'#8b949e'}}>Vol&gt;</span>
        <input 
          type="number" 
          value={volThreshold} 
          onChange={(e) => setVolThreshold(Number(e.target.value))}
          style={styles.input}
        />
        <span style={{color:'#8b949e'}}>%</span>
      </div>
      
      {/* Progress bar */}
      {loading && (
        <div style={{marginBottom:'4px'}}>
          <div style={{display:'flex', justifyContent:'space-between', fontSize:'9px', color:'#8b949e'}}>
            <span>{progress}%</span>
            <span style={{color:'#58a6ff'}}>{currentToken}</span>
          </div>
          <div style={{background:'#21262d', borderRadius:'3px', height:'6px', overflow:'hidden'}}>
            <div style={{
              background: progress < 100 ? '#238636' : '#4ade80', 
              width: progress + '%', 
              height: '100%',
              transition: 'width 0.3s'
            }} />
          </div>
        </div>
      )}
      
      {/* Scan Button */}
      <button onClick={scan} disabled={loading} style={styles.button}>
        {loading ? '⏳ Skanuję...' : '🔍 Scan'}
      </button>
      
      {/* Results */}
      <div style={{marginTop:'8px', maxHeight:'120px', overflow:'auto'}}>
        {results?.length === 0 && <div style={{color:'#6e7681',fontSize:'10px'}}>No results</div>}
        {results?.slice(0, 15).map((item, i) => (
          <div key={i} style={{
            display:'flex', justifyContent:'space-between', 
            fontSize:'10px', padding:'2px 0', borderBottom:'1px solid #21262d'
          }}>
            <span style={{color:'#58a6ff', fontWeight:'bold'}}>{item.symbol}</span>
            <span style={{color: item.rsi < 30 ? '#4ade80' : item.rsi < 40 ? '#fbbf24' : '#8b949e'}}>
              RSI:{item.rsi}
            </span>
            <span style={{color: item.vol > 200 ? '#f97316' : item.vol > 150 ? '#fbbf24' : '#8b949e'}}>
              Vol:{item.vol}%
            </span>
            {item.divergence === 'BULLISH' && <span style={{color:'#4ade80'}}>⚡</span>}
          </div>
        ))}
      </div>
    </div>
  )
}

function OIChartCard() {
  const [data, setData] = useState(null)
  const [days, setDays] = useState(7)

  useEffect(() => {
    fetch(API() + '/oi-chart?days=' + days)
      .then(r => r.json())
      .then(d => setData(d))
      .catch(() => {})
  }, [days])

  if (!data || data.error || !data.chart || data.chart.length < 2) return (
    <div style={styles.card}>
      <div style={styles.label}>OI CHART</div>
      <div style={{color: '#6e7681', fontSize: '12px'}}>{data?.error || 'loading...'}</div>
    </div>
  )

  const lines = data.lines || {}

  return (
    <div style={{...styles.card, flex: 1}}>
      <div style={styles.label}>OI CHART</div>
      <div style={{display: 'flex', gap: '4px', marginBottom: '4px'}}>
        {[{v: 1/24, l: '1H'}, {v: 2/24, l: '2H'}, {v: 1, l: '1D'}, {v: 7, l: '7D'}].map(o => (
          <span key={o.v} onClick={() => setDays(o.v)} style={{
            color: days === o.v ? '#fff' : '#6e7681',
            background: days === o.v ? '#30363d' : 'transparent',
            padding: '2px 6px', borderRadius: '3px', fontSize: '10px', cursor: 'pointer'
          }}>{o.l}</span>
        ))}
      </div>
      {/* Legenda OI — LISTA z kolorowymi kwadratami (SPEC §3.5: nie gołe "-57%") */}
      <div style={{display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 10, marginBottom: 4, fontFamily: 'monospace'}}>
        {[
          ['BTC', lines.btc, '#f97316'],
          ['ETH', lines.eth, '#8b5cf6'],
          ['Top10', lines.top10, '#22c55e'],
          ['Pozostałe', lines.others, '#6b7280'],
        ].map(([name, l, color]) => {
          const bad = !l || l.pct === -100 || l.value === 0 || l.pct === null || l.pct === undefined
          return (
            <span key={name} style={{display: 'inline-flex', alignItems: 'center', gap: 5, color: '#8b949e'}}
              title={`OI: zmiana ${name} w wybranym oknie`}>
              <span style={{width: 9, height: 9, borderRadius: 2, background: color, display: 'inline-block', opacity: bad ? 0.35 : 1}} />
              <span>{name}</span>
              <b style={{color: bad ? '#6e7681' : '#e6edf3', fontWeight: 600}}>
                {bad ? 'brak danych' : (l.pct > 0 ? '+' : '') + l.pct.toFixed(0) + '%'}
              </b>
            </span>
          )
        })}
      </div>
      <DualLineChart chartData={data.chart || []} />
    </div>
  )
}

// Sessions table
function SessionsCard({ symbol, refreshKey = 0 }) {
  const [sessions, setSessions] = useState([])
  const [leaders, setLeaders] = useState({})

  useEffect(() => {
    Promise.all([
      fetch(API() + '/sessions/' + symbol + '?days=9&force=true').then(r => r.json()).catch(() => ({})),
      fetch(API() + '/sessions-leaders?days=9').then(r => r.json()).catch(() => ({}))
    ]).then(([sessData, leaderData]) => {
      setSessions(sessData.sessions || [])
      setLeaders(leaderData.leaders || {})
    })
  }, [symbol, refreshKey])

  const getFlag = (s) => {
    if (s === 'Asian') return { flag: '🇯🇵', hours: '00-08' }
    if (s === 'London') return { flag: '🇬🇧', hours: '08-16' }
    return { flag: '🇺🇸', hours: '13-21' }
  }

  const getCell = (val, isToday) => {
    const inProgress = isToday && val === '→'
    if (val === '↑') return { text: '↑', color: '#4ade80' }
    if (val === '↓') return { text: '↓', color: '#f87171' }
    if (val === '→') return { text: inProgress ? '...' : '→', color: '#6e7681' }
    return { text: '·', color: '#484f58' }
  }

  const reversed = [...sessions].slice(0, 9).reverse()
  const today = new Date().toISOString().slice(0, 5)

  return (
    <div style={styles.card}>
      <div style={styles.label}>SESSIONS</div>
      {/* 3 wiersze z ikonami (SPEC §3.5) — na wierzchu zamiast gęstej tabeli */}
      <div style={{display: 'flex', flexDirection: 'column', gap: '5px', marginTop: '8px'}}>
        {[['Asian', 'Azja', '🇯🇵', '00-08'], ['London', 'Londyn', '🇬🇧', '08-16'], ['American', 'Nowy Jork', '🇺🇸', '13-21']].map(([key, name, flag, hours]) => {
          const last = sessions[sessions.length - 1] || {}
          const raw = last[key]
          const sym = raw === '↑' ? { text: '↑', color: '#4ade80' }
            : raw === '↓' ? { text: '↓', color: '#f87171' }
              : raw === '→' ? { text: '→', color: '#6e7681' } : null
          const lead = leaders[last.date]?.[key]
          return (
            <div key={key} style={{display: 'flex', alignItems: 'center', gap: '8px'}}>
              <span style={{fontSize: '14px'}}>{flag}</span>
              <span style={{color: '#8b949e', fontSize: '10px', width: '64px'}}>{name}</span>
              <b style={{fontSize: '15px', color: sym ? sym.color : '#6e7681'}}>{sym ? sym.text : 'brak danych'}</b>
              <span style={{color: '#484f58', fontSize: '9px'}}>{hours}</span>
              {lead ? (
                <span style={{fontSize: '9px'}}>
                  {lead.winner ? <span style={{color: '#4ade80'}}>{lead.winner.symbol}</span> : null}
                  {lead.loser ? <span style={{marginLeft: '4px', color: '#f87171'}}>{lead.loser.symbol}</span> : null}
                </span>
              ) : null}
            </div>
          )
        })}
        <div style={{color: '#6e7681', fontSize: '9px'}}>
          ostatnia sesja: {sessions.length ? sessions[sessions.length - 1].date : 'brak danych'}
        </div>
      </div>

      <details style={{marginTop: '8px'}}>
        <summary style={{cursor: 'pointer', color: '#6e7681', fontSize: '10px'}}>historia 9 sesji</summary>
      <div style={{display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '8px'}}>
        <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', fontSize: '10px', color: '#6e7681', borderBottom: '1px solid #30363d', paddingBottom: '4px'}}>
          <span></span>
          <span style={{textAlign: 'center'}}>{getFlag('Asian').flag}</span>
          <span style={{textAlign: 'center'}}>{getFlag('London').flag}</span>
          <span style={{textAlign: 'center'}}>{getFlag('NY').flag}</span>
        </div>
        {reversed.map((s, i) => {
          const isToday = s.date === today
          return (
            <div key={i} style={{display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', fontSize: '11px'}}>
              <span style={{color: '#8b949e'}}>{s.date}</span>
              <span style={{textAlign: 'center', color: getCell(s.Asian, isToday).color}}>
                <span style={{fontSize: '16px', fontWeight: 'bold'}}>{getCell(s.Asian, isToday).text}</span>
                {leaders[s.date]?.Asian && <div style={{fontSize: '8px', marginTop: '2px'}}>
                  {leaders[s.date].Asian.winner ? <span style={{color:'#4ade80'}}>{leaders[s.date].Asian.winner.symbol}</span> : null}
                  {leaders[s.date].Asian.loser ? <span style={{marginLeft:'4px',color:'#f87171'}}>{leaders[s.date].Asian.loser.symbol}</span> : null}
                </div>}
              </span>
              <span style={{textAlign: 'center', color: getCell(s.London, isToday).color}}>
                <span style={{fontSize: '16px', fontWeight: 'bold'}}>{getCell(s.London, isToday).text}</span>
                {leaders[s.date]?.London && <div style={{fontSize: '8px', marginTop: '2px'}}>
                  {leaders[s.date].London.winner ? <span style={{color:'#4ade80'}}>{leaders[s.date].London.winner.symbol}</span> : null}
                  {leaders[s.date].London.loser ? <span style={{marginLeft:'4px',color:'#f87171'}}>{leaders[s.date].London.loser.symbol}</span> : null}
                </div>}
              </span>
              <span style={{textAlign: 'center', color: getCell(s.American, isToday).color}}>
                <span style={{fontSize: '16px', fontWeight: 'bold'}}>{getCell(s.American, isToday).text}</span>
                {leaders[s.date]?.American && <div style={{fontSize: '8px', marginTop: '2px'}}>
                  {leaders[s.date].American.winner ? <span style={{color:'#4ade80'}}>{leaders[s.date].American.winner.symbol}</span> : null}
                  {leaders[s.date].American.loser ? <span style={{marginLeft:'4px',color:'#f87171'}}>{leaders[s.date].American.loser.symbol}</span> : null}
                </div>}
              </span>
            </div>
          )
        })}
      </div>
      </details>
    </div>
  )
}

// === Spaghetti Chart Card - SVG multi-line chart with labels + per-line hover ===
function SpaghettiChartCard({ style, isFixed }) {
  const [metric, setMetric] = useState('price')
  const tf = '7d'
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [containerW, setContainerW] = useState(0)
  const [hoveredToken, setHoveredToken] = useState(null)
  const containerRef = useRef(null)
  const svgRef = useRef(null)

  useEffect(() => {
    const measure = () => {
      if (containerRef.current) setContainerW(containerRef.current.offsetWidth)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  useEffect(() => {
    setLoading(true)
    setError(null)
    setHoveredToken(null)
    fetch(API() + `/spaghetti-data?metric=${metric}&tf=${tf}`)
      .then(r => r.json())
      .then(d => { if (d.error) { setError(d.error); setData(null) } else { setData(d) } })
      .catch(e => { setError(e.message); setData(null) })
      .finally(() => setLoading(false))
  }, [metric])

  const metricLabel = { price: 'CENA', oi: 'OI', volume: 'VOLUME' }[metric] || metric
  const H = 260
  const PAD = { top: 12, right: 8, bottom: 20, left: 36 }
  const chartW = typeof window !== 'undefined' ? Math.max((window.innerWidth - PAD.left - PAD.right - 32) * 0.75, 600) : (containerW > 0 ? Math.max((containerW - PAD.left - PAD.right) * 0.75, 600) : 600)
  const chartH = H - PAD.top - PAD.bottom

  // Dane z /spaghetti-data: data.series = [{token, times, values, endVal}] (178 elementów).
  // Brak deklaracji `series` powodował ReferenceError i biały ekran (16.10).
  const series = (data && Array.isArray(data.series)) ? data.series : []

  // Filter out bad OI series: sentinel -100 (missing data), endVal=0, or extreme outliers (>500%)
  // that indicate broken OI data from the backend
  const filteredSeries = series.filter(s => {
    if (!s.values || s.values.length < 2) return false
    if (metric === 'oi') {
      if (s.endVal === -100 || s.endVal === 0) return false
      if (Math.abs(s.endVal) > 500) return false // extreme outlier
    }
    return true
  })

  const allVals = filteredSeries.flatMap(s => s.values || [])
  const minV = allVals.length ? Math.min(...allVals) : -10
  const maxV = allVals.length ? Math.max(...allVals) : 10
  const range = maxV - minV || 1

  const yOf = (v) => PAD.top + chartH - ((v - minV) / range) * chartH
  const xOf = (i, len) => PAD.left + (len <= 1 ? chartW / 2 : (i / Math.max(len - 1, 1)) * chartW)

  const makePath = (values) => {
    if (!values || values.length < 2) return ''
    return values.map((v, i) => {
      const x = xOf(i, values.length)
      const y = yOf(v)
      return (i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + y.toFixed(1)
    }).join(' ')
  }

  const lineColor = (endVal) => endVal >= 0 ? '#4ade80' : '#f87171'

  const formatTime = (ms) => {
    const d = new Date(ms)
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }

  const xticks = (() => {
    if (!filteredSeries.length || !filteredSeries[0].times || filteredSeries[0].times.length < 2) return []
    const len = filteredSeries[0].times.length
    const count = Math.min(5, len)
    return Array.from({ length: count }, (_, i) => {
      const idx = Math.round(i * (len - 1) / (count - 1))
      return { x: xOf(idx, len), label: formatTime(filteredSeries[0].times[idx]) }
    })
  })()

  const yticks = (() => {
    return Array.from({ length: 5 }, (_, i) => {
      const v = minV + (range * i) / 4
      return { y: yOf(v), label: v.toFixed(1) + '%' }
    })
  })()

  const zeroY = (minV < 0 && maxV > 0) ? yOf(0) : null

  return (
    <div style={{...styles.card, padding: '8px', width: isFixed ? '100vw' : '100%', maxWidth: isFixed ? '100vw' : '100%', ...style}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'6px',flexWrap:'wrap',gap:'4px'}}>
        <div style={{...styles.label, fontSize: '12px'}}>🍝 {metricLabel} / 7D</div>
        <div style={{fontSize:'9px',color:'#6e7681'}}>
          {data ? `${filteredSeries.length} linii` : '...'}
        </div>
      </div>

      <div style={{display:'flex',gap:'6px',marginBottom:'6px',flexWrap:'wrap'}}>
        <div style={{display:'flex',gap:'3px'}}>
          {['price','oi','volume'].map(m => (
            <button key={m} onClick={() => setMetric(m)} style={{
              background: metric === m ? '#238636' : 'transparent',
              color: metric === m ? '#fff' : '#6e7681',
              border: '1px solid ' + (metric === m ? '#238636' : '#30363d'),
              borderRadius: '3px', padding: '2px 8px', fontSize: '9px', cursor: 'pointer'
            }}>{m === 'price' ? 'PRICE' : m === 'oi' ? 'OI' : 'VOL'}</button>
          ))}
        </div>
        <div style={{display:'flex',gap:'3px'}}>
          <span style={{color:'#6e7681',fontSize:'9px',padding:'2px 8px',border:'1px solid #30363d',borderRadius:'3px'}}>7D</span>
        </div>
      </div>

      {loading && <div style={{color:'#6e7681',fontSize:'11px',padding:'16px 0',textAlign:'center'}}>Ładowanie…</div>}
      {error && <div style={{color:'#f87171',fontSize:'11px',padding:'16px 0',textAlign:'center'}}>Błąd: {error}</div>}

      {!loading && !error && filteredSeries.length > 0 && (
        <div ref={containerRef} style={{position:'relative',width:'calc(100% - 20px)',padding:0,boxSizing:'border-box',overflow:'visible',maxWidth:'none',marginRight:'20px'}}>
          <svg width={`${chartW + PAD.left + PAD.right}px`} height={H} style={{display:'block',background:'#0d1117',borderRadius:'4px',fontFamily:'monospace',overflow:'visible'}}>
            {/* Grid lines */}
            {yticks.map((t, i) => (
              <line key={'yg'+i} x1={PAD.left} y1={t.y} x2={PAD.left+chartW} y2={t.y} stroke='#21262d' strokeWidth='0.5' />
            ))}
            {/* Zero line */}
            {zeroY !== null && <line x1={PAD.left} y1={zeroY} x2={PAD.left+chartW} y2={zeroY} stroke='#6e7681' strokeWidth='0.8' strokeDasharray='3,3' />}

            {/* Lines - non-hovered first, then hovered on top */}
            {filteredSeries.filter(s => s.token !== hoveredToken).map((s) => (
              <path key={s.token} d={makePath(s.values)} fill='none'
                stroke={lineColor(s.endVal)}
                strokeWidth='1.2'
                strokeOpacity='0.7'
                onMouseEnter={() => setHoveredToken(s.token)}
                onMouseLeave={() => setHoveredToken(null)}
                style={{cursor:'pointer'}}
              />
            ))}
            {/* Hovered line on top - brighter */}
            {filteredSeries.filter(s => s.token === hoveredToken).map((s) => (
              <path key={'h_'+s.token} d={makePath(s.values)} fill='none'
                stroke={lineColor(s.endVal)}
                strokeWidth='2'
                strokeOpacity='1'
                onMouseEnter={() => setHoveredToken(s.token)}
                onMouseLeave={() => setHoveredToken(null)}
                style={{cursor:'pointer'}}
              />
            ))}

            {/* Labels on line endpoints - always visible, warm colors */}
            {/* Non-hovered labels rendered FIRST (so hovered can be on top) */}
            {filteredSeries.filter(s => s.token !== hoveredToken).map((s) => {
              const len = s.values.length
              if (len < 2) return null
              const lastX = xOf(len - 1, len)
              const lastY = yOf(s.values[len - 1])
              const label = s.token + (s.endVal >= 0 ? ' +' : ' ') + s.endVal.toFixed(1) + '%'
              const warmColor = s.endVal >= 0 ? '#fbbf24' : '#fb923c'
              const textX = lastX - (label.length * 5.5) - 4
              return (
                <g key={'lbl_'+s.token}
                  onMouseEnter={() => setHoveredToken(s.token)}
                  onMouseLeave={() => setHoveredToken(null)}
                  style={{cursor:'pointer'}}
                >
                  <circle cx={lastX} cy={lastY} r='2.5' fill={warmColor} />
                  <rect
                    x={textX - 2}
                    y={lastY - 11}
                    width={label.length * 5.5 + 10}
                    height={15}
                    fill='#0d1117aa'
                    stroke={warmColor}
                    strokeWidth='0.5'
                    rx={3}
                  />
                  <text
                    x={textX + 3}
                    y={lastY + 4}
                    fontSize='8'
                    fill={warmColor}
                    fontFamily='monospace'
                    fontWeight='500'
                  >
                    {label}
                  </text>
                </g>
              )
            })}
            {/* Hovered label rendered LAST so it's on top (z-index) */}
            {hoveredToken && (() => {
              const s = filteredSeries.find(s => s.token === hoveredToken)
              if (!s) return null
              const len = s.values.length
              if (len < 2) return null
              const lastX = xOf(len - 1, len)
              const lastY = yOf(s.values[len - 1])
              const label = s.token + (s.endVal >= 0 ? ' +' : ' ') + s.endVal.toFixed(1) + '%'
              const warmColor = s.endVal >= 0 ? '#fbbf24' : '#fb923c'
              const textX = lastX - (label.length * 5.5) - 4
              return (
                <g key={'lbl_hover'}
                  onMouseEnter={() => setHoveredToken(s.token)}
                  onMouseLeave={() => setHoveredToken(null)}
                  style={{cursor:'pointer'}}
                >
                  <circle cx={lastX} cy={lastY} r='5' fill={warmColor} />
                  <rect
                    x={textX - 2}
                    y={lastY - 11}
                    width={label.length * 5.5 + 10}
                    height={15}
                    fill='#1c2128'
                    stroke={warmColor}
                    strokeWidth='1.5'
                    rx={3}
                  />
                  <text
                    x={textX + 3}
                    y={lastY + 4}
                    fontSize='10'
                    fill='#ffffff'
                    fontFamily='monospace'
                    fontWeight='700'
                    stroke='#000000'
                    strokeWidth='2'
                    paintOrder='stroke'
                  >
                    {label}
                  </text>
                </g>
              )
            })()}

            {/* X axis ticks */}
            {xticks.map((t, i) => (
              <g key={'xt'+i}>
                <line x1={t.x} y1={PAD.top+chartH} x2={t.x} y2={PAD.top+chartH+4} stroke='#6e7681' strokeWidth='0.5' />
                <text x={t.x} y={PAD.top+chartH+14} fontSize='8' fill='#6e7681' textAnchor='middle'>{t.label}</text>
              </g>
            ))}

            {/* Y axis ticks */}
            {yticks.map((t, i) => (
              <text key={'yt'+i} x={PAD.left - 4} y={t.y + 4} fontSize='8' fill='#6e7681' textAnchor='end'>{t.label}</text>
            ))}

            {/* Hovered label - ALWAYS on top (rendered LAST in SVG) */}
            {hoveredToken && (() => {
              const s = series.find(s => s.token === hoveredToken)
              if (!s) return null
              const len = s.values.length
              if (len < 2) return null
              const lastX = xOf(len - 1, len)
              const lastY = yOf(s.values[len - 1])
              const label = s.token + (s.endVal >= 0 ? ' +' : ' ') + s.endVal.toFixed(1) + '%'
              const warmColor = s.endVal >= 0 ? '#fbbf24' : '#fb923c'
              const textX = lastX - (label.length * 5.5) - 4
              return (
                <g key={'lbl_hover'}
                  onMouseEnter={() => setHoveredToken(s.token)}
                  onMouseLeave={() => setHoveredToken(null)}
                  style={{cursor:'pointer'}}
                >
                  <circle cx={lastX} cy={lastY} r='6' fill={warmColor} />
                  <rect
                    x={textX - 3}
                    y={lastY - 12}
                    width={label.length * 5.5 + 12}
                    height={17}
                    fill='#1c2128'
                    stroke={warmColor}
                    strokeWidth='2'
                    rx={4}
                  />
                  <text
                    x={textX + 3}
                    y={lastY + 4}
                    fontSize='11'
                    fill='#ffffff'
                    fontFamily='monospace'
                    fontWeight='700'
                    stroke='#000000'
                    strokeWidth='3'
                    paintOrder='stroke'
                  >
                    {label}
                  </text>
                </g>
              )
            })()}
          </svg>
        </div>
      )}
    </div>
  )
}

// MoneyFlowCard v3 — complete rebuild
// Layout: KATEGORIA | BAR | FLOW_KIERUNEK | OPIES (full-width, no truncation)
// v3: new categories, collapsible legend per category
function MoneyFlowCard() {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [tf, setTf] = useState('1d')
  const [expandedCat, setExpandedCat] = useState(null)

  // Sektory pochodzą WYŁĄCZNIE z backendu (/money-flow → categories{}: 12 sektorów
  // × 179 tokenów, źródło {DATA_DIR}/sectors.json). Zero list hardkodowanych w UI.
  // Każda kategoria niesie: label, tokens[], coverage.

  const toggleCat = (catName) => {
    setExpandedCat(expandedCat === catName ? null : catName)
  }

  useEffect(() => {
    fetch(`${API_BACKEND}/money-flow`)
      .then(r => r.json())
      .then(d => { setData(d); setError(d.error || null) })
      .catch(e => setError(e.message))
      .finally(() => setLoading(false))
  }, [])

  // ─── OPIES full-text mapping ──────────────────────────────────────────
  const OPIES = {
    'korekta':              'korekta: OI i cena w dół, długoterminowi gracze wychodzą z pozycji',
    'short squeeze':         'short squeeze: OI rośnie, cena spada, byki wycierają się z pozycji',
    'akumulacja':           'akumulacja: nowe pozycje long otwierane, kapitał napływa',
    'short covering':        'short covering: krótkoterminowe pozycje short zamykane',
    'silna akumulacja':     'silna akumulacja: masowy napływ kapitału, nowe pozycje long otwierane',
    'delewarowanie':         'delewarowanie: rynek redukuje dźwignię, gracze zamykają pozycje',
    'hossa':                'hossa: trwały wzrost OI i ceny, długoterminowy optymizm',
    'bessa':                'bessa: trwały spadek OI i ceny, pesymizm',
    'short squeeze silny':  'short squeeze silny: agresywne redukowanie krótkich pozycji',
    'akumulacja ostrożna':  'akumulacja ostrożna: cena rośnie ale OI ostrożnie, wyczekiwanie',
    'short squeeze trwa':   'short squeeze trwa: długotrwająca presja na shorty',
  }

  // ─── Interpretation ───────────────────────────────────────────────────
  function interpret(oiChange, priceChange) {
    if (oiChange == null || priceChange == null) return { label: 'brak danych', color: '#484f58' }
    const up = oiChange > 0
    const down = oiChange < 0
    const priceUp = priceChange > 0
    const priceDown = priceChange < 0
    if (tf === '1d') {
      if (down && priceDown) return { label: 'korekta', color: '#fbbf24' }
      if (up   && priceDown) return { label: 'short squeeze', color: '#f87171' }
      if (up   && priceUp)   return { label: 'akumulacja', color: '#4ade80' }
      if (down && priceUp)    return { label: 'short covering', color: '#fbbf24' }
    }
    if (tf === '7d') {
      if (up   && priceUp)   return { label: 'silna akumulacja', color: '#4ade80' }
      if (up   && priceDown) return { label: 'short squeeze silny', color: '#f87171' }
      if (down && priceUp)   return { label: 'short covering', color: '#fbbf24' }
      if (down && priceDown) return { label: 'delewarowanie', color: '#fbbf24' }
    }
    if (tf === '30d') {
      if (up   && priceUp)   return { label: 'hossa', color: '#4ade80' }
      if (up   && priceDown) return { label: 'short squeeze trwa', color: '#f87171' }
      if (down && priceUp)    return { label: 'akumulacja ostrożna', color: '#fbbf24' }
      if (down && priceDown)  return { label: 'bessa', color: '#f87171' }
    }
    return { label: 'nieznany', color: '#484f58' }
  }

  const cats = data?.categories || {}
  const unassignedCount = data?.unassigned_count ?? (data?.unassigned?.length || 0)

  // ─── Sort: flow_out first (most negative OI), flow_in last (highest OI) ──
  const sortedEntries = Object.entries(cats).sort((a, b) => {
    const aOi = a[1][tf]?.oiChange ?? 0
    const bOi = b[1][tf]?.oiChange ?? 0
    return aOi - bOi // most negative first
  })

  const allOiChanges = sortedEntries.map(([, c]) => c[tf]?.oiChange ?? 0)
  const maxAbsOi = Math.max(1, ...allOiChanges.map(Math.abs))

  // ─── buildSummary → Array<string> ──────────────────────────────────────
  function buildSummary() {
    const cats = data?.categories || {}

    function dominantPattern(tf) {
      const counts = {}
      Object.entries(cats).forEach(([, cat]) => {
        const d = cat[tf]
        if (!d) return
        const { label } = interpret(d.oiChange, d.priceChange)
        counts[label] = (counts[label] || 0) + 1
      })
      return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'brak danych'
    }

    const tfData = {}
    Object.entries(cats).forEach(([name, cat]) => { tfData[name] = cat[tf] || {} })

    const sorted = Object.entries(tfData).sort((a, b) => (a[1].oiChange ?? 0) - (b[1].oiChange ?? 0))
    const labelOf = (k) => (cats[k]?.label || k)
    const flowOut = sorted.length ? labelOf(sorted[0][0]) : undefined
    const flowIn  = sorted.length ? labelOf(sorted[sorted.length - 1][0]) : undefined

    const d1d  = dominantPattern('1d')
    const d7d  = dominantPattern('7d')
    const d30d = dominantPattern('30d')

    const sentences = []

    if (d1d === 'korekta') {
      sentences.push('Na krótkim terminie (1D) trwa korekta — OI spada w całym rynku, gracze zamykają długie pozycje.')
    } else if (d1d === 'short squeeze') {
      sentences.push('Na krótkim terminie (1D) widzimy short squeeze — nowe pozycje krótkie otwierane są agresywnie.')
    } else if (d1d === 'akumulacja' || d1d === 'silna akumulacja') {
      sentences.push('Na krótkim terminie (1D) trwa akumulacja — kapitał aktywnie napływa, nowe pozycje long otwierane.')
    }

    if (flowOut && flowIn && flowOut !== flowIn) {
      sentences.push(`Kapitał przepływa z ${flowOut} do ${flowIn} — w ${flowOut} pozycje są zamykane, w ${flowIn} otwierane.`)
    }

    if (d30d === 'hossa') {
      sentences.push('W ujęciu miesięcznym (30D) rynek jest w hossie — trwały wzrost OI i ceny, długoterminowi gracze dominują.')
    } else if (d30d === 'bessa') {
      sentences.push('W ujęciu miesięcznym (30D) rynek jest w bessie — trwały odpływ kapitału, pesymizm.')
    } else if (d30d === 'akumulacja ostrożna') {
      sentences.push('W ujęciu miesięcznym (30D) widzimy ostrożną akumulację — kapitał wchodzi powoli, bez euforii.')
    }

    if (d1d === 'korekta' && (d30d === 'hossa' || d7d === 'silna akumulacja')) {
      sentences.push('Kontekst: korekta 1D to prawdopodobnie reset dźwigni przed kontynuacją wzrostu — długoterminowo byczo.')
    }
    if (d1d === 'short squeeze') {
      sentences.push('Kontekst: short squeeze może prowadzić do gwałtownego ruchu w górę przy likwidacji shortów.')
    }

    return sentences.length > 0 ? sentences : ['Brak danych do analizy.']
  }

  if (loading) return (
    <div style={panelStyle}>
      <div style={styles.label}>MONEY FLOW</div>
      <div style={{color: '#6e7681', fontSize: '11px', fontFamily: 'monospace'}}>loading...</div>
    </div>
  )
  if (error) return (
    <div style={panelStyle}>
      <div style={styles.label}>MONEY FLOW</div>
      <div style={{color: '#f87171', fontSize: '10px', fontFamily: 'monospace'}}>{error}</div>
    </div>
  )

  const sentences = buildSummary()

  return (
    <div style={panelStyle}>
      <style>{`
        .mf2-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
        .mf2-tabs { display: flex; gap: 4px; }
        .mf2-tab { background: transparent; border: 1px solid #30363d; color: #6e7681; border-radius: 3px; padding: 2px 10px; font-size: 10px; font-family: monospace; cursor: pointer; font-weight: 700; letter-spacing: 0.5px; }
        .mf2-tab.active { background: #238636; border-color: #238636; color: #fff; }
        .mf2-warn { color: #fbbf24; border: 1px solid #fbbf24; border-radius: 3px; padding: 1px 6px; font-size: 9px; font-family: monospace; cursor: help; letter-spacing: 0.3px; }
        .mf2-row { display: flex; align-items: center; gap: 6px; margin-bottom: 5px; font-family: monospace; font-size: 10px; }
        .mf2-dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
        .mf2-cat { width: 132px; color: #8b949e; font-weight: 700; font-size: 9px; letter-spacing: 0.3px; flex-shrink: 0; cursor: pointer; }

        .mf2-cat:hover { color: #58a6ff; }
        .mf2-bar-wrap { flex-grow: 1; height: 16px; background: #21262d; border-radius: 3px; overflow: hidden; flex-shrink: 0; }
        .mf2-bar { height: 100%; border-radius: 3px; transition: width 0.3s ease; min-width: 4px; }
        .mf2-flow { width: 80px; color: #8b949e; font-size: 9px; flex-shrink: 0; font-family: monospace; text-align: right; }
        .mf2-opies { flex-grow: 1; color: #8b949e; font-size: 9px; font-family: monospace; white-space: normal; line-height: 1.4; }
        .mf2-summary { margin-top: 8px; padding-top: 8px; border-top: 1px solid #30363d; font-family: monospace; font-size: 10px; line-height: 1.6; color: #8b949e; }
        .mf2-sentence { margin-bottom: 3px; }
        .mf2-sentence:first-child { font-weight: 700; color: #58a6ff; }
        .mf2-legend { font-size: 8px; color: #6e7681; padding: 3px 0 3px 60px; font-family: monospace; line-height: 1.4; }
        @media (max-width: 480px) {
          .mf2-row { font-size: 9px; gap: 4px; margin-bottom: 4px; }
          .mf2-cat { font-size: 8px; width: 92px; }
          .mf2-bar-wrap { height: 14px; }
          .mf2-flow { font-size: 8px; width: 68px; }
          .mf2-opies { font-size: 8px; }
          .mf2-dot { width: 8px; height: 8px; }
          .mf2-tab { font-size: 9px; padding: 2px 7px; }
          .mf2-summary { font-size: 9px; }
          .mf2-legend { font-size: 7px; padding-left: 52px; }
        }
      `}</style>

      {/* Header */}
      <div className="mf2-header">
        <div style={styles.label}>MONEY FLOW</div>
        {unassignedCount > 0 && (
          <span className="mf2-warn" title={(data?.unassigned || []).join(', ')}>
            nieprzypisane: {unassignedCount}
          </span>
        )}
        <div className="mf2-tabs">
          {['1d', '7d', '30d'].map(t => (
            <button key={t} className={`mf2-tab${tf === t ? ' active' : ''}`} onClick={() => setTf(t)}>
              {t.toUpperCase()}
            </button>
          ))}
        </div>
      </div>

      {/* Category rows */}
      {sortedEntries.map(([name, cat]) => {
        const tfData  = cat[tf] || {}
        const oiChange   = tfData.oiChange
        const priceChange = tfData.priceChange
        const { label, color } = interpret(oiChange, priceChange)
        const opies    = OPIES[label] || label
        const barPct   = oiChange != null ? (Math.abs(oiChange) / maxAbsOi) * 100 : 0

        // Flow direction: outflow (most negative OI) or inflow (highest OI)
        const sortedOi = [...allOiChanges].sort((a, b) => a - b)
        const minOi    = sortedOi[0]
        const maxOi    = sortedOi[sortedOi.length - 1]
        const flowDir  = oiChange === minOi ? '← wypływa' : oiChange === maxOi && oiChange > 0 ? '→ napływa' : ''

        return (
          <div key={name}>
            <div className="mf2-row">
              <div className="mf2-dot" style={{ background: color }} />
              <div className="mf2-cat" onClick={() => toggleCat(name)} title={`${name}${cat.coverage ? ' · ' + cat.coverage : ''}`}>
                {cat.label || name} {expandedCat === name ? '▲' : '▼'}
              </div>
              <div className="mf2-bar-wrap">
                <div className="mf2-bar" style={{ width: `${barPct}%`, background: color }} />
              </div>
              <div className="mf2-flow" style={{ color: flowDir.startsWith('←') ? '#f87171' : flowDir.startsWith('→') ? '#4ade80' : '#484f58' }}>
                {flowDir}
              </div>
              <div className="mf2-opies">{opies}</div>
            </div>
            {expandedCat === name && (
              <div className="mf2-legend">
                {(cat.tokens || []).join(', ')}
                {cat.coverage ? ` (${cat.coverage})` : ''}
              </div>
            )}
          </div>
        )
      })}

      {/* Interpretacja — SCHOWANA (SPEC §3.5: Money Flow bez akapitu tekstowego,
          treść dostępna po rozwinięciu / w tooltipie) */}
      <details style={{marginTop: 8, paddingTop: 6, borderTop: '1px solid #30363d'}}>
        <summary style={{cursor: 'pointer', color: '#8b949e', fontFamily: 'monospace', fontSize: 10}}>
          interpretacja ({sentences.length}) · klik, aby rozwinąć
        </summary>
        <div className="mf2-summary" style={{borderTop: 'none', paddingTop: 4, marginTop: 4}}>
          {sentences.map((s, i) => (
            <div key={i} className="mf2-sentence">{s}</div>
          ))}
        </div>
      </details>

      {data?.updated && (
        <div style={{fontSize: '7px', color: '#484f58', marginTop: '4px', fontFamily: 'monospace'}}>
          {new Date(data.updated).toLocaleTimeString()} UTC · auto-refresh 60s
        </div>
      )}
    </div>
  )
}

// Shared panel style for MoneyFlowCard
const panelStyle = {
  padding: '12px',
  background: '#161b22',
  borderRadius: '6px',
  flex: '1',
}

export function MarketDashboard({ refreshKey = 0, tokens = [] }) {
  const [data, setData] = useState(null)
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [spaghettiOpen, setSpaghettiOpen] = useState(false)
  const [gexOpen, setGexOpen] = useState(false)
  const [gexHealth, setGexHealth] = useState(null)

  // ---- GEX staleness na ZWINIĘTEJ karcie (karta t_e29ce620) ----
  // Audyt 2026-12-01: GEX był martwy 11 dni, a karta domyślnie zwinięta, więc
  // nikt nie widział starych danych. /gex-health (tani odczyt plików) daje
  // ostrzeżenie bez rozwijania karty — i to ono jest głównym sygnałem w UI.
  useEffect(() => {
    let cancelled = false
    const load = () => fetch(API() + '/gex-health')
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (!cancelled && d && d.status) setGexHealth(d) })
      .catch(() => {})
    load()
    const iv = setInterval(load, 10 * 60 * 1000)
    return () => { cancelled = true; clearInterval(iv) }
  }, [refreshKey])
  const gexStamp = (iso) => {
    if (!iso) return null
    const d = new Date(iso)
    if (isNaN(d.getTime())) return String(iso)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }
  const gexAgeTxt = (h) => h == null ? 'wiek nieznany' : h < 48 ? `${h.toFixed(1)} h temu` : `${(h / 24).toFixed(1)} dni temu`
  const gexStaleReasonTxt = (v) => !v ? 'brak danych' : (v.stale_reason || (v.is_stale ? 'nieświeże' : `świeże (${gexAgeTxt(v.age_hours)})`))

  useEffect(() => { fetchDominance() }, [refreshKey])

  async function fetchDominance() {
    setLoading(true)
    window.dispatchEvent(new CustomEvent('screener-status', { detail: { status: '📊 Loading Dashboard (dominance)...' } }))
    try {
      window.dispatchEvent(new CustomEvent('screener-status', { detail: { status: '📊 Fetching dominance data...' } }))
      const [domRes, histRes] = await Promise.all([
        fetch(API() + '/dominance'),
        fetch(API() + '/dominance/history')
      ])
      const domData = await domRes.json()
      const histData = await histRes.json()
      setData(domData)
      setHistory(histData)
      window.dispatchEvent(new CustomEvent('screener-status', { detail: { status: `✅ Dashboard loaded: Spot ${domData.spot?.dominance || '-'}%, Futures ${domData.futures?.dominance || '-'}%` } }))
    } catch(e) { 
      console.error('[MD] Error:', e)
      window.dispatchEvent(new CustomEvent('screener-status', { detail: { status: '❌ Dashboard error: ' + e.message } }))
    }
    setLoading(false)
  }

  if (loading && !data) return null

  const spot = data?.spot || {}
  const futures = data?.futures || {}

  const getSparkData = (key) => history.map(h => h[key]).filter(v => v != null).slice(-168)
  const spotTrend = getSparkData('spot')
  const futuresTrend = getSparkData('futures')
  const calcChange = (arr) => arr.length < 2 ? 0 : ((arr[arr.length - 1] - arr[0]) * 100).toFixed(1)

  return (
    <div style={{ padding: '8px 16px 0 16px' }}>
      <MarketAxesCard tokens={tokens} />
      <div style={styles.container}>
      {/* Lewa strona - dominacje */}
      <div style={styles.col}>
        <div style={styles.card}>
          <div style={styles.label}>BTC SPOT</div>
          <div style={styles.value}>{spot.dominance || '-'}%</div>      
          <div style={styles.change}>
            <span style={{ color: parseFloat(calcChange(spotTrend)) >= 0 ? '#4ade80' : '#f87171' }}>
              {parseFloat(calcChange(spotTrend)) >= 0 ? '↑' : '↓'} {Math.abs(calcChange(spotTrend))}%
            </span>
            <span style={styles.sub}> · ${(spot.totalUSD / 1e9).toFixed(1)}B</span>
            <span style={styles.sub}> · {spot.tokenCount || '-'} tokens</span>
          </div>
          <Sparkline data={spotTrend} />
        </div>
        <div style={styles.card}>
          <div style={styles.label}>BTC FUTURES</div>
          <div style={styles.value}>{futures.dominance || '—'}%</div>
          <div style={styles.change}>
            <span style={{ color: parseFloat(calcChange(futuresTrend)) >= 0 ? '#4ade80' : '#f87171' }}>
              {parseFloat(calcChange(futuresTrend)) >= 0 ? '↑' : '↓'} {Math.abs(calcChange(futuresTrend))}%
            </span>
            <span style={styles.sub}> · ${(futures.totalUSD / 1e9).toFixed(1)}B</span>
            <span style={styles.sub}> · {futures.tokenCount || '-'} tokens</span>
          </div>
          <Sparkline data={futuresTrend} />
        </div>
      </div>

      {/* Kolumna 2: OI Chart + Scanner */}
      <div style={{...styles.col, flex: 0.9}}>
        <OIChartCard />
        <RSIVolScanner />
      </div>

      {/* Kolumna 3: Sessions */}
      <div style={{...styles.col, flex: 0.8}}>
        <SessionsCard symbol="BTC" refreshKey={refreshKey} />
      </div>

      {/* Kolumna 4: Crypto Index Chart */}
      <div style={{...styles.col, flex: 1.8}}>
        <CryptoIndexChart />
      </div>
    </div>

    {/* Money Flow - full width below main row */}
    <div style={{padding: '0 16px 0 16px'}}>
      <MoneyFlowCard />
    </div>

    {/* GEX Card - zwijany, domyślnie zwinięty; fetch dopiero po kliknięciu */}
    <div style={{padding:'0 16px 12px 16px'}}>
      {/* Zwijany nagłówek */}
      <div
        onClick={() => setGexOpen(o => !o)}
        style={{
          display:'flex', alignItems:'center', justifyContent:'space-between',
          padding:'6px 10px', background:'#161b22', borderRadius:'6px', cursor:'pointer',
          userSelect:'none',
        }}
      >
        <span style={{color:'#8b949e', fontSize:'11px', fontWeight:'600', letterSpacing:'0.5px'}}>
          📊 GEX INDEX <span style={{color:'#6e7681', fontSize:'9px', fontWeight:400, marginLeft:6}}>14d history</span>
        </span>
        <span style={{display:'flex',alignItems:'center',gap:8}}>
          {gexHealth && gexHealth.is_stale && (
            <span
              data-testid="gex-stale-badge"
              title={(gexHealth.assets && Object.entries(gexHealth.assets)
                .map(([a, v]) => `${a}: ${gexStaleReasonTxt(v)}`).join(' · ')) || 'GEX nieświeży'}
              style={{
                fontSize:'9px', fontWeight:800, color:'#fca5a5',
                background:'rgba(248,113,113,0.16)', border:'1px solid rgba(248,113,113,0.6)',
                borderRadius:3, padding:'1px 6px', letterSpacing:'0.3px',
              }}>
              ⚠ GEX STALE · {gexStamp((gexHealth.assets && gexHealth.assets.BTC && gexHealth.assets.BTC.last_update)
                || (gexHealth.job && gexHealth.job.last_end)) || 'brak daty'}
              {' '}({gexAgeTxt(gexHealth.max_age_hours)})
              {gexHealth.job && gexHealth.job.status && gexHealth.job.status !== 'ok' ? ` · job: ${gexHealth.job.status}` : ''}
            </span>
          )}
          {gexHealth && !gexHealth.is_stale && (
            <span data-testid="gex-live-badge" title="GEX świeży (job ok)"
              style={{fontSize:'9px', fontWeight:700, color:'#4ade80'}}>● GEX LIVE</span>
          )}
          <span style={{color:'#6e7681', fontSize:'11px', transition:'transform 0.2s', transform: gexOpen ? 'rotate(180deg)' : 'rotate(0deg)'}}>
            ▼
          </span>
        </span>
      </div>
      {/* Rozwijana zawartość */}
      <div style={{
        marginTop: gexOpen ? '8px' : '0px',
        maxHeight: gexOpen ? '600px' : '0px',
        overflow: 'hidden',
        transition: 'max-height 0.25s ease, margin-top 0.25s ease',
      }}>
        {gexOpen && <GexCard refreshKey={refreshKey} open={gexOpen} />}
      </div>
    </div>

      {/* Spaghetti Chart - zwijany */}
      <div style={{marginTop:'12px',width:'100%',position:'relative',overflowX:'visible'}}>
        {/* Zwijany nagłówek */}
        <div
          onClick={() => setSpaghettiOpen(o => !o)}
          style={{
            display:'flex', alignItems:'center', justifyContent:'space-between',
            padding:'6px 10px', background:'#161b22', borderRadius:'6px', cursor:'pointer',
            userSelect:'none',
          }}
        >
          <span style={{color:'#8b949e', fontSize:'11px', fontWeight:'600', letterSpacing:'0.5px'}}>
            🌐 SPAGHETTI CHART
          </span>
          <span style={{color:'#6e7681', fontSize:'11px', transition:'transform 0.2s', transform: spaghettiOpen ? 'rotate(180deg)' : 'rotate(0deg)'}}>
            ▼
          </span>
        </div>
        {/* Rozwijana zawartość */}
        <div style={{
          marginTop: spaghettiOpen ? '8px' : '0px',
          maxHeight: spaghettiOpen ? '500px' : '0px',
          overflow: 'hidden',
          transition: 'max-height 0.25s ease, margin-top 0.25s ease',
        }}>
          {spaghettiOpen && <SpaghettiChartCard />}
        </div>
      </div>
    </div>
  )
}

const styles = {
  container: {
    display: 'flex',
    flexWrap: 'nowrap',
    overflow: 'hidden',
    gap: '16px',
    padding: '12px 16px',
    background: '#0d1117',
    borderBottom: '1px solid #30363d',
  },
  col: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    overflow: 'hidden',
  },
  card: {
    background: '#161b22',
    borderRadius: '6px',
    padding: '10px 14px',
    overflow: 'hidden',
  },
  label: {
    fontSize: '11px',
    color: '#8b949e',
    textTransform: 'uppercase',
    marginBottom: '2px',
  },
  value: {
    fontSize: '22px',
    fontWeight: '700',
    color: '#f0f6fc',
    fontFamily: 'monospace',
  },
  change: {
    display: 'flex',
    gap: '6px',
    fontSize: '13px',
    fontWeight: '600',
    marginTop: '4px',
  },
  sub: { color: '#6e7681', fontWeight: '400' },
  placeholderText: { fontSize: '22px', fontWeight: '700', color: '#6e7681', fontFamily: 'monospace' },
  select: {
    background: '#0d1117',
    color: '#c9d1d9',
    border: '1px solid #30363d',
    borderRadius: '4px',
    padding: '2px 6px',
    fontSize: '10px',
    cursor: 'pointer',
  },
  input: {
    background: '#0d1117',
    color: '#c9d1d9',
    border: '1px solid #30363d',
    borderRadius: '4px',
    padding: '2px 4px',
    fontSize: '10px',
    width: '40px',
    textAlign: 'center',
  },
  button: {
    background: '#238636',
    color: '#fff',
    border: 'none',
    borderRadius: '4px',
    padding: '4px 12px',
    fontSize: '11px',
    fontWeight: '600',
    cursor: 'pointer',
    width: '100%',
  },
}
// === Market Cap Chart Card ===
function MarketCapCard() {
  const [data, setData] = useState(null)
  const [days, setDays] = useState(1)

  useEffect(() => {
    fetch(API() + '/market-cap-groups?days=' + days)
      .then(r => r.json())
      .then(d => setData(d))
      .catch(() => {})
  }, [days])

  if (!data || data.error) return (
    <div style={styles.card}>
      <div style={styles.label}>MARKET CAP</div>
      <div style={{color: '#6e7681', fontSize: '12px'}}>{data?.error || 'loading...'}</div>
    </div>
  )

  const lines = data.lines || {}

  return (
    <div style={{...styles.card, flex: 1}}>
      <div style={styles.label}>MARKET CAP</div>
      <div style={{display: 'flex', gap: '4px', marginBottom: '4px'}}>
        {[{v: 1/24, l: '1H'}, {v: 2/24, l: '2H'}, {v: 1, l: '1D'}, {v: 7, l: '7D'}].map(o => (
          <span key={o.v} onClick={() => setDays(o.v)} style={{
            color: days === o.v ? '#fff' : '#6e7681',
            background: days === o.v ? '#30363d' : 'transparent',
            padding: '2px 6px', borderRadius: '3px', fontSize: '10px', cursor: 'pointer'
          }}>{o.l}</span>
        ))}
      </div>
      <div style={{display: 'flex', justifyContent: 'space-between', fontSize: '9px', marginBottom: '4px'}}>
        <span style={{color: '#f97316'}}>₿ {lines.btc?.pct === -100 || lines.btc?.value === 0 ? 'N/A' : lines.btc?.pct?.toFixed(0) + '%'}</span>
        <span style={{color: '#8b5cf6'}}>Ξ {lines.eth?.pct === -100 || lines.eth?.value === 0 ? 'N/A' : lines.eth?.pct?.toFixed(0) + '%'}</span>
        <span style={{color: '#22c55e'}}>10 {lines.top10?.pct === -100 || lines.top10?.value === 0 ? 'N/A' : lines.top10?.pct?.toFixed(0) + '%'}</span>
        <span style={{color: '#6b7280'}}>○ {lines.others?.pct === -100 || lines.others?.value === 0 ? 'N/A' : lines.others?.pct?.toFixed(0) + '%'}</span>
      </div>
      <div style={{display: 'flex', justifyContent: 'space-between', fontSize: '9px', padding: '4px 0'}}>
        {Object.entries(lines).map(([k, v]) => (
          <div key={k} style={{textAlign: 'center'}}>
            <div style={{color: k === 'btc' ? '#f97316' : k === 'eth' ? '#8b5cf6' : k === 'top10' ? '#22c55e' : '#6b7280'}}>
              ${(v.value/1e9).toFixed(0)}B
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// === Volume Chart Card ===
function VolumeCard() {
  const [data, setData] = useState(null)
  const [days, setDays] = useState(1)

  useEffect(() => {
    fetch(API() + '/volume-groups?days=' + days)
      .then(r => r.json())
      .then(d => setData(d))
      .catch(() => {})
  }, [days])

  if (!data || data.error) return (
    <div style={styles.card}>
      <div style={styles.label}>VOLUME</div>
      <div style={{color: '#6e7681', fontSize: '12px'}}>{data?.error || 'loading...'}</div>
    </div>
  )

  const lines = data.lines || {}

  return (
    <div style={{...styles.card, flex: 1}}>
      <div style={styles.label}>VOL CHG</div>
      <div style={{display: 'flex', gap: '4px', marginBottom: '4px'}}>
        {[{v: 1/24, l: '1H'}, {v: 2/24, l: '2H'}, {v: 1, l: '1D'}, {v: 7, l: '7D'}].map(o => (
          <span key={o.v} onClick={() => setDays(o.v)} style={{
            color: days === o.v ? '#fff' : '#6e7681',
            background: days === o.v ? '#30363d' : 'transparent',
            padding: '2px 6px', borderRadius: '3px', fontSize: '10px', cursor: 'pointer'
          }}>{o.l}</span>
        ))}
      </div>
      <div style={{display: 'flex', justifyContent: 'space-between', fontSize: '9px', marginBottom: '4px'}}>
        <span style={{color: '#f97316'}}>₿ {lines.btc?.pct === -100 || lines.btc?.value === 0 ? 'N/A' : lines.btc?.pct?.toFixed(0) + '%'}</span>
        <span style={{color: '#8b5cf6'}}>Ξ {lines.eth?.pct === -100 || lines.eth?.value === 0 ? 'N/A' : lines.eth?.pct?.toFixed(0) + '%'}</span>
        <span style={{color: '#22c55e'}}>10 {lines.top10?.pct === -100 || lines.top10?.value === 0 ? 'N/A' : lines.top10?.pct?.toFixed(0) + '%'}</span>
        <span style={{color: '#6b7280'}}>○ {lines.others?.pct === -100 || lines.others?.value === 0 ? 'N/A' : lines.others?.pct?.toFixed(0) + '%'}</span>
      </div>
      <div style={{display: 'flex', justifyContent: 'space-between', fontSize: '9px', padding: '4px 0'}}>
        {Object.entries(lines).map(([k, v]) => (
          <div key={k} style={{textAlign: 'center'}}>
            <div style={{color: k === 'btc' ? '#f97316' : k === 'eth' ? '#8b5cf6' : k === 'top10' ? '#22c55e' : '#6b7280'}}>
              ${(v.value/1e6).toFixed(0)}M
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// === Top Performers Card (BAR CHART) ===
function TopPerformersCard() {
  const [data, setData] = useState(null)
  const [days, setDays] = useState(1)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    fetch(API() + '/top-performers')
      .then(r => r.json())
      .then(d => setData(d))
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  if (loading || !data) return (
    <div style={styles.card}>
      <div style={styles.label}>TOP PERFORMERS</div>
      <div style={{color: '#6e7681', fontSize: '12px'}}>loading...</div>
    </div>
  )

  const tokens = data.tokens || []
  const tfKey = days === 1/24 ? '1h' : days === 2/24 ? '4h' : days === 1 ? '1d' : '7d'
  const sorted = [...tokens].sort((a, b) => {
    const chgA = a.changes[tfKey] ?? a.changes['4h'] ?? 0
    const chgB = b.changes[tfKey] ?? b.changes['4h'] ?? 0
    return chgB - chgA
  })

  const top10 = sorted.slice(0, 10)
  const maxAbs = Math.max(...top10.map(t => Math.abs(t.changes[tfKey] ?? t.changes['4h'] ?? 0)))
  const chartWidth = 100
  const barHeight = 16

  return (
    <div style={{...styles.card, flex: 1}}>
      <div style={styles.label}>TOP PERFORMERS</div>
      <div style={{display: 'flex', gap: '4px', marginBottom: '6px'}}>
        {[{v: 1/24, l: '1H'}, {v: 2/24, l: '4H'}, {v: 1, l: '1D'}, {v: 7, l: '7D'}].map(o => (
          <span key={o.v} onClick={() => setDays(o.v)} style={{
            color: days === o.v ? '#fff' : '#6e7681',
            background: days === o.v ? '#30363d' : 'transparent',
            padding: '2px 6px', borderRadius: '3px', fontSize: '10px', cursor: 'pointer'
          }}>{o.l}</span>
        ))}
      </div>
      <div style={{overflow: 'auto', maxHeight: '180px'}}>
        {top10.map((t, i) => {
          const change = t.changes[tfKey] ?? t.changes['4h'] ?? 0
          const width = Math.abs(change) / maxAbs * chartWidth
          const color = change >= 0 ? '#22c55e' : '#ef4444'
          return (
            <div key={t.symbol} style={{display: 'flex', alignItems: 'center', marginBottom: '3px', fontSize: '10px'}}>
              <span style={{width: '32px', color: '#8b949e', fontWeight: '500'}}>
                {i + 1}.
              </span>
              <div style={{flex: 1, height: barHeight, background: '#161b22', borderRadius: '2px', position: 'relative'}}>
                <div style={{
                  position: 'absolute',
                  right: change >= 0 ? 'auto' : undefined,
                  left: change >= 0 ? undefined : '50%',
                  top: 0, bottom: 0,
                  width: width + 'px',
                  background: color,
                  borderRadius: '2px',
                  opacity: 0.8
                }} />
              </div>
              <span style={{width: '42px', textAlign: 'right', color: color, fontWeight: '600', marginLeft: '4px'}}>
                {change >= 0 ? '+' : ''}{change.toFixed(1)}%
              </span>
              <span style={{width: '36px', marginLeft: '4px', color: '#8b949e'}}>
                {t.symbol}
              </span>
            </div>
          )
        })}
      </div>
      <div style={{paddingTop: '6px', borderTop: '1px solid #21262d', marginTop: '4px'}}>
        <div style={{fontSize: '9px', color: '#6e7681'}}>BOTTOM 5</div>
        {[...tokens].slice(-5).map((t, i) => {
          const change = t.changes[tfKey] ?? t.changes['4h'] ?? 0
          const color = change >= 0 ? '#22c55e' : '#ef4444'
          return (
            <span key={t.symbol} style={{color, fontSize: '9px', marginRight: '8px'}}>
              {t.symbol} {change >= 0 ? '+' : ''}{change.toFixed(1)}%
            </span>
          )
        })}
      </div>
    </div>
  )
}
