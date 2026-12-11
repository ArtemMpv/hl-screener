// SPIECIE SCREENERA (t_e71e552f) — wspolny rejestr RYNEK -> OBSERWACJE.
// ScreenerTable zapisuje tu scalp/swing policzone DLA WIERSZA TABELI RYNEK,
// a rozwinięcie obserwacji je czyta. Zero duplikacji obliczen w UI
// (te same liczby, ta sama sciezka liczenia).
export const marketRegistry = { scalpSwing: {} }

export function publishScalpSwing(symbol, scalp, swing) {
  if (!symbol) return
  marketRegistry.scalpSwing[symbol] = { scalp, swing, ts: Date.now() }
}

export function readScalpSwing(symbol) {
  if (!symbol) return null
  const k = String(symbol)
  return marketRegistry.scalpSwing[k]
    || marketRegistry.scalpSwing[k.toUpperCase()]
    || marketRegistry.scalpSwing[k.toLowerCase()]
    || null
}
