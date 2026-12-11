#!/usr/bin/env node
// tools/parity/attribute_diff.mjs
//
// Atribucja rozjazdow LEGACY vs NEW w oparciu o ten sam fixture co score_snapshot.mjs.
//
// Buduje "counterfactual" model: replikuje SILNIK NOWY (src/scoringEngine.js) i kolejno
// wlacza pojedyncze cechy zachowania LEGACY (src/ScreenerTable.jsx):
//   N1  mnozniki per-token  getXXMultiplier(symbol) zamiast wag 1.0 z configu
//   N2  legacy mapowanie wariantow RSI + getRSIVariantStats (wr<50 => wariant pomijany)
//   N3  legacy znak Bollingera (C2_LowerLong / C4_PositionPercent odwrotne vs backend)
//   N4  wszystkie trzy naraz (= pelny legacy)
//
// UWAGA (po naprawie 2026-11-26): backend BB ma teraz znaki zgodne z JSX (mean-reversion
// dla C2/C4), a kierunek RSI w silniku nowym wynika ze znaku sygnalu (nie z wymuszonego
// 'BUY'). Model ponizej odtwarza te nowe zachowanie: 'bbJsx' przestaje zmieniać znak
// (flip C2/C4 = backend przed naprawa), a rsiMode 'new' = kierunek ze znaku.
//
// N0 (sam nowy silnik) musi dokladnie zgadzac sie z aggregateAllVariantsWithConfig —
// inaczej model bylby wazny i wyniki nie mialoby sensu.
//
// Ten sam model odtwarza rozjazdy z golden_before.json (mean|d| i max|d| musza sie zgadzac).
//
// Deterministyczny: zero Date.now()/random.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as BK from '../../src/indicator-scoring-backend.js';
import { getBBMultiplier } from '../../src/bb-stats.js';
import { getRSIMultiplier, getRSIVariantStats } from '../../src/rsi-stats.js';
import { getSMAMultiplier } from '../../src/sma-stats.js';
import { getVWAPMultiplier } from '../../src/vwap-stats.js';
import { getTDMultiplier } from '../../src/td-stats.js';
import { getOBVMultiplier } from '../../src/obv-stats.js';
import { getADLMultiplier } from '../../src/adl-stats.js';
import { getPSARMultiplier } from '../../src/psar-stats.js';
import { getPIVOTMultiplier } from '../../src/pivot-stats.js';
import {
  DEFAULT_SCORING_CONFIG,
  aggregateAllVariantsWithConfig,
  calcTFScoreWithConfig,
} from '../../src/scoringEngine.js';
import { legacyCalcTFScore } from './legacyScore.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');

const indicators = JSON.parse(fs.readFileSync(path.join(FIX, 'indicators.json'), 'utf8'));
const ohlcv = JSON.parse(fs.readFileSync(path.join(FIX, 'ohlcv_2400.json'), 'utf8'));

const TFW = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 };

// mapowanie wariantow RSI -> klucz statystyk (legacy: src/ScreenerTable.jsx)
const LEG_MAP = {
  R11_HiddenBullish: 'Div',
  R14_HiddenBearish: 'Div',
  R15_ExplicitBullish: 'Div',
  R16_ExplicitBearish: 'Div',
  R1_Signal: 'Signal',
  R2_Above50: 'Cross_50',
  R5_Momentum: 'Momentum',
  R6_MomentumStrong: 'Momentum',
  R7_AlignedBull: 'Div',
  R8_AlignedBear: 'Div',
  R9_Slope: 'Momentum',
  R10_SlopeStrong: 'Momentum',
  R13_Position: 'Signal',
};
// mapowanie wariantow RSI -> klucz statystyk (nowy: src/scoringEngine.js)
const NEW_MAP = {
  R1_Signal: 'Signal',
  R2_Above50: 'Cross_50',
  R3_Bearish: 'Cross_50',
  R4_Bullish: 'Cross_50',
  R5_Momentum: 'Momentum',
  R6_MomentumStrong: 'Momentum',
  R7_AlignedBull: 'MA_Cross',
  R8_AlignedBear: 'MA_Cross',
  R9_Slope: 'Momentum',
  R10_SlopeStrong: 'Momentum',
  R11_HiddenBullish: 'Div',
  R14_HiddenBearish: 'Div',
  R15_ExplicitBullish: 'Div',
  R16_ExplicitBearish: 'Div',
};

const MULTS = {
  bb: getBBMultiplier,
  rsi: getRSIMultiplier,
  sma: getSMAMultiplier,
  vwap: getVWAPMultiplier,
  td: getTDMultiplier,
  obv: getOBVMultiplier,
  adl: getADLMultiplier,
  psar: getPSARMultiplier,
  pivot: getPIVOTMultiplier,
};

function calcTF(ind, price, sym, tf, opts) {
  const { perTokenMult = false, rsiMode = 'new', bbFlipped = false } = opts;
  let buy = 0;
  let sell = 0;
  const m = (k) => (perTokenMult ? MULTS[k](sym) : 1.0);
  const add = (val, mult) => {
    const s = val * mult;
    if (s > 0) buy += s;
    else if (s < 0) sell += Math.abs(s);
  };

  // BB — backendowa wersja. Po naprawie 2026-11-26 znaki C2/C4 sa zgodne z JSX
  // (mean-reversion). 'bbFlipped' odwzorowuje backend PRZED naprawa (odwrócony znak).
  for (const [k, v] of Object.entries(BK.calcBBVariants(ind, price))) {
    if (k === 'percentB' || typeof v !== 'number') continue;
    let val = v;
    if (bbFlipped) {
      if (k === 'C2_LowerLong') val = -v;
      if (k === 'C4_PositionPercent') val = -v;
    }
    add(val, m('bb'));
  }

  // RSI
  const map = rsiMode === 'legacy' ? LEG_MAP : NEW_MAP;
  for (const [k, v] of Object.entries(BK.calcRSIVariants(ind))) {
    if (k === 'R12_AvgRsi' || typeof v !== 'number') continue;
    let dir = null;
    const mv = map[k];
    if (rsiMode === 'forcedBuy') {
      // Backend/silnik PRZED naprawa 2026-11-26: zmapowany wariant => wymuszony 'BUY'.
      if (mv) dir = 'BUY';
    } else if (rsiMode === 'legacy') {
      if (mv) {
        const st = getRSIVariantStats(sym, mv, tf);
        if (st) {
          if (st.wr < 50) continue; // wariant bez przewagi (wr<50) => waga 0
          dir = st.direction;
        }
      }
    }
    // 'new' (domyślnie): kierunek ze znaku sygnału — jak w silniku legacy fallback.
    if (!dir) dir = v >= 0 ? 'BUY' : 'SELL';
    const s = v * m('rsi');
    if (dir === 'BUY') buy += Math.abs(s);
    else sell += Math.abs(s);
  }

  const g = (vals, key) => {
    for (const [k, v] of Object.entries(vals)) {
      if (typeof v !== 'number') continue;
      add(v, m(key));
    }
  };
  g(BK.calcSMAVariants(ind, price), 'sma');
  g(BK.calcVWAPVariants(ind, price), 'vwap');
  g(BK.calcTDVariants(ind), 'td');
  g(BK.calcOBVVariants(ind), 'obv');
  g(BK.calcADLVariants(ind), 'adl');
  g(BK.calcPSARVariants(ind, price), 'psar');
  g(BK.calcPIVOTVariants(ind, price), 'pivot');

  return Math.round((buy - sell) * 100) / 100;
}

function agg(tok, type, opts) {
  const tfs = type === 'scalp' ? ['15m', '1h'] : ['3h', '1d'];
  let wt = 0;
  for (const tf of tfs) {
    const ind = indicators[tok] && indicators[tok][tf];
    if (!ind || !Object.keys(ind).length) continue;
    const price = ohlcv[tok] && ohlcv[tok]['15m'] ? ohlcv[tok]['15m'].at(-1)[4] : 0;
    wt += calcTF(ind, price, tok, tf, opts) * TFW[tf];
  }
  return Math.round(wt * 100) / 100;
}

function base(tok, type) {
  const price = ohlcv[tok] && ohlcv[tok]['15m'] ? ohlcv[tok]['15m'].at(-1)[4] : 0;
  return aggregateAllVariantsWithConfig(
    { _raw: indicators[tok] },
    type,
    tok,
    price,
    DEFAULT_SCORING_CONFIG
  ).total;
}

const tokens = Object.keys(indicators).filter((t) => Object.keys(indicators[t] || {}).length);

// --- N0: model musi dokladnie odtwarzac silnik nowy ---
let sanity = 0;
for (const t of tokens) {
  for (const ty of ['scalp', 'swing']) {
    if (agg(t, ty, {}) !== base(t, ty)) sanity++;
  }
}
console.log(`N0 sanity (model = silnik nowy, musi być 0): ${sanity}`);
if (sanity !== 0) {
  console.error('BŁĄD: model counterfactual nie odtwarza silnika nowego — wyniki bez sensu.');
  process.exit(1);
}

function stats(opts) {
  let sum = 0;
  let maxd = 0;
  let n = 0;
  for (const t of tokens) {
    for (const ty of ['scalp', 'swing']) {
      const d = Math.abs(agg(t, ty, opts) - base(t, ty));
      sum += d;
      maxd = Math.max(maxd, d);
      n++;
    }
  }
  return { mean: sum / n, max: maxd };
}

const FULL = { perTokenMult: true, rsiMode: 'legacy', bbFlipped: false };
const full = stats(FULL);

console.log('');
console.log('=== WKLAD POJEDYNCZYCH CECH LEGACY (liczone względem silnika nowego) ===');
const rows = [
  ['N1 mnożniki per-token', { perTokenMult: true }],
  ['N2 legacy RSI (map+stats)', { rsiMode: 'legacy' }],
  ['N3 backend BB przed naprawą (odwrócony C2/C4)', { bbFlipped: true }],
  ['N4 RSI wymuszony BUY (przed naprawą)', { rsiMode: 'forcedBuy' }],
];
for (const [name, opts] of rows) {
  const s = stats(opts);
  console.log(
    name.padEnd(30) +
      `mean|d|=${s.mean.toFixed(3).padStart(9)}` +
      `  max|d|=${s.max.toFixed(2).padStart(8)}`
  );
}
console.log(
  'N5 pełny legacy'.padEnd(30) +
    `mean|d|=${full.mean.toFixed(3).padStart(9)}` +
    `  max|d|=${full.max.toFixed(2).padStart(8)}`
);

console.log('');
console.log('=== LEAVE-ONE-OUT (z pełnego legacy) ===');
for (const [label, mod] of [
  ['bez mnożników per-token', { perTokenMult: false, rsiMode: 'legacy', bbFlipped: false }],
  ['bez legacy RSI', { perTokenMult: true, rsiMode: 'new', bbFlipped: false }],
  ['bez odwróconego znaku BB', { perTokenMult: true, rsiMode: 'legacy', bbFlipped: false }],
]) {
  const s = stats(mod);
  console.log(
    label.padEnd(30) +
      `mean|d|=${s.mean.toFixed(3).padStart(9)}` +
      `  max|d|=${s.max.toFixed(2).padStart(8)}` +
      `  (spadek mean vs pełny legacy: ${(full.mean - s.mean).toFixed(3)})`
  );
}

// --- rozklad rozjazdu per wskaznik (signed: new - legacy), wazony wagami TF ---
console.log('');
console.log('=== ROZŁAD ROZJAZDU (new - legacy) WG WSKAŹNIKA, WAŻONY WAGAMI TF ===');
const perInd = {};
const perVar = {};
for (const tok of tokens) {
  const price = ohlcv[tok] && ohlcv[tok]['15m'] ? ohlcv[tok]['15m'].at(-1)[4] : 0;
  for (const type of ['scalp', 'swing']) {
    const tfs = type === 'scalp' ? ['15m', '1h'] : ['3h', '1d'];
    for (const tf of tfs) {
      const ind = indicators[tok][tf];
      if (!ind || !Object.keys(ind).length) continue;
      const L = legacyCalcTFScore(ind, price, tok, tf);
      const N = calcTFScoreWithConfig(ind, price, tok, tf, DEFAULT_SCORING_CONFIG);
      const w = TFW[tf];
      const sgn = (d) =>
        d.direction ? (d.direction === 'BUY' ? Math.abs(d.score) : -Math.abs(d.score)) : d.score;
      const Lm = new Map(L.details.map((d) => [d.indicator + '|' + d.variant, d]));
      const Nm = new Map(N.details.map((d) => [d.indicator + '|' + d.variant, d]));
      for (const k of new Set([...Lm.keys(), ...Nm.keys()])) {
        const d = (sgn(Nm.get(k) || { score: 0 }) - sgn(Lm.get(k) || { score: 0 })) * w;
        const ik = k.split('|')[0];
        perInd[ik] = (perInd[ik] || 0) + d;
        perVar[k] = (perVar[k] || 0) + d;
      }
    }
  }
}
for (const [k, v] of Object.entries(perInd).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))) {
  console.log(k.padEnd(8) + v.toFixed(2).padStart(11));
}
console.log('');
console.log('=== TOP 15 WARIANTÓW ===');
for (const [k, v] of Object.entries(perVar).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 15)) {
  console.log(k.padEnd(30) + v.toFixed(2).padStart(11));
}
