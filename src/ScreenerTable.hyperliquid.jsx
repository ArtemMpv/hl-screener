// ========================
// NEW Screener Table - Hyperliquid ONLY
// ========================
import { useState, useEffect, useMemo } from 'react'

const API = () => 'http://' + window.location.hostname + ':54450'

const styles = {
  container: { padding: '20px', background: '#0d1117', minHeight: '100vh' },
  header: { display: 'flex', gap: '10px', alignItems: 'center', marginBottom: '20px' },
  title: { color: '#58a6ff', fontSize: '20px', fontWeight: 'bold' },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
  th: { textAlign: 'left', padding: '10px', borderBottom: '1px solid #30363d', color: '#8b949e', fontWeight: '500' },
  td: { padding: '10px', borderBottom: '1px solid #21262d', color: '#c9d1d9' },
  price: { fontWeight: 'bold', color: '#00d9ff' },
  positive: { color: '#7ee787' },
  negative: { color: '#f85149' },
  loading: { padding: '40px', textAlign: 'center', color: '#8b949e' },
  error: { padding: '20px', color: '#f85149', background: '#21262d', borderRadius: '6px' }
}

// Format helpers
const fmtPrice = (p) => {
  if (!p) return '—'
  if (p >= 1000) return '$' + p.toLocaleString('en-US', { maximumFractionDigits: 0 })
  if (p >= 1) return '$' + p.toFixed(2)
  return '$' + p.toFixed(4)
}

const fmtPct = (p) => {
  if (!p && p !== 0) return '—'
  const s = p >= 0 ? '+' : ''
  return s + p.toFixed(2) + '%'
}

const fmtVol = (v) => {
  if (!v) return '—'
  if (v >= 1e9) return '$' + (v/1e9).toFixed(2) + 'B'
  if (v >= 1e6) return '$' + (v/1e6).toFixed(2) + 'M'
  if (v >= 1e3) return '$' + (v/1e3).toFixed(0) + 'K'
  return '$' + v.toFixed(0)
}

const fmtOI = (v) => {
  if (!v) return '—'
  if (v >= 1e9) return '$' + (v/1e9).toFixed(2) + 'B'
  if (v >= 1e6) return '$' + (v/1e6).toFixed(2) + 'M'
  if (v >= 1e3) return '$' + (v/1e3).toFixed(0) + 'K'
  return '$' + v.toFixed(0)
}

// NEW: Fetch all HL data in ONE request
async function fetchHLData() {
  const res = await fetch(API() + '/hl-data-all')
  if (!res.ok) throw new Error('Failed to fetch HL data')
  return res.json()
}

export default function ScreenerTableHL({ filter = 'all', sortBy = 'symbol', sortAsc = true, onSort }) {
  const [tokens, setTokens] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [lastUpdate, setLastUpdate] = useState(null)

  // Fetch data
  useEffect(() => {
    async function load() {
      setLoading(true)
      setError(null)
      try {
        const data = await fetchHLData()
        
        // Transform to table format
        const tokenList = Object.entries(data).map(([symbol, d]) => ({
          symbol,
          price: d.price || 0,
          change24h: d.change24h || 0,
          volume24h: d.volume24h || 0,
          oiUSD: d.oiUSD || 0,
          funding: d.funding || 0,
          history: d.history || [] // for charts
        }))
        
        setTokens(tokenList)
        setLastUpdate(new Date().toLocaleString())
      } catch(e) {
        setError(e.message)
      } finally {
        setLoading(false)
      }
    }
    
    load()
    
    // Refresh every 5 minutes
    const interval = setInterval(load, 5 * 60 * 1000)
    return () => clearInterval(interval)
  }, [filter])

  // Compute vsBTC
  const tokensWithBTC = useMemo(() => {
    const btc = tokens.find(t => t.symbol === 'BTC')
    if (!btc) return tokens
    
    return tokens.map(t => ({
      ...t,
      vsBTC1h: btc.change24h - t.change24h
    }))
  }, [tokens])

  // Sort
  const sorted = useMemo(() => {
    const sorted = [...tokensWithBTC].sort((a, b) => {
      let va, vb
      switch(sortBy) {
        case 'symbol': va = a.symbol; vb = b.symbol; break
        case 'price': va = a.price; vb = b.price; break
        case 'change24h': va = a.change24h; vb = b.change24h; break
        case 'vol': va = a.volume24h; vb = b.volume24h; break
        case 'oi': va = a.oiUSD; vb = b.oiUSD; break
        case 'vsBTC1h': va = a.vsBTC1h; vb = b.vsBTC1h; break
        default: va = a.symbol; vb = b.symbol
      }
      if (typeof va === 'string') {
        return sortAsc ? va.localeCompare(vb) : vb.localeCompare(va)
      }
      return sortAsc ? va - vb : vb - va
    })
    return sorted
  }, [tokensWithBTC, sortBy, sortAsc])

  // Filter
  const filtered = useMemo(() => {
    if (filter === 'all') return sorted
    if (filter === 'gainers') return sorted.filter(t => t.change24h > 0)
    if (filter === 'losers') return sorted.filter(t => t.change24h < 0)
    return sorted
  }, [sorted, filter])

  if (loading && tokens.length === 0) {
    return <div style={styles.loading}>Ładowanie danych z Hyperliquid...</div>
  }

  if (error) {
    return <div style={styles.error}>Błąd: {error}</div>
  }

  return (
    <div style={styles.container}>
      <div style={styles.header}>
        <span style={styles.title}>📊 HL Screener</span>
        <span style={{color: '#8b949e', fontSize: '12px'}}>
          {filtered.length} tokenów | Last update: {lastUpdate || '—'}
        </span>
      </div>

      <table style={styles.table}>
        <thead>
          <tr>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('symbol')}>
              Token {sortBy === 'symbol' && (sortAsc ? '↑' : '↓')}
            </th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('price')}>
              Price {sortBy === 'price' && (sortAsc ? '↑' : '↓')}
            </th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('change24h')}>
              24h % {sortBy === 'change24h' && (sortAsc ? '↑' : '↓')}
            </th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('vol')}>
              Vol $ {sortBy === 'vol' && (sortAsc ? '↑' : '↓')}
            </th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('oi')}>
              OI {sortBy === 'oi' && (sortAsc ? '↑' : '↓')}
            </th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('vsBTC1h')}>
              vs BTC {sortBy === 'vsBTC1h' && (sortAsc ? '↑' : '↓')}
            </th>
            <th style={styles.th}>TV</th>
          </tr>
        </thead>
        <tbody>
          {filtered.map(t => (
            <tr key={t.symbol} style={{background: t.symbol === 'BTC' || t.symbol === 'ETH' ? '#161b22' : 'transparent'}}>
              <td style={{...styles.td, fontWeight: 'bold', color: '#fff'}}>{t.symbol}</td>
              <td style={{...styles.td, ...styles.price}}>{fmtPrice(t.price)}</td>
              <td style={{...styles.td, color: t.change24h >= 0 ? styles.positive : styles.negative}}>
                {fmtPct(t.change24h)}
              </td>
              <td style={styles.td}>{fmtVol(t.volume24h)}</td>
              <td style={styles.td}>{fmtOI(t.oiUSD)}</td>
              <td style={{...styles.td, color: t.vsBTC1h >= 0 ? styles.positive : styles.negative}}>
                {fmtPct(t.vsBTC1h)}
              </td>
              <td style={styles.td}>
                {t.history?.length > 0 ? '📈' : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}