/**
 * lowScoreBadge.js — badge widocznosci dla niskiego `score_final`
 * (karta t_94f98662).
 *
 * PROBLEM: `kind='alert'` powstaje z triage (`tier == 'T2'`), a nie z
 * `score_final`. Alert z ocena 0 pkt wygladalo w kolejce tak samo jak alert
 * z ocena 75 pkt.
 *
 * ROZWIAZANIE: ETYKIETA, NIE FILTR. Wiersz z niskim score_final zostaje
 * w kolejki (paper/review) i dostaje widoczny badge. Zero zmian w silnikach,
 * zero zmian w `assign_tiers`, progi scoringu nietkniete.
 *
 * JEDNO ZRODLO PRAWDY: progu NIE liczymy tutaj — backend (scoreAlertFlag.js)
 * wysyla flage `low_score_final` + `low_score_threshold` + `penalty_codes`.
 * Ten plik tylko formatuje badge (zero I/O, zero fetch — testowalne bez DOM).
 */

/**
 * Decyzja badge dla wiersza. Zwraca `null` gdy badge nie jest potrzebny.
 * Uzywa wylacznie flagi z API (`low_score_final`) — dzieki temu UI nie ma
 * wlasnej kopii progu, ktora mogla by sie rozjechac z backendem.
 */
export function lowScoreBadge(o = {}) {
  if (!o || o.low_score_final !== true) return null
  const score = o.score_final ?? o.score ?? o.score_q
  const codes = Array.isArray(o.penalty_codes) ? o.penalty_codes : []
  const thr = o.low_score_threshold
  return {
    text: 'NISKI SCORE',
    title: `niski score_final ${score}`
      + (thr != null ? ` (próg ${thr})` : '')
      + ' — tier z triage'
      + (codes.length ? ` · kary ${codes.join('+')}` : ''),
  }
}
