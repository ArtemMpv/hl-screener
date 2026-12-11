/**
 * paperPf.js — JEDNA definicja Profit Factor (PF) dla paper tradingu.
 * Karta t_9f345730 (P0): `/api/v1/paper/stats` podawal PF = 0,4589, a przeliczenie
 * z wierszy `/api/v1/paper/positions` dawalo 0,6996. Ten sam zbior 35 zamknietych
 * pozycji toru `auto`, a dwa rozne ilorazy — bo licznik i mianownik byly liczone
 * na ROZNEJ podstawie:
 *
 *   stare (bledne):  SUM(pnl_pct * size_pct) / SUM(-pnl_pct * size_pct)
 *                    -> 8,5759 / 18,6882 = 0,4589  (waga size_pct!)
 *   reszta odpowiedzi w TYM SAMYM JSON-ie (pnl_sum_pct, win_rate, avg_r) jest
 *   liczona PER POZYCJA bez wagi -> pnl_sum_pct = -17,2146 = suma pnl_pct.
 *
 * Wniosek: PF musi byc na tej samej podstawie co pozostale pola — pnl_pct netto
 * per pozycja, bez wagi. Waga `size_pct` (notional jako mnoznik equity) NIE jest
 * bledem sama w sobie, wiec zostaje wystawiona jako OSOBNE, jawnie nazwane pole
 * `pf_size_weighted` — nikt nie musi jej znow zgadywac.
 *
 * Zasada: kazda liczba PF w API przechodzi przez ten modul (paperStats,
 * paperTrackBreakdown, paperLiveTrackStats) i kazda niesie `pf_basis`.
 */

export const PF_BASIS = 'pnl_pct_net_closed_unweighted'
export const PF_BASIS_SIZE_WEIGHTED = 'pnl_pct_x_size_pct_closed'
export const PF_DEFINITION = 'PF = Σ pnl_pct (zamkniete, pnl_pct>0) / Σ |pnl_pct|'
  + ' (zamkniete, pnl_pct<0); podstawa: pnl_pct NETTO per pozycja, BEZ wagi size_pct'
  + ' — ta sama podstawa co pnl_sum_pct, win_rate i avg_r'
export const PF_SIZE_WEIGHTED_DEFINITION = 'PF = Σ (pnl_pct*size_pct) (zamkniete,'
  + ' pnl_pct>0) / Σ |pnl_pct*size_pct| (zamkniete, pnl_pct<0); wklad do wyniku'
  + ' equity (waga size_pct) — NIE jest PF kanonicznym'
/** Ile miejsc po przecinku ma PF w API. 6 miejsc = przeliczenie z wierszy
 *  zgadza sie z API w tolerancji 1e-6 (DoD karty t_9f345730). */
export const PF_DECIMALS = 6

function num(v, dflt = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}

function round(v) {
  if (v === null || v === undefined) return null
  return Number(Number(v).toFixed(PF_DECIMALS))
}

/** Czy wiersz paper_positions jest ZAMKNIETY (ten sam test co w SQL: closed_ts). */
export function isClosedRow(r) {
  if (!r) return false
  if (r.closed !== undefined && r.closed !== null) return !!r.closed
  return r.closed_ts !== null && r.closed_ts !== undefined
}

/**
 * PF z gotowych sum (uzycie: SUM-y policzone w SQL).
 * gl <= 0 => null (brak strat: PF nie jest nieskonczonoscia w JSON-ie).
 * gw = 0, gl > 0 => 0 (wszystkie pozycje stratne — PF wynosi 0).
 */
export function pfRatio(grossWin, grossLoss) {
  const gl = num(grossLoss)
  if (!(gl > 0)) return null
  return round(num(grossWin) / gl)
}

/**
 * Pola PF do odpowiedzi API z sum policzonych po stronie SQL.
 * Wejscie: sumy BEZ wagi (`grossWin`/`grossLoss`) i sumy wazone size_pct
 * (`sizeWin`/`sizeLoss`). Wyjscie: kanoniczny `pf` + jawnie nazwana wersja
 * wazona + nazwy podstaw (`pf_basis`) i suma brutto/straty w procentach.
 */
export function pfFields({ grossWin, grossLoss, sizeWin = 0, sizeLoss = 0 } = {}) {
  const gw = num(grossWin), gl = num(grossLoss)
  return {
    pf: pfRatio(gw, gl),
    pf_basis: PF_BASIS,
    pf_definition: PF_DEFINITION,
    gross_win_pct: round(gw),
    gross_loss_pct: round(gl),
    pf_size_weighted: pfRatio(sizeWin, sizeLoss),
    pf_size_weighted_basis: PF_BASIS_SIZE_WEIGHTED,
    pf_size_weighted_definition: PF_SIZE_WEIGHTED_DEFINITION,
  }
}

/**
 * PF policzony z WIERSZY (lista paper_positions) — ta sama definicja co API,
 * bez SQL-a. Sluzy do testu zgodnosci: PF z API == PF z wierszy (1e-6).
 * Wiersze otwarte (`closed_ts == null`) sa pomijane tak samo jak w SQL.
 */
export function pfFromRows(rows = []) {
  let gw = 0, gl = 0, sw = 0, sl = 0, wins = 0, losses = 0
  for (const r of rows) {
    if (!isClosedRow(r)) continue
    const p = Number(r.pnl_pct)
    if (!Number.isFinite(p)) continue
    const s = num(r.size_pct, 0)
    if (p > 0) { gw += p; sw += p * s; wins += 1 }
    else if (p < 0) { gl += -p; sl += -p * s; losses += 1 }
  }
  return {
    closed: wins + losses,
    wins,
    losses,
    ...pfFields({ grossWin: gw, grossLoss: gl, sizeWin: sw, sizeLoss: sl }),
  }
}
