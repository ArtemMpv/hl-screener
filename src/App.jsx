/**
 * HL Screener BUILDTEST123 - Browser Client
 *
 * UI zgodne z app-structure.canvas w Obsidianie
 */

import { API_BACKEND, UI_ORIGIN } from './config'
import { useState, useEffect, useRef, useMemo } from 'react'
import { fetchMergedMetrics } from './utils'
import { ScreenerTable } from './ScreenerTable'
import { MarketDashboard } from './components/MarketDashboard'
import TradingViewWidget from './components/TradingViewWidget'
import { ModelScoringView } from './components/ModelScoringView'
import DecisionsView from './components/DecisionsView'
import { ObservationsView } from './components/ObservationsView'
import JournalSummary from './components/JournalSummary'
import { StatusStrip } from './components/StatusStrip'
import { StructureFeed } from './components/StructureFeed'
import { ContextPanel } from './components/ContextPanel'
import { V34FeedView } from './components/V34FeedView'
import { EngineHealth } from './components/EngineHealth'
import { PulpitView } from './components/PulpitView'
// Karta t_cf594ce5: podsumowanie nieobecności („co się zdarzyło, kiedy mnie nie było").
import AbsenceBanner from './components/AbsenceBanner'
import { fetchPlans, fetchBB, fetchSectors, fetchRotation, fetchTriage, fetchLevels, fetchPaper, fetchSetups, bestPlanByToken, latestConfirmedBB, sectorByToken, triageByToken, levelsByToken } from './layers'
import { DEFAULT_SCORING_CONFIG } from './scoringEngine'

// Auto-detect API server (same origin)
const API = () => window.location.origin || UI_ORIGIN

// ── NAWIGACJA (decyzja PM 30.11.2026): JEDNA lista widoków ────────────────
// 5 widoków + Model. Dawne klucze („dziennik", „baza") nie istnieją jako
// osobne ekrany — przekierowują na nowe, żeby stary link w URL nie dawał
// pustego ekranu. Hash jest jednokierunkowym deep-linkiem (bez routera).
const VIEW_IDS = ['rynek', 'tokeny', 'obserwacje', 'makro', 'silniki', 'model', 'v34']
const VIEW_REDIRECTS = { dziennik: 'obserwacje', baza: 'model' }

function normalizeView(raw) {
  const k = String(raw || '').replace(/^#/, '').trim().toLowerCase()
  if (!k) return 'rynek'
  if (VIEW_REDIRECTS[k]) return VIEW_REDIRECTS[k]
  return VIEW_IDS.includes(k) ? k : 'rynek'
}

function readHashView() {
  try {
    return normalizeView(window.location.hash)
  } catch { return 'rynek' }
}

// symbol tokenu do porównań między modułami (HIP-3: „xyz:XXX" == „XXX")
const normSymbol = (s) => String(s || '').toUpperCase().replace(/^XYZ:/, '')

// Funkcja pomocnicza do wyświetlania SMA status (Golden/Death Cross, BULL/BEAR)
function getSmaStatus(ind, currentPrice) {
  const s21 = parseFloat(ind.sma21 || ind.sma20)
  const s50 = parseFloat(ind.sma50)
  const s200 = parseFloat(ind.sma200)
  const curr = currentPrice || s21
  
  if (!s21 || !s50 || !s200) return { status: 'Brak danych', color: '#8b949e', diff: '' }
  
  // Silny BULL: cena > SMA21 > SMA50 > SMA200
  if (curr > s21 && s21 > s50 && s50 > s200) {
    const d21 = ((curr - s21) / s21 * 100).toFixed(1)
    return { status: '🐂 BULL', color: '#7ee787', diff: `c>S21>+${d21}%` }
  }
  // Silny BEAR: cena < SMA21 < SMA50 < SMA200
  if (curr < s21 && s21 < s50 && s50 < s200) {
    const d21 = ((curr - s21) / s21 * 100).toFixed(1)
    return { status: '🐻 BEAR', color: '#f85149', diff: `c<S21>${d21}%` }
  }
  // Golden Cross: SMA50 > SMA200
  if (s50 > s200) {
    const pct = ((s50 - s200) / s200 * 100).toFixed(1)
    return { status: '✨ Golden', color: '#7ee787', diff: `S50>S200:+${pct}%` }
  }
  // Death Cross: SMA50 < SMA200
  if (s50 < s200) {
    const pct = ((s200 - s50) / s50 * 100).toFixed(1)
    return { status: '💀 Death', color: '#f85149', diff: `S50<S200:+${pct}%` }
  }
  return { status: '→ Kontynuacja', color: '#8b949e', diff: '' }
}

// Format time ago
function timeAgo(timestamp) {
  if (!timestamp) return ''
  const seconds = Math.floor((Date.now() - timestamp) / 1000)
  if (seconds < 60) return 'now'
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm'
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h'
  return Math.floor(seconds / 86400) + 'd'
}

async function fetchAPI(path) {
  try {
    const res = await fetch(API() + path)
    return res.json()
  } catch (e) {
    console.error('API error:', e)
    return {}
  }
}

export function App() {
  // WARIANT B (TERMINAL): 'rynek' = ekran startowy (lista struktur + panel).
  // Pozostale sekcje sa pod szyna — przeniesione, nie usuniete (SPEC §1/§7.1).
  const [view, setViewState] = useState(readHashView)
  // jedno wejście do nawigacji: normalizuje klucz (stare #dziennik -> obserwacje)
  // i synchronizuje URL, żeby deep-link nie rozjeżdżał się z ekranem.
  const setView = (id) => {
    const next = normalizeView(id)
    setViewState(next)
    try {
      if (window.location.hash !== '#' + next) window.history.replaceState(null, '', '#' + next)
    } catch { /* hash tylko dla deep-linku — brak wsparcia przeglądarki nie psuje UI */ }
  }
  const [q, setQ] = useState('')                 // wyszukiwarka w pasku gornym
  const [feedToken, setFeedToken] = useState('') // filtr listy struktur po tokenie
  const [selectedObs, setSelectedObs] = useState(null) // zaznaczony wiersz -> prawy panel
  const [scoringConfig, setScoringConfig] = useState(DEFAULT_SCORING_CONFIG)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState('Click START')
  const [progressStep, setProgressStep] = useState('') // Co aktualnie się ładuje
  const [tokens, setTokens] = useState([])
  const [dbTokens, setDbTokens] = useState([]) // Pełne tokeny z bazy
  const [sortBy, setSortBy] = useState('dataCount') // dataCount | symbol | sourcesCount | lastUpdate | change24h | vol24h
  const [sortAsc, setSortAsc] = useState(false) // asc/desc
  const [lastDbUpdate, setLastDbUpdate] = useState(null) // Kiedy ostatnio load z database
  const [refreshKey, setRefreshKey] = useState(0) // Do odświeżania MarketDashboard
  const [lastScreenerUpdate, setLastScreenerUpdate] = useState(null)
  const [kronosPredictionsAgeMin, setKronosPredictionsAgeMin] = useState(null)
  const [wsStatus, setWsStatus] = useState('N/A')
  const [obsCounts, setObsCounts] = useState({ all: 0, nowe: 0, skomentowane: 0, do_rozliczenia: 0 })
  // SPIECIE (t_e71e552f): liczba obserwacji per token -> kolumna `obs` w tabeli RYNEK
  const [obsByToken, setObsByToken] = useState({})
  // Macro NIE na pierwszym ekranie (decyzja PM 25.11): PRZEPLYW / ZDROWIE schowane
  const [macroTab, setMacroTab] = useState(null)   // null | 'przeplyw' | 'zdrowie'
  const [dbAgeMin, setDbAgeMin] = useState(null)      // wiek świec w bazie (min) — null => N/A
  const [engineAgeMin, setEngineAgeMin] = useState(null) // wiek najnowszej obserwacji (min) — null => N/A
  const obsRef = useRef(null)
  const [updateProgress, setUpdateProgress] = useState(null) // { progress, total, updated, running, lastRun }
  const [hlMarkets, setHlMarkets] = useState([]) // Hyperliquid markets
  const [delistedSet, setDelistedSet] = useState(new Set()) // Set of delisted symbols from HL API (v3.20)
  const [delistedTotal, setDelistedTotal] = useState(0) // Total delisted on HL (v3.20)
  const [metricsSummary, setMetricsSummary] = useState(null) // v3.21: per-source VOL averages from /metrics-bulk
  const [filter, setFilter] = useState('valid') // 'all' | 'hl' | 'binance' | 'active' | 'valid' // 'valid' = hasData + metrics + technicals
  // Obserwacje = jeden widok, dwie zakladki (dawne „obserwacje" + „dziennik" — decyzja PM 30.11.2026)
  const [obsTab, setObsTab] = useState('obserwacje') // 'obserwacje' | 'decyzje'
  // Filtr tabeli tokenów ustawiany z widoku SILNIKI (przycisk „pokaż w tabeli tokenów").
  // null = brak filtra; { label, set:Set<SYMBOL> } = pokaż tylko te tokeny.
  const [signalFilter, setSignalFilter] = useState(null)
  // ── WARSTWY DECYZYJNE (karta UI 2/2, 30.11.2026) ─────────────────────────
  // Trzy JEDNE batche: plany (716 wierszy), BB (sygnały), sektory (/money-flow).
  // Tabela tokenów i Pulpit czytają z nich — zero zapytań per token.
  const [planLayer, setPlanLayer] = useState({ plans: [], regime: null, breadth: null, generated_at: null, ok: false })
  const [bbLayer, setBbLayer] = useState({ signals: [], ok: false })
  // TRIAGE (karta t_878218c4): selektor przez /api/v1/triage — jedno zapytanie na aplikację
  const [triageLayer, setTriageLayer] = useState({ candidates: [], last_run: null, summary: null, ok: false })
  const [sectorsLayer, setSectorsLayer] = useState({ categories: {}, unassigned: 0, ok: false })
  // ROTACJA (karta t_96304170): sekcja SEKTORY na Pulpicie = wykres słupkowy.
  // Źródło WYŁĄCZNIE /api/v1/rotation — UI nie liczy flow_z (zakaz z karty).
  const [rotationLayer, setRotationLayer] = useState({ sectors: [], summary: null, built_at: null, ok: false })
  // POZIOMY (karta t_9d29ffc9): warstwa OPISOWA z /api/v1/levels (D/W/M/Q/Y + pivoty).
  // Zero wpływu na score/tier — kolumna POZIOMY czyta tylko ten batch.
  const [levelsLayer, setLevelsLayer] = useState({ byToken: {}, pivots: {}, as_of: null, pivot_summary: null, ok: false })
  // POZYCJE PAPER (karta t_b0192fc2): klocek POZYCJE na Pulpicie.
  // Źródła: /api/paper/positions?status=all + /api/v1/paper/stats (backendu nie ruszamy).
  const [paperLayer, setPaperLayer] = useState({ rows: [], stats: null, ok: false })
  // SETUPY OBSERWATORA (karta t_7dc24560): ranking TOP 10/20 ze wszystkich
  // silników + TOP 2-3 per silnik. Ranking liczy backend (score_final →
  // score_q, stan CZEKA) — UI tylko tnie listę i formatuje.
  const [setupsLayer, setSetupsLayer] = useState({ top: [], by_engine: {}, counts: null, freshness: null, ok: false })
  // Filtry tabeli tokenów — po stronie klienta, bez przeładowania strony
  const [tableFilters, setTableFilters] = useState({ sector: '', actionable: false, t2: false, bb: false })
  const statusCheckRef = useRef(null) // For canceling handleUpdate checkStatus chain

  // Nasłuchuj zdarzenia statusu z komponentów
  useEffect(() => {
    const handler = (e) => {
      if (e.detail?.status) {
        setStatus(e.detail.status)
      }
    }
    window.addEventListener('screener-status', handler)
    return () => window.removeEventListener('screener-status', handler)
  }, [])

  // Deep-link: #dziennik -> #obserwacje, #baza -> #model (stare zakładki).
  // Kanonizujemy hash przy wejściu i przy każdej zmianie w URL.
  useEffect(() => {
    const onHash = () => {
      const next = readHashView()
      setViewState(next)
      try {
        if (window.location.hash !== '#' + next) window.history.replaceState(null, '', '#' + next)
      } catch { /* ignore */ }
    }
    onHash()
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    const pollUpdateStatus = async () => {
      try {
        const res = await fetch(API() + '/update-all-status')
        if (res.ok) {
          const s = await res.json()
          setUpdateProgress(s)
        }
      } catch {}
    }
    pollUpdateStatus()
    const interval = setInterval(pollUpdateStatus, 30000)
    return () => clearInterval(interval)
  }, [])

  // Poll cron status (WS) co 5 min
  useEffect(() => {
    const pollKronos = async () => {
      try {
        const res = await fetch(API() + '/cron-status')
        if (res.ok) {
          const data = await res.json()
          if (data.ws !== undefined) setWsStatus(data.ws.connected ? 'ON' : 'OFF')
        }
      } catch {}
    }
    pollKronos()
    const iv = setInterval(pollKronos, 300000)
    return () => clearInterval(iv)
  }, [])

  // Poll liczników OBSERWACJI + świeżości danych (do paska statusu) — z API, nie z pamięci
  useEffect(() => {
    const maxLastUpdate = (obj) => {
      let mx = 0
      const walk = (o) => {
        if (!o || typeof o !== 'object') return
        for (const [k, v] of Object.entries(o)) {
          if (k === 'lastUpdate' && typeof v === 'number' && isFinite(v)) { if (v > mx) mx = v; continue }
          walk(v)
        }
      }
      walk(obj)
      return mx
    }
    const pollObs = async () => {
      try {
        // same-origin przez nginx (:3000/* -> :54450) — bez CORS
        const res = await fetch('/api/observations/counts')
        if (res.ok) setObsCounts(await res.json())
      } catch {}
      try {
        const r = await fetch('/api/market/obs-counts')
        if (r.ok) { const d = await r.json(); if (d && d.counts) setObsByToken(d.counts) }
      } catch {}
      // DB: świeżość świec w bazie (dla BTC)
      try {
        const r = await fetch('/sources/BTC')
        if (r.ok) {
          const d = await r.json()
          const mx = maxLastUpdate(d)
          if (mx) setDbAgeMin(Math.max(0, Math.round((Date.now() - mx) / 60000)))
        }
      } catch {}
      // SCREENER: kiedy ostatnio silnik zobaczył świeże dane (wiek najnowszej obserwacji)
      try {
        const r = await fetch('/api/observations?limit=1')
        if (r.ok) {
          const d = await r.json()
          const row = d?.rows?.[0]
          if (row?.ts) {
            const ts = row.ts > 1e12 ? row.ts : row.ts * 1000
            setEngineAgeMin(Math.max(0, Math.round((Date.now() - ts) / 60000)))
          }
        }
      } catch {}
    }
    pollObs()
    const iv = setInterval(pollObs, 60000)
    return () => clearInterval(iv)
  }, [])

  // Nasłuchuj zdarzenia analyzeToken z ScreenerTable
  useEffect(() => {
    const handler = async (e) => {
      const { symbol, metrics, technicals, oi, indicators } = e.detail
      const API_URL = window.location.origin?.replace(':3000',':54450') || `${API_BACKEND}`

      // [DISABLED] Predict temporarily disabled - Kronos not on VPS
      // let prediction = {}

      // Pobierz full indicators dla wszystkich TF
      let fullInd = {}
      try {
        const indRes = await fetch(API_URL + '/indicators/' + symbol + '?timeframe=1h')
        if (indRes.ok) fullInd = await indRes.json()
      } catch (err) {}

      // Sformatuj wiadomość - wszystkie dane, ja odpowiadam wnioskami
      const analysisRequest = `📊 ANALIZA ${symbol}\n\n` +
        `💰 CENA\n` +
        `- Cena: $${metrics?.spot?.currentPrice}\n` +
        `- 24h: ${metrics?.spot?.change24h}%\n\n` +
        `📊 VOLUMEN\n` +
        `- Spot: $${(metrics?.spot?.vol24h/1e6).toFixed(1)}M (${metrics?.spot?.volRatio}x vs 1Y)\n` +
        `- Perp: $${(metrics?.perp?.vol24h/1e6).toFixed(1)}M\n` +
        `📊 OI: ${oi?.oi?.toLocaleString()} (1D: ${oi?.oi1d}%, 7D: ${oi?.oi30d}%)\n` +
        `🎯 TECHNICALS: ${technicals?.score}\n\n` +
        `=== WSKAŹNIKI (1h) ===\n` +
        `ADX: ${fullInd.adx} | +DI: ${fullInd.pdi} | -DI: ${fullInd.mdi}\n` +
        `RSI: ${fullInd.rsi}\n` +
        `SMA21/50/200: ${fullInd.sma21}/${fullInd.sma50}/${fullInd.sma200}\n` +
        `VWAP: ${fullInd.vwap} | ATR: ${fullInd.atr}\n` +
        `BB: ${fullInd.bbUpper}/${fullInd.bbLower}\n` +
        `OBV: ${fullInd.obv} (${fullInd.obvDivergence})\n` +
        `ADL: ${fullInd.adl} | Force: ${fullInd.forceIndex}\n\n` +
        `=== KRONOS ===\n` +
        `Kierunek: ${prediction?.predictions?.[0]?.direction || 'brak'}\n` +
        `Confidence: ${prediction?.predictions?.[0]?.confidence || 'brak'}\n` +
        `Target: ${prediction?.predictions?.[0]?.target || 'brak'}\n\n` +
        `Przeanalizuj te dane i daj wnioski tradingowe w naturalnym języku.`

      // Wklej do schowka
      navigator.clipboard.writeText(analysisRequest)
      alert(`📋 Skopiowano analizę ${symbol}! Wklej i wyślij.`)
    }
    window.addEventListener('analyzeToken', handler)
    return () => window.removeEventListener('analyzeToken', handler)
  }, [])

  // Funkcja sortowania dla DatabaseTable
  const handleDbSort = (column) => {
    if (sortBy === column) {
      setSortAsc(!sortAsc)
    } else {
      setSortBy(column)
      setSortAsc(false)
    }
  }

  // Funkcja sortowania dla ScreenerTable
  const handleScreenerSort = (column) => {
    if (sortBy === column) {
      setSortAsc(!sortAsc)
    } else {
      setSortBy(column)
      setSortAsc(false)
    }
  }

  // START - ładuje z serwera
  async function handleStart() {
    setLoading(true)
    loadLayers() // odswiez plany / BB / sektory razem z tokenami (3 requesty)
    setStatus('📊 Loading tokens from database...')
    setProgressStep('Fetching sources...')

    try {
      const sources = await fetchAPI('/sources')

      if (!sources || Object.keys(sources).length === 0) {
        setStatus('No data. Click UPDATE.')
        setTokens([])
        setLoading(false)
        return
      }

      const tokenList = Object.entries(sources).map(([symbol, data]) => {
        const sourcesList = data.sources || {}

        // Sum all records from ALL sources (not just binance)
        let totalRecords = 0
        let timeframes = []
        let allSources = []

        // Iterate through all sources (binance, bybit, gate, etc.)
        for (const [sourceName, sourceData] of Object.entries(sourcesList)) {
          // Spot data
          if (sourceData?.spot) {
            allSources.push(sourceName)
            for (const [tf, info] of Object.entries(sourceData.spot)) {
              if (info?.records) {
                totalRecords += info.records
                if (!timeframes.includes(tf)) timeframes.push(tf)
              }
            }
          }
          // Perpetuals data (perp: { "15m": { records, lastUpdate }, "1h": ... } - brak dodatkowej warstwy nazwy!)
          if (sourceData?.perp) {
            const perpSourceName = `${sourceName}_perp`
            if (!allSources.includes(perpSourceName)) allSources.push(perpSourceName)
            for (const [tf, info] of Object.entries(sourceData.perp)) {
              if (info?.records) {
                totalRecords += info.records
                if (!timeframes.includes(tf)) timeframes.push(tf)
              }
            }
          }
        }

        // Get available data types
        const spotSources = allSources.join(', ')
        const perpSources = sourcesList.perp ? Object.keys(sourcesList.perp).join(', ') : ''

        // Get latest lastUpdate from ALL sources
        let lastUpdate = data.lastUpdate || 0
        for (const [sourceName, sourceData] of Object.entries(sourcesList)) {
          if (sourceData?.spot) {
            for (const [tf, info] of Object.entries(sourceData.spot)) {
              if (info?.lastUpdate && info.lastUpdate > lastUpdate) {
                lastUpdate = info.lastUpdate
              }
            }
          }
          if (sourceData?.perp) {
            for (const [perpName, perpData] of Object.entries(sourceData.perp)) {
              for (const [tf, info] of Object.entries(perpData)) {
                if (info?.lastUpdate && info.lastUpdate > lastUpdate) {
                  lastUpdate = info.lastUpdate
                }
              }
            }
          }
        }

        return {
          symbol,
          sources: allSources,
          spotSources,
          perpSources,
          timeframes,
          totalRecords,
          lastUpdate,
          hasData: totalRecords > 0,
        }
      })

      // Sort by records (descending)
      tokenList.sort((a, b) => b.totalRecords - a.totalRecords)

      // Fetch volume metrics in BATCHES of 10 (no limit!)
      setProgressStep('Loading metrics...')
      const BATCH_SIZE = 10
      const hasDataTokens = tokenList.filter(t => t.hasData)
      setStatus('⚙️ Processing ' + hasDataTokens.length + ' tokens...')

      // USE /metrics-bulk (ONE API call for ALL tokens!)
      setProgressStep('📊 Loading metrics (server)...')
      let allMetrics = {}
      try {
        const metricsRes = await fetchAPI('/metrics-bulk', 30000)  // 30s timeout
        if (metricsRes) {
          // v3.21: response shape changed to { tokens, summary } for DatabaseSummary VOL row
          if (metricsRes.tokens && typeof metricsRes.tokens === 'object') {
            allMetrics = metricsRes.tokens
            setMetricsSummary(metricsRes.summary || null)
          } else {
            // Backward-compat: legacy flat shape
            allMetrics = metricsRes
          }
          setStatus('✅ Loaded metrics for ' + Object.keys(allMetrics).length + ' tokens')
        }
      } catch (e) {
        console.error('metrics-bulk error:', e)
      }

      // Assign metrics to tokens
      const tokensWithMetrics = tokenList.map(t => ({
        ...t,
        metrics: allMetrics[t.symbol] || null
      }))

      // Update display (ALL at once) - setTokens called after OI/OB/funding merge below

      // Wczytaj OI z bazy (bez internetu)
      // perf 30.11.2026: /api/v1/oi/summary zamiast starego endpointu OI (95,8 MB → ~23 KB). Odpowiedź to
      // tablica `tokens[]`; mapujemy ją na obiekt po symbolu, żeby reszta kodu
      // (`row.oi.pctFromAvg`) działała bez zmian.
      setProgressStep('Loading OI from database...')
      let oiAllData = {}
      try {
        const oiRes = await fetch(API() + '/api/v1/oi/summary')
        if (oiRes.ok) {
          const oiJson = await oiRes.json()
          const oiRows = Array.isArray(oiJson?.tokens) ? oiJson.tokens : []
          for (const row of oiRows) {
            if (row && row.token) oiAllData[row.token] = row
          }
        }
      } catch (e) {}

      // Wczytaj OB imbalance z bazy
      let obAllData = {}
      try {
        const obTasks = hasDataTokens.slice(0, 150).map(async (t) => {
          try {
            // Normalize k-token symbols to UPPERCASE for API
            const obSymbol = t.symbol.startsWith('k') && t.symbol.length > 1 ? t.symbol.toUpperCase() : t.symbol
            const res = await fetch(API() + '/ob/' + obSymbol)
            if (res.ok) {
              const data = await res.json()
              return [t.symbol, data.current]
            }
          } catch {}
          return [t.symbol, null]
        })
        const obResults = await Promise.all(obTasks)
        for (const [sym, data] of obResults) {
          if (data) obAllData[sym] = data
        }
      } catch (e) {}

      // Dodaj OI i OB do tokenów
      for (const t of tokensWithMetrics) {
        t.oi = oiAllData[t.symbol] || null
        t.ob = obAllData[t.symbol] || null
      }

      // Wczytaj Funding Rates z HL (NOWY ENDPOINT - FIX)
      let fundingData = {}
      try {
        const fundRes = await fetch(API() + '/hl-funding')
        if (fundRes.ok) {
          const HLdata = await fundRes.json()
          for (const [sym, rate] of Object.entries(HLdata)) {
            if (rate != null) fundingData[sym] = rate
          }
        }
      } catch (e) {}

      // Dodaj funding do tokenów
      for (const t of tokensWithMetrics) {
        t.funding = fundingData[t.symbol] || null
      }

      // v3.20: Filtruj delistowane tokeny z głównej tabeli Screenera
      // (delistedSet jest async - może być jeszcze pusty w pierwszym renderze,
      //  wtedy pokazujemy wszystko; po załadowaniu /delisted filter zadziała przy następnym handleStart)
      const visibleTokens = delistedSet.size > 0
        ? tokensWithMetrics.filter(t => !delistedSet.has(t.symbol))
        : tokensWithMetrics
      const filteredCount = tokensWithMetrics.length - visibleTokens.length

      setTokens(visibleTokens)
      setLastScreenerUpdate(new Date().toLocaleString())
      console.log('[DEBUG] tokenList:', tokenList.length, '| hasDataTokens:', hasDataTokens.length, '| tokensWithMetrics:', tokensWithMetrics.length, '| visible:', visibleTokens.length, '| delisted filtered:', filteredCount)
      const filterMsg = filteredCount > 0 ? ` (${filteredCount} delisted ukrytych)` : ''
      setStatus(`✅ Tabela załadowana: ${visibleTokens.length} tokenów${filterMsg}`)
      setRefreshKey(k => k + 1) // Odśwież dashboard

    // Po fetch metrics, pobierz pełne dane dla DatabaseTable
    // REUSE sources zamiast drugi raz fetchować /sources
    setProgressStep('Loading database...')

    // Fetch Kronos predictions (do flagi hasKronos w DatabaseSummary)
    let kronosPredictions = {}
    try {
      const kronosRes = await fetchAPI('/kronos-predictions')
      if (kronosRes?.predictions) kronosPredictions = kronosRes.predictions
      if (kronosRes?.data_as_of_max) {
        const raw = String(kronosRes.data_as_of_max)
        const t = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw + 'Z').getTime()
        if (Number.isFinite(t)) setKronosPredictionsAgeMin(Math.max(0, Math.round((Date.now() - t) / 60000)))
      }
    } catch (e) {}

    const allDbTokens = Object.entries(sources).map(([symbol, data]) => {
      const sourcesList = data.sources || {}
      const allSources = []
      const perpExchanges = [] // v3.21: list of exchanges with PERP data
      const spotExchanges = [] // v3.21: list of exchanges with SPOT data
      let totalRecords = 0
      let timeframes = []
      let lastUpdate = 0
      for (const [sourceName, sourceData] of Object.entries(sourcesList)) {
        if (!allSources.includes(sourceName)) allSources.push(sourceName)
        // v3.21: track perp/spot exchanges separately for DatabaseSummary
        if (sourceData?.perp && Object.keys(sourceData.perp).length > 0) {
          if (!perpExchanges.includes(sourceName)) perpExchanges.push(sourceName)
        }
        if (sourceData?.spot && Object.keys(sourceData.spot).length > 0) {
          if (!spotExchanges.includes(sourceName)) spotExchanges.push(sourceName)
        }
        for (const [type, typeData] of Object.entries(sourceData)) {
          for (const [tf, info] of Object.entries(typeData)) {
            if (info?.records) {
              totalRecords += info.records
              if (!timeframes.includes(tf)) timeframes.push(tf)
              if (info.lastUpdate > lastUpdate) lastUpdate = info.lastUpdate
            }
          }
        }
      }

      // Pobierz volume z metrics (reuse z bulk load)
      const m = allMetrics[symbol]
      const lastPerpVol = m?.perp?.vol24h ?? null
      const lastSpotVol = m?.spot?.vol24h ?? null

      // Sprawdź czy symbol ma predykcję Kronos
      const hasKronos = kronosPredictions[symbol] != null

      return {
        symbol,
        sources: allSources,
        perpExchanges, // v3.21: e.g. ['binance_perp', 'bybit', 'hyperliquid']
        spotExchanges, // v3.21: e.g. ['binance'] or ['binance', 'hyperliquid']
        hlHasPerp: perpExchanges.includes('hyperliquid'),
        hlHasSpot: spotExchanges.includes('hyperliquid'),
        binPerp: perpExchanges.includes('binance_perp'),
        bybitPerp: perpExchanges.includes('bybit'),
        okxPerp: perpExchanges.includes('okx'),       // v3.21: OKX column
        bitgetPerp: perpExchanges.includes('bitget'), // v3.21: BITGET column
        binSpot: spotExchanges.includes('binance'),
        timeframes,
        totalRecords,
        lastUpdate,
        hasData: totalRecords > 0,
        hasKronos,
        lastPerpVol,
        lastSpotVol,
      }
    })
    setDbTokens(allDbTokens)
    setLastDbUpdate(new Date().toLocaleString())
    setProgressStep('')
    } catch (e) {
      setStatus('Error: ' + e.message)
      setProgressStep('')
    }

    setLoading(false)
  }

  // Load HL markets
  useEffect(() => {
    fetchAPI('/hl-markets').then(data => {
      if (data && data.markets) {
        setHlMarkets(data.markets)
      }
    })
  }, [])

  // Load delisted tokens from HL API (v3.20 - for filtering + DatabaseSummary)
  useEffect(() => {
    fetchAPI('/delisted').then(data => {
      if (data && Array.isArray(data.tokens)) {
        setDelistedSet(new Set(data.tokens))
        setDelistedTotal(data.count || data.tokens.length)
      }
    }).catch(e => console.error('Failed to load delisted:', e))
  }, [])

  // Ładowanie warstw decyzyjnych (plany / BB / sektory / triage / pozycje) — 6 requestów na całą aplikację
  async function loadLayers() {
    const [pl, bb, sec, rot, tr, lv, pp, st] = await Promise.all([fetchPlans(), fetchBB(), fetchSectors(), fetchRotation(), fetchTriage(), fetchLevels(), fetchPaper(), fetchSetups()])
    if (pl.ok) setPlanLayer(pl)
    if (bb.ok) setBbLayer(bb)
    if (sec.ok) setSectorsLayer(sec)
    if (rot.ok) setRotationLayer(rot)
    if (tr.ok) setTriageLayer(tr)
    if (lv.ok) setLevelsLayer(lv)
    if (pp.ok) setPaperLayer(pp)
    if (st.ok) setSetupsLayer(st)
    return { pl, bb, sec, rot, tr, lv, pp, st }
  }

  // POZYCJE PAPER: świeżość co 60 s (otwarte zmieniają się w ciągu dnia —
  // PnL i dystans do TP1 liczy się z ceny teraz, więc klocek nie może zamarznąć).
  useEffect(() => {
    const iv = setInterval(() => { fetchPaper().then(d => { if (d.ok) setPaperLayer(d) }) }, 60000)
    return () => clearInterval(iv)
  }, [])

  // SETUPY OBSERWATORA: odświeżanie co 45 s (karta t_4591b29c — wcześniej 120 s).
  // Endpoint jest lekki (jeden SELECT na observations + jedno na paper_orders),
  // więc 45 s daje świeży stan przeglądu PM bez obciążania bazy analitycznej.
  // Event `hl:setups-refresh` (np. po „Akceptuję” w Decyzjach) odświeża listę
  // NATYCHMIAST — wiersz TOP przechodzi na UZBROJONE bez czekania na poll.
  useEffect(() => {
    const refresh = () => { fetchSetups().then(d => { if (d.ok) setSetupsLayer(d) }) }
    const iv = setInterval(refresh, 45000)
    window.addEventListener('hl:setups-refresh', refresh)
    return () => { clearInterval(iv); window.removeEventListener('hl:setups-refresh', refresh) }
  }, [])

  // Automatyczne załadowanie tabeli tokenów przy starcie (bez klikania CRYPTO START)
  useEffect(() => {
    loadLayers()
    handleStart()
  }, [])

  // Cleanup: cancel pending status checks on unmount
  useEffect(() => {
    return () => {
      if (statusCheckRef.current) {
        clearTimeout(statusCheckRef.current)
        statusCheckRef.current = null
      }
    }
  }, [])

  // UPDATE jeden token
  async function updateSingleToken(symbol) {
    setStatus(`Updating ${symbol}...`)

    try {
      const res = await fetch(API() + '/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, source: 'all' })
      })

      if (res.ok) {
        const result = await res.json()
        setStatus(`Updated ${symbol}: +${result.newAdded} new`)
        handleStart()
      } else {
        setStatus(`Error updating ${symbol}`)
      }
    } catch (e) {
      setStatus(`Error: ${e.message}`)
    }
  }



  async function handleUpdate() {
    setLoading(true)
    setStatus('🔄 UPDATE ALL: Uruchamiam worker na serwerze...')

    try {
      // Użyj workera na serwerze - działa w tle!
      const res = await fetch(API() + '/update-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      })

      if (res.ok) {
        const result = await res.json()
        setStatus(result.message || 'Worker started!')
        setLastDbUpdate(new Date().toLocaleString())

        // Sprawdź status co 5 sekund (z cancel mechanism)
        const checkStatus = async () => {
          try {
            const statusRes = await fetch(API() + '/update-all-status')
            if (statusRes.ok) {
              const s = await statusRes.json()
              setUpdateProgress(s)
              if (s.running) {
                setStatus(`🔄 UPDATE: ${s.progress}/${s.total} tokenów | HL: ${s.updated || 0} zaktualizowanych`)
                if (statusCheckRef.current) clearTimeout(statusCheckRef.current)
                statusCheckRef.current = setTimeout(checkStatus, 5000)
              } else {
                const lastRun = s.lastRun ? new Date(s.lastRun).toLocaleTimeString() : 'N/A'
                setStatus(`✅ UPDATE ALL: ${s.updated || 0} tokenów | Ostatni: ${lastRun}`)
                setLastScreenerUpdate(lastRun)
                setLoading(false)
                statusCheckRef.current = null
              }
            }
          } catch (e) {}
        }

        if (statusCheckRef.current) clearTimeout(statusCheckRef.current)
        statusCheckRef.current = setTimeout(checkStatus, 3000)
      } else {
        setStatus('Worker error - falling back to local update')
        // Fallback: stara metoda
        const sources = await fetchAPI('/sources')
        const allSymbols = Object.keys(sources).filter(s => !s.includes(' ') && s.length <= 10)

        const updateOne = async (symbol) => {
          try {
            const res = await fetch(API() + '/update', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ symbol, source: 'all' })
            })
            if (res.ok) {
              const result = await res.json()
              return Object.values(result.sources || {}).some(s => s.new > 0) ? 1 : 0
            }
          } catch (e) {}
          return 0
        }

        const BATCH = 10
        let updated = 0
        for (let i = 0; i < allSymbols.length; i += BATCH) {
          const batch = allSymbols.slice(i, i + BATCH)
          const results = await Promise.all(batch.map(updateOne))
          updated += results.reduce((a, b) => a + b, 0)
          const current = Math.min(i + BATCH, allSymbols.length)
          setStatus(`🔄 UPDATE: ${current}/${allSymbols.length} tokenów | HL: ${updated} zaktualizowanych | Źródło: ${batch[0]}...`)
        }

        setLastDbUpdate(new Date().toLocaleString())
        setStatus(`UPDATE ALL done! Updated: ${updated}`)
        setLoading(false)
      }

    } catch (e) {
      setStatus('Error: ' + e.message)
      setLoading(false)
    }
  }

  // SPIECIE (t_e71e552f): klik w kolumne `obs` w tabeli RYNEK -> widok OBSERWACJE
  // z filtrem na TEN token (bez duplikatu tabeli, bez przelaczania calej strony).
  function handleObsClick(symbol) {
    if (!symbol) return
    openObservationsForToken(symbol)
  }

  // M Cap - sortuj po market cap (symulacja - w realnej wersji z API)
  function handleMCap() {
    setSortBy('dataCount')
    setTokens([...tokens].sort((a, b) => b.dataCount - a.dataCount))
    setStatus('Sorted by Market Cap')
  }

  // Auto-load removed - user clicks START manually

  // ── NAWIGACJA (decyzja PM 30.11.2026): JEDNA lista, 6 pozycji ────────────
  // Pulpit · Tabela tokenów · Obserwacje · Makro · Silniki · Model.
  // Podzial na dwie grupy („DANE") usuniety. „dziennik" scalony z Obserwacjami
  // (zakladka „Decyzje" w srodku), „Baza (DB)" przeniesiona do Model.
  const NAV = [
    { id: 'rynek', label: 'Pulpit / Terminal', title: 'ekran startowy: STAN + lista struktur + panel kontekstu' },
    { id: 'tokeny', label: 'Tabela tokenów', title: 'RYNEK — pełna tabela tokenów (mapa szukania)' },
    { id: 'obserwacje', label: 'Dziennik', title: 'Dziennik: SALDO + POZYCJE + STATYSTYKI nad listą obserwacji (zakładka Decyzje w środku)' },
    { id: 'makro', label: 'Makro', title: 'OI, kapitalizacja, sesje, Money Flow, GEX' },
    { id: 'silniki', label: 'Silniki', title: 'zdrowie silników, MD5, luki danych, liczniki sygnałów' },
    { id: 'model', label: 'Model', title: 'scoring, wersje reguł i baza (DB)' },
  ]

  function runSearch() {
    const t = (q || '').trim().toUpperCase()
    setFeedToken(t)
    setView('rynek')
  }

  // pelny widok obserwacji na tokenie (R2 zrobi z tego drawer)
  function openObservationsForToken(token) {
    setObsTab('obserwacje')
    setView('obserwacje')
    setTimeout(() => {
      if (token) obsRef.current?.focusToken(token)
      else obsRef.current?.focusSection()
    }, 150)
  }

  // SILNIKI -> „pokaż w tabeli tokenów" (decyzja PM 30.11.2026):
  // tabele sygnałów zniknęły z widoku Silniki; tu ustawiamy filtr na tokeny
  // z danym sygnałem i przełączamy na JEDYNĄ tabelę tokenów.
  function handleShowInTable(payload) {
    const symbols = (payload?.symbols || []).map(normSymbol).filter(Boolean)
    setSignalFilter(symbols.length ? { label: payload?.label || 'sygnały silników', set: new Set(symbols) } : null)
    setView('tokeny')
  }

  // 📄 RAPORT (dawniej przycisk w nagłówku) — przeniesiony do widoku SILNIKI.
  // Logika bez zmian: POST /generate-report + polling /report-status.
  async function handleGenerateReport() {
    const api = window.location.origin?.replace(':3000', ':54450') || `${API_BACKEND}`
    if (!confirm('Generuję raport z tokenami HL na serwerze. Będzie dostępny w {REPO}/reports/ Zgadzasz się?')) return
    setStatus('📄 Raport: Uruchamianie workera...')
    const res = await fetch(api + '/generate-report', { method: 'POST' }).then(r => r.json()).catch(() => ({}))
    if (!res.jobId) { alert('Błąd: ' + (res.error || 'brak jobId')); return }
    setStatus(`📄 Raport: ${res.jobId} | 0/${res.total || 0}`)
    const checkStatus = async () => {
      const st = await fetch(api + '/report-status').then(r => r.json()).catch(() => ({ status: 'error' }))
      if (st.status === 'pending' || st.status === 'running') {
        setStatus(`📄 Raport: ${st.current}/${st.total} | ${st.currentToken || ''}`)
        setTimeout(checkStatus, 2000)
      } else if (st.status === 'done') {
        setStatus(`📄 Raport: GOTOWY — ${st.filename}`)
        alert('Raport wygenerowany: ' + st.filename + '\nZapisany na serwerze w {REPO}/reports/')
      } else {
        alert('Błąd raportu: ' + st.status)
      }
    }
    checkStatus()
  }

  // ── TABELA TOKENOW: filtr ustawiony z widoku SILNIKI ─────────────────────
  // Filtr działa na propie `tokens` (ScreenerTable bez zmian); HIP-3 „xyz:XXX"
  // porównujemy bez prefiksu, żeby sygnał z silnika trafiał w wiersz tabeli.
  // ── WZBOGACENIE WIERSZY (jedno miejsce, bez zapytań per token) ───────────
  const planByToken = useMemo(() => bestPlanByToken(planLayer.plans), [planLayer])
  const bbByToken = useMemo(() => latestConfirmedBB(bbLayer.signals), [bbLayer])
  const sectorMap = useMemo(() => sectorByToken(sectorsLayer.categories), [sectorsLayer])
  const triageByTokenMap = useMemo(() => triageByToken(triageLayer.candidates), [triageLayer])
  // POZIOMY (karta t_9d29ffc9) — warstwa opisowa, czytana wyłącznie do kolumny POZIOMY
  const levelsByTokenMap = useMemo(() => levelsByToken(levelsLayer.byToken), [levelsLayer])
  const sectorOptions = useMemo(
    () => Object.entries(sectorsLayer.categories || {}).map(([key, cat]) => ({ key, label: cat?.label || key })),
    [sectorsLayer]
  )

  const enrichedTokens = useMemo(() => tokens.map(t => {
    const key = normSymbol(t.symbol)
    const price = t.metrics?.hl?.currentPrice
      ?? t.metrics?.spot?.currentPrice
      ?? t.metrics?.perp?.currentPrice
      ?? t.oi?.price
      ?? null
    const plan = planByToken[key] || planByToken[t.symbol] || null
    const bb = bbByToken[key] || bbByToken[t.symbol] || null
    // TRIAGE (karta t_878218c4): kolumna TRIAGE czyta selektor z /api/v1/triage.
    // Token ma kandydatów z kilku TF — mapowanie bierze najwyższy tier (T2 > T1 > …).
    const triageCand = triageByTokenMap[key] || triageByTokenMap[t.symbol] || null
    // POZIOMY: D/W/M/Q/Y (pos_in_range) + pivoty 3h/1d — TYLKO do wyswietlenia.
    const lvEntry = levelsByTokenMap[key] || levelsByTokenMap[t.symbol] || null
    return {
      ...t,
      sector: sectorMap[key] || sectorMap[t.symbol] || null,
      sectorLabel: sectorMap[key] ? (sectorsLayer.categories[sectorMap[key]]?.label || sectorMap[key]) : null,
      price,
      fundingRate: t.funding ?? null,
      plan,
      bb,
      levels: lvEntry
        ? { ...lvEntry, pivots: levelsLayer.pivots?.[key] || levelsLayer.pivots?.[t.symbol] || null }
        : (t.levels ?? null),
      triage: triageCand
        ? {
            tier: triageCand.tier,
            score_q: triageCand.score_q,
            rank_reason: triageCand.rank_reason,
            tf: triageCand.tf,
            side: triageCand.side,
            engine: triageCand.engine,
            ts_iso: triageCand.ts_iso,
            run_id: triageCand.run_id,
            // BRAMKA SWIEZOSCI PLANU (karta t_e86bd958): tier STALE z powodem —
            // „dlaczego setup zniknal” jest widoczne w tooltipie kolumny TRIAGE.
            tier_reason: triageCand.tier_reason ?? null,
            plan_freshness: triageCand.plan_freshness ?? null,
          }
        : (t.triage ?? null),
    }
  }), [tokens, planByToken, bbByToken, sectorMap, sectorsLayer, triageByTokenMap, levelsByTokenMap, levelsLayer])

  // Filtry tabeli (klient): sektor / tylko actionable / tylko T2 / tylko BB-confirmed
  const tokensForTable = useMemo(() => {
    let rows = signalFilter ? enrichedTokens.filter(t => signalFilter.set.has(normSymbol(t.symbol))) : enrichedTokens
    if (tableFilters.sector) rows = rows.filter(t => t.sector === tableFilters.sector)
    if (tableFilters.actionable) rows = rows.filter(t => t.plan?.actionable === true)
    if (tableFilters.bb) rows = rows.filter(t => t.bb != null)
    if (tableFilters.t2) rows = rows.filter(t => t.triage?.tier === 'T2')
    return rows
  }, [enrichedTokens, signalFilter, tableFilters])

  const filtersActive = tableFilters.sector || tableFilters.actionable || tableFilters.t2 || tableFilters.bb

  // ── POZYCJE PAPER na Pulpicie (karta t_b0192fc2) ──────────────────────────
  // Ceny dla klocka POZYCJE pochodzą WYŁĄCZNIE z payloadu tokenów powyżej —
  // zero zapytań per token (wymóg karty).
  const priceByToken = useMemo(() => {
    const out = {}
    for (const t of enrichedTokens) {
      if (t.price == null) continue
      const k = normSymbol(t.symbol)
      if (k) out[k] = t.price
      if (t.symbol && out[t.symbol] == null) out[t.symbol] = t.price
    }
    return out
  }, [enrichedTokens])

  // Klik w wiersz pozycji / TOP 10 (Pulpit) albo w token w Obserwacjach →
  // tabela tokenów z filtrem na ten token (ten sam mechanizm, którego używa
  // widok SILNIKI: chip filtra + setView). Karta t_4a78e68b: jedna ścieżka.
  function handleTokenFromPulpit(token) {
    const sym = normSymbol(token)
    if (!sym) return
    setSignalFilter({ label: `token ${sym}`, set: new Set([sym]), origin: 'pulpit' })
    setView('tokeny')
  }

  return (
    <div style={styles.shell}>
      {/* ══════════════════ LEWA SZYNA ══════════════════ */}
      <aside style={styles.rail}>
        <div style={styles.railLogo}>
          <span style={{ fontSize: 14 }}>🐴</span>
          <span style={{ color: '#e6edf3', fontSize: 11, fontWeight: 700, letterSpacing: 1 }}>HL SCREENER</span>
        </div>

        {/* JEDNA lista nawigacji (decyzja PM 30.11.2026) — bez grup */}
        <nav style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {NAV.map(n => (
            <button key={n.id} onClick={() => setView(n.id)} title={n.title}
              style={{ ...styles.railItem, ...(view === n.id ? styles.railItemActive : {}) }}>
              <span style={{ flex: 1, textAlign: 'left' }}>{n.label}</span>
              {n.id === 'obserwacje' && obsCounts?.nowe > 0 && (
                <span style={styles.railBadge} title={`${obsCounts.nowe} nowych obserwacji`}>{obsCounts.nowe}</span>
              )}
            </button>
          ))}
        </nav>

        <div style={{ flex: 1 }} />

        {/* akcje kolektora — przeniesione z nagłówka (nagłówek = maks. 4 pozycje) */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <button onClick={handleStart} disabled={loading} style={styles.railAction}>CRYPTO START</button>
          <button onClick={handleUpdate} disabled={loading} style={styles.railAction}>UPDATE ALL</button>
        </div>

        <div style={{ marginTop: 8, borderTop: '1px solid #21262d', paddingTop: 6, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={styles.railFoot} title={status}>{status}</div>
          <div style={styles.railFoot}>
            tokenów: <b style={{ color: '#c9d1d9' }}>{tokens?.length ?? 0}</b>
            {dbAgeMin != null ? <span> · dane {dbAgeMin} min</span> : null}
          </div>
        </div>
      </aside>

      {/* ══════════════════ CZESC GLOWNA ══════════════════ */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>

        {/* GORNY PASEK: STAN (1 linia, max 5 liczb) + wyszukiwarka */}
        <header style={styles.topbar}>
          <StatusStrip />
          <div style={{ flex: 1 }} />
          <input
            value={q}
            onChange={e => setQ(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') runSearch(); if (e.key === 'Escape') { setQ(''); setFeedToken('') } }}
            placeholder="Szukaj tokenu…  (Enter)"
            title="Filtr listy struktur po tokenie (Enter). Esc czyści."
            style={styles.search}
          />
          <button onClick={runSearch} style={styles.searchBtn}>szukaj</button>
          {loading && <span style={{ color: '#58a6ff', fontSize: 13 }}>⟳</span>}
        </header>

        {/* UPDATE PROGRESS BAR */}
        {updateProgress && updateProgress.running && (
          <div style={{ background: '#1f6feb', padding: '6px 14px', color: 'white', display: 'flex', alignItems: 'center', gap: 12, fontSize: 12 }}>
            <span style={{ fontWeight: 'bold' }}>🔄 UPDATE TRWA</span>
            <div style={{ flex: 1, height: 7, background: '#0d1117', borderRadius: 4, overflow: 'hidden' }}>
              <div style={{
                width: updateProgress.total > 0 ? (updateProgress.progress / updateProgress.total * 100) + '%' : '0%',
                height: '100%', background: '#58a6ff', transition: 'width 0.3s',
              }} />
            </div>
            <span>{updateProgress.progress}/{updateProgress.total} · HL: {updateProgress.updated}</span>
          </div>
        )}

        {/* ══ EKRAN STARTOWY: lista struktur + panel kontekstu ══ */}
        {view === 'rynek' && (
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {/* Karta t_cf594ce5: „co się zdarzyło, kiedy mnie nie było".
                Pulpit jest pierwszym ekranem po powrocie, więc podsumowanie
                nieobecności (>24 h) siedzi NAD blokami — inaczej Artem musiałby
                klikać 51 alertów, żeby zobaczyć, jak się rozliczyły. */}
            <div style={{ padding: '6px 10px 0' }}><AbsenceBanner /></div>
            <PulpitView plans={planLayer} sectors={sectorsLayer} rotation={rotationLayer}
              positions={paperLayer} setups={setupsLayer}
              priceByToken={priceByToken} onTokenClick={handleTokenFromPulpit} />
          </div>
        )}

        {/* ══ FEED V34: live shadow pozycje, sygnały i transakcje ══ */}
        {view === 'v34' && (
          <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', padding: 8 }}>
            <V34FeedView />
          </div>
        )}

        {/* ══ OBSERWACJE — jeden widok, dwie zakładki ══
            Decyzja PM 30.11.2026: „dziennik" scalony z Obserwacjami (zakładka
            „Decyzje"): nav ma 5 widoków, funkcja pozostała bez zmian. */}
        {view === 'obserwacje' && (
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ display: 'flex', gap: 6, padding: '8px 10px 0', alignItems: 'center' }}>
              {[['obserwacje', 'Obserwacje'], ['decyzje', 'Decyzje']].map(([id, label]) => {
                const on = obsTab === id
                return (
                  <button key={id} onClick={() => setObsTab(id)} data-testid={`obs-tab-${id}`}
                    title={id === 'decyzje' ? 'paper trading i rejestr anomalii (dawna zakładka Decyzje)' : 'obserwacje z komentarzami PM'}
                    style={{
                      fontSize: 11, padding: '3px 12px', borderRadius: 4, cursor: 'pointer',
                      border: `1px solid ${on ? '#58a6ff' : '#30363d'}`,
                      background: on ? 'rgba(88,166,255,0.12)' : 'transparent',
                      color: on ? '#58a6ff' : '#8b949e', fontWeight: on ? 700 : 400,
                    }}>
                    {label}
                  </button>
                )
              })}
            </div>
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 8 }}>
              {obsTab === 'decyzje' ? <DecisionsView /> : (
                <>
                  {/* karta t_07a0b325: SALDO / POZYCJE / STATYSTYKI nad listą — lista bez zmian */}
                  <JournalSummary />
                  <ObservationsView ref={obsRef} onTokenClick={handleTokenFromPulpit} />
                </>
              )}
            </div>
          </div>
        )}

        {/* ══ SILNIKI: zdrowie + luki + DB health (dawniej „ZDROWIE”) ══ */}
        {view === 'silniki' && (
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            {/* pasek narzędzi: RAPORT (dawniej w nagłówku) — funkcja bez zmian */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 10px 0' }}>
              <button onClick={handleGenerateReport}
                title="Generuje raport z tokenami HL na serwerze ({REPO}/reports/)"
                style={{ ...styles.btnBlue, fontSize: 11, padding: '3px 10px' }}>
                📄 Raport
              </button>
              <span style={{ color: '#6e7681', fontSize: 10 }}>
                DB Health, MD5 silników i luki danych poniżej
              </span>
            </div>
            <EngineHealth onShowInTable={handleShowInTable} />
            <DbHealthPanel />
          </div>
        )}

        {/* ══ MODEL (scoring) + BAZA (DB) ══
            Decyzja PM 30.11.2026: dawny widok „Baza (DB)" nie jest osobną
            pozycją menu — siedzi jako sekcja w Modelu (zwijana). */}
        {view === 'model' && (
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 8 }}>
            <ModelScoringView
              scoringConfig={scoringConfig}
              onChangeConfig={setScoringConfig}
              tokens={tokens}
              onApplyToTable={() => setView('tokeny')}
            />
            <details data-testid="model-db" style={{ marginTop: 12, background: '#0d1117', border: '1px solid #21262d', borderRadius: 8 }}>
              <summary style={{ cursor: 'pointer', padding: '9px 12px', fontSize: 12, fontWeight: 700, color: '#e6edf3' }}>
                🗄 Baza (DB) — podsumowanie źródeł i tabela tokenów z bazy
              </summary>
              <div style={{ maxHeight: 640, overflow: 'auto', borderTop: '1px solid #21262d' }}>
                <DatabaseSummary tokens={dbTokens} delistedSet={delistedSet} delistedTotal={delistedTotal} metricsSummary={metricsSummary} />
                <DatabaseTable tokens={dbTokens} hlMarkets={hlMarkets} onUpdate={updateSingleToken} sortBy={sortBy} sortAsc={sortAsc} onSort={handleDbSort} />
              </div>
            </details>
          </div>
        )}

        {/* ══ TABELA TOKENOW — JEDYNA tabela tokenów w aplikacji ══ */}
        {view === 'tokeny' && (
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            <div id="sekcja-rynek" style={{
              display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
              padding: '8px 16px 6px', background: '#010409', borderBottom: '1px solid #30363d',
            }}>
              <span style={{ fontSize: 15, fontWeight: 'bold', color: '#e6edf3', letterSpacing: 0.5 }}>🌐 RYNEK</span>
              <span style={{ fontSize: 12, color: '#8b949e' }}>tokeny: <b style={{ color: '#e6edf3' }}>{tokensForTable.length}</b></span>
              <span style={{ fontSize: 11, color: '#6e7681' }}>
                mapa szukania — klik w 👁 przy tokenie = obserwacje na tym tokenie
              </span>
              {/* filtr ustawiony przyciskiem z widoku SILNIKI */}
              {signalFilter && (
                <span data-testid="signal-filter-chip" style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11,
                  background: 'rgba(88,166,255,0.12)', border: '1px solid #1f6feb',
                  color: '#58a6ff', borderRadius: 4, padding: '2px 8px',
                }}>
                  filtr {signalFilter.origin === 'pulpit' ? 'z Pulpitu' : 'z Silników'}: <b>{signalFilter.label}</b> · {tokensForTable.length} tokenów
                  <button onClick={() => setSignalFilter(null)} title="usuń filtr — pokaż całą tabelę"
                    style={{ background: 'transparent', border: 'none', color: '#58a6ff', cursor: 'pointer', fontSize: 12, padding: 0 }}>✕</button>
                </span>
              )}
              {/* FILTRY TABELI (klient, bez przeladowania) — karta UI 2/2 */}
              <span data-testid="filters" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <select
                  data-testid="filter-sector"
                  value={tableFilters.sector}
                  onChange={e => setTableFilters(f => ({ ...f, sector: e.target.value }))}
                  title="filtr sektora (/money-flow, 12 sektorów)"
                  style={styles.filterSelect}>
                  <option value="">sektor: wszystkie</option>
                  {sectorOptions.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
                </select>
                {[
                  ['actionable', 'tylko actionable', 'plany z actionable=true (wykonalne)'],
                  ['t2', 'tylko T2', 'triage T2 — selektor z /api/v1/triage (ostatni przebieg ingest)'],
                  ['bb', 'tylko BB-confirmed', 'tokeny z potwierdzonym sygnałem Bollingera'],
                ].map(([k, label, tip]) => (
                  <label key={k} data-testid={`filter-${k}`} title={tip}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: tableFilters[k] ? '#58a6ff' : '#8b949e', cursor: 'pointer' }}>
                    <input type="checkbox" checked={!!tableFilters[k]}
                      onChange={e => setTableFilters(f => ({ ...f, [k]: e.target.checked }))} />
                    {label}
                  </label>
                ))}
                {filtersActive && (
                  <button onClick={() => setTableFilters({ sector: '', actionable: false, t2: false, bb: false })}
                    style={{ ...styles.btnBlue, fontSize: 10, padding: '2px 8px' }}>wyczyść filtry</button>
                )}
                <span style={{ fontSize: 11, color: '#6e7681' }} data-testid="rows-after-filter">
                  wiersze: <b style={{ color: filtersActive ? '#58a6ff' : '#8b949e' }}>{tokensForTable.length}</b>
                </span>
              </span>
              {tokens.length === 0 && (
                <button onClick={handleStart} style={{ ...styles.btnGreen, fontSize: 11, padding: '3px 10px' }}>
                  wczytaj tokeny (CRYPTO START)
                </button>
              )}
            </div>
            <ScreenerTable tokens={tokensForTable} filter={filter} sortBy={sortBy} sortAsc={sortAsc} onSort={handleScreenerSort}
              scoringConfig={scoringConfig} obsCounts={obsByToken} onObsClick={handleObsClick}
              paperRows={paperLayer?.rows || []} />
          </div>
        )}

        {/* ══ MAKRO (OI, kapitalizacja, sesje, Money Flow, GEX — bez zmian funkcjonalnych) ══ */}
        {view === 'makro' && (
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            <MarketDashboard refreshKey={refreshKey} tokens={tokens} />
          </div>
        )}
      </div>
    </div>
  )
}


// ─────────────── ZDROWIE: DB Health (schowane pod zakladka) ────────────────
function DbHealthPanel() {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  useEffect(() => {
    const api = (window.location.origin || '').replace(':3000', ':54450') || `${API_BACKEND}`
    fetch(api + '/db-health?symbols=BTC,ETH,SOL&extended=1')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
      .then(setData)
      .catch(e => setErr(e.message))
  }, [])
  const cell = (label, value, color) => (
    <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: '8px', padding: '8px 14px', minWidth: '130px' }}>
      <div style={{ fontSize: '10px', color: '#8b949e', textTransform: 'uppercase', letterSpacing: '0.4px' }}>{label}</div>
      <div style={{ fontSize: '16px', fontWeight: 'bold', color: color || '#e6edf3' }}>{value}</div>
    </div>
  )
  const c = data?.candles || {}
  return (
    <div style={{ padding: '10px 16px 14px', background: '#0d1117', borderTop: '1px solid #21262d' }}>
      <div style={{ fontSize: '12px', fontWeight: 'bold', color: '#e6edf3', marginBottom: '8px' }}>🩺 DB HEALTH</div>
      {err && <div style={{ color: '#f85149', fontSize: '12px' }}>N/A — {err}</div>}
      {!err && !data && <div style={{ color: '#8b949e', fontSize: '12px' }}>ładowanie…</div>}
      {data && (
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          {cell('świece', c.total != null ? Number(c.total).toLocaleString('en-US') : 'N/A')}
          {cell('duplikaty', c.duplicates != null ? Number(c.duplicates).toLocaleString('en-US') : 'N/A', c.duplicates > 0 ? '#d29922' : '#7ee787')}
          {cell('luki', c.gaps != null ? c.gaps : 'N/A', c.gaps > 0 ? '#d29922' : '#7ee787')}
          {cell('tokeny z problemem', (c.issues || []).length || 0, (c.issues || []).length ? '#f85149' : '#7ee787')}
        </div>
      )}
      {data && (c.issues || []).length > 0 && (
        <div style={{ marginTop: '8px', fontSize: '11px', color: '#d29922' }}>
          {(c.issues || []).slice(0, 8).map((i, n) => <span key={n} style={{ marginRight: '12px' }}>{i.token} {i.tf}: {i.duplicates} dup</span>)}
        </div>
      )}
    </div>
  )
}

/**
 * Screener Table - OLD - replaced by ScreenerTable.jsx
 *//*
function ScreenerTable_OLD({ tokens, sortBy, sortAsc, onSort }) {
  if (!tokens || tokens.length === 0) {
    return <div style={styles.empty}>No data. Click START.</div>
  }

  // Pobierz tokeny z metrykami
  const tokenData = tokens.filter(t => {
        if (filter === 'active') return t.hasData && t.metrics && t.oi && t.oi.oi > 0
        return t.hasData && t.metrics
      })

  // Sortowanie
  const sorted = [...tokenData].sort((a, b) => {
    let valA, valB
    switch (sortBy) {
      case 'symbol':
        valA = a.symbol || ''
        valB = b.symbol || ''
        return sortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA)
      case 'change24h':
        valA = a.metrics?.spot?.change24h || 0
        valB = b.metrics?.spot?.change24h || 0
        return sortAsc ? valA - valB : valB - valA
      case 'vol24h':
        valA = a.metrics?.spot?.vol24h || 0
        valB = b.metrics?.spot?.vol24h || 0
        return sortAsc ? valA - valB : valB - valA
      default:
        return 0
    }
  })

  return (
    <div style={styles.tableWrap}>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('symbol')}>Token ↕</th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('change24h')}>24h % ↕</th>
            <th style={{...styles.th, cursor: 'pointer'}} onClick={() => onSort('vol24h')}>Vol 24h ↕</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map(t => {
            const m = t.metrics?.spot || {}
            return (
              <tr key={t.symbol} style={styles.row}>
                <td style={{...styles.td, fontWeight: 'bold', color: '#00d9ff'}}>{t.symbol}</td>
                <td style={{...styles.td, color: m.change24h > 0 ? '#7ee787' : m.change24h < 0 ? '#f85149' : '#8b949e'}}>
                  {m.change24h !== undefined ? m.change24h.toFixed(2) + '%' : '-'}
                </td>
                <td style={styles.td}>
                  {m.vol24h ? m.vol24h.toLocaleString(undefined, {maximumFractionDigits: 0}) : '-'}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/*

/**
 * Database Summary - sekcja podsumowania NAD tabelą w zakładce Database
 *
 * Pokazuje na pierwszy rzut oka "zdrowie" bazy:
 * - Row 1: źródła (TOKENS, HL PERP, BIN SPOT, HL SPOT, OI, KRONOS)
 * - Row 2: świeżość (FRESH <24h, AGING 1-7d, STALE >7d, NO DATA)
 * - Row 3: wolumeny (VOL PERP avg, VOL SPOT avg, ZERO VOL count)
 * - Row 4 (v3.20): DELISTED (total HL, in DB, collecting, stale)
 * - Progress bar: % tokenów FRESH + AGING
 */
function DatabaseSummary({ tokens, delistedSet, delistedTotal, metricsSummary }) {
  const dbTokens = tokens || []
  const total = dbTokens.length

  // === ROW 5: DELISTED ===
  // delistedTotal: ile HL ma delistowanych (z HL API)
  // delistedInDb: ile z nich jest w naszej bazie (dbTokens)
  // delistedCollecting: ma świeże dane (lastUpdate < 7d) i totalRecords > 0
  // delistedStale: ma stare dane (lastUpdate > 7d) i totalRecords > 0
  const dSet = delistedSet instanceof Set ? delistedSet : new Set()
  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000
  const now2 = Date.now()
  const delistedInDbArr = dSet.size > 0 ? dbTokens.filter(t => dSet.has(t.symbol)) : []
  const delistedInDb = delistedInDbArr.length
  let delistedCollecting = 0
  let delistedStale = 0
  for (const t of delistedInDbArr) {
    if (!t.totalRecords || t.totalRecords === 0) continue
    const age = t.lastUpdate ? (now2 - t.lastUpdate) : Number.POSITIVE_INFINITY
    if (age < SEVEN_DAYS) delistedCollecting++
    else delistedStale++
  }
  const dTotal = delistedTotal || dSet.size

  // === ROW 1: Sources (v3.21 - per source: TOKENS, HL PERP, BIN PERP, BYBIT, OKX, BITGET, BIN SPOT, HL SPOT) ===
  const countHlPerp = dbTokens.filter(t => t.hlHasPerp).length
  const countBinPerp = dbTokens.filter(t => t.binPerp).length
  const countBybitPerp = dbTokens.filter(t => t.bybitPerp).length
  const countOkxPerp = dbTokens.filter(t => t.okxPerp).length
  const countBitgetPerp = dbTokens.filter(t => t.bitgetPerp).length
  const countBinSpot = dbTokens.filter(t => t.binSpot).length
  const countHlSpot = dbTokens.filter(t => t.hlHasSpot).length

  // === ROW 2: OI (per source) ===
  // HL OI = tokeny z oi_history/
  // BIN OI = tokeny z oi_history/ i mają binance perp (BINANCE dostarcza OI dla swoich perp via futures data API, ale my tu zliczamy tylko presence w oi_history)
  const countHlOi = dbTokens.filter(t => t.sources?.includes('oi_history')).length
  // BIN OI: obecnie brak oddzielnego pliku, więc na razie 0; miejsce zarezerwowane
  const countBinOi = 0

  // === ROW 3: VOL per source (z metricsSummary z /metrics-bulk) ===
  // Backend zwraca summary.volBySource = { 'perp/binance_perp': avg, 'perp/bybit': avg, 'perp/hyperliquid': avg, ..., 'hl': avg, 'binance_spot': avg }
  const volBySource = metricsSummary?.volBySource || {}
  const v = (key) => volBySource[key]
  const volBinPerp = v('perp/binance_perp')
  const volBybit = v('perp/bybit')
  const volHl = v('hl')  // avg of perp+spot hyperliquid
  const volOkx = v('perp/okx')
  const volBitget = v('perp/bitget')
  const volBinSpot = v('binance_spot')

  // === ROW 4: KRONOS ===
  const countKronos = dbTokens.filter(t => t.hasKronos).length

  // Helper do formatowania vol ($X.XM / $X.XK)
  const formatVol = (val) => {
    if (val == null || val === 0) return '-'
    if (val >= 1e6) return '$' + (val / 1e6).toFixed(1) + 'M'
    if (val >= 1e3) return '$' + (val / 1e3).toFixed(0) + 'K'
    return '$' + Math.round(val)
  }

  // Progress bar (% tokenów z fresh+aging) - dodatkowy info, nie zastępuje wierszy CE
  const now = Date.now()
  const DAY = 24 * 3600 * 1000
  let countFresh = 0
  for (const t of dbTokens) {
    if (!t.totalRecords) continue
    const ageMs = t.lastUpdate ? (now - t.lastUpdate) : Number.POSITIVE_INFINITY
    if (ageMs < 7 * DAY) countFresh++
  }
  const freshPct = total > 0 ? Math.round((countFresh / total) * 100) : 0
  const FILLED = Math.round((freshPct / 100) * 10)
  const progressBar = '█'.repeat(FILLED) + '░'.repeat(10 - FILLED)

  // Jeśli brak tokenów — pokaż placeholder
  if (total === 0) {
    return (
      <div style={styles.dbSummaryWrap}>
        <div style={styles.dbSummaryHeader}>
          <span style={{ color: '#7ee787', fontWeight: '600' }}>DATABASE SUMMARY</span>
          <span style={{ color: '#8b949e', fontFamily: 'monospace' }}>[░░░░░░░░░░] -</span>
        </div>
        <div style={{ padding: '12px 20px', color: '#8b949e', fontFamily: 'monospace', fontSize: '12px' }}>
          No tokens loaded. Click CRYPTO START.
        </div>
      </div>
    )
  }

  return (
    <div style={styles.dbSummaryWrap}>
      {/* HEADER: title + progress bar */}
      <div style={styles.dbSummaryHeader}>
        <span style={{ color: '#7ee787', fontWeight: '600', letterSpacing: '0.5px' }}>DATABASE SUMMARY</span>
        <span style={{ color: '#c9d1d9', fontFamily: 'monospace', fontSize: '13px' }}>
          <span style={{ color: '#7ee787' }}>{progressBar}</span> {freshPct}% FRESH
        </span>
      </div>

      {/* ROW 1 (v3.21): źródła per exchange — TOKENS, HL PERP, BIN PERP, BYBIT, OKX, BITGET, BIN SPOT, HL SPOT */}
      <div style={styles.dbSummaryRow}>
        <SummaryCell label="TOKENS" value={total} color="#c9d1d9" />
        <SummaryCell label="HL PERP" value={countHlPerp} color="#58a6ff" />
        <SummaryCell label="BIN PERP" value={countBinPerp} color="#d29922" />
        <SummaryCell label="BYBIT" value={countBybitPerp} color="#3fb950" />
        <SummaryCell label="OKX" value={countOkxPerp} color="#a371f7" />
        <SummaryCell label="BITGET" value={countBitgetPerp} color="#f85149" />
        <SummaryCell label="BIN SPOT" value={countBinSpot} color="#d29922" />
        <SummaryCell label="HL SPOT" value={countHlSpot} color="#a371f7" />
      </div>

      {/* ROW 2 (v3.21): OI per source */}
      <div style={styles.dbSummaryRow}>
        <SummaryCell label="OI" value="" color="#8b949e" />
        <SummaryCell label="HL OI" value={countHlOi} color="#58a6ff" />
        <SummaryCell label="BIN OI" value={countBinOi} color="#8b949e" />
      </div>

      {/* ROW 3 (v3.21): VOL per source */}
      <div style={styles.dbSummaryRow}>
        <SummaryCell label="VOL" value="" color="#8b949e" />
        <SummaryCell label="BIN PERP avg" value={formatVol(volBinPerp)} color={volBinPerp != null ? '#7ee787' : '#8b949e'} />
        <SummaryCell label="BYBIT avg" value={formatVol(volBybit)} color={volBybit != null ? '#7ee787' : '#8b949e'} />
        <SummaryCell label="HL avg" value={formatVol(volHl)} color={volHl != null ? '#7ee787' : '#8b949e'} />
        <SummaryCell label="OKX avg" value={formatVol(volOkx)} color={volOkx != null ? '#7ee787' : '#8b949e'} />
        <SummaryCell label="BITGET avg" value={formatVol(volBitget)} color={volBitget != null ? '#7ee787' : '#8b949e'} />
        <SummaryCell label="SPOT BIN avg" value={formatVol(volBinSpot)} color={volBinSpot != null ? '#7ee787' : '#8b949e'} />
      </div>

      {/* ROW 4 (v3.21): KRONOS */}
      <div style={styles.dbSummaryRow}>
        <SummaryCell label="KRONOS" value={countKronos} color="#ff7b72" />
      </div>

      {/* ROW 5 (v3.20): DELISTED - tokeny wycofane z HL */}
      <div style={styles.dbSummaryRow}>
        <SummaryCell label="DELISTED" value={dTotal} color="#f85149" />
        <SummaryCell label="in DB" value={delistedInDb} color={delistedInDb > 0 ? '#d29922' : '#8b949e'} />
        <SummaryCell label="collecting" value={delistedCollecting} color="#7ee787" />
        <SummaryCell label="stale" value={delistedStale} color={delistedStale > 0 ? '#f85149' : '#8b949e'} />
      </div>
    </div>
  )
}

/**
 * Mała komórka w DatabaseSummary — label nad wartością
 */
function SummaryCell({ label, value, color }) {
  return (
    <div style={styles.dbSummaryCell}>
      <div style={styles.dbSummaryLabel}>{label}</div>
      <div style={{ ...styles.dbSummaryValue, color }}>{value}</div>
    </div>
  )
}

/**
 * Database Table - pokazuje HL markets + dane w bazie
 */
function DatabaseTable({ tokens, hlMarkets, onUpdate, sortBy, sortAsc, onSort }) {
  // Tokeny z bazy danych - pokazuj to co jest w bazie
  const dbTokens = tokens || []

  // Dynamiczne sortowanie dla DatabaseTable
  const sorted = [...dbTokens].sort((a, b) => {
    let valA, valB
    switch (sortBy) {
      case 'symbol':
        valA = a.symbol || ''
        valB = b.symbol || ''
        return sortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA)
      case 'dataCount':
        valA = a.totalRecords || 0
        valB = b.totalRecords || 0
        return sortAsc ? valA - valB : valB - valA
      case 'sourcesCount':
        valA = a.sources?.length || 0
        valB = b.sources?.length || 0
        return sortAsc ? valA - valB : valB - valA
      case 'lastUpdate':
        valA = a.lastUpdate || 0
        valB = b.lastUpdate || 0
        return sortAsc ? valA - valB : valB - valA
      default:
        return (b.totalRecords || 0) - (a.totalRecords || 0)
    }
  })

  // Pobierz unikalne źródła
  const allSources = []
  sorted.forEach(t => {
    if (t.sources) {
      t.sources.forEach(s => {
        if (!allSources.includes(s)) allSources.push(s)
      })
    }
  })
  allSources.sort()

  if (sorted.length === 0) {
    return <div style={styles.empty}>Database empty. CLICK UPDATE.</div>
  }

  return (
    <div style={styles.tableWrap}>
      <div style={{padding: '10px 20px', background: '#161b22', borderBottom: '1px solid #30363d'}}>
        <span style={{color: '#7ee787', fontWeight: '600'}}>Database</span>
        <span style={{color: '#8b949e', marginLeft: '10px'}}>({sorted.length} tokens)</span>
      </div>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={{...styles.th, width: '40px'}}>↻</th>
            <th style={{...styles.th, width: '80px', cursor: 'pointer', background: sortBy === 'symbol' ? '#238636' : ''}} onClick={() => onSort('symbol')}>Token {sortBy === 'symbol' ? (sortAsc ? '↑' : '↓') : ''}</th>
            <th style={{...styles.th, minWidth: '100px'}}>Timeframes</th>
            <th style={{...styles.th, minWidth: '120px', cursor: 'pointer', background: sortBy === 'sourcesCount' ? '#238636' : ''}} onClick={() => onSort('sourcesCount')}>Sources {sortBy === 'sourcesCount' ? (sortAsc ? '↑' : '↓') : ''}</th>
            <th style={{...styles.th, width: '80px', cursor: 'pointer', background: sortBy === 'dataCount' ? '#238636' : ''}} onClick={() => onSort('dataCount')}>History {sortBy === 'dataCount' ? (sortAsc ? '↑' : '↓') : ''}</th>
            <th style={{...styles.th, width: '80px', cursor: 'pointer', background: sortBy === 'lastUpdate' ? '#238636' : ''}} onClick={() => onSort('lastUpdate')}>Updated {sortBy === 'lastUpdate' ? (sortAsc ? '↑' : '↓') : ''}</th>
            <th style={{...styles.th, width: '60px'}}>DB</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((t, i) => {
            const history = t.totalRecords || 0
            const sourcesList = t.sources ? t.sources.join(', ') : '-'
            const timeframesList = t.timeframes ? t.timeframes.join(', ') : '-'
            const hasDB = history > 0

            return (
              <tr key={t.symbol} style={styles.row}>
                <td style={{...styles.td, width: '40px'}}>
                  <button
                    onClick={() => onUpdate(t.symbol)}
                    style={{...styles.btnSmall, background: '#238636', cursor: 'pointer'}}
                    title={`Refresh ${t.symbol}`}
                  >↻</button>
                </td>
                <td style={{...styles.td, fontWeight: 'bold', color: '#00d9ff', fontSize: '13px'}}>{t.symbol}</td>
                <td style={{...styles.td, fontSize: '11px', color: '#8957e5'}}>{timeframesList}</td>
                <td style={{...styles.td, fontSize: '11px', color: '#d29922'}}>{sourcesList}</td>
                <td style={{...styles.td, color: hasDB ? '#7ee787' : '#8b949e', fontSize: '12px'}}>
                  {hasDB ? history + 'd' : '-'}
                </td>
                <td style={{...styles.td, fontSize: '11px', color: '#8b949e'}}>
                  {t.lastUpdate ? timeAgo(t.lastUpdate) : '-'}
                </td>
                <td style={styles.td}>{hasDB ? '✓' : '-'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const styles = {
  // ── WARIANT B (TERMINAL): powloka — 100vh, przewija sie TYLKO srodek ──
  shell: {
    display: 'flex',
    height: '100vh',
    overflow: 'hidden',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    background: '#0d1117',
    color: '#c9d1d9',
  },
  rail: {
    width: 188,
    flexShrink: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    padding: '10px 8px',
    background: '#010409',
    borderRight: '1px solid #21262d',
    overflow: 'hidden',
  },
  railLogo: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '2px 6px 8px',
    borderBottom: '1px solid #21262d',
    marginBottom: 4,
  },
  railItem: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '5px 8px',
    background: 'transparent',
    border: 'none',
    borderLeft: '2px solid transparent',
    borderRadius: 4,
    color: '#8b949e',
    fontSize: 12,
    fontWeight: 500,
    cursor: 'pointer',
  },
  railItemActive: {
    background: 'rgba(88,166,255,0.10)',
    borderLeft: '2px solid #58a6ff',
    color: '#e6edf3',
    fontWeight: 700,
  },
  railBadge: {
    background: 'rgba(88,166,255,0.18)',
    color: '#58a6ff',
    borderRadius: 9,
    padding: '0 6px',
    fontSize: 10,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  },
  railGroup: {
    color: '#6e7681',
    fontSize: 9,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    padding: '8px 8px 2px',
  },
  railAction: {
    padding: '5px 8px',
    background: '#238636',
    border: 'none',
    borderRadius: 4,
    color: '#fff',
    fontSize: 11,
    fontWeight: 700,
    cursor: 'pointer',
  },
  railFoot: {
    color: '#6e7681',
    fontSize: 9.5,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  topbar: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    padding: '7px 12px',
    background: '#161b22',
    borderBottom: '1px solid #30363d',
    flexShrink: 0,
  },
  search: {
    width: 210,
    padding: '3px 8px',
    background: '#0d1117',
    border: '1px solid #30363d',
    borderRadius: 4,
    color: '#c9d1d9',
    fontSize: 11,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    outline: 'none',
  },
  searchBtn: {
    padding: '3px 9px',
    background: 'transparent',
    border: '1px solid #30363d',
    borderRadius: 4,
    color: '#8b949e',
    fontSize: 11,
    cursor: 'pointer',
  },
  // filtr sektora nad tabelą tokenów (karta UI 2/2)
  filterSelect: {
    padding: '2px 6px',
    background: '#0d1117',
    border: '1px solid #30363d',
    borderRadius: 4,
    color: '#c9d1d9',
    fontSize: 11,
    cursor: 'pointer',
    outline: 'none',
  },

  container: {
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    background: '#0d1117',
    minHeight: '100vh',
    color: '#c9d1d9',
  },

  // Header 1: Title + Buttons
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '12px 20px',
    background: '#161b22',
    borderBottom: '1px solid #30363d',
  },
  btnTitle: {
    background: 'transparent',
    border: 'none',
    color: '#58a6ff',
    fontSize: '18px',
    fontWeight: '600',
    cursor: 'default',
  },
  buttons: {
    display: 'flex',
    gap: '8px',
  },
  btnGreen: {
    padding: '8px 16px',
    background: '#238636',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    fontSize: '13px',
    fontWeight: '600',
    cursor: 'pointer',
  },
  btnBlue: {
    padding: '8px 16px',
    background: '#1f6feb',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    fontSize: '12px',
    fontWeight: '600',
    cursor: 'pointer',
  },
  btnPurple: {
    padding: '8px 16px',
    background: '#8957e5',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    fontSize: '12px',
    fontWeight: '600',
    cursor: 'pointer',
  },
  btnGray: {
    padding: '8px 16px',
    background: '#21262d',
    border: '1px solid #30363d',
    borderRadius: '6px',
    color: '#c9d1d9',
    fontSize: '13px',
    fontWeight: '600',
    cursor: 'pointer',
  },

  // Header 2: Status bar
  statusBar: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '12px 20px',
    background: '#0d1117',
    borderBottom: '1px solid #30363d',
    fontSize: '12px',
    minHeight: '40px',
  },
  statusText: {
    color: '#7ee787',
  },
  // Animacja spinera w CSS
  spin: {
    animation: 'spin 1s linear infinite',
  },
  statusLoading: {
    color: '#d29922',
  },
  lastUpdate: {
    color: '#8b949e',
  },

  // Table
  tableWrap: {
    overflowX: 'auto',
  },

  // Database Summary - sekcja nad tabelą w widoku Database
  dbSummaryWrap: {
    background: '#161b22',
    borderBottom: '1px solid #30363d',
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  },
  dbSummaryHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '10px 20px',
    background: '#0d1117',
    borderBottom: '1px solid #21262d',
    fontSize: '13px',
  },
  dbSummaryRow: {
    display: 'flex',
    padding: '8px 20px',
    borderBottom: '1px solid #21262d',
    gap: '0',
  },
  dbSummaryCell: {
    flex: 1,
    minWidth: '90px',
    padding: '4px 12px',
    borderRight: '1px solid #21262d',
  },
  dbSummaryLabel: {
    fontSize: '10px',
    color: '#8b949e',
    letterSpacing: '0.5px',
    marginBottom: '4px',
  },
  dbSummaryValue: {
    fontSize: '16px',
    fontWeight: '600',
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '13px',
  },
  th: {
    padding: '10px 12px',
    textAlign: 'left',
    background: '#161b22',
    color: '#8b949e',
    fontWeight: '600',
    borderBottom: '1px solid #30363d',
    whiteSpace: 'nowrap',
  },
  row: {
    borderBottom: '1px solid #21262d',
  },
  td: {
    padding: '10px 12px',
  },
  tdSmall: {
    padding: '10px 8px',
  },
  btnSmall: {
    padding: '2px 6px',
    fontSize: '11px',
    background: '#21262d',
    border: '1px solid #30363d',
    borderRadius: '4px',
    color: '#7ee787',
    cursor: 'pointer',
  },

  // Empty state
  empty: {
    padding: '60px 20px',
    textAlign: 'center',
    color: '#8b949e',
  },
}

export default App