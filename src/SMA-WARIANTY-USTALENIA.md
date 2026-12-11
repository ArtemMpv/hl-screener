# SMA — Pełne ustalenia wariantów i strategii

## Data: 2026-08-19
## Status: W trakcie ustalania — kompresja sesji

---

## 1. Core: 3 linie SMA

| Linia | Okres | Zastosowanie |
|-------|-------|--------------|
| SMA12 | 12 | Sygnały krótkoterminowe (Scalp: 15m, 1h) |
| SMA36 | 36 | Sygnały średnioterminowe (Swing: 3h, 1d) |
| SMA98 | 98 | Sygnały długoterminowe, kontekst |

---

## 2. Warianty sygnałów SMA — 14 UNIKALNYCH

**Historia**: 8 było w kodzie + 7 nowych (slope, priceVsAll, smaStack, cross36_98) = 14 unikalnych
(`cross` z kodu = `cross12_36` z propozycji = ten sam wariant)

| # | Wariant | Opis | Geometria |
|---|---------|------|-----------|
| 1 | distLong3 | Cena >3% od SMA | dist > 3% → LONG |
| 2 | distLong2 | Cena 2-3% od SMA | dist 2-3% → LONG |
| 3 | distShort3 | Cena >3% od SMA | dist > 3% → SHORT |
| 4 | distShort2 | Cena 2-3% od SMA | dist 2-3% → SHORT |
| 5 | distLong3Swing | LONG >3% na TF swing (3H/1D) | dist > 3% na swing TF |
| 6 | direction | Kierunek 3-SMA stack | SMA12>SMA36>SMA98 → UP |
| 7 | priceVs | Cena vs SMA12 | price > SMA12 → LONG |
| 8 | cross | Golden/Death Cross SMA12×SMA36 | GC → LONG, DC → SHORT |
| 9 | slope12 | Nachylenie SMA12 | slope > 0 → LONG |
| 10 | slope36 | Nachylenie SMA36 | slope > 0 → LONG |
| 11 | slope98 | Nachylenie SMA98 | slope > 0 → LONG |
| 12 | priceVsAll | Cena vs wszystkie 3 SMA | silny LONG jeśli > wszystkie |
| 13 | smaStack | Układ SMA stack | 12>36>98升 → silny LONG |
| 14 | cross36_98 | Przecięcie SMA36 / SMA98 | GC → LONG, DC → SHORT |

**Kod**: `/root/src/sma-stats.js` na VPS ${VPS_HOST}

---

## 5. Framework testowy

### Punktacja — SIŁA SYGNAŁU CIĄGŁA (nie binarna)
Każdy wariant ma sygnał o sile zależnej od odległości od progu:
```
score = siła_sygnału × multiplier
```
np. RSI próg=50: RSI=45→siła=0.2, RSI=20→siła=0.9
np. SMA distance: 1% od SMA=słaby, 5%=silny

### TF (Timeframes)
- **Scalp**: 15m + 1h + 3h (3h jako kontekst)
- **Swing**: 3h + 1d + 1h (1h jako kontekst)

### Sygnał per wariant × TF
Każdy wariant na danym TF daje `signal_strength × multiplier`
np. SMA_distLong3 × mult(BTC) × signal_strength

### AGREGACJA TF — SUMA WSZYSTKICH TF
- **Scalp**: 15m + 1h + 3h (3h jako kontekst)
- **Swing**: 3h + 1d + 1h (1h jako kontekst)

Obie стороны = SUMA wszystkich wariantów ze wszystkich TF w zestawie.

### Framework testowy
```
1. Dla każdego tokena (231 aktywnych)
   × każdy wariant
   × każdy TF (15m, 1h, 3h, 1d)
2. Oblicz signal_strength (ciągła wartość)
3. multiplier = 1.0 + (WR - 50) * 0.05
4. final_score = Σ signal_strength(variant, TF) × multiplier(token, variant)
   (sumujemy wszystkie TF z zakresu Scalp/Swing)
```

### Formuła mnożnika
```
WR 50% → mult 1.00
WR 55% → mult 1.25
WR 60% → mult 1.50
WR 65% → mult 1.75
WR 70% → mult 2.00
...
```

---

## 6. Pliki projektu (lokalizacja do sprawdzenia)

```
Screener-Classic/src/
  sma-stats.js      ← źródło prawdy o wariantach SMA
  rsi-stats.js
  vwap-stats.js
  bb-stats.js
  obv-stats.js
  adl-stats.js
  psar-stats.js
  td-stats.js
  pivot-stats.js
```

VPS: ${VPS_HOST} (root, SSH bez klucza publicznego — hasło)

---

## 7. Następne kroki

- [ ] Zlokalizować projekt Screener-Classic na VPS lub lokalnie
- [ ] Sprawdzić aktualną zawartość sma-stats.js (ile jest wariantów w kodzie)
- [ ] Zaimplementować 7 dodanych wariantów w sequencerze
- [ ] Uruchomić backtest na VPS dla wszystkich 231 tokenów
- [ ] Wygenerować mnożniki i zapisać do sma-stats.js

---

## 8. 9 wskaźników w systemie

| # | Wskaźnik | Ma mnożniki? |
|---|----------|--------------|
| 1 | SMA | TAK (per-token) |
| 2 | RSI | TAK (rsi-stats.js) |
| 3 | VWAP | NIE |
| 4 | BB (Bollinger Bands) | TAK (bb-stats.js) |
| 5 | PIVOT | NIE |
| 6 | TD Sequential | TAK (td-stats.js) |
| 7 | OBV | NIE |
| 8 | ADL | TAK (adl-stats.js) |
| 9 | PSAR | TAK (psar-stats.js) |

---

## 9. Zasady pracy

- **Przed zmianą**: git commit lokalny
- **Deploy**: scp na VPS, `systemctl restart hl-server` (NIE `pkill -HUP node`)
- **Backup**: 5 ostatnich Server.js, 3 deploy, 2 full
- **Odpowiedzi**: JEDNO pytanie na raz

---

*Document zapisany przez Hermesa po kompresji sesji 2026-08-19*
