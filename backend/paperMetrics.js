/**
 * paperMetrics.js — DWIE nowe metryki `/api/v1/paper/stats` (karta t_67696dd7).
 *
 *  1. `by_setup`        — rozklad wynikow per modul (ichimoku_rsi / bollinger_confirm /
 *                         forward_lilben) i per TF. Kazda komorka ma: n, wr, pf, avg_r,
 *                         expectancy_pct, equity_pct.
 *  2. `alert_bez_zlecenia` — ile alertow (observations kind='alert') nie doczekalo sie
 *                         pozycji, z podzialem na powody (tier, brak planu, kolejka,
 *                         poza oknem). To miara jakosci triage'a.
 *
 * ZASADY (niezmiennosc reszty API):
 *  - Stare pola stats (`equity_start`, `realized_weighted_pct`, `max_drawdown_pct`,
 *    `expectancy_weighted`, ...) NIE sa dotykane — ten modul tylko DOWAGA dwa pola.
 *  - PF liczone TYLKO przez `paperPf.js` (jedna definicja PF w projekcie).
 *  - `expectancy_pct` ma definicje identyczna jak `expectancy_weighted` w equity:
 *    srednia z `pnl_pct * size_pct/100` po zamknietych pozycjach.
 *  - `equity_pct` to wklad komorki do equity (suma `pnl_pct * size_pct/100`).
 *    Suma `equity_pct` po wszystkich komorkach == `realized_weighted_pct` (ten sam
 *    zakres sciezek) — to jest test spojnosci w `paperMetrics_selftest.mjs`.
 *  - `modul` = modul SILNIKA (nie rodzaj obserwacji): `detector` z context_json
 *    obserwacji, a gdy go brak — `engine`. Kolejka `triage`/`triage_cand` to rodzaj
 *    obserwacji, nie modul — dlatego bierzemy `detector` przed `engine`.
 */

// PF NIE jest liczony tutaj od nowa — JEDNA definicja w projekcie (paperPf.js).
// Inaczej kazda komorka `by_setup` mialaby inna podstawe niz `/paper/stats`.
import { pfRatio } from './paperPf.js'

/** Moduly, ktore maja wlasna kolumke w `by_setup`. */
export const SETUP_MODULES = ['ichimoku_rsi', 'bollinger_confirm', 'forward_lilben']
/** Modul dla obserwacji/pozycji, ktora nie pochodzi z zadnego z trzech silnikow. */
export const MODULE_OTHER = 'inny'

/**
 * Modul z kontekstu obserwacji (`context_json`).
 * Kolejnosc: `detector` (modul emitowany przez silnik) -> `engine`.
 * Wewnetrz stringu bierzemy PIERWSZY ZNANY modul w kolejnosci tokenow
 * (np. 'bollinger_confirm,ichimoku_rsi' -> 'bollinger_confirm'), a nie w kolejnosci
 * listy modulow — inaczej kombinacja zawsze dawalaby 'ichimoku_rsi'.
 */
export function setupModule(ctx) {
  const c = ctx || {}
  for (const raw of [c.detector, c.engine]) {
    if (!raw) continue
    const tokens = String(raw).split(/[,\s;/]+/).filter(Boolean)
    for (const t of tokens) {
      const m = t.toLowerCase()
      if (SETUP_MODULES.includes(m)) return m
    }
  }
  return MODULE_OTHER
}

/** Zaokraglenie jak w reszcie API (4 miejsca; PF ma wlasne 6 w paperPf.js). */
function r4(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return null
  return Number(Number(v).toFixed(4))
}

/**
 * Komorka `by_setup` z listy wierszy (pozycji) jednego klucza.
 *
 * Wejscie: wiersze z polami: pnl_pct, size_pct, r_multiple, closed_ts.
 *  - `n`        = liczba ZAMKNIETYCH pozycji (WR/PF/R liczymy na rozstrzygnietych)
 *  - `n_open`   = pozycje wciaz otwarte (kontekst, nie wplywa na WR)
 *  - `wr`       = % wygranych zamknietych
 *  - `pf`       = PF (paperPf.js — ta sama podstawa co w stats)
 *  - `avg_r`    = sredni `r_multiple` po zamknietych
 *  - `expectancy_pct` = sredni wklad do equity na pozycje (jak expectancy_weighted)
 *  - `equity_pct`     = SUMA wkladu do equity (wklad komorki)
 */
export function setupCell(rows = []) {
  const closed = rows.filter(r => r.closed_ts !== null && r.closed_ts !== undefined)
  const nOpen = rows.length - closed.length
  const n = closed.length
  let gw = 0, gl = 0, wins = 0
  let sumR = 0, rN = 0, sumEq = 0
  for (const r of closed) {
    const p = Number(r.pnl_pct)
    const w = Number(r.size_pct || 0) / 100
    if (!Number.isFinite(p)) continue
    if (p > 0) { gw += p; wins++ } else if (p < 0) { gl += -p }
    sumR += Number(r.r_multiple || 0); rN++
    sumEq += p * w
  }
  return {
    n,
    n_open: nOpen,
    n_total: rows.length,
    wr: n ? Number((100 * wins / n).toFixed(2)) : null,
    gross_win_pct: r4(gw),
    gross_loss_pct: r4(gl),
    pf: pfRatio(gw, gl),
    avg_r: rN ? r4(sumR / rN) : null,
    expectancy_pct: n ? r4(sumEq / n) : null,
    equity_pct: r4(sumEq),
  }
}

/**
 * `by_setup` z listy pozycji z polami: modul, tf, closed_ts, pnl_pct, size_pct, r_multiple.
 * Klucze: `<modul>` oraz `<modul>.<tf>` (oboje w tym samym obiekcie).
 * Komorki BEZ zamknietych pozycji NIE sa wypisywane (n=0 bez sensu, a DoD wymaga
 * n>0 w kazdej komorce). Wiersze z `modul = null` (brak kontekstu) trafiaja do
 * modulu 'inny'.
 */
export function bySetupFromRows(rows = []) {
  const byModule = new Map()
  const byModuleTf = new Map()
  for (const r of rows) {
    const modul = r.modul || MODULE_OTHER
    const tf = String(r.tf || '-')
    if (!byModule.has(modul)) byModule.set(modul, [])
    byModule.get(modul).push(r)
    const key = modul + '.' + tf
    if (!byModuleTf.has(key)) byModuleTf.set(key, [])
    byModuleTf.get(key).push(r)
  }
  const out = {}
  const modOut = {}
  const tfOut = {}
  for (const [m, list] of [...byModule.entries()].sort()) {
    const cell = setupCell(list)
    if (cell.n <= 0) continue
    modOut[m] = cell
  }
  for (const [k, list] of [...byModuleTf.entries()].sort()) {
    const cell = setupCell(list)
    if (cell.n <= 0) continue
    tfOut[k] = cell
  }
  Object.assign(out, modOut, tfOut)
  return {
    ...out,
    // Podsumowanie modulowe (bez kluczy per-TF) — UI nie musi parsowac nazw.
    modules: modOut,
    module_tf: tfOut,
    definitions: {
      n: 'liczba ZAMKNIETYCH pozycji w komorce',
      wr: '% wygranych (pnl_pct > 0) wzgledem zamknietych',
      pf: 'PF (paperPf.js): suma pnl_pct wygranych / suma |pnl_pct| strat',
      avg_r: 'sredni r_multiple po zamknietych',
      expectancy_pct: 'sredni wklad do equity na pozycje: pnl_pct * size_pct/100',
      equity_pct: 'SUMA wkladu do equity komorki (pnl_pct * size_pct/100)',
      modul: 'detector (lub engine) z context_json obserwacji',
      keys: 'klucze: <modul> oraz <modul>.<tf>',
    },
  }
}

/** Mapowanie powodu z `paper_decisions` na kategorie przyczyn. */
export const ALERT_REASON_BUCKETS = {
  'brak planu': 'brak_planu',
  'plan juz wykorzystany': 'brak_planu',
  'nie aktywowane': 'kolejka',
  'nie wypelnione': 'kolejka',
  'token juz otwarty': 'kolejka',
  'post_only_cross': 'kolejka',
  'po deadline (bramka fillu)': 'poza_oknem',
  'poza TTL planu': 'poza_oknem',
  'expired': 'poza_oknem',
}

/**
 * `alert_bez_zlecenia` — alerty, ktore nie doczekaly sie pozycji.
 *
 * Wejscie:
 *  - alerts:     [{ id, tier }]        — observations kind='alert'
 *  - withPos:    Set/Array id obserwacji, ktore maja pozycje
 *  - decisions:  Map obs_id -> { decision, reason } (NAJNOWSZY przebieg)
 *
 * Kolejnosc klasyfikacji (kazdy alert wypada do DOKLADNIE jednej kategorii):
 *  1. tier inny niz T2  -> 'tier'      (triage odrzucil przed executorem)
 *  2. powod z decyzji   -> bucket z ALERT_REASON_BUCKETS
 *  3. brak decyzji      -> 'brak_planu' (alert nie trafil do executora)
 *  4. powod spoza mapy  -> 'inne'
 *
 * `pominiete` sumuje sie do `total_alerts - otwarte` (DoD karty).
 */
export function alertsWithoutOrder({ alerts = [], withPos = new Set(), decisions = new Map() } = {}) {
  const posSet = withPos instanceof Set ? withPos : new Set(withPos || [])
  const buckets = { tier: 0, brak_planu: 0, kolejka: 0, poza_oknem: 0, inne: 0 }
  const byReason = {}
  let otwarte = 0
  let total = 0
  for (const a of alerts) {
    total++
    if (posSet.has(a.id)) { otwarte++; continue }
    const tier = String(a.tier || '').toUpperCase()
    let cat
    let reason = null
    if (tier && tier !== 'T2') {
      cat = 'tier'
      reason = 'tier=' + tier
    } else {
      const d = decisions.get(a.id)
      reason = (d && d.reason) ? String(d.reason) : null
      if (d && d.decision === 'open') { otwarte++; continue }
      if (reason && ALERT_REASON_BUCKETS[reason]) cat = ALERT_REASON_BUCKETS[reason]
      else if (!reason) cat = 'brak_planu'
      else cat = 'inne'
    }
    buckets[cat] = (buckets[cat] || 0) + 1
    const rk = cat + ': ' + (reason || '-')
    byReason[rk] = (byReason[rk] || 0) + 1
  }
  const pominiete = {
    tier: buckets.tier,
    brak_planu: buckets.brak_planu,
    kolejka: buckets.kolejka,
    poza_oknem: buckets.poza_oknem,
    inne: buckets.inne,
  }
  const sumPominiete = Object.values(pominiete).reduce((a, b) => a + b, 0)
  return {
    total_alerts: total,
    // Alerty, ktore dostaly pozycje (= zlecenie zrealizowane).
    otwarte,
    // Alerty bez zlecenia — rozklad powodow.
    pominiete,
    pominiete_total: sumPominiete,
    // Spojnosc: suma powodow MUSI rowac sie z total_alerts - otwarte.
    check_total_minus_otwarte: total - otwarte,
    spojne: sumPominiete === (total - otwarte),
    by_reason: byReason,
    definitions: {
      total_alerts: 'liczba obserwacji kind=alert (w zakresie sciezki)',
      otwarte: 'alerty, ktore dostaly pozycje (paper_positions)',
      pominiete: 'alerty bez zlecenia: tier (odrzucone w triage), brak_planu,'
        + ' kolejka (czekaja/odrzucone w kolejce), poza_oknem (po TTL/deadline), inne',
      spojne: 'suma powodow == total_alerts - otwarte',
    },
  }
}
