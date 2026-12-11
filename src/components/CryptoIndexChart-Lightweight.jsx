/**
 * Crypto Index Chart - TradingView lightweight-charts
 * Professional trading charts with multiple series overlay
 */

import { API_BACKEND } from '../config'
import { useState, useEffect, useRef } from 'react'
import { createChart } from 'lightweight-charts'

const API = () => window.location.origin?.replace(':3000',':54450') || `${API_BACKEND}`

export function CryptoIndexChart() {
  const chartContainerRef = useRef(null)
  const chartRef = useRef(null)
  const [days, setDays] = useState(30)
  const [source, setSource] = useState('hl')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)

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

  // Fetch data
  useEffect(() => {
    const fetchData = async () => {
      setLoading(true)
      try {
        const res = await fetch(API() + '/crypto-indices?days=' + days + '&source=' + source)
        const result = await res.json()
        if (!result.error) {
          setData(result)
        }
      } catch (e) {
        console.error('Error:', e)
      } finally {
        setLoading(false)
      }
    }
    fetchData()
  }, [days, source])

  // Initialize chart
  useEffect(() => {
    if (!chartContainerRef.current) return

    // Create chart
    const chart = createChart(chartContainerRef.current, {
      width: chartContainerRef.current.clientWidth,
      height: 140,
      layout: {
        background: { color: '#0d1117' },
        textColor: '#d1d5da',
      },
      grid: {
        vertLines: { color: '#21262d' },
        horzLines: { color: '#21262d' },
      },
      crosshair: {
        mode: 1,
      },
      rightPriceScale: {
        borderColor: '#30363d',
      },
      timeScale: {
        borderColor: '#30363d',
        timeVisible: true,
      },
    })

    chartRef.current = chart

    // Handle resize
    const handleResize = () => {
      if (chartContainerRef.current && chartRef.current) {
        chartRef.current.applyOptions({
          width: chartContainerRef.current.clientWidth,
        })
      }
    }

    window.addEventListener('resize', handleResize)

    return () => {
      window.removeEventListener('resize', handleResize)
      chart.remove()
    }
  }, [])

  // Update chart data
  useEffect(() => {
    if (!chartRef.current || !data?.history || data.history.length < 2) return

    const chart = chartRef.current

    // Clear existing series
    try {
      chart.removeAllSeries()
    } catch(e) {
      // If removeAllSeries doesn't exist, try to get series and remove
      try {
        const series = chart.getSeries()
        if (series) chart.removeSeries(series)
      } catch(e2) {}
    }

    // Prepare data for each line
    const lineData = {
      total: data.history.map(d => ({ time: d.time / 1000, value: d.total })),
      total2: data.history.map(d => ({ time: d.time / 1000, value: d.total2 })),
      total3: data.history.map(d => ({ time: d.time / 1000, value: d.total3 })),
    }

    // Add series for each line
    const totalSeries = chart.addLineSeries({
      color: '#fbbf24',
      lineWidth: 2,
      title: 'Total',
    })
    totalSeries.setData(lineData.total)

    const total2Series = chart.addLineSeries({
      color: '#f7931a',
      lineWidth: 2,
      title: 'BTC',
    })
    total2Series.setData(lineData.total2)

    const total3Series = chart.addLineSeries({
      color: '#627eea',
      lineWidth: 2,
      title: 'ETH',
    })
    total3Series.setData(lineData.total3)

    chart.timeScale().fitContent()
  }, [data])

  const last = data?.history?.[data.history.length - 1]
  const totalChange = last ? (last.total - 100).toFixed(1) : '0.0'
  const total2Change = last ? (last.total2 - 100).toFixed(1) : '0.0'
  const total3Change = last ? (last.total3 - 100).toFixed(1) : '0.0'

  return (
    <div style={{padding: '4px', background: '#161b22', borderRadius: '6px'}}>
      {/* Header */}
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:'6px', flexWrap:'wrap', gap:'4px'}}>
        <div style={{color:'#c9d1d9', fontSize:'11px', fontWeight:'600'}}>📈 CRYPTO SECTORS</div>
        <div style={{display:'flex',gap:'4px', alignItems:'center'}}>
          {/* Source selector */}
          <select 
            value={source} 
            onChange={(e) => setSource(e.target.value)}
            style={{
              background: '#0d1117',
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
      {last && (
        <div style={{display:'flex',justifyContent:'space-between',fontSize:'10px',marginBottom:'6px'}}>
          <span style={{color: parseFloat(totalChange) >= 0 ? '#4ade80' : '#f87149'}}>
            Total {parseFloat(totalChange) >= 0 ? '▲' : '▼'} {Math.abs(parseFloat(totalChange))}%
          </span>
          <span style={{color: parseFloat(total2Change) >= 0 ? '#4ade80' : '#f87149'}}>
            BTC {parseFloat(total2Change) >= 0 ? '▲' : '▼'} {Math.abs(parseFloat(total2Change))}%
          </span>
          <span style={{color: parseFloat(total3Change) >= 0 ? '#4ade80' : '#f87149'}}>
            ETH {parseFloat(total3Change) >= 0 ? '▲' : '▼'} {Math.abs(parseFloat(total3Change))}%
          </span>
        </div>
      )}
      
      {/* Chart */}
      {loading ? (
        <div style={{color:'#6e7681',fontSize:'11px',textAlign:'center',padding:'40px'}}>loading...</div>
      ) : (
        <div ref={chartContainerRef} style={{width: '100%', height: '140px'}} />
      )}
    </div>
  )
}
