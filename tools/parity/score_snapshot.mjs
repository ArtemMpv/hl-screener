#!/usr/bin/env node
// tools/parity/score_snapshot.mjs
//
// Harness parytetu scoringu HL Screener: porównuje DWA silniki scoringu
//   (A) LEGACY  -> tools/parity/legacyScore.mjs  (port calcTFScore z src/ScreenerTable.jsx)
//   (B) NOWY    -> src/scoringEngine.js           (calcTFScoreWithConfig / aggregateAllVariantsWithConfig)
//
// Wejście (offline, bez sieci i bez VPS):
//   tools/parity/fixtures/indicators.json  — prawdziwe odpowiedzi /indicators z produkcji
//   tools/parity/fixtures/ohlcv_2400.json  — świece (600 barów/TF)
//
// Wyjście:
//   tools/parity/golden_before.json  — {TOKEN: {legacy:{scalp,swing}, new:{scalp,swing}, diff:{scalp,swing}}}
//   stdout                          — tabela rozjazdów + podsumowanie
//
// Deterministyczny: zero Date.now()/random w wynikach.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { legacyAggregateAllVariants } from './legacyScore.mjs';
import { aggregateAllVariantsWithConfig, DEFAULT_SCORING_CONFIG } from '../../src/scoringEngine.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const OUT = path.join(HERE, 'golden_before.json');

const TFS = ['15m', '1h', '3h', '1d'];
const TYPES = ['scalp', 'swing'];

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

const indicators = loadJson(path.join(FIX, 'indicators.json'));
const ohlcv = loadJson(path.join(FIX, 'ohlcv_2400.json'));

// --- cena tokenu ---
// Produkcyjnie ScreenerTable używa JEDNEJ ceny (metrics.currentPrice) dla wszystkich TF.
// W fixture nie ma pola currentPrice, więc odtwarzamy ją z ohlcv: ostatni close 15m
// (najdrobnzy interwał = najświeższa cena). Dla kontroli odtwarzamy też cenę z samego
// wskaźnika pivot/priceVsPivot i raportujemy rozbieżność.
// backend/server.js (pivot block):
//   pp = (H+L+C)/3 z OSTATNIEGO baru, range = prevHigh - prevLow
//   r2 = pp + range,  priceVsPivot = (currentPrice - pp) / range
//   => currentPrice = pp + priceVsPivot * (r2 - pp)
function derivePriceFromIndicator(ind) {
  if (!ind || ind.pivot == null || ind.r2 == null || ind.priceVsPivot == null) return null;
  const pp = parseFloat(ind.pivot);
  const range = parseFloat(ind.r2) - pp;
  if (!Number.isFinite(pp) || !Number.isFinite(range) || range === 0) return null;
  return pp + parseFloat(ind.priceVsPivot) * range;
}

function lastClose(token, tf) {
  const series = ohlcv[token] && ohlcv[token][tf];
  if (!Array.isArray(series) || series.length === 0) return null;
  const v = parseFloat(series[series.length - 1][4]);
  return Number.isFinite(v) ? v : null;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

const results = {};
const rows = [];
const skipped = [];

for (const token of Object.keys(indicators).sort()) {
  const perToken = indicators[token] || {};
  const tfs = {};
  let hasAny = false;
  for (const tf of TFS) {
    const ind = perToken[tf];
    if (ind && Object.keys(ind).length > 0) {
      tfs[tf] = ind;
      hasAny = true;
    }
  }
  if (!hasAny) {
    skipped.push(token);
    continue;
  }

  const price = lastClose(token, '15m') ?? lastClose(token, '1h') ?? lastClose(token, '1d');
  if (price == null) {
    skipped.push(`${token} (brak ceny w ohlcv)`);
    continue;
  }

  // Kontrola spójności fixture: cena odtworzona ze wskaźników vs close z ohlcv
  const derived = derivePriceFromIndicator(tfs['15m']);
  const priceDeltaPct =
    derived != null && Number.isFinite(derived) && price !== 0
      ? ((derived - price) / price) * 100
      : null;

  const allIndicators = { _raw: tfs };

  const legacy = {};
  const fresh = {};
  for (const type of TYPES) {
    const l = legacyAggregateAllVariants(allIndicators, type, token, price);
    const n = aggregateAllVariantsWithConfig(allIndicators, type, token, price, DEFAULT_SCORING_CONFIG);
    legacy[type] = round2(l.total);
    fresh[type] = round2(n.total);
  }

  const diff = {};
  for (const type of TYPES) {
    diff[type] = round2(fresh[type] - legacy[type]);
  }

  results[token] = { legacy, new: fresh, diff };

  rows.push({
    token,
    price,
    derivedPrice: derived,
    priceDeltaPct,
    legacy,
    new: fresh,
    diff,
    maxAbsDiff: Math.max(Math.abs(diff.scalp), Math.abs(diff.swing)),
  });
}

// --- zapis golden_before.json (deterministycznie, klucze posortowane) ---
const golden = {};
for (const token of Object.keys(results).sort()) {
  golden[token] = results[token];
}
fs.writeFileSync(OUT, JSON.stringify(golden, null, 2) + '\n');

// --- tabela rozjazdów (|diff| malejąco) ---
rows.sort((a, b) => b.maxAbsDiff - a.maxAbsDiff || a.token.localeCompare(b.token));

const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);
const fmt = (v) => (v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2));

console.log('=== HL Screener — parity snapshot: LEGACY (ScreenerTable.jsx) vs NEW (scoringEngine.js) ===');
console.log(`źródło wskaźników: tools/parity/fixtures/indicators.json`);
console.log(`źródło świec      : tools/parity/fixtures/ohlcv_2400.json`);
console.log(`config NEW        : DEFAULT_SCORING_CONFIG (wskaźniki 1.0, TF 15m=1 1h=2 3h=3 1d=5)`);
console.log(`tokeni w snapshot  : ${Object.keys(results).length}${skipped.length ? ` (pominięte: ${skipped.join(', ')})` : ''}`);
console.log('');
console.log(pad('TOKEN', 8) + padL('price', 12) + padL('d cena%', 9) +
            padL('LEG scalp', 11) + padL('NEW scalp', 11) +
            padL('d scalp', 9) + padL('LEG swing', 11) + padL('NEW swing', 11) + padL('d swing', 9) + padL('MAX|d|', 9));
console.log('-'.repeat(8 + 12 + 9 + 11 + 11 + 9 + 11 + 11 + 9 + 9));
for (const r of rows) {
  console.log(
    pad(r.token, 8) +
    padL(r.price, 12) +
    padL(r.priceDeltaPct == null ? 'n/a' : `${r.priceDeltaPct.toFixed(3)}%`, 9) +
    padL(r.legacy.scalp.toFixed(2), 11) +
    padL(r.new.scalp.toFixed(2), 11) +
    padL(fmt(r.diff.scalp), 9) +
    padL(r.legacy.swing.toFixed(2), 11) +
    padL(r.new.swing.toFixed(2), 11) +
    padL(fmt(r.diff.swing), 9) +
    padL(r.maxAbsDiff.toFixed(2), 9)
  );
}

// --- podsumowanie ---
const allDiffs = rows.flatMap((r) => [r.diff.scalp, r.diff.swing]);
const absDiffs = allDiffs.map(Math.abs);
const overThreshold = absDiffs.filter((d) => d > 0.01).length;
const meanAbs = absDiffs.length ? absDiffs.reduce((a, b) => a + b, 0) / absDiffs.length : 0;
const maxAbs = absDiffs.length ? Math.max(...absDiffs) : 0;
const signedMean = allDiffs.length ? allDiffs.reduce((a, b) => a + b, 0) / allDiffs.length : 0;
const tokensOver = rows.filter((r) => r.maxAbsDiff > 0.01).length;

console.log('');
console.log('=== PODSUMOWANIE ===');
console.log(`tokeni                     : ${rows.length}`);
console.log(`porównania (token × typ)   : ${allDiffs.length}`);
console.log(`rozjazdy |diff| > 0.01     : ${overThreshold}`);
console.log(`tokeny z |diff| > 0.01     : ${tokensOver} / ${rows.length}`);
console.log(`średni |diff|              : ${meanAbs.toFixed(4)}`);
console.log(`max |diff|                 : ${maxAbs.toFixed(4)}`);
console.log(`średni diff (ze znakiem)   : ${signedMean >= 0 ? '+' : ''}${signedMean.toFixed(4)}`);
const priceDeltas = rows.map((r) => r.priceDeltaPct).filter((v) => v != null);
if (priceDeltas.length) {
  const maxPriceDelta = Math.max(...priceDeltas.map(Math.abs));
  console.log(`max |rozbieżność ceny|     : ${maxPriceDelta.toFixed(3)}%  (ohlcv close 15m vs cena odtworzona z pivot/priceVsPivot)`);
}
console.log(`zapisano                   : ${path.relative(process.cwd(), OUT)}`);
