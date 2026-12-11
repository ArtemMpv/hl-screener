
// ═══════════════════════════════════════════════════════════════════════
// HL Screener — KANONICZNA MATEMATYKA TRZECH OSI SCORE.
// JEDYNE ŹRÓDŁO PRAWDY dla wzorów trend / extremity / flow (karta t_481e93a8).
//
// Ten plik jest importowany przez OBIE strony:
//   • serwer:    <REPO>/scoring/axes.mjs  → re-eksport z tego pliku
//                (refresh.mjs → computeAxes(), score_cache.mjs → aggregate())
//   • klient:    src/scoringCore.js     → calcThreeAxes() = adapter + computeAxes()
//
// Dlatego NIE WOLNO kopiować tych wzorów nigdzie indziej. Jeśli wzór musi się
// zmienić — zmienia się TUTAJ, a zgodność serwer↔klient pilnuje
// <REPO>/verify/axes_parity.mjs (grid wejść + 179 tokenów × 4 TF z PROD).
//
// CZYSTA MATEMATYKA, ZERO I/O. Ten plik nie dotyka dysku, bazy ani HTTP.
//
// Osie:
//   trend      — odchylenie ceny od EMA50 mierzone w jednostkach ATR14.
//                tanh() daje naturalne nasycenie: ±1 ATR ≈ ±76, ±2 ATR ≈ ±96.
//                Zakres −100…+100, zero = cena dokładnie na EMA50.
//   extremity  — „jak skrajnie drogo/tanio” wg wstęg Bollingera i RSI14.
//                0.6 × pozycja w kanale BB (pctB przeskalowany do −100…+100)
//              + 0.4 × odchylenie RSI od 50 (przeskalowane do ±100).
//                Zakres −100…+100 (clamp), −100 = dolna wstęga + RSI 0.
//   flow       — wolumen bieżącej zamkniętej świecy vs SMA20 wolumenu,
//                w jednostkach odchylenia standardowego (z-score) × 25.
//                Zakres −100…+100 (clamp), 0 = wolumen równy średniej.
//
// Wszystkie wejścia muszą być skończonymi liczbami; dla braków zwracamy
// neutralne 0 (brak danych nie może udawać trendu).
// ═══════════════════════════════════════════════════════════════════════

/**
 * Liczy trzy osie score z gotowych wskaźników jednego time-frame'u.
 * @param {{close:number, ema50:number, atr14:number, pctB:number,
 *          rsi14:number, vol:number, volSma20:number, volStd20:number}} p
 * @returns {{trend:number, extremity:number, flow:number}} wartości w −100…+100
 */
export function computeAxes({ close, ema50, atr14, pctB, rsi14, vol, volSma20, volStd20 } = {}) {
  const trend = Number.isFinite(atr14) && atr14 > 0
    ? Math.tanh((close - ema50) / atr14) * 100
    : 0;
  const ext = 0.6 * (pctB * 200 - 100) + 0.4 * (rsi14 - 50) * 2;
  const extremity = Math.max(-100, Math.min(100, ext));
  const flow = volStd20 > 0
    ? Math.max(-100, Math.min(100, ((vol - volSma20) / volStd20) * 25))
    : 0;
  return { trend, extremity, flow };
}

/**
 * Zaokrąglenie do 2 miejsc — DOKŁADNIE to samo, czym `refresh.mjs` zapisuje
 * wiersze do `score_cache`. Klient używa tej samej funkcji, żeby liczba
 * policzona lokalnie była identyczna z liczbą z `/api/v1/score/batch`.
 * @param {number} v
 * @returns {number|null}
 */
export function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

/** Wagi time-frame'ów przy agregacji osi (te same co wagi score). */
export const TF_W = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 };

/**
 * Agreguje osie z wielu TF do jednej wartości — średnia ważona wagami TF_W,
 * unormowana przez sumę wag FAKTYCZNIE obecnych TF (brakujący TF nie zaniża).
 * @param {Array<{tf:string, trend:number, extremity:number, flow:number}>} tfRows
 * @returns {{trend:number, extremity:number, flow:number}}
 */
export function aggregate(tfRows) {
  const rows = Array.isArray(tfRows) ? tfRows : [];
  const wsum = rows.reduce((s, r) => s + (TF_W[r.tf] ?? 0), 0) || 1;
  const w = (k) => rows.reduce((s, r) => s + (Number(r[k]) || 0) * (TF_W[r.tf] ?? 0), 0) / wsum;
  return { trend: w('trend'), extremity: w('extremity'), flow: w('flow') };
}

export default { computeAxes, aggregate, TF_W, round2 };
