# Screener Audit — Checkpoint 2026-08-23

## Stan wdrożenia

| Component | Wersja | Data | Uwagi |
|-----------|--------|------|--------|
| VPS bundle (live) | `index-CQH2HDdV.js` | Aug 20 19:01 | Zdeployowany na VPS |
| Lokalny build | `index-CUfSLp88.js` | Aug 22 | Niezdeployowany |
| Git commit | `f6eb4a2` | Aug 22 | "VWAP fix: % of price" |
| Stats files (VPS) | 9 plików | Aug 22 | ✅ Wszystkie obecne |

## Stan stats files (37,007 wpisów na VPS `/root/src/`)

| Plik | Wpisy |
|------|-------|
| sma-stats.js | ~4,460 |
| rsi-stats.js | ~7,204 |
| vwap-stats.js | ~3,317 |
| bb-stats.js | ~4,488 |
| pivot-stats.js | ~4,711 |
| td-stats.js | ~3,851 |
| obv-stats.js | ~2,805 |
| adl-stats.js | ~2,244 |
| psar-stats.js | ~3,927 |
| **RAZEM** | **~37,007** |

Format: `'TOKEN_variant_TF': { mult: 1.27, wr: 55.4, n: 234 }`

## Stan funkcji raportu (NIEAKTUALNY ⚠️)

**Frontend button:** `App.jsx:648-673` — woła `/generate-report` POST + `/report-status` polling

**Backend (`server.js:4874-5394+`):** UŻYWA STAREJ LOGIKI

### Stare funkcje w raporcie:

1. **`calcScore()`** (server.js) — prosty scoring SMA12/RSSI/VWAP:
   - RSI <30 → +3, >70 → -3
   - RSI <40 → +1, >60 → -1
   - SMA hierarchia (12>36>98) → +5
   - VWAP above/below → ±3
   - **NIE używa mnożników z stats files!**

2. **`calcTrendChange()`** (server.js) — trend change bez multiplierów:
   - RSI divergence (old, binary BULLISH/BEARISH)
   - OBV divergence (old, binary)
   - Stochastic thresholds
   - BB position
   - Pivots
   - **NIE używa nowych wariantów z multiplierów!**

3. **`calcTrendStrength()`** (server.js) — trend strength bez multiplierów:
   - SMA Golden/Death cross
   - ADL direction
   - PSAR BUY/SELL
   - TD Sequential counts
   - **NIE używa per-token stats!**

### Co raport POWINIEN zawierać (po aktualizacji):

1. **Scoring Scalp/Swing** z nowego systemu (per-token-per-variant-per-TF multipliers)
2. **Top warianty** z najwyższymi multiplierami
3. **Aggregacja MAX** między TF (Scalp: 15m+1h+3h, Swing: 1h+3h+1d)
4. **Direction separation** — każdy wariant idzie albo do BUY albo do SELL
5. **Signal strength** w skali ±1.0 (nie hardcoded +3/-3)

## Task: Aktualizacja funkcji raportu

**Cel:** Zaktualizować scoring w raporcie żeby używał nowego systemu mnożników.

**Kroki:**
1. Zaimportować stats files do server.js (lub czytać z `/root/src/*-stats.js`)
2. Zastąpić `calcScore()` → nowy `calcScalpScore()` z mnożnikami
3. Zastąpić `calcTrendChange()` → nowy `calcSwingScore()` z mnożnikami
4. Zastąpić `calcTrendStrength()` → integracja z nowym signal scoring
5. Dodać top variants w raporcie (pokazanie najsilniejszych wariantów per token)
6. Użyć nowego formatu sygnałów ±1.0 zamiast hardcoded bins

## Raport v2.0 — Specyfikacja (Bill + Dev + PM synthesis)

### Format wyjściowy JSON:
```json
{
  "generatedAt": "2026-08-23T10:00:00Z",
  "sortMode": "combined",  // scalp | swing | combined
  "tokens": [
    {
      "rank": 1,
      "symbol": "BTCUSDT",
      "superScore": 78,
      "superScoreScalp": 82,
      "superScoreSwing": 71,
      "direction": "long",  // long | short | neutral
      "breakdown": { "BB": 81, "RSI": 74, "SMA": 90, "VWAP": 85, "PIVOT": 69, "TD": 77, "OBV": 82, "ADL": 71, "PSAR": 78 },
      "marketContext": {
        "price": 67234.50,
        "priceChange24h": 2.34,
        "volume24h": 1234567890,
        "volumeVs7d": 1.45,
        "fundingRate": 0.00012,
        "openInterest": 9876543210,
        "volatilityBand": "compressed"
      },
      "tradeSetup": {
        "scalp": { "direction": "long", "confidence": 82, "entryZone": "67100-67400", "trigger": "BB squeeze + RSI oversold on 3H", "tp": "67800", "sl": "66800", "rrRatio": 1.75 },
        "swing": { "direction": "long", "confidence": 71, "entryZone": "66500-67200", "trigger": "SMA golden cross + ADX trend", "tp": "69000", "sl": "65500", "rrRatio": 2.1 }
      }
    }
  ],
  "metadata": { "totalTokens": 177, "version": "2.0" }
}
```

### Decyzje PM:
1. Direction conflict → MAX bierze score z najsilniejszym kierunkiem; przy równości → neutral
2. Trade Setup TP/SL → BB/Kijun + ATR (dane z candles)
3. Cache → 5 min TTL + /report-refresh endpoint
4. Usunięte: sessions, orderbook, ichimoku, stare trade setups
5. Bill chce interpretację → "volume: 1.2B (3x 7d avg)"

### Implmementacja: Dev (deleg_ce626060) — w toku
- Watchdog: cron job 802649791f6d (co 2h)

### NIE dotykać:
- Frontend button (działa poprawnie)
- Polling mechanism (działa poprawnie)
- Report storage/download (działa poprawnie)
