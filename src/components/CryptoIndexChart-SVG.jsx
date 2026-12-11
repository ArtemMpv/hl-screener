/**
 * Crypto Index Chart - SVG Version
 * Custom SVG chart with multi-line comparison
 * This is saved as backup before switching to TradingView lightweight-charts
 * 
 * Features:
 * - Multiple data sources: Our Data (HL), CoinGecko, Binance
 * - Multiple timeframes: 7d, 30d, 90d, 180d, 1y
 * - Relative % changes (normalized to 100%)
 * - Custom SVG rendering
 * 
 * To use: Copy this file content to CryptoIndexCard in MarketDashboard.jsx
 */

import { API_BACKEND } from '../config'
import { useState, useEffect, useRef } from 'react'

const API = () => window.location.origin?.replace(':3000',':54450') || `${API_BACKEND}`

function CryptoIndexCard() {
  const [days, setDays] = useState(30)
  const [source, setSource] = useState('hl')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const sources = [
    { value: 'hl', label: 'Our Data' },
    { value: 'coingecko', label: 'CoinGecko' },
    { value: 'binance', label: 'Binance' },
  ]

  const timeframes = [
    { value: 7, label: '7d' },
    { value: 30, label: '30d' },
    { value: 90, label: '90d' },
    { value: 180, label: '180d' },
    { value: 365, label: '1y' },
  ]

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true)
      try {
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

    const vals = data.flatMap(d => [d.total, d.total2, d.total3])
    const min = Math.min(...vals)
    const max = Math.max(...vals)
    const range = max - min || 10
    const yMin = min - range * 0.15
    const yMax = max + range * 0.15

    const getY = (v) => height - ((v - yMin) / (yMax - yMin)) * height
    const getX = (i) => (i / (data.length - 1)) * width

    return (
      <svg ref={svgRef} width={width} height={height} style={{display:'block', width: '100%', background: '#0d1117', borderRadius: '4px'}}>
        {/* Grid, lines, legend... */}
      </svg>
    )
  }

  if (loading) return (
    <div style={styles.card}>
      <div style={styles.label}>📈 CRYPTO INDICES</div>
      <div style={{color:'#6e7681',fontSize:'11px'}}>loading...</div>
    </div>
  )

  return (
    <div style={{...styles.card, padding: '4px'}}>
      {/* Header with source and timeframe selectors */}
      {/* Chart */}
    </div>
  )
}

const styles = {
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
}

export { CryptoIndexCard }
