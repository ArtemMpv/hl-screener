import { createChart, CandlestickSeries } from 'lightweight-charts'
import { useEffect, useRef, useState } from 'react'

export default function CandleChart({ candlesData, height = 100, symbol = 'Unknown', priceLines = [], onAddPriceLevel }) {
  const chartContainerRef = useRef(null)
  const chartRef = useRef(null)
  const seriesRef = useRef(null)
  const priceLinesRef = useRef([])

  // Handle different data formats: {candles: [...]} or just [...]
  let data = null
  if (candlesData?.candles && Array.isArray(candlesData.candles) && candlesData.candles.length > 0) {
    data = candlesData.candles
  } else if (Array.isArray(candlesData) && candlesData.length > 0) {
    data = candlesData
  } else if (candlesData && typeof candlesData === 'object') {
    const values = Object.values(candlesData).filter(v => Array.isArray(v))
    if (values.length > 0) data = values[0]
  }

  // Debug: add console log
  console.log('CandleChart rendering, data length:', data?.length, 'symbol:', symbol)

  // Initialize chart only once
  useEffect(() => {
    if (!chartContainerRef.current) return

    return () => {
      if (chartRef.current) {
        chartRef.current.remove()
        chartRef.current = null
      }
    }
  }, [])

  // Initialize and update chart
  useEffect(() => {
    if (!chartContainerRef.current) return

    // Destroy old chart
    if (chartRef.current) {
      chartRef.current.remove()
      chartRef.current = null
      seriesRef.current = null
      priceLinesRef.current = []
    }

    if (!data || data.length === 0) {
      return // Don't render anything, placeholder will show
    }

    try {
      const chart = createChart(chartContainerRef.current, {
        width: Math.max(chartContainerRef.current.clientWidth || 200, 200),
        height: height,
        layout: {
          background: { color: '#0d1117' },
          textColor: '#8b949e',
        },
        grid: {
          vertLines: { color: '#21262d' },
          horzLines: { color: '#21262d' },
        },
        crosshair: { mode: 1 },
        timeScale: { borderColor: '#30363d', timeVisible: true },
        rightPriceScale: { borderColor: '#30363d' },
      })

      const candlestickSeries = chart.addSeries(CandlestickSeries, {
        upColor: '#26a69a',
        downColor: '#ef5350',
        borderUpColor: '#26a69a',
        borderDownColor: '#ef5350',
        wickUpColor: '#26a69a',
        wickDownColor: '#ef5350',
      })

      const chartData = data.map(c => ({
        // Handle both array [time,open,high,low,close] and object {time,open,high,low,close}
        // Convert strings to numbers
        time: c.time ? Math.floor(c.time) : Math.floor(c[0] / 1000),
        open: parseFloat(c.open || c[1]),
        high: parseFloat(c.high || c[2]),
        low: parseFloat(c.low || c[3]),
        close: parseFloat(c.close || c[4]),
      })).filter(c => c.open && c.high && c.low && c.close && !isNaN(c.open))

      if (chartData.length === 0) return

      candlestickSeries.setData(chartData)

      // P0 (2026-10-29, D6 pkt 4): ostatnia swieca moze byc FORMING (niedomknieta).
      // Oznaczamy ja osobnym kolorem (dotted/semi-transparent), zeby uzytkownik
      // nie mylil swiecy "w trakcie" z zamknieta.
      // Flaga moze byc: c.forming (object) albo 7. element tablicy [ts,o,h,l,c,v,forming].
      const lastCandle = data[data.length - 1]
      const lastForming = lastCandle
        ? (lastCandle.forming !== undefined
            ? Number(lastCandle.forming) === 1
            : (Array.isArray(lastCandle) && lastCandle.length > 6 ? Number(lastCandle[6]) === 1 : false))
        : false
      if (lastForming) {
        try {
          candlestickSeries.createPriceLine({
            price: chartData[chartData.length - 1].close,
            color: '#58a6ff',
            lineWidth: 1,
            lineStyle: 2, // Dashed
            axisLabelVisible: false,
            title: 'forming',
          })
        } catch (e) {
          console.error('Failed to mark forming candle:', e)
        }
      }

      // Add existing price lines from props
      if (priceLines && priceLines.length > 0) {
        priceLines.forEach(level => {
          try {
            const line = candlestickSeries.createHorizontalLine({
              price: level.price,
              color: level.color || '#f0b90b',
              lineWidth: level.lineWidth || 2,
              lineStyle: level.lineStyle || 0, // 0=Solid, 1=Dotted, 2=Dashed
              title: level.label || '',
            })
            priceLinesRef.current.push(line)
          } catch (e) {
            console.error('Failed to add price line:', e)
          }
        })
      }

      // Click handler to add new price level
      chart.subscribeClick((param) => {
        if (param.point) {
          const price = param.point.price
          if (price && onAddPriceLevel) {
            onAddPriceLevel(price)
          }
        }
      })

      chart.timeScale().fitContent()

      const handleResize = () => {
        if (chartContainerRef.current && chartRef.current) {
          chartRef.current.applyOptions({ width: chartContainerRef.current.clientWidth })
        }
      }
      window.addEventListener('resize', handleResize)

      chartRef.current = chart
      seriesRef.current = candlestickSeries

    } catch (e) {
      console.error('Chart error:', e)
    }
  }, [data, height, priceLines]) // Re-create when data or priceLines change

  // No data state - show placeholder
  if (!data || data.length === 0) {
    return (
      <div style={{
        height: `${height}px`,
        background: '#0d1117',
        border: '1px solid #30363d',
        borderRadius: '4px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#8b949e',
        fontSize: '10px'
      }}>
        📊 No {symbol} data
      </div>
    )
  }

  return (
    <div ref={chartContainerRef} style={{ width: '100%' }} />
  )
}