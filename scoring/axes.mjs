// ═══════════════════════════════════════════════════════════════════════
// Serwerowy punkt wejścia do kanonicznej matematyki osi (karta t_481e93a8).
//
// ⚠️ TEN PLIK NIE ZAWIERA JUŻ WZORÓW — jest tylko re-eksportem.
//    Jedyna implementacja `computeAxes` / `aggregate` / `TF_W` mieszka
//    w `<REPO>/src/axes-canonical.mjs` (plik źródłowy frontendu), importowanym
//    przez klienta (src/scoringCore.js → calcThreeAxes) i przez serwer
//    (refresh.mjs, score_cache.mjs, score_cache_selftest.mjs).
//
//    Powód: do 2026-12-01 istniały DWIE implementacje 3 osi — serwerowa tutaj
//    i kliencka w src/scoringCore.js — i rozjechały się (trend dzielił przez 1.5,
//    flow mapował clamp(z,−3,3)/3 zamiast z×25, do tego klient miał własne
//    fallbacki: procent od EMA50 i SMA20/50). Ten sam token pokazywał inne osie
//    w tabeli (batch) i w karcie rynku (liczonej lokalnie). Teraz wzór jest
//    fizycznie jeden — nie da się go „zsynchronizować inaczej”.
//
//    Kontrola zgodności: `<REPO>/verify/axes_parity.mjs` (grid wejść + 179
//    tokenów × 4 TF z prawdziwych świec PROD). Zmiana wzoru = zmiana TYLKO
//    `src/axes-canonical.mjs` + przebudowa `dist` (`<REPO>/verify/build_dist.sh`).
// ═══════════════════════════════════════════════════════════════════════

import { computeAxes, aggregate, TF_W, round2 } from '../src/axes-canonical.mjs';

export { computeAxes, aggregate, TF_W, round2 };

export default { computeAxes, aggregate, TF_W, round2 };
