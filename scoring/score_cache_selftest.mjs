// Selftest warstwy przechowywania score (bez logiki liczenia wskaźników).
// Uruchomienie: node scoring/score_cache_selftest.mjs
// Wynik: "PASS n/n"

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openDb,
  upsertScore,
  getScore,
  getBatch,
  getConfig,
  setConfig,
  hashConfig,
  ensureAxesColumns,
  DEFAULT_WEIGHTS,
} from './score_cache.mjs';
import { computeAxes, aggregate, TF_W } from './axes.mjs';

let passed = 0;
let total = 0;

function check(name, cond, detail = '') {
  total++;
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'score-cache-selftest-'));
const dbPath = join(dir, 'score.sqlite');
const db = openDb(dbPath);

const CFG = 'cfgtest1234567890';
const NOW = Date.now();

try {
  console.log('score_cache selftest');
  console.log(`db: ${dbPath}`);
  console.log('');

  // --- 1. upsert 3 rekordów ---------------------------------------------
  console.log('1) upsert');
  upsertScore(db, { token: 'BTC', tf: '15m', configHash: CFG, scalp: 10, swing: null, candleTs: NOW - 60000 });
  upsertScore(db, { token: 'BTC', tf: '1h', configHash: CFG, scalp: 4, swing: null, candleTs: NOW - 120000 });
  upsertScore(db, { token: 'ETH', tf: '15m', configHash: CFG, scalp: 2, swing: 7, candleTs: NOW - 60000 });
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM score_cache').get().c;
  check('3 rekordy w score_cache', cnt === 3, `jest ${cnt}`);
  check('score_config pusty na starcie', getConfig(db) === null);

  // --- 2. odczyt pojedynczego tokena ------------------------------------
  console.log('2) getScore');
  const btc = getScore(db, 'BTC', CFG, { now: NOW });
  check('BTC nie null', btc !== null);
  // scalp = 15m(10)*1 + 1h(4)*2 = 18 ; swing = 0
  check('BTC scalp = 18', Math.abs(btc.scalp - 18) < 1e-9, `jest ${btc.scalp}`);
  check('BTC swing = 0', Math.abs(btc.swing) < 1e-9, `jest ${btc.swing}`);
  check('ts zawiera 15m i 1h', btc.ts['15m'] === NOW - 60000 && btc.ts['1h'] === NOW - 120000);
  check('btc stale = false', btc.stale === false);
  check('brak tokena = null', getScore(db, 'DOGE', CFG, { now: NOW }) === null);

  const eth = getScore(db, 'ETH', CFG, { now: NOW });
  // scalp = 15m(2)*1 = 2 ; swing = 3h/1d brak -> 0 (15m nie wchodzi w swing)
  check('ETH scalp = 2', Math.abs(eth.scalp - 2) < 1e-9, `jest ${eth.scalp}`);
  check('ETH swing = 0', Math.abs(eth.swing) < 1e-9, `jest ${eth.swing}`);

  // --- 3. sumowanie z wagami --------------------------------------------
  console.log('3) sumowanie z wagami');
  upsertScore(db, { token: 'SOL', tf: '3h', configHash: CFG, scalp: null, swing: 5, candleTs: NOW - 60000 });
  upsertScore(db, { token: 'SOL', tf: '1d', configHash: CFG, scalp: null, swing: 1, candleTs: NOW - 60000 });
  const sol = getScore(db, 'SOL', CFG, { now: NOW });
  // swing = 3h(5)*3 + 1d(1)*5 = 20
  check('SOL swing = 20 (3h*3 + 1d*5)', Math.abs(sol.swing - 20) < 1e-9, `jest ${sol.swing}`);
  check('SOL scalp = 0', Math.abs(sol.scalp) < 1e-9, `jest ${sol.scalp}`);

  const solCustom = getScore(db, 'SOL', CFG, { now: NOW, weights: { '3h': 1, '1d': 1 } });
  check('SOL swing z własnymi wagami = 6', Math.abs(solCustom.swing - 6) < 1e-9, `jest ${solCustom.swing}`);
  check('domyślne wagi = 1/2/3/5',
    DEFAULT_WEIGHTS['15m'] === 1 && DEFAULT_WEIGHTS['1h'] === 2 &&
    DEFAULT_WEIGHTS['3h'] === 3 && DEFAULT_WEIGHTS['1d'] === 5);

  // --- 4. hashConfig -----------------------------------------------------
  console.log('4) hashConfig');
  const h1 = hashConfig({ b: 2, a: 1, nested: { z: 1, y: 2 } });
  const h2 = hashConfig({ nested: { y: 2, z: 1 }, a: 1, b: 2 });
  check('hash stabilny przy innej kolejności kluczy', h1 === h2, `${h1} vs ${h2}`);
  check('hash to 16 znaków hex', /^[0-9a-f]{16}$/.test(h1), h1);
  const h3 = hashConfig({ a: 1, b: 2 });
  check('różna zawartość -> inny hash', h3 !== h1);
  check('ta sama zawartość -> ten sam hash', hashConfig({ a: 1, b: 2 }) === h3);

  // --- 5. getBatch -------------------------------------------------------
  console.log('5) getBatch');
  const batch = getBatch(db, ['BTC', 'ETH', 'SOL', 'NOPE'], CFG, { now: NOW });
  check('batch zawiera 3 znane tokeny', Object.keys(batch).length === 3, `jest ${Object.keys(batch).length}`);
  check('batch BTC scalp = 18', Math.abs(batch.BTC.scalp - 18) < 1e-9);
  check('batch SOL swing = 20', Math.abs(batch.SOL.swing - 20) < 1e-9);
  check('batch nie zawiera NOPE', !('NOPE' in batch));
  const emptyBatch = getBatch(db, [], CFG, { now: NOW });
  check('pusty batch = pusty obiekt', Object.keys(emptyBatch).length === 0);

  // --- 6. config ---------------------------------------------------------
  console.log('6) score_config');
  const cfgObj = { weights: DEFAULT_WEIGHTS, mode: 'v2' };
  setConfig(db, cfgObj);
  const got = getConfig(db);
  check('config odczytany', got && got.mode === 'v2' && got.weights['1d'] === 5);
  const cfgRows = db.prepare('SELECT COUNT(*) AS c FROM score_config').get().c;
  check('score_config ma 1 wiersz', cfgRows === 1, `jest ${cfgRows}`);
  setConfig(db, { mode: 'v3' });
  const got2 = getConfig(db);
  check('config nadpisany', got2 && got2.mode === 'v3' && getConfig(db).weights === undefined);

  // --- 7. stale ----------------------------------------------------------
  console.log('7) stale');
  const oldTs = NOW - 60 * 60 * 1000;
  upsertScore(db, { token: 'OLD', tf: '15m', configHash: CFG, scalp: 1, swing: 1, candleTs: oldTs });
  const old = getScore(db, 'OLD', CFG, { now: NOW });
  check('stary candle -> stale = true', old.stale === true);

  // --- 8. inny config_hash izoluje dane --------------------------------
  console.log('8) izolacja config_hash');
  upsertScore(db, { token: 'BTC', tf: '15m', configHash: 'othercfg00000000', scalp: 99, swing: 0, candleTs: NOW });
  const other = getScore(db, 'BTC', 'othercfg00000000', { now: NOW });
  check('inny config_hash daje osobny wynik', Math.abs(other.scalp - 99) < 1e-9, `jest ${other.scalp}`);
  check('oryginalny config_hash nietknięty', Math.abs(getScore(db, 'BTC', CFG, { now: NOW }).scalp - 18) < 1e-9);

  // --- 9. upsert nadpisuje wiersz ---------------------------------------
  console.log('9) upsert jako upsert');
  const cntBefore = db.prepare('SELECT COUNT(*) AS c FROM score_cache').get().c;
  upsertScore(db, { token: 'BTC', tf: '15m', configHash: CFG, scalp: 11, swing: null, candleTs: NOW - 60000 });
  const cnt2 = db.prepare('SELECT COUNT(*) AS c FROM score_cache').get().c;
  const btc2 = getScore(db, 'BTC', CFG, { now: NOW });
  check('liczba rekordów bez zmian', cnt2 === cntBefore, `jest ${cnt2}, było ${cntBefore}`);
  check('wartość zaktualizowana', Math.abs(btc2.scalp - 19) < 1e-9, `jest ${btc2.scalp}`);

  // --- 10. env SCORE_DB --------------------------------------------------
  console.log('10) SCORE_DB env');
  const envDbPath = join(dir, 'env.sqlite');
  const prev = process.env.SCORE_DB;
  process.env.SCORE_DB = envDbPath;
  const envDb = openDb();
  const tbl = envDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='score_cache'").get();
  check('openDb() używa SCORE_DB z env', !!tbl);
  upsertScore(envDb, { token: 'ZZZ', tf: '1d', configHash: CFG, scalp: 1, swing: 2, candleTs: NOW });
  check('zapis przez env-db działa', getScore(envDb, 'ZZZ', CFG, { now: NOW }).swing === 10);
  envDb.close();
  if (prev === undefined) delete process.env.SCORE_DB;
  else process.env.SCORE_DB = prev;

  // --- 11. osie: computeAxes / aggregate (reforma 3 osi) ------------------
  console.log('11) osie — computeAxes / aggregate');
  const neutral = computeAxes({ close: 100, ema50: 100, atr14: 1, pctB: 0.5, rsi14: 50, vol: 100, volSma20: 100, volStd20: 10 });
  check('neutralne wejście → trend 0 / extremity 0 / flow 0',
    neutral.trend === 0 && neutral.extremity === 0 && neutral.flow === 0, JSON.stringify(neutral));

  const up = computeAxes({ close: 108, ema50: 100, atr14: 8, pctB: 0.5, rsi14: 50, vol: 100, volSma20: 100, volStd20: 10 });
  check('close > ema50 o 1 ATR → trend > 0 i ≤ 100', up.trend > 0 && up.trend <= 100, `trend=${up.trend}`);

  const clampHigh = computeAxes({ close: 100, ema50: 100, atr14: 1, pctB: 1.5, rsi14: 90, vol: 100, volSma20: 100, volStd20: 10 });
  check('pctB 1.5 + rsi 90 → extremity === 100 (clamp)', clampHigh.extremity === 100, `jest ${clampHigh.extremity}`);

  const clampLow = computeAxes({ close: 92, ema50: 100, atr14: 8, pctB: -0.5, rsi14: 10, vol: 100, volSma20: 200, volStd20: 10 });
  check('pctB -0.5 + rsi 10 → extremity === -100', clampLow.extremity === -100, `jest ${clampLow.extremity}`);
  check('wolumen 10σ pod średnią → flow === -100 (clamp)', clampLow.flow === -100, `jest ${clampLow.flow}`);
  check('close < ema50 → trend < 0', clampLow.trend < 0, `trend=${clampLow.trend}`);

  const aggOne = aggregate([{ tf: '1d', trend: 90, extremity: -40, flow: 20 }]);
  check('aggregate 1 TF → trend === 90 (bez zmiany)', aggOne.trend === 90 && aggOne.extremity === -40 && aggOne.flow === 20,
    JSON.stringify(aggOne));

  const aggTwo = aggregate([{ tf: '1h', trend: 0, extremity: 0, flow: 0 }, { tf: '1d', trend: 100, extremity: 0, flow: 0 }]);
  check('aggregate 1h+1d → trend ≈ 71.43 (wagi 2/7 i 5/7)', Math.abs(aggTwo.trend - 71.42857142857143) < 0.01,
    `jest ${aggTwo.trend}`);

  check('wagi TF = 1/2/3/5', TF_W['15m'] === 1 && TF_W['1h'] === 2 && TF_W['3h'] === 3 && TF_W['1d'] === 5,
    JSON.stringify(TF_W));

  // --- 12. osie w bazie: zapis, agregacja, migracja idempotentna ----------
  console.log('12) osie w score_cache');
  const cols = db.prepare('PRAGMA table_info(score_cache)').all().map((c) => c.name);
  check('kolumny trend/extremity/flow istnieją', ['trend', 'extremity', 'flow'].every((c) => cols.includes(c)), cols.join(','));

  upsertScore(db, { token: 'AXE', tf: '1d', configHash: CFG, trend: 55, extremity: -70, flow: 12, candleTs: NOW - 1000 });
  const axe = getScore(db, 'AXE', CFG, { now: NOW });
  check('trend zapisany i odczytany', axe && Math.abs(axe.trend - 55) < 1e-9, `jest ${axe && axe.trend}`);
  check('extremity zapisany i odczytany', axe && Math.abs(axe.extremity + 70) < 1e-9, `jest ${axe && axe.extremity}`);
  check('flow zapisany i odczytany', axe && Math.abs(axe.flow - 12) < 1e-9, `jest ${axe && axe.flow}`);
  check('scalp/swing NULL gdy nie podano', axe && axe.parts['1d'].scalp === null && axe.parts['1d'].swing === null,
    JSON.stringify(axe && axe.parts['1d']));

  // zapis osi NIE MOŻE nadpisać historycznych scalp/swing (BTC 1h scalp = 4 z sekcji 1)
  upsertScore(db, { token: 'BTC', tf: '1h', configHash: CFG, trend: 5, extremity: 6, flow: 7, candleTs: NOW - 120000 });
  const btcAfter = getScore(db, 'BTC', CFG, { now: NOW });
  check('historyczny scalp 1h nietknięty po zapisie bez scalp',
    Math.abs(btcAfter.parts['1h'].scalp - 4) < 1e-9, `jest ${btcAfter.parts['1h'].scalp}`);
  check('nowe osie 1h zapisane', Math.abs(btcAfter.parts['1h'].trend - 5) < 1e-9);

  ensureAxesColumns(db);
  ensureAxesColumns(db);
  const cols2 = db.prepare('PRAGMA table_info(score_cache)').all().map((c) => c.name);
  check('ensureAxesColumns idempotentne (brak duplikatów kolumn)', cols2.length === cols.length,
    `${cols.length} → ${cols2.length}`);

  const axesBatch = getBatch(db, ['AXE'], CFG, { now: NOW });
  check('getBatch zwraca osie tokenu', axesBatch.AXE && Math.abs(axesBatch.AXE.trend - 55) < 1e-9,
    JSON.stringify(axesBatch.AXE && { trend: axesBatch.AXE.trend }));

  // agregat ważony dwóch TF w bazie: 1h trend 5 (w=2) + 1d trend 55 (w=5) → 5*2/7+55*5/7 = 40.71
  upsertScore(db, { token: 'MIX', tf: '1h', configHash: CFG, trend: 5, extremity: 5, flow: 5, candleTs: NOW - 1000 });
  upsertScore(db, { token: 'MIX', tf: '1d', configHash: CFG, trend: 55, extremity: -5, flow: 15, candleTs: NOW - 1000 });
  const mix = getScore(db, 'MIX', CFG, { now: NOW });
  check('agregat ważony 1h+1d → trend 40.71',
    Math.abs(mix.trend - (5 * 2 / 7 + 55 * 5 / 7)) < 1e-9, `jest ${mix.trend}`);
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log('');
console.log(`PASS ${passed}/${total}`);
process.exit(passed === total ? 0 : 1);
