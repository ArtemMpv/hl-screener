# CHECKPOINT — 2026-08-26
## HL Screener v3 — Kompletny stan stabilny

### Opis
Wersja produkcyjna po wyrównaniu Scalp/Swing scores. Każdy wariant każdego wskaźnika
ma teraz swój własny mnożnik pochodzący z backtestów (nie raw data). Screener działa
poprawnie i Artem jest zadowolony z tej wersji.

---

## Stan repozytorium

### Git (committed: `f6eb4a2` — 2026-08-21)
```
fix: VWAP variants use % of price instead of raw vwapStdDev (was causing 563x scores)
```
- VWAP fix
- drobne poprawki w ScreenerTable.jsx
- Pliki `*-stats.js` zawierały proste, token-level mnożniki (np. `'BTC': { wr: 64.2, mult: 1.71 }`)

### Working directory (niezacommitowane — to jest aktualny stan produkcyjny)
**Data zmian: 2026-08-22/23**

#### Zmiana filozofii mnożników
**PRZED (committed):** mnożnik na poziomie tokena, jeden WR% dla całego tokena
```js
'BTC': { wr: 64.2, mult: 1.71 }  // jeden mnożnik dla całego BTC
```

**AFTER (working directory):** mnożnik na poziomie wariantu × token × timeframe
```js
'BTC_RSI_40_15m': { mult: 1.117, wr: 52.6, n: 3137 },
'BTC_RSI_40_1h':  { mult: 0.965, wr: 49.2, n: 1048 },
'BTC_RSI_45_3h':  { mult: 1.349, wr: 57.7, n: 738 },
// ... każdy wariant × każdy token × każdy timeframe
```

#### Pliki ze zmianami (working directory, niezacommitowane)
| Plik | Linie | Zmiana |
|------|-------|--------|
| `src/rsi-stats.js` | 7400 | Kompletne dane RSI per-wariant × token × TF |
| `src/bb-stats.js` | 4684 | BB mnożniki |
| `src/sma-stats.js` | 4655 | SMA mnożniki |
| `src/vwap-stats.js` | 3513 | VWAP mnożniki |
| `src/td-stats.js` | 4047 | TD mnożniki |
| `src/obv-stats.js` | 3001 | OBV mnożniki |
| `src/pivot-stats.js` | 4907 | PIVOT mnożniki |
| `src/psar-stats.js` | 4123 | PSAR mnożniki |
| `src/adl-stats.js` | 2440 | ADL mnożniki |
| `src/ScreenerTable.jsx` | — | Wyrównanie Scalp/Swing |

**łącznie: ~38,770 linii danych backtestowych**

---

## Wskaźniki — warianty (bez zmian od poprzednich wersji)

### RSI (20 wariantów)
RSI_40, RSI_45, RSI_55, RSI_60, RSI_Cross_50, RSI_Cross_50_Down, RSI_Cross_50_Up,
RSI_Div_10, RSI_Div_20, RSI_Div_30, RSI_AvgRsi, RSI_AvgRsi_40, RSI_AvgRsi_45,
R12_AvgRsi, percentB, RSI_40_Scalp, RSI_45_Scalp, RSI_55_Scalp, RSI_60_Scalp,
RSI_Cross_50_Scalp

### Bollinger Bands (14 wariantów)
BB_A, BB_B, BB_C, BB_D, BB_E, BB_F, BB_Squeeze, BB_A_Scalp, BB_B_Scalp,
BB_C_Scalp, BB_Squeeze_Scalp, BB_A_Buy, BB_B_Buy, BB_Squeeze_Buy

### SMA (10 wariantów)
SMA_A, SMA_B, SMA_C, SMA_D, SMA_A_Scalp, SMA_B_Scalp, SMA_C_Scalp, SMA_A_Buy,
SMA_B_Buy, SMA_C_Buy

### VWAP (6 wariantów)
VWAP_A, VWAP_B, VWAP_C, VWAP_A_Scalp, VWAP_B_Scalp, VWAP_C_Scalp

### TD (6 wariantów)
TD_A, TD_B, TD_C, TD_A_Scalp, TD_B_Scalp, TD_C_Scalp

### OBV (5 wariantów)
OBV_A, OBV_B, OBV_C, OBV_A_Scalp, OBV_C_Scalp

### PIVOT (6 wariantów)
PIVOT_A, PIVOT_B, PIVOT_C, PIVOT_A_Scalp, PIVOT_B_Scalp, PIVOT_C_Scalp

### PSAR (6 wariantów)
PSAR_A, PSAR_B, PSAR_C, PSAR_A_Scalp, PSAR_B_Scalp, PSAR_C_Scalp

### ADL (6 wariantów)
ADL_A, ADL_B, ADL_C, ADL_A_Scalp, ADL_B_Scalp, ADL_C_Scalp

---

## Scoring — aktualny stan

### Formuła
```js
mult = 1.0 + (WR - 50) × 0.05
signal = clamp((raw - mid) / (high - mid), -1, 1)  // USUNIĘTO clamp() w 1b91b57
```

### Agregacja timeframe
- **Scalp:** MAX(15m, 1h, 3h) — wybiera najsilniejszy sygnał z 3 najkrótszych TF
- **Swing:** MAX(1h, 3h, 1D) — wybiera najsilniejszy sygnał z 3 najdłuższych TF

### Sygnał
- Skala ciągła: **-1.0 do +1.0** (bez clamp, wartości mogą przekraczać ±1)
- BUY separowane od SELL (każdy wariant idzie albo w BUY albo w SELL, nigdy oba)

---

## Budowa i deploy

```bash
cd ~/hl-screener-vps-sources
npm run build
scp -r dist/* root@$VPS_HOST:/root/dist/
ssh root@$VPS_HOST "systemctl restart hl-server && nginx -s reload"
```

### Stan produkcji (VPS)
- **URL:** http://${VPS_HOST}:3000
- **Bundle:** `index-CUfSLp88.js` (ze zmian working directory, nie z commita)
- **Backend API:** port 54450
- **Status:** działa poprawnie ✓

---

## Co jeszcze wymaga pracy (backlog)

1. **Report Bill → Artem** — raport musi być zsynchronizowany z nowym scoringiem
   - stare: token-level multipliers
   - nowe: per-variant per-token multipliers
   - Bill zgłosił że "report is useless" (stary scoring + brak macro)

2. **GEX pipeline** — działa niezależnie, nie jest częścią tego checkpointa

3. **Website artem-tattoo** — niezależny projekt, obrazy nadal wymagają konwersji HEIC→JPEG

---

## Snapshot danych (przykładowe wpisy z rsi-stats.js)

```js
// BTC
'BTC_RSI_40_15m':  { mult: 1.117, wr: 52.6, n: 3137 },
'BTC_RSI_40_1h':   { mult: 0.965, wr: 49.2, n: 1048 },
'BTC_RSI_45_15m':  { mult: 1.044, wr: 51.0, n: 5085 },
'BTC_RSI_45_1h':   { mult: 1.008, wr: 50.2, n: 1658 },
'BTC_RSI_55_15m':  { mult: 1.247, wr: 55.4, n: 3622 },
'BTC_RSI_55_1h':   { mult: 1.296, wr: 56.5, n: 1017 },
'BTC_RSI_60_15m':  { mult: 1.268, wr: 55.9, n: 2107 },
'BTC_RSI_60_1h':   { mult: 1.389, wr: 58.6, n: 539 },

// ETH
'ETH_RSI_40_15m':  { mult: 1.082, wr: 51.6, n: 3349 },
'ETH_RSI_45_15m':  { mult: 1.117, wr: 52.3, n: 5242 },
'ETH_RSI_45_1h':   { mult: 0.956, wr: 49.1, n: 1774 },
'ETH_RSI_55_15m':  { mult: 1.296, wr: 56.5, n: 3800 },
'ETH_RSI_55_1h':   { mult: 1.305, wr: 56.6, n: 1089 },

// SOL
'SOL_RSI_40_15m':  { mult: 1.061, wr: 51.2, n: 3150 },
'SOL_RSI_45_15m':  { mult: 1.112, wr: 52.2, n: 5048 },
'SOL_RSI_45_1h':   { mult: 0.965, wr: 49.3, n: 1673 },
'SOL_RSI_55_15m':  { mult: 1.296, wr: 56.5, n: 3655 },
'SOL_RSI_55_1h':   { mult: 1.296, wr: 56.5, n: 1038 },
```

---

## Hash commita do przywrócenia tego stanu
```
f6eb4a2 — stan przed zmianami (starsze, proste mnożniki)
<working directory> — aktualny stan produkcyjny (niezacommitowane)
```

Aby przywrócić dokładnie ten stan: źródła w `~/hl-screener-vps-sources/src/`,
bundle `index-CUfSLp88.js` na VPS `/root/dist/`.
