'use strict';

// ═══════════════════════════════════════════════════════════════════
// SILNIK SCORINGU PO STRONIE SERWERA (Node).
//
// Cel: score ma być dostępny NATYCHMIAST po wejściu w tabelę, bez pętli
// 716 żądań w przeglądarce. Ten moduł liczy to samo, co front, bo korzysta
// z tego samego rdzenia (`src/scoringCore.js` przez `src/scoringEngine.js`).
//
// Nie zawiera własnej logiki wskaźników — to tylko warstwa wywołania.
// ═══════════════════════════════════════════════════════════════════

import {
  aggregateAllVariantsWithConfig,
  DEFAULT_SCORING_CONFIG,
} from '../src/scoringEngine.js';

/**
 * Cena do scoringu: ostatnie zamknięcie z 15m (najdrobniejszy TF),
 * fallback 1h, potem 1d.
 *
 * @param {object} indicators mapa {tf: suroweWskazniki}
 * @returns {number|null}
 */
export function resolvePrice(indicators) {
  if (!indicators) return null;
  for (const tf of ['15m', '1h', '3h', '1d']) {
    const ind = indicators[tf];
    if (ind && ind.close != null) {
      const v = parseFloat(ind.close);
      if (Number.isFinite(v)) return v;
    }
  }
  return null;
}

/**
 * Score jednego tokena.
 *
 * @param {string} token      symbol, np. 'BTC'
 * @param {object} indicators mapa {tf: surowe wskazniki z /indicators}
 * @param {number} [price]    cena; gdy brak, wyliczana z `resolvePrice`
 * @param {object} [config]   konfiguracja scoringu
 * @returns {{token:string, scalp:number, swing:number, price:number|null,
 *            perTf:object, scalpDetail:object, swingDetail:object}}
 */
export function computeForToken(token, indicators, price = null, config = DEFAULT_SCORING_CONFIG) {
  const all = { _raw: { ...(indicators || {}) } };
  const p = price != null ? price : resolvePrice(indicators);
  const scalp = aggregateAllVariantsWithConfig(all, 'scalp', token, p, config);
  const swing = aggregateAllVariantsWithConfig(all, 'swing', token, p, config);
  return {
    token,
    scalp: scalp.total,
    swing: swing.total,
    price: p,
    perTf: { ...(scalp.perTf || {}), ...(swing.perTf || {}) },
    scalpDetail: scalp,
    swingDetail: swing,
  };
}

/**
 * Score wielu tokenów.
 *
 * @param {object} entries mapa {token: {indicators, price?}}
 * @param {object} [config]
 * @returns {object} mapa token → wynik; tokeny bez danych są pomijane
 */
export function computeBatch(entries, config = DEFAULT_SCORING_CONFIG) {
  const out = {};
  if (!entries) return out;
  for (const [token, e] of Object.entries(entries)) {
    if (!e || !e.indicators) continue;
    const hasAny = Object.keys(e.indicators).length > 0;
    if (!hasAny) continue;
    try {
      out[token] = computeForToken(token, e.indicators, e.price ?? null, config);
    } catch (err) {
      out[token] = { token, error: err.message, scalp: null, swing: null };
    }
  }
  return out;
}

export default { computeForToken, computeBatch, resolvePrice, DEFAULT_SCORING_CONFIG };
