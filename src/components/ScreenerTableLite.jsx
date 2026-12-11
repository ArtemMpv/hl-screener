import React, { useState, useEffect } from 'react'

/**
 * ScreenerTableLite - Simple token table
 * Shows: Symbol, Price, OI, Volume
 */
export default function ScreenerTableLite({ sortBy = 'symbol', sortAsc = false, onSort, onLoading }) {
  const [tokens, setTokens] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    loadTokens()
  }, [])
  
  // Re-sort when sortBy or sortAsc changes
  useEffect(() => {
    if (tokens.length === 0) return
    const sorted = [...tokens].sort((a, b) => {
      if (sortBy === 'symbol') return sortAsc ? a.symbol.localeCompare(b.symbol) : b.symbol.localeCompare(a.symbol)
      if (sortBy === 'price') return sortAsc ? a.price - b.price : b.price - a.price
      if (sortBy === 'change24h') return sortAsc ? a.change24h - b.change24h : b.change24h - a.change24h
      if (sortBy === 'oi') return sortAsc ? a.oi - b.oi : b.oi - a.oi
      if (sortBy === 'volume') return sortAsc ? a.volume - b.volume : b.volume - a.volume
      return 0
    })
    setTokens(sorted)
  }, [sortBy, sortAsc])

  async function loadTokens() {
    setLoading(true)
    onLoading?.("Loading tokens...")
    
    try {
      const [sourcesRes, oiSummaryRes] = await Promise.all([
        fetch('/sources'),
        // perf 30.11.2026: /api/v1/oi/summary zamiast starego endpointu OI (95,8 MB -> ~23 KB)
        fetch('/api/v1/oi/summary')
      ])
      
      const sourcesData = await sourcesRes.json()
      // summary zwraca tablice `tokens[]` — mapujemy na obiekt po symbolu
      const oiSummary = oiSummaryRes.ok ? await oiSummaryRes.json() : { tokens: [] }
      const oiData = {}
      for (const row of (Array.isArray(oiSummary?.tokens) ? oiSummary.tokens : [])) {
        if (row?.token) oiData[row.token] = row
      }
      
      // Build token list
      const tokenList = Object.entries(sourcesData)
        .filter(([_, info]) => info?.sources?.hyperliquid?.perp)
        .filter(([symbol, _]) => universe.has(symbol) && !delisted.has(symbol))
        .map(([symbol, _]) => {
          const oi = oiData[symbol] || {}
          return {
            symbol,
            price: oi.price || 0,
            change24h: Number(oi.priceChange || oi.oi30d || 0),
            volume: oi.oiUSD || 0,
            volumeChange: Number(oi.volumeChange || 0),
            oi: oi.oi || 0,
            volume: oi.oiUSD || 0
          }
        })
        .filter(t => t.price >= 0)  // Show all tokens with any data
      
      // Sort
      tokenList.sort((a, b) => {
        if (sortBy === 'symbol') return sortAsc ? a.symbol.localeCompare(b.symbol) : b.symbol.localeCompare(a.symbol)
        if (sortBy === 'price') return sortAsc ? a.price - b.price : b.price - a.price
        if (sortBy === 'oi') return sortAsc ? a.oi - b.oi : b.oi - a.oi
        if (sortBy === 'volume') return sortAsc ? a.volume - b.volume : b.volume - a.volume
        return 0
      })
      
      setTokens(tokenList)
    } catch (e) {
      console.error('Error:', e)
    }
    
    setLoading(false)
    onLoading?.("")
  }

  function handleSort(field) {
    onSort?.(field)
  }

  function calculatePriceChange(symbol) {
    // Fetch OI history to calculate price change
    return 0 // Placeholder - will be fixed in server
  }
  
  function formatPrice(p) {
    if (p >= 1000) return p.toFixed(0)
    if (p >= 1) return p.toFixed(2)
    return p.toFixed(4)
  }
  
  function arrow(field) {
    if (sortBy !== field) return ''
    return sortAsc ? ' ↑' : ' ↓'
  }

  if (loading) {
    return <div style={styles.container}><div style={styles.loading}>Loading...</div></div>
  }

  return (
    <div style={styles.container}>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={styles.th} onClick={() => handleSort('symbol')}>Token{arrow('symbol')}</th>
            <th style={styles.th} onClick={() => handleSort('price')}>Price{arrow('price')}</th>
            <th style={styles.th} onClick={() => handleSort('change24h')}>24h %{arrow('change24h')}</th>
            <th style={styles.th} onClick={() => handleSort('oi')}>OI{arrow('oi')}</th>
            <th style={styles.th} onClick={() => handleSort('volume')}>Volume{arrow('volume')}</th>
            <th style={styles.th} onClick={() => handleSort('volChange')}>Vol 24h %{arrow('volChange')}</th>
            <th style={styles.th}>Chart</th>
          </tr>
        </thead>
        <tbody>
          {tokens.slice(0, 50).map(t => (
            <tr key={t.symbol} style={styles.row}>
              <td style={styles.td}>{t.symbol}</td>
              <td style={styles.td}>${formatPrice(t.price)}</td>
              <td style={{...styles.td, color: t.change24h >= 0 ? '#7ee787' : '#f85149'}}>
                {t.change24h >= 0 ? '+' : ''}{t.change24h.toFixed(2)}%
              </td>
              <td style={styles.td}>${(t.oi/1000000).toFixed(1)}M</td>
              <td style={styles.td}>${(t.volume/1000000).toFixed(1)}M</td>
              <td style={styles.td}>
                <a href={'https://www.tradingview.com/chart/?symbol=HL_' + t.symbol} 
                   target='_blank' 
                   rel='noopener'
                   style={styles.chartLink}>
                  📈
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const styles = {
  container: {
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    background: '#0d1117',
    color: '#c9d1d9',
    padding: '16px',
  },
  loading: {
    padding: '40px',
    textAlign: 'center',
    color: '#8b949e',
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '13px',
  },
  th: {
    textAlign: 'left',
    padding: '8px 12px',
    borderBottom: '1px solid #30363d',
    color: '#8b949e',
    cursor: 'pointer',
  },
  td: {
    padding: '8px 12px',
    borderBottom: '1px solid #21262d',
  },
  row: {
    background: '#0d1117',
  },
  chartLink: {
    color: '#58a6ff',
    textDecoration: 'none',
    fontSize: '16px',
  },
}