'use strict';

// Selftest parytetu silnika serwerowego.
// Porównuje `computeForToken` (backend/scoringService.js) ze złotym snapshotem
// `tools/parity/golden_before.json` — to stan po ujednoliceniu rdzenia,
// w którym ścieżka legacy i nowa dają identyczny wynik (0,0000).
//
// Uruchomienie: node backend/scoringService_selftest.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { computeForToken } from './scoringService.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, '..', 'tools', 'parity', 'fixtures');
const GOLD = join(HERE, '..', 'tools', 'parity', 'golden_before.json');

const indicators = JSON.parse(readFileSync(join(FIX, 'indicators.json'), 'utf8'));
const ohlcv = JSON.parse(readFileSync(join(FIX, 'ohlcv_2400.json'), 'utf8'));
const golden = JSON.parse(readFileSync(GOLD, 'utf8'));

const TOL = 0.01;

/** Ostatnie zamknięcie z danego TF w fixture'ach OHLCV. */
function lastClose(token, tf) {
  const series = ohlcv[token] && ohlcv[token][tf];
  if (!Array.isArray(series) || series.length === 0) return null;
  const last = series[series.length - 1];
  const c = parseFloat(last[4]);
  return Number.isFinite(c) ? c : null;
}

let pass = 0;
let fail = 0;
let maxDiff = 0;
const failures = [];

for (const token of Object.keys(golden)) {
  const ind = indicators[token];
  if (!ind || Object.keys(ind).length === 0) continue;

  const price = lastClose(token, '15m') ?? lastClose(token, '1h') ?? lastClose(token, '1d');
  const r = computeForToken(token, ind, price);

  const exp = golden[token] && golden[token].new;
  if (!exp) continue;

  for (const type of ['scalp', 'swing']) {
    const got = r[type];
    const want = exp[type];
    if (!Number.isFinite(got) || !Number.isFinite(want)) {
      fail += 1;
      failures.push(`${token}/${type}: brak liczby (got=${got}, want=${want})`);
      continue;
    }
    const d = Math.abs(got - want);
    if (d > maxDiff) maxDiff = d;
    if (d <= TOL) pass += 1;
    else {
      fail += 1;
      failures.push(`${token}/${type}: got=${got.toFixed(4)} want=${want.toFixed(4)} diff=${d.toFixed(4)}`);
    }
  }
}

const total = pass + fail;
console.log(`porownan: ${total}  PASS ${pass}/${total}  max |diff| = ${maxDiff.toFixed(6)}  tolerancja ${TOL}`);
if (failures.length) {
  console.log('NIEZGODNE:');
  for (const f of failures.slice(0, 20)) console.log('  ', f);
  process.exitCode = 1;
} else {
  console.log('OK — silnik serwerowy odtwarza wynik frontu co do tolerancji.');
}
