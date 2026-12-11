/**
 * scoreAlertFlag.js — WIDOCZNOSC niskiego `score_final` (karta t_94f98662).
 *
 * PROBLEM: `kind='alert'` powstaje z triage (`tier == 'T2'`), a NIE z
 * `score_final`. Alert z ocena finałowa 0 pkt trafił do kolejki paper/review
 * jak równorzędny z alertem 75 pkt. Prog 45 istnieje w scoringu triage, ale
 * na wyjsciu nie bylo bramki spojnosci.
 *
 * ROZWIAZANIE (karta): OSTRZEZENIE, NIE KASOWANIE.
 *  - zero filtrow: zaden alert nie znika z kolejki przez te zmiane,
 *  - zero zmian w silnikach i w `assign_tiers`,
 *  - progi scoringu nietkniete.
 *
 * Modul jest czysty (zero I/O) — dzieki temu testy licza flage bez bazy.
 */

/** Próg spojnosci: alerty ponizej tej wartosci dostaja etykiete. */
export const LOW_SCORE_FINAL = 45

/**
 * Czy setup ma niski score_final (zasluguje na etykiete widocznosci).
 * `null`/`undefined`/`NaN` -> false (brak danych to brak ostrzezenia,
 * a nie „niski score" — brak danych nie moze zglosic alertu jako podejrzanego).
 */
export function isLowScoreFinal(scoreFinal) {
  // `Number(null)` to 0 — bez tego z checku null bylby „niskim score".
  if (scoreFinal === null || scoreFinal === undefined || scoreFinal === '') return false
  const v = Number(scoreFinal)
  if (!Number.isFinite(v)) return false
  return v < LOW_SCORE_FINAL
}

/**
 * Kody kar M1..M5 obecne w wierszu (kolejnosc jak w `penalties`).
 * M1 to etykieta (penalty 0) — tez ja pokazujemy, bo PM ma widziec calosc.
 */
export function penaltyCodes(penalties) {
  if (!Array.isArray(penalties)) return []
  const out = []
  for (const p of penalties) {
    const code = p && p.code ? String(p.code) : null
    if (code && !out.includes(code)) out.push(code)
  }
  return out
}

/**
 * Tekst etykiety + tooltip (jeden format dla UI i dla testow).
 * Zwraca null gdy setup nie jest niski (UI wtedy nic nie renderuje).
 */
export function lowScoreLabel(scoreFinal, codes) {
  if (!isLowScoreFinal(scoreFinal)) return null
  const base = `niski score_final ${scoreFinal} (próg ${LOW_SCORE_FINAL}) — tier z triage`
  const c = Array.isArray(codes) && codes.length ? ` · kary ${codes.join('+')}` : ''
  return { text: 'NISKI SCORE', title: base + c }
}
