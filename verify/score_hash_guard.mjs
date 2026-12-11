#!/usr/bin/env node
// <REPO>/verify/score_hash_guard.mjs — test NA ŻYWYM serwisie (karta t_481e93a8).
//
// Cel DoD: „Test zmiany konfiguracji /api/v1/score/config (i powrotu do default)
// potwierdza, że /api/v1/score/batch nigdy nie zwraca pustych/wyzerowanych
// wyników podczas przełączania config_hash.”
//
// Na końcu ZAWSZE przywraca pierwotną konfigurację (blok `finally`), więc test
// jest bezpieczny do uruchamiania na PROD.
//
// Uruchomienie: node <REPO>/verify/score_hash_guard.mjs [baseUrl]
//   baseUrl domyślnie http://127.0.0.1:54450
// Exit: 0 = PASS, 1 = FAIL.

const BASE = process.argv[2] || process.env.SCORE_API_BASE || 'http://127.0.0.1:54450';
const TOKENS = ['BTC', 'ETH', 'SOL', 'ARB', 'DOGE', 'HYPE', 'SUI', 'AVAX', 'LINK', 'TON'];
const problems = [];
const steps = [];
const ok = (name, detail) => steps.push({ step: name, verdict: 'PASS', detail });
const bad = (name, detail) => { problems.push({ step: name, detail }); steps.push({ step: name, verdict: 'FAIL', detail }); };

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* nie-JSON */ }
  return { status: res.status, json, text: text.slice(0, 400), headers: Object.fromEntries(res.headers) };
}

const axesOf = (payload) => {
  const out = {};
  for (const [tok, row] of Object.entries((payload && payload.rows) || {})) {
    out[tok] = [row.trend, row.extremity, row.flow];
  }
  return out;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let originalConfig = null;
let baseAxes = null;
let baseFound = 0;

try {
  // 1) BASELINE
  const cfg0 = await api('GET', '/api/v1/score/config');
  originalConfig = cfg0.json && cfg0.json.config ? JSON.parse(JSON.stringify(cfg0.json.config)) : null;
  const b0 = await api('GET', `/api/v1/score/batch?tokens=${TOKENS.join(',')}`);
  if (b0.status !== 200) throw new Error(`batch HTTP ${b0.status}: ${b0.text}`);
  baseAxes = axesOf(b0.json);
  baseFound = Object.keys(baseAxes).length;
  const nonNull = Object.values(baseAxes).filter((v) => v[0] !== null || v[1] !== null || v[2] !== null).length;
  if (baseFound > 0 && nonNull === baseFound) {
    ok('1. BASELINE', { found: baseFound, config_hash: b0.json.config_hash, recomputing: b0.json.recomputing, rows_in_cache: b0.json.cache?.rows });
  } else {
    bad('1. BASELINE', { found: baseFound, non_null: nonNull, missing: b0.json.missing });
  }

  // 2) ZMIANA KONFIGURACJI (marker w JSON → inny hash) + NATYCHMIASTOWY batch
  const changed = {
    ...(originalConfig || { indicators: {} }),
    indicators: { ...((originalConfig && originalConfig.indicators) || {}), __verify_probe: 1 },
    _verify: 't_481e93a8 score_hash_guard',
  };
  const p1 = await api('POST', '/api/v1/score/config', changed);
  // Warunek nie jest „zawsze rekey”: jeśli sonda ma JUŻ wypełnione wiersze
  // (drugi przebieg testu albo powrót do wcześniej użytej konfiguracji), rekey
  // nie ma czego robić (rekeyed_rows = 0) i to jest poprawne. Istotne jest to,
  // że nowy hash JEST wypełniony — czyli batch nie ma okna pustki.
  const changedFilled = (p1.json && ((p1.json.rekeyed_rows || 0) > 0 || (p1.json.cache_rows || 0) > 0));
  if (p1.status === 200 && changedFilled) {
    ok('2a. POST /api/v1/score/config (zmiana wag) → cache wypełniony', {
      config_hash: p1.json.config_hash,
      previous_config_hash: p1.json.previous_config_hash,
      rekeyed_rows: p1.json.rekeyed_rows,
      cache_rows: p1.json.cache_rows,
    });
  } else {
    bad('2a. POST /api/v1/score/config (zmiana wag)', { status: p1.status, json: p1.json, text: p1.text });
  }

  const shots = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('GET', `/api/v1/score/batch?tokens=${TOKENS.join(',')}`);
    shots.push(r.json);
  }
  const found = shots.map((s) => Object.keys((s && s.rows) || {}).length);
  const allSame = shots.every((s) => same(axesOf(s), baseAxes));
  const recomputing = shots.map((s) => !!(s && s.recomputing));
  if (found.every((n) => n === baseFound) && allSame && !recomputing.some(Boolean)) {
    ok('2b. batch NATYCHMIAST po zmianie config_hash', { found, same_numbers: true, recomputing });
  } else {
    bad('2b. batch NATYCHMIAST po zmianie config_hash', { found, baseline_found: baseFound, same_numbers: allSame, recomputing });
  }

  // 3) POWRÓT DO PIERWOTNEJ KONFIGURACJI
  if (originalConfig) {
    const back = await api('POST', '/api/v1/score/config', originalConfig);
    const r1 = await api('GET', `/api/v1/score/batch?tokens=${TOKENS.join(',')}`);
    const okBack = back.status === 200
      && Object.keys((r1.json && r1.json.rows) || {}).length === baseFound
      && same(axesOf(r1.json), baseAxes)
      && r1.json.recomputing === false;
    if (okBack) {
      ok('3. POWRÓT do pierwotnej konfiguracji', {
        status: back.status,
        config_hash: back.json.config_hash,
        rekeyed_rows: back.json.rekeyed_rows,
        found: Object.keys(r1.json.rows).length,
        same_numbers: true,
      });
    } else {
      bad('3. POWRÓT do pierwotnej konfiguracji', { status: back.status, json: back.json, counts: r1.json && r1.json.counts });
    }
  } else {
    bad('3. POWRÓT do pierwotnej konfiguracji', 'brak zapisanej konfiguracji — nie ma do czego wrócić');
  }

  // 4) STATUS
  const st = await api('GET', '/api/v1/score/status');
  const s = st.json || {};
  if (s.exists && s.rows > 0 && Array.isArray(s.hashes) && s.hashes.some((h) => h.active)) {
    ok('4. /api/v1/score/status', {
      config_hash: s.config_hash,
      rows: s.rows,
      tokens: s.tokens,
      tokens_with_axes: s.tokens_with_axes,
      hashes: s.hashes.map((h) => `${h.config_hash}:${h.rows}`),
      recomputing: s.recomputing,
    });
  } else {
    bad('4. /api/v1/score/status', s);
  }

  // 5) LEGACY endpoint ma jawny status deprecated
  const lg = await api('GET', '/api/scoring/config');
  const lgPost = await api('POST', '/api/scoring/config', { indicators: {} });
  const dep = lg.json && lg.json.deprecated === true
    && lg.headers.deprecation === 'true'
    && lgPost.status === 410
    && lgPost.json
    && lgPost.json.deprecated === true
    && lgPost.json.replaced_by === '/api/v1/score/config';
  if (dep) {
    ok('5. LEGACY /api/scoring/config = DEPRECATED', {
      get_status: lg.status,
      get_deprecated: lg.json.deprecated,
      headers: { deprecation: lg.headers.deprecation, sunset: lg.headers.sunset, link: lg.headers.link },
      post_status: lgPost.status,
      post_error: lgPost.json && lgPost.json.error,
    });
  } else {
    bad('5. LEGACY /api/scoring/config = DEPRECATED', { get: lg.json, get_headers: lg.headers, post_status: lgPost.status });
  }

  // 6) kanoniczny /api/v1/score/config wskazuje źródło prawdy
  const cfg1 = await api('GET', '/api/v1/score/config');
  if (cfg1.json && cfg1.json.source_of_truth && cfg1.json.served_config_hash && cfg1.json.legacy_endpoint?.deprecated === true) {
    ok('6. /api/v1/score/config deklaruje źródło prawdy', {
      source_of_truth: cfg1.json.source_of_truth,
      config_hash: cfg1.json.config_hash,
      served_config_hash: cfg1.json.served_config_hash,
      cache: cfg1.json.cache,
      legacy_deprecated: cfg1.json.legacy_endpoint.deprecated,
    });
  } else {
    bad('6. /api/v1/score/config deklaruje źródło prawdy', cfg1.json);
  }
} catch (e) {
  bad('WYJĄTEK', e.message);
} finally {
  // Sprzątanie: zawsze przywróć pierwotną konfigurację, jeśli test ją zmienił.
  if (originalConfig) {
    try {
      const cur = await api('GET', '/api/v1/score/config');
      const curJson = JSON.stringify(cur.json && cur.json.config);
      if (curJson !== JSON.stringify(originalConfig)) {
        const restore = await api('POST', '/api/v1/score/config', originalConfig);
        steps.push({ step: 'SPRZĄTANIE: przywrócono oryginalną konfigurację', verdict: restore.status === 200 ? 'PASS' : 'FAIL', detail: { status: restore.status, config_hash: restore.json && restore.json.config_hash } });
      } else {
        steps.push({ step: 'SPRZĄTANIE: konfiguracja bez zmian', verdict: 'PASS', detail: {} });
      }
    } catch (e) {
      steps.push({ step: 'SPRZĄTANIE', verdict: 'FAIL', detail: e.message });
    }
  }
}

const report = { ok: problems.length === 0, card: 't_481e93a8', base: BASE, tokens: TOKENS, steps, problems };
console.log(JSON.stringify(report, null, 2));
console.log(report.ok ? 'PASS — batch nigdy nie pusty przy zmianie config_hash; legacy jawnie deprecated' : 'FAIL — patrz problems[]');
process.exit(report.ok ? 0 : 1);
