/**
 * geometrySanity_selftest.mjs — sanity geometrii TP/SL po stronie Node
 * (karta t_75f566f6).
 *
 * Ten sam kontrakt co observations/geometry_sanity.py: TP przycinamy do
 * limitu ATR, SL tylko oznaczamy, RR liczymy PO sanity, RR < 1.0 = slaba
 * geometria (T0, nie alert).
 *
 * Uruchomienie:  node backend/geometrySanity_selftest.mjs
 * Kod wyjścia 1 przy dowolnym FAIL.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'geom-t75-'))
const cfgPath = path.join(tmp, 'geometry_config.json')
fs.writeFileSync(cfgPath, JSON.stringify({
  min_rr: 1.0,
  max_rr: 20.0,
  min_risk_pct: 0.0001,
  max_tp_mult: { '1w': 3.0, '1d': 3.0, default: 4.0 },
  max_sl_pct: { '1w': 0.25, '1d': 0.25, default: 0.10 },
  max_tp_pct: { '1w': null, '1d': null, default: null },
}))
process.env.OBS_GEOM_CONFIG = cfgPath

const mod = await import('./observationsRoutes.js')
const { sanitizeGeometryLevels, geomConfig } = mod

let pass = 0
const fails = []
function check(name, cond, detail) {
  if (cond) { pass++; return true }
  fails.push(`${name}${detail ? ' — ' + detail : ''}`)
  return false
}
const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps

/* ── 1. config z pliku ─────────────────────────────────────────────────── */
const cfg = geomConfig()
check('config: min_rr z pliku', close(cfg.min_rr, 1.0), String(cfg.min_rr))
check('config: max_rr z pliku', close(cfg.max_rr, 20.0), String(cfg.max_rr))
check('config: max_tp_mult 1w', close(cfg.max_tp_mult['1w'], 3.0))

/* ── 2. KAITO 1w LONG: TP1 6,7x ceny -> przyciete, RR w 1,5-4,0 ────────── */
{
  const atr = 0.008
  const r = sanitizeGeometryLevels('LONG',
    { entry: 0.1475, sl: 0.1380, tp1: 1.0460, tp2: 1.3731 }, atr, '1w')
  const maxDist = 3.0 * atr
  check('KAITO: TP1 przyciete do limitu ATR',
    close(Math.abs(r.levels.tp1 - 0.1475), maxDist, 1e-9),
    String(r.levels.tp1))
  check('KAITO: warning TP przyciete', r.warnings.includes('TP przyciete (ATR)'))
  // SL 0,1380 to 6,4 % od entry — mieci sie w limicie 25 % dla 1w
  check('KAITO: SL mieci sie w limicie 1w', !r.warnings.includes('SL za szeroki'))
  check('KAITO: SL NIE przyciete', close(r.levels.sl, 0.1380))
  check('KAITO: RR w 1,5-4,0', r.rr1 >= 1.5 && r.rr1 <= 4.0, String(r.rr1))
  check('KAITO: RR <= 20', r.rr1 <= 20 + 1e-9, String(r.rr1))
  check('KAITO: nie slaba geometria', r.weak === false)
}

/* ── 3. SAGA 1w LONG: RR 70 -> przyciete do limitu ATR ─────────────────── */
{
  const atr = 0.005
  const r = sanitizeGeometryLevels('LONG',
    { entry: 0.0189, sl: 0.0122, tp1: 0.06498, tp2: 0.0727 }, atr, '1w')
  check('SAGA: TP1 przyciete', close(Math.abs(r.levels.tp1 - 0.0189), 3.0 * atr, 1e-9),
    String(r.levels.tp1))
  check('SAGA: RR w 1,5-4,0', r.rr1 >= 1.5 && r.rr1 <= 4.0, String(r.rr1))
  check('SAGA: zero RR > 20', r.rr1 <= 20 + 1e-9, String(r.rr1))
  // TP1 i TP2 po przycieciu trafiaja w ten sam limit -> drabina spada do TP1
  check('SAGA: TP2 spada do null (jak w Pythonie)', r.levels.tp2 === null,
    String(r.levels.tp2))
}

/* ── 4. XLM 1w SHORT: SL 90% ceny -> tylko ostrzezenie, RR < 1 = slaba ──── */
{
  const atr = 0.01
  const r = sanitizeGeometryLevels('SHORT',
    { entry: 0.1196, sl: 0.2271, tp1: 0.0880 }, atr, '1w')
  check('XLM: SL za szeroki', r.warnings.includes('SL za szeroki'))
  check('XLM: SL NIE przyciete', close(r.levels.sl, 0.2271))
  check('XLM: slaba geometria', r.weak === true)
}

/* ── 5. limit RR: male ryzyko, TP daleko -> RR <= 20 ───────────────────── */
{
  const r = sanitizeGeometryLevels('LONG',
    { entry: 100.0, sl: 99.9, tp1: 130.0 }, 1.0, '1h')
  check('limit RR: RR <= 20', r.rr1 <= 20 + 1e-6, String(r.rr1))
  check('limit RR: TP przyciete', r.warnings.includes('TP przyciete (ATR)'))
}

/* ── 6. poprawna geometria -> bez zmian i bez ostrzezen ───────────────── */
{
  // 1h: mult 4,0 * ATR 3,0 = 12 > |110-100| = 10 -> TP bez zmian
  const r = sanitizeGeometryLevels('LONG',
    { entry: 100, sl: 95, tp1: 110 }, 3.0, '1h')
  check('ok: TP bez zmian', close(r.levels.tp1, 110))
  check('ok: RR 2.0', close(r.rr1, 2.0, 1e-6), String(r.rr1))
  check('ok: brak ostrzezen', r.warnings.length === 0, r.warnings.join(','))
  check('ok: nie slaba', r.weak === false)
}

/* ── 7. brak ATR -> brak przycinania po ATR, ale limit RR dziala ─────── */
{
  const r = sanitizeGeometryLevels('LONG',
    { entry: 100, sl: 99, tp1: 130 }, null, '1w')
  check('bez ATR: RR <= 20', r.rr1 <= 20 + 1e-6, String(r.rr1))
}

/* ── 8. SHORT: TP w dol, kierunek przycinania ─────────────────────────── */
{
  // 1h: mult 4,0 * ATR 2,0 = 8 -> TP1 = 92, risk = 5 -> RR 1,6
  const r = sanitizeGeometryLevels('SHORT',
    { entry: 100, sl: 105, tp1: 80 }, 2.0, '1h')
  check('SHORT: TP1 przyciete w dol', close(r.levels.tp1, 100 - 8, 1e-9),
    String(r.levels.tp1))
  check('SHORT: RR 1.6', close(r.rr1, 1.6, 1e-6), String(r.rr1))
}

/* ── 9. degenerate: entry == SL -> RR niepoliczalne, slaba geometria ───── */
{
  // VPS id=3740: entry == SL (0,000569) po zaokragleniu ceny
  const r = sanitizeGeometryLevels('LONG',
    { entry: 0.000569, sl: 0.000569, tp1: 0.0005775 }, 0.0000047, '1w')
  check('degenerate: wykryty', r.degenerate === true)
  check('degenerate: RR null', r.rr1 === null, String(r.rr1))
  check('degenerate: slaba geometria', r.weak === true)
}

/* ── 10. zwykly stop 0,1 % NIE jest degenerate ────────────────────────── */
{
  const r = sanitizeGeometryLevels('LONG',
    { entry: 100.0, sl: 99.9, tp1: 130.0 }, 1.0, '1h')
  check('zwykly stop: nie degenerate', r.degenerate === false)
  check('zwykly stop: RR <= 20', r.rr1 <= 20 + 1e-6, String(r.rr1))
}

/* ── 11. limit % TP z configu (1w, ATR 41 % ceny) ─────────────────────── */
{
  fs.writeFileSync(cfgPath, JSON.stringify({
    min_rr: 1.0,
    max_rr: 20.0,
    min_risk_pct: 0.0001,
    max_tp_mult: { '1w': 3.0, '1d': 3.0, default: 4.0 },
    max_sl_pct: { '1w': 0.25, '1d': 0.25, default: 0.10 },
    max_tp_pct: { '1w': 0.9, '1d': 0.9, default: null },
  }))
  const mod2 = await import('./observationsRoutes.js?v=2')
  const r = mod2.sanitizeGeometryLevels('LONG',
    { entry: 0.247475, sl: 0.13804, tp1: 0.553051 }, 0.1019, '1w')
  check('limit %: TP dociete do 90 % od entry',
    close(r.levels.tp1, 0.247475 + 0.9 * 0.247475, 1e-9), String(r.levels.tp1))
  check('limit %: TP ponizej 2x ceny', r.levels.tp1 / 0.247475 < 2.0)
}

fs.rmSync(tmp, { recursive: true, force: true })

console.log(`geometrySanity_selftest: ${pass} PASS, ${fails.length} FAIL`)
if (fails.length) {
  for (const f of fails) console.log('FAIL: ' + f)
  process.exit(1)
}
