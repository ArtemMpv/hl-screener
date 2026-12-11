import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * observationsRoutes.js — API sekcji "Obserwacje" (SPEC-OBSERWACJE-FEED §1-§3).
 *
 * Baza: <OBS_DIR>/obs.sqlite (WAL) — pisze job Python
 * (run_observations.py), czyta i dopisuje Node (ten modul).
 *
 * Endpointy:
 *   GET    /observations              lista + filtry + sortowanie + liczniki
 *   GET    /observations/counts       licznik: nowe / skomentowane / do rozliczenia
 *   GET    /observations/report       raport kalibracyjny (z realnych danych)
 *                                     aliasy: /api/report/kalibracja(.json)
 *   GET    /observations/:id          obserwacja + watek komentarzy + outcome log
 *   GET    /observations/:id/chart     wykres planu: swiece + poziomy + strefa POI
 *   POST   /observations              utworzenie obserwacji (silnik/PM)
 *   POST   /observations/:id/comments komentarz PM (append-only + etykiety)
 *   PUT    /observations/comments/:id edycja WLASNEGO komentarza (edited=1)
 *   PATCH  /observations/:id/status   szybkie akcje UI (§6)
 *
 * ZASADY (§7):
 *  - komentarz NIE zmienia zadnych poziomow (tylko comment_count i status)
 *  - obserwacja != rekomendacja (etykieta w UI, pole `missing` w kontekście)
 *  - zero alertow Telegram z tej sekcji
 */
import fs from 'fs'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'child_process'
// Karta t_9f345730: JEDNA definicja PF dla calego paper tradingu. Kazda liczba
// `pf` w tym module powstaje w paperPf.js — inaczej licznik i mianownik licza
// sie na roznej podstawie (bylo: waga size_pct) niz reszta odpowiedzi.
import {
  PF_BASIS, PF_DEFINITION, pfFields,
} from './paperPf.js'
// A13-AGENT-ONLY-TOP-2026-12-07: bramka „autor = agent”. Modul czysty
// (testowalny w src/tests/agentGate.test.js).
import { splitAgentGate, decorateSetupRow, applyAgentLevels } from './agentGate.js'
// Karta t_b202b0c2 (R1/R2/R3): ranking na NAJNOWSZYM przebiegu selektora +
// walidacja aktualności planu na zamkniętych świecach (LIVE/TRIGGERED/
// DONE_TP/DONE_SL/STALE/NO_DATA). Moduł czysty I/O na plikach świec.
import {
  annotateSetupFreshness, FRESH_EXCLUDED_FROM_TOP,
} from './setupFreshness.js'
// Karta t_94f98662: widocznosc niskiego `score_final` (etykieta, ZERO filtrow).
import {
  LOW_SCORE_FINAL, isLowScoreFinal, penaltyCodes, lowScoreLabel,
} from './scoreAlertFlag.js'
// Karta t_67696dd7: DWIE nowe metryki w `/api/v1/paper/stats`:
// `by_setup` (rozklad wynikow per modul i per TF) oraz `alert_bez_zlecenia`
// (alerty bez pozycji, z podzialem na powody). Modul jest CZYSTY — liczy
// z listy wierszy, wiec da sie go przetestowac bez bazy.
import {
  bySetupFromRows, alertsWithoutOrder, setupModule, SETUP_MODULES,
} from './paperMetrics.js'

const OBS_DIR = process.env.OBS_DIR || path.join(__dirname, '..', 'observations')
const OBS_DB = process.env.OBS_DB || path.join(__dirname, '..', 'data', 'observations', 'obs.sqlite')
// Dane swiec Hyperliquid: <DATA_DIR>/<TOKEN>/perp/hyperliquid/<tf>/data.json
const DATA_DIR = process.env.OBS_DATA_DIR || process.env.DATA_DIR || path.join(__dirname, '..', 'data')
// Karta t_92d2092f: aktywne uniwersum HL (server.js refreshUniverse).
// Token delisted / poza uniwersum NIGDY nie pojawia sie na liscie setupow,
// nawet jesli obserwacja powstala wczesniej, gdy token byl aktywny.
let _uniSetCache = { ts: 0, set: null }
function activeUniverseSet() {
  const now = Date.now()
  if (_uniSetCache.set && now - _uniSetCache.ts < 60000) return _uniSetCache.set
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'universe.json'), 'utf-8'))
    const arr = Array.isArray(raw) ? raw : (raw.tokens || raw.universe || raw.list || [])
    _uniSetCache = { ts: now, set: new Set(arr.map(x => String(x))) }
    return _uniSetCache.set
  } catch (e) {
    _uniSetCache = { ts: now, set: null }
    return null
  }
}
function inActiveUniverse(tok) {
  if (tok === 'MARKET') return true
  const s = activeUniverseSet()
  if (!s) return true            // fail-open: brak pliku => nie blokuj listy
  return s.has(String(tok))
}
// TF planu (prezentacji) — tak samo jak observations/plan_apply.py (PLAN_TF_MAP)
const PLAN_TF_MAP = {
  '1d': '1d', '8h': '1d', '4h': '3h', '3h': '3h',
  '2h': '1h', '1h': '1h', '30m': '1h', '15m': '1h',
}
const CHART_TF_ALLOWED = ['15m', '1h', '3h', '1d']

const VALID_TAGS = [
  'zgadzam_sie', 'nie_zgadzam_sie', 'za_plytko', 'za_pozno', 'inny_kierunek',
  'czekam_na_sweep', 'czekam_na_close', 'zamknij', 'do_obserwacji',
]
const VALID_STATUS = ['nowa', 'obejrzana', 'skomentowana', 'zaakceptowana', 'odrzucona', 'wygasla',
  'rozliczona', 'do_rozliczenia']
// Statusy ZYCIA OBSERWACJI — osobna kolumna obs_status.
// Filtr ?status=rozliczona|do_rozliczenia|wygasla dziala na obs_status;
// pozostale wartosci (nowa/obejrzana/...) na kolumnie `status` (decyzja PM).
const LIFECYCLE_STATUS = ['rozliczona', 'do_rozliczenia', 'wygasla', 'podglad',
  // karta t_d18c64a4: plan odrzucony przez silnik (plan_state_check).
  // Wiersz NIE jest filtrowany — jedzie do UI i tam trafia do osobnej
  // zwijanej grupy "anulowane — plan sie zmienil".
  'anulowana']
// `plan` = zwierciadlo TOP 10 planow z `plan_log` (karta t_57cc50d2) —
// wiersz podgladowy: nie jest rozliczany, nie wchodzi do paper.
const VALID_KIND = ['struktura', 'propozycja', 'alert', 'kontekst', 'notatka_pm', 'plan']
const VALID_OUTCOME = ['tp', 'sl', 'invalidacja', 'wygasla_ttl', 'nierozstrzygnieta',
  // karta t_d18c64a4: plan odrzucony przez silnik (nie wynik cenowy)
  'plan_uniewazniony']
const QUICK_ACTIONS = {
  obejrzane: 'obejrzana',
  zaakceptowana: 'zaakceptowana',
  odrzucona: 'odrzucona',
  wygasla: 'wygasla',
}
// etapy 3-4 -> struktura, 5-6 -> propozycja
const KIND_BY_STAGE = { 3: 'struktura', 4: 'struktura', 5: 'propozycja', 6: 'propozycja' }
const COOLDOWN_H = 6.0

let _db = null
function db() {
  if (_db) return _db
  _db = new DatabaseSync(OBS_DB)
  _db.exec('PRAGMA journal_mode=WAL')
  _db.exec('PRAGMA busy_timeout=8000')
  _db.exec('PRAGMA foreign_keys=ON')
  // Migracja: kolumna obs_status (cykl zycia obserwacji). Idempotentna.
  try {
    const cols = _db.prepare('PRAGMA table_info(observations)').all()
    if (!cols.some(c => c.name === 'obs_status')) {
      _db.exec("ALTER TABLE observations ADD COLUMN obs_status TEXT NOT NULL DEFAULT 'do_rozliczenia'")
    }
  } catch (e) {
    console.error('[observations] migracja obs_status:', e.message)
  }
  return _db
}

function parseCtx(raw) {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try { return JSON.parse(raw) } catch { return {} }
}

// INT-3 (karta t_a776cf18): proweniencja wiersza obok `source`.
// `source` zostaje bez zmian (legacy — czytane nizej), a `provenance` mowi,
// SKAD wiersz przyszedl. Wartosc jest liczona Z DANYCH (candidate_id /
// plan_run_id), nie z etykiety wywolania: podmiana `source` nie zmienia pola.
// Slownik: triage_cand (kandydat triage), plan_log (plan z plan_log),
// manual (wpis czlowieka/API). `engine_direct` nie istnieje — niewymierne.
const PROVENANCE_VALUES = ['triage_cand', 'plan_log', 'manual']

function provNonEmpty(v) {
  if (v === null || v === undefined) return false
  if (typeof v === 'string') return v.trim() !== ''
  if (typeof v === 'number') return Math.trunc(v) !== 0
  return true
}

function provenanceOf(cand, ctx, source) {
  const c = (cand && typeof cand === 'object') ? cand : {}
  const x = (ctx && typeof ctx === 'object') ? ctx : {}
  let cid = provNonEmpty(c.cand_id) ? c.cand_id : c.id
  if (!provNonEmpty(cid)) cid = x.candidate_id
  if (provNonEmpty(cid)) return 'triage_cand'
  let prid = x.plan_run_id
  if (!provNonEmpty(prid)) prid = c.plan_run_id
  if (!provNonEmpty(prid) && x.plan && typeof x.plan === 'object') prid = x.plan.plan_run_id
  if (provNonEmpty(prid)) return 'plan_log'
  const lbl = String(source !== undefined && source !== null ? source : (c.source || '')).trim().toLowerCase()
  if (['bill', 'pm', 'manual'].includes(lbl)) return 'manual'
  return null
}

function rowToObs(r) {
  if (!r) return null
  const o = { ...r }
  o.context_json = parseCtx(o.context_json)
  o.comment_count = Number(o.comment_count || 0)
  // Miękkie reguły (M1..M5) — zapisane w context_json przez soft_rules.py
  const ctx = o.context_json
  o.warnings = Array.isArray(ctx.warnings) ? ctx.warnings : []
  o.penalties = Array.isArray(ctx.penalties) ? ctx.penalties : []
  o.score_penalty_total = Number(ctx.score_penalty_total || 0)
  o.score_base = ctx.score_base !== undefined && ctx.score_base !== null
    ? Number(ctx.score_base)
    : (o.score_q !== null && o.score_q !== undefined ? Number(o.score_q) : null)
  o.score_final = ctx.score_final !== undefined && ctx.score_final !== null
    ? Number(ctx.score_final) : o.score_base
  // Karta t_94f98662: flaga WIDOCZNOSCI (nie filtr!). Alert z niskim
  // score_final dostaje etykietę, ale NIE znika z listy.
  o.low_score_final = isLowScoreFinal(o.score_final)
  o.low_score_threshold = LOW_SCORE_FINAL
  o.penalty_codes = penaltyCodes(o.penalties)
  o.low_score_label = lowScoreLabel(o.score_final, o.penalty_codes)
  o.rr_at_trigger = ctx.rr_at_trigger !== undefined ? ctx.rr_at_trigger : ctx.rr
  o.role = ctx.role || null
  // INT-3 (karta t_a776cf18): `provenance` obok `source` — skad wiersz
  // przyszedl (triage_cand / plan_log / manual). NULL dla wierszy sprzed
  // wdrozenia: historii NIE backfillujemy. UI czyta `source` jak dotad.
  o.provenance = (ctx.provenance !== undefined && ctx.provenance !== null
    && String(ctx.provenance).trim() !== '') ? String(ctx.provenance) : null
  // PLAN (A2/C1/C2/C3) — pola planu zyja w context_json
  o.plan_state = ctx.plan_state || null
  o.plan_reason = ctx.plan_reason || null
  o.plan_frozen = ctx.plan_frozen === true
  o.plan_calc_ts = ctx.plan_calc_ts !== undefined ? ctx.plan_calc_ts : null
  o.superseded_by = ctx.superseded_by !== undefined ? ctx.superseded_by : null
  o.entry_trigger = ctx.entry_trigger !== undefined ? ctx.entry_trigger : null
  o.entry_limit = ctx.entry_limit !== undefined ? ctx.entry_limit : null
  o.invalidation = ctx.invalidation !== undefined ? ctx.invalidation : null
  o.rr_entry = ctx.rr_entry !== undefined ? ctx.rr_entry : null
  o.targets = Array.isArray(ctx.targets) ? ctx.targets : []
  // Karta t_75f566f6: sanity geometrii TP/SL + walidacja strony triggera.
  // UI (SetupView) pokazuje te ostrzezenia jako chipy obok ostrzezen setupu.
  o.geom_warnings = Array.isArray(ctx.geom_warnings) ? ctx.geom_warnings : []
  o.geom_label = ctx.geom_label || null
  o.geom_trigger_side_invalid = !!ctx.geom_trigger_side_invalid
  o.geom_trigger_side_reason = ctx.geom_trigger_side_reason || null
  // Analityk setupow (karta t_b3dbbb35) — ocena kontekstu 0..100 + komponenty
  o.signal_confidence = ctx.signal_confidence !== undefined && ctx.signal_confidence !== null
    ? Number(ctx.signal_confidence)
    : null
  o.confidence_components = ctx.confidence_components && typeof ctx.confidence_components === 'object'
    ? ctx.confidence_components
    : null
  o.context_warnings = Array.isArray(ctx.context_warnings) ? ctx.context_warnings : []
  // C1: wiersz zastapiony nowsza obserwacja tej samej trojki — domyslnie
  // ukryty w UI (filtr ?include_superseded=1 pokazuje historie).
  o.superseded = String(o.plan_state || '').toUpperCase() === 'SUPERSEDED'
  return o
}

function validateTags(tags) {
  const ok = [], bad = []
  for (const t of (tags || [])) {
    const s = String(t).trim()
    if (!s) continue
    if (VALID_TAGS.includes(s)) { if (!ok.includes(s)) ok.push(s) }
    else bad.push(s)
  }
  return [ok, bad]
}

// ------------------------------------------------------------------ list
function buildWhere(q) {
  const where = [], args = []
  const inList = (col, raw) => {
    const vals = String(raw).split(',').map(s => s.trim()).filter(Boolean)
    if (!vals.length) return
    where.push(`${col} IN (${vals.map(() => '?').join(',')})`)
    args.push(...vals)
  }
  // SPEC §2: domyslny widok = kind ∈ {propozycja, alert, notatka_pm}
  // + struktura z score_q >= 40. Wlaczany, gdy zaden filtr nie podano.
  // Karta t_57cc50d2: `plan` (TOP 10 z plan_log) jest w widoku domyslnym —
  // to ta sama informacja, ktora PM widzi na Pulpicie.
  const explicit = q.kind || q.direction || q.tf || q.stage !== undefined && q.stage !== ''
    || q.status || q.score_q !== undefined && q.score_q !== '' || q.source
  if (!explicit && (q.widok_domyslny === undefined || q.widok_domyslny === '1' || q.widok_domyslny === 'true')) {
    where.push("(kind IN ('selekcja','propozycja','alert','notatka_pm','plan') OR (kind='struktura' AND COALESCE(score_q,0) >= 40))")
  }
  if (q.kind && q.kind !== undefined) inList('kind', q.kind)
  if (q.direction) inList('direction', q.direction)
  if (q.tf) inList('tf', q.tf)
  if (q.stage !== undefined && q.stage !== '') { where.push('stage = ?'); args.push(Number(q.stage)) }
  // C1: wiersze SUPERSEDED (zastapione nowsza obserwacja tej samej trojki
  // token/tf/direction) sa domyslnie UKRYTE. ?include_superseded=1 pokazuje
  // pelna historie.
  const incSup = String(q.include_superseded || '') === '1'
    || String(q.include_superseded || '') === 'true'
  if (!incSup) {
    where.push("COALESCE(json_extract(context_json,'$.plan_state'),'') <> 'SUPERSEDED'")
  }
  if (q.status) {
    // statusy zycia -> obs_status; pozostale -> status (decyzja PM)
    const vals = String(q.status).split(',').map(s => s.trim()).filter(Boolean)
    const life = vals.filter(v => LIFECYCLE_STATUS.includes(v))
    const pm = vals.filter(v => !LIFECYCLE_STATUS.includes(v))
    const parts = []
    if (life.length) {
      parts.push(`obs_status IN (${life.map(() => '?').join(',')})`)
      args.push(...life)
    }
    if (pm.length) {
      parts.push(`status IN (${pm.map(() => '?').join(',')})`)
      args.push(...pm)
    }
    if (parts.length) where.push(`(${parts.join(' OR ')})`)
  }
  if (q.score_q !== undefined && q.score_q !== '') { where.push('score_q >= ?'); args.push(Number(q.score_q)) }
  // ?min_rr=2.0 — OPCJONALNY filtr (domyslnie lista jest BEZ filtra rr,
  // zeby PM widzial wszystkie setupy; niski RR to kara M3, nie blokada).
  if (q.min_rr !== undefined && q.min_rr !== '') {
    const mr = Number(q.min_rr)
    if (Number.isFinite(mr)) {
      where.push("(json_extract(context_json,'$.rr') >= ? OR (json_extract(context_json,'$.rr') IS NULL AND json_extract(context_json,'$.rr_at_trigger') >= ?))")
      args.push(mr, mr)
    }
  }
  if (q.source) inList('source', q.source)
  const only = String(q.tylko_skomentowane || '')
  if (only === '1' || only === 'true') where.push('comment_count > 0')
  if (only === 'tylko_moje' || only === 'moje') where.push("source = 'pm'")
  return { where, args }
}

function listObservations(q) {
  const { where, args } = buildWhere(q)
  let sql = 'SELECT * FROM observations'
  if (where.length) sql += ' WHERE ' + where.join(' AND ')
  const sort = String(q.sort || 'nowe')
  if (sort === 'score_q') sql += ' ORDER BY COALESCE(score_q,0) DESC, ts DESC, id DESC'
  // Sortowanie po SCORE FINAL (score bazowy - kary M1..M5).
  else if (sort === 'score_final') sql += " ORDER BY COALESCE(json_extract(context_json,'$.score_final'), score_q, 0) DESC, ts DESC, id DESC"
  else if (sort === 'blisko_wjjscia') sql += ' ORDER BY stage DESC, ts DESC, id DESC'
  else sql += ' ORDER BY ts DESC, id DESC'
  const limit = Math.min(Number(q.limit || 200) || 200, 1000)
  const offset = Math.max(Number(q.offset || 0) || 0, 0)
  sql += ' LIMIT ? OFFSET ?'
  const rows = db().prepare(sql).all(...args, limit, offset)
  const out = rows.map(rowToObs)
  // Karta t_bc647a5f: korekty poziomow PM (drag na wykresie) widoczne w KAZDYM
  // wierszu listy — jedno zapytanie na stronę (bez N+1). Brak tabeli = brak korekt.
  try {
    const ovr = overridesByIds(db(), out.map(o => o.id))
    for (const o of out) o.levels_override = ovr[Number(o.id)] || null
  } catch (e) { for (const o of out) o.levels_override = null }
  // Karta t_d18c64a4: wiersze 'anulowana' (plan odrzucony przez silnik) niosa
  // powod w `obs_outcome_log` (method='plan_state_check', note=reason z
  // plan_log). Doklejamy go do wiersza, zeby UI pokazalo POWOD, nie ukrywalo
  // faktu. Jedno zapytanie na liste (bez N+1).
  const ann = out.filter(o => o && o.obs_status === 'anulowana')
  if (ann.length) {
    const stmt = db().prepare(
      'SELECT obs_id, resolved_by, method, note, ts FROM obs_outcome_log' +
      ' WHERE obs_id=? ORDER BY ts DESC, id DESC LIMIT 1')
    for (const o of ann) {
      let g = null
      try { g = stmt.get(Number(o.id)) } catch (e) { g = null }
      if (g) {
        o.outcome_note = g.note || null
        o.outcome_method = g.method || null
        o.outcome_resolved_by = g.resolved_by || null
        o.plan_reason_now = o.outcome_note || o.plan_reason || null
      } else {
        o.plan_reason_now = o.plan_reason || null
      }
    }
  }
  return out
}

/* ---------------------------------------------------------------- SETUPS
 * Karta t_7dc24560 — PULPIT: TOP 10/20 setupów Obserwatora ze WSZYSTKICH
 * silników (ichi-rsi, Lil Ben, BB) + TOP 2–3 per silnik.
 *
 * Jedno zapytanie SQL po AKTYWNYCH obserwacjach w oknie czasu, filtr stanu
 * planu (domyślnie CZEKA), ranking po ocenie (score_final, potem score_q)
 * i osobne grupy per silnik. UI NIE liczy rankingu — czyta gotową listę.
 *
 * Silnik czytamy z `context_json.engine` (ingest zapisuje tam źródło:
 * `ichimoku_rsi` / `forward_lilben` / `bollinger_confirm`, czasem połączenie
 * `bollinger_confirm,ichimoku_rsi`). Wiersze historyczne mają `triage` /
 * `triage_cand` — nie da się im przypisać silnika, więc są pomijane
 * (licznik `skipped_no_engine` w odpowiedzi, zero zgadywania).
 */
const SETUP_ENGINES = ['ichimoku_rsi', 'forward_lilben', 'bollinger_confirm']
const SETUP_ACTIVE_STATUS = ['do_rozliczenia', 'podglad']

/* ---------------------------------------------------- KOLEJNOŚĆ PREZENTACJI TOP
 * Karta t_5d918798 (decyzja PM / Bill 2026-12-02, zastępuje rundy po TF):
 *   1. Sortowanie główne: `score_final` DESC (z fallbackiem na `score_q`).
 *   2. Cap 2 wiersze na TF (`SETUP_TF_CAP = 2`) — żaden TF nie zalewa TOP 10/20.
 *   3. Bramka widoczności: >= 45 → 'setup', 30–44 → 'obserwacja', < 30 → poza tabelą.
 *   4. Zero zmian w transakcjach, scoringu i papierze — reguła prezentacji.
 *
 * UWAGA: moduł ma JUŻ `TF_RANK`/`tfRank()` dla podsumowania nieobecności
 * (karta t_cf594ce5, skala 1w=7…15m=0.2, „brak TF” = 0). Nie ruszamy tamtych —
 * tutaj są osobne nazwy dla etykiet/indeksów prezentacji.
 */
const SETUP_TF_RANK = { '1w': 0, '1d': 1, '4h': 2, '3h': 3, '2h': 4, '1h': 5, '15m': 6 }
const SETUP_TF_RANK_UNKNOWN = 99
const SETUP_TF_LABEL = {
  '1w': '1W', '1d': '1D', '4h': '4H', '3h': '3H', '2h': '2H', '1h': '1H', '15m': '15M',
}
const SETUP_TF_CAP = 2
// karta t_3c5390fb: cap 2/TF dotyczy tylko TOP <= 10 (limit > tej wartości => bez capu)
const SETUP_TF_CAP_MAX_LIMIT = 10
const SETUP_MIN_SCORE_VISIBLE = 30
const SETUP_MIN_SCORE_SETUP = 45

function setupVisibilityTier(score) {
  if (score == null || !Number.isFinite(Number(score))) return 'hidden'
  const n = Number(score)
  if (n < SETUP_MIN_SCORE_VISIBLE) return 'hidden'
  return n >= SETUP_MIN_SCORE_SETUP ? 'setup' : 'obserwacja'
}

/** „1D”/„1d”/„ 1d ” → 1 · nieznany TF → SETUP_TF_RANK_UNKNOWN */
function setupTfRank(tf) {
  const key = String(tf == null ? '' : tf).trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(SETUP_TF_RANK, key)
    ? SETUP_TF_RANK[key] : SETUP_TF_RANK_UNKNOWN
}

/** etykieta do badge'a w UI — liczy backend, żeby klient nie mapował stringów */
function setupTfLabel(tf) {
  const raw = String(tf == null ? '' : tf).trim()
  const key = raw.toLowerCase()
  return SETUP_TF_LABEL[key] || raw.toUpperCase() || null
}

/** sortowanie TOP po (score_final DESC, ts DESC, tf_rank ASC, id DESC) — bez mutacji wejścia */
function byScoreDesc(a, b) {
  const sa = a.score_final != null ? Number(a.score_final) : (Number(a.score) || 0)
  const sb = b.score_final != null ? Number(b.score_final) : (Number(b.score) || 0)
  const ds = sb - sa
  if (ds) return ds
  const dt = (Number(b.ts) || 0) - (Number(a.ts) || 0)
  if (dt) return dt
  const dr = (a.tf_rank ?? SETUP_TF_RANK_UNKNOWN) - (b.tf_rank ?? SETUP_TF_RANK_UNKNOWN)
  if (dr) return dr
  return (Number(b.id) || 0) - (Number(a.id) || 0)
}

/** cap max `cap` wierszy na jeden TF — żadnego dopełniania z ogona */
function capByTf(list, cap = SETUP_TF_CAP) {
  const counts = new Map()
  const out = []
  for (const s of list) {
    const k = String(s.tf_label || setupTfLabel(s.tf) || 'brak').toUpperCase()
    const n = counts.get(k) || 0
    if (n >= cap) continue
    counts.set(k, n + 1)
    out.push(s)
  }
  return out
}

/** „bollinger_confirm,ichimoku_rsi” → ['bollinger_confirm','ichimoku_rsi'] */
function setupEngines(raw) {
  return String(raw == null ? '' : raw)
    .split(',').map(s => s.trim()).filter(Boolean)
}

/** jeden wiersz listy setupów — płasko, tylko pola potrzebne na Pulpicie */
// KROK 9 / AGENT-KEY: werdykty agenta w dwoch mapach:
//   byId  — po obs_id (dokladne trafienie)
//   byKey — po token|tf|kierunek (TOP dedupuje po tokenie, wiec wiersz w tabeli
//           czesto NIE jest ta obserwacja, ktora agent ocenial)
function agentMaps(con, rows) {
  const out = { byId: {}, byKey: {} }
  try {
    const ids = [...new Set(rows.map(r => Number(r.id)).filter(n => Number.isFinite(n) && n > 0))]
    const keys = [...new Set(rows.map(r => [String(r.token || '').toUpperCase(),
      String(r.tf || ''), String(r.direction || '').toUpperCase()].join('|')))]
    const clauses = []
    const args = []
    if (ids.length) { clauses.push('c.obs_id IN (' + ids.map(() => '?').join(',') + ')'); args.push(...ids) }
    if (keys.length) {
      // KROK 9 / KEYFIX: apostrofy w SQL musza byc w stringu z cudzyslowami,
      // inaczej JS sklada zle zapytanie i mapa werdyktow zostaje pusta.
      clauses.push("(o.token || '|' || o.tf || '|' || o.direction) IN ("
        + keys.map(() => '?').join(',') + ")")
      args.push(...keys)
    }
    if (!clauses.length) return out
    // A2B-AGENT-LEVELS-2026-12-07: kontrakt setupu (poziomy, RR, ryzyko, TTL)
    const q = 'SELECT c.obs_id, c.verdict, c.conviction, c.reason, c.ts,'
      + ' c.setup_json, c.rr, c.risk_pct, c.ttl_h, c.risks_json, c.error,'
      + " o.token, o.tf, o.direction"
      + ' FROM llm_trader_calls c JOIN observations o ON o.id = c.obs_id'
      + ' WHERE c.verdict IS NOT NULL AND (' + clauses.join(' OR ') + ')'
      + ' ORDER BY c.id DESC LIMIT 1000'
    for (const r of con.prepare(q).all(...args)) {
      try { r.setup = r.setup_json ? JSON.parse(r.setup_json) : null } catch (e) { r.setup = null }
      try { r.risks = r.risks_json ? JSON.parse(r.risks_json) : [] } catch (e) { r.risks = [] }
      const k = [String(r.token || '').toUpperCase(), String(r.tf || ''),
        String(r.direction || '').toUpperCase()].join('|')
      if (!out.byId[r.obs_id]) out.byId[r.obs_id] = r
      if (!out.byKey[k]) out.byKey[k] = r          // najnowszy wygrywa
    }
    return out
  } catch (e) { return out }                       // brak tabeli => brak werdyktow
}

// A5F-UNHIDE-AGENT-FIX-2026-12-07: czy kontrakt agenta naprawil odwrocona
// geometrie silnika? Trigger po wlasciwej stronie ceny rynku = naprawiona
// (SHORT: trigger >= cena, LONG: trigger <= cena).
function agentGeomFixed(price, setup) {
  if (!setup) return false
  const p = Number(price)
  if (!Number.isFinite(p) || p <= 0) return false
  const up = String(setup.side || '').toUpperCase() === 'LONG'
  const trig = Number(setup.order === 'trigger' ? setup.trigger : setup.entry)
  if (!Number.isFinite(trig) || trig <= 0) return false
  return up ? trig <= p * 1.0005 : trig >= p * 0.9995
}

function setupRow(o, nowMs) {
  const ctx = o.context_json || {}
  const grp = (ctx.setup_group && typeof ctx.setup_group === 'object') ? ctx.setup_group : null
  const plan = (ctx.plan && typeof ctx.plan === 'object') ? ctx.plan : {}
  const targets = Array.isArray(ctx.targets) ? ctx.targets : []
  // SELR-2-2026-12-07: selekcja trzyma silniki w context.selector.engines
  // (nie ma context.engine) — inaczej wiersz wypada jako unknown_engine.
  const _selEngines = (ctx.selector && Array.isArray(ctx.selector.engines))
    ? ctx.selector.engines.join(',') : null
  const engines = setupEngines(ctx.engine || _selEngines)
  const known = engines.filter(e => SETUP_ENGINES.includes(e))
  const scoreFinal = num(ctx.score_final)
  const scoreQ = num(o.score_q)
  const score = scoreFinal != null ? scoreFinal : scoreQ
  const tp = targets.map(t => num(t && t.price)).filter(v => v != null)
  return {
    id: Number(o.id),
    token: o.token,
    tf: o.tf,
    // karta t_b6f8120c: `tf_rank` = indeks prezentacji (0 = 1w … 6 = 15m,
    // 99 = TF spoza mapy), `tf_label` = gotowy badge dla UI (backend liczy,
    // żeby klient nie mapował stringów po swojej stronie).
    tf_rank: setupTfRank(o.tf),
    tf_label: setupTfLabel(o.tf),
    direction: o.direction,
    kind: o.kind,
    stage: o.stage == null ? null : Number(o.stage),
    engine: known[0] || engines[0] || null,
    engines: known.length ? known : engines,
    unknown_engine: known.length === 0,
    state: ctx.plan_state || null,
    // Karta t_92d2092f: limity instrumentu z HL (max_leverage,
    // min_notional) - sizing musi respektowac min_notional,
    // wiekszy niz = order odrzucony przez gielde.
    max_leverage: num(ctx.max_leverage),
    min_notional: num(ctx.min_notional),
    score,
    score_final: scoreFinal,
    score_q: scoreQ,
    // karta t_75f566f6: trigger po zlej stronie rynku (dowod ZEC) ->
    // setup NIE jest promowany do TOP (visibility_tier hidden). Wiersz
    // zostaje w bazie jako audyt i NIE jest alertem.
    visibility_tier: ctx.geom_trigger_side_invalid
      ? 'hidden' : setupVisibilityTier(score),
    // A5F-UNHIDE-AGENT-FIX-2026-12-07: surowy fakt + cena rynku. Decyzja
    // o odkryciu zapada PO dopieciu werdyktu agenta (patrz listSetups).
    geom_trigger_side_invalid: !!ctx.geom_trigger_side_invalid,
    market_price: num(ctx.price) != null ? num(ctx.price)
      : (num(plan.price) != null ? num(plan.price) : null),
    geom_fixed_by_agent: false,
    // Karta t_94f98662: widoczność niskiego score_final — flaga, NIE filtr.
    low_score_final: isLowScoreFinal(score),
    low_score_threshold: LOW_SCORE_FINAL,
    penalty_codes: penaltyCodes(Array.isArray(ctx.penalties) ? ctx.penalties : []),
    score_base: num(ctx.score_base),
    penalties_total: num(ctx.score_penalty_total),
    rr: num(ctx.rr) != null ? num(ctx.rr) : (num(plan.rr) != null ? num(plan.rr) : num(ctx.rr_at_trigger)),
    entry: num(ctx.entry) != null ? num(ctx.entry) : (num(ctx.entry_limit) != null ? num(ctx.entry_limit) : num(plan.entry)),
    entry_trigger: num(ctx.entry_trigger) != null ? num(ctx.entry_trigger) : num(plan.entry_trigger),
    entry_limit: num(ctx.entry_limit) != null ? num(ctx.entry_limit) : num(plan.proximal),
    sl: num(ctx.sl) != null ? num(ctx.sl) : (num(ctx.invalidation) != null ? num(ctx.invalidation) : num(plan.sl)),
    tp1: tp.length ? tp[0] : (num(plan.tp1) != null ? num(plan.tp1) : num(ctx.tp)),
    tp2: tp.length > 1 ? tp[1] : num(plan.tp2),
    plan_score: num(ctx.plan_score) != null ? num(ctx.plan_score) : num(plan.plan_score),
    rank_position: num(ctx.rank_position),
    tier: ctx.tier || null,
    // karta t_75f566f6: sanity geometrii TP/SL (ostrzezenia + etykieta)
    geom_warnings: Array.isArray(ctx.geom_warnings) ? ctx.geom_warnings : [],
    geom_label: ctx.geom_label || null,
    geom_trigger_side_invalid: !!ctx.geom_trigger_side_invalid,
    geom_trigger_side_reason: ctx.geom_trigger_side_reason || null,
    detector: ctx.detector || plan.detector || null,
    plan_reason: ctx.plan_reason || null,
    warnings: Array.isArray(ctx.warnings) ? ctx.warnings : [],
    obs_status: o.obs_status || null,
    ts: Number(o.ts) || null,
    age_min: o.ts ? Math.round((nowMs - Number(o.ts)) / 60000) : null,
    // A7-TS-MS-NORMALIZE-2026-12-07: jawny wiek w minutach (ms w bazie).
    ts_age_min: o.ts ? Math.max(0, Math.round((nowMs - Number(o.ts)) / 60000)) : null,
    // karta t_bc647a5f: korekta poziomow PM z wykresu (dopinane w listSetups)
    levels_override: null,
    // karta t_4591b29c: stan przegladu PM (paper_orders) — dopinane w listSetups
    review_status: null,
    review_ts: null,
    review_order_id: null,
    // KROK 9 / UI-BACKEND: grupa sygnalow (obserwator laczy sygnaly) — widoczna
    // w tabeli TOP i w panelu bocznym. Brak grupy => null (starsze wiersze).
    group_kind: grp ? grp.kind : null,
    group_n: grp ? (Number(grp.n_signals) || null) : null,
    group_n_merged: grp ? (Number(grp.n_merged) || 0) : null,
    group_n_agent: grp ? (Number(grp.n_for_agent) || 0) : null,
    group_tfs: grp && Array.isArray(grp.tfs) ? grp.tfs : null,
    group_engines: grp && Array.isArray(grp.engines) ? grp.engines : null,
    group_members: grp && Array.isArray(grp.members) ? grp.members.slice(0, 12) : null,
    // werdykt agenta LLM (dopinane w listSetups z llm_trader_calls)
    agent_verdict: null,
    agent_conviction: null,
    agent_reason: null,
    // A2B-AGENT-LEVELS-2026-12-07
    agent_setup: null,
    setup_status: 'engine_draft',      // A3-AGENT-GATE-2026-12-07
    agent_rr: null,
    agent_risk_pct: null,
    agent_ttl_h: null,
    agent_risks: [],
    agent_ts: null,
  }
}

/**
 * GET /api/v1/observations/setups?window_h=72&state=CZEKA&limit=20&per_engine=3&dedupe=token
 *   state=all  → bez filtra stanu planu (CZEKA / NIEAKTUALNE / brak)
 *   dedupe=0   → ten sam token może wystąpić kilka razy (osobne TF/kierunki)
 */
function listSetups(q) {
  const nowMs = Date.now()
  const windowH = Math.min(Math.max(Number(q.window_h) || 72, 1), 24 * 30)
  // Karta t_b202b0c2 (R1/R3): okno ŚWIEŻOŚCI rankingu — domyślnie 3 h,
  // minimalnie 2 h. To jest twardy filtr wieku wierszy w TOP (a nie tylko
  // „okno zapytania do bazy"): wiersze starsze od tej wartości odpadają
  // z prezentacji, a ich wiek jest wciąż liczony do statystyk.
  const freshWindowH = Math.min(Math.max(Number(q.fresh_h) || 3, 2), 24 * 30)
  const limit = Math.min(Math.max(Number(q.limit) || 20, 1), 100)
  const perEngine = Math.min(Math.max(Number(q.per_engine) || 3, 1), 10)
  const state = String(q.state == null || q.state === '' ? 'CZEKA' : q.state).trim()
  const dedupe = String(q.dedupe == null ? 'token' : q.dedupe).toLowerCase() !== '0'
  const since = nowMs - windowH * 3600 * 1000

  const where = [
    'outcome IS NULL',
    `obs_status IN (${SETUP_ACTIVE_STATUS.map(() => '?').join(',')})`,
    'ts >= ?',
    "COALESCE(json_extract(context_json,'$.plan_state'),'') <> 'SUPERSEDED'",
    // SELR-1-2026-12-07: selekcja nie ma context.engine — ma context.selector.engines.
    "(COALESCE(json_extract(context_json,'$.engine'),'') <> ''"
      + " OR COALESCE(json_extract(context_json,'$.selector.n_engines'),0) > 0)",
  ]
  const args = [...SETUP_ACTIVE_STATUS, since]
  if (state.toLowerCase() !== 'all') {
    if (state.toUpperCase() === 'CZEKA') {
      where.push("UPPER(COALESCE(json_extract(context_json,'$.plan_state'),'')) IN ('CZEKA','WAIT')")
    } else {
      where.push("UPPER(COALESCE(json_extract(context_json,'$.plan_state'),'')) = ?")
      args.push(state.toUpperCase())
    }
  }

  const pool = db().prepare(
    'SELECT * FROM observations WHERE ' + where.join(' AND ')
    + " ORDER BY COALESCE(json_extract(context_json,'$.score_final'), score_q, 0) DESC,"
    + ' ts DESC, id DESC LIMIT 2000'
  ).all(...args).map(r => rowToObs(r)).map(o => setupRow(o, nowMs))
    .filter(s => inActiveUniverse(s.token))

  // ─── R1 (karta t_b202b0c2): OCENA Z NAJNOWSZEGO PRZEBIEGU, NIE MAX Z OKNA ───
  // Problem: ranking brał MAX `score_final` z okna 72 h, więc wiersz sprzed
  // 3 dni (ocena 100) bił nowy wiersz (ocena 74) → tabela stała w miejscu.
  // Teraz: dla każdego (token, tf, direction) zostaje TYLKO wiersz z
  // NAJNOWSZYM ts — jego ocena jest oceną ostatniego przebiegu, w którym
  // ten setup się pojawił. Wiersz z poprzednich przebiegów nie dziedziczy
  // wyższej oceny (kluczowe: to ten sam token/tf, tylko starszy przebieg).
  // Kierunek (LONG/SHORT) jest częścią klucza — to różne setupy.
  const newestByKey = new Map()
  for (const s of pool) {
    const k = [String(s.token || '').toUpperCase(), String(s.tf || ''),
      String(s.direction || '').toUpperCase()].join('|')
    const prev = newestByKey.get(k)
    if (!prev) { newestByKey.set(k, s); continue }
    const tsNew = Number(s.ts) || 0
    const tsOld = Number(prev.ts) || 0
    if (tsNew > tsOld || (tsNew === tsOld && Number(s.id) > Number(prev.id))) {
      newestByKey.set(k, s)
    }
  }
  const freshPool = [...newestByKey.values()]

  const withEngine = freshPool.filter(s => !s.unknown_engine)
  // korekty PM jednym zapytaniem (karta t_bc647a5f)
  try {
    const ovr = overridesByIds(db(), pool.map(s => s.id))
    for (const s of pool) s.levels_override = ovr[Number(s.id)] || null
  } catch (e) { /* brak tabeli korekt => zostaje null */ }
  // karta t_4591b29c: stan przegladu PM (paper_orders) — JEDNO zapytanie na cala liste,
  // zeby PM widzial w TOP, ktory setup jest jeszcze do przeklikania, a ktory juz poszedl
  // do akceptacji. Brak wpisu => null (setup nigdy nie byl w kolejce).
  let reviewMap = {}
  try { reviewMap = reviewByIds(db(), pool.map(s => s.id)) } catch (e) { reviewMap = {} }
  for (const s of pool) {
    const rv = reviewMap[Number(s.id)] || null
    s.review_status = rv ? rv.status : null
    s.review_ts = rv ? rv.review_ts : null
    s.review_order_id = rv ? rv.order_id : null
  }
  // KROK 9 / AGENT-KEY: werdykt agenta LLM — po obs_id i po (token, tf, strona).
  let agentMap = { byId: {}, byKey: {} }
  try { agentMap = agentMaps(db(), pool) } catch (e) { agentMap = { byId: {}, byKey: {} } }
  for (const s of pool) {
    const key = [String(s.token || '').toUpperCase(), String(s.tf || ''),
      String(s.direction || '').toUpperCase()].join('|')
    const av = agentMap.byId[Number(s.id)] || agentMap.byKey[key] || null
    s.agent_verdict = av ? av.verdict : null
    s.agent_conviction = av ? av.conviction : null
    s.agent_reason = av ? av.reason : null
    // A7-TS-MS-NORMALIZE-2026-12-07: llm_trader_calls.ts to SEKUNDY, a
    // observations.ts to MILISEKUNDY. UI dostaje jeden format (ms), inaczej
    // "werdykt sprzed X" liczy sie z dwoch roznych jednostek.
    s.agent_ts = av && av.ts
      ? (Number(av.ts) < 1e12 ? Number(av.ts) * 1000 : Number(av.ts))
      : null
    // A2B-AGENT-LEVELS-2026-12-07
    s.agent_setup = (av && av.setup) ? av.setup : null
    s.agent_rr = av ? (av.rr != null ? av.rr : (av.setup && av.setup.rr) || null) : null
    s.agent_risk_pct = av ? (av.risk_pct != null ? av.risk_pct : (av.setup && av.setup.risk_pct) || null) : null
    s.agent_ttl_h = av ? (av.ttl_h != null ? av.ttl_h : (av.setup && av.setup.ttl_h) || null) : null
    s.agent_risks = (av && Array.isArray(av.risks)) ? av.risks : []
    // ─── Jedno źródło poziomów (karta t_d361a7b2, decyzja Artema 10.12.2026) ───
    // POZIOMY W TABELI = WYŁĄCZNIE KONTRAKT AGENTA (llm_trader_calls.setup_json).
    // Poziomy silnika/planu zostają jako KONTEKST pod s.engine_* i NIGDY nie trafiają
    // do kolumn poziomów. Wiersz z werdyktem trade/take, ale BEZ kompletu poziomów
    // (pusty setup_json) jest ODRZUCONY przez walidację — dostaje jawny powód.
    // Implementacja jest w agentGate.applyAgentLevels() — TEN SAM kod, który
    // czyta UI i bramka (jeden kontrakt, jeden akcesor).
    const _lv = applyAgentLevels({
      ...s,
      agent_error: av ? av.error : null,
    })
    Object.assign(s, _lv)
    // A3-AGENT-GATE-2026-12-07: czym jest ten wiersz — wynikiem agenta
    // ('agent'/'agent_watch') czy szkicem silnika bez oceny ('engine_draft').
    const _av = String(s.agent_verdict || '').toLowerCase()
    // karta t_d361a7b2: odrzucone wywołanie agenta (werdykt trade/take bez
    // kontraktu poziomów) to ODRĘBNY stan — nie „setup agenta”, nie „watch”.
    s.setup_status = s.agent_reject_reason ? 'agent_rejected'
      : _av === 'trade' ? 'agent'
      : _av === 'comment' ? 'agent_watch'
      : 'engine_draft'
    // A5F-UNHIDE-AGENT-FIX-2026-12-07: agent naprawil blad geometrii silnika
    // -> setup wraca do tabeli (decyzja Artema 07.12). Ukrywamy tylko te,
    // ktorych agent jeszcze nie naprawil.
    if (s.geom_trigger_side_invalid
        && agentGeomFixed(s.market_price, s.agent_setup)) {
      s.geom_fixed_by_agent = true
      s.visibility_tier = setupVisibilityTier(s.score)
    }
  }
  const byToken = (list) => {
    if (!dedupe) return list
    const seen = new Set()
    const out = []
    for (const s of list) {                       // lista już posortowana
      if (seen.has(s.token)) continue
      seen.add(s.token)
      out.push(s)
    }
    return out
  }
  // karta t_5d918798: sortowanie główne score_final DESC, bramka >= 30,
  // dedupe=token (najwyższy score wygrywa), cap max 2 wiersze na TF.
  // A3-AGENT-GATE-2026-12-07: 'skip' od agenta = NIE setup. Wiersz zostaje w
  // bazie (audyt, paper nie otworzy), ale nie zajmuje miejsca w tabeli.
  // Brak werdyktu NIE wyrzuca wiersza: pokazujemy go jako szkic silnika
  // ('engine_draft') — kolejka agenta jest długa, tabela ma być uczciwa.
  const agentSkipped = withEngine.filter(s =>
    String(s.agent_verdict || '').toLowerCase() === 'skip')
  const visible = withEngine
    .filter(s => setupVisibilityTier(s.score) !== 'hidden')
    .filter(s => String(s.agent_verdict || '').toLowerCase() !== 'skip')

  // ─── R3 (karta t_b202b0c2): TWARDY FILTR WIEKU ───
  // Wiersze starsze niż `freshWindowH` (domyślnie 3 h) odpadają z TOP
  // CAŁKOWICIE — nie są liczone do rankingu, nie są „gorszą oceną".
  // Bez tego TOP pokazywał te same setupy godzinami (ENA, INIT, PONS).
  const freshCutoffMs = nowMs - freshWindowH * 3600 * 1000
  const ageFresh = visible.filter(s => Number(s.ts || 0) >= freshCutoffMs)
  const ageStale = visible.filter(s => Number(s.ts || 0) < freshCutoffMs)

  // ─── R2 (karta t_b202b0c2): WALIDACJA AKTUALNOŚCI SETUPU ───
  // Liczymy `setup_freshness` na REALNYCH ZAMKNIĘTYCH świecach TF:
  // LIVE / TRIGGERED / DONE_TP / DONE_SL / STALE / NO_DATA.
  // DONE_*, STALE i NO_DATA NIE WCHODZĄ do TOP — lądują w „Archiwum".
  annotateSetupFreshness(ageFresh, { nowMs })
  const archivedFresh = ageFresh.filter(s =>
    FRESH_EXCLUDED_FROM_TOP.includes(String(s.setup_freshness && s.setup_freshness.state)))
  const rankedPool = ageFresh.filter(s =>
    !FRESH_EXCLUDED_FROM_TOP.includes(String(s.setup_freshness && s.setup_freshness.state)))
  // pole „price_source" (R4) + close ostatniej zamkniętej świecy na poziomie wiersza
  for (const s of ageFresh) {
    const f = s.setup_freshness || {}
    s.price_source = f.price_source || null
    s.price_close = f.price_close != null ? f.price_close : null
    s.plan_price_dev_pct = f.plan_price_dev_pct != null ? f.plan_price_dev_pct : null
    s.setup_state = f.state || 'UNKNOWN'
  }
  const freshStateCounts = ageFresh.reduce((acc, s) => {
    const k = String(s.setup_freshness && s.setup_freshness.state || 'UNKNOWN')
    acc[k] = (acc[k] || 0) + 1
    return acc
  }, {})

  // `rankedAll` = pełna pula widocznych setupów po dedupe (1 na token), BEZ capu.
  // To jest licznik „po 1 na token” dla diagnostyki puli — NIE jest prezentacją.
  const rankedAll = byToken(rankedPool.slice().sort(byScoreDesc))
  // karta t_3c5390fb (decyzja Artema 2026-12-03): cap 2/TF to OCHRONA RÓŻNORODNOŚCI
  // krótkiej listy i obowiązuje WYŁĄCZNIE dla TOP <= 10. Dla limit > 10 TOP N = N
  // najlepszych globalnie (1 na token), TF jest tylko etykietą — lista rośnie do
  // `limit`, ograniczona wyłącznie pulą `rankedAll` (koniec z TOP 20 == TOP 7).
  const capPerTf = limit > SETUP_TF_CAP_MAX_LIMIT ? null : SETUP_TF_CAP
  // `ranked` = lista PREZENTOWANA w TOP. Przy capie (limit <= 10) świadomie może być
  // krótsza niż `limit`: pula zdominowana przez jeden TF NIE dostaje dopełniania
  // z ogona (DoD t_5d918798: regresja = 2/TF, zero ogona). Bez capu = cała pula.
  const ranked = capPerTf == null ? rankedAll : capByTf(rankedAll, capPerTf)
  // A13-AGENT-ONLY-TOP-2026-12-07: BRAMKA. TOP = wiersze, ktorych autorem jest
  // AGENT LLM (werdykt trade/take + komplet entry/SL/TP1). Reszta (szkic
  // silnika, watch, skip) nie zajmuje miejsca w TOP — to osobna sekcja
  // `engine_drafts`. Bez werdyktu NIE znaczy „ok" (decyzja Artema 07.12).
  const gate = splitAgentGate(ranked.map(decorateSetupRow))
  const topAgent = gate.agent
  // A15-AGENT-WATCH-VS-DRAFT-2026-12-07: trzy kategorie.
  //  - agentWatch  : agent ocenil (comment/watch), ale to NIE setup
  //  - engineDrafts: BRAK werdyktu agenta → autor = silnik (szkic)
  const agentWatch = gate.watch
  const engineDrafts = gate.drafts_only
  // karta t_d361a7b2: ODRZUCONE wywołania agenta (werdykt trade/take bez
  // kontraktu poziomów — pusty setup_json). Osobna sekcja z jawnym powodem
  // odrzucenia z llm_trader_calls.error. Nigdy w TOP, nigdy jako „zero danych”.
  const rejectedRows = gate.rejected
  // karta t_b202b0c2 (R2/R3): bloki „TOP 2–3 per silnik” MUSZĄ mieć tę samą
  // filtrację co TOP — świeże (≤ freshWindowH) i bez DONE_*/STALE/NO_DATA.
  // Wcześniej brały `withEngine` (czyli CAŁĄ pulę, także wiersze sprzed 24 h),
  // więc mini-tabela obok TOP pokazywała ENA/INIT z 42 h wstecz — dokładnie
  // ten problem, który zgłosił Artem.
  const byEngine = {}
  for (const key of SETUP_ENGINES) {
    byEngine[key] = byToken(rankedPool.filter(s => s.engines.includes(key))).slice(0, perEngine)
  }

  const newest = db().prepare('SELECT MAX(ts) ts FROM observations').get()
  const newestTs = newest && newest.ts ? Number(newest.ts) : null

  return {
    schema_version: '1.0',
    source: 'obs.sqlite',
    generated_at: new Date(nowMs).toISOString(),
    window_h: windowH,
    state,
    limit,
    per_engine: perEngine,
    dedupe: dedupe ? 'token' : 'off',
    counts: {
      pool: pool.length,
      with_engine: withEngine.length,
      skipped_no_engine: pool.length - withEngine.length,
      skipped_low_score: withEngine.length - visible.length,
      // A3-AGENT-GATE-2026-12-07
      skipped_agent_skip: agentSkipped.length,
      agent_trade: visible.filter(s => s.setup_status === 'agent').length,
      agent_watch: visible.filter(s => s.setup_status === 'agent_watch').length,
      engine_draft: visible.filter(s => s.setup_status === 'engine_draft').length,
      // A5F-UNHIDE-AGENT-FIX-2026-12-07: ile setupow uratowanych przez agenta
      // ─── R2/R3 (karta t_b202b0c2) ───
      skipped_too_old: ageStale.length,
      skipped_stale_setup: archivedFresh.length,
      fresh_states: freshStateCounts,
      geom_fixed_by_agent: visible.filter(s => s.geom_fixed_by_agent).length,
      geom_still_hidden: withEngine.filter(s => s.visibility_tier === 'hidden'
        && s.geom_trigger_side_invalid).length,
      // `ranked` = pełna pula widocznych setupów (1 na token, BEZ capu) —
      // to jest licznik „po 1 na token” w UI, NIE długość prezentacji TOP.
      ranked: rankedAll.length,
      // karta t_3c5390fb: jawny kontrakt liczb — `ranked_all` = długość puli po
      // dedupe tokenu (dla dedupe=token === ranked), `cap_per_tf` = 2 albo null,
      // gdy cap per-TF jest wyłączony (limit > 10). UI nie musi nic zgadywać.
      ranked_all: rankedAll.length,
      cap_per_tf: capPerTf,
      // `ranked_capped` = ile wierszy realnie wchodzi do TOP po capie 2/TF.
      ranked_capped: ranked.length,
      top: Math.min(ranked.length, limit),
      // karta t_b6f8120c: rozkład TF w samej prezentacji TOP (kontrola DoD:
      // „TOP 10 od największego TF” ma być widoczne w liczbach, nie w oku)
      by_tf: ranked.slice(0, limit).reduce((acc, s) => {
        const k = s.tf_label || 'brak'
        acc[k] = (acc[k] || 0) + 1
        return acc
      }, {}),
      by_engine: Object.fromEntries(SETUP_ENGINES.map(k => [k, byEngine[k].length])),
      with_review: rankedAll.filter(s => s.review_status != null).length,
    },
    freshness: {
      newest_ts: newestTs,
      newest_age_min: newestTs ? Math.round((nowMs - newestTs) / 60000) : null,
    },
    engines: SETUP_ENGINES,
    // A13-AGENT-ONLY-TOP-2026-12-07: top = bramka agenta; engine_drafts =
    // wiersze bez kompletnego kontraktu agenta (szkic silnika / watch).
    top: topAgent.slice(0, limit),
    engine_drafts: engineDrafts.slice(0, limit),
    agent_watch: agentWatch.slice(0, limit),
    // karta t_d361a7b2: odrzucone wywołania agenta — osobna sekcja, każdy
    // wiersz z jawnym powodem odrzucenia (llm_trader_calls.error).
    agent_rejected: rejectedRows.slice(0, limit),
    // karta t_b202b0c2 (R2): wiersze wykluczone z TOP (DONE_TP/DONE_SL/STALE/
    // NO_DATA) — osobna sekcja „Archiwum/historia”, żeby nie znikły bez śladu.
    archived: archivedFresh.map(s => decorateSetupRow(s)).slice(0, limit),
    agent_coverage: {
      ranked_total: ranked.length,
      agent_setups: topAgent.length,
      agent_watch: agentWatch.length,
      engine_drafts: engineDrafts.length,
      // pokrycie = udzial wierszy TOP-rankingu, ktorych autorem jest agent
      coverage_pct: ranked.length
        ? Math.round((topAgent.length / ranked.length) * 1000) / 10
        : 0,
      author: 'agent',
    },
    by_engine: byEngine,
  }
}

function counts() {
  const r = db().prepare(`
    SELECT COUNT(*) n_all,
      SUM(CASE WHEN status='nowa' THEN 1 ELSE 0 END) n_nowe,
      SUM(CASE WHEN comment_count>0 THEN 1 ELSE 0 END) n_skomentowane,
      SUM(CASE WHEN outcome IS NULL AND kind<>'plan' THEN 1 ELSE 0 END) n_do_rozliczenia,
      SUM(CASE WHEN status='nowa' AND comment_count=0 THEN 1 ELSE 0 END) n_swieze,
      SUM(CASE WHEN obs_status='rozliczona' THEN 1 ELSE 0 END) n_rozliczona,
      SUM(CASE WHEN obs_status='do_rozliczenia' THEN 1 ELSE 0 END) n_oczekujace,
      SUM(CASE WHEN obs_status='wygasla' THEN 1 ELSE 0 END) n_wygasla,
      SUM(CASE WHEN obs_status='podglad' THEN 1 ELSE 0 END) n_podglad,
      -- karta t_d18c64a4: zaanulowane (plan odrzucony przez silnik)
      SUM(CASE WHEN obs_status='anulowana' THEN 1 ELSE 0 END) n_anulowana,
      SUM(CASE WHEN COALESCE(json_extract(context_json,'$.plan_state'),'')='SUPERSEDED'
          THEN 1 ELSE 0 END) n_superseded,
      SUM(CASE WHEN COALESCE(json_extract(context_json,'$.plan_state'),'')='SUPERSEDED'
            OR obs_status='anulowana'
          THEN 0 ELSE 1 END) n_aktywne
    FROM observations`).get()
  return {
    all: Number(r.n_all || 0),
    nowe: Number(r.n_nowe || 0),
    skomentowane: Number(r.n_skomentowane || 0),
    do_rozliczenia: Number(r.n_do_rozliczenia || 0),
    nowe_nieskomentowane: Number(r.n_swieze || 0),
    rozliczona: Number(r.n_rozliczona || 0),
    oczekujace: Number(r.n_oczekujace || 0),
    wygasla: Number(r.n_wygasla || 0),
    // `kind='plan'` (podglad TOP 10) — wiersze zyja osobno, nie sa
    // rozliczane; licznik nie wchodzi do "do rozliczenia" (karta t_57cc50d2).
    podglad: Number(r.n_podglad || 0),
    // karta t_d18c64a4: plan odrzucony przez silnik — widoczne w osobnej
    // zwijanej sekcji "anulowane — plan sie zmienil (N)".
    anulowana: Number(r.n_anulowana || 0),
    // C1: ile wierszy zastapionych (ukryte domyslnie) i ile aktywnych
    superseded: Number(r.n_superseded || 0),
    aktywne: Number(r.n_aktywne || 0),
  }
}

// ------------------------------------------------- paper trading (paper_positions)
// Tabela `paper_positions` jest w tej samej bazie (obs.sqlite), tworzona przez
// schema_paper.sql przy pierwszym `run_observations.py --paper`. Dopoki jej
// nie ma, endpointy zwracaja PUSTE dane (200), nie 500 — UI nie moze padac.
// TTL w GODZINACH per typ — musi byc identyczny z observations_core.TTL_HOURS.
// A22-TTL-PER-TF-2026-12-08: propozycja = TTL per TF (patrz observations_core.TTL_PROPOSAL_TF_H);
// wartosc 'propozycja' ponizej to fallback bez TF.
const TTL_PROPOSAL_TF = { '15m': 12, '30m': 18, '1h': 24, '2h': 36,
  '3h': 48, '4h': 60, '8h': 96, '1d': 120, '1w': 168 }
const TTL_HOURS = { struktura: 96, propozycja: 24, alert: 48, kontekst: 72, plan: 24 }
const TTL_HOURS_DEFAULT = 96
const TTL_SQL_CASE = `CASE kind WHEN 'struktura' THEN ${TTL_HOURS.struktura}` +
  ` WHEN 'propozycja' THEN ${TTL_HOURS.propozycja}` +
  ` WHEN 'alert' THEN ${TTL_HOURS.alert}` +
  ` WHEN 'kontekst' THEN ${TTL_HOURS.kontekst}` +
  ` WHEN 'plan' THEN ${TTL_HOURS.plan}` +
  ` ELSE ${TTL_HOURS_DEFAULT} END`

function paperTableExists() {
  try {
    return !!db().prepare("SELECT name FROM sqlite_master WHERE type='table'" +
      " AND name='paper_positions'").get()
  } catch (e) { return false }
}


// ══════════ LIVE MTM + EQUITY (karta t_04523197) ══════════
// allMids z api.hyperliquid.xyz/info — JEDEN request na cale midy,
// cache 10 s. Mark pozycji = mid instrumentu z HL.
const HL_INFO_URL = 'https://api.hyperliquid.xyz/info'
const MIDS_TTL_MS = 10000
// Koszt wejscia+wyjscia (taker*2) — taki sam jak dla pozycji zamknietych.
const OPEN_FEE_PCT = 0.09
let _midsCache = { ts: 0, map: null }
async function fetchAllMids() {
  const now = Date.now()
  if (_midsCache.map && now - _midsCache.ts < MIDS_TTL_MS) return _midsCache.map
  try {
    const r = await fetch(HL_INFO_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) throw new Error('http ' + r.status)
    const j = await r.json()
    const map = (j && typeof j === 'object' && !Array.isArray(j)) ? j : {}
    _midsCache = { ts: now, map }
    return map
  } catch (e) {
    // Stara mapa zostaje (lepsza niz zerowa), odnowienie probujemy za 10 s.
    _midsCache = { ts: now, map: _midsCache.map || {} }
    return _midsCache.map
  }
}
/** Mid instrumentu (bez prefiksu '@' i z prefiksem). null = brak pary na HL. */
function midFor(mids, token) {
  if (!mids) return null
  const t = String(token || '')
  if (mids[t] !== undefined && mids[t] !== null) return Number(mids[t])
  if (mids['@' + t] !== undefined && mids['@' + t] !== null) return Number(mids['@' + t])
  return null
}
/** PnL netto OTWARTEJ pozycji: gross z marka MINUS koszty jak dla zamknietych. */
function livePnlNet(row, mark) {
  const entry = Number(row.entry)
  if (!Number.isFinite(entry) || entry <= 0 || !mark) return null
  const sign = String(row.side || '').toUpperCase() === 'LONG' ? 1 : -1
  const gross = (mark / entry - 1) * 100 * sign
  const fees = (Number(row.fees_pct) > 0) ? Number(row.fees_pct) : OPEN_FEE_PCT
  const fund = row.funding_known ? Number(row.funding_pct || 0) : 0
  return gross - fees - fund
}
/** Pusty blok equity (gdy nie ma tabeli paper_positions). */
function eqDefaults() {
  return {
    equity_start: 100.0,
    equity_now: 100.0,
    realized_weighted_pct: 0,
    unrealized_weighted_pct: 0,
    max_drawdown_pct: 0,
    avg_size_win_pct: null,
    avg_size_loss_pct: null,
    expectancy_weighted: null,
    equity_curve: [{ ts: Date.now(), equity: 100.0 }],
    equity_curve_points: 0,
  }
}
/**
 * Karta t_b0e41609: krzywa equity w API ma <= MAX_CURVE_POINTS punktow.
 * Probkujemy co n-ty (n = ceil(len/(max-1))), ZAWSZE z ostatnim punktem,
 * zeby koniec krzywej byl rowny `100 + realized_weighted_pct`.
 */
const MAX_CURVE_POINTS = 500
function sampleCurve(curve, maxPts = MAX_CURVE_POINTS) {
  if (curve.length <= maxPts) return { points: curve, step: 1 }
  const step = Math.max(2, Math.ceil(curve.length / (maxPts - 1)))
  const out = []
  for (let i = 0; i < curve.length; i += step) out.push(curve[i])
  const last = curve[curve.length - 1]
  if (out[out.length - 1] !== last) out.push(last)
  return { points: out, step }
}
/**
 * Equity z historii zamknietych + MTM otwartych.
 *  - realized_weighted_pct = suma (pnl_pct * size_pct/100) po zamknietych
 *  - unrealized_weighted_pct = suma MTM otwartych (waga size_pct)
 *  - equity_now = 100 + realized + unrealized
 *  - max_drawdown_pct = drawdown krzywej ZAMKNIETYCH (bez otwartych)
 *  - equity_curve: punkty po ZAMKNIETYCH (rosnaco po closed_ts), max 500
 *    (co n-ty, zawsze z ostatnim) => ostatni punkt = 100 + realized_weighted_pct.
 *    MTM otwartych jest wylacznie w `equity_now`/`unrealized_weighted_pct`.
 */
function equityBlockFrom(rowsIn, mids) {
  const closed = rowsIn.filter(r => r.closed_ts !== null && r.closed_ts !== undefined)
  const open = rowsIn.filter(r => r.closed_ts === null || r.closed_ts === undefined)
  const wOf = r => Number(r.size_pct || 0) / 100
  let realized = 0
  for (const r of closed) realized += Number(r.pnl_pct || 0) * wOf(r)
  realized = Number(realized.toFixed(6))
  let unreal = 0
  for (const r of open) {
    const mark = midFor(mids, r.token)
    const pnl = mark === null ? null : livePnlNet(r, mark)
    if (pnl !== null) unreal += pnl * wOf(r)
  }
  unreal = Number(unreal.toFixed(6))
  const sorted = closed.slice().sort((a, b) =>
    (Number(a.closed_ts) - Number(b.closed_ts)) || (Number(a.id) - Number(b.id)))
  const curve = []
  let eq = 100
  for (const r of sorted) {
    eq += Number(r.pnl_pct || 0) * wOf(r)
    curve.push({ ts: Number(r.closed_ts), equity: Number(eq.toFixed(6)) })
  }
  let peak = 100, mdd = 0
  for (const p of curve) {
    if (p.equity > peak) peak = p.equity
    const dd = peak - p.equity
    if (dd > mdd) mdd = dd
  }
  const equityNow = Number((100 + realized + unreal).toFixed(6))
  const wins = closed.filter(r => Number(r.pnl_pct) > 0)
  const loss = closed.filter(r => Number(r.pnl_pct) < 0)
  const avgSize = arr => (arr.length
    ? Number((arr.reduce((s, r) => s + Number(r.size_pct || 0), 0) / arr.length).toFixed(4))
    : null)
  const expectancy = closed.length
    ? Number((closed.reduce((s, r) => s + Number(r.pnl_pct || 0) * wOf(r), 0) / closed.length).toFixed(6))
    : null
  const sampled = sampleCurve(curve)
  return {
    equity_start: 100.0,
    equity_now: equityNow,
    realized_weighted_pct: realized,
    unrealized_weighted_pct: unreal,
    max_drawdown_pct: Number(mdd.toFixed(6)),
    avg_size_win_pct: avgSize(wins),
    avg_size_loss_pct: avgSize(loss),
    expectancy_weighted: expectancy,
    equity_curve: sampled.points,
    equity_curve_points: curve.length,
    equity_curve_step: sampled.step,
    equity_curve_last_equity: curve.length ? curve[curve.length - 1].equity : 100.0,
  }
}
// ══════════ METRYKI t_67696dd7: by_setup + alert_bez_zlecenia ══════════
// Zrodlo prawdy: `paperMetrics.js` (czysty modul — liczy z listy wierszy).
// Ten plik tylko DOBIERA dane z bazy i sklada odpowiedz.
//
// ZAKRES: te same sciezki co w `realized_weighted_pct` (auto + artem_reviewed
// albo wybrany `?track=`). Dlatego suma `equity_pct` po komorkach `by_setup`
// jest ROWNA `realized_weighted_pct` — niezmieniamy definicji starych pol,
// tylko je zestawiamy.
const PAPER_MODULES = SETUP_MODULES

/** Wiersze pozycji z modulem (detector/engine obserwacji) i TF. */
function paperSetupRows(scopeTracks) {
  const cols = paperPositionColumns()
  const hasTrack = cols.includes('track')
  const tcol = hasTrack ? "COALESCE(p.track,'auto')" : "'auto'"
  const where = scopeTracks.length
    ? ` WHERE ${tcol} IN (${scopeTracks.map(() => '?').join(',')})` : ''
  try {
    return db().prepare(`
      SELECT p.id, p.obs_id, p.tf, p.closed_ts, p.pnl_pct, p.size_pct, p.r_multiple,
        json_extract(o.context_json,'$.detector') det,
        json_extract(o.context_json,'$.engine') eng
      FROM paper_positions p
      LEFT JOIN observations o ON o.id = p.obs_id${where}`).all(...scopeTracks)
  } catch (e) {
    console.error('[paper] by_setup: brak danych:', e.message)
    return []
  }
}

/**
 * `by_setup` — rozklad wynikow per modul (ichimoku_rsi / bollinger_confirm /
 * forward_lilben) i per TF (klucz `<modul>.<tf>`).
 */
function paperBySetup(scopeTracks) {
  const rows = paperSetupRows(scopeTracks).map(r => ({
    ...r,
    modul: setupModule({ detector: r.det, engine: r.eng }),
  }))
  return bySetupFromRows(rows)
}

/**
 * `alert_bez_zlecenia` — ile alertow (observations kind='alert') nie doczekalo
 * sie pozycji, z podzialem na powody. To miara jakosci triage'a.
 */
function paperAlertsWithoutOrder(scopeTracks) {
  const alerts = []
  try {
    for (const r of db().prepare(
      "SELECT id, json_extract(context_json,'$.tier') tier FROM observations WHERE kind='alert'"
    ).all()) alerts.push({ id: Number(r.id), tier: r.tier })
  } catch (e) {
    console.error('[paper] alert_bez_zlecenia: brak observations:', e.message)
    return alertsWithoutOrder({ alerts: [], withPos: new Set(), decisions: new Map() })
  }
  // Obserwacje, ktore maja pozycje (= dostaly zlecenie). Ten sam zakres
  // sciezek co reszta statystyk.
  const cols = paperPositionColumns()
  const hasTrack = cols.includes('track')
  const tcol = hasTrack ? "COALESCE(track,'auto')" : "'auto'"
  const where = scopeTracks.length
    ? ` WHERE ${tcol} IN (${scopeTracks.map(() => '?').join(',')})` : ''
  const withPos = new Set()
  try {
    for (const r of db().prepare(
      `SELECT DISTINCT obs_id FROM paper_positions${where}`).all(...scopeTracks)) {
      withPos.add(Number(r.obs_id))
    }
  } catch (e) { /* brak tabeli — wszystkie alerty bez zlecenia */ }
  // NAJNOWSZA decyzja executora dla kazdej obserwacji (powod pominięcia).
  const decisions = new Map()
  try {
    for (const r of db().prepare(`
      SELECT d.obs_id, d.decision, d.reason FROM paper_decisions d
      WHERE d.id = (SELECT d2.id FROM paper_decisions d2 WHERE d2.obs_id = d.obs_id
        ORDER BY d2.run_ts DESC, d2.id DESC LIMIT 1)`).all()) {
      decisions.set(Number(r.obs_id), { decision: r.decision, reason: r.reason })
    }
  } catch (e) { /* tabela nie istnieje — brak powodow poza tierem */ }
  const out = alertsWithoutOrder({ alerts, withPos, decisions })
  out.scope = scopeTracks.join(',')
  return out
}

async function paperPositionsAsync(q) {
  // Karta t_a093f11d: allMids TYLKO gdy odpowiedz moze zawierac wiersze
  // otwarte (status=open albo brak filtra). Dla status=closed mark/pnl_pct
  // nie sa liczone — zero requestow do HL i zero opoznienia z ich powodu.
  const _st = String((q && q.status) || '').toLowerCase()
  const mids = _st === 'closed' ? null : await fetchAllMids()
  return paperPositions(q, mids)
}
async function paperStatsAsync(q) {
  const mids = await fetchAllMids()
  return paperStats(q, mids)
}

function paperPositions(q, mids) {
  if (!paperTableExists()) {
    return { rows: [], note: 'brak tabeli paper_positions (uruchom run_observations.py --paper)' }
  }
  const status = String(q.status || '').toLowerCase()
  // Karta t_c718addd: filtr sciezki. `?track=auto|artem_reviewed`; brak =
  // wszystkie (widok domyslny pokazuje obie i pozwala je porownac).
  const trackFilter = normTrack(q.track)
  const conds = []
  const params = []
  if (status === 'open') conds.push('closed_ts IS NULL')
  else if (status === 'closed') conds.push('closed_ts IS NOT NULL')
  if (trackFilter) {
    const cols = paperPositionColumns()
    if (cols.includes('track')) {
      conds.push("COALESCE(track,'auto')=?")
      params.push(trackFilter)
    } else if (trackFilter !== 'auto') {
      // Baza sprzed migracji: nie ma czego filtrowac po 'artem_reviewed'.
      return { rows: [], status: status || 'all', track: trackFilter, limit: 0,
        groups: [], by_track: paperTrackBreakdown(),
        note: 'kolumna track jeszcze nie istnieje (migracja przy najblizszym'
          + ' run_observations.py --paper)' }
    }
  }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : ''
  const limit = Math.min(Math.max(Number(q.limit || 100) || 100, 1), 1000)
  const rows = db().prepare(
    `SELECT * FROM paper_positions ${where}` +
    ' ORDER BY COALESCE(closed_ts, opened_ts) DESC, id DESC LIMIT ?').all(...params, limit)
  const out = rows.map(r => ({
    ...r,
    // Karta t_c718addd: zrodlo decyzji. Stare wiersze (i baza przed migracja)
    // sa jednoznacznie sciezka 'auto' — DEFAULT kolumny to ta sama wartosc.
    track: r.track || 'auto',
    track_label: PAPER_TRACK_LABEL[r.track || 'auto'] || (r.track || 'auto'),
    // Karta t_5e1d1455: jawna normalizacja flagi (kolumne doklada migracja
    // Pythona, wiec na starszej bazie jej nie ma) — `true` = pomiar wirtualny.
    notional_virtual: !!(r.notional_virtual && Number(r.notional_virtual)),
    open: r.closed_ts === null || r.closed_ts === undefined,
    // Karta t_7012a574 (po amendmencie PM): tor ceny od wejscia — DWIE liczby.
    // Pola sa JAWNIE normalizowane, bo endpoint ma je zawsze zwracac — takze
    // na bazie, ktora nie ma jeszcze kolumn (migracja `paper_init`).
    mfe_pct: r.mfe_pct === undefined || r.mfe_pct === null ? null : Number(r.mfe_pct),
    mae_pct: r.mae_pct === undefined || r.mae_pct === null ? null : Number(r.mae_pct),
    // Karta t_2a92cb29 (drabinka 3 pozycji): kazda NOGA jest OSOBNYM wierszem.
    //   `ladder_leg` — numer nogi 1..3 (null = wiersz sprzed drabinki),
    //   `group_id`   — ten sam co `ladder_id`: grupa nog jednego setupu,
    //   `risk_pct`   — zaplanowane ryzyko nogi (% equity),
    //   `notional_pct` — alias `size_pct` (dla nogi = risk_pct / |entry-SL|).
    ladder_leg: r.ladder_leg === undefined || r.ladder_leg === null
      ? null : Number(r.ladder_leg),
    ladder_id: r.ladder_id === undefined || r.ladder_id === null
      ? null : String(r.ladder_id),
    group_id: r.ladder_id === undefined || r.ladder_id === null
      ? null : String(r.ladder_id),
    risk_pct: r.risk_pct === undefined || r.risk_pct === null ? null : Number(r.risk_pct),
    notional_pct: r.size_pct === undefined || r.size_pct === null ? null : Number(r.size_pct),
    entry_src: String(r.exit_reason || '').includes('entry=')
      ? String(r.exit_reason).split('entry=').pop() : null,
    hold_h: (r.closed_ts && r.opened_ts)
      ? Number(((r.closed_ts - r.opened_ts) / 3600000).toFixed(2)) : null,
  }))
  // Grupy nog (drabinka): PM patrzy na kazda noge osobno, ale chce widziec,
  // ktore wiersze to JEDEN setup. `groups` to tylko indeks — suma nog NIE
  // jest liczona jako jedna pozycja.
  const groups = {}
  for (const r of out) {
    if (!r.group_id) continue
    const g = groups[r.group_id] || (groups[r.group_id] = {
      group_id: r.group_id, token: r.token, tf: r.tf, side: r.side,
      legs: [], open_legs: 0, closed_legs: 0, risk_pct_sum: 0,
    })
    g.legs.push({ id: r.id, ladder_leg: r.ladder_leg, leg: r.leg,
      entry: r.entry, sl: r.sl, risk_pct: r.risk_pct,
      notional_pct: r.notional_pct,
      status: r.closed_ts ? 'closed' : 'open',
      exit_reason: r.exit_reason, r_multiple: r.r_multiple })
    if (r.closed_ts) g.closed_legs += 1; else g.open_legs += 1
    g.risk_pct_sum = Number((g.risk_pct_sum + (r.risk_pct || 0)).toFixed(4))
  }

  // ---------- LIVE MTM dla pozycji otwartych (karta t_04523197) ----------
  // `mark` = mid HL (allMids), `pnl_pct` = netto jak dla zamknietych,
  // `pnl_pct_weighted` = wklad w equity (size_pct). Brak pary na HL =>
  // mark: null, pnl_pct: null, no_mark: true (NIE podstawiamy entry).
  const dupKeys = {}
  for (const r of out) {
    if (!r.open) continue
    const k = [r.token, r.tf, r.side, r.ladder_leg || 0].join('|')
    dupKeys[k] = (dupKeys[k] || 0) + 1
  }
  for (const r of out) {
    const k = [r.token, r.tf, r.side, r.ladder_leg || 0].join('|')
    r.dup_flag = (r.open && dupKeys[k] > 1) ? 1 : 0
    if (!r.open) {
      r.mark = null
      r.no_mark = false
      r.pnl_pct_weighted = (r.pnl_pct === null || r.pnl_pct === undefined)
        ? null : Number((Number(r.pnl_pct) * Number(r.size_pct || 0) / 100).toFixed(6))
      continue
    }
    const mark = midFor(mids, r.token)
    const pnl = mark === null ? null : livePnlNet(r, mark)
    r.mark = mark
    r.no_mark = mark === null
    r.pnl_pct = pnl
    r.pnl_pct_weighted = pnl === null
      ? null : Number((pnl * Number(r.size_pct || 0) / 100).toFixed(6))
  }
  return { rows: out, status: status || 'all', track: trackFilter || 'all',
    limit,
    groups: Object.values(groups).sort((a, b) => String(b.group_id).localeCompare(String(a.group_id))),
    // Karta t_c718addd: rozbicie na sciezki liczone z CALEGO zbioru (nie z
    // przefiltrowanej listy) — inaczej po wybraniu 'auto' porownanie znikalo.
    by_track: paperTrackBreakdown(),
    // Karta t_9f345730 (P0): JAWNY przepis, jak policzyć PF z TYCH wierszy tak,
    // zeby wyszedl identyczny z `/paper/stats.pf` (tolerancja 1e-6):
    //   pf = Σ pnl_pct (closed, pnl_pct>0) / Σ |pnl_pct| (closed, pnl_pct<0)
    // Wiersze otwarte (`open: true`) NIE wchodza. `pf` tutaj nie jest liczone —
    // lista jest przycieta przez `limit`, wiec liczba bylaby inna niz w stats.
    pf_basis: PF_BASIS,
    pf_definition: PF_DEFINITION,
    pf_rows_note: 'PF policz z wierszy o closed_ts != null (open=false), pnl_pct netto, BEZ wagi size_pct;'
      + ' lista jest przycieta przez `limit` — do zgodnosci ze stats uzyj ?status=closed&limit=1000',
  }
}

// ------------------------------- paper: bazy silnikow (archiwum silnikow)
// /api/v1/paper/stats opisuje DWIE warstwy paper tradingu:
//   1) executor `paper_positions` w obs.sqlite (karta t_b9bdc077, PAPER_AUTOTRADE)
//      -> pola open/closed/win_rate/pf/avg_r/avg_hold_h/pnl_sum_pct/fees_sum_pct/
//         funding_sum_pct ORAZ blok `live_track` + `live_track_pnl_pct`
//         (sciezki `auto` + `artem_reviewed` = ZYWY paper trading),
//   2) bazy silnikow paper (forward_*/*.sqlite, tabela `positions`)
//      -> blok `paper_dbs` (archiwum) + sumy historyczne.
//
// KARTA t_84b77d4f (czytelnosc): do 01.12.2026 najwyzszy poziom niosl
// `sum_pnl_pct` = suma po WSZYSTKICH bazach silnikow (1429 zamknietych,
// +14,68 %), ktora w dashboardzie mieszala sie z zywym torem paper
// (35 zamknietych, −17,21 %) — znak wyniku bral sie z archiwum, nie z toru.
// Teraz najwyzszy poziom ma pola JEDNOZNACZNE:
//   `live_track_pnl_pct`                 — zywy tor paper (auto + artem_reviewed),
//   `historical_engines_pnl_pct`         — silniki historyczne z ZYWYM cronem,
//   `sum_pnl_pct_all_engines_historical` — suma po wszystkich bazach, w tym
//                                          archiwalnych i martwych (jawna etykieta).
// Pole `sum_pnl_pct` na najwyzszym poziomie NIE ISTNIEJE (usuniete).
// Silnik z zatrzymanym cronem dostaje `engine_status: 'dead'` i nie wchodzi
// do `historical_engines_pnl_pct` (karta §3).
const PAPER_DB_COLS = ['pnl_pct', 'net_pct', 'gross_pct']
// Znaczniki czasu w bazach silnikow — schematy sie roznia, bierzemy pierwsza
// dostepna kolumne. Wiek danych jest tylko ADNOTACJA w odpowiedzi (o zyciu
// silnika decyduje crontab, nie wiek wierszy: zywy silnik bez setupow tez
// nie dopisuje pozycji).
const PAPER_DB_TS_COLS = ['entry_ms', 'opened_ts', 'opened_utc', 'closed_utc']
const PAPER_CRONTAB = process.env.PAPER_CRONTAB || '/var/spool/cron/crontabs<REPO>'
const PAPER_CRON_TTL_MS = 300000
const PAPER_HISTORICAL_LABEL = 'suma po wszystkich silnikach, w tym archiwalnych'
let _paperDbsCache = { ts: 0, val: null }
let _paperCronCache = { ts: 0, text: null }

/** crontab root-a — ZRODLO PRAWDY o tym, czy cron silnika chodzi. Cache 5 min. */
function paperCrontabText() {
  const now = Date.now()
  if (_paperCronCache.ts && now - _paperCronCache.ts < PAPER_CRON_TTL_MS) return _paperCronCache.text
  let text = null
  try { text = fs.readFileSync(PAPER_CRONTAB, 'utf8') } catch (e) { text = null }
  _paperCronCache = { ts: now, text }
  return text
}

/**
 * Tokeny silnikow w jednej linii crontaba. Obsluguje grupy zapisane ukosnikiem
 * (`forward_v31/v32/v33`), bo tak wlasnie zakomentowano v31/v32/v33 29.11 —
 * bez tego v32/v33 zostawaly 'unknown' i wchodzily do sumy silnikow z ZYWYM
 * cronem (+36,54 % / +72,34 %), choc ich cron nie chodzi.
 *
 * Dopasowujemy WYLACZNIE nazwy z prefiksem `forward_`: gole `3h`/`v32` lapia
 * przypadkowe linie (np. liste TF `15m/1h/3h/1d` w cronie Bollingera).
 */
function cronEngineTokens(line) {
  const out = new Set()
  const re = /(forward_[A-Za-z0-9_]+)((?:\/[A-Za-z0-9_]+)*)/g
  let m
  while ((m = re.exec(String(line))) !== null) {
    out.add(m[1].replace(/\.py$/, ''))
    for (const part of m[2].split('/').filter(Boolean)) {
      out.add('forward_' + part.replace(/\.py$/, ''))
    }
  }
  return out
}

/**
 * Status silnika historycznego z crontaba (karta t_84b77d4f §3).
 *  - linia AKTYWNA (nie zakomentowana) ze nazwa silnika → 'active',
 *  - wylacznie linie zakomentowane                → 'dead' (v31/v32/v33: cron
 *    zakomentowany 29.11, silnik nie zyje),
 *  - crontab nieczytelny / brak wzmianki         → 'unknown' (nie zgadujemy).
 */
export function engineStatusFromCron(engineKey, cronText) {
  const raw0 = String(engineKey || '')
  if (!raw0) return { engine_status: 'unknown', engine_reason: 'brak nazwy silnika' }
  const key = raw0.startsWith('forward_') ? raw0 : 'forward_' + raw0
  if (cronText == null) {
    return { engine_status: 'unknown', engine_reason: 'crontab nieczytelny (' + PAPER_CRONTAB + ')' }
  }
  let active = 0
  let commented = 0
  for (const raw of String(cronText).split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const tokens = cronEngineTokens(line)
    if (!tokens.size || !tokens.has(key)) continue
    if (line.startsWith('#')) commented += 1
    else active += 1
  }
  if (active) return { engine_status: 'active', engine_reason: `cron aktywny (${active} linii)` }
  if (commented) return { engine_status: 'dead', engine_reason: 'cron zatrzymany (linia zakomentowana)' }
  return { engine_status: 'unknown', engine_reason: 'brak linii crona dla tego silnika' }
}

/** Czas ostatniej aktywnosci bazy silnika (ms epoch) — tylko adnotacja. */
function paperDbLastActivity(con, cols) {
  for (const c of PAPER_DB_TS_COLS) {
    if (!cols.includes(c)) continue
    try {
      const row = con.prepare(`SELECT MAX(${c}) m FROM positions`).get()
      const raw = row ? row.m : null
      if (raw == null) continue
      const ms = typeof raw === 'number'
        ? (raw < 1e11 ? raw * 1000 : raw)      // sekundy vs milisekundy
        : Date.parse(String(raw))              // ISO 8601 (opened_utc/closed_utc)
      if (Number.isFinite(ms)) return ms
    } catch (e) { /* kolumna w innym formacie — probujemy nastepna */ }
  }
  return null
}

function paperDbFiles() {
  const out = new Set()
  let dirs = []
  try { dirs = fs.readdirSync(DATA_DIR, { withFileTypes: true }) } catch (e) { return [] }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const full = path.join(DATA_DIR, d.name)
    if (/^forward_/.test(d.name) || /^paper/.test(d.name)) {
      let files = []
      try { files = fs.readdirSync(full) } catch (e) { continue }
      for (const f of files) if (f.endsWith('.sqlite')) out.add(path.join(full, f))
    }
    const p = path.join(full, 'paper.sqlite')
    try { if (fs.statSync(p).isFile()) out.add(p) } catch (e) { /* brak — OK */ }
  }
  return [...out].sort()
}

function paperDbsStats() {
  const now = Date.now()
  if (_paperDbsCache.val && now - _paperDbsCache.ts < 60000) return _paperDbsCache.val
  const rows = []
  const cronText = paperCrontabText()
  for (const file of paperDbFiles()) {
    let con = null
    try {
      con = new DatabaseSync(file, { readOnly: true })
      const tabs = con.prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all().map(r => r.name)
      if (!tabs.includes('positions')) continue
      const cols = con.prepare('PRAGMA table_info(positions)').all().map(c => c.name)
      const col = PAPER_DB_COLS.find(c => cols.includes(c))
      if (!col) continue
      const fees = cols.includes('fees_pct') ? 'COALESCE(SUM(fees_pct),0)' : '0'
      const fund = cols.includes('funding_pct') ? 'COALESCE(SUM(funding_pct),0)' : '0'
      const r = con.prepare(
        `SELECT COALESCE(SUM(${col}),0) pnl, COUNT(*) n, ${fees} fees, ${fund} funding` +
        " FROM positions WHERE lower(status)='closed'").get()
      const dir = path.basename(path.dirname(file))
      const engine = dir.replace(/^forward_/, '')
      const st = engineStatusFromCron(dir, cronText)
      const lastTs = paperDbLastActivity(con, cols)
      rows.push({
        db: dir + '/' + path.basename(file), col,
        engine,
        closed: Number(r.n || 0),
        pnl_sum_pct: Number(Number(r.pnl || 0).toFixed(4)),
        fees_sum_pct: Number(Number(r.fees || 0).toFixed(4)),
        funding_sum_pct: Number(Number(r.funding || 0).toFixed(4)),
        // Karta t_84b77d4f §3: 'dead' = cron zatrzymany; taka baza nie wchodzi
        // do `historical_engines_pnl_pct` (ale zostaje w sumie ALL).
        engine_status: st.engine_status,
        engine_reason: st.engine_reason,
        last_activity_ts: lastTs,
        last_activity_age_h: lastTs == null ? null
          : Number(((now - lastTs) / 3600000).toFixed(1)),
      })
    } catch (e) {
      rows.push({ db: path.basename(file), error: String(e.message || e).slice(0, 120) })
    } finally {
      try { if (con) con.close() } catch (e) { /* ignore */ }
    }
  }
  const sum = (k, list = rows) => Number(list.reduce((a, r) => a + (r[k] || 0), 0).toFixed(4))
  const liveRows = rows.filter(r => r.engine_status !== 'dead')
  const deadEngines = rows.filter(r => r.engine_status === 'dead').map(r => r.engine)
  const val = {
    dbs: rows,
    closed: rows.reduce((a, r) => a + (r.closed || 0), 0),
    // Suma po silnikach Z ZYWYM cronem (bez martwych) — uzywana na wierzchu.
    historical_engines_pnl_pct: sum('pnl_sum_pct', liveRows),
    // Suma po WSZYSTKICH bazach silnikow, w tym archiwalnych i martwych.
    sum_pnl_pct_all_engines_historical: sum('pnl_sum_pct'),
    label: PAPER_HISTORICAL_LABEL,
    definition: 'bazy silnikow forward_*/*.sqlite (tabela positions, status=closed)'
      + ' — NIE sa zywym torem paper; silniki z zatrzymanym cronem (dead) sa'
      + ' wylaczone z `historical_engines_pnl_pct`, zostaja w `sum_pnl_pct_all_engines_historical`',
    dead_engines: deadEngines,
    fees_sum_pct: sum('fees_sum_pct'),
    funding_sum_pct: sum('funding_sum_pct'),
  }
  _paperDbsCache = { ts: now, val }
  return val
}

/**
 * ZYWY TOR PAPER (karta t_84b77d4f §2): `auto` + `artem_reviewed` z paper_positions.
 * Suma liczona JEDNYM `SUM(pnl_pct)` bez zaokraglania per sciezka — inaczej suma
 * dwoch zaokraglonych wartosci nie zgadza sie z suma wierszy /paper/positions.
 */
function paperLiveTrackStats() {
  const base = {
    tracks: PAPER_TRACKS.slice(),
    label: 'zywy tor paper (' + PAPER_TRACKS.join(' + ') + ')',
    source: 'paper_positions',
    open: 0, closed: 0, total_rows: 0,
    win_rate: null, avg_r: null, avg_hold_h: null,
    // Karta t_9f345730: nawet pusty blok niesie nazwana podstawe PF i pola
    // `gross_win_pct`/`gross_loss_pct`, zeby ksztalt odpowiedzi nie zalezal
    // od tego, czy sa dane.
    ...pfFields({}),
    pnl_pct: 0, fees_pct: 0, funding_pct: 0,
  }
  if (!paperTableExists()) return base
  const cols = paperPositionColumns()
  const hasTrack = cols.includes('track')
  // Baza sprzed migracji: cala historia to 'auto' (tak samo jak paperTrackBreakdown)
  const where = hasTrack
    ? ` WHERE COALESCE(track,'auto') IN (${PAPER_TRACKS.map(() => '?').join(',')})`
    : ''
  let r
  try {
    r = db().prepare(`
      SELECT COUNT(*) n_all,
        SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0 THEN 1 ELSE 0 END) n_win,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0
                 THEN pnl_pct ELSE 0 END) gross_win,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0
                 THEN -pnl_pct ELSE 0 END) gross_loss,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0
                 THEN pnl_pct * COALESCE(size_pct,0) ELSE 0 END) size_win,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0
                 THEN -pnl_pct * COALESCE(size_pct,0) ELSE 0 END) size_loss,
        AVG(CASE WHEN closed_ts IS NOT NULL THEN r_multiple END) avg_r,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END) pnl_sum_pct,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(fees_pct,0) ELSE 0 END) fees_sum_pct,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(funding_pct,0) ELSE 0 END) funding_sum_pct,
        AVG(CASE WHEN closed_ts IS NOT NULL
                 THEN (closed_ts - opened_ts)/3600000.0 END) avg_hold_h
      FROM paper_positions${where}`).get(...(hasTrack ? PAPER_TRACKS : []))
  } catch (e) { return base }
  const nClosed = Number(r.n_closed || 0)
  const gw = Number(r.gross_win || 0)
  const gl = Number(r.gross_loss || 0)
  return {
    ...base,
    open: Number(r.n_open || 0),
    closed: nClosed,
    total_rows: Number(r.n_all || 0),
    win_rate: nClosed ? Number((100 * Number(r.n_win || 0) / nClosed).toFixed(2)) : null,
    // Karta t_9f345730: PF z paperPf.js (podstawa pnl_pct netto BEZ wagi size_pct).
    ...pfFields({ grossWin: gw, grossLoss: gl,
      sizeWin: r.size_win, sizeLoss: r.size_loss }),
    avg_r: r.avg_r === null || r.avg_r === undefined ? null : Number(Number(r.avg_r).toFixed(4)),
    avg_hold_h: r.avg_hold_h === null || r.avg_hold_h === undefined
      ? null : Number(Number(r.avg_hold_h).toFixed(2)),
    // 6 miejsc: suma wierszy z /paper/positions ma byc zgodna w tolerancji 1e-6
    pnl_pct: Number(Number(r.pnl_sum_pct || 0).toFixed(6)),
    fees_pct: Number(Number(r.fees_sum_pct || 0).toFixed(6)),
    funding_pct: Number(Number(r.funding_sum_pct || 0).toFixed(6)),
  }
}

function paperLadderTableExists() {
  try {
    return !!db().prepare("SELECT name FROM sqlite_master WHERE type='table'" +
      " AND name='paper_ladder_legs'").get()
  } catch (e) { return false }
}

function paperPositionColumns() {
  try {
    return db().prepare('PRAGMA table_info(paper_positions)').all().map(c => c.name)
  } catch (e) { return [] }
}

/**
 * Statystyki PER NOGA drabinki 3 pozycji (karta t_2a92cb29).
 *
 * „Jak sie zachowuja trzy pozycje" = dla kazdej nogi (L1/L2/L3):
 *   fill_rate  — ile nog sie wypelnilo / ile bylo oferta (rejestr
 *                paper_ladder_legs; noga 'invalid' nie liczy sie do mianownika),
 *   win_rate   — zamkniete z pnl>0 / zamkniete,
 *   avg_r      — srednie R (kazda noga ma wlasne entry, wiec wlasne R),
 *   avg_risk_pct / avg_notional_pct — zaplanowane ryzyko i notional nogi.
 * Puste `legs` przy LADDER_N=1 (brak wierszy z ladder_leg) — konsument
 * sprzed karty widzi ten sam komplet pol.
 */
function paperLegStats() {
  const cols = paperPositionColumns()
  const out = { enabled: false, legs: [],
    budget_pct: Number(process.env.LADDER_RISK_BUDGET_PCT || 1.5),
    weights: [0.5, 0.3, 0.2] }
  if (!cols.includes('ladder_leg')) return out
  const hasAtt = paperLadderTableExists()
  let att = []
  if (hasAtt) {
    try {
      att = db().prepare(
        'SELECT leg, status, COUNT(*) n, AVG(rr) avg_rr,' +
        ' AVG(risk_pct) avg_risk_pct, AVG(size_pct) avg_size_pct' +
        ' FROM paper_ladder_legs GROUP BY leg, status').all()
    } catch (e) { att = [] }
  }
  let pos = []
  try {
    pos = db().prepare(`
      SELECT ladder_leg leg,
        COUNT(*) n_all,
        SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0 THEN 1 ELSE 0 END) n_win,
        AVG(CASE WHEN closed_ts IS NOT NULL THEN r_multiple END) avg_r,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END) pnl_sum_pct,
        AVG(risk_pct) avg_risk_pct
      FROM paper_positions WHERE ladder_leg IS NOT NULL
      GROUP BY ladder_leg`).all()
  } catch (e) { pos = [] }
  const num = (v) => (v === null || v === undefined ? null : Number(Number(v).toFixed(4)))
  const byPos = {}
  for (const r of pos) byPos[Number(r.leg)] = r
  const byAtt = {}
  for (const r of att) {
    const leg = Number(r.leg)
    byAtt[leg] = byAtt[leg] || {}
    byAtt[leg][r.status] = r
  }
  const legs = [...new Set([...Object.keys(byAtt).map(Number), ...Object.keys(byPos).map(Number)])].sort((a, b) => a - b)
  for (const leg of legs) {
    const a = byAtt[leg] || {}
    const eligible = ['pending', 'filled', 'unfilled']
      .reduce((s, st) => s + Number((a[st] && a[st].n) || 0), 0)
    const filled = Number((a.filled && a.filled.n) || 0)
    const invalid = Number((a.invalid && a.invalid.n) || 0)
    const p = byPos[leg] || {}
    const nClosed = Number(p.n_closed || 0)
    const nWin = Number(p.n_win || 0)
    out.legs.push({
      leg,
      attempts: eligible + invalid,
      invalid,
      eligible,
      filled,
      fill_rate: eligible ? Number((100 * filled / eligible).toFixed(2)) : null,
      pending: Number((a.pending && a.pending.n) || 0),
      unfilled: Number((a.unfilled && a.unfilled.n) || 0),
      open: Number(p.n_open || 0),
      closed: nClosed,
      win_rate: nClosed ? Number((100 * nWin / nClosed).toFixed(2)) : null,
      avg_r: num(p.avg_r),
      pnl_sum_pct: num(p.pnl_sum_pct) || 0,
      avg_risk_pct: num(p.avg_risk_pct !== null && p.avg_risk_pct !== undefined
        ? p.avg_risk_pct : (a.filled && a.filled.avg_risk_pct)),
      avg_notional_pct: num(a.filled && a.filled.avg_size_pct),
      avg_rr: num(a.filled && a.filled.avg_rr),
    })
  }
  out.enabled = legs.length > 0
  return out
}

// ═══════════ BRAMKA FILLU (karta t_8d2dfbce) ═══════════
// Liczniki czytane WYLACZNIE z `paper_decisions` — audytu executora. Reguly
// (tryb `PAPER_LATE_FILL_GATE`, clamp deadline'u, lista TF) zyja w
// `run_observations.py` (`LATE_FILL_TFS`, `FILL_DEADLINE_CLAMP_H`) i ten
// endpoint ich NIE duplikuje: kopia stalych w Node rozjechalaby sie z executorem
// po cichu. Tu jest wylacznie to, co da sie policzyc z bazy.
const FILL_GATE_REASON = {
  past_deadline: 'po deadline (bramka fillu)',
  late_fill: 'skipped_late_fill',
  late_fill_allowed: 'late_fill_allowed',
}
const FILL_GATE_DEFINITION = {
  skipped_past_deadline: 'wiersze, ktore NIE otworzyly pozycji, bo fill wypadl po'
    + ' deadlinie liczonym OD ALERTU (obs_ts + clamp(plan_expires_ts - plan_ts,'
    + ' 2-48 h)) — warstwa 1, wszystkie TF',
  skipped_late_fill: 'wiersze, ktore NIE otworzyly pozycji, bo bar rozliczenia'
    + ' obserwacji byl zamkniety przed barem fillu (tylko tf <= 3 h; tryb block)'
    + ' — warstwa 2. To jest jawna cena bramki: o tyle mniej setupow',
  late_fill_allowed: 'OTWARTE pozycje, ktorych fill wypadl po rozliczeniu'
    + ' obserwacji — w trybie measure (domyslny) powstaja mimo bramki i sa tu'
    + ' policzone, zeby utrata proby nie byla ukryta',
}

/**
 * Liczniki bramki fillu (dwie warstwy, karta t_8d2dfbce).
 * `mode_env` = wartosc zmiennej w procesie API (informacyjnie — autorytatywny
 * jest proces skanera z crona), `mode_resolved` = wniosek z licznikow
 * (skipped_late_fill>0 => 'block', late_fill_allowed>0 => 'measure', inaczej null).
 */
function paperFillGateStats() {
  const F = FILL_GATE_REASON
  const out = {
    mode_env: String(process.env.PAPER_LATE_FILL_GATE || 'measure').trim().toLowerCase(),
    mode_resolved: null,
    skipped_past_deadline: 0,
    skipped_late_fill: 0,
    late_fill_allowed: 0,
    late_fill_by_tf: [],
    last_decision_ts: null,
    definitions: FILL_GATE_DEFINITION,
    source: 'paper_decisions (audyt executora run_observations.paper_open)',
  }
  try {
    const has = db().prepare("SELECT name FROM sqlite_master WHERE type='table'"
      + " AND name='paper_decisions'").get()
    if (!has) {
      out.note = 'brak tabeli paper_decisions (executor nie zapisal jeszcze decyzji)'
      return out
    }
    const rows = db().prepare('SELECT reason, COUNT(*) n, MAX(run_ts) ts'
      + ' FROM paper_decisions WHERE reason IN (?,?,?) GROUP BY reason')
      .all(F.past_deadline, F.late_fill, F.late_fill_allowed)
    for (const r of rows) {
      const n = Number(r.n || 0)
      if (r.reason === F.past_deadline) out.skipped_past_deadline = n
      else if (r.reason === F.late_fill) out.skipped_late_fill = n
      else if (r.reason === F.late_fill_allowed) out.late_fill_allowed = n
      const ts = Number(r.ts || 0)
      if (ts && (!out.last_decision_ts || ts > out.last_decision_ts)) out.last_decision_ts = ts
    }
    out.late_fill_by_tf = db().prepare('SELECT tf, COUNT(*) n FROM paper_decisions'
      + ' WHERE reason=? GROUP BY tf ORDER BY n DESC').all(F.late_fill)
      .map(r => ({ tf: r.tf, n: Number(r.n || 0) }))
    out.mode_resolved = out.skipped_late_fill > 0 ? 'block'
      : (out.late_fill_allowed > 0 ? 'measure' : null)
  } catch (e) {
    out.error = e.message
  }
  return out
}

function paperStats(q = {}, mids) {
  const pdb = paperDbsStats()
  const live = paperLiveTrackStats()
  // Karta t_84b77d4f: NAJWYZSZY POZIOM = ZYWY TOR PAPER + osobno archiwum silnikow.
  // `sum_pnl_pct` (suma po wszystkich bazach silnikow) USUNIETE z najwyzszego
  // poziomu — mieszalo znak wyniku z archiwum z zywym torem (+14,68 % vs −17,21 %).
  const sysBlock = {
    live_track_pnl_pct: live.pnl_pct,
    live_track: live,
    historical_engines_pnl_pct: pdb.historical_engines_pnl_pct,
    sum_pnl_pct_all_engines_historical: pdb.sum_pnl_pct_all_engines_historical,
    historical_engines: {
      label: pdb.label,
      definition: pdb.definition,
      closed: pdb.closed,
      dead_engines: pdb.dead_engines,
      pnl_pct: pdb.historical_engines_pnl_pct,
      pnl_pct_all_engines_historical: pdb.sum_pnl_pct_all_engines_historical,
    },
    // Jedno miejsce, w ktorym kazda liczba ma nazwana definicje (karta §DoD:
    // „pola jednoznaczne") — UI nie musi zgadywac, co jest czym.
    pnl_definitions: {
      live_track_pnl_pct: 'zywy tor paper: sciezki auto + artem_reviewed z paper_positions (to jest wynik systemu)',
      historical_engines_pnl_pct: 'bazy silnikow historycznych z ZYWYM cronem (silniki dead wylaczone)',
      sum_pnl_pct_all_engines_historical: 'suma po WSZYSTKICH bazach silnikow, w tym archiwalnych i martwych — NIE jest wynikiem paper tradingu',
      pnl_sum_pct: 'executor paper_positions dla wybranego ?track= (bez archiwum silnikow)',
    },
    paper_dbs: pdb,
  }
  // Karta t_c718addd: `?track=` zwraca liczby JEDNEJ sciezki, a blok `tracks`
  // zawsze niesie porownanie wszystkich (auto vs artem_reviewed). Dzieki temu
  // UI moze zawezic KPI i jednoczesnie pokazac roznice w jednym requescie.
  const trackFilter = normTrack(q.track)
  const trackBlock = paperTrackBreakdown()
  const byTrack = {
    tracks: trackBlock.tracks,
    orders: trackBlock.orders,
  }
  const cols = paperPositionColumns()
  const useTrack = trackFilter && cols.includes('track')
  const hasTrackCol = cols.includes('track')
  // Karta t_5e1d1455 (DoD): bez `?track=` liczby najwyzszego poziomu to WYNIK
  // PORTFELA, wiec licza sie WYLACZNIE sciezki portfela (auto + artem_reviewed).
  // Lustra `pm_levels` (`notional_virtual=1`) maja wlasna sekcje
  // `correction_value` — wczesniej wchodzily tu jako zwykle wiersze i podnosily
  // `pnl_sum_pct` o wirtualny wynik (fixture S11: 5,7 % portfela vs 7,2 % z
  // lustrem). `?track=pm_levels` nadal dziala — ale wtedy odpowiedz niesie
  // `track_notional_virtual: true`.
  const portIn = hasTrackCol
    ? `COALESCE(track,'auto') IN (${PAPER_TRACKS.map(() => '?').join(',')})` : ''
  const trackWhere = useTrack
    ? " WHERE COALESCE(track,'auto')=?"
    : (hasTrackCol ? ` WHERE ${portIn}` : '')
  const trackParams = useTrack
    ? [trackFilter] : (hasTrackCol ? PAPER_TRACKS.slice() : [])
  const empty = { ...eqDefaults(), open: 0, closed: 0, win_rate: null, avg_r: null,
    avg_hold_h: null, total_rows: 0, pnl_sum_pct: 0,
    fees_sum_pct: 0, funding_sum_pct: 0, ...pfFields({}) }
  if (!paperTableExists()) {
    return { ...empty, track: trackFilter || 'all', ...byTrack,
      per_leg: paperLegStats(), fill_gate: paperFillGateStats(), ...sysBlock,
      // Karta t_67696dd7: sekcje obecne ZAWSZE (takze bez tabeli), zeby
      // konsument nie musial rozrozniac „brak sekcji” od „zero wynikow”.
      by_setup: bySetupFromRows([]),
      alert_bez_zlecenia: paperAlertsWithoutOrder([]),
      // Karta t_5e1d1455: sekcja obecna ZAWSZE (takze bez tabeli), zeby
      // konsument nie musial rozrozniac „brak sekcji” od „zero korekt”.
      correction_value: correctionValue(),
      note: 'brak tabeli paper_positions (uruchom run_observations.py --paper)' }
  }
  const r = db().prepare(`
    SELECT COUNT(*) n_all,
      SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,
      SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0 THEN 1 ELSE 0 END) n_win,
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0
               THEN pnl_pct ELSE 0 END) gross_win,
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0
               THEN -pnl_pct ELSE 0 END) gross_loss,
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0
               THEN pnl_pct * COALESCE(size_pct,0) ELSE 0 END) size_win,
      SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0
               THEN -pnl_pct * COALESCE(size_pct,0) ELSE 0 END) size_loss,
      AVG(CASE WHEN closed_ts IS NOT NULL THEN r_multiple END) avg_r,
      SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END) pnl_sum_pct,
      SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(fees_pct,0) ELSE 0 END) fees_sum_pct,
      SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(funding_pct,0) ELSE 0 END) funding_sum_pct,
      AVG(CASE WHEN closed_ts IS NOT NULL
               THEN (closed_ts - opened_ts)/3600000.0 END) avg_hold_h
    FROM paper_positions${trackWhere}`).get(...trackParams)
  const nClosed = Number(r.n_closed || 0)
  const gw = Number(r.gross_win || 0), gl = Number(r.gross_loss || 0)
  // Sumy po zamknietych pozycjach (karta t_4ec3ae6a §2): pnl_pct jest juz
  // netto (po kosztach), fees/funding wystawiamy osobno, zeby dalo sie
  // rozdzielic wynik od kosztow. 0 przy braku pozycji jest poprawne.
  const pnlSum = Number(Number(r.pnl_sum_pct || 0).toFixed(4))

  // ---------- EQUITY / DRAWDOWN / EXPECTANCY (karta t_04523197) ----------
  const eqRows = db().prepare(
    `SELECT id, token, tf, side, entry, size_pct, pnl_pct, opened_ts, closed_ts,
            track, ladder_leg, fees_pct, funding_pct, funding_known
       FROM paper_positions`).all()
  const scopeTracks = useTrack ? [trackFilter] : (hasTrackCol ? PAPER_TRACKS.slice() : ['auto'])
  const inScope = r => scopeTracks.includes(String(r.track || 'auto'))
  const eqAll = equityBlockFrom(eqRows.filter(inScope), mids)
  // Karta t_67696dd7: DWIE NOWE metryki. Zakres = scopeTracks (ten sam co
  // realized_weighted_pct), wiec suma `equity_pct` w `by_setup` rowna sie
  // z realized_weighted_pct. STARE POLA NIE SA ZMIENIANE.
  const bySetup = paperBySetup(scopeTracks)
  const alertBezZlecenia = paperAlertsWithoutOrder(scopeTracks)
  // Blok equity per sciezka (auto / artem_reviewed) — w `tracks[]`.
  byTrack.tracks = byTrack.tracks.map(t => ({
    ...t,
    ...equityBlockFrom(eqRows.filter(r => String(r.track || 'auto') === t.track), mids),
  }))
  return {
    // Sciezka, ktorej dotycza liczby powyzej ('all' = obie razem).
    track: trackFilter || 'all',
    // Karta t_c718addd: porownanie sciezek (win_rate / R / PnL / koszty)
    // + licznik kolejki przegladu PM. Zawsze komplet dwoch sciezek, takze
    // gdy jedna nie ma ANI JEDNEJ pozycji (zero jest informacja!).
    ...byTrack,
    ...eqAll,
    open: Number(r.n_open || 0),
    closed: nClosed,
    win_rate: nClosed ? Number((100 * Number(r.n_win || 0) / nClosed).toFixed(2)) : null,
    // Karta t_9f345730 (P0): PF liczony na TEJ SAMEJ podstawie co `pnl_sum_pct`,
    // `win_rate` i `avg_r` — pnl_pct netto per pozycja, BEZ wagi size_pct.
    // Do 01.12.2026 licznik/mianownik mnozyly sie przez size_pct, wiec API
    // podawalo 0,4589 przy 0,6996 policzonym z wierszy /paper/positions.
    ...pfFields({ grossWin: gw, grossLoss: gl,
      sizeWin: r.size_win, sizeLoss: r.size_loss }),
    avg_r: r.avg_r === null || r.avg_r === undefined ? null : Number(Number(r.avg_r).toFixed(4)),
    avg_hold_h: r.avg_hold_h === null || r.avg_hold_h === undefined
      ? null : Number(Number(r.avg_hold_h).toFixed(2)),
    total_rows: Number(r.n_all || 0),
    // Karta t_5e1d1455: `?track=pm_levels` to tor POMIAROWY — liczby powyzej
    // opisuja wtedy wylacznie lustro korekty PM, wiec odpowiedz mowi to jawnie
    // (konsument nie pomiesza ich z wynikiem portfela).
    track_notional_virtual: trackFilter === PM_LEVELS_TRACK,
    // Karta t_84b77d4f: `pnl_sum_pct` = EXECUTOR (paper_positions) dla wybranego
    // ?track= — NIE zawiera baz silnikow. Wynik systemu na wierzchu to
    // `live_track_pnl_pct` (auto + artem_reviewed, niezaleznie od filtra).
    pnl_sum_pct: pnlSum,
    fees_sum_pct: Number(Number(r.fees_sum_pct || 0).toFixed(4)),
    funding_sum_pct: Number(Number(r.funding_sum_pct || 0).toFixed(4)),
    // Karta t_2a92cb29: statystyki PER NOGA drabinki (L1/L2/L3).
    per_leg: paperLegStats(),
    // Karta t_8d2dfbce: liczniki bramki fillu (deadline + late fill).
    fill_gate: paperFillGateStats(),
    // Karta t_67696dd7: NOWE POLA (dowazone, stare niezmienione).
    // `by_setup` — rozklad wynikow per modul i per TF.
    // `alert_bez_zlecenia` — ile alertow nie doczekalo sie pozycji + powody.
    by_setup: bySetup,
    alert_bez_zlecenia: alertBezZlecenia,
    ...sysBlock,
    // Karta t_5e1d1455: `correction_value` — parowana wartosc korekty PM
    // (delta R na TYM SAMYM `obs_id`). Sekcja OSOBNA: `pm_levels` jest
    // pomiarem wirtualnym i NIE wchodzi do `pnl_sum_pct` ani do
    // `live_track_pnl_pct` powyżej.
    correction_value: correctionValue(),
  }
}

// ═══════════════ SCIEZKI PAPER TRADINGU (karta t_c718addd) ═══════════════
// Dwie sciezki na TYM SAMYM silniku i schemacie `paper_positions`:
//   'auto'            — baseline: executor otwiera sam (paper_open),
//   'artem_reviewed'  — post-only: propozycja czeka na przeglad PM
//                        (`paper_orders.pending_review`), a po zatwierdzeniu
//                        powstaje zlecenie limit czekajace na cene.
// Wszystko, co dotyczy sciezek, jest liczone z JEDNEGO miejsca
// (`COALESCE(track,'auto')`), zeby UI nie musialo znac schematu.
const PAPER_TRACKS = ['auto', 'artem_reviewed']
// A19 (07.12.2026): tor `agent` — agent LLM jako autor zlecenia (paper).
// Osobny tor STATYSTYCZNY: widoczny w `tracks[]` i jako filtr `?track=agent`.
// Swiadomie POZA `PAPER_TRACKS` — `live_track_pnl_pct` ("wynik systemu")
// zostaje auto + artem_reviewed, zeby baseline portela byl porownywalny.
// A19-AGENT-TRACK-VISIBILITY-2026-12-07
const PAPER_STATS_TRACKS = ['auto', 'artem_reviewed', 'agent']
// Portfel (nominal) toru `agent` — Artem 07.12.2026: 700 USD. Procenty
// sizingu sa liczone od tej bazy; kwoty w audycie pozycji (`context_json`).
const AGENT_TRACK = 'agent'
const AGENT_EQUITY_USD = 700
const PAPER_TRACK_LABEL = {
  auto: 'auto (baseline)',
  artem_reviewed: 'artem_reviewed (post-only)',
  agent: 'agent (LLM jako autor zlecenia, ' + AGENT_EQUITY_USD + ' USD)',
  // Karta t_5e1d1455: tor POMIAROWY, nie handlowy — pozycja lustro korekty PM.
  pm_levels: 'pm_levels (korekta PM, wirtualne)',
}
/* Karta t_758c3505 — KOLEJKA PRZEGLADU MA WLASNY ZEGAR (48 h od utworzenia).
 *
 * `expires_ts` w `paper_orders` to okno AKTYWACJI PLANU (plan_ts + 40 barow
 * TF): dla `1d` daje ~932-960 h, wiec kolejka przegladu zamieniala sie
 * w archiwum (54 wpisy, `counts.expired` = 0, najpozniejszy termin
 * 2027-01-10). Termin decyzji czlowieka to OSOBNY zegar:
 * `review_deadline_ts = created_ts + 48 h`, niezalezny od TF.
 * Egzekwuje go Python (`paper_review_expire`); Node tylko czyta i wystawia.
 */
const REVIEW_TTL_H = 48
const REVIEW_TTL_MS = REVIEW_TTL_H * 3600_000
const REVIEW_EXPIRED_TIMEOUT = 'review_timeout_48h'
const REVIEW_EXPIRED_PLAN_WINDOW = 'plan_window_expired'
// ---------------------------------------------------------------------------
// KARTA t_4c158a63 — KOLEJKA PRZESTAJE BYC BRAMKA I DRUGIM TOREM HANDLOWYM.
// Lustro decyzji z Pythona (`review_scope_reason` / `review_trade_enabled`):
// ten sam zakres liczy sie w obu jezykach, bo inaczej UI pokazywalby wiersze,
// ktore silnik i tak zarchiwizuje (albo odwrotnie).
// ---------------------------------------------------------------------------
const REVIEW_EXPIRED_OUT_OF_SCOPE = 'review_out_of_scope'
const REVIEW_ACTIVE_PLAN_STATES = ['WAIT', 'CZEKA']
const REVIEW_DEAD_PLAN_STATES = ['SUPERSEDED', 'NIEAKTUALNE']
// Tor 'artem_reviewed' NIE jest torem handlowym (decyzja PM 01.12.2026).
// Domyslnie OFF; `PAPER_REVIEW_TRADE=on` przywraca dawne zachowanie do pomiaru.
const REVIEW_TRADE_ENABLED = ['on', '1', 'true', 'yes']
  .includes(String(process.env.PAPER_REVIEW_TRADE || 'off').trim().toLowerCase())
const REVIEW_TRADE_OFF_REASON = 'tor artem_reviewed wylaczony: kolejka to lista'
  + ' setupow do korekty poziomow, bez handlu'
// Status wpisu, ktorego poziomy PM poprawil, a ktory NIE staje sie zleceniem
// (tor handlowy wylaczony). Trzyma audyt korekty i zdejmuje wiersz z kolejki.
const REVIEW_STATUS_CORRECTED = 'corrected'

// Kolumny dokladane migracja po obu stronach (Python: PAPER_ORDER_EXTRA_COLUMNS).
const PAPER_ORDER_EXTRA_COLUMNS = [['review_deadline_ts', 'INTEGER'],
  ['expired_reason', 'TEXT'], ['expired_ts', 'INTEGER']]

const PAPER_ORDER_STATUS = ['pending_review', 'approved', 'pending_fill',
  'filled', 'rejected', 'cancelled', 'expired', REVIEW_STATUS_CORRECTED]


/** Filtr `?track=` — dopuszcza tez tor pomiarowy `pm_levels` (t_5e1d1455). */
function normTrack(v) {
  const s = String(v || '').trim().toLowerCase()
  return (s === PM_LEVELS_TRACK || PAPER_STATS_TRACKS.includes(s)) ? s : null
}

function emptyTrack(track) {
  return {
    track, label: PAPER_TRACK_LABEL[track] || track,
    // Karta t_5e1d1455: `pm_levels` to pomiar wirtualny — flaga mowi
    // konsumentowi, ze te liczby NIE sa czescia wyniku portfela.
    notional_virtual: track === PM_LEVELS_TRACK,
    in_portfolio: track !== PM_LEVELS_TRACK,
    open: 0, closed: 0, total_rows: 0,
    win_rate: null, avg_r: null, avg_hold_h: null, ...pfFields({}),
    pnl_sum_pct: 0, fees_sum_pct: 0, funding_sum_pct: 0,
  }
}

/**
 * Statystyki per sciezka (auto vs artem_reviewed) — JEDNO `GROUP BY`.
 * `track` moze nie istniec na bazie sprzed migracji (ALTER TABLE robi Python
 * w `paper_init`): wtedy cala historia jest sciezka 'auto' i tak jest
 * etykietowana, zamiast zwracac puste liczby.
 */
function paperTrackBreakdown() {
  if (!paperTableExists()) {
    return { tracks: PAPER_STATS_TRACKS.map(emptyTrack), orders: {},
      review_queue_enabled: true, migration_pending: false }
  }
  const cols = paperPositionColumns()
  const hasTrack = cols.includes('track')
  const tcol = hasTrack ? "COALESCE(track,'auto')" : "'auto'"
  let rows = []
  try {
    rows = db().prepare(`
      SELECT ${tcol} track,
        COUNT(*) n_all,
        SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0 THEN 1 ELSE 0 END) n_win,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0
                 THEN pnl_pct ELSE 0 END) gross_win,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0
                 THEN -pnl_pct ELSE 0 END) gross_loss,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0
                 THEN pnl_pct * COALESCE(size_pct,0) ELSE 0 END) size_win,
        SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0
                 THEN -pnl_pct * COALESCE(size_pct,0) ELSE 0 END) size_loss,
        AVG(CASE WHEN closed_ts IS NOT NULL THEN r_multiple END) avg_r,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END) pnl_sum_pct,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(fees_pct,0) ELSE 0 END) fees_sum_pct,
        SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(funding_pct,0) ELSE 0 END) funding_sum_pct,
        AVG(CASE WHEN closed_ts IS NOT NULL
                 THEN (closed_ts - opened_ts)/3600000.0 END) avg_hold_h
      FROM paper_positions GROUP BY ${tcol}`).all()
  } catch (e) { rows = [] }
  const num = (v, d = 4) => (v === null || v === undefined
    ? null : Number(Number(v).toFixed(d)))
  const byTrack = {}
  for (const r of rows) {
    const track = String(r.track || 'auto')
    const nClosed = Number(r.n_closed || 0)
    const gw = Number(r.gross_win || 0)
    const gl = Number(r.gross_loss || 0)
    byTrack[track] = {
      track, label: PAPER_TRACK_LABEL[track] || track,
      // Karta t_5e1d1455: tor `pm_levels` jest pomiarem wirtualnym — flaga
      // przy kazdym wierszu, takze gdy ma zerowe liczniki.
      notional_virtual: track === PM_LEVELS_TRACK,
      in_portfolio: track !== PM_LEVELS_TRACK,
      open: Number(r.n_open || 0),
      closed: nClosed,
      total_rows: Number(r.n_all || 0),
      win_rate: nClosed
        ? Number((100 * Number(r.n_win || 0) / nClosed).toFixed(2)) : null,
      // Karta t_9f345730: ta sama podstawa PF co w paperStats (paperPf.js).
      ...pfFields({ grossWin: gw, grossLoss: gl,
        sizeWin: r.size_win, sizeLoss: r.size_loss }),
      avg_r: num(r.avg_r),
      avg_hold_h: num(r.avg_hold_h, 2),
      pnl_sum_pct: Number(Number(r.pnl_sum_pct || 0).toFixed(4)),
      // A19b: portfel nominal toru `agent` (Artem 07.12.2026: 700 USD).
      equity_start_usd: track === AGENT_TRACK ? AGENT_EQUITY_USD : null,
      fees_sum_pct: Number(Number(r.fees_sum_pct || 0).toFixed(4)),
      funding_sum_pct: Number(Number(r.funding_sum_pct || 0).toFixed(4)),
    }
  }
  // Sciezka bez wierszy MUSI byc widoczna jako zero — inaczej UI nie odroznia
  // „brak danych" od „sciezka nie istnieje". Karta t_5e1d1455: lista obejmuje
  // takze tor pomiarowy `pm_levels` (z flaga `notional_virtual`), bo Python w
  // `by_track` pokazuje wszystkie trzy — inaczej API i log mowilyby co innego.
  const tracks = PAPER_STATS_TRACKS.concat([PM_LEVELS_TRACK])
    .map(t => (byTrack[t] ? byTrack[t] : emptyTrack(t)))
  for (const k of Object.keys(byTrack)) {
    // A19: tor `agent` jest juz na liscie (PAPER_STATS_TRACKS) — bez tego
    // pushu wiersz agenta trafialby do `tracks[]` DWUKROTNIE.
    if (!tracks.some((x) => x.track === k)) tracks.push(byTrack[k])
  }
  // Kolejka przegladu (paper_orders) — ile propozycji czeka i jak sie koncza.
  const orders = {}
  try {
    for (const r of db().prepare(
      'SELECT status, COUNT(*) n FROM paper_orders GROUP BY status').all()) {
      orders[String(r.status)] = Number(r.n || 0)
    }
  } catch (e) { /* tabela jeszcze nie istnieje — kolejka pusta */ }
  return { tracks, orders, review_queue_enabled: true,
    migration_pending: !hasTrack }
}

// ═════════ pm_levels — PAROWANY POMIAR WARTOSCI KOREKTY PM (t_5e1d1455) ═════════
// Zrodlem definicji jest Python (`run_observations.paper_correction_stats`),
// bo tam powstaje lustro `track='pm_levels'` i tam licza sie te same liczby do
// logu. `/api/v1/paper/stats` serwuje jednak Node, wiec te same metryki MUSZA
// byc policzone tu z TEJ SAMEJ bazy — inaczej API i log mowia co innego.
// Parity pilnuje `backend/paperTracks_selftest.mjs` (S11: Node == Python na
// jednej bazie fixture'owej + przeliczenie reczne z wierszy).
//
// Model (decyzja PM 01.12.2026): PM NIE wybiera setupow, tylko koryguje
// geometrie. Lustro `pm_levels` ma ten sam `obs_id` co pozycja `auto`, wiec
// roznica wynikow pochodzi WYLACZNIE z poziomow, a nie z selekcji.
// `notional_virtual=1` => wiersz nie wchodzi do PnL portfela ani do budzetu
// ryzyka; `size_pct` jest nominalny (taki jak auto), zeby R i pnl_pct byly
// porownywalne.
const PM_LEVELS_TRACK = 'pm_levels'
const PM_LEVELS_TRACKS_ALL = PAPER_TRACKS.concat([PM_LEVELS_TRACK])
const CORRECTION_DEFINITION = 'parowana delta R(pm_levels) - R(auto) na tym samym '
  + 'obs_id; R per setup = srednia wazona size_pct'
const CORRECTION_WARNING = 'pm_levels = pomiar wirtualny (notional_virtual=1) — '
  + 'NIE wchodzi do PnL portfela ani do budzetu ryzyka'

/** Zaokraglenia 1:1 z Pythonem (`round(x, 4)` / `round(x, 2)`). */
const pmRound = (v, d) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? null : Number(Number(v).toFixed(d)))

function pmOverrideTableExists() {
  try {
    return !!db().prepare("SELECT name FROM sqlite_master WHERE type='table'" +
      " AND name='obs_level_overrides'").get()
  } catch (e) { return false }
}

/** Najnowsza korekta per `obs_id` (ORDER BY ts,id ASC + nadpisanie = ostatnia). */
function pmLatestOverrides() {
  const out = new Map()
  if (!pmOverrideTableExists()) return out
  let rows = []
  try {
    rows = db().prepare('SELECT * FROM obs_level_overrides ORDER BY ts ASC, id ASC').all()
  } catch (e) { return out }
  for (const r of rows) out.set(Number(r.obs_id), r)
  return out
}

const pmNum = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** SL po TEJ SAMEJ stronie co TP = geometria odwrocona (blad planu, nie korekta). */
function pmSlReversed(side, entry, sl) {
  const e = pmNum(entry)
  const s = pmNum(sl)
  if (e === null || s === null) return true
  return String(side).toUpperCase() === 'LONG' ? s >= e : s <= e
}

/** Z2 (ta sama regula co `_paper_geom_ok`): LONG `sl < entry < tp`, SHORT odwrotnie. */
function pmGeomOk(side, entry, sl, tp) {
  const e = pmNum(entry)
  const s = pmNum(sl)
  const t = pmNum(tp)
  if (e === null || s === null || t === null) return false
  return String(side).toUpperCase() === 'LONG'
    ? (s < e && e < t) : (s > e && e > t)
}

/** Poziomy z korekty + werdykt: `why` = null | 'invalid' | 'direction' | 'reversed'. */
function pmLevelsVerdict(side, ov) {
  side = String(side || '').toUpperCase()
  ov = ov || {}
  const entry = pmNum(ov.entry)
  const sl = pmNum(ov.sl)
  if (entry === null || sl === null) return { levels: null, why: 'invalid' }
  const tp1 = pmNum(ov.tp1)
  const tp2 = pmNum(ov.tp2)
  const tpRef = tp1 === null ? tp2 : tp1
  if (tpRef === null || (side !== 'LONG' && side !== 'SHORT')) {
    return { levels: null, why: 'invalid' }
  }
  const ovSide = String(ov.direction || side).toUpperCase()
  if ((ovSide === 'LONG' || ovSide === 'SHORT') && ovSide !== side) {
    return { levels: null, why: 'direction' }
  }
  if (pmSlReversed(side, entry, sl)) return { levels: null, why: 'reversed' }
  if (!pmGeomOk(side, entry, sl, tpRef)) return { levels: null, why: 'invalid' }
  return { levels: { entry, sl, tp1, tp2 }, why: null }
}

/** Wiersze `paper_positions` potrzebne do pomiaru (pusta lista = brak tabeli). */
function pmPositionRows() {
  if (!paperTableExists()) return []
  const cols = paperPositionColumns()
  if (!cols.includes('obs_id')) return []
  const tcol = cols.includes('track') ? "COALESCE(track,'auto')" : "'auto'"
  const extra = cols.includes('notional_virtual') ? 'notional_virtual' : 'NULL notional_virtual'
  try {
    return db().prepare(
      'SELECT id, obs_id, token, tf, side, entry, sl, tp1, tp2, size_pct,' +
      ' opened_ts, closed_ts, r_multiple, pnl_pct, fees_pct, funding_pct,' +
      ` risk_sl, ${extra}, ${tcol} track` +
      ' FROM paper_positions ORDER BY opened_ts ASC, id ASC').all()
  } catch (e) { return [] }
}

/** R per `obs_id` w jednej sciezce — srednia wazona `size_pct` (jak w Pythonie). */
function pmRByObs(rows, track) {
  const acc = new Map()
  for (const r of rows) {
    if (String(r.track || 'auto') !== track) continue
    if (r.closed_ts === null || r.closed_ts === undefined) continue
    if (r.r_multiple === null || r.r_multiple === undefined) continue
    const w = Number(r.size_pct || 0) || 1.0
    const a = acc.get(Number(r.obs_id)) || [0, 0]
    a[0] += Number(r.r_multiple) * w
    a[1] += w
    acc.set(Number(r.obs_id), a)
  }
  const out = new Map()
  for (const [k, v] of acc) out.set(k, v[1] ? v[0] / v[1] : null)
  return out
}

/** Srednia i 95 % CI (normalne 1.96*sd/sqrt(n)); n<2 => CI brak. */
function pmCi95(xs) {
  const n = xs.length
  if (!n) return [null, null]
  const mean = xs.reduce((a, b) => a + b, 0) / n
  if (n < 2) return [mean, null]
  const varr = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)
  const half = 1.96 * Math.sqrt(varr) / Math.sqrt(n)
  return [mean, [mean - half, mean + half]]
}

/**
 * `correction_value` — parowana wartosc korekty PM (sekcja OSOBNA od PnL).
 *
 * Liczniki:
 *   corrections   — ile setupow ma korekty (`obs_level_overrides`),
 *   pairs         — ile par `obs_id` ma domkniete R w OBU torach (baza metryki),
 *   pairs_open    — pary z otwartym lustrem (wynik jeszcze nieznany),
 *   corr_value_R  — srednia delta `R(pm) - R(auto)` + 95 % CI,
 *   corr_hit_rate — % par, w ktorych korekta poprawila wynik (>0),
 *   corr_direction— korekty zmieniajace strone (SL po entry) — blad planu,
 *   corr_idle     — skorygowane setupy BEZ pozycji auto („za pozno”),
 *   corr_unfilled — auto zamkniete, skorygowanego entry nigdy nie dotknieto,
 *   corr_pending  — lustro jeszcze nie powstalo, auto zyje,
 *   corr_invalid  — korekta niekompletna/niepoprawna geometrycznie,
 *   pm_levels_*   — wynik lustra (wirtualny: poza PnL portfela).
 */
function correctionValue() {
  const out = {
    track: PM_LEVELS_TRACK,
    label: 'pm_levels (korekta PM) — pomiar wirtualny',
    definition: CORRECTION_DEFINITION,
    notional_virtual: true,
    in_portfolio: false,
    corrections: 0, pairs: 0, pairs_open: 0,
    corr_value_R: null, corr_value_R_ci95: null,
    corr_hit_rate: null, corr_hits: 0,
    corr_direction: 0, corr_idle: 0, corr_unfilled: 0, corr_pending: 0,
    corr_invalid: 0,
    pm_levels_pnl_pct: 0, pm_levels_fees_pct: 0, pm_levels_funding_pct: 0,
    pm_levels_open: 0, pm_levels_closed: 0,
    warning: CORRECTION_WARNING,
  }
  const ovr = pmLatestOverrides()
  out.corrections = ovr.size
  const rows = pmPositionRows()
  const byObs = new Map()
  for (const r of rows) {
    const obsId = Number(r.obs_id)
    const tr = String(r.track || 'auto')
    if (!byObs.has(obsId)) byObs.set(obsId, new Map())
    const m = byObs.get(obsId)
    if (!m.has(tr)) m.set(tr, [])
    m.get(tr).push(r)
  }
  const isOpen = (p) => p.closed_ts === null || p.closed_ts === undefined
  for (const [obsId, ov] of ovr) {
    const m = byObs.get(obsId) || new Map()
    const auto = m.get('auto') || []
    const mirror = m.get(PM_LEVELS_TRACK) || []
    if (!auto.length) {
      // Korekta na setupie, ktorego auto NIE wzielo — miara „za pozno”.
      out.corr_idle += 1
      const v = pmLevelsVerdict(String(ov.direction || '').toUpperCase(), ov)
      if (v.why === 'reversed' || v.why === 'direction') out.corr_direction += 1
      else if (v.why) out.corr_invalid += 1
      continue
    }
    const v = pmLevelsVerdict(String(auto[0].side || '').toUpperCase(), ov)
    if (v.why === 'reversed' || v.why === 'direction') out.corr_direction += 1
    else if (v.why) out.corr_invalid += 1
    if (!mirror.length) {
      if (auto.some(isOpen)) out.corr_pending += 1
      else out.corr_unfilled += 1
    } else if (mirror.some(isOpen)) {
      out.pairs_open += 1
    }
  }
  const rAuto = pmRByObs(rows, 'auto')
  const rPm = pmRByObs(rows, PM_LEVELS_TRACK)
  const deltas = []
  for (const obsId of [...rAuto.keys()].sort((a, b) => a - b)) {
    if (!rPm.has(obsId)) continue
    const ra = rAuto.get(obsId)
    const rp = rPm.get(obsId)
    if (ra === null || rp === null) continue
    deltas.push(Number(rp) - Number(ra))
  }
  out.pairs = deltas.length
  out.corr_hits = deltas.filter(d => d > 0).length
  const [mean, ci] = pmCi95(deltas)
  out.corr_value_R = pmRound(mean, 4)
  out.corr_value_R_ci95 = ci === null ? null : [pmRound(ci[0], 4), pmRound(ci[1], 4)]
  out.corr_hit_rate = deltas.length
    ? pmRound(100 * out.corr_hits / deltas.length, 2) : null
  // Wynik lustra liczony OSOBNO — nigdy nie wchodzi do sum portfela.
  try {
    if (paperPositionColumns().includes('track')) {
      const agg = db().prepare(`
        SELECT COUNT(*) n_all,
          SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,
          SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,
          SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END) pnl,
          SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(fees_pct,0) ELSE 0 END) fees,
          SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(funding_pct,0) ELSE 0 END) fund
        FROM paper_positions WHERE COALESCE(track,'auto')=?`).get(PM_LEVELS_TRACK)
      if (agg) {
        out.pm_levels_open = Number(agg.n_open || 0)
        out.pm_levels_closed = Number(agg.n_closed || 0)
        out.pm_levels_pnl_pct = pmRound(Number(agg.pnl || 0), 4)
        out.pm_levels_fees_pct = pmRound(Number(agg.fees || 0), 4)
        out.pm_levels_funding_pct = pmRound(Number(agg.fund || 0), 4)
      }
    }
  } catch (e) { /* brak kolumny track / tabeli — sekcja zostaje z zerami */ }
  return out
}

/** DDL kolejki — ta sama definicja co observations/schema_paper.sql.
 *  Node tworzy ja idempotentnie, zeby `approve` dzialal takze przed
 *  najblizszym przebiegiem Pythona (kolejka jest pusta, nic nie otwiera). */
function ensurePaperOrdersTable(con) {
  con.exec(`CREATE TABLE IF NOT EXISTS paper_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    obs_id INTEGER NOT NULL,
    token TEXT NOT NULL, tf TEXT NOT NULL, side TEXT NOT NULL,
    track TEXT NOT NULL DEFAULT 'artem_reviewed',
    status TEXT NOT NULL DEFAULT 'pending_review',
    entry REAL, sl REAL, tp1 REAL, tp2 REAL, trigger REAL,
    plan_entry REAL, plan_sl REAL, plan_tp1 REAL, plan_tp2 REAL,
    rr REAL, score_q REAL, engine TEXT,
    reason TEXT,
    created_ts INTEGER NOT NULL,
    reviewed_ts INTEGER, reviewed_by TEXT, review_note TEXT,
    override_id INTEGER,
    expires_ts INTEGER,
    fill_scan_ts INTEGER,
    filled_ts INTEGER,
    position_id INTEGER,
    UNIQUE(obs_id)
  )`)
  con.exec('CREATE INDEX IF NOT EXISTS ix_porders_status ON paper_orders(status)')
  con.exec('CREATE INDEX IF NOT EXISTS ix_porders_token ON paper_orders(token, status)')
  // Karta t_758c3505: kolumny zegara kolejki. Python dokłada je migracja
  // w `_paper_migrate`, ale API musi je znac TAKZE przed najblizszym
  // przebiegiem Pythona — inaczej `?status=expired` nie ma czego pokazac,
  // a `counts.expired` nie ma z czego liczyc. Idempotentnie, jedna lista.
  try {
    const cols = new Set(con.prepare('PRAGMA table_info(paper_orders)').all()
      .map(c => c.name))
    for (const [name, ddl] of PAPER_ORDER_EXTRA_COLUMNS) {
      if (!cols.has(name)) con.exec(`ALTER TABLE paper_orders ADD COLUMN ${name} ${ddl}`)
    }
  } catch (e) {
    // brak uprawnien do DDL / rownolegly ALTER — reszta modulu dziala dalej
    console.error('[observations] migracja paper_orders:', e.message)
  }
}

function orderRow(r) {
  if (!r) return null
  const num = (v) => (v === null || v === undefined ? null : Number(v))
  return {
    id: Number(r.id),
    obs_id: Number(r.obs_id),
    token: r.token, tf: r.tf, side: r.side,
    track: r.track || 'artem_reviewed',
    status: r.status,
    entry: num(r.entry), sl: num(r.sl), tp1: num(r.tp1), tp2: num(r.tp2),
    trigger: num(r.trigger),
    plan: { entry: num(r.plan_entry), sl: num(r.plan_sl),
      tp1: num(r.plan_tp1), tp2: num(r.plan_tp2) },
    levels_corrected: ['entry', 'sl', 'tp1', 'tp2'].some(k =>
      r[k] != null && r['plan_' + k] != null && Number(r[k]) !== Number(r['plan_' + k])),
    rr: num(r.rr), score_q: num(r.score_q), engine: r.engine || null,
    reason: r.reason || null,
    created_ts: num(r.created_ts),
    created_iso: r.created_ts ? new Date(Number(r.created_ts)).toISOString() : null,
    age_min: r.created_ts ? Number(((Date.now() - Number(r.created_ts)) / 60000).toFixed(1)) : null,
    reviewed_ts: num(r.reviewed_ts), reviewed_by: r.reviewed_by || null,
    review_note: r.review_note || null,
    override_id: num(r.override_id),
    expires_ts: num(r.expires_ts),
    // Karta t_758c3505: zegar KOLEJKI przegladu i slad wygaszenia.
    // `review_left_h` < 0 = termin minal (UI: podswietlenie przy < 6 h
    // robi karta t_b6f8120c; tu tylko liczba, bez prezentacji).
    review_deadline_ts: num(r.review_deadline_ts),
    review_ttl_h: REVIEW_TTL_H,
    review_left_h: (r.status === 'pending_review' && r.review_deadline_ts != null)
      ? Number(((Number(r.review_deadline_ts) - Date.now()) / 3600_000).toFixed(2))
      : null,
    expired_reason: r.expired_reason || null,
    expired_ts: num(r.expired_ts),
    // `expired_at` = MOMENT wypadniecia z kolejki. Wiersze wygaszone przed
    // wdrozeniem zegara nie maja `expired_ts` — dla nich data wygasniecia
    // to termin, ktory minal (deadline kolejki albo okno planu), bo dokladnej
    // godziny wygaszenia nikt nie zapisal.
    expired_at: (r.status === 'expired')
      ? (num(r.expired_ts) != null ? num(r.expired_ts)
        : (num(r.review_deadline_ts) != null ? Math.max(num(r.review_deadline_ts),
          num(r.expires_ts) || 0) : num(r.expires_ts)))
      : null,
    expired_at_iso: (r.status === 'expired')
      ? new Date(num(r.expired_ts) != null ? num(r.expired_ts)
        : (num(r.review_deadline_ts) != null ? Math.max(num(r.review_deadline_ts),
          num(r.expires_ts) || 0) : num(r.expires_ts) || 0)).toISOString()
      : null,
    fill_scan_ts: num(r.fill_scan_ts),
    filled_ts: num(r.filled_ts),
    position_id: num(r.position_id),
  }
}

/** Kolejka przegladu + zlecenia sciezki 'artem_reviewed' (read-only). */
/* ==========================================================================
 * KARTA t_cf594ce5 — „WRACAM PO TYGODNIU I NIC NIE ZGINELO"
 *
 * Trzy warstwy obserwowalnosci kolejki przegladu (bez ruszania logiki
 * selekcji alertow i bez zmiany strategii):
 *
 *   1) ARCHIWUM POMINIETYCH — `status='expired'` NIE usuwa wiersza (tak
 *      zaprojektowal to Python w t_758c3505), wiec setup da sie ODTWORZYC:
 *      przywrocenie do kolejki jednym klikiem, ale TYLKO gdy setup ma
 *      jeszcze sens (nierozliczony, plan zyje, limit po wlasciwej stronie
 *      rynku, token nie zajety). Werdykt liczy `restoreVerdict()` — ta sama
 *      definicja „post-only" co skaner fillu (`postOnlyVerdict`).
 *   2) PODSUMOWANIE NIEOBECNOSCI — `paperAbsenceSummary()`: ile alertow
 *      powstalo od ostatniej wizyty, ile z nich bylo z TF 1w/1d/3h/4h,
 *      jak sie rozliczyly i TOP 10 (od najwyzszego TF) z wynikiem kazdego.
 *   3) KOSZT NIEOBECNOSCI — `missedCost()`: alerty rozliczone, ktorych
 *      NIKT nie wzial (auto ani reviewed) + suma R. To liczba, ktora
 *      pokazuje, ile przez brak przegladu przepadlo.
 *
 * ZRODLO PRAWDY O „WZIETYM" ALERCIE = `paper_positions.obs_id`
 * (pozycja wywodzi sie z obserwacji). Nie zgadujemy po tokenie.
 * ========================================================================== */
const REVIEW_ARCHIVE_HOURS = 168          // domyslne okno archiwum (7 dni)
const REVIEW_ARCHIVE_STATUSES = ['expired']
// Statusy kolejki, ktore po przekroczeniu terminu decyzji licza sie jako
// POMINIETE. `pending_review` = czeka na PM (to jest ten wiersz, ktory po
// tygodniu nieobecnosci znika z oczu).
const STALE_QUEUE_STATUSES = ['pending_review']
const NO_ABSENCE_H = 24                   // prog „wrociles po przerwie"
// TF, ktore Artem wskazal jako swoje (karta t_cf594ce5 §2/§3) — kolejnosc
// w TOP i licznik `alerts.high_tf` ida po tej liscie.
const HIGH_TF = ['1w', '1d', '4h', '3h']
const TF_RANK = {
  '1w': 7, '1d': 6, '12h': 5.5, '8h': 5, '4h': 4, '3h': 3,
  '2h': 2, '1h': 1, '30m': 0.5, '15m': 0.2,
}
const MISSED_GROUPS = ['tp', 'sl', 'invalidacja', 'wygasla_ttl',
  'nierozstrzygnieta', 'plan_uniewazniony']

function tfRank(tf) {
  const k = String(tf || '').trim().toLowerCase()
  return TF_RANK[k] != null ? TF_RANK[k] : 0
}

function isHighTf(tf) {
  return HIGH_TF.includes(String(tf || '').trim().toLowerCase())
}

/** kolumny `paper_orders` — migracje ida z dwoch stron (Python + Node) */
function orderColumns(con) {
  try {
    return new Set(con.prepare('PRAGMA table_info(paper_orders)').all()
      .map(c => c.name))
  } catch (e) { return new Set() }
}

/** kolumny `observations` — `outcome_r` jest w schemacie od poczatku, ale
 *  testowe bazy fixture'ow bywaja minimalne; brak kolumny = NULL, nie wybuch. */
function obsColumns(con) {
  try {
    return new Set(con.prepare('PRAGMA table_info(observations)').all()
      .map(c => c.name))
  } catch (e) { return new Set() }
}

function obsOutcomeRSelect(con) {
  return obsColumns(con).has('outcome_r') ? 'outcome_r' : 'NULL AS outcome_r'
}

/**
 * Kiedy wpis WYPADL z kolejki. `review_deadline_ts` = termin decyzji PM
 * (created+48 h), `expires_ts` = okno planu. Wiersz wygasl z powodu tego,
 * ktory minal — bierzemy POZNIEJSZY z nich (bez kolumny: po prostu max z
 * tego, co jest). Jedno wyrazenie dla listy i licznikow, zeby filtr okna
 * i `counts` nie rozjezdzaly sie.
 */
function orderLeftQueueExpr(cols) {
  return cols.has('review_deadline_ts')
    ? 'MAX(COALESCE(review_deadline_ts,0), COALESCE(expires_ts,0), created_ts)'
    : 'MAX(COALESCE(expires_ts,0), created_ts)'
}

/**
 * Termin decyzji PM dla wpisu kolejki: `review_deadline_ts`, a gdy kolumny
 * jeszcze nie ma — `created_ts + 48 h` (ta sama definicja, ktora liczy Python).
 * Bez tego nie da sie powiedziec, ze wiersz „przekroczyl termin", a na PROD
 * kolumny nie ma dopoki nie przejdzie migracja.
 */
function queueDeadlineTs(row, cols) {
  const explicit = cols && cols.has('review_deadline_ts')
    ? num(row && row.review_deadline_ts) : null
  if (explicit != null) return explicit
  const created = num(row && row.created_ts)
  return created != null ? created + REVIEW_TTL_MS : null
}

/** Wpis kolejki, ktory PRZEKROCZYL termin decyzji, a wciaz wisi. */
function isStaleQueueRow(row, now, cols) {
  if (!row) return false
  if (!STALE_QUEUE_STATUSES.includes(String(row.status))) return false
  const dl = queueDeadlineTs(row, cols)
  return dl != null && Number(now) > dl
}

/** R planu z kontekstu obserwacji (fallback, gdy `outcome_r` pusty) */
function ctxRrEntry(ctx) {
  const c = ctx || {}
  const rr = num(c.rr_entry)
  if (rr != null && rr > 0) return rr
  const plan = (c.plan && typeof c.plan === 'object') ? c.plan : {}
  const entry = num(plan.entry) != null ? num(plan.entry)
    : (num(c.entry_limit) != null ? num(c.entry_limit) : num(c.entry_trigger))
  const sl = num(plan.sl) != null ? num(plan.sl) : num(c.sl)
  const targets = Array.isArray(c.targets) ? c.targets : []
  const tp1 = num(targets[0] && targets[0].price) != null
    ? num(targets[0].price) : num(plan.tp1)
  if (entry == null || sl == null || tp1 == null) return null
  const risk = Math.abs(entry - sl)
  if (!(risk > 0)) return null
  return Math.abs(tp1 - entry) / risk
}

/**
 * Wynik alertu w R. Kolejnosc: zmierzone `outcome_r` (Python liczy je przy
 * rozliczeniu) -> geometria planu z kontekstu -> `-1` dla SL. `null` = brak
 * podstawy do liczby (nie udajemy zera, tylko brak).
 */
function obsOutcomeR(row) {
  const measured = num(row && row.outcome_r)
  if (measured != null) return measured
  const outcome = String((row && row.outcome) || '').trim()
  if (!outcome) return null
  if (outcome === 'sl') return -1
  if (outcome === 'invalidacja' || outcome === 'plan_uniewazniony') return 0
  const rr = ctxRrEntry(parseCtx(row && row.context_json))
  if (outcome === 'tp') return rr
  return null
}

/** mapa obs_id -> Set(track) dla pozycji paper (jedno zapytanie, bez N+1) */
function paperTracksByObs(con, obsIds) {
  const map = {}
  const ids = [...new Set((obsIds || []).map(Number).filter(Number.isFinite))]
  if (!ids.length) return map
  const list = ids.map(() => '?').join(',')
  try {
    for (const p of con.prepare(
      `SELECT obs_id, COALESCE(track,'auto') track FROM paper_positions
        WHERE obs_id IN (${list})`).all(...ids)) {
      const k = Number(p.obs_id)
      if (!map[k]) map[k] = new Set()
      map[k].add(String(p.track))
    }
  } catch (e) { /* brak tabeli pozycji = nikt nic nie wzial */ }
  return map
}

/**
 * KOSZT NIEOBECNOSCI — alerty rozliczone, ktorych nikt nie wzial.
 *
 * `auto` = brak pozycji na sciezce automatycznej (to jest liczba z karty:
 * 9 TP / +12,5 R), `any` = brak pozycji na ZADNEJ sciezce (setup przepadl
 * bez wzgledu na powod). Grupy po wyniku + przekroj po TF, zeby dalo sie
 * odpowiedziec na pytanie „ktore TF trace najbardziej".
 */
function missedCost(con, since, now) {
  const rows = con.prepare(
    'SELECT id, ts, token, tf, direction, score_q, outcome,'
    + ' ' + obsOutcomeRSelect(con) + ', context_json'
    + "   FROM observations WHERE kind='alert' AND ts>=? AND ts<=?"
    + ' ORDER BY ts ASC').all(Number(since), Number(now))
  const posMap = paperTracksByObs(con, rows.map(r => r.id))
  const blank = () => ({ n: 0, sum_r: 0, by_outcome: {}, by_tf: {} })
  const acc = { auto: blank(), any: blank() }
  const add = (bucket, row, r, outcome) => {
    bucket.n += 1
    bucket.sum_r = Number((bucket.sum_r + r).toFixed(4))
    const g = MISSED_GROUPS.includes(outcome) ? outcome : 'inne'
    const o = bucket.by_outcome[g] || (bucket.by_outcome[g] = { n: 0, sum_r: 0 })
    o.n += 1
    o.sum_r = Number((o.sum_r + r).toFixed(4))
    const tf = String(row.tf || '?')
    const t = bucket.by_tf[tf] || (bucket.by_tf[tf] = {
      n: 0, sum_r: 0, tp: 0, sl: 0, high_tf: isHighTf(tf),
    })
    t.n += 1
    t.sum_r = Number((t.sum_r + r).toFixed(4))
    if (outcome === 'tp') t.tp += 1
    if (outcome === 'sl') t.sl += 1
  }
  for (const row of rows) {
    const outcome = String(row.outcome || '').trim()
    if (!outcome) continue                       // nierozliczony = jeszcze nie strata
    const tracks = posMap[Number(row.id)] || new Set()
    const r = Number(obsOutcomeR(row) || 0)
    if (!tracks.has('auto')) add(acc.auto, row, r, outcome)
    if (!tracks.size) add(acc.any, row, r, outcome)
  }
  return {
    window: { since: Number(since), until: Number(now) },
    resolved_alerts: rows.filter(r => r.outcome).length,
    alerts_total: rows.length,
    auto: acc.auto,
    any: acc.any,
    note: '„auto" = alert rozliczony bez pozycji na sciezce automatycznej'
      + ' (koszt niewidocznosci); „any" = bez pozycji na zadnej sciezce.',
  }
}

/**
 * WERDYKT ODTWORZENIA wpisu z archiwum (jeden klik „Przywroc").
 * Setup wraca do kolejki tylko wtedy, gdy nadal ma sens rynkowy:
 *   * wiersz jest `expired` (nie ruszamy filled/rejected/cancelled),
 *   * obserwacja istnieje i NIE jest rozliczona (inaczej mierzylibysmy
 *     setup po fakcie),
 *   * plan nie jest SUPERSEDED i okno planu jeszcze trwa,
 *   * limit stoi po WLASCIWEJ stronie rynku (post-only, nie taker),
 *   * token nie ma juz aktywnego wpisu w kolejce ani otwartej pozycji
 *     sciezki `artem_reviewed` (dedupe jak w `paper_review_sync`).
 * Zwraca {ok, code, reason, price, distance_pct, post_only}.
 */
function restoreVerdict(con, row, nowMs) {
  const now = Number(nowMs) || Date.now()
  const out = {
    ok: false, code: null, reason: null, price: null, distance_pct: null,
    post_only: null, outcome: null, plan_state: null,
  }
  if (!row) { out.code = 'brak_zlecenia'; out.reason = 'brak wiersza kolejki'; return out }
  // Wpis w archiwum = `expired` ALBO wiersz kolejki po terminie decyzji
  // (`pending_review` + 48 h za nami). Drugi przypadek to dokladnie ten setup,
  // ktory po tygodniu nieobecnosci wisi nieruchomo — „przywrocenie" znaczy
  // wtedy odswiezenie terminu, nie zmiane statusu.
  const cols0 = orderColumns(con)
  const stale = isStaleQueueRow(row, now, cols0)
  if (String(row.status) !== 'expired' && !stale) {
    out.code = 'nie_w_archiwum'
    out.reason = `zlecenie w stanie ${row.status} i termin decyzji nie minal`
      + " — archiwum obejmuje 'expired' oraz wpisy kolejki po 48 h"
    return out
  }
  out.stale = stale
  let obs = null
  try {
    obs = con.prepare('SELECT id, ts, token, tf, direction, outcome, context_json'
      + ' FROM observations WHERE id=?').get(Number(row.obs_id))
  } catch (e) { obs = null }
  if (!obs) {
    out.code = 'brak_obserwacji'
    out.reason = 'obserwacja zrodlowa nie istnieje — nie ma czego przywracac'
    return out
  }
  out.outcome = obs.outcome || null
  const ctx = parseCtx(obs.context_json)
  out.plan_state = ctx.plan_state || null
  if (out.outcome) {
    out.code = 'setup_rozliczony'
    out.reason = `setup juz sie rozliczyl (${out.outcome}) — przywrocenie`
      + ' mierzyloby wynik po fakcie'
    return out
  }
  if (String(out.plan_state || '').toUpperCase() === 'SUPERSEDED') {
    out.code = 'plan_superseded'
    out.reason = 'plan zastapiony nowsza obserwacja — poziom jest nieaktualny'
    return out
  }
  const expires = num(row.expires_ts)
  if (expires != null && now > expires) {
    out.code = 'plan_window_expired'
    out.reason = 'okno planu minelo — poziom planu jest historyczny,'
      + ' limit bylby takerem'
    return out
  }
  const busy = con.prepare(
    "SELECT id, status FROM paper_orders WHERE token=?"
    + " AND status IN ('pending_review','approved','pending_fill') AND id<>?"
  ).get(String(row.token), Number(row.id))
  if (busy) {
    out.code = 'token_juz_w_kolejce'
    out.reason = `token ma juz aktywny wpis #${busy.id} (${busy.status})`
    return out
  }
  let openPos = null
  try {
    openPos = con.prepare(
      "SELECT id FROM paper_positions WHERE token=? AND closed_ts IS NULL"
      + " AND COALESCE(track,'auto')='artem_reviewed'").get(String(row.token))
  } catch (e) { openPos = null }
  if (openPos) {
    out.code = 'token_juz_otwarty'
    out.reason = `pozycja artem_reviewed #${openPos.id} jest otwarta na tym tokenie`
    return out
  }
  // Karta t_4c158a63 §1/§2: ten sam setup na torze `auto` = nie ma czego
  // przywracac do kolejki (kolejka nie jest drugim torem handlowym).
  const openAuto = openPositionOn(con, String(row.token), 'auto')
  if (openAuto) {
    out.code = 'token_juz_otwarty_auto'
    out.reason = `pozycja auto #${openAuto.id} jest otwarta na tym tokenie —`
      + ' setup jest juz na rynku, kolejka to lista do korekty'
    return out
  }
  const pv = postOnlyVerdict({
    token: row.token, tf: row.tf, direction: row.side,
    entry: row.entry, now,
  })
  out.post_only = { known: pv.known, taker: pv.taker, price: pv.price,
    bar_ts: pv.bar_ts, reason: pv.reason, message: pv.message }
  out.price = pv.price
  if (pv.known && pv.price) {
    out.distance_pct = Number(((Math.abs(Number(row.entry) - pv.price)
      / pv.price) * 100).toFixed(3))
  }
  if (pv.known && pv.taker) {
    out.code = 'post_only_cross'
    out.reason = pv.message
      || 'limit po zlej stronie rynku — wejscie byloby takerem'
    return out
  }
  out.ok = true
  out.code = 'ok'
  out.reason = pv.known
    ? 'setup nadal aktualny: plan zyje, limit po stronie makera'
    : 'setup nadal aktualny: plan zyje (brak swiec do werdyktu post-only)'
  return out
}

/**
 * ARCHIWUM POMINIETYCH („Pominięte (48 h)").
 * Lista wpisow, ktore wypadly z kolejki + werdykt odtworzenia per wiersz,
 * zeby UI mialo JEDNO zrodlo decyzji (nie liczy nic sam).
 */
function paperArchive(q) {
  const con = db()
  ensurePaperOrdersTable(con)
  const query = q || {}
  const now = Date.now()
  const hours = Math.min(Math.max(Number(query.hours) || REVIEW_ARCHIVE_HOURS, 1), 24 * 90)
  const since = now - hours * 3600_000
  const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 500)
  const statuses = String(query.status || '').trim()
    ? String(query.status).split(',').map(s => s.trim()).filter(Boolean)
    : REVIEW_ARCHIVE_STATUSES.slice()
  const cols = orderColumns(con)
  const expr = orderLeftQueueExpr(cols)
  const list = statuses.map(() => '?').join(',')
  // Okno „pominięte" obejmuje DWA przypadki (ten sam sens dla PM):
  //   1) `status='expired'` — Python domknal TTL i zostawil wiersz jako slad,
  //   2) wiersz kolejki, ktory PRZEKROCZYL termin decyzji i wciaz wisi
  //      (`pending_review` + created/deadline + 48 h < teraz). Na PROD TTL
  //      jeszcze nie domyka wierszy, wiec bez (2) archiwum bylo by PUSTE,
  //      a kolejka rosla by w ciszy — dokladnie problem z karty.
  const staleExpr = cols.has('review_deadline_ts')
    ? `(status='pending_review' AND MAX(COALESCE(review_deadline_ts,0),`
      + ' created_ts + ' + REVIEW_TTL_MS + ') < ?)'
    : `(status='pending_review' AND created_ts + ${REVIEW_TTL_MS} < ?)`
  let rows = []
  try {
    rows = con.prepare(
      `SELECT * FROM paper_orders WHERE (status IN (${list}) OR ${staleExpr})`
      + ` AND ${expr} >= ? ORDER BY ${expr} DESC, id DESC LIMIT ?`
    ).all(...statuses, now, since, limit).map(orderRow)
  } catch (e) { rows = [] }
  const cols2 = cols
  const obsMap = {}
  const ids = [...new Set(rows.map(o => o.obs_id))].filter(Number.isFinite)
  if (ids.length) {
    const idList = ids.map(() => '?').join(',')
    try {
      for (const r of con.prepare(
        'SELECT id, ts, token, tf, direction, outcome,'
        + ' ' + obsOutcomeRSelect(con) + ', score_q,'
        + ' context_json FROM observations WHERE id IN (' + idList + ')').all(...ids)) {
        const ctx = parseCtx(r.context_json)
        obsMap[Number(r.id)] = {
          id: Number(r.id), ts: Number(r.ts), token: r.token, tf: r.tf,
          direction: r.direction, outcome: r.outcome || null,
          outcome_r: num(r.outcome_r), score_q: num(r.score_q),
          score_final: num(ctx.score_final), plan_state: ctx.plan_state || null,
          engine: ctx.engine || null,
        }
      }
    } catch (e) { /* brak obserwacji */ }
  }
  const items = rows.map(o => {
    const row = con.prepare('SELECT * FROM paper_orders WHERE id=?').get(Number(o.id))
    const verdict = restoreVerdict(con, row, now)
    const stale = isStaleQueueRow(row, now, cols2)
    return {
      ...o,
      // Czy wiersz WISI w kolejce po terminie (jeszcze nie domkniety przez TTL),
      // czy juz jest `expired`. UI mowi to wprost, zeby nie bylo watpliwosci,
      // ze to ten sam setup — tylko w innym stanie.
      stale,
      archive_kind: String(o.status) === 'expired' ? 'expired' : (stale ? 'stale' : 'queue'),
      status_label: String(o.status) === 'expired' ? 'wygasł (expired)'
        : (stale ? 'czeka > 48 h' : String(o.status)),
      obs: obsMap[o.obs_id] || null,
      left_queue_ts: (cols2.has('review_deadline_ts')
        ? Math.max(Number(o.review_deadline_ts || 0), Number(o.expires_ts || 0),
          Number(o.created_ts || 0))
        : Math.max(Number(o.expires_ts || 0), Number(o.created_ts || 0))) || null,
      expired_ago_h: null,
      restore: verdict,
    }
  })
  for (const it of items) {
    if (it.left_queue_ts) {
      it.expired_ago_h = Number(((now - it.left_queue_ts) / 3600_000).toFixed(1))
    }
  }
  const blocked = {}
  for (const it of items) {
    if (it.restore.ok) continue
    blocked[it.restore.code] = (blocked[it.restore.code] || 0) + 1
  }
  const counts = {}
  for (const st of PAPER_ORDER_STATUS) counts[st] = 0
  try {
    for (const r of con.prepare(
      'SELECT status, COUNT(*) n FROM paper_orders GROUP BY status').all()) {
      counts[String(r.status)] = Number(r.n || 0)
    }
  } catch (e) { /* puste */ }
  return {
    schema_version: '1.0',
    track: 'artem_reviewed',
    window_hours: hours,
    since, now,
    statuses,
    counts,
    in_window: items.length,
    restorable: items.filter(it => it.restore.ok).length,
    blocked,
    orders: items,
    missed: missedCost(con, since, now),
    note: 'expired nie usuwa wiersza — setup da sie przywrocic do kolejki,'
      + ' jesli plan zyje, cena jest w zasiegu, a token nie jest zajety.'
      + ' Koszt nieobecnosci (missed) liczy alerty rozliczone bez pozycji.',
  }
}

/**
 * PODSUMOWANIE NIEOBECNOSCI („co sie stalo od ostatniej wizyty").
 * `since` podaje UI (localStorage `hl:lastSeenTs`); brak -> okno `days`.
 * Nie zapisujemy stanu wizyty na serwerze — jeden Artem, jedna przegladarka,
 * a serwer nie ma po co znac jego kalendarza. Dzieki temu endpoint jest
 * czysto read-only.
 */
function paperAbsenceSummary(q) {
  const con = db()
  ensurePaperOrdersTable(con)
  const query = q || {}
  const now = Date.now()
  const days = Math.min(Math.max(Number(query.days) || 7, 0.25), 90)
  let since = Number(query.since)
  if (!Number.isFinite(since) || since <= 0) since = now - days * 24 * 3600_000
  since = Math.max(Math.min(Math.trunc(since), now), now - 90 * 24 * 3600_000)
  const gapH = Number(((now - since) / 3600_000).toFixed(1))
  const limit = Math.min(Math.max(Number(query.limit) || 10, 1), 50)
  let rows = []
  try {
    rows = con.prepare(
      'SELECT id, ts, token, tf, direction, score_q, outcome,'
      + ' ' + obsOutcomeRSelect(con) + ', context_json FROM observations'
      + " WHERE kind='alert' AND ts>=? AND ts<=? ORDER BY ts ASC").all(since, now)
  } catch (e) { rows = [] }
  const posMap = paperTracksByObs(con, rows.map(r => r.id))
  const byTf = {}
  const byOutcome = {}
  let highTf = 0
  let resolved = 0
  const items = rows.map(r => {
    const ctx = parseCtx(r.context_json)
    const tf = String(r.tf || '?')
    const outcome = r.outcome || null
    const tracks = [...(posMap[Number(r.id)] || new Set())]
    byTf[tf] = (byTf[tf] || 0) + 1
    if (isHighTf(tf)) highTf += 1
    const ok = outcome || 'nierozliczony'
    byOutcome[ok] = (byOutcome[ok] || 0) + 1
    if (outcome) resolved += 1
    return {
      id: Number(r.id), ts: Number(r.ts), token: r.token, tf,
      side: r.direction || null,
      score_q: num(r.score_q),
      score_final: num(ctx.score_final),
      engine: ctx.engine || null,
      plan_state: ctx.plan_state || null,
      outcome, r: obsOutcomeR(r),
      taken_tracks: tracks,
      taken: tracks.length > 0,
      high_tf: isHighTf(tf),
    }
  })
  // TOP: od najwyzszego TF (1w -> 15m), potem ocena, potem najswiezszy
  const top = items.slice().sort((a, b) => (
    (tfRank(b.tf) - tfRank(a.tf))
    || ((Number(b.score_final ?? b.score_q ?? 0)) - Number(a.score_final ?? a.score_q ?? 0))
    || (b.ts - a.ts)
  )).slice(0, limit)
  const counts = {}
  for (const st of PAPER_ORDER_STATUS) counts[st] = 0
  try {
    for (const r of con.prepare(
      'SELECT status, COUNT(*) n FROM paper_orders GROUP BY status').all()) {
      counts[String(r.status)] = Number(r.n || 0)
    }
  } catch (e) { /* puste */ }
  const cols = orderColumns(con)
  const expr = orderLeftQueueExpr(cols)
  let expiredInWindow = 0
  try {
    expiredInWindow = Number(con.prepare(
      `SELECT COUNT(*) n FROM paper_orders WHERE status='expired' AND ${expr} >= ?`
    ).get(since).n || 0)
  } catch (e) { expiredInWindow = 0 }
  return {
    schema_version: '1.0',
    since, now,
    gap_hours: gapH,
    gap_days: Number((gapH / 24).toFixed(2)),
    threshold_hours: NO_ABSENCE_H,
    return_after_break: gapH > NO_ABSENCE_H,
    alerts: {
      total: items.length,
      high_tf: highTf,
      high_tf_list: HIGH_TF.slice(),
      resolved,
      by_tf: byTf,
      by_outcome: byOutcome,
    },
    missed: missedCost(con, since, now),
    top,
    top_limit: limit,
    orders: {
      counts,
      pending_review_now: counts.pending_review || 0,
      expired_in_window: expiredInWindow,
    },
    note: 'alerts = kind=alert wygenerowane w oknie; top = od najwyzszego TF;'
      + ' missed = koszt nieobecnosci (rozliczone bez pozycji).',
  }
}


/**
 * ZAKRES KOLEJKI KOREKTY (karta t_4c158a63 §1/§3) — lustro `review_scope_reason`
 * z `run_observations.py`. `null` = wiersz nalezy do kolejki (da sie poprawic),
 * string = zdanie z powodem, dla ktorego wiersz jest POZA kolejka.
 *
 * Ta sama kolejnosc co w Pythonie: najpierw setup (rozliczony / plan martwy),
 * potem zajetosc tokenu. `autoTokens` to zbiór tokenow z OTWARTA pozycja toru
 * `auto` — jesli token tam jest, setup jest juz na rynku i kolejka nie ma czego
 * proponowac (to byl dublet: 27 z 54 wierszy mialo juz pozycje auto).
 */
function reviewScopeReason(order, obs, autoTokens, reviewTokens, now, plan) {
  const o = order || {}
  const ob = obs || {}
  if (ob.outcome) return `setup rozliczony (outcome=${ob.outcome})`
  const pstate = String(ob.plan_state || '').trim().toUpperCase()
  const pplan = String((plan && plan.state) || '').trim().toUpperCase()
  if (REVIEW_DEAD_PLAN_STATES.includes(pstate)) {
    return `plan nieaktualny (plan_state=${pstate})`
  }
  if (pplan && !REVIEW_ACTIVE_PLAN_STATES.includes(pplan)) {
    return `plan nieaktywny (state=${pplan})`
  }
  if (!pplan && pstate && !REVIEW_ACTIVE_PLAN_STATES.includes(pstate)) {
    return `plan nieaktywny (plan_state=${pstate})`
  }
  const expires = num(o.expires_ts)
  if (expires != null && Number(now) > expires) return 'okno planu minelo'
  const token = String(o.token || '')
  if (autoTokens && autoTokens.has(token)) return 'token ma otwarta pozycje auto'
  if (reviewTokens && reviewTokens.has(token)) {
    return 'token juz otwarty (artem_reviewed)'
  }
  return null
}

/** Tokeny z OTWARTA pozycja per tor — jedno zapytanie, zero N+1. */
function openPositionTokens(con) {
  const out = { auto: new Set(), artem_reviewed: new Set() }
  try {
    for (const r of con.prepare(
      'SELECT token, COALESCE(track,\'auto\') track FROM paper_positions'
      + ' WHERE closed_ts IS NULL').all()) {
      const t = String(r.track)
      if (out[t]) out[t].add(String(r.token))
    }
  } catch (e) { /* brak tabeli pozycji */ }
  return out
}

/** Otwarta pozycja danego toru na tokenie (albo null) — hard-guard §2. */
function openPositionOn(con, token, track) {
  const tok = String(token || '')
  if (!tok) return null
  try {
    return con.prepare(
      "SELECT id, token FROM paper_positions WHERE token=? AND closed_ts IS NULL"
      + " AND COALESCE(track,'auto')=?").get(tok, String(track || 'auto')) || null
  } catch (e) { return null }
}

function paperReviewList(q) {
  const con = db()
  ensurePaperOrdersTable(con)
  const status = String(q.status || 'all').toLowerCase()
  const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500)
  const where = (status && status !== 'all') ? 'WHERE status=?' : ''
  const params = (status && status !== 'all') ? [status, limit] : [limit]
  const rows = con.prepare(
    `SELECT * FROM paper_orders ${where} ORDER BY created_ts DESC, id DESC LIMIT ?`
  ).all(...params)
  const orders = rows.map(orderRow)
  // Kontekst obserwacji (silnik, plan_state, score) — JEDNO zapytanie, bez N+1.
  const ids = [...new Set(orders.map(o => o.obs_id))].filter(Number.isFinite)
  const obsMap = {}
  const ovrMap = {}
  if (ids.length) {
    const list = ids.map(() => '?').join(',')
    for (const r of con.prepare(
      `SELECT id, ts, token, tf, direction, score_q, context_json, outcome
         FROM observations WHERE id IN (${list})`).all(...ids)) {
      const ctx = parseCtx(r.context_json)
      obsMap[Number(r.id)] = {
        id: Number(r.id), ts: Number(r.ts), token: r.token, tf: r.tf,
        direction: r.direction, outcome: r.outcome || null,
        score_q: num(r.score_q),
        score_final: ctx.score_final !== undefined ? ctx.score_final : null,
        plan_state: ctx.plan_state || null,
        // `plan` potrzebny do zakresu kolejki (karta t_4c158a63): `plan.state`
        // jest kanoniczny, `plan_state` to jego lustro.
        plan: (ctx.plan && typeof ctx.plan === 'object') ? ctx.plan : null,
        engine: ctx.engine || null,
        tier: ctx.tier || null,
        // karta t_75f566f6: sanity geometrii TP/SL (ostrzezenia + etykieta)
        geom_warnings: Array.isArray(ctx.geom_warnings) ? ctx.geom_warnings : [],
        geom_label: ctx.geom_label || null,
        geom_trigger_side_invalid: !!ctx.geom_trigger_side_invalid,
      }
    }
    try { Object.assign(ovrMap, overridesByIds(con, ids)) } catch (e) { /* brak tabeli */ }
  }
  const counts = {}
  for (const st of PAPER_ORDER_STATUS) counts[st] = 0
  try {
    for (const r of con.prepare(
      'SELECT status, COUNT(*) n FROM paper_orders GROUP BY status').all()) {
      counts[String(r.status)] = Number(r.n || 0)
    }
  } catch (e) { /* pusta kolejka */ }
  // ── ZAKRES KOLEJKI KOREKTY (karta t_4c158a63) ────────────────────────────
  // Kolejka pokazuje TYLKO wiersze, ktore da sie jeszcze poprawic. Wiersze
  // poza zakresem (setup rozliczony, plan martwy, token zajety torem auto) sa
  // tu oznaczone powodem i — w widoku kolejki — NIE sa zwracane. Silnik
  // (Python `paper_review_expire`) archiwizuje je w nastepnym przebiegu; API
  // nie zostawia ich na ekranie ani minuty dluzej.
  const nowMs = Date.now()
  const openTok = openPositionTokens(con)
  const scoped = orders.map(o => {
    const ob = obsMap[o.obs_id] || null
    const scope = reviewScopeReason(o, ob, openTok.auto, openTok.artem_reviewed,
      nowMs, (ob && ob.plan) || null)
    return {
      ...o,
      obs: ob,
      override: ovrMap[o.obs_id] || null,
      // `in_scope=false` + `scope_reason` = wiersz wypada z kolejki (da sie
      // odtworzyc w archiwum „Pominiete", ale nie ma czego poprawiac).
      in_scope: scope == null,
      scope_reason: scope,
      // Poziomy EFEKTYWNE dla przegladu: najpierw korekta PM z wykresu
      // (jesli jest nowsza niz wpis w kolejce), potem zatwierdzone w zleceniu,
      // na koncu plan silnika. UI pokazuje wszystkie trzy zrodla osobno.
      review_levels: {
        entry: (ovrMap[o.obs_id] && ovrMap[o.obs_id].entry != null)
          ? ovrMap[o.obs_id].entry : (o.entry != null ? o.entry : o.plan.entry),
        sl: (ovrMap[o.obs_id] && ovrMap[o.obs_id].sl != null)
          ? ovrMap[o.obs_id].sl : (o.sl != null ? o.sl : o.plan.sl),
        tp1: (ovrMap[o.obs_id] && ovrMap[o.obs_id].tp1 != null)
          ? ovrMap[o.obs_id].tp1 : (o.tp1 != null ? o.tp1 : o.plan.tp1),
        tp2: (ovrMap[o.obs_id] && ovrMap[o.obs_id].tp2 != null)
          ? ovrMap[o.obs_id].tp2 : (o.tp2 != null ? o.tp2 : o.plan.tp2),
      },
    }
  })
  // Widok kolejki (`status=pending_review`) = wylacznie wiersze w zakresie;
  // widok historii (`all` / stany koncowe) = wszystko, z jawna adnotacja.
  const queueOnly = !status || status === 'pending_review'
  const visible = queueOnly ? scoped.filter(o => o.in_scope) : scoped
  const outOfScope = {}
  for (const o of scoped) {
    if (o.in_scope) continue
    outOfScope[o.scope_reason] = (outOfScope[o.scope_reason] || 0) + 1
  }
  if (queueOnly) counts.pending_review = visible.length
  return {
    schema_version: '1.0',
    track: 'artem_reviewed',
    status: status || 'all',
    // Karta t_4c158a63 §5: kolejka to lista do KOREKTY poziomow, nie tor
    // handlowy. Flaga mowi UI wprost, czy „Popraw poziomy" uzbraja zlecenie.
    trade_enabled: REVIEW_TRADE_ENABLED,
    counts,
    queue: {
      n: scoped.filter(o => o.in_scope && o.status === 'pending_review').length,
      out_of_scope: scoped.filter(o => !o.in_scope).length,
      reasons: outOfScope,
      scope: 'wiersz tylko gdy setup da sie jeszcze poprawic: plan aktywny'
        + ' (WAIT/CZEKA), setup nierozliczony, okno planu otwarte, brak'
        + ' otwartej pozycji auto na tokenie',
    },
    orders: visible,
    note: REVIEW_TRADE_ENABLED
      ? 'kolejka (PAPER_REVIEW_TRADE=on — pomiar): popraw poziomy => limit'
        + ' POST-ONLY w tym samym silniku paper tradingu; pomin => wpis odrzucony'
      : 'kolejka = lista setupow do korekty poziomow. Tor artem_reviewed NIE'
        + ' handluje: „Popraw poziomy" zapisuje korekte do audytu'
        + ' (obs_level_overrides) i zdejmuje wiersz z kolejki, „Pomin" odrzuca.',
  }
}

/* ------------------------------- POST-ONLY: PRE-FLIGHT (karta t_4356016a)
 *
 * Przycisk „Akceptuję" i zatwierdzenie z kolejki uzbrajaja limit POST-ONLY.
 * Jesli limit stoi juz PO ZLEJ STRONIE RYNKU, to nie jest maker, tylko taker —
 * skaner (`paper_orders_fill`) odrzucilby takie zlecenie dopiero w nastepnym
 * cyklu (cron co 15 min) z reason `post_only_cross`. Na PROD: `order#63` BRETT
 * SHORT entry 0.00326 przy cenie 0.003313 — PM dowiedzial sie 30 min po kliku.
 *
 * Tutaj liczymy TEN SAM werdykt od razu, TA SAMA regula co Python:
 *   cena referencyjna = close ostatniej swiecy DOMKNIETEJ przed decyzja PM
 *   (`ts + tf <= now`), lustro `_order_price_at` z run_observations.py.
 * Bez look-aheadu: swieca domknieta PO decyzji nie decyduje o stronie rynku
 * (inaczej wracamy do defektu z t_77ecf736).
 *
 * Node NIE zmienia semantyki skanera: `paper_orders_fill` zostaje jedynym
 * wlascicielem decyzji o fillu, a to jest tylko wczesniejsza informacja
 * zwrotna dla PM (i szybkie `rejected` zamiast cichego czekania 15 min).
 *
 * Zwraca { known, taker, side, entry, price, bar_ts, tf, reason, detail, message }:
 *   * `known=false` — brak dowodu ceny (brak pliku swiec / brak domknietej
 *     swiecy / nieznany TF) => NIE blokujemy, zlecenie idzie jak dotad
 *     (skaner rozstrzygnie, tak jak Python przy `price is None`),
 *   * `known=true` — `taker` mowi, czy limit przecina rynek.
 */
function postOnlyVerdict(opts) {
  const o = opts || {}
  const side = String(o.direction || '').toUpperCase()
  const entry = num(o.entry)
  const tf = String(o.tf || '').trim()
  const out = {
    known: false, taker: false, side: side || null, entry,
    price: null, bar_ts: null, tf: tf || null,
    reason: null, detail: null, message: null,
  }
  if (side !== 'LONG' && side !== 'SHORT') { out.reason = 'brak kierunku'; return out }
  if (entry == null || entry <= 0) { out.reason = 'brak entry'; return out }
  const tfMs = TF_MS[tf.toLowerCase()] || null
  if (!tfMs) { out.reason = 'tf nieznany: ' + (tf || '?'); return out }
  const token = String(o.token || '').trim()
  if (!token) { out.reason = 'brak tokenu'; return out }
  // k-tokeny maja katalogi z malym 'k' (candleFile jest wrazliwy na wielkosc
  // liter) — ta sama tolerancja co /api/v1/candles
  const rows = loadCandles(token, tf) || loadCandles(token.toUpperCase(), tf)
    || loadCandles(token, tf.toLowerCase())
  if (!rows || !rows.length) {
    out.reason = 'brak swiec dla ' + token + '/' + tf
    return out
  }
  const now = Number(o.now) || Date.now()
  let ref = null
  for (const b of rows) {
    const ts = Number(b[0])
    if (!Number.isFinite(ts)) continue
    if (ts + tfMs <= now && (!ref || ts >= Number(ref[0]))) ref = b
  }
  if (!ref) { out.reason = 'brak domknietej swiecy przed decyzja'; return out }
  const price = num(ref[4])
  if (price == null || price <= 0) { out.reason = 'swieca bez close'; return out }
  const lg = side === 'LONG'
  const taker = lg ? entry >= price : entry <= price
  out.known = true
  out.taker = taker
  out.price = price
  out.bar_ts = Number(ref[0])
  if (taker) {
    out.reason = 'post_only_cross'
    // format 1:1 z `_set_status` w run_observations.py, zeby reason w bazie
    // mial jedno zrodlo prawdy niezaleznie od tego, kto odrzucil zlecenie
    out.detail = `side=${side} entry=${entry} cena=${price} bar=${out.bar_ts} `
      + `(${lg ? 'limit kupna nad rynkiem' : 'limit sprzedazy pod rynkiem'})`
    out.message = `limit po złej stronie rynku: ${side} entry=${entry} `
      + `${lg ? '>=' : '<='} cena=${price} — to byłby taker, nie post-only`
  }
  return out
}

/** reason zapisywany do `paper_orders.reason` — ten sam format co skaner */
function postOnlyReason(v) {
  if (!v || !v.known || !v.taker) return null
  return 'post_only_cross (' + v.detail + ')'
}

/** czy zlecenie zostalo odrzucone WLASNIE przez pre-flight/scanner post-only
 *  (tylko takie `rejected` wolno PM uzbroic ponownie po korekcie Entry) */
function isPostOnlyCrossReason(reason) {
  return String(reason || '').startsWith('post_only_cross')
}

/**
 * Wspolna walidacja poziomow zatwierdzanych przez PM — TA SAMA funkcja
 * (`validateOverride`) co korekta z wykresu, plus wymog kompletu
 * (entry + SL + TP1 albo TP2) i policzalnego R:R. Jedno miejsce dla
 * `paperReviewDecide` (decyzja z kolejki) i `paperAccept` (przycisk na wykresie).
 * Zwraca {ok:true, levels, rr1, rr2} albo {ok:false, status, body}.
 */
function reviewLevelsValidate(direction, merged, opts) {
  // karta t_75f566f6: PRZED walidacja sanity geometrii — TP przycinamy do
  // limitu ATR (i limitu RR), SL tylko oznaczamy, RR liczymy PO sanity.
  const o = opts || {}
  const san = sanitizeGeometryLevels(direction, merged || {}, num(o.atr), o.tf || null)
  const v = validateOverride(direction, san.levels)
  if (!v.ok) return { ok: false, status: 422, body: { error: v.error, levels: v.levels, direction } }
  if (v.levels.entry == null || v.levels.sl == null) {
    return { ok: false, status: 422, body: {
      error: 'zatwierdzenie wymaga entry i SL (TP1 albo TP2)',
      levels: v.levels, direction } }
  }
  if (v.levels.tp1 == null && v.levels.tp2 == null) {
    return { ok: false, status: 422, body: { error: 'zatwierdzenie wymaga TP1 albo TP2',
      levels: v.levels, direction } }
  }
  const L = v.levels
  const rr1 = calcRr(direction, L.entry, L.sl, L.tp1)
  const rr2 = calcRr(direction, L.entry, L.sl, L.tp2)
  if (rr1 == null && rr2 == null) {
    return { ok: false, status: 422, body: { error: 'RR niepoliczalne dla tych poziomow',
      levels: L, direction } }
  }
  // karta t_75f566f6: RR_tp1 < min_rr po sanity = "slaba geometria" — taki
  // setup NIE jest alertem i paper NIE otwiera na nim zlecenia.
  if (san.weak) {
    return { ok: false, status: 422, body: {
      error: 'slaba geometria: RR_tp1 < 1.0 po sanity-checku — popraw TP/SL',
      code: 'weak_geometry', levels: L, direction,
      rr: { tp1: rr1, tp2: rr2 },
      geom_warnings: san.warnings,
      geom_label: 'slaba geometria' } }
  }
  return { ok: true, levels: L, rr1, rr2, warnings: san.warnings, weak: false }
}

/**
 * JEDEN audyt korekty PM (nie drugi mechanizm): poziom inny niz plan silnika
 * -> wpis w `obs_level_overrides` (`source='paper_review'`) + odbicie w
 * `observations.context_json.levels_override`. Ten sam zapis dla korekty
 * z wykresu, dla decyzji z kolejki i dla przycisku „Akceptuję".
 * Zwraca {corrected, overrideId}.
 */
function persistLevelCorrection(con, obsId, direction, L, opts) {
  const o = opts || {}
  const rr1 = o.rr1 == null ? null : o.rr1
  const rr2 = o.rr2 == null ? null : o.rr2
  const plan = o.plan || {}
  const source = String(o.source || 'paper_review').slice(0, 40)
  const note = o.note == null ? null : String(o.note).slice(0, 500)
  const now = Number(o.now) || Date.now()
  const corrected = ['entry', 'sl', 'tp1', 'tp2'].some(k =>
    L[k] != null && plan[k] != null && Number(L[k]) !== Number(plan[k]))
  // rozliczona obserwacja nie dostaje nowych korekt (audyt = historia decyzji)
  if (!corrected || !o.obs || o.obs.outcome != null) return { corrected, overrideId: null }
  let overrideId = null
  try {
    ensureOverrideTable(con)
    con.exec('BEGIN IMMEDIATE')
    try {
      const ins = con.prepare(`INSERT INTO obs_level_overrides
        (obs_id, ts, entry, sl, tp1, tp2, rr_tp1, rr_tp2, direction, source, note)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        Number(obsId), now, L.entry, L.sl, L.tp1, L.tp2, rr1, rr2,
        direction || null, source, note)
      overrideId = Number(ins.lastInsertRowid)
      const payload = JSON.stringify({
        entry: L.entry, sl: L.sl, tp1: L.tp1, tp2: L.tp2,
        rr_tp1: rr1, rr_tp2: rr2, ts: now, source, direction,
      })
      con.prepare(`UPDATE observations SET context_json = json_set(
          COALESCE(NULLIF(context_json,''), '{}'),
          '$.levels_override', json(?),
          '$.levels_override_ts', ?
        ) WHERE id=?`).run(payload, now, Number(obsId))
      con.exec('COMMIT')
    } catch (e) {
      try { con.exec('ROLLBACK') } catch { /* ignore */ }
      overrideId = null
    }
  } catch (e) { overrideId = null }
  return { corrected, overrideId }
}

/**
 * Zlecenie PM jeszcze niezrealizowane dla obserwacji (`approved`/`pending_fill`)
 * albo null. Read-only i odporne na brak tabeli — wolane takze z endpointow UI.
 * Sciezka 'auto' nie ma wierszy w `paper_orders`, wiec jej to nie dotyczy.
 */
function activePaperOrder(con, obsId) {
  try {
    return con.prepare(
      "SELECT * FROM paper_orders WHERE obs_id=?"
      + " AND COALESCE(track,'artem_reviewed')='artem_reviewed'"
      + " AND status IN ('approved','pending_fill')").get(Number(obsId)) || null
  } catch (e) { return null }
}

/**
 * SYNCHRONIZACJA KOREKTY LINII -> NIEZREALIZOWANE ZLECENIE PM (t_77ecf736).
 *
 * Sedno defektu: PM przeciaga TP/SL/Entry na wykresie PO kliknieciu „Akceptuję".
 * `obs_level_overrides` i `context_json.levels_override` dostawaly nowe
 * poziomy, ale wiersz `paper_orders` zostawal ze starymi — zlecenie czekalo na
 * cene z geometria, ktorej PM juz nie chcial (na PROD: order#59 trzymal
 * tp1=758.47 / override#28, gdy wykres mial tp1=761.54 / override#30).
 *
 * Zasady:
 *   * dotyczy WYLACZNIE sciezki PM (`track='artem_reviewed'`) i WYLACZNIE
 *     zlecenia jeszcze niezrealizowanego (`approved`/`pending_fill`) — pozycja
 *     `filled`, `rejected`, `expired`, `cancelled` jest historia decyzji i nie
 *     zmienia sie pod wplywem drag-a (nie generujemy tez zadnych wpisow dla
 *     `track='auto'`, ktora nie ma wierszy w `paper_orders`),
 *   * poziomy przechodza TE SAMA walidacje co zapis korekty (`validateOverride`
 *     — wywolujacy podaje juz zwalidowane `L`), wiec niezmiennik
 *     `|tp2-entry| > |tp1-entry|` (TP2 dalej od wejscia niz TP1) jest trzymany
 *     w jednym miejscu,
 *   * nowe `entry` na zleceniu `pending_fill` przesuwa znacznik skanu na TERAZ:
 *     inaczej skaner „dopelnilby" fill na swiecy sprzed korekty, ktorej PM
 *     jeszcze nie znal (retroaktywne wejscie po cenie, ktorej nie bylo).
 *
 * Musi byc wolane w TEJ SAMEJ transakcji co INSERT do `obs_level_overrides`,
 * zeby audyt korekty i zlecenie byly spojne (albo oba, albo zadne).
 * Zwraca {synced, order_id, status, order} (puste pola gdy nic nie zmieniono).
 */
function syncPaperOrderLevels(con, obsId, L, opts) {
  const o = opts || {}
  const rr1 = o.rr1 == null ? null : o.rr1
  const rr2 = o.rr2 == null ? null : o.rr2
  const rr = rr1 != null ? rr1 : rr2
  const overrideId = o.overrideId == null ? null : Number(o.overrideId)
  const now = Number(o.now) || Date.now()
  const out = { synced: false, order_id: null, status: null, order: null }
  const ACTIVE = "status IN ('approved','pending_fill')"
  const TRACK = "COALESCE(track,'artem_reviewed')='artem_reviewed'"
  try {
    const row = con.prepare(
      `SELECT id, status, entry FROM paper_orders WHERE obs_id=? AND ${TRACK} AND ${ACTIVE}`
    ).get(Number(obsId))
    if (!row) return out
    // entry zmienione na zleceniu, ktore juz stoi w kolejce na cene -> skan od teraz
    const entryMoved = row.status === 'pending_fill'
      && (L.entry == null || row.entry == null || Number(L.entry) !== Number(row.entry))
    if (entryMoved) {
      con.prepare(
        `UPDATE paper_orders SET entry=?, sl=?, tp1=?, tp2=?, rr=?, override_id=?,
           fill_scan_ts=? WHERE id=? AND ${TRACK} AND ${ACTIVE}`
      ).run(L.entry, L.sl, L.tp1, L.tp2, rr, overrideId, now, Number(row.id))
    } else {
      con.prepare(
        `UPDATE paper_orders SET entry=?, sl=?, tp1=?, tp2=?, rr=?, override_id=?
          WHERE id=? AND ${TRACK} AND ${ACTIVE}`
      ).run(L.entry, L.sl, L.tp1, L.tp2, rr, overrideId, Number(row.id))
    }
    const fresh = con.prepare('SELECT * FROM paper_orders WHERE id=?').get(Number(row.id))
    return { synced: true, order_id: Number(row.id),
      status: fresh && fresh.status, order: orderRow(fresh) }
  } catch (e) {
    // brak tabeli `paper_orders` = sciezka PM jeszcze nieuzywana; korekta
    // poziomow i tak jest zapisana, wiec nie wywracamy zadania PM
    return out
  }
}

/**
 * Decyzja PM o propozycji sciezki 'artem_reviewed'.
 *   action='approve' — zatwierdzenie POZIOMOW (body.entry/sl/tp1/tp2 nadpisuja
 *                      pojedyncze pola; brak pola = zostaje wartosc z kolejki
 *                      lub z planu). Geometria jest walidowana TA SAMA funkcja
 *                      co korekta z wykresu (`validateOverride`), wiec nie da
 *                      sie zatwierdzic SL po zlej stronie wejscia.
 *                      Zlecenie NIE otwiera pozycji — trafia do `approved`,
 *                      a Python sprawdzi post-only i wypelni limit.
 *   action='reject'  — odrzucenie z powodem (kolejka nie tworzy zlecenia).
 */
function paperReviewDecide(id, body) {
  const con = db()
  ensurePaperOrdersTable(con)
  const row = con.prepare('SELECT * FROM paper_orders WHERE id=?').get(Number(id))
  if (!row) return { status: 404, body: { error: 'brak zlecenia ' + id } }
  const order = orderRow(row)
  const action = String((body && body.action) || '').toLowerCase()
  const now = Date.now()
  const reviewer = String((body && body.reviewer) || 'artem').slice(0, 40)
  const note = body && body.note != null ? String(body.note).slice(0, 500) : null
  // KARTA t_cf594ce5: ODTWORZENIE wpisu z archiwum (1 klik w „Pominięte").
  // Wraca do `pending_review` z NOWYM terminem 48 h; wszystko inne zostaje
  // nietkniete (`created_ts` = pierwotna data propozycji, wiec widac, ze
  // setup czekal). Decyzji NIE dopisujemy do `paper_decisions`: ta tabela ma
  // CHECK(decision IN ('open','skip')) i liczniki „pominietych" w raportach —
  // wpis 'skip' z powodem 'restore' zawyzylby koszt nieobecnosci. Slad
  // zostaje w `paper_orders.reason`/`review_note` i w archiwum.
  if (action === 'restore') {
    const verdict = restoreVerdict(con, row, now)
    if (!verdict.ok) {
      return { status: 409, body: {
        error: verdict.reason, code: verdict.code, order, restore: verdict,
      } }
    }
    const cols = orderColumns(con)
    const wasReason = row.expired_reason || row.reason || 'expired'
    const deadline = now + REVIEW_TTL_MS
    const sets = ["status='pending_review'", 'reason=?', 'reviewed_ts=?',
      'reviewed_by=?', 'review_note=?', 'fill_scan_ts=NULL']
    const vals = [
      `przywrocone do kolejki z archiwum (bylo: ${wasReason})`,
      now, reviewer, note || 'przywrocone z archiwum (Pominiete)',
    ]
    if (cols.has('review_deadline_ts')) { sets.push('review_deadline_ts=?'); vals.push(deadline) }
    if (cols.has('expired_reason')) sets.push('expired_reason=NULL')
    if (cols.has('expired_ts')) sets.push('expired_ts=NULL')
    vals.push(Number(id))
    // `expired` = wiersz wrocil z archiwum; `pending_review` = wiersz kolejki
    // po terminie — status zostaje, ale termin decyzji startuje od nowa.
    const res = con.prepare(
      `UPDATE paper_orders SET ${sets.join(', ')}` +
      " WHERE id=? AND status IN ('expired','pending_review')"
    ).run(...vals)
    if (!Number(res.changes)) {
      return { status: 409, body: {
        error: 'zlecenie zmienilo stan w trakcie przywracania (ktores juz ruszyl)',
        order,
      } }
    }
    const fresh = orderRow(con.prepare('SELECT * FROM paper_orders WHERE id=?').get(Number(id)))
    return { status: 200, body: {
      ok: true, action: 'restore', order: fresh,
      review_deadline_ts: cols.has('review_deadline_ts') ? deadline : null,
      review_ttl_h: REVIEW_TTL_H,
      price: verdict.price,
      distance_pct: verdict.distance_pct,
      post_only: verdict.post_only,
      note: 'setup wrocil do kolejki — decyzja znowu po Twojej stronie,'
        + ' termin ' + REVIEW_TTL_H + ' h od teraz',
    } }
  }
  if (action === 'reject') {
    const res = con.prepare(
      "UPDATE paper_orders SET status='rejected', reason=?, reviewed_ts=?,"
      + ' reviewed_by=?, review_note=?'
      + " WHERE id=? AND status IN ('pending_review','approved','pending_fill')"
    ).run(note || 'odrzucone przez PM', now, reviewer, note, Number(id))
    if (!Number(res.changes)) {
      return { status: 409, body: { error: `zlecenie w stanie ${order.status} — nie do odrzucenia`,
        order } }
    }
    const fresh = orderRow(con.prepare('SELECT * FROM paper_orders WHERE id=?').get(Number(id)))
    return { status: 200, body: { ok: true, action: 'reject', order: fresh,
      note: 'propozycja odrzucona — sciezka auto pracuje dalej bez zmian' } }
  }
  // ── KARTA t_4c158a63: „Popraw poziomy" zamiast bramki handlowej ───────────
  // `action='correct'` = korekta POZIOMOW (audyt) bez zlecenia.
  // `action='approve'` przy `PAPER_REVIEW_TRADE=off` (stan domyslny) robi to
  // samo, co `correct` — tor `artem_reviewed` nie jest juz torem handlowym,
  // wiec kolejka nie moze byc warunkiem wejscia w pozycje.
  if (action !== 'approve' && action !== 'correct') {
    return { status: 400, body: { error: "action musi byc 'correct' (popraw"
      + " poziomy), 'approve' albo 'reject' (pomin)" } }
  }
  if (['filled', 'cancelled', 'expired', 'rejected',
    REVIEW_STATUS_CORRECTED].includes(order.status)) {
    return { status: 409, body: {
      error: `zlecenie w stanie ${order.status} — nie da sie zatwierdzic`, order } }
  }
  const obs = con.prepare(
    'SELECT id, token, tf, direction, outcome, context_json FROM observations WHERE id=?'
  ).get(order.obs_id)
  // ── HARD-GUARD PODWOJNEJ EKSPOZYCJI (karta t_4c158a63 §2) ─────────────────
  // Token z OTWARTA pozycja toru `auto` nie moze dostac drugiej. Do 01.12.2026
  // guard istnial wylacznie dla `artem_reviewed`, wiec ten sam setup mogl stac
  // dwa razy (9 tokenow na PROD mialo jednoczesnie pozycje auto i wiersz
  // kolejki). Sprawdzamy PRZED zapisem korekty, zeby odmowa byla czytelna.
  const guardToken = String(order.token || (obs && obs.token) || '')
  const openAuto = openPositionOn(con, guardToken, 'auto')
  if (openAuto) {
    return { status: 409, body: {
      error: `token ${guardToken} ma juz OTWARTA pozycje auto (#${openAuto.id})`
        + ' — kolejka nie jest drugim torem handlowym (hard-guard podwojnej'
        + ' ekspozycji)',
      code: 'token_auto_open', token: guardToken, position_id: openAuto.id,
      order } }
  }
  const direction = String(order.side
    || (obs && obs.direction) || '').toUpperCase()
  const b = body || {}
  const merged = {
    entry: b.entry != null ? b.entry : (order.entry != null ? order.entry : order.plan.entry),
    sl: b.sl != null ? b.sl : (order.sl != null ? order.sl : order.plan.sl),
    tp1: b.tp1 != null ? b.tp1 : (order.tp1 != null ? order.tp1 : order.plan.tp1),
    tp2: b.tp2 != null ? b.tp2 : (order.tp2 != null ? order.tp2 : order.plan.tp2),
  }
  const chk = reviewLevelsValidate(direction, merged, {
    atr: obs ? num((obs.context_json || {}).atr) : null,
    tf: obs ? obs.tf : null,
  })
  if (!chk.ok) return { status: chk.status, body: chk.body }
  const L = chk.levels
  const rr1 = chk.rr1
  const rr2 = chk.rr2
  // Korekta PM (poziomy inne niz plan silnika) laduje w TYM SAMYM audycie co
  // przeciaganie linii na wykresie (obs_level_overrides, source='paper_review'),
  // zeby „skad wzielo sie entry" mialo jedno miejsce prawdy.
  const { overrideId } = persistLevelCorrection(con, order.obs_id, direction, L, {
    rr1, rr2, plan: order.plan, now, note, obs, source: 'paper_review',
  })
  const wantsArm = action === 'approve' && REVIEW_TRADE_ENABLED
  if (!wantsArm) {
    // Korekta BEZ handlu: wpis dostaje stan koncowy `corrected` (audyt zostaje,
    // kolejka sie nie zapycha), a tor `artem_reviewed` nie tworzy ekspozycji.
    const res = con.prepare(
      "UPDATE paper_orders SET status=?, entry=?, sl=?, tp1=?, tp2=?, rr=?,"
      + ' reviewed_ts=?, reviewed_by=?, review_note=?, override_id=?,'
      + ' fill_scan_ts=NULL, reason=?'
      + " WHERE id=? AND status IN ('pending_review','approved','pending_fill')"
    ).run(REVIEW_STATUS_CORRECTED, L.entry, L.sl, L.tp1, L.tp2,
      (rr1 != null ? rr1 : rr2), now, reviewer,
      note || 'poziomy poprawione (bez zlecenia)', overrideId,
      REVIEW_TRADE_OFF_REASON, Number(id))
    if (!Number(res.changes)) {
      return { status: 409, body: { error: 'zlecenie zmienilo stan w trakcie decyzji' } }
    }
    const freshC = orderRow(con.prepare('SELECT * FROM paper_orders WHERE id=?').get(Number(id)))
    return { status: 200, body: {
      ok: true, action: 'correct', armed: false, trade_enabled: false,
      order: freshC, levels: L, rr: { tp1: rr1, tp2: rr2 },
      override_id: overrideId, levels_corrected: overrideId != null,
      note: `poziomy poprawione i zapisane w audycie (obs_level_overrides)`
        + `${overrideId ? ' #' + overrideId : ''} — BEZ zlecenia: tor`
        + ' artem_reviewed jest wylaczony jako tor handlowy, ekspozycje otwiera'
        + ' wylacznie tor auto',
    } }
  }
  const res = con.prepare(
    "UPDATE paper_orders SET status='approved', entry=?, sl=?, tp1=?, tp2=?,"
    + ' rr=?, reviewed_ts=?, reviewed_by=?, review_note=?, override_id=?,'
    + ' fill_scan_ts=NULL, reason=NULL'
    + " WHERE id=? AND status IN ('pending_review','approved','pending_fill')"
  ).run(L.entry, L.sl, L.tp1, L.tp2, (rr1 != null ? rr1 : rr2), now, reviewer,
    note, overrideId, Number(id))
  if (!Number(res.changes)) {
    return { status: 409, body: { error: 'zlecenie zmienilo stan w trakcie decyzji' } }
  }
  // PRE-FLIGHT POST-ONLY (karta t_4356016a): limit po zlej stronie rynku to
  // taker — skaner odrzucilby to dopiero w nastepnym cyklu. Zamiast trzymac PM
  // 15 min w niepewnosci, nadajemy zleceniu TEN SAM stan od razu (bez 422, zeby
  // nie blokowac decyzji) i zwracamy czytelne ostrzezenie. Semantyka fillu
  // zostaje po stronie `paper_orders_fill`.
  const pv = postOnlyVerdict({
    token: row.token || (obs && obs.token), tf: row.tf || (obs && obs.tf),
    direction, entry: L.entry, now,
  })
  const crossReason = postOnlyReason(pv)
  if (crossReason) {
    con.prepare(
      "UPDATE paper_orders SET status='rejected', reason=?, fill_scan_ts=NULL"
      + " WHERE id=? AND status IN ('approved','pending_fill')"
    ).run(crossReason, Number(id))
  }
  const fresh = orderRow(con.prepare('SELECT * FROM paper_orders WHERE id=?').get(Number(id)))
  return { status: 200, body: {
    ok: true, action: 'approve', order: fresh, armed: !crossReason,
    levels: L, rr: { tp1: rr1, tp2: rr2 }, override_id: overrideId,
    post_only: pv,
    warning: crossReason
      ? { code: 'post_only_cross', reason: crossReason, message: pv.message }
      : null,
    note: crossReason
      ? 'limit stoi po złej stronie rynku — zlecenie od razu `rejected` jako'
        + ' taker (post_only_cross); przesuń Entry i zatwierdź ponownie'
      : 'zatwierdzone — limit POST-ONLY czeka na cene (wypelnienie robi'
        + ' run_observations.py; cena za poziomem => post_only_cross)',
  } }
}

/**
 * ZATWIERDZENIE SETUPU Z WYKRESU BOCZNEGO (karta t_c8ae21c9) — przycisk „Akceptuję".
 *
 * Jeden klik PM = jedno zlecenie LIMIT POST-ONLY w sciezce 'artem_reviewed':
 *   1) poziomy: body (linie z wykresu, po ewentualnym dragu) -> ostatnia korekta
 *      PM (`obs_level_overrides`) -> plan silnika z `context_json`,
 *   2) walidacja TA SAMA funkcja co korekta z wykresu (`reviewLevelsValidate`
 *      -> `validateOverride`),
 *   3) jesli poziomy roznia sie od planu — wpis w `obs_level_overrides`
 *      (`source='paper_review'`) + odbicie w `context_json.levels_override`:
 *      ten sam audyt co `paperReviewDecide`, nie drugi mechanizm,
 *   4) wiersz w `paper_orders` (`UNIQUE(obs_id)`): brak -> INSERT,
 *      `pending_review` -> UPDATE na `approved`, `approved`/`pending_fill`
 *      -> 200 idempotentnie (drugiego wiersza NIE ma), stan koncowy
 *      (`filled`/`rejected`/`expired`/`cancelled`) -> 409,
 *   5) PRE-FLIGHT POST-ONLY (karta t_4356016a): jesli limit stoi po zlej
 *      stronie rynku, zlecenie od razu dostaje `rejected` z reason
 *      `post_only_cross (...)` — ten sam stan, ktory nadalby mu skaner za
 *      kwadrans. Brak 422: PM nie jest blokowany, dostaje ostrzezenie w
 *      odpowiedzi i moze przesunac Entry oraz zatwierdzic PONOWNIE (jedyny
 *      wyjatek od „stan koncowy => 409").
 *
 * CZEGO NIE ROBI: nie tworzy `paper_positions` — pozycje otwiera dopiero Python
 * (`paper_orders_fill`: najpierw post-only, potem wypelnienie na dotknieciu
 * limitu) i nie stosuje bramki kolejki `_review_gate_reason` (ta zbiera
 * PROPOZYCJE: kind='alert' + tier='T2'; tutaj PM swiadomie zatwierdza konkretny
 * setup, w tym kind='plan'/tier='PLAN', ktorych kolejka nie pokrywa).
 */
function paperAccept(body) {
  const con = db()
  ensurePaperOrdersTable(con)
  const b = body || {}
  const obsId = Number(b.obs_id)
  if (!Number.isFinite(obsId)) {
    return { status: 400, body: { error: 'brak obs_id (id obserwacji do zatwierdzenia)' } }
  }
  const now = Date.now()
  const reviewer = String(b.reviewer || 'artem').slice(0, 40)
  const note = b.note != null ? String(b.note).slice(0, 500) : null
  const row = con.prepare('SELECT * FROM observations WHERE id=?').get(obsId)
  if (!row) return { status: 404, body: { error: 'brak obserwacji ' + obsId } }
  if (row.outcome != null) {
    return { status: 409, body: {
      error: `obserwacja rozliczona (outcome=${row.outcome}) — nie da sie zatwierdzic`,
      outcome: row.outcome, obs_id: obsId } }
  }
  const obs = rowToObs(row)
  const ctx = obs.context_json || {}
  const direction = String(obs.direction || '').toUpperCase()
  const plan = planLevelsFor(ctx)
  const ovr = readOverride(con, obsId)
  // precedencja: zadanie (linie z wykresu) -> korekta PM -> plan silnika
  const pick = (k, base) => (b[k] != null ? b[k] : (ovr && ovr[k] != null ? ovr[k] : base))
  const merged = {
    entry: pick('entry', plan.entry != null ? plan.entry : plan.entry_trigger),
    sl: pick('sl', plan.sl),
    tp1: pick('tp1', plan.tp1),
    tp2: pick('tp2', plan.tp2),
  }
  // ── KROK 8 / D4 ────────────────────────────────────────────────────────
  // Zlecenie jest ZAWSZE limitowe (post_only_limit). Cena musi pochodzic
  // z planu: entry_limit -> plan.entry_limit -> plan.entry -> plan.entry_trigger.
  // Gdy plan nie ma ZADNEGO poziomu limitowego, setup NIE wchodzi — zamiana
  // na market jest zabroniona (market na setupie z POI lamie zalozenie
  // o cenie wejscia, wiec "brak limitu" = "brak setupu").
  const entryPlanSrc = num(ctx.entry_limit) != null ? 'entry_limit'
    : (num(plan.entry_limit) != null ? 'plan.entry_limit'
      : (num(plan.entry) != null ? 'plan.entry'
        : (num(plan.entry_trigger) != null ? 'plan.entry_trigger' : null)))
  if (entryPlanSrc == null) {
    return { status: 422, body: {
      error: 'brak_entry_limit',
      code: 'brak_entry_limit',
      message: 'setup nie ma limitu wejscia (entry_limit/plan.entry) —'
        + ' zlecenie nie powstaje; wejscie rynkowe jest zabronione (KROK 8 / D4)',
      obs_id: obsId, token: obs.token, tf: obs.tf } }
  }
  const ORDER_TYPE = 'post_only_limit'
  const entrySrcTag = ' [entry_src=' + entryPlanSrc + ']'
  const chk = reviewLevelsValidate(direction, merged, {
    atr: num(ctx.atr),
    tf: obs.tf,
  })
  if (!chk.ok) return { status: chk.status, body: { ...chk.body, obs_id: obsId } }
  const L = chk.levels
  const rr1 = chk.rr1
  const rr2 = chk.rr2
  const rrPick = rr1 != null ? rr1 : rr2
  // okno zycia planu liczone TA SAMA regula co Python (_plan_expires)
  const expires = planExpiresFor(ctx, obs.tf)
  const token = String(obs.token || '')
  const tf = String(obs.tf || '')
  const engine = ctx.engine || null
  const scoreQ = obs.score_q == null ? null : Number(obs.score_q)

  const noteAudit = (note || '') + entrySrcTag
  const existing = con.prepare('SELECT * FROM paper_orders WHERE obs_id=?').get(obsId)
  const FINAL = ['filled', 'rejected', 'expired', 'cancelled']
  // `rejected` z powodem post-only (pre-flight albo skaner) NIE jest koncem
  // sprawy: PM moze przesunac Entry na wlasciwa strone rynku i uzbroic to samo
  // zlecenie ponownie. UNIQUE(obs_id) trzyma jeden wiersz, wiec nie tworzymy
  // duplikatu — nadpisujemy poziomy i status.
  const rearm = !!existing && String(existing.status) === 'rejected'
    && isPostOnlyCrossReason(existing.reason)
  if (existing && FINAL.includes(String(existing.status)) && !rearm) {
    return { status: 409, body: {
      error: `zlecenie w stanie ${existing.status} — nie da sie zatwierdzic`,
      order: orderRow(existing), obs_id: obsId } }
  }
  if (existing && (existing.status === 'approved' || existing.status === 'pending_fill')) {
    // IDEMPOTENCJA: drugie zatwierdzenie nie tworzy drugiego zlecenia
    return { status: 200, body: {
      ok: true, action: 'accept', idempotent: true,
      order: orderRow(existing), levels: L, rr: { tp1: rr1, tp2: rr2 },
      override_id: existing.override_id == null ? null : Number(existing.override_id),
      note: 'zlecenie juz uzbrojone — limit POST-ONLY czeka na cene (bez drugiego wpisu)',
    } }
  }
  const persisted = persistLevelCorrection(con, obsId, direction, L, {
    rr1, rr2, plan, now, note, obs, source: 'paper_review',
  })
  const overrideId = persisted.overrideId
  // ── KARTA t_4c158a63 §2/§5: hard-guard + tor handlowy wylaczony ──────────
  // Przycisk na wykresie to ta sama decyzja co „Popraw poziomy" z kolejki:
  // korekta poziomow TAK, druga ekspozycja NIE.
  const openAuto = openPositionOn(con, String(obs.token || ''), 'auto')
  if (openAuto) {
    return { status: 409, body: {
      error: `token ${obs.token} ma juz OTWARTA pozycje auto (#${openAuto.id})`
        + ' — nie dokladamy drugiej ekspozycji na ten sam setup',
      code: 'token_auto_open', token: obs.token, position_id: openAuto.id,
      override_id: overrideId, levels: L, rr: { tp1: rr1, tp2: rr2 },
      obs_id: obsId,
      note: 'poziomy zapisane w audycie (obs_level_overrides), ale bez zlecenia',
    } }
  }
  if (!REVIEW_TRADE_ENABLED) {
    if (existing) {
      con.prepare(
        "UPDATE paper_orders SET status=?, entry=?, sl=?, tp1=?, tp2=?, rr=?,"
        + ' reviewed_ts=?, reviewed_by=?, review_note=?, override_id=?,'
        + ' fill_scan_ts=NULL, reason=?'
        + " WHERE obs_id=? AND status IN ('pending_review','approved','pending_fill')"
      ).run(REVIEW_STATUS_CORRECTED, L.entry, L.sl, L.tp1, L.tp2, rrPick,
        now, reviewer, note || 'poziomy poprawione (bez zlecenia)', overrideId,
        REVIEW_TRADE_OFF_REASON, obsId)
    }
    return { status: 200, body: {
      ok: true, action: 'correct', armed: false, trade_enabled: false,
      order: orderRow(con.prepare('SELECT * FROM paper_orders WHERE obs_id=?')
        .get(obsId)) || null,
      levels: L, rr: { tp1: rr1, tp2: rr2 }, override_id: overrideId,
      levels_corrected: persisted.corrected, obs_id: obsId,
      note: 'poziomy poprawione i zapisane w audycie — BEZ zlecenia: tor'
        + ' artem_reviewed jest wylaczony jako tor handlowy (kolejka to lista'
        + ' setupow do korekty, nie bramka)',
    } }
  }
  let orderId
  if (existing) {
    // pending_review -> approved (PM zatwierdza propozycje stojaca w kolejce);
    // `rearm` dokłada stan 'rejected' (odrzucone post-only) — patrz wyzej
    const LIVE = rearm
      ? "('pending_review','approved','pending_fill','rejected')"
      : "('pending_review','approved','pending_fill')"
    const res = con.prepare(
      "UPDATE paper_orders SET status='approved', token=?, tf=?, side=?, entry=?, sl=?"
      + ', tp1=?, tp2=?, trigger=?, plan_entry=?, plan_sl=?, plan_tp1=?, plan_tp2=?'
      + ', rr=?, score_q=?, engine=?, reviewed_ts=?, reviewed_by=?, review_note=?'
      + ', override_id=?, expires_ts=?, fill_scan_ts=NULL, reason=NULL'
      + ', order_type=? '
      + ` WHERE id=? AND status IN ${LIVE}`
    ).run(token, tf, direction, L.entry, L.sl, L.tp1, L.tp2,
      plan.entry_trigger, plan.entry, plan.sl, plan.tp1, plan.tp2,
      rrPick, scoreQ, engine, now, reviewer, noteAudit, overrideId, expires,
      ORDER_TYPE, Number(existing.id))
    if (!Number(res.changes)) {
      return { status: 409, body: {
        error: 'zlecenie zmienilo stan w trakcie decyzji',
        order: orderRow(con.prepare('SELECT * FROM paper_orders WHERE obs_id=?').get(obsId)) } }
    }
    orderId = Number(existing.id)
  } else {
    const ins = con.prepare(`INSERT INTO paper_orders
      (obs_id, token, tf, side, track, status, entry, sl, tp1, tp2, trigger,
       plan_entry, plan_sl, plan_tp1, plan_tp2, rr, score_q, engine,
       created_ts, reviewed_ts, reviewed_by, review_note, override_id, expires_ts,
       order_type)
      VALUES (?,?,?,?,'artem_reviewed','approved',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      obsId, token, tf, direction, L.entry, L.sl, L.tp1, L.tp2, plan.entry_trigger,
      plan.entry, plan.sl, plan.tp1, plan.tp2, rrPick, scoreQ, engine,
      now, now, reviewer, noteAudit, overrideId, expires, ORDER_TYPE)
    orderId = Number(ins.lastInsertRowid)
  }
  // PRE-FLIGHT POST-ONLY (karta t_4356016a): skaner sprawdzilby to samo dopiero
  // w nastepnym cyklu (do 15 min) i odrzucil `post_only_cross`. Liczymy werdykt
  // od razu TA SAMA regula (close ostatniej swiecy domknietej przed decyzja) i
  // od razu nadajemy zleceniu stan koncowy — bez 422, zeby nie blokowac PM.
  const pv = postOnlyVerdict({ token, tf, direction, entry: L.entry, now })
  const crossReason = postOnlyReason(pv)
  if (crossReason) {
    con.prepare(
      "UPDATE paper_orders SET status='rejected', reason=?, fill_scan_ts=NULL"
      + " WHERE id=? AND status IN ('approved','pending_fill')"
    ).run(crossReason, orderId)
  }
  const fresh = orderRow(con.prepare('SELECT * FROM paper_orders WHERE id=?').get(orderId))
  return { status: 200, body: {
    ok: true, action: 'accept', idempotent: false, armed: !crossReason,
    order: fresh, levels: L, rr: { tp1: rr1, tp2: rr2 },
    override_id: overrideId, levels_corrected: persisted.corrected,
    post_only: pv,
    warning: crossReason
      ? { code: 'post_only_cross', reason: crossReason, message: pv.message }
      : null,
    note: crossReason
      ? 'limit stoi po złej stronie rynku — zlecenie od razu `rejected` jako'
        + ' taker (post_only_cross); przesuń Entry na właściwą stronę i'
        + ' zatwierdź ponownie (ten sam wiersz, bez duplikatu)'
      : 'uzbrojone — limit POST-ONLY czeka na cene'
        + ' (wypelnienie robi run_observations.py --paper-orders;'
        + ' cena za poziomem => post_only_cross)',
  } }
}

/** Stan kolejki/zlecenia dla jednej obserwacji (null gdy brak) — badge w UI.
 *  Read-only: NIE tworzy tabeli (wykres boczny pytany przy kazdym otwarciu). */
function paperOrderFor(obsId) {
  try {
    const r = db().prepare('SELECT * FROM paper_orders WHERE obs_id=?').get(Number(obsId))
    return r ? orderRow(r) : null
  } catch (e) { return null }
}

function observationsStats() {
  const now = Date.now()
  // Karta t_57cc50d2: `kind='plan'` to PODGLAD (zwierciadlo TOP 10 planow),
  // nigdy nie jest rozliczany — nie moze psuc metryk rozliczania
  // (resolved_pct / open_older_than_ttl), wiec mianownik liczy sie bez planow.
  const r = db().prepare(`
    SELECT COUNT(*) n_all,
      SUM(CASE WHEN outcome IS NOT NULL THEN 1 ELSE 0 END) n_res,
      SUM(CASE WHEN outcome IS NULL AND (? - ts) > (${TTL_SQL_CASE}) * 3600000
          THEN 1 ELSE 0 END) n_old
    FROM observations WHERE kind<>'plan'`).get(now)
  const pl = db().prepare(`
    SELECT COUNT(*) n,
      SUM(CASE WHEN obs_status='podglad' THEN 1 ELSE 0 END) n_open,
      SUM(CASE WHEN obs_status='wygasla' THEN 1 ELSE 0 END) n_exp
    FROM observations WHERE kind='plan'`).get()
  const byKind = {}
  for (const k of db().prepare(
    'SELECT kind, COUNT(*) n, SUM(CASE WHEN outcome IS NOT NULL THEN 1 ELSE 0 END) res'
    + ' FROM observations GROUP BY kind').all()) {
    byKind[k.kind || '?'] = { n: Number(k.n || 0), resolved: Number(k.res || 0) }
  }
  const total = Number(r.n_all || 0)
  return {
    total,
    resolved_pct: total ? Number((100 * Number(r.n_res || 0) / total).toFixed(2)) : 0,
    open_older_than_ttl: Number(r.n_old || 0),
    by_kind: byKind,
    ttl_hours: TTL_HOURS,
    // `kind='plan'` (podglad TOP 10 z plan_log) — osobny blok, bo te wiersze
    // nie sa rozliczane: `open` = aktywne podglady, `expired` = po TTL 24 h.
    plans: {
      n: Number(pl.n || 0),
      open: Number(pl.n_open || 0),
      expired: Number(pl.n_exp || 0),
      ttl_hours: TTL_HOURS.plan,
    },
    ts: now,
  }
}

function commentsFor(obsId) {
  return db().prepare('SELECT * FROM obs_comments WHERE obs_id=? ORDER BY ts ASC, id ASC')
    .all(Number(obsId)).map(c => ({ ...c, tags: parseTags(c.tags), edited: !!c.edited }))
}
function parseTags(raw) {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch { return [] }
}

function outcomeLogFor(obsId) {
  return db().prepare('SELECT * FROM obs_outcome_log WHERE obs_id=? ORDER BY ts ASC, id ASC')
    .all(Number(obsId))
}

// ------------------------------------------------------------ wykres planu
// D3 PLAN: swiece z dysku + poziomy planu + strefa POI.
// ZASADA: swiece i wskazniki liczone SA w API — UI tylko rysuje.

const _candleCache = new Map()   // token|tf -> {ts, rows}
const CANDLE_CACHE_TTL = 60 * 1000

function candleFile(token, tf) {
  return path.join(DATA_DIR, String(token), 'perp', 'hyperliquid', String(tf), 'data.json')
}

// Surowe swiece z dysku (bez cache) — format data.json: [ts, o, h, l, c, v, forming]
function readCandlesRaw(token, tf) {
  const f = candleFile(token, tf)
  if (!fs.existsSync(f)) return null
  let raw
  try { raw = JSON.parse(fs.readFileSync(f, 'utf-8')) } catch { return null }
  if (!Array.isArray(raw) || !raw.length) return null
  // kolumna 6 = flaga 'forming' (niedomkniety bar) — engines ja dropuja
  const rows = raw
    .filter(r => Array.isArray(r) && r.length >= 5 && !(r.length >= 7 && r[6] === 1))
    .map(r => [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[5] || 0)])
  return rows.length ? rows : null
}

// Swiece z cache (60 s) — lista 807 obserwacji nie moze czytac dysku w kazdym rysie
function loadCandles(token, tf) {
  const key = `${String(token)}|${String(tf)}`
  const hit = _candleCache.get(key)
  const now = Date.now()
  if (hit && now - hit.ts < CANDLE_CACHE_TTL) return hit.rows
  const rows = readCandlesRaw(token, tf)
  if (!rows) return null
  _candleCache.set(key, { ts: now, rows })
  return rows
}

// RSI Wildera (14) — identycznie jak observations/observations_sources.py
function rsiWilder(closes, p = 14) {
  const n = closes.length
  const out = new Array(n).fill(null)
  if (n <= p) return out
  const up = [], dn = []
  for (let i = 1; i < n; i++) {
    const d = closes[i] - closes[i - 1]
    up.push(d > 0 ? d : 0)
    dn.push(d < 0 ? -d : 0)
  }
  let au = 0, ad = 0
  for (let i = 0; i < p; i++) { au += up[i]; ad += dn[i] }
  au /= p; ad /= p
  out[p] = 100 - 100 / (1 + (ad > 0 ? au / ad : 1e12))
  for (let i = p + 1; i < n; i++) {
    au = (au * (p - 1) + up[i - 1]) / p
    ad = (ad * (p - 1) + dn[i - 1]) / p
    out[i] = 100 - 100 / (1 + (ad > 0 ? au / ad : 1e12))
  }
  return out
}

function num(v) {
  if (v === null || v === undefined) return null
  const f = Number(v)
  return Number.isFinite(f) ? f : null
}

// TF planu dla obserwacji: context_json.plan_tf (zapisane przez plan_apply.py),
// a gdy brak — mapa TF obserwacji -> TF prezentacji.
function planTfFor(obs, ctx) {
  const fromCtx = String(ctx.plan_tf || '').trim()
  if (CHART_TF_ALLOWED.includes(fromCtx)) return fromCtx
  const mapped = PLAN_TF_MAP[String(obs.tf || '').trim()]
  return CHART_TF_ALLOWED.includes(mapped) ? mapped : '1h'
}

/* --------------------------------------------------- OKNO ZYCIA PLANU (TTL)
 * Lustro `observations/run_observations.py::
 * _plan_expires()` / `_tf_ms()` i `observations_core.TTL_BARS` (= 40, to samo
 * w plan_core.TTL_BARS). Dzieki temu `expires_ts` zlecenia zatwierdzonego
 * z API ma DOKLADNIE ta sama wartosc, ktora dalby Python w kolejce
 * (`paper_review_sync`) — inaczej ten sam setup wygasalby w innym momencie
 * zaleznie od tego, kto go zakolejkowal.
 */
const TF_MS = {
  '15m': 900000, '30m': 1800000, '1h': 3600000, '2h': 7200000,
  '3h': 10800000, '4h': 14400000, '8h': 28800000, '1d': 86400000,
}
const TTL_BARS = 40   // observations_core.TTL_BARS / plan_core.TTL_BARS

/** czas w ms: przyjmuje sekundy (<1e12) i milisekundy (konwencja context_json) */
function toMs(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || !n) return null
  return n < 1e12 ? n * 1000 : n
}

/** koniec okna zycia planu (ms) — jak `_plan_expires` w Pythonie; null gdy brak danych */
function planExpiresFor(ctx, tf) {
  const c = ctx || {}
  let v = toMs(c.plan_expires_ts)
  if (v) return v
  const plan = (c.plan && typeof c.plan === 'object') ? c.plan : {}
  v = toMs(plan.plan_expires_ts)
  if (v) return v
  const ts = toMs(plan.plan_ts != null ? plan.plan_ts : c.plan_ts)
  const step = TF_MS[String(tf || '').trim().toLowerCase()]
  if (ts && step) return ts + TTL_BARS * step
  return null
}

/** Poziomy PLANU silnika z context_json — JEDNA precedencja dla Pulpitu,
 *  wykresu bocznego (`buildChart`) i zatwierdzenia PM (`/paper/accept`). */
function planLevelsFor(ctx) {
  const c = ctx || {}
  const planObj = (c.plan && typeof c.plan === 'object') ? c.plan : {}
  const tgtPrices = Array.isArray(c.targets)
    ? c.targets.map(t => num(t && t.price)).filter(v => v != null)
    : []
  return {
    entry_trigger: num(c.entry_trigger) ?? num(planObj.entry_trigger),
    entry_limit: num(c.entry_limit) ?? num(planObj.proximal),
    entry: num(c.entry) ?? num(c.entry_limit) ?? num(planObj.entry),
    sl: num(c.sl) ?? num(c.invalidation) ?? num(planObj.sl),
    tp: num(c.tp),
    tp1: tgtPrices.length ? tgtPrices[0] : (num(planObj.tp1) ?? num(c.tp)),
    tp2: tgtPrices.length > 1 ? tgtPrices[1] : num(planObj.tp2),
    invalidation: num(c.invalidation),
  }
}

/** Pierwsza swieca PO obserwacji, ktorej knot dotyka triggera.
 *  Jedna logika dla markera `trigger_touch` i dla jawnych pol
 *  `trigger_hit_ts` / `trigger_hit_tf` (etykieta CZEKA / ZALICZONY na wykresie)
 *  — nie liczymy tego samego dwa razy roznymi warunkami.
 *  Zwraca bar `[ts, o, h, l, c, v]` albo null. */
function triggerHitBar(slice, trigger, obsTs) {
  const trig = num(trigger)
  if (trig == null) return null
  for (const c of slice || []) {
    if (c[2] >= trig || c[3] <= trig) {   // high >= trigger (SHORT) lub low <= trigger (LONG)
      if (!obsTs || c[0] >= obsTs) return c
    }
  }
  return null
}

/* --------------------------------------------- PM LEVEL OVERRIDES (t_bc647a5f)
 * Artem przesuwa linie Entry/SL/TP1/TP2 myszka na wykresie — kazde puszczenie
 * linii zapisuje skorygowane poziomy TEGO setupu, zeby Bill i system widzieli
 * feedback od razu.
 *
 * Zasady:
 *  - Zapis append-only do `obs_level_overrides` (audyt: kto/kiedy/jaka geometria)
 *    + odbicie w `observations.context_json.levels_override` (czytane przez UI,
 *    Pulpit i narzedzia Billa bez nowego JOIN-a).
 *  - NIE dotykamy planow silnikow (plan_log/plans/candidates) ani paper tradingu:
 *    korekta PM jest warstwa OPINII, nie zmiana planu. Ranking setupow bez zmian.
 *  - Rozliczonej obserwacji (outcome != NULL) poziomow NIE zmieniamy — 409.
 *  - Geometria side-aware: LONG sl < entry < tp1 <= tp2, SHORT odwrotnie.
 */
function ensureOverrideTable(con) {
  con.exec(`CREATE TABLE IF NOT EXISTS obs_level_overrides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    obs_id INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    entry REAL, sl REAL, tp1 REAL, tp2 REAL,
    rr_tp1 REAL, rr_tp2 REAL,
    direction TEXT,
    source TEXT NOT NULL DEFAULT 'chart_drag',
    note TEXT
  )`)
  con.exec('CREATE INDEX IF NOT EXISTS idx_olo_obs ON obs_level_overrides(obs_id, ts DESC)')
}

/** RR dla strony: |TP-entry| / |entry-SL| (null gdy geometria niepełna/ujemna) */
function calcRr(direction, entry, sl, tp) {
  const e = num(entry), s = num(sl), t = num(tp)
  if (e == null || s == null || t == null) return null
  const risk = Math.abs(e - s)
  if (!(risk > 0)) return null
  const dirOk = String(direction || '').toUpperCase() === 'SHORT'
    ? (t <= e && s > e)
    : (t >= e && s < e)
  if (!dirOk) return null
  return Math.abs(t - e) / risk
}

/** ostatni zapis korekty dla obserwacji (null gdy brak) */
function readOverride(con, obsId) {
  ensureOverrideTable(con)
  const r = con.prepare(
    'SELECT * FROM obs_level_overrides WHERE obs_id=? ORDER BY ts DESC, id DESC LIMIT 1'
  ).get(Number(obsId))
  return r ? overrideRow(r) : null
}

function overrideRow(r) {
  if (!r) return null
  return {
    id: Number(r.id),
    obs_id: Number(r.obs_id),
    ts: Number(r.ts),
    ts_iso: new Date(Number(r.ts)).toISOString(),
    entry: num(r.entry), sl: num(r.sl), tp1: num(r.tp1), tp2: num(r.tp2),
    rr_tp1: num(r.rr_tp1), rr_tp2: num(r.rr_tp2),
    direction: r.direction || null,
    source: r.source || null,
    note: r.note || null,
  }
}

/** Czy kolejka przegladu (paper_orders) istnieje — czytamy tylko sqlite_master.
 *  `listSetups` chodzi co 45 s, wiec NIE tworzymy tu tabeli (zero DDL na poll). */
function paperOrdersTableExists(con) {
  try {
    return !!con.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_orders'").get()
  } catch (e) { return false }
}

/**
 * Stan przegladu PM dla listy obs_id — JEDNO zapytanie (UNIQUE(obs_id) daje 1:1).
 * karta t_4591b29c: `review_status` / `review_ts` w wierszach TOP Pulpitu.
 * `review_ts`: po decyzji PM → reviewed_ts, w kolejce → created_ts („od kiedy").
 */
function reviewByIds(con, ids) {
  const out = {}
  const list = [...new Set((ids || []).map(Number).filter(Number.isFinite))]
  if (!list.length || !paperOrdersTableExists(con)) return out
  const rows = con.prepare(
    `SELECT id, obs_id, status, reviewed_ts, created_ts
       FROM paper_orders WHERE obs_id IN (${list.map(() => '?').join(',')})`
  ).all(...list)
  for (const r of rows) {
    const reviewed = r.reviewed_ts == null ? null : Number(r.reviewed_ts)
    const created = r.created_ts == null ? null : Number(r.created_ts)
    out[Number(r.obs_id)] = {
      order_id: Number(r.id),
      status: r.status,
      review_ts: reviewed != null ? reviewed : created,
      reviewed_ts: reviewed,
      created_ts: created,
    }
  }
  return out
}

/** korekty dla listy obserwacji — JEDNO zapytanie (bez N+1) */
function overridesByIds(con, ids) {
  const out = {}
  const list = (ids || []).map(Number).filter(Number.isFinite)
  if (!list.length) return out
  ensureOverrideTable(con)
  const rows = con.prepare(
    `SELECT * FROM obs_level_overrides WHERE obs_id IN (${list.map(() => '?').join(',')})
     ORDER BY ts ASC, id ASC`
  ).all(...list)
  for (const r of rows) out[Number(r.obs_id)] = overrideRow(r)   // rosnąco => ostatni wygrywa
  return out
}

/** walidacja geometrii korekty; zwraca {ok, error, levels} */
function validateOverride(direction, body) {
  const entry = num(body.entry)
  const sl = num(body.sl)
  const tp1 = num(body.tp1)
  const tp2 = num(body.tp2)
  const given = { entry, sl, tp1, tp2 }
  if (!Object.values(given).some(v => v != null)) return { ok: false, error: 'brak poziomow w zadaniu' }
  for (const [k, v] of Object.entries(given)) {
    if (v != null && !(v > 0)) return { ok: false, error: `poziom ${k} musi byc > 0` }
  }
  const short = String(direction || '').toUpperCase() === 'SHORT'
  const bad = []
  if (entry != null && sl != null) {
    if (short ? !(sl > entry) : !(sl < entry)) bad.push(`SL po zlej stronie wejscia (${short ? 'SHORT: SL > entry' : 'LONG: SL < entry'})`)
  }
  if (entry != null && tp1 != null) {
    if (short ? !(tp1 <= entry) : !(tp1 >= entry)) bad.push(`TP1 po zlej stronie wejscia (${short ? 'SHORT: TP1 <= entry' : 'LONG: TP1 >= entry'})`)
  }
  if (tp1 != null && tp2 != null) {
    if (short ? !(tp2 <= tp1) : !(tp2 >= tp1)) bad.push('drabinka TP odwrocona (TP2 blizej wejscia niz TP1)')
  }
  if (bad.length) return { ok: false, error: bad.join(' · '), levels: given }
  return { ok: true, levels: given }
}

/* ------------------------------------------- SANITY GEOMETRII TP/SL (t_75f566f6)
 * Ten sam prog co observations/geometry_sanity.py — JEDEN plik konfigu
 * (observations/geometry_config.json), zero progow zaszytych w kodzie.
 *
 *  - TP: |tp - entry| <= max_tp_mult(tf) * ATR(tf)  -> TP jest PRZYCINANY
 *        + warning "TP przyciete (ATR)" (setup zostaje).
 *  - TP: dodatkowo |tp - entry| <= max_rr * |entry - SL| -> zero RR > 20.
 *  - SL: |sl - entry| / entry <= max_sl_pct(tf) -> warning "SL za szeroki"
 *        (SL NIE jest przycinany — to struktura).
 *  - RR liczony PO sanity; RR_tp1 < min_rr -> "slaba geometria" (T0, nie alert,
 *        paper NIE otwiera zlecenia na takiej geometrii).
 */
const GEOM_CFG_PATH = process.env.OBS_GEOM_CONFIG
  || path.join(OBS_DIR, 'geometry_config.json')
const GEOM_DEFAULTS = {
  min_rr: 1.0,
  max_rr: 20.0,
  min_risk_pct: 0.0001,
  max_tp_mult: { '1w': 3.0, '1d': 3.0, default: 4.0 },
  max_sl_pct: { '1w': 0.25, '1d': 0.25, default: 0.10 },
  max_tp_pct: { '1w': null, '1d': null, default: null },
}
let _geomCfgCache = null
export function geomConfig() {
  if (_geomCfgCache) return _geomCfgCache
  const cfg = JSON.parse(JSON.stringify(GEOM_DEFAULTS))
  try {
    const raw = JSON.parse(fs.readFileSync(GEOM_CFG_PATH, 'utf8'))
    for (const [k, v] of Object.entries(raw || {})) {
      if (k.startsWith('_')) continue
      if (['max_tp_mult', 'max_sl_pct', 'max_tp_pct'].includes(k) && v && typeof v === 'object') {
        Object.assign(cfg[k], v)
      } else if (k === 'min_rr' || k === 'max_rr' || k === 'min_risk_pct') {
        const f = Number(v)
        if (Number.isFinite(f)) cfg[k] = f
      }
    }
  } catch (e) { /* brak pliku -> domyslne */ }
  _geomCfgCache = cfg
  return cfg
}
function geomTfLimits(tf, cfg) {
  const key = String(tf || '').trim().toLowerCase()
  const pick = (table, fb) => {
    let v = Number(table ? table[key] : NaN)
    if (!Number.isFinite(v)) v = Number(table ? table.default : NaN)
    if (!Number.isFinite(v)) v = fb
    return v
  }
  // UWAGA: `Number(null)` = 0 — brak limitu (null) NIE moze byc limitem 0.
  const tpTable = cfg.max_tp_pct || {}
  const tpRaw = tpTable[key] != null ? tpTable[key] : tpTable.default
  const tpPct = tpRaw == null ? null : Number(tpRaw)
  return {
    mult: pick(cfg.max_tp_mult, 4.0),
    slPct: pick(cfg.max_sl_pct, 0.10),
    tpPct: Number.isFinite(tpPct) ? tpPct : null,
  }
}
/**
 * Sanity geometrii poziomow (Node). Zwraca
 * { levels, warnings, weak, rr1, rr2 } — levels ma PRZYCIETE TP,
 * RR liczone PO sanity.
 */
export function sanitizeGeometryLevels(direction, levels, atr, tf) {
  const cfg = geomConfig()
  const lim = geomTfLimits(tf, cfg)
  const short = String(direction || '').toUpperCase() === 'SHORT'
  const e = num(levels.entry)
  const s = num(levels.sl)
  const a = num(atr)
  const warnings = []
  const out = {
    entry: e,
    sl: s,
    tp1: num(levels.tp1),
    tp2: num(levels.tp2),
  }
  if (e == null || e <= 0) {
    return { levels: out, warnings, weak: false, rr1: null, rr2: null }
  }
  let cap = null
  if (a != null && a > 0) cap = lim.mult * a
  if (lim.tpPct != null) {
    const pLim = lim.tpPct * e
    cap = cap == null ? pLim : Math.min(cap, pLim)
  }
  const clipTp = (price) => {
    if (price == null || cap == null) return price
    if (Math.abs(price - e) <= cap + 1e-12) return price
    if (!warnings.includes('TP przyciete (ATR)')) warnings.push('TP przyciete (ATR)')
    return short ? (e - cap) : (e + cap)
  }
  out.tp1 = clipTp(out.tp1)
  out.tp2 = clipTp(out.tp2)
  // `degenerate` = ryzyko policzalne, ale bez sensu (SL przyklejony do entry,
  // zwykle przez zaokraglenie ceny) -> RR niepoliczalne / astronomiczne.
  let degenerate = false
  let risk = null
  if (s != null) {
    risk = Math.abs(e - s)
    const minRiskPct = Number(cfg.min_risk_pct)
    if (!(risk > 0)) degenerate = true
    else if (Number.isFinite(minRiskPct) && minRiskPct > 0 && (risk / e) < minRiskPct) degenerate = true
  }
  // limit RR: TP nie dalej niz max_rr * risk.
  // UWAGA: przy `degenerate` ten limit KASOWALBY TP na sam entry (risk ~0),
  // wiec go pomijamy — taki wiersz i tak nie jest alertem (weak).
  if (s != null && !degenerate) {
    if (risk > 0 && Number.isFinite(cfg.max_rr)) {
      const rrCap = cfg.max_rr * risk
      for (const k of ['tp1', 'tp2']) {
        const v = out[k]
        if (v == null) continue
        if (Math.abs(v - e) > rrCap + 1e-12) {
          out[k] = short ? (e - rrCap) : (e + rrCap)
          if (!warnings.includes('TP przyciete (ATR)')) warnings.push('TP przyciete (ATR)')
        }
      }
    }
  }
  // drabina monotoniczna
  if (out.tp1 != null && out.tp2 != null) {
    if (short ? out.tp2 >= out.tp1 : out.tp2 <= out.tp1) out.tp2 = null
  }
  if (s != null && Math.abs(s - e) / e > lim.slPct + 1e-12) {
    if (!warnings.includes('SL za szeroki')) warnings.push('SL za szeroki')
  }
  const rr1 = degenerate ? null : calcRr(direction, out.entry, out.sl, out.tp1)
  const rr2 = degenerate ? null : calcRr(direction, out.entry, out.sl, out.tp2)
  const weak = (rr1 != null && rr1 < (cfg.min_rr || 1.0)) || degenerate
  return { levels: out, warnings, weak, rr1, rr2, degenerate }
}

/** poziomy efektywne: korekta PM wygrywa nad planem silnika (pole po polu) */
function applyOverride(levels, ovr) {
  if (!ovr) return levels
  const pick = (k, base) => (ovr[k] != null ? ovr[k] : base)
  return {
    ...levels,
    entry: pick('entry', levels.entry),
    entry_trigger: pick('entry', levels.entry_trigger),
    sl: pick('sl', levels.sl),
    tp1: pick('tp1', levels.tp1),
    tp2: pick('tp2', levels.tp2),
  }
}

// Buduje pelny payload wykresu dla obserwacji
function buildChart(obs, opts = {}) {
  const ctx = obs.context_json || {}
  const bars = Math.min(Math.max(Number(opts.bars) || 120, 20), 500)
  const tf = CHART_TF_ALLOWED.includes(String(opts.tf || '')) ? String(opts.tf) : planTfFor(obs, ctx)

  // Swiece: plan_tf -> obs.tf -> 1h (fallback gdy brak pliku)
  let all = null
  for (const t of [tf, String(obs.tf || ''), '1h']) {
    if (!CHART_TF_ALLOWED.includes(t)) continue
    const rows = loadCandles(obs.token, t)
    if (rows && rows.length) { all = rows; break }
  }
  if (!all) {
    return { error: 'brak danych swiec dla ' + obs.token, token: obs.token, tf, candles: [] }
  }

  const closes = all.map(r => r[4])
  const rsiFull = rsiWilder(closes, 14)
  const slice = all.slice(-bars)
  const rsiSlice = rsiFull.slice(-slice.length)

  const candles = slice.map((r, i) => [r[0], r[1], r[2], r[3], r[4], r[5]])
  const last = slice[slice.length - 1]
  const price = last ? last[4] : null

  // Poziomy planu (z context_json — zrodlo: plan_apply.py)
  // Karta t_bc647a5f: wykres boczny rysuje Entry/Trigger, SL, TP1, TP2 i cene
  // teraz — dlatego `levels` niesie KOMPLET poziomow, wyliczony TA SAMA
  // precedencja co `setupRow()` (Pulpit) i co zatwierdzenie PM (`/paper/accept`).
  // UI nie sklada poziomow samo, inaczej linia na wykresie i liczba w tabeli
  // moglyby sie rozjechac.
  const planLevels = planLevelsFor(ctx)
  // Korekta PM (przeciagniete linie) wygrywa nad planem silnika.
  const ovr = opts.override !== undefined ? opts.override : readOverride(db(), obs.id)
  const levels = applyOverride(planLevels, ovr)
  // Strefa POI
  let zLow = num(ctx.zone_low)
  let zHigh = num(ctx.zone_high)
  if (zLow === null) zLow = num(ctx.proximal)
  if (zHigh === null) zHigh = num(ctx.distal)
  if (zLow !== null && zHigh !== null && zLow > zHigh) { const t = zLow; zLow = zHigh; zHigh = t }
  const zone = (zLow === null || zHigh === null) ? null : { low: zLow, high: zHigh }

  // Magnesy plynnosci TP1/TP2/TP3 (plan_core) — rysowane jako poziomy
  const targets = Array.isArray(ctx.targets)
    ? ctx.targets.map(t => ({ label: t.label, price: num(t.price), rr: num(t.rr), source: t.source }))
      .filter(t => t.price !== null)
    : []

  // Markery: obserwacja (mapowana na bar) + dotkniecie triggera po obserwacji
  const markers = []
  const obsTs = Number(obs.ts) || null
  if (obsTs) {
    let obsBarTs = slice[0][0]
    for (const c of slice) { if (c[0] <= obsTs) obsBarTs = c[0]; else break }
    markers.push({ ts: obsBarTs, type: 'observation', obs_ts: obsTs })
  }
  const trig = levels.entry_trigger
  const hitBar = triggerHitBar(slice, trig, obsTs)
  if (hitBar) markers.push({ ts: hitBar[0], type: 'trigger_touch' })

  return {
    id: obs.id,
    token: obs.token,
    tf: obs.tf,
    plan_tf: tf,
    direction: obs.direction,
    plan_state: ctx.plan_state || null,
    // karta t_c8ae21c9: stan TRIGGERA (nie mylic z plan_state!) — czy knot
    // dotknal linii Entry/Trigger po obserwacji. UI rysuje przy linii
    // `CZEKA` albo `ZALICZONY <godz>`; liczone TA SAMA funkcja co marker.
    trigger_hit_ts: hitBar ? Number(hitBar[0]) : null,
    trigger_hit_tf: hitBar ? tf : null,
    // karta t_4356016a: czy limit (poziom Entry, ktory PM widzi na wykresie)
    // stoi PO ZLEJ STRONIE RYNKU — czyli czy „Akceptuję" uzbroi limit, ktory
    // bylby takerem. Werdykt liczony TA SAMA regula co skaner (close ostatniej
    // swiecy domknietej PRZED teraz, TF obserwacji = TF zlecenia), wiec UI nie
    // musi znac zadnej semantyki post-only — tylko rysuje ostrzezenie.
    post_only: postOnlyVerdict({
      token: obs.token, tf: String(obs.tf || ''), direction: obs.direction,
      entry: levels.entry, now: Date.now(),
    }),
    // rozliczona obserwacja = nie da sie jej zatwierdzic (przycisk nieaktywny)
    outcome: obs.outcome != null ? obs.outcome : null,
    activation_cond: ctx.activation_cond || null,
    rr_at_trigger: num(ctx.rr_at_trigger),
    dist_to_trigger_pct: num(ctx.dist_to_trigger_pct),
    plan_price: num(ctx.plan_price),
    price_now: price,
    last_ts: last ? last[0] : null,
    bars: candles.length,
    candles,
    rsi: rsiSlice.map(v => (v === null ? null : Math.round(v * 100) / 100)),
    levels,
    // poziomy z PLANU silnika (bez korekty PM) — UI pokazuje „co bylo w planie"
    plan_levels: planLevels,
    // aktywna korekta PM (dragging na wykresie) + policzone R:R
    override: ovr || null,
    rr: {
      plan_tp1: calcRr(obs.direction, planLevels.entry ?? planLevels.entry_trigger, planLevels.sl, planLevels.tp1),
      plan_tp2: calcRr(obs.direction, planLevels.entry ?? planLevels.entry_trigger, planLevels.sl, planLevels.tp2),
      now_tp1: calcRr(obs.direction, levels.entry ?? levels.entry_trigger, levels.sl, levels.tp1),
      now_tp2: calcRr(obs.direction, levels.entry ?? levels.entry_trigger, levels.sl, levels.tp2),
    },
    zone,
    targets,
    markers,
  }
}

// ------------------------------------------------------------------ report
let _reportCache = { ts: 0, data: null }
function runReport() {
  return new Promise(resolve => {
    const script = path.join(OBS_DIR, 'report.py')
    if (!fs.existsSync(script)) return resolve(null)
    const p = spawn('python3', [script, '--json'], { cwd: OBS_DIR })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d.toString() })
    p.stderr.on('data', d => { err += d.toString() })
    const timer = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, 60000)
    p.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) { console.error('[obs] report exit', code, err.slice(0, 300)); return resolve(null) }
      try { resolve(JSON.parse(out)) } catch (e) { console.error('[obs] report parse', e.message); resolve(null) }
    })
  })
}

async function report(req, res) {
  const fresh = Date.now() - _reportCache.ts < 5 * 60 * 1000
  if (!fresh || !_reportCache.data) {
    const data = await runReport()
    if (data) _reportCache = { ts: Date.now(), data }
  }
  if (!_reportCache.data) return res.status(503).json({ error: 'brak raportu (uruchom <OBS_DIR>/report.py)' })
  res.json(_reportCache.data)
}

// ------------------------------------------------------------------ routes
export function setupObservationsRoutes(app) {
  // /api/v1/observations — alias kontraktu /api/v1/ (SPEC §4, R1): te same pola
  // i ta sama logika co /api/observations. Dodane, nie zmienia istniejacego API.
  app.get(['/observations', '/api/observations', '/api/v1/observations'], (req, res) => {
    try {
      const rows = listObservations(req.query)
      res.json({ rows, counts: counts(), ts: Date.now() })
    } catch (e) {
      res.status(500).json({ error: e.message })
    }
  })

  app.get(['/observations/counts', '/api/observations/counts', '/api/v1/observations/counts'], (req, res) => {
    try { res.json(counts()) } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // ── KROK 8 / D7: setup'y tradera-LLM (display, read-only) ───────────────
  // Zrodlo prawdy = `llm_trader_calls` (D5). Endpoint nic nie liczy od nowa
  // i nic nie zmienia. Brak tabeli / brak werdyktow = pusta lista, nie 500:
  // obserwator musi dzialac takze wtedy, gdy LLM jeszcze nie wystartowal.
  app.get(['/api/v1/setups', '/api/setups', '/setups'], (req, res) => {
    const source = String(req.query.source || 'trader')
    const limit = Math.min(Number(req.query.limit) || 50, 200)
    if (source !== 'trader') {
      return res.json({ ok: true, source, count: 0, setups: [],
        note: 'obslugiwane source: trader' })
    }
    try {
      const rows = db().prepare(
        'SELECT c.id, c.obs_id, c.ts, c.status, c.verdict, c.conviction, c.reason,' +
        ' c.adjustments_json, c.mit_veto_json, c.model, c.variant, c.latency_ms,' +
        ' c.applied, o.token, o.tf, o.direction, o.score_q, o.context_json, o.outcome' +
        ' FROM llm_trader_calls c JOIN observations o ON o.id=c.obs_id' +
        ' ORDER BY c.id DESC LIMIT ?').all(limit)
      const setups = rows.map((r) => {
        let ctx = {}
        try { ctx = JSON.parse(r.context_json || '{}') } catch (e) { ctx = {} }
        const plan = ctx.plan || {}
        const pick = (k) => {
          const v = ctx[k] != null ? ctx[k] : plan[k]
          return v == null ? null : Number(v)
        }
        let adj = {}
        try { adj = JSON.parse(r.adjustments_json || '{}') } catch (e) { adj = {} }
        let veto = {}
        try { veto = JSON.parse(r.mit_veto_json || '{}') } catch (e) { veto = {} }
        return {
          id: r.id, obs_id: r.obs_id, ts: r.ts, token: r.token, tf: r.tf,
          side: String(r.direction || '').toUpperCase(), score_q: r.score_q,
          entry: pick('entry_limit') != null ? pick('entry_limit') : pick('entry'),
          sl: pick('sl'), tp1: pick('tp1'), tp2: pick('tp2'),
          verdict: r.verdict, conviction: r.conviction, reason: r.reason,
          adjustments: adj, mit_veto: veto, model: r.model, variant: r.variant,
          latency_ms: r.latency_ms, applied: r.applied === 1,
          status: r.status, outcome: r.outcome,
        }
      })
      res.json({ ok: true, source: 'trader', count: setups.length, setups })
    } catch (e) {
      res.json({ ok: true, source: 'trader', count: 0, setups: [],
        error_detail: String(e.message || e) })
    }
  })

  // SETUPY OBSERWATORA (karta t_7dc24560) — ranking dla PULPITU: TOP 10/20 ze
  // wszystkich silników + TOP 2–3 per silnik. MUSI być przed `/observations/:id`
  // (inaczej Express dopasuje 'setups' jako id i zwróci 400).
  app.get(['/observations/setups', '/api/observations/setups', '/api/v1/observations/setups'],
    (req, res) => {
      try { res.json(listSetups(req.query)) } catch (e) { res.status(500).json({ error: e.message }) }
    })

  // Statystyki dziennika (karta t_b9bdc077 §5): total / resolved_pct /
  // open_older_than_ttl / by_kind. MUSI byc przed trasą /observations/:id,
  // inaczej Express dopasuje 'stats' jako id i zwroci 400.
  app.get(['/observations/stats', '/api/observations/stats', '/api/v1/observations/stats'],
    (req, res) => {
      try { res.json(observationsStats()) } catch (e) { res.status(500).json({ error: e.message }) }
    })

  // Paper executor (karta t_b9bdc077 §5): pozycje i statystyki.
  app.get(['/paper/positions', '/api/paper/positions', '/api/v1/paper/positions'],
    async (req, res) => {
      try { res.json({ ...(await paperPositionsAsync(req.query)), ts: Date.now() }) } catch (e) {
        res.status(500).json({ error: e.message })
      }
    })

  app.get(['/paper/stats', '/api/paper/stats', '/api/v1/paper/stats'], async (req, res) => {
    try { res.json(await paperStatsAsync(req.query)) } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // Karta t_c718addd: KOLEJKA PRZEGLADU sciezki 'artem_reviewed'.
  // GET czyta (bezpieczne, read-only), POST podejmuje decyzje PM.
  // Aliasy '/paper/orders*' — ta sama kolejnosc co w pozostalych trasach.
  app.get(['/paper/review', '/api/paper/review', '/api/v1/paper/review',
    '/paper/orders', '/api/paper/orders', '/api/v1/paper/orders'], (req, res) => {
    try { res.json(paperReviewList(req.query)) } catch (e) {
      res.status(500).json({ error: e.message }) }
  })

  app.post(['/paper/review/:id', '/api/paper/review/:id', '/api/v1/paper/review/:id'],
    (req, res) => {
      try {
        const id = Number(req.params.id)
        if (!Number.isFinite(id)) {
          return res.status(400).json({ error: 'zly id: ' + req.params.id })
        }
        const out = paperReviewDecide(id, req.body || {})
        res.status(out.status).json(out.body)
      } catch (e) { res.status(500).json({ error: e.message }) }
    })


  // KARTA t_cf594ce5: ARCHIWUM POMINIETYCH + PODSUMOWANIE NIEOBECNOSCI.
  // Oba endpointy read-only (poza DDL migracji kolumn kolejki w ensure...),
  // zeby Pulpit mogl pokazac „co sie stalo" bez zadnej akcji PM.
  app.get(['/paper/archive', '/api/paper/archive', '/api/v1/paper/archive'],
    (req, res) => {
      try { res.json(paperArchive(req.query)) } catch (e) {
        res.status(500).json({ error: e.message }) }
    })

  app.get(['/paper/absence', '/api/paper/absence', '/api/v1/paper/absence'],
    (req, res) => {
      try { res.json(paperAbsenceSummary(req.query)) } catch (e) {
        res.status(500).json({ error: e.message }) }
    })
  // Karta t_c8ae21c9: przycisk „Akceptuję" na wykresie bocznym. Poziomy bierze
  // z body (linie na wykresie, po ewentualnym dragu), a brak pola uzupelnia
  // korekta PM / planem. Tworzy (albo zatwierdza) zlecenie LIMIT POST-ONLY
  // w `paper_orders`; pozycji NIE otwiera — to robi `paper_orders_fill`.
  app.post(['/paper/accept', '/api/paper/accept', '/api/v1/paper/accept'],
    (req, res) => {
      try {
        const out = paperAccept(req.body || {})
        res.status(out.status).json(out.body)
      } catch (e) { res.status(500).json({ error: e.message }) }
    })

  // Raport kalibracyjny (§5/§7). Aliasy /api/report/kalibracja(.json) —
  // do 26.11 zwracaly HTML powloki SPA, bo trasa nie byla zarejestrowana
  // (fallback server.js). Jedno zrodlo prawdy: report.py.
  app.get(['/observations/report', '/api/observations/report',
    '/report/kalibracja', '/api/report/kalibracja', '/api/report/kalibracja.json'], report)

  // D3 PLAN: wykres planu (swiece + poziomy + strefa POI + RSI)
  app.get(['/observations/:id/chart', '/api/observations/:id/chart', '/api/v1/obs/:id/chart'], (req, res) => {
    try {
      const id = Number(req.params.id)
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'zly id: ' + req.params.id })
      const row = db().prepare('SELECT * FROM observations WHERE id=?').get(id)
      if (!row) return res.status(404).json({ error: 'brak obserwacji ' + id })
      const obs = rowToObs(row)
      const chart = buildChart(obs, { bars: req.query.bars, tf: req.query.tf })
      if (chart.error) return res.status(404).json(chart)
      // karta t_c8ae21c9: stan zlecenia tego setupu (badge „w kolejce post-only"
      // po ponownym otwarciu panelu). Read-only — bez DDL na zapytanie UI.
      res.json({ ...chart, paper_order: paperOrderFor(id) })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // Wykres boczny (karta t_bc647a5f): same swiece dla dowolnego (token, tf),
  // bez obserwacji. Zrodlo IDENTYCZNE jak /obs/:id/chart — plik
  // data/<T>/perp/hyperliquid/<tf>/data.json, bar `forming=1` odrzucony,
  // cache 60 s. UI nie czyta dysku, nie liczy swiec.
  app.get(['/candles', '/api/candles', '/api/v1/candles'], (req, res) => {
    try {
      const token = String(req.query.token || '').trim()
      if (!token) return res.status(400).json({ error: 'brak parametru token' })
      const tfReq = String(req.query.tf || '')
      const tf = CHART_TF_ALLOWED.includes(tfReq) ? tfReq : '1h'
      const bars = Math.min(Math.max(Number(req.query.bars) || 300, 20), 1000)
      // k-tokeny (kPEPE/kBONK/...) maja katalogi z malym 'k' — probujemy
      // dokladnej nazwy, potem UPPER, na koncu fallback 1h (jak buildChart).
      const rows = loadCandles(token, tf) || loadCandles(token.toUpperCase(), tf)
        || loadCandles(token, '1h') || loadCandles(token.toUpperCase(), '1h')
      if (!rows || !rows.length) {
        return res.status(404).json({ error: 'brak danych swiec dla ' + token, token, tf, candles: [] })
      }
      const slice = rows.slice(-bars)
      const last = slice[slice.length - 1]
      res.json({
        schema_version: '1.0',
        token, tf, requested_tf: tfReq || null, bars: slice.length,
        last_ts: last ? last[0] : null,
        price_now: last ? last[4] : null,
        candles: slice.map(r => [r[0], r[1], r[2], r[3], r[4], r[5]]),
      })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // KOREKTA POZIOMOW PM z wykresu bocznego (karta t_bc647a5f).
  // Kazde puszczenie linii Entry/SL/TP1/TP2 zapisuje skorygowane poziomy TEGO
  // setupu. Zapis jest append-only (audyt w obs_level_overrides) + odbicie w
  // observations.context_json.levels_override, zeby Pulpit, Obserwacje i
  // narzedzia Billa widzialy feedback od razu, bez czytania nowej tabeli.
  app.post(['/observations/:id/levels', '/api/observations/:id/levels', '/api/v1/obs/:id/levels'],
    (req, res) => {
      try {
        const id = Number(req.params.id)
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'zly id: ' + req.params.id })
        const con = db()
        const row = con.prepare('SELECT * FROM observations WHERE id=?').get(id)
        if (!row) return res.status(404).json({ error: 'brak obserwacji ' + id })
        if (row.outcome != null) {
          return res.status(409).json({
            error: 'obserwacja rozliczona (outcome=' + row.outcome + ') — poziomow nie zmieniamy',
            outcome: row.outcome,
          })
        }
        const obs = rowToObs(row)
        const direction = obs.direction || null
        const prev = readOverride(con, id)
        // Ządanie MUSI nieść choć jeden poziom — puste body nie tworzy wiersza
        // w audycie (inaczej samo otwarcie panelu zaśmiecałoby historię).
        const givenKeys = ['entry', 'sl', 'tp1', 'tp2'].filter(k => req.body[k] != null)
        if (!givenKeys.length) {
          return res.status(400).json({ error: 'brak poziomow w zadaniu (entry/sl/tp1/tp2)' })
        }
        // brak pola w zadaniu = zostaje poprzednia wartosc (drag jednej linii
        // nie kasuje pozostalych poziomow)
        // KARTA t_77ecf736: poziomem odniesienia jest TU DECYZJA PM (uzbrojone
        // zlecenie), potem ostatnia korekta, a na koncu plan silnika — TA SAMA
        // precedencja co `buildChart`/`planLevelsFor`. Wczesniej entry brane
        // bylo z `entry_trigger`, wiec przeciagniecie SAMEGO TP przesuwalo
        // `entry` zlecenia z 6.2884 (V2) na 5.5507 (trigger).
        const liveOrder = activePaperOrder(con, id)
        const planLv = planLevelsFor(obs.context_json || {})
        const envBase = (k) => {
          if (liveOrder && liveOrder[k] != null) return Number(liveOrder[k])
          if (planLv[k] != null) return planLv[k]
          return null
        }
        const pickLvl = (k) => (req.body[k] != null ? req.body[k]
          : (prev && prev[k] != null ? prev[k] : envBase(k)))
        const merged = {
          entry: pickLvl('entry'),
          sl: pickLvl('sl'),
          tp1: pickLvl('tp1'),
          tp2: pickLvl('tp2'),
        }
        // karta t_75f566f6: sanity geometrii — TP przycinamy do limitu ATR
        // (i limitu RR), SL tylko oznaczamy, RR liczymy PO sanity.
        const sanDrag = sanitizeGeometryLevels(direction, merged,
          num((obs.context_json || {}).atr), obs.tf)
        const v = validateOverride(direction, sanDrag.levels)
        if (!v.ok) return res.status(422).json({ error: v.error, levels: v.levels, direction })
        const L = v.levels
        const rr1 = calcRr(direction, L.entry, L.sl, L.tp1)
        const rr2 = calcRr(direction, L.entry, L.sl, L.tp2)
        const ts = Date.now()
        const source = String(req.body.source || 'chart_drag').slice(0, 40)
        const note = req.body.note != null ? String(req.body.note).slice(0, 500) : null

        ensureOverrideTable(con)
        con.exec('BEGIN IMMEDIATE')
        let overrideId = null
        let synced = { synced: false, order_id: null, status: null, order: null }
        try {
          const ins = con.prepare(`INSERT INTO obs_level_overrides
            (obs_id, ts, entry, sl, tp1, tp2, rr_tp1, rr_tp2, direction, source, note)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, ts, L.entry, L.sl, L.tp1, L.tp2, rr1, rr2, direction, source, note)
          overrideId = Number(ins.lastInsertRowid)
          const payload = JSON.stringify({
            entry: L.entry, sl: L.sl, tp1: L.tp1, tp2: L.tp2,
            rr_tp1: rr1, rr_tp2: rr2, ts, source, direction,
            geom_warnings: sanDrag.warnings,
            geom_label: sanDrag.weak ? 'slaba geometria' : null,
          })
          con.prepare(`UPDATE observations SET context_json = json_set(
              COALESCE(NULLIF(context_json,''), '{}'),
              '$.levels_override', json(?),
              '$.levels_override_ts', ?
            ) WHERE id=?`).run(payload, ts, id)
          // karta t_77ecf736: korekta linii MUSI trafic do niezrealizowanego
          // zlecenia PM w tej samej transakcji — inaczej zlecenie czeka na
          // cene z geometria, ktorej PM juz nie chce.
          // karta t_75f566f6: przy "slabej geometrii" (RR_tp1 < 1.0 po sanity)
          // zlecenia NIE synchronizujemy — paper nie moze otworzyc pozycji na
          // takiej geometrii (korekta i tak zostaje w audycie).
          if (!sanDrag.weak) {
            synced = syncPaperOrderLevels(con, id, L, { rr1, rr2, overrideId, now: ts })
          }
          con.exec('COMMIT')
        } catch (e) {
          try { con.exec('ROLLBACK') } catch { /* ignore */ }
          throw e
        }

        const ovr = readOverride(con, id)
        const fresh = rowToObs(con.prepare('SELECT * FROM observations WHERE id=?').get(id))
        const chart = buildChart(fresh, { bars: req.query.bars, tf: req.query.tf, override: ovr })
        res.json({
          ok: true,
          obs_id: id,
          override: ovr,
          levels: chart.levels || L,
          rr: chart.rr || { now_tp1: rr1, now_tp2: rr2 },
          // stan zlecenia PM po synchronizacji (null = brak zlecenia/droga 'auto')
          paper_order: synced.order || paperOrderFor(id),
          paper_order_synced: !!synced.synced,
          note: synced.synced
            ? 'korekta PM zapisana — niezrealizowane zlecenie PM zsynchronizowane'
            : 'korekta PM zapisana — brak niezrealizowanego zlecenia PM (auto bez zmian)',
        })
      } catch (e) { res.status(500).json({ error: e.message }) }
    })

  // odczyt korekty (dla UI/Billa): ostatni zapis + historia
  app.get(['/observations/:id/levels', '/api/observations/:id/levels', '/api/v1/obs/:id/levels'],
    (req, res) => {
      try {
        const id = Number(req.params.id)
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'zly id: ' + req.params.id })
        const con = db()
        const row = con.prepare('SELECT id, token, tf, direction, outcome FROM observations WHERE id=?').get(id)
        if (!row) return res.status(404).json({ error: 'brak obserwacji ' + id })
        ensureOverrideTable(con)
        const hist = con.prepare(
          'SELECT * FROM obs_level_overrides WHERE obs_id=? ORDER BY ts DESC, id DESC LIMIT 50'
        ).all(id).map(overrideRow)
        res.json({ obs_id: id, token: row.token, tf: row.tf, direction: row.direction, override: hist[0] || null, history: hist })
      } catch (e) { res.status(500).json({ error: e.message }) }
    })

  app.get(['/observations/:id', '/api/observations/:id'], (req, res) => {
    try {
      const id = Number(req.params.id)
      const row = db().prepare('SELECT * FROM observations WHERE id=?').get(id)
      if (!row) return res.status(404).json({ error: 'brak obserwacji ' + id })
      const obs = rowToObs(row)
      res.json({
        ...obs,
        comments: commentsFor(id),
        outcome_log: outcomeLogFor(id),
      })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  app.post(['/observations', '/api/observations'], (req, res) => {
    try {
      const b = req.body || {}
      // token 1:1 jak w silniku (HIP-3: kSHIB, nie KSHIB) — upper() niszczy tickery
      const token = String(b.token || '').trim()
      const tf = String(b.tf || '').trim()
      const direction = String(b.direction || '').trim().toUpperCase()
      const source = String(b.source || 'engine')
      if (!token || !tf || !direction) {
        return res.status(400).json({ error: 'wymagane: token, tf, direction' })
      }
      const stage = Number(b.stage || 0)
      let kind = String(b.kind || '').trim()
      if (!kind) kind = KIND_BY_STAGE[stage] || 'struktura'
      if (!VALID_KIND.includes(kind)) return res.status(400).json({ error: 'zly kind: ' + kind })
      if (!['engine', 'bill', 'pm'].includes(source)) return res.status(400).json({ error: 'zly source: ' + source })

      // C1: deduplikacja per (token, tf, direction) — BEZ etapu.
      // wyjatkiem sa notatki PM (kind='notatka_pm') — one nie tworza listy setupow
      if (kind !== 'notatka_pm') {
        const prev = db().prepare(
          'SELECT * FROM observations WHERE token = ? COLLATE NOCASE AND tf=? AND direction=? ORDER BY ts DESC, id DESC'
        ).all(token, tf, direction).map(rowToObs)
        if (prev.length) {
          const last = prev[0]
          if (!last.outcome) {
            // nierozliczona blokuje, chyba ze nowa obserwacja AWANSUJE etap
            if (!(stage > Number(last.stage || 0))) {
              return res.status(409).json({
                error: `istnieje nierozliczona obserwacja (etap ${last.stage}) tej samej trojki`,
                observation_id: last.id,
              })
            }
          } else {
            const ageH = (Date.now() - last.ts) / 3600000
            if (ageH < COOLDOWN_H) {
              return res.status(409).json({ error: `cooldown ${ageH.toFixed(1)}h < ${COOLDOWN_H}h`, observation_id: last.id })
            }
          }
        }
      }

      const ctx = b.context && typeof b.context === 'object' ? b.context : {}
      // INT-3 (t_a776cf18): KAZDY nowy wiersz ma provenance. Ten endpoint to
      // wpis czlowieka/API, wiec domyslnie 'manual'; gdy kontekst niesie
      // candidate_id/plan_run_id, wygrywa regula z danych (ta sama co ingest).
      if (!ctx.provenance) {
        const p = provenanceOf(null, ctx, source)
        ctx.provenance = PROVENANCE_VALUES.includes(p) ? p : 'manual'
      }
      const info = db().prepare(
        'INSERT INTO observations (ts, kind, source, token, tf, direction, stage, score_q, context_json, status)'
        + ' VALUES (?,?,?,?,?,?,?,?,?,?)'
      ).run(
        Number(b.ts || Date.now()), kind, source, token, tf, direction, stage,
        b.score_q === undefined || b.score_q === null ? null : Number(b.score_q),
        JSON.stringify(ctx), b.status && VALID_STATUS.includes(b.status) ? b.status : 'nowa'
      )
      const newId = Number(info.lastInsertRowid)
      // C1: nowa obserwacja zastepuje starsze NIEROZLICZONE tej samej trojki
      // (plan_state=SUPERSEDED + superseded_by). Stare wiersze zostaja w bazie.
      if (newId && kind !== 'notatka_pm') {
        try {
          const older = db().prepare(
            'SELECT id, context_json FROM observations WHERE token = ? COLLATE NOCASE'
            + ' AND tf=? AND direction=? AND id<>? AND outcome IS NULL'
          ).all(token, tf, direction, newId)
          const nowMs = Date.now()
          const upd = db().prepare('UPDATE observations SET context_json=? WHERE id=?')
          for (const r of older) {
            const c = parseCtx(r.context_json)
            if (String(c.plan_state || '').toUpperCase() === 'SUPERSEDED'
              && Number(c.superseded_by || 0) === newId) continue
            c.plan_state = 'SUPERSEDED'
            c.superseded_by = newId
            c.superseded_ts = nowMs
            c.plan_reason = `zastapiona nowsza obserwacja #${newId} tej samej trojki`
            upd.run(JSON.stringify(c), Number(r.id))
          }
        } catch (e) {
          console.error('[observations] supersede:', e.message)
        }
      }
      res.json({ ok: true, id: newId })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  app.post(['/observations/:id/comments', '/api/observations/:id/comments'], (req, res) => {
    try {
      const id = Number(req.params.id)
      const b = req.body || {}
      const author = String(b.author || 'pm').trim() || 'pm'
      const body = String(b.body || '')
      const [tags, bad] = validateTags(b.tags)
      if (!body && !tags.length) return res.status(400).json({ error: 'pusty komentarz' })
      const obs = db().prepare('SELECT id FROM observations WHERE id=?').get(id)
      if (!obs) return res.status(404).json({ error: 'brak obserwacji ' + id })
      const info = db().prepare(
        'INSERT INTO obs_comments (obs_id, author, ts, body, tags) VALUES (?,?,?,?,?)'
      ).run(id, author, Date.now(), body, JSON.stringify(tags))
      // komentarz NIE zmienia poziomow — tylko licznik i status
      db().prepare(
        "UPDATE observations SET comment_count = comment_count + 1,"
        + " status = CASE WHEN status='nowa' THEN 'skomentowana' ELSE status END WHERE id=?"
      ).run(id)
      res.json({ ok: true, id: Number(info.lastInsertRowid), tags, unknown_tags: bad })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  app.put(['/observations/comments/:cid', '/api/observations/comments/:cid'], (req, res) => {
    try {
      const cid = Number(req.params.cid)
      const b = req.body || {}
      const author = String(b.author || 'pm')
      const row = db().prepare('SELECT * FROM obs_comments WHERE id=?').get(cid)
      if (!row) return res.status(404).json({ error: 'brak komentarza ' + cid })
      if (row.author !== author) return res.status(403).json({ error: 'mozesz edytowac tylko wlasny komentarz' })
      const [tags, bad] = validateTags(b.tags === undefined ? parseTags(row.tags) : b.tags)
      db().prepare('UPDATE obs_comments SET body=?, tags=?, edited=1 WHERE id=?')
        .run(b.body === undefined ? row.body : String(b.body), JSON.stringify(tags), cid)
      res.json({ ok: true, id: cid, tags, unknown_tags: bad })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // KROK 9 / STATUS-ALIAS: frontend wola /api/v1/... — bez tego aliasu
  // PATCH konczyl sie 404 not_found i 'Odrzucam' nie zapisywal decyzji.
  app.patch(['/observations/:id/status', '/api/observations/:id/status',
    '/api/v1/observations/:id/status'], (req, res) => {
    try {
      const id = Number(req.params.id)
      const b = req.body || {}
      let status = String(b.status || '')
      if (b.action) status = QUICK_ACTIONS[String(b.action)] || ''
      if (!VALID_STATUS.includes(status)) return res.status(400).json({ error: 'nieznany status: ' + status })
      const obs = db().prepare('SELECT id FROM observations WHERE id=?').get(id)
      if (!obs) return res.status(404).json({ error: 'brak obserwacji ' + id })
      db().prepare('UPDATE observations SET status=? WHERE id=?').run(status, id)
      res.json({ ok: true, id, status })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // ══════════════════════════════════════════════════════════════════════
  // SPIECIE SCREENERA (t_e71e552f): kontekst rynkowy JEDNEGO tokenu.
  // Jedno zrodlo prawdy = te same endpointy, ktore karmia tabele RYNEK
  // (/metrics-bulk dla 24h%/Vol/vsBTC, /oi-all dla OI) + /money-flow dla
  // sektora. UI NIE liczy tych liczb samodzielnie — tylko wyswietla.
  // Brak danych => null (UI pokazuje N/A), nigdy 0 / "-97%".
  // ══════════════════════════════════════════════════════════════════════
  const MF_SECTOR_TOKENS = {
    CORE: ['BTC', 'ETH'],
    L1: ['SOL', 'AVAX', 'NEAR', 'APT', 'SUI', 'SEI', 'TIA', 'ATOM', 'DOT', 'FIL'],
    L2: ['ARB', 'OP'],
    ALTY: ['BNB', 'XRP', 'ADA', 'LTC', 'BCH', 'LINK', 'XLM'],
    DEFI: ['AAVE', 'UNI', 'SNX', 'CRV', 'LDO', 'INJ', 'PENDLE', 'DYDX'],
    AI: ['TAO', 'RENDER', 'FET', 'WLD', 'AIXBT'],
    MEMY: ['WIF', 'BOME', 'PNUT', 'kPEPE', 'kNEIRO', 'MON'],
    HLEKO: ['HYPE', 'JUP', 'ONDO', 'KAS', 'POLYX', 'ZEC'],
  }
  const MKT_CACHE_MS = 60000
  let mktCache = { ts: 0, metrics: null, oi: null, mf: null }
  const localApi = (p) => 'http://127.0.0.1:' + (process.env.PORT || 54450) + p

  function sectorOf(token) {
    const t = String(token || '')
    for (const [key, list] of Object.entries(MF_SECTOR_TOKENS)) {
      if (list.includes(t) || list.includes(t.toUpperCase())) return key
    }
    return null
  }

  async function loadMarketSnapshot() {
    const now = Date.now()
    if (mktCache.metrics && (now - mktCache.ts) < MKT_CACHE_MS) return mktCache
    const get = async (p) => {
      try { const r = await fetch(localApi(p)); return r.ok ? await r.json() : null } catch { return null }
    }
    const [mb, oi, mf] = await Promise.all([get('/metrics-bulk'), get('/oi-all'), get('/money-flow')])
    const metrics = (mb && typeof mb === 'object' && mb.tokens) ? mb.tokens : (mb || {})
    mktCache = { ts: now, metrics, oi: oi || {}, mf: mf || null }
    return mktCache
  }

  function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null }

  function obsCountFor(token) {
    try {
      const r = db().prepare(
        "SELECT COUNT(*) n, SUM(CASE WHEN stage>=5 THEN 1 ELSE 0 END) prop FROM observations WHERE token=?"
      ).get(String(token))
      return { all: Number(r?.n || 0), propozycje: Number(r?.prop || 0) }
    } catch { return { all: null, propozycje: null } }
  }

  app.get(['/market/context', '/api/market/context', '/api/v1/market/context'], async (req, res) => {
    try {
      const token = String(req.query.token || '').trim()
      if (!token) return res.status(400).json({ error: 'brak parametru token' })
      const snap = await loadMarketSnapshot()
      const m = snap.metrics[token] || snap.metrics[token.toUpperCase()] || null
      const o = snap.oi[token] || snap.oi[token.toUpperCase()] || null
      const sector = sectorOf(token)
      const cat = (sector && snap.mf && snap.mf.categories) ? snap.mf.categories[sector] : null
      const perp = m?.perp || null
      const spot = m?.spot || null
      res.json({
        ok: true,
        token,
        price: num(perp?.currentPrice) ?? num(spot?.currentPrice) ?? null,
        change24h: num(perp?.change24h) ?? num(spot?.change24h),
        vol24h: num(perp?.vol24h) ?? num(spot?.vol24h),
        oiUSD: num(o?.oiUSD),
        oiPct: num(o?.pctFromAvg),
        oiTrend: num(o?.trend),
        vsBtc1h: num(m?.vsBtc1h),
        vsBtc7d: num(m?.vsBtc7d),
        sector,
        sectorLabel: cat?.label || (sector ? sector : null),
        sectorFlow1d: cat?.['1d']?.flow || null,
        sectorOiChange1d: num(cat?.['1d']?.oiChange),
        obs: obsCountFor(token),
        sources: ['metrics-bulk', 'oi-all', 'money-flow'],
        updated: snap.mf?.updated || null,
      })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // Liczba obserwacji per token — kolumna `obs` w tabeli RYNEK (powiazanie w druga strone)
  // UWAGA: sciezka NIE moze kolidowac z /observations/:id (zarejestrowana wyzej)
  app.get(['/market/obs-counts', '/api/market/obs-counts', '/api/v1/market/obs-counts'], (req, res) => {
    try {
      const rows = db().prepare(
        "SELECT token, COUNT(*) n, SUM(CASE WHEN stage>=5 THEN 1 ELSE 0 END) prop FROM observations GROUP BY token"
      ).all()
      const out = {}
      for (const r of rows) if (r.token) out[r.token] = { all: Number(r.n || 0), propozycje: Number(r.prop || 0) }
      res.json({ counts: out, ts: Date.now() })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

}
