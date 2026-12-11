/**
 * HL-Screener Database Manager
 * 
 * Cel: Archiwum historyczne danych kryptowalut.
 * Zasada: Dane rosną, nigdy nie maleją. Każdy UPDATE dodaje, nie zastępuje.
 * 
 * Struktura:
 * /data/{TOKEN}/
 *   ├── metadata.json    (info o token, źródła, zakres dat)
 *   ├── binance_spot/
 *   │   ├── 1m/data.json
 *   │   ├── 5m/data.json  
 *   │   ├── 15m/data.json
 *   │   ├── 1h/data.json
 *   │   ├── 4h/data.json
 *   │   └── 1d/data.json
 *   ├── binance_perp/
 *   │   └── 1h/data.json
 *   ├── bybit/
 *   └── merged.json    (zsumowane dane)
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/** Katalog główny bazy danych */
export const DATA_DIR = path.join(__dirname, 'data')

/** Dostępne timeframe'y */
export const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d']

/** Dostępne giełdy */
export const EXCHANGES = ['binance', 'bybit', 'gate', 'hyperliquid']

/** Maksymalna ilość dni per timeframe (dla optymalizacji) */
export const MAX_DAYS = {
  '1m': 7,    // 7 dni * 1440 min = 10,080 rekordów
  '5m': 30,   // 30 dni * 288 = 8,640
  '15m': 90,  // 90 dni * 96 = 8,640
  '1h': 365,  // rok
  '4h': 730,  // 2 lata
  '1d': 1825, // 5 lat
}

/**
 * Pobierz ścieżkę do pliku danych
 * @param {string} token - Symbol (np. BTC)
 * @param {string} exchange - Giełda (np. binance)
 * @param {string} type - Typ (spot/perp)
 * @param {string} timeframe - Timeframe (1h, 1d, etc)
 * @returns {string} Ścieżka do pliku
 */
export function getDataPath(token, exchange, type, timeframe) {
  return path.join(DATA_DIR, token.toUpperCase(), `${exchange}_${type}`, timeframe, 'data.json')
}

/**
 * Pobierz ścieżkę do metadata
 * @param {string} token - Symbol tokena
 * @returns {string} Ścieżka do metadata.json
 */
export function getMetadataPath(token) {
  return path.join(DATA_DIR, token.toUpperCase(), 'metadata.json')
}

/**
 * Wczytaj metadata tokena
 * @param {string} token - Symbol
 * @returns {Object|null} Metadata lub null
 */
export function loadMetadata(token) {
  const file = getMetadataPath(token)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

/**
 * Zapisz metadata tokena
 * @param {string} token - Symbol  
 * @param {Object} data - Metadata do zapisania
 */
export function saveMetadata(token, data) {
  const file = getMetadataPath(token)
  const dir = path.dirname(file)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
}

/**
 * Wczytaj dane z pliku
 * @param {string} token - Symbol
 * @param {string} exchange - Giełda
 * @param {string} type - Typ (spot/perp)
 * @param {string} timeframe - Timeframe
 * @returns {number[][]} Array of [timestamp, open, high, low, close, volume]
 */
export function loadData(token, exchange, type, timeframe) {
  const file = getDataPath(token, exchange, type, timeframe)
  if (!fs.existsSync(file)) return []
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch {
    return []
  }
}

/**
 * Zapisz dane do pliku (dodaje nowe, nie zastępuje)
 * @param {string} token - Symbol
 * @param {string} exchange - Giełda
 * @param {string} type - Typ (spot/perp)
 * @param {string} timeframe - Timeframe
 * @param {number[][]} newData - Nowe dane do dodania
 * @returns {Object} { added: count, skipped: count }
 */
export function saveData(token, exchange, type, timeframe, newData) {
  if (!newData || newData.length === 0) {
    return { added: 0, skipped: 0 }
  }

  const file = getDataPath(token, exchange, type, timeframe)
  const dir = path.dirname(file)
  
  // Utwórz katalogi jeśli nie istnieją
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }

  // Wczytaj istniejące dane
  const existing = loadData(token, exchange, type, timeframe)
  
  // Znajdź ostatni timestamp w bazie
  const lastTimestamp = existing.length > 0 
    ? existing[existing.length - 1][0] 
    : 0
  
  // Filtruj tylko nowe dane (większe timestamp)
  const toAdd = newData.filter(d => d[0] > lastTimestamp)
  
  if (toAdd.length === 0) {
    return { added: 0, skipped: newData.length }
  }

  // Połącz i zapisz
  const merged = [...existing, ...toAdd]
  
  // Ogranicz do MAX_DAYS
  const maxRecords = MAX_DAYS[timeframe] || 365
  const trimmed = merged.slice(-maxRecords)
  
  fs.writeFileSync(file, JSON.stringify(trimmed, null, 2))
  
  // Zaktualizuj metadata
  const meta = loadMetadata(token) || { token, sources: {} }
  if (!meta.sources[exchange]) meta.sources[exchange] = {}
  meta.sources[exchange][type] = meta.sources[exchange][type] || {}
  meta.sources[exchange][type][timeframe] = {
    lastUpdate: Date.now(),
    records: trimmed.length,
  }
  
  // Zaktualizuj zakres dat
  if (trimmed.length > 0) {
    meta.firstDate = Math.min(meta.firstDate || Infinity, trimmed[0][0])
    meta.lastDate = Math.max(meta.lastDate || 0, trimmed[trimmed.length - 1][0])
  }
  
  saveMetadata(token, meta)
  
  return { added: toAdd.length, skipped: newData.length - toAdd.length }
}

/**
 * Wczytaj wszystkie tokeny z bazy
 * @returns {string[]} Lista symboli
 */
export function listTokens() {
  if (!fs.existsSync(DATA_DIR)) return []
  return fs.readdirSync(DATA_DIR).filter(f => 
    fs.statSync(path.join(DATA_DIR, f)).isDirectory()
  )
}

/**
 * Sprawdź czy są świeże dane (np. mniej niż X dni stare)
 * @param {string} token - Symbol
 * @param {number} maxAgeDays - Maksymalny wiek w dniach
 * @returns {boolean} Czy dane są świeże
 */
export function isDataFresh(token, maxAgeDays = 1) {
  const meta = loadMetadata(token)
  if (!meta || !meta.lastDate) return false
  
  const ageMs = Date.now() - meta.lastDate
  const ageDays = ageMs / (1000 * 60 * 60 * 24)
  
  return ageDays < maxAgeDays
}

/**
 * Pobierz status bazy danych
 * @returns {Object} Statystyki
 */
export function getDatabaseStats() {
  const tokens = listTokens()
  const stats = {
    totalTokens: tokens.length,
    tokens: [],
    lastUpdate: null,
  }
  
  for (const token of tokens) {
    const meta = loadMetadata(token)
    if (meta) {
      stats.tokens.push({
        symbol: token,
        lastDate: meta.lastDate,
        sources: meta.sources,
      })
      if (meta.lastDate && (!stats.lastUpdate || meta.lastDate > stats.lastUpdate)) {
        stats.lastUpdate = meta.lastDate
      }
    }
  }
  
  return stats
}

/**
 * Weryfikuj zgodność danych w bazie
 * Sprawdza: daty, ciągłość timestampów, brakujące okresy
 * @param {string} token - Symbol
 * @returns {Object} Wynik weryfikacji
 */
export function verifyData(token) {
  const meta = loadMetadata(token)
  if (!meta) {
    return { valid: false, error: 'Brak metadata' }
  }
  
  const issues = []
  const warnings = []
  
  // Sprawdź każde źródło
  for (const [exchange, types] of Object.entries(meta.sources || {})) {
    for (const [type, timeframes] of Object.entries(types)) {
      for (const [timeframe, info] of Object.entries(timeframes)) {
        if (!info || !info.records) continue
        
        const data = loadData(token, exchange, type, timeframe)
        
        // 1. Sprawdź czy dane istnieją na dysku
        if (data.length === 0) {
          issues.push(`Brak danych: ${exchange}_${type}/${timeframe}`)
          continue
        }
        
        // 2. Sprawdź ciągłość timestampów (brakujące okresy)
        for (let i = 1; i < data.length; i++) {
          const prev = data[i - 1][0]
          const curr = data[i][0]
          const expectedGap = getExpectedGap(timeframe)
          
          if (curr - prev > expectedGap * 1.5) {
            const gapDays = (curr - prev) / (1000 * 60 * 60 * 24)
            warnings.push(
              `Przerwa w ${exchange}_${type}/${timeframe}: ${gapDays.toFixed(1)} dni między rekordami`
            )
          }
        }
        
        // 3. Sprawdź zgodność liczby rekordów z metadata
        if (data.length !== info.records) {
          issues.push(
            `Niezgodność rekordów: ${exchange}_${type}/${timeframe} – metadata: ${info.records}, plik: ${data.length}`
          )
        }
        
        // 4. Sprawdź czy dane nie są zbyt stare
        const ageDays = (Date.now() - data[data.length - 1][0]) / (1000 * 60 * 60 * 24)
        if (ageDays > 7) {
          warnings.push(`Stare dane: ${exchange}_${type}/${timeframe} – ${ageDays.toFixed(0)} dni`)
        }
      }
    }
  }
  
  return {
    valid: issues.length === 0,
    token,
    issues,
    warnings,
    checked: Object.keys(meta.sources || {}).length,
  }
}

/**
 * Pobierz oczekiwany gap między rekordami dla timeframe
 * @param {string} timeframe 
 * @returns {number} Gap w ms
 */
function getExpectedGap(timeframe) {
  const gaps = {
    '1m': 60 * 1000,
    '5m': 5 * 60 * 1000,
    '15m': 15 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '4h': 4 * 60 * 60 * 1000,
    '1d': 24 * 60 * 60 * 1000,
  }
  return gaps[timeframe] || 60 * 60 * 1000
}

/**
 * Pobierz listę brakujących danych do pobrania
 * @param {string} token - Symbol
 * @param {number} maxGapHours - Maksymalna przerwa w godzinach
 * @returns {Object[]} Lista brakujących zakresów
 */
export function getMissingRanges(token, maxGapHours = 24) {
  const meta = loadMetadata(token)
  if (!meta || !meta.sources) return []
  
  const missing = []
  const maxGapMs = maxGapHours * 60 * 60 * 1000
  
  for (const [exchange, types] of Object.entries(meta.sources)) {
    for (const [type, timeframes] of Object.entries(types)) {
      for (const [timeframe, info] of Object.entries(timeframes)) {
        if (!info) continue
        
        const data = loadData(token, exchange, type, timeframe)
        if (data.length === 0) {
          missing.push({ exchange, type, timeframe, reason: 'brak_danych' })
          continue
        }
        
        // Sprawdź ostatni timestamp
        const lastTs = data[data.length - 1][0]
        const ageMs = Date.now() - lastTs
        
        if (ageMs > maxGapMs) {
          missing.push({
            exchange,
            type,
            timeframe,
            reason: 'stare_dane',
            lastDate: lastTs,
            ageHours: ageMs / (1000 * 60 * 60),
          })
        }
      }
    }
  }
  
  return missing
}

/**
 * Wygeneruj plik merged.json ze zsumowanym wolumenem
 * Suma wolumenu spot + perp per timestamp
 * @param {string} token - Symbol
 * @returns {Object} { spot: {}, perp: {} } — zagregowane dane
 */
export function generateMerged(token) {
  const meta = loadMetadata(token)
  if (!meta) return null
  
  const result = {
    generated: Date.now(),
    token,
    spot: {},
    perp: {},
  }
  
  // Pobierz dane z wszystkich źródeł
  const sources = meta.sources || {}
  
  // Agreguj spot
  for (const [exchange, types] of Object.entries(sources)) {
    const spotData = loadData(token, exchange, 'spot', '1h')
    if (spotData.length === 0) continue
    
    for (const row of spotData) {
      const ts = row[0]
      const volume = row[5] || 0
      if (!result.spot[ts]) result.spot[ts] = 0
      result.spot[ts] += volume
    }
  }
  
  // Agreguj perp
  for (const [exchange, types] of Object.entries(sources)) {
    const perpData = loadData(token, exchange, 'perp', '1h')
    if (perpData.length === 0) continue
    
    for (const row of perpData) {
      const ts = row[0]
      const volume = row[5] || 0
      if (!result.perp[ts]) result.perp[ts] = 0
      result.perp[ts] += volume
    }
  }
  
  // Zapisz merged.json
  const mergedPath = path.join(DATA_DIR, token.toUpperCase(), 'merged.json')
  fs.writeFileSync(mergedPath, JSON.stringify(result, null, 2))
  
  return result
}