/**
 * ctx.mjs — PROTOTYP silnika kontekstu niebinarnego (załącznik do audytu t_08b1f51d).
 *
 * Cel: dowieść, że rekord z §4.2 raportu da się policzyć jako czystą funkcję (zero I/O)
 * i że zachowuje się zgodnie z tabelą §3.3 (geometria LONG + ujemny score → LONG/R reversal,
 * skrajny wskaźnik + pościg → profil Pułapka, brak struktury → brak wejścia).
 *
 * NIE jest to wersja produkcyjna: nie czyta /indicators, nie zna mnożników per-token.
 * Funkcje `geometryBase`, `geometryPenalty`, `stageOf` są PORTEM 1:1 z triage/triage_core.py
 * i mają golden testy parytetu w selftest.mjs.
 *
 * Wersja: ctx-1.0-prototype
 */

export const FAMILIES = ['S', 'M', 'X', 'V', 'H', 'P'];
export const FAMILY_LABELS = {
  S: 'structure', M: 'momentum', X: 'exhaustion', V: 'volume', H: 'htf', P: 'positioning',
};

/** Wagi profili (hipoteza startowa — do decyzji dopiero po N>=200, patrz raport §9). */
export const PROFILE_WEIGHTS = {
  tm:  { S: 0.15, M: 0.35, X: -0.10, V: 0.20, H: 0.30, P: 0.10 },
  rls: { S: 0.35, M: -0.05, X: 0.30, V: 0.10, H: 0.15, P: 0.15 },
  plt: { S: 0.10, M: 0.10, X: 0.10, V: 0.10, H: 0.10, P: 0.05 },
};

export const GEOM = { rr_min: 2.5, rr_strong: 3.5, rr_elite: 5.0, sl_atr_max: 3.0, zone_atr_max: 2.2 };

const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));

// ─────────────────────────────────────────────── geometria: port z triage_core.py
export function geometryBase(rr) {
  if (rr == null) return 0;
  if (rr >= GEOM.rr_elite) return 15;
  if (rr >= GEOM.rr_strong) return 10;
  if (rr >= GEOM.rr_min) return 5;
  if (rr >= 2.0) return 3;
  if (rr >= 1.5) return 2;
  if (rr >= 1.0) return 1;
  return 0;
}

export function geometryPenalty(slAtr, zoneAtr) {
  if ((slAtr != null && slAtr > GEOM.sl_atr_max) || (zoneAtr != null && zoneAtr > GEOM.zone_atr_max)) return 5;
  return 0;
}

/** Aliasy pól — dokładnie ten sam problem, który w Pythonie rozwiązuje _normalize(). */
function pick(ctx, long, short) {
  const v = ctx[long];
  if (v !== undefined && v !== null) return v;
  return ctx[short];
}

/** Etap 0–6, port `stage_of` (triage_core.py:125). */
export function stageOf(rawCtx) {
  const ctx = { ...rawCtx };
  if (ctx.lb_disqualifier === 'brak_danych' || ctx.atr == null || ctx.atr === 0) return 0;
  if (!ctx.has_bos) return 1;
  if (ctx.zone_type == null || ctx.zone_type === 'brak') return 2;
  let st = 3;
  const rd = pick(ctx, 'retr_depth', 'retrace');
  const inBand = rd != null && rd >= 0.45 && rd <= 0.85;
  if (pick(ctx, 'zone_fresh', 'unmitigated') && inBand) st = 4;
  if (st === 4 && (pick(ctx, 'sweep_seen', 'sweep') || pick(ctx, 'reclaim_ok', 'reclaim'))) st = 5;
  const rr = pick(ctx, 'rr_structural', 'rr');
  const zwatr = pick(ctx, 'zone_width_atr', 'width_atr');
  const age = pick(ctx, 'bars_since_bos', 'bos_age');
  if (st >= 5 && rr != null && rr >= GEOM.rr_min && ctx.geom_ok === true &&
      (zwatr == null || zwatr <= 2.5) && (age == null || age <= 40)) st = 6;
  return st;
}

export const STAGE_LABELS = {
  0: 'Brak danych', 1: 'Budowanie bazy', 2: 'BOS bez strefy',
  3: 'Strefa POI', 4: 'Przygotowanie', 5: 'Punkt wejścia', 6: 'Setup kompletny',
};

/** Jakość geometrii 0–100: continuous, z rozbiciem na składowe (bez klifu tieru). */
export function geometryQuality({ rr, sl_atr, zone_atr, state, retr_depth, fresh }) {
  const base = geometryBase(rr);                       // 0..15
  const pen = geometryPenalty(sl_atr, zone_atr);       // 0..5
  const rrPart = (base - pen) / 15;                    // 0..1
  const retrPart = retr_depth == null ? 0.5 : 1 - Math.min(1, Math.abs(retr_depth - 0.65) / 0.35);
  const freshPart = fresh == null ? 0.5 : (fresh ? 1 : 0.35);
  const stateMult = state === 'INVALIDATED' ? 0 : state === 'PENDING_RETEST' ? 0.6 : 1;
  const raw = (0.55 * rrPart + 0.25 * retrPart + 0.20 * freshPart) * stateMult;
  return {
    quality: Math.round(100 * clamp(raw)),
    rr_points: base,
    penalty: pen,
    state_mult: stateMult,
    parts: { rr: rrPart, retracement: retrPart, freshness: freshPart },
  };
}

// ─────────────────────────────────────────────── pościg / chasing (§3.5)
export function chaseX({ dist_poi_atr = 0, moved_atr = 0, rsi_side_extreme = 0 }) {
  const x = 0.55 * clamp(dist_poi_atr / 2) + 0.25 * clamp(moved_atr / 1) + 0.20 * clamp(rsi_side_extreme);
  const v = Math.round(100 * clamp(x));
  const state = v <= 30 ? 'ok' : v <= 60 ? 'ruch trwa' : v <= 80 ? 'późno' : 'pościg';
  return { x: v, state };
}

// ─────────────────────────────────────────────── profile jako rozkład (§3.6)
const sigma = (z) => 1 / (1 + Math.exp(-z));

export function profileShares(f) {
  const pTM = sigma(-1.2 + 2.4 * f.trend + 1.2 * f.fresh - 1.8 * f.chase + 0.6 * f.vol);
  const pRLS = sigma(-1.6 + 2.6 * f.sweep + 2.0 * f.exh + 1.4 * f.struct - 2.2 * f.chase);
  const pPLT = sigma(-2.0 + 2.8 * f.chase + 1.6 * f.exh + 1.0 * (1 - f.fresh) - 1.4 * f.struct);
  const arr = [pTM, pRLS, pPLT];
  const z = arr.reduce((a, b) => a + b, 0);
  const [tm, rls, plt] = arr.map((v) => v / z);
  const dominant = tm >= rls && tm >= plt ? 'TM' : rls >= plt ? 'RLS' : 'PLT';
  return { tm, rls, plt, dominant };
}

/** Wagi efektywne: ciągła mieszanka po przynależnościach profili (bez przełącznika). */
export function effectiveWeights(p) {
  const out = {};
  for (const fam of FAMILIES) {
    out[fam] = p.tm * PROFILE_WEIGHTS.tm[fam] + p.rls * PROFILE_WEIGHTS.rls[fam] + p.plt * PROFILE_WEIGHTS.plt[fam];
  }
  return out;
}

// ─────────────────────────────────────────────── konfluencja (§3.2–3.3)
/**
 * Dwie agregacje, obie liczone (diagnostyka + pomiar w §8 raportu):
 *  • k_lin = 100·|D| — średnia ważona dowodu; UWAGA: matematycznie k_lin = 100·strength·A,
 *    więc „siła" i „spójność" zlewają się w jedną liczbę, a neutralne rodziny rozcieńczają
 *    wynik (test prototypu: podręcznikowy reversal wyszedł 27/100).
 *  • k_l2  = 100·sqrt(Σ_support (w·c·e)² / Σ (w·c)²) — norma L2 dowodu PO STRONIE;
 *    mierzy masę dowodu popierającego stronę, nie uśrednia po rodzinach bez sygnału.
 *    Rekomendowana do rekordu; `conflict` liczy się osobno (nie dubluje kary).
 */
export function confluence(evidence, wEff) {
  let num = 0, den = 0, absDen = 0, cap2 = 0, support2 = 0, oppose2 = 0;
  const perFamily = {};
  for (const fam of FAMILIES) {
    const ev = evidence[fam] || { e: 0, c: 0 };
    const e = Number(ev.e) || 0;
    const c = Number(ev.c) || 0;
    const w = Number(wEff[fam]) || 0;
    num += w * c * e;
    den += Math.abs(w) * c;
    absDen += Math.abs(w) * c * Math.abs(e);
    cap2 += (Math.abs(w) * c) ** 2;
    perFamily[fam] = { w, e, c, contrib: w * c * e };
  }
  const D = den > 0 ? num / den : 0;                     // ∈ [-1,1]
  const A = absDen > 0 ? Math.abs(num) / absDen : 0;     // ∈ [0,1]
  const side = Math.abs(D) < 0.05 ? 'brak' : D > 0 ? 'LONG' : 'SHORT';
  const sgn = Math.sign(side === 'LONG' ? 1 : side === 'SHORT' ? -1 : 0);
  for (const fam of FAMILIES) {
    const s = perFamily[fam].contrib;
    if (Math.sign(s) === sgn) support2 += s * s;
    else oppose2 += s * s;
  }
  const kLin = Math.round(100 * Math.abs(D));            // = strength·coherence (zdegenerowane)
  const kL2 = cap2 > 0 ? Math.round(100 * Math.sqrt(support2 / cap2)) : 0;
  const aligned = FAMILIES.filter((f) => {
    const c = perFamily[f];
    return c.c > 0 && Math.abs(c.w) > 0.02 && Math.abs(c.e) > 0.05 && Math.sign(c.contrib) === sgn;
  });
  return {
    D: Number(D.toFixed(4)),
    A: Number(A.toFixed(4)),
    k: kL2,                                              // ← wartość rekomendowana do rekordu
    k_l2: kL2,
    k_lin: kLin,
    conflict: Math.round(100 * (1 - A)),
    side,
    signed: Math.round(100 * D),                         // -100..+100 do paska siły
    families_aligned: aligned.length,
    families_total: FAMILIES.length,
    per_family: perFamily,
  };
}

// ─────────────────────────────────────────────── rekord (§4.2)
export function assess(input) {
  const {
    token, asof, tf,
    evidence = {},
    features = { trend: 0.5, sweep: 0.5, exh: 0.5, chase: 0.5, fresh: 0.5, struct: 0.5, vol: 0.5 },
    geometry = {},
    versions = { formula: 'ctx-1.0-prototype' },
    freshness = { candle_age_min: 0, indicator_age_min: 0, geometry_age_min: 0, stale: false },
  } = input;

  const profiles = profileShares(features);
  const wEff = effectiveWeights(profiles);
  const conf = confluence(evidence, wEff);
  const geo = geometryQuality({
    rr: geometry.rr_entry, sl_atr: geometry.sl_atr, zone_atr: geometry.zone_atr,
    state: geometry.state, retr_depth: geometry.retr_depth, fresh: geometry.zone_fresh,
  });
  const chase = chaseX({
    dist_poi_atr: geometry.dist_poi_atr ?? 0,
    moved_atr: geometry.moved_atr ?? 0,
    rsi_side_extreme: features.rsi_side_extreme ?? 0,
  });
  const stage = geometry.stage ?? stageOf(geometry.ctx || {});

  const sizeMult = chase.x > 80 ? 0.25 : chase.x > 60 ? 0.5 : chase.x > 30 ? 0.75 : 1.0;

  const why = [
    {
      metric: 'confluence.k', value: conf.k,
      text: `${conf.families_aligned}/${conf.families_total} rodzin po stronie ${conf.side}; spójność ${Math.round(conf.A * 100)} %` +
            ` (K_L2 ${conf.k_l2}, K_lin ${conf.k_lin})`,
    },
    {
      metric: 'geometry.quality', value: geo.quality,
      text: `RR ${geometry.rr_entry ?? '—'} → ${geo.rr_points}/15 pkt` +
            (geo.penalty ? `, kara −${geo.penalty}` : '') +
            (geo.state_mult === 0 ? ', setup UNIEWAŻNIONY → geometria 0' : ''),
    },
    { metric: 'chase.x', value: chase.x, text: `${chase.state}: ${geometry.dist_poi_atr ?? 0} ATR od POI` },
    {
      metric: 'profiles', value: profiles.dominant,
      text: `TM ${Math.round(profiles.tm * 100)} % / RLS ${Math.round(profiles.rls * 100)} % / PLT ${Math.round(profiles.plt * 100)} %`,
    },
  ];

  const missing = [];
  for (const fam of FAMILIES) if (!evidence[fam] || !evidence[fam].c) missing.push(`brak danych: ${FAMILY_LABELS[fam]}`);

  return {
    token, asof, tf, versions,
    side: { label: conf.side, signed: conf.signed, strength: conf.k, confidence: Number((conf.A).toFixed(2)) },
    evidence,
    confluence: {
      k: conf.k, k_l2: conf.k_l2, k_lin: conf.k_lin, conflict: conf.conflict, method: 'ctx-w1-l2',
      families_aligned: conf.families_aligned, families_total: conf.families_total,
    },
    geometry: {
      stage, stage_label: STAGE_LABELS[stage], quality: geo.quality,
      rr_entry: geometry.rr_entry ?? null, sl_atr: geometry.sl_atr ?? null, zone_atr: geometry.zone_atr ?? null,
      progress: geometry.retr_depth ?? null, dist_entry_atr: geometry.dist_poi_atr ?? null,
      invalidation_atr: geometry.invalidation_atr ?? null, state: geometry.state || 'UNKNOWN',
    },
    phase: { label: STAGE_LABELS[stage], velocity: geometry.velocity ?? null, eta_bars: geometry.eta_bars ?? null },
    chase,
    profiles: {
      tm: Number(profiles.tm.toFixed(3)), rls: Number(profiles.rls.toFixed(3)),
      plt: Number(profiles.plt.toFixed(3)), dominant: profiles.dominant,
    },
    risk: {
      rr_entry: geometry.rr_entry ?? null, size_mult: sizeMult,
      reasons: [
        ...(geo.state_mult === 0 ? ['setup unieważniony'] : []),
        ...(chase.x > 60 ? [`pościg ${chase.x}/100`] : []),
        ...((geometry.rr_entry ?? Infinity) < GEOM.rr_min ? [`RR ${geometry.rr_entry} < ${GEOM.rr_min}`] : []),
      ],
    },
    freshness, why, missing,
    neutral_reason: missing.length ? 'niektóre rodziny bez danych — liczone jako neutralne (c=0)' : null,
  };
}
