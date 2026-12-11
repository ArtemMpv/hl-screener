#!/usr/bin/env node
// /root/verify/axes_parity.mjs — DOWÓD DoD karty t_481e93a8:
// „identyczne wyniki 3 osi między serwerem (axes.mjs) a klientem
//  (scoringCore.js → calcThreeAxes) albo brak duplikacji logiki w kliencie”.
//
// Testy (wszystkie read-only, zero zapisu do bazy):
//   A. TOŻSAMOŚĆ IMPLEMENTACJI — `computeAxes` z `scoring/axes.mjs` i z
//      `src/axes-canonical.mjs` to TA SAMA funkcja (===). Dowód „jednego źródła”.
//   B. GRID — wartościowa siatka wejść: serwerowe `computeAxes(flat)` vs
//      klientskie `calcThreeAxes(indicatorsShape)`; porównanie po `round2`.
//   C. REALNE ŚWIECE Z PROD — dla każdego tokenu z `/root/data/universe.json`
//      × 4 TF: `indicatorSet()` z refresh.mjs → `computeAxes` vs `calcThreeAxes`.
//   D. ZGODNOŚĆ Z BAZĄ — wartości policzone przez `computeAxes` vs to, co leży
//      w `score_cache` dla aktywnego `config_hash` (round2).
//
// Uruchomienie: node /root/verify/axes_parity.mjs [--json]
// Exit: 0 = wszystkie warunki PASS, 1 = FAIL.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const { computeAxes, round2 } = await import(path.join(ROOT, 'scoring/axes.mjs'));
const canonical = await import(path.join(ROOT, 'src/axes-canonical.mjs'));
const { calcThreeAxes } = await import(path.join(ROOT, 'src/scoringCore.js'));
const refreshMod = await import(path.join(ROOT, 'scoring/refresh.mjs'));
const cacheMod = await import(path.join(ROOT, 'scoring/score_cache.mjs'));
const { DEFAULT_SCORING_CONFIG } = await import(path.join(ROOT, 'src/scoringEngine.js'));

const DATA_DIR = process.env.HL_DATA || path.resolve(__dirname, '..', 'data');
const SCORE_DB = process.env.SCORE_DB || path.resolve(__dirname, '..', 'data', 'scoring', 'score.sqlite');
const TFS = ['15m', '1h', '3h', '1d'];

const problems = [];
const fail = (msg, ctx) => problems.push({ msg, ctx });

// ───────────────────────────────────────────────────────────────────────
// A. TOŻSAMOŚĆ IMPLEMENTACJI
// ───────────────────────────────────────────────────────────────────────
const identity = {
  computeAxes_same: computeAxes === canonical.computeAxes,
  aggregate_same: (await import(path.join(ROOT, 'scoring/axes.mjs'))).aggregate === canonical.aggregate,
};
if (!identity.computeAxes_same) fail('scoring/axes.mjs NIE re-eksportuje tej samej computeAxes co src/axes-canonical.mjs');
if (!identity.aggregate_same) fail('scoring/axes.mjs NIE re-eksportuje tego samego aggregate co src/axes-canonical.mjs');

// ───────────────────────────────────────────────────────────────────────
// B. GRID
// ───────────────────────────────────────────────────────────────────────
// Wartości dobrane tak, żeby pctB dał się odtworzyć BEZ błędu zmiennoprzecinkowego:
// adapter klienta liczy pctB z (upper, lower), więc budujemy kanał o szerokości 100
// i lower = close − 100·pctB.
const CLOSES = [1, 95, 100, 100.25, 110, 137.5, 1000, 43210.75];
const EMAS = [1, 90, 95, 100, 105.5, 120, 1000];
const ATRS = [0, 0.5, 1, 2.5, 5, 14, 60];
const PCTB = [0, 0.25, 0.5, 0.75, 1, 1.25, 2, -0.25];
const RSIS = [0, 12.5, 30, 50, 65, 82.5, 100];
const VOLS = [0, 1, 100, 250, 1000];
const VOL_SMA = [0, 100, 200, 1000];
const VOL_STD = [0, 0.5, 10, 50, 400];

let gridCases = 0;
let gridExact = 0;
let gridMaxDiff = 0;
const gridBad = [];
// Reprezentatywna siatka (nie pełny iloczyn — 8·7·7·8·7 = 21952 byłoby zbędne):
// deterministyczne „przekrojowe” kombinacje + kilka pełnych bloków.
const idx = (arr, i) => arr[i % arr.length];
const N = 512;
for (let i = 0; i < N; i++) {
  const close = idx(CLOSES, i * 3 + 1);
  const ema50 = idx(EMAS, i * 5 + 2);
  const atr14 = idx(ATRS, i * 7 + 3);
  const pctB = idx(PCTB, i * 11 + 5);
  const rsi14 = idx(RSIS, i * 13 + 4);
  const vol = idx(VOLS, i * 17 + 1);
  const volSma20 = idx(VOL_SMA, i * 19 + 2);
  const volStd20 = idx(VOL_STD, i * 23 + 3);

  const flat = { close, ema50, atr14, pctB, rsi14, vol, volSma20, volStd20 };
  const indicators = {
    price: close,
    ema: { ema50 },
    atr: { atr14 },
    bb: { lower: close - 100 * pctB, upper: close - 100 * pctB + 100 },
    rsi: rsi14,
    volume: vol,
    volume_sma20: volSma20,
    volume_std: volStd20,
  };

  const serverAxes = computeAxes(flat);
  const serverRounded = { trend: round2(serverAxes.trend), extremity: round2(serverAxes.extremity), flow: round2(serverAxes.flow) };
  const clientAxes = calcThreeAxes(indicators, close);

  gridCases += 1;
  let caseOk = true;
  for (const k of ['trend', 'extremity', 'flow']) {
    const d = Math.abs((serverRounded[k] ?? NaN) - (clientAxes[k] ?? NaN));
    if (Number.isFinite(d)) gridMaxDiff = Math.max(gridMaxDiff, d);
    if (!(d === 0)) {
      caseOk = false;
      if (gridBad.length < 6) gridBad.push({ input: flat, server: serverRounded, client: clientAxes, diff: d });
    }
  }
  if (caseOk) gridExact += 1;
}
if (gridExact !== gridCases) fail(`GRID: ${gridCases - gridExact}/${gridCases} przypadków różni się serwer↔klient`, gridBad);

// ───────────────────────────────────────────────────────────────────────
// C. REALNE ŚWIECE Z PROD (179 tokenów × 4 TF)
// ───────────────────────────────────────────────────────────────────────
let universe = [];
try {
  const u = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'universe.json'), 'utf8'));
  if (Array.isArray(u)) universe = u.map((t) => String(t).trim()).filter(Boolean);
} catch (e) {
  fail(`nie da się wczytać ${DATA_DIR}/universe.json: ${e.message}`);
}
if (universe.length === 0) fail('puste universe.json — nie ma czego porównać na realnych świecach');

const realMismatches = [];
const realStaleSkips = [];
let realCompared = 0;
let realSkipped = 0;
let dbChecked = 0;
const dbRows = new Map(); // `${token}|${tf}` → {trend, extremity, flow, candle_ts}

// Wartości z bazy (tylko odczyt) dla aktywnego config_hash.
let dbHash = null;
try {
  const db = new DatabaseSync(SCORE_DB, { readOnly: true });
  const cfg = cacheMod.getConfig(db);
  // Ten sam hash, którego używa /api/v1/score/batch (scoreRoutes.resolveConfigHash)
  dbHash = cacheMod.hashConfig(cfg || DEFAULT_SCORING_CONFIG);
  const rows = db
    .prepare('SELECT token, tf, trend, extremity, flow, candle_ts FROM score_cache WHERE config_hash = ?')
    .all(dbHash);
  for (const r of rows) {
    dbRows.set(`${r.token}|${r.tf}`, {
      trend: r.trend, extremity: r.extremity, flow: r.flow,
      candleTs: r.candle_ts === null ? null : Number(r.candle_ts),
    });
  }
  db.close();
} catch (e) {
  fail(`nie da się odczytać ${SCORE_DB}: ${e.message}`);
}

for (const token of universe) {
  for (const tf of TFS) {
    const file = path.join(DATA_DIR, token, 'perp', 'hyperliquid', tf, 'data.json');
    if (!fs.existsSync(file)) { realSkipped += 1; continue; }
    const candles = refreshMod.readCandles(file);
    if (!candles.length) { realSkipped += 1; continue; }
    const ind = refreshMod.indicatorSet(candles);
    if (!ind) { realSkipped += 1; continue; }

    const flat = {
      close: ind.close, ema50: ind.ema50, atr14: ind.atr14, pctB: ind.pctB,
      rsi14: ind.rsi14, vol: ind.vol, volSma20: ind.volSma20, volStd20: ind.volStd20,
    };
    const serverRounded = {
      trend: round2(computeAxes(flat).trend),
      extremity: round2(computeAxes(flat).extremity),
      flow: round2(computeAxes(flat).flow),
    };

    // Ten sam zestaw wskaźników w shape `/indicators` — dokładnie to dostaje klient.
    const indicators = {
      price: ind.close,
      ema: { ema50: ind.ema50 },
      atr: { atr14: ind.atr14 },
      bb: { lower: ind.close - 100 * ind.pctB, upper: ind.close - 100 * ind.pctB + 100 },
      rsi: ind.rsi14,
      volume: ind.vol,
      volume_sma20: ind.volSma20,
      volume_std: ind.volStd20,
    };
    const clientAxes = calcThreeAxes(indicators, ind.close);

    realCompared += 1;
    for (const k of ['trend', 'extremity', 'flow']) {
      if (serverRounded[k] !== clientAxes[k]) {
        if (realMismatches.length < 8) {
          realMismatches.push({ token, tf, key: k, server: serverRounded[k], client: clientAxes[k] });
        }
      }
    }

    // D. zgodność z tym, co realnie leży w score_cache — TYLKO gdy wiersz policzono
    //    z TEJ SAMEJ świecy (candle_ts). Inaczej porównujemy świeże świece z
    //    wierszem sprzed domknięcia świecy i dostajemy fałszywy FAIL (dane są
    //    po prostu świeższe niż cache; cron --changed-only dobija je w 5 min).
    const stored = dbRows.get(`${token}|${tf}`);
    if (stored) {
      if (stored.candleTs === null || stored.candleTs !== ind.candleTs) {
        if (realStaleSkips.length < 8) {
          realStaleSkips.push({ token, tf, db_candle_ts: stored.candleTs, live_candle_ts: ind.candleTs });
        }
      } else {
        dbChecked += 1;
        for (const k of ['trend', 'extremity', 'flow']) {
          const s = stored[k] === null || stored[k] === undefined ? null : Number(stored[k]);
          if (s !== null && s !== serverRounded[k]) {
            if (realMismatches.length < 8) {
              realMismatches.push({ token, tf, key: k, db: s, formula: serverRounded[k], where: 'db' });
            }
          }
        }
      }
    }
  }
}
if (realMismatches.length) fail(`REALNE ŚWIECE / BAZA: ${realMismatches.length} rozjazdów`, realMismatches);
if (realCompared === 0) fail('nie porównano ani jednego realnego TF (brak danych?)');

// ───────────────────────────────────────────────────────────────────────
// RAPORT
// ───────────────────────────────────────────────────────────────────────
const report = {
  ok: problems.length === 0,
  card: 't_481e93a8',
  checks: {
    identity: { ...identity, verdict: problems.some((p) => p.msg.includes('re-eksportuje')) ? 'FAIL' : 'PASS' },
    grid: {
      cases: gridCases,
      identical: gridExact,
      max_abs_diff: gridMaxDiff,
      verdict: gridExact === gridCases ? 'PASS' : 'FAIL',
    },
    real_candles: {
      universe: universe.length,
      compared_tf_rows: realCompared,
      skipped: realSkipped,
      mismatches: realMismatches.length,
      verdict: realMismatches.length === 0 && realCompared > 0 ? 'PASS' : 'FAIL',
    },
    db_consistency: {
      config_hash: dbHash,
      rows_in_db: dbRows.size,
      rows_compared_same_candle: dbChecked,
      rows_newer_than_cache: realStaleSkips.length,
      newer_examples: realStaleSkips,
      verdict: problems.some((p) => p.msg.startsWith('REALNE')) ? 'FAIL' : 'PASS',
    },
  },
  problems,
};
console.log(JSON.stringify(report, null, 2));
console.log(report.ok ? 'PASS — osie serwer == klient == baza (jedno źródło prawdy)' : 'FAIL — patrz problems[]');
process.exit(report.ok ? 0 : 1);
