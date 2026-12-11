/**
 * selftest.mjs — testy prototypu ctx.mjs (załącznik do audytu t_08b1f51d).
 *
 * 1) PARYTET z triage/triage_core.py — golden wartości policzone Pythonem:
 *      geometryBase: 0.5->0, 1.2->1, 1.6->2, 2.2->3, 2.6->5, 3.6->10, 5.1->15, 7.0->15
 *      stageOf: 1,2,3,4,5,6 dla kolejnych kontekstów
 * 2) SCENARIUSZE z tabeli §3.3 raportu (geometria LONG + ujemny score itd.)
 * 3) WŁASNOŚCI: ograniczoność D, neutralność braku danych, monotoniczność pościgu.
 *
 * Uruchomienie: node prototype/selftest.mjs
 */
import assert from 'node:assert/strict';
import { geometryBase, geometryPenalty, stageOf, chaseX, confluence, effectiveWeights, profileShares, assess } from './ctx.mjs';

let pass = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) { console.error(`FAIL ${name} ${extra}`); process.exitCode = 1; return; }
  pass++; console.log(`PASS ${name}${extra ? ' · ' + extra : ''}`);
};

// ─── 1. PARYTET (golden z triage_core.py) ────────────────────────────────
const GEOM_GOLD = [[0.5, 0], [1.2, 1], [1.6, 2], [2.2, 3], [2.6, 5], [3.6, 10], [5.1, 15], [7.0, 15]];
for (const [rr, want] of GEOM_GOLD) {
  const got = geometryBase(rr);
  ok(`parity geometryBase(${rr})`, got === want, `got ${got} want ${want}`);
}
ok('parity geometryPenalty(3.5, 1.0) = 5', geometryPenalty(3.5, 1.0) === 5);
ok('parity geometryPenalty(1.0, 2.4) = 5', geometryPenalty(1.0, 2.4) === 5);
ok('parity geometryPenalty(1.0, 1.0) = 0', geometryPenalty(1.0, 1.0) === 0);

const STAGE_CASES = [
  [{ atr: 1, has_bos: false }, 1],
  [{ atr: 1, has_bos: true }, 2],
  [{ atr: 1, has_bos: true, zone_type: 'OB' }, 3],
  [{ atr: 1, has_bos: true, zone_type: 'OB', zone_fresh: true, retr_depth: 0.6 }, 4],
  [{ atr: 1, has_bos: true, zone_type: 'OB', zone_fresh: true, retr_depth: 0.6, sweep_seen: true }, 5],
  [{ atr: 1, has_bos: true, zone_type: 'OB', zone_fresh: true, retr_depth: 0.6, sweep_seen: true,
     rr_structural: 3.0, geom_ok: true, zone_width_atr: 1.0, bars_since_bos: 10 }, 6],
  [{ atr: null, has_bos: true }, 0],
];
for (const [ctx, want] of STAGE_CASES) {
  const got = stageOf(ctx);
  ok(`parity stageOf(${JSON.stringify(ctx).slice(0, 48)}…)`, got === want, `got ${got} want ${want}`);
}
// aliasy pól: krótkie nazwy z observations_sources.context_for()
ok('parity stageOf(aliasy: sweep/retrace/unmitigated)',
  stageOf({ atr: 1, has_bos: true, zone_type: 'OB', unmitigated: true, retrace: 0.6, sweep: true }) === 5);

// ─── 2. SCENARIUSZE §3.3 ────────────────────────────────────────────────
const baseFeatures = { trend: 0.3, sweep: 0.5, exh: 0.5, chase: 0.15, fresh: 0.5, struct: 0.5, vol: 0.5 };

// S1: sweep dołka + reclaim + BOS HTF, wskaźniki skrajnie ujemne (momentum SHORT, wyczerpanie LONG)
const s1 = assess({
  token: 'S1', asof: 1, tf: '1h',
  evidence: {
    S: { e: 0.80, c: 1 }, M: { e: -0.60, c: 1 }, X: { e: 0.90, c: 1 },
    V: { e: -0.20, c: 0.8 }, H: { e: 0.30, c: 1 }, P: { e: 0.0, c: 0.5 },
  },
  features: { ...baseFeatures, trend: 0.30, sweep: 0.90, exh: 0.90, struct: 0.90, fresh: 0.80 },
  geometry: { rr_entry: 3.2, sl_atr: 1.2, zone_atr: 1.0, state: 'PENDING_RETEST', retr_depth: 0.62,
              dist_poi_atr: 0.4, ctx: { atr: 1, has_bos: true, zone_type: 'OB', zone_fresh: true,
              retr_depth: 0.62, sweep_seen: true, rr_structural: 3.2, geom_ok: true, zone_width_atr: 1.0, bars_since_bos: 8 } },
});
console.log('\nS1 (sweep + ujemne momentum) →', JSON.stringify({
  side: s1.side, k: s1.confluence.k, conflict: s1.confluence.conflict,
  profiles: s1.profiles, stage: s1.geometry.stage, quality: s1.geometry.quality, chase: s1.chase,
}, null, 0));
ok('S1: strona LONG mimo ujemnego score', s1.side.label === 'LONG', `got ${s1.side.label}`);
ok('S1: profil dominujący RLS (reversal ze sweepa)', s1.profiles.dominant === 'RLS', `got ${s1.profiles.dominant}`);
ok('S1: konfluencja L2 oddaje siłę dowodu (>50)', s1.confluence.k > 50, `K_L2=${s1.confluence.k} K_lin=${s1.confluence.k_lin}`);
ok('S1: agregacja liniowa zaniża reversal (dowód na wybór L2)',
  s1.confluence.k_lin < s1.confluence.k, `K_lin=${s1.confluence.k_lin} < K_L2=${s1.confluence.k}`);
ok('S1: etap 6 (kompletny setup: BOS+POI+retr+sweep+RR 3,2)', s1.geometry.stage === 6, `got ${s1.geometry.stage}`);

// S2: struktura LONG, ale RSI 78 i cena 3 ATR od POI → pościg
const s2 = assess({
  token: 'S2', asof: 1, tf: '1h',
  evidence: {
    S: { e: 0.70, c: 1 }, M: { e: 0.50, c: 1 }, X: { e: -0.60, c: 1 },
    V: { e: 0.30, c: 0.8 }, H: { e: 0.40, c: 1 }, P: { e: 0.0, c: 0.5 },
  },
  features: { trend: 0.75, sweep: 0.20, exh: 0.70, chase: 0.85, fresh: 0.20, struct: 0.55, vol: 0.6, rsi_side_extreme: 1 },
  geometry: { rr_entry: 1.1, sl_atr: 3.4, zone_atr: 2.5, state: 'FILLED', retr_depth: 0.95,
              dist_poi_atr: 3.0, moved_atr: 2.0 },
});
console.log('S2 (spóźnione wejście) →', JSON.stringify({
  side: s2.side, k: s2.confluence.k, profiles: s2.profiles, chase: s2.chase,
  size_mult: s2.risk.size_mult, reasons: s2.risk.reasons,
}, null, 0));
ok('S2: pościg > 80', s2.chase.x > 80, `got ${s2.chase.x}`);
ok('S2: profil dominujący PLT (pułapka)', s2.profiles.dominant === 'PLT', `got ${s2.profiles.dominant}`);
ok('S2: wielkość pozycji ścięta', s2.risk.size_mult <= 0.5, `got ${s2.risk.size_mult}`);
ok('S2: powód w risk.reasons', s2.risk.reasons.length >= 2, JSON.stringify(s2.risk.reasons));

// S3: brak struktury, wyprzedanie bez geometrii ("nóż spadający")
const s3 = assess({
  token: 'S3', asof: 1, tf: '1h',
  evidence: { S: { e: 0.0, c: 0 }, M: { e: -0.80, c: 1 }, X: { e: 0.70, c: 1 }, V: { e: -0.30, c: 0.7 }, H: { e: -0.50, c: 1 }, P: { e: 0.0, c: 0 } },
  features: { ...baseFeatures, trend: 0.8, sweep: 0.1, exh: 0.8, struct: 0.1, fresh: 0.2 },
  geometry: { rr_entry: null, sl_atr: null, zone_atr: null, state: 'UNKNOWN', dist_poi_atr: 1.0,
              ctx: { atr: 1, has_bos: false } },
});
console.log('S3 (wyprzedanie bez struktury) →', JSON.stringify({
  side: s3.side, k: s3.confluence.k, profiles: s3.profiles, stage: s3.geometry.stage, quality: s3.geometry.quality, missing: s3.missing,
}, null, 0));
ok('S3: etap 1 (brak BOS)', s3.geometry.stage === 1, `got ${s3.geometry.stage}`);
ok('S3: brak struktury nie jest karany jako zero-score (conflict liczony z c)', s3.confluence.conflict <= 100);
ok('S3: brak danych zaraportowany', s3.missing.length >= 1, JSON.stringify(s3.missing));

// ─── 3. WŁASNOŚCI ───────────────────────────────────────────────────────
const huge = confluence({ S: { e: 1, c: 1 }, M: { e: 1, c: 1 }, X: { e: 1, c: 1 }, V: { e: 1, c: 1 }, H: { e: 1, c: 1 }, P: { e: 1, c: 1 } },
  effectiveWeights(profileShares(baseFeatures)));
ok('własność: D ograniczone do ±1 przy ekstremach', Math.abs(huge.D) <= 1, `D=${huge.D}, signed=${huge.signed}`);

const empty = confluence({}, effectiveWeights(profileShares(baseFeatures)));
ok('własność: brak danych → K=0, side=brak (nie zmyśla kierunku)', empty.k === 0 && empty.side === 'brak', JSON.stringify({ k: empty.k, side: empty.side }));

const c1 = chaseX({ dist_poi_atr: 0.2, moved_atr: 0.2, rsi_side_extreme: 0 });
const c2 = chaseX({ dist_poi_atr: 1.0, moved_atr: 1.0, rsi_side_extreme: 0.5 });
const c3 = chaseX({ dist_poi_atr: 2.0, moved_atr: 2.0, rsi_side_extreme: 1 });
ok('własność: pościg monotoniczny', c1.x < c2.x && c2.x < c3.x, `${c1.x} < ${c2.x} < ${c3.x}`);

const g0 = assess({ token: 'G0', asof: 1, tf: '1h', evidence: { S: { e: 0.9, c: 1 } },
  features: baseFeatures, geometry: { rr_entry: 5.21, sl_atr: 0.93, state: 'INVALIDATED', retr_depth: 0.6 } });
ok('własność: INVALIDATED → jakość geometrii 0 (i powód w why)',
  g0.geometry.quality === 0 && g0.why.some((w) => /UNIEWAŻNIONY/.test(w.text)),
  JSON.stringify(g0.risk.reasons));

console.log(`\nPASS ${pass}/${pass + (process.exitCode ? 1 : 0)}`);
