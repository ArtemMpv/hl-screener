#!/usr/bin/env node
// /root/verify/score_hash_unit.mjs — DOWÓD DoD karty t_481e93a8 dla `config_hash`.
//
// „Test zmiany konfiguracji /api/v1/score/config (i powrotu do default) potwierdza,
//  że /api/v1/score/batch nigdy nie zwraca pustych/wyzerowanych wyników podczas
//  przełączania config_hash.”
//
// Metoda: NIE ruszamy produkcji. Robimy kopię bazy (`VACUUM INTO`), ustawiamy
// SCORE_DB na kopię i wywołujemy PRAWDZIWE handlery z `backend/scoreRoutes.js`
// (podstawiony minimalny `app.get/post`), więc testujemy ten sam kod, który
// odpowiada na HTTP — bez zaślepek logiki.
//
// Sprawdzane scenariusze:
//   1. BASELINE        — batch dla 8 tokenów zwraca osie (found > 0).
//   2. ZMIANA WAG      — POST /api/v1/score/config → rekeyed_rows > 0,
//                        natychmiastowy batch: ta sama liczba trafień i TE SAME liczby.
//   3. POWRÓT DO DEFAULT — POST oryginalnej konfiguracji → batch znowu identyczny.
//   4. FALLBACK        — konfiguracja zapisana z pominięciem rekey (setConfig wprost,
//                        tak jak po ręcznej edycji bazy) → batch MUSI oddać dane
//                        z ostatniego wypełnionego hasha, z `recomputing: true`
//                        i `pending_config_hash` = hash nowej konfiguracji.
//   5. STATUS          — /api/v1/score/status liczy wiersze dla serwowanej hashy.
//
// Uruchomienie: node /root/verify/score_hash_unit.mjs
// Exit: 0 = PASS, 1 = FAIL.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_DB = process.env.SCORE_DB_SRC || path.resolve(__dirname, '..', 'data', 'scoring', 'score.sqlite');

const problems = [];
const steps = [];
const ok = (name, detail) => steps.push({ step: name, verdict: 'PASS', detail });
const bad = (name, detail) => { problems.push({ step: name, detail }); steps.push({ step: name, verdict: 'FAIL', detail }); };

// ── 1. kopia bazy (czysta, bez WAL) ────────────────────────────────────
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'score-hash-'));
const COPY_DB = path.join(tmpDir, 'score-copy.sqlite');
try {
  const src = new DatabaseSync(SRC_DB, { readOnly: true });
  src.exec(`VACUUM INTO '${COPY_DB.replace(/'/g, "''")}'`);
  src.close();
} catch (e) {
  bad('kopia bazy (VACUUM INTO)', e.message);
}
const copyExists = fs.existsSync(COPY_DB) && fs.statSync(COPY_DB).size > 0;
if (!copyExists && !problems.length) bad('kopia bazy', 'plik kopii nie powstał');
if (!copyExists) {
  console.log(JSON.stringify({ ok: false, steps, problems }, null, 2));
  process.exit(1);
}
process.env.SCORE_DB = COPY_DB; // ← handlery czytają kopię, nie produkcję

// ── 2. minimalny harness express-like ─────────────────────────────────
const { setupScoreRoutes } = await import(path.join(ROOT, 'backend/scoreRoutes.js'));
const cacheMod = await import(path.join(ROOT, 'scoring/score_cache.mjs'));
const routes = new Map();
const app = {
  get: (p, h) => routes.set(`GET ${p}`, h),
  post: (p, h) => routes.set(`POST ${p}`, h),
};
setupScoreRoutes(app);

function call(method, p, { query = {}, body = null } = {}) {
  const h = routes.get(`${method} ${p}`);
  if (!h) throw new Error(`brak trasy ${method} ${p}`);
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headers: {},
      payload: null,
      set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      status(c) { this.statusCode = c; return this; },
      json(o) { this.payload = o; resolve(this); return this; },
    };
    try {
      h({ query, Method: method, body }, res);
    } catch (e) {
      reject(e);
    }
    setTimeout(() => reject(new Error(`trasa ${method} ${p} nie odpowiedziala`)), 8000);
  });
}

const TOKENS = ['BTC', 'ETH', 'SOL', 'ARB', 'DOGE', 'HYPE', 'SUI', 'AVAX'];
const axes = (payload) => {
  const out = {};
  for (const [tok, row] of Object.entries(payload.rows || {})) {
    out[tok] = [row.trend, row.extremity, row.flow];
  }
  return out;
};
const sameAxes = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── 3. BASELINE ───────────────────────────────────────────────────────
const cfgBefore = await call('GET', '/api/v1/score/config');
const originalConfig = cfgBefore.payload?.config ? JSON.parse(JSON.stringify(cfgBefore.payload.config)) : null;
const baseResp = await call('GET', '/api/v1/score/batch', { query: { tokens: TOKENS.join(',') } });
const basePayload = baseResp.payload;
const baseAxes = axes(basePayload);
const baseFound = Object.keys(baseAxes).length;
const nonNull = Object.values(baseAxes).filter((v) => v[0] !== null || v[1] !== null || v[2] !== null).length;
if (baseFound > 0 && nonNull === baseFound) {
  ok('1. BASELINE', { found: baseFound, config_hash: basePayload.config_hash, recomputing: basePayload.recomputing });
} else {
  bad('1. BASELINE', { found: baseFound, non_null: nonNull, missing: basePayload.missing });
}

// ── 4. ZMIANA WAG ─────────────────────────────────────────────────────
const changedConfig = {
  ...(originalConfig || { indicators: {} }),
  indicators: { ...((originalConfig && originalConfig.indicators) || {}), __verify_probe: 1 },
  _verify: 't_481e93a8 config_hash guard',
};
const postChanged = await call('POST', '/api/v1/score/config', { body: changedConfig });
if (postChanged.statusCode === 200 && (postChanged.payload.rekeyed_rows || 0) > 0) {
  ok('2a. ZMIANA WAG → rekey', {
    config_hash: postChanged.payload.config_hash,
    previous: postChanged.payload.previous_config_hash,
    rekeyed_rows: postChanged.payload.rekeyed_rows,
    cache_rows: postChanged.payload.cache_rows,
  });
} else {
  bad('2a. ZMIANA WAG → rekey', { status: postChanged.statusCode, payload: postChanged.payload });
}
// Natychmiastowy batch — to jest sedno DoD: zero okna „0 trafień”.
const afterChanged = [];
for (let i = 0; i < 3; i++) {
  const r = await call('GET', '/api/v1/score/batch', { query: { tokens: TOKENS.join(',') } });
  afterChanged.push(r.payload);
}
const changedFound = afterChanged.map((p) => Object.keys(p.rows || {}).length);
const changedSame = afterChanged.every((p) => sameAxes(axes(p), baseAxes));
const changedRecomputing = afterChanged.map((p) => !!p.recomputing);
if (changedFound.every((n) => n === baseFound) && changedSame && !changedRecomputing.some(Boolean)) {
  ok('2b. BATCH po zmianie wag (natychmiast)', { found: changedFound, same_numbers_as_baseline: true, recomputing: changedRecomputing });
} else {
  bad('2b. BATCH po zmianie wag', { found: changedFound, baseline_found: baseFound, same_numbers: changedSame, recomputing: changedRecomputing });
}

// ── 5. POWRÓT DO ORYGINALNEJ KONFIGURACJI (default) ───────────────────
let restoredOk = false;
if (originalConfig) {
  const postBack = await call('POST', '/api/v1/score/config', { body: originalConfig });
  const back = await call('GET', '/api/v1/score/batch', { query: { tokens: TOKENS.join(',') } });
  const backAxes = axes(back.payload);
  restoredOk = postBack.statusCode === 200
    && Object.keys(backAxes).length === baseFound
    && sameAxes(backAxes, baseAxes)
    && !back.payload.recomputing;
  if (restoredOk) {
    ok('3. POWRÓT do default', {
      status: postBack.statusCode,
      config_hash: postBack.payload.config_hash,
      rekeyed_rows: postBack.payload.rekeyed_rows,
      found: Object.keys(backAxes).length,
      same_numbers_as_baseline: true,
    });
  } else {
    bad('3. POWRÓT do default', { status: postBack.statusCode, payload: postBack.payload, batch: back.payload?.counts });
  }
} else {
  bad('3. POWRÓT do default', 'brak zapisanej konfiguracji w kopii bazy — nie ma do czego wrócić');
}

// ── 6. FALLBACK: hash bez wierszy (bez rekey) ─────────────────────────
// Zapisujemy konfigurację WPROST do bazy (jak ręczna edycja / inna instancja),
// więc nowy hash nie ma ani jednego wiersza. Batch musi wtedy oddać ostatni
// wypełniony hash z `recomputing: true` — nigdy pustkę.
{
  const db = new DatabaseSync(COPY_DB);
  const cfgNow = cacheMod.getConfig(db);
  const orphan = { ...(cfgNow || { indicators: {} }), _verify: 'orphan-hash-no-rows' };
  cacheMod.setConfig(db, orphan);
  const orphanHash = cacheMod.hashConfig(orphan);
  const orphanStats = cacheMod.cacheStats(db, orphanHash);
  const fallbackBatch = (await call('GET', '/api/v1/score/batch', { query: { tokens: TOKENS.join(',') } })).payload;
  const fbAxes = axes(fallbackBatch);
  const fbFound = Object.keys(fbAxes).length;
  const filledBefore = cacheMod.pickFilledHash(db, orphanHash);
  db.close();

  const good = orphanStats.rows === 0
    && fbFound === baseFound
    && sameAxes(fbAxes, baseAxes)
    && fallbackBatch.recomputing === true
    && fallbackBatch.pending_config_hash === orphanHash
    && !!filledBefore;
  if (good) {
    ok('4. FALLBACK przy pustym config_hash', {
      orphan_hash: orphanHash,
      orphan_rows: orphanStats.rows,
      served_config_hash: fallbackBatch.config_hash,
      pending_config_hash: fallbackBatch.pending_config_hash,
      fallback_from: fallbackBatch.cache?.fallback_from,
      found: fbFound,
      recomputing: fallbackBatch.recomputing,
    });
  } else {
    bad('4. FALLBACK przy pustym config_hash', {
      orphan_hash: orphanHash,
      orphan_rows: orphanStats.rows,
      found: fbFound,
      baseline_found: baseFound,
      same_numbers: sameAxes(fbAxes, baseAxes),
      recomputing: fallbackBatch.recomputing,
      pending: fallbackBatch.pending_config_hash,
    });
  }

  // przywrócenie konfiguracji (przez trasę → z rekey) i kontrola, że fallback znika
  if (originalConfig) await call('POST', '/api/v1/score/config', { body: originalConfig });
  const afterRestore = (await call('GET', '/api/v1/score/batch', { query: { tokens: TOKENS.join(',') } })).payload;
  if (afterRestore.recomputing === false && Object.keys(afterRestore.rows || {}).length === baseFound) {
    ok('4b. Fallback zniknął po przywróceniu konfiguracji', { recomputing: afterRestore.recomputing, found: Object.keys(afterRestore.rows).length });
  } else {
    bad('4b. Fallback zniknął po przywróceniu konfiguracji', { recomputing: afterRestore.recomputing, counts: afterRestore.counts });
  }
}

// ── 7. STATUS spójny z serwowanym hashem ──────────────────────────────
{
  const st = (await call('GET', '/api/v1/score/status')).payload;
  const bt = (await call('GET', '/api/v1/score/batch', { query: { tokens: TOKENS.join(',') } })).payload;
  const good = st.exists && st.config_hash === bt.config_hash && st.rows > 0
    && st.rows === (bt.cache?.rows ?? st.rows)
    && Array.isArray(st.hashes) && st.hashes.some((h) => h.active);
  if (good) {
    ok('5. STATUS ↔ batch', {
      config_hash: st.config_hash,
      rows: st.rows,
      tokens: st.tokens,
      hashes: st.hashes.map((h) => `${h.config_hash}:${h.rows}`),
      recomputing: st.recomputing,
    });
  } else {
    bad('5. STATUS ↔ batch', { status: st, batch_hash: bt.config_hash });
  }
}

// ── 8. rekeyCache: brak duplikatów / brak utraty wierszy ──────────────
{
  const db = new DatabaseSync(COPY_DB);
  const cfg = cacheMod.getConfig(db);
  const h = cacheMod.hashConfig(cfg);
  const before = cacheMod.cacheStats(db, h).rows;
  const moved = cacheMod.rekeyCache(db, h, h); // no-op (from === to)
  const moved2 = cacheMod.rekeyCache(db, h, `${h}-probe`);
  const afterProbe = cacheMod.cacheStats(db, `${h}-probe`).rows;
  const back = cacheMod.rekeyCache(db, `${h}-probe`, h);
  const afterBack = cacheMod.cacheStats(db, h).rows;
  db.close();
  const good = moved === 0 && moved2 === before && afterProbe === before && afterBack === before;
  if (good) {
    ok('6. rekeyCache idempotentny i bezstratny', { rows: before, noop: moved, rekeyed: moved2, back: back, after_back: afterBack });
  } else {
    bad('6. rekeyCache idempotentny i bezstratny', { before, noop: moved, rekeyed: moved2, afterProbe, afterBack });
  }
}

// ── raport ────────────────────────────────────────────────────────────
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
const report = { ok: problems.length === 0, card: 't_481e93a8', db: COPY_DB, steps, problems };
console.log(JSON.stringify(report, null, 2));
console.log(report.ok
  ? 'PASS — config_hash nie daje okna „0 trafień” (rekey + fallback)'
  : 'FAIL — patrz problems[]');
process.exit(report.ok ? 0 : 1);
