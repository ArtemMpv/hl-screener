'use strict';

// Selftest endpointów score (WP4) — test end-to-end na prawdziwym HTTP.
// Tworzy tymczasową bazę score_cache, wypełnia ją znanymi wartościami,
// montuje moduł na express i sprawdza odpowiedzi endpointów.
//
// Uruchomienie: node backend/scoreRoutes_selftest.mjs

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dir = mkdtempSync(join(tmpdir(), 'score-selftest-'));
const dbPath = join(dir, 'score.sqlite');
process.env.SCORE_DB = dbPath;

const { openDb, upsertScore, hashConfig, setConfig } = await import('../scoring/score_cache.mjs');
const { install } = await import('./scoreRoutes.js');

let pass = 0;
let fail = 0;
const fails = [];
const ok = (cond, msg) => { if (cond) pass += 1; else { fail += 1; fails.push(msg); } };

const db = openDb(dbPath);
const cfg = { indicators: { bb: 1, rsi: 1, sma: 1, vwap: 1, td: 1, obv: 1, adl: 1, psar: 1, pivot: 1 }, timeframes: { '15m': 1, '1h': 2, '3h': 3, '1d': 5 } };
setConfig(db, cfg);
const h = hashConfig(cfg);

const now = Date.now();
// BTC: 15m=10, 1h=20, 3h=30, 1d=40
// getBatch: scalp = 10*1 + 20*2 = 50 ; swing = 30*3 + 40*5 = 290
upsertScore(db, { token: 'BTC', tf: '15m', configHash: h, scalp: 10, swing: null, candleTs: now - 60000 });
upsertScore(db, { token: 'BTC', tf: '1h', configHash: h, scalp: 20, swing: null, candleTs: now - 60000 });
upsertScore(db, { token: 'BTC', tf: '3h', configHash: h, scalp: null, swing: 30, candleTs: now - 60000 });
upsertScore(db, { token: 'BTC', tf: '1d', configHash: h, scalp: null, swing: 40, candleTs: now - 60000 });
// ETH tylko 15m — niepelne pokrycie
upsertScore(db, { token: 'ETH', tf: '15m', configHash: h, scalp: 5, swing: null, candleTs: now - 60000 });
// STARY token: świeca sprzed 3 dni -> stale
upsertScore(db, { token: 'OLD', tf: '15m', configHash: h, scalp: 1, swing: null, candleTs: now - 3 * 86400000 });
// AXE: tylko NOWE osie (bez scalp/swing) — reforma 3 osi: nie może wpaść w missing
upsertScore(db, { token: 'AXE', tf: '15m', configHash: h, trend: 20, extremity: -40, flow: 5, candleTs: now - 60000 });
upsertScore(db, { token: 'AXE', tf: '1h', configHash: h, trend: -10, extremity: 60, flow: -15, candleTs: now - 60000 });
upsertScore(db, { token: 'AXE', tf: '1d', configHash: h, trend: 90, extremity: 100, flow: -100, candleTs: now - 60000 });
// k-token: kanoniczna pisownia z małym „k” (kPEPE) — zapytanie 'kpepe' musi trafić
upsertScore(db, { token: 'kPEPE', tf: '1h', configHash: h, trend: 7, extremity: 8, flow: 9, candleTs: now - 60000 });

const app = express();
app.use(express.json());
install(app);
const server = app.listen(0);
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function getJson(path) {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json() };
}

try {
  // 1. batch dla BTC
  let r = await getJson('/api/v1/score/batch?tokens=BTC');
  ok(r.status === 200, `batch status ${r.status}`);
  ok(r.body.rows && r.body.rows.BTC, 'batch zawiera BTC');
  ok(Math.abs(r.body.rows.BTC.scalp - 50) < 0.01, `BTC scalp = 50 (jest ${r.body.rows.BTC?.scalp})`);
  ok(Math.abs(r.body.rows.BTC.swing - 290) < 0.01, `BTC swing = 290 (jest ${r.body.rows.BTC?.swing})`);
  ok(r.body.rows.BTC.stale === false, 'BTC nie jest stale');
  ok(r.body.rows.BTC.ts && r.body.rows.BTC.ts['1h'] != null, 'BTC ma ts per TF');

  // 2. token bez danych -> missing, nie zero
  r = await getJson('/api/v1/score/batch?tokens=BTC,NOPE');
  ok(JSON.stringify(r.body.missing) === JSON.stringify(['NOPE']), `NOPE w missing (jest ${JSON.stringify(r.body.missing)})`);
  ok(r.body.rows.NOPE === undefined, 'brak wyniku dla NOPE (nie zero)');

  // 3. stary token -> stale
  r = await getJson('/api/v1/score/batch?tokens=OLD');
  ok(r.body.rows.OLD && r.body.rows.OLD.stale === true, 'OLD jest stale');

  // 4. ETH niepelne pokrycie
  r = await getJson('/api/v1/score/batch?tokens=ETH');
  ok(r.body.rows.ETH && Math.abs(r.body.rows.ETH.scalp - 5) < 0.01, 'ETH scalp = 5 (tylko 15m)');
  ok(r.body.rows.ETH.swing === 0, `ETH swing = 0 bez 3h/1d (jest ${r.body.rows.ETH.swing})`);

  // 5. config GET
  r = await getJson('/api/v1/score/config');
  ok(r.body.config && r.body.config.indicators, 'config GET zwraca konfiguracje');
  ok(r.body.config_hash === h, 'config_hash zgodny z zapisanym');

  // 6. config POST
  const newCfg = { ...cfg, indicators: { ...cfg.indicators, bb: 0.5 } };
  const post = await fetch(base + '/api/v1/score/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(newCfg),
  });
  const postBody = await post.json();
  ok(post.status === 200 && postBody.ok === true, `config POST ok (${post.status})`);
  ok(postBody.config_hash === hashConfig(newCfg), 'config POST zwraca nowy hash');

  // 7. config POST bez indicators -> 400
  const bad = await fetch(base + '/api/v1/score/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ foo: 1 }),
  });
  ok(bad.status === 400, `config POST bez indicators -> 400 (jest ${bad.status})`);

  // 8. status
  r = await getJson('/api/v1/score/status');
  ok(r.body.exists === true && r.body.rows >= 6, `status rows >= 6 (jest ${r.body.rows})`);
  ok(typeof r.body.age_min === 'number', 'status ma age_min');

  // 9. brak "—" nigdzie w odpowiedzi batch
  r = await getJson('/api/v1/score/batch?tokens=BTC');
  ok(!JSON.stringify(r.body).includes('"-"'), 'brak myslnika zamiast danych');

  // 10. REFORMA 3 OSI: batch zwraca trend/extremity/flow + rozbicie per TF
  //     (test 6 podmienił konfigurację przez POST — przywracamy `cfg`, bo wiersze
  //      AXE/kPEPE były zapisane z hashem `h`).
  setConfig(db, cfg);
  r = await getJson('/api/v1/score/batch?tokens=AXE');
  ok(r.body.rows.AXE !== undefined, 'AXE (tylko osie, bez scalp/swing) NIE jest missing');
  ok(!r.body.missing.includes('AXE'), `AXE nie w missing (missing=${JSON.stringify(r.body.missing)})`);
  ok(r.body.rows.AXE.trend === 56.25, `AXE trend = 56.25 (wagi 1/2/3/5: 20,-10,90; jest ${r.body.rows.AXE?.trend})`);
  ok(r.body.rows.AXE.extremity === 72.5, `AXE extremity = 72.5 (jest ${r.body.rows.AXE?.extremity})`);
  ok(r.body.rows.AXE.flow === -65.625, `AXE flow = -65.625 (jest ${r.body.rows.AXE?.flow})`);
  ok(r.body.rows.AXE.axes && r.body.rows.AXE.axes['1h'] && r.body.rows.AXE.axes['1h'].trend === -10,
    'AXE axes["1h"].trend = -10 (rozbicie per TF)');
  ok(['trend', 'extremity', 'flow'].every((k) => r.body.rows.AXE[k] >= -100 && r.body.rows.AXE[k] <= 100),
    'wszystkie osie AXE w zakresie -100..100');
  ok(r.body.rows.AXE.scalp === 0 && r.body.rows.AXE.swing === 0, 'AXE scalp/swing = 0 (brak historii)');

  // 11. stary wiersz (scalp/swing, bez osi) nadal czytelny + osie = null
  r = await getJson('/api/v1/score/batch?tokens=BTC');
  ok(r.body.rows.BTC.trend === null && r.body.rows.BTC.extremity === null && r.body.rows.BTC.flow === null,
    `BTC bez osi -> null (jest ${JSON.stringify({ t: r.body.rows.BTC.trend, e: r.body.rows.BTC.extremity, f: r.body.rows.BTC.flow })})`);
  ok(r.body.rows.BTC.axes_scale === '-100..100', 'batch niesie axes_scale');

  // 12. k-token: zapytanie małymi literami trafia w kanoniczny klucz 'kPEPE'
  r = await getJson('/api/v1/score/batch?tokens=kpepe');
  ok(r.body.rows.kPEPE !== undefined, `kpepe -> kPEPE (rows=${JSON.stringify(Object.keys(r.body.rows))})`);
  ok(r.body.rows.kPEPE && r.body.rows.kPEPE.trend === 7, `kPEPE trend = 7 (jest ${r.body.rows.kPEPE?.trend})`);
  ok(!r.body.missing.includes('KPEPE'), `KPEPE nie w missing (missing=${JSON.stringify(r.body.missing)})`);

  // 13. status pokrycia osi
  r = await getJson('/api/v1/score/status');
  ok(r.body.axes && r.body.axes.length === 3, 'status wystawia axes[]');
  ok(typeof r.body.rows_with_axes === 'number' && r.body.rows_with_axes >= 4,
    `status rows_with_axes >= 4 (jest ${r.body.rows_with_axes})`);
} catch (e) {
  fail += 1;
  fails.push('WYJATEK: ' + e.message);
} finally {
  server.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const total = pass + fail;
console.log(`\nPASS ${pass}/${total}`);
if (fail) {
  console.log('NIEZDANE:');
  for (const f of fails) console.log('  -', f);
  process.exitCode = 1;
} else {
  console.log('OK — endpointy score dzialaja end-to-end.');
}
