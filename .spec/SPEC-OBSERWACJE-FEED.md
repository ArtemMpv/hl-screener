---
date: 2026-11-26
tags: [screener, obserwacje, propozycje, komentarze, petla-uczenia, kalibracja, specyfikacja, dev]
status: DO_WYKONANIA
author: Bill Hwang
pm: Artem Sherstobitov
hub: "[[4-Projekty/HL-Screener/STAN-STRATEGIA]]"
related: "[[4-Projekty/HL-Screener/SPEC-TRIAGE-SYGNALOW]], [[4-Projekty/HL-Screener/METODA-BILLA-OSIAGNIECIA-PLANY]]"
---

# SPEC-OBSERWACJE: sekcja w screenerze jako dwukierunkowy kanał (system pisze → PM komentuje)

Nawigacja: [[4-Projekty/HL-Screener/STAN-STRATEGIA|Hub]] · [[4-Projekty/HL-Screener/SPEC-TRIAGE-SYGNALOW|Triage (T0/T1/T2)]] · [[4-Projekty/HL-Screener/METODA-BILLA-OSIAGNIECIA-PLANY|Metoda: osiągnięcia i plan]]

> **Zasada PM (26.11.2026, dosłownie):** *„patrząc z lotu ptaka, chciałbym — tak jak mówiłem wcześniej — żeby to była lista/sekcja w screenerze; tam mogą trafiać obserwacje, propozycje setupów, wtedy ja je mogę komentować/analizować i w ten sposób będziemy zbierać więcej informacji."*
>
> **Co to znaczy projektowo:** screener przestaje być tylko tabelą wskaźników, a staje się **dziennikiem obserwacji z wątkiem komentarzy**. Każdy wpis ma cykl życia i **automatycznie rozliczony wynik**, a komentarze PM-a są **etykietami** w pętli uczenia.

---

## 1. Model danych (trzy tabele)

### `observations` — jeden wpis = jedna obserwacja
| Pole | Typ | Znaczenie |
|---|---|---|
| `id` | PK | — |
| `ts` | ms UTC | moment utworzenia |
| `kind` | enum | `struktura` (etap 3–4) · `propozycja` (etap 5–6) · `alert` (T2) · `kontekst` (reżim/breadth) · `notatka_pm` (wpis ręczny) |
| `source` | enum | `engine` / `bill` / `pm` |
| `token`, `tf`, `direction` | text | instrument i kierunek |
| `stage` | int `1–6` | etap budowy struktury w chwili wpisu |
| `score_q` | int `0–100` | z triage ([[4-Projekty/HL-Screener/SPEC-TRIAGE-SYGNALOW]]) |
| `context_json` | text | odczyt struktury: strefa `low/high`, `width_atr`, `unmitigated`, `sweep`, `retrace`, `bos_age`, `htf`, `sl`, `tp`, `rr`, **`missing`** (czego brakuje) |
| `status` | enum | `nowa` · `obejrzana` · `skomentowana` · `zaakceptowana` · `odrzucona` · `wygasla` |
| `outcome` | enum/`null` | `tp` · `sl` · `invalidacja` (close poza dystal) · `wygasla_ttl` · `nierozstrzygnieta` |
| `outcome_ts`, `outcome_price`, `outcome_r` | ms/real | rozliczenie automatyczne |
| `comment_count` | int | licznik |

### `obs_comments` — wątek pod obserwacją
`id`, `obs_id`, `author` (`pm` / `bill` / `dev` / `review`), `ts`, `body` (tekst), `tags` (lista z §3), `edited`.

### `obs_outcome_log` — jak liczono wynik
`obs_id`, `resolved_by` (engine/ver), `method`, `bar_ts`, `note` — żeby za pół roku było wiadomo, **czym** rozliczono.

---

## 2. Co trafia na listę (i co NIE)
**Trafia:** obserwacja struktury na etapie `3–4` („buduje się”), propozycja setupu na `5–6` (kompletny, z poziomami), alert `T2`, adnotacja kontekstu rynkowego, wpis ręczny PM-a.
**Nie trafia:** każdy pojedynczy sygnał silników (te zostają w `T0` i w bazach) — lista ma być **czytelna**, nie pełna. Domyślny widok: tylko `kind ∈ {propozycja, alert, notatka_pm}` + `struktura` z `score_q >= 40`.

**Twarda etykieta w UI:** obserwacja to **nie rekomendacja**. Każdy wiersz pokazuje etap i sekcję `brakuje:`, żeby nie było wątpliwości, że `etap 3` to zaproszenie do obserwacji, nie do wejścia.

---

## 3. Komentarze PM-a — swoboda + etykiety
PM pisze **swobodnie**, ale może dołożyć jedną z etykiet (jedno kliknięcie, można łączyć):
`zgadzam_sie` · `nie_zgadzam_sie` · `za_plytko` (strefa/retest) · `za_pozno` · `inny_kierunek` · `czekam_na_sweep` · `czekam_na_close` · `zamknij` · `do_obserwacji`.

**Reguły:** komentarz **nie zmienia liczb** (poziomy pozostają takie, jakie policzył silnik); komentarze są **append-only** z możliwością edycji własnego i znacznikiem `edited`; brak zagnieżdżania (płaski wątek, chronologicznie) — prościej i szybciej się czyta.

---

## 4. Rozliczenie automatyczne (bez tego lista jest tylko pamiętnikiem)
Po utworzeniu obserwacji silnik **śledzi ją do rozstrzygnięcia** na tych samych świecach:
- `tp` — dotarła do `tp` (z poziomu w chwili wpisu),
- `sl` — dotarła do `sl`,
- `invalidacja` — zamknięcie poza dystalnym edge strefy,
- `wygasla_ttl` — `40` barów bez rozstrzygnięcia,
- `nierozstrzygnieta` — brak danych (delisting/koniec historii).

Rozliczenie liczone **od momentu wpisu**, nie od wejścia — bo obserwacja `etap 3` nie ma jeszcze wejścia. Dla `propozycji` (etap 5–6) rozliczenie dodatkowo od `entry` i w `R`.

---

## 5. Pętla uczenia (to jest właściwy cel)
1. **Trafność per etap:** `etap 3` vs `4` vs `5` vs `6` — ile razy struktura doszła do `tp`, a ile się rozpadła. To jest **kalibracja mapy rozumienia** z [[4-Projekty/HL-Screener/METODA-BILLA-OSIAGNIECIA-PLANY]].
2. **Trafność per wariant:** `A1` vs `A4` vs `A5`, `limit_proximal` vs `post_sweep_reclaim` — po wdrożeniu [[4-Projekty/HL-Screener/SPEC-F2B-WARIANTY-WEJSCIA-SL]].
3. **Komentarze PM-a jako etykiety:** jeśli PM często pisze `za_plytko` przy jednym typie wpisów — to jest sygnał, że **próg retracementu** jest źle ustawiony. Zagregować `tags` × `outcome` i pokazać tabelę „co PM uważa vs co rynek zrobił”.
4. **Raport co 2 tygodnie:** trafność per etap/wariant/kierunek + rozkład tagów. **Bez tego sekcja nie ma sensu** — byłaby archiwum opinii.

---

## 6. UI — sekcja „Obserwacje”
- **Lista** z filtrami: `kind`, `direction`, `tf`, `stage`, `status`, `score_q`, `tylko skomentowane`, `tylko moje`.
- **Sortowanie:** najnowsze / najwyższy `score_q` / najbliżej wejścia (etap 6 → 5 → 4 → 3).
- **Wiersz rozwinięty** (bez przełączania widoku): odczyt struktury w języku Billa (etap, `BOS` wiek, strefa `A–B` + szerokość w ATR, `unmitigated`, `sweep`, `retrace`, `HTF`), **poziomy** (`entry/SL/TP/RR`), sekcja **`brakuje:`**, kontekst tokenu i rynku, **wynik** (jeśli rozliczona), **wątek komentarzy** + pole wpisu + etykiety.
- **Szybkie akcje:** `obejrzane`, `zaakceptowana`, `odrzucona`, `wygasla`, `dodaj notatkę`.
- **Licznik w nagłówku:** ile nowych / ile skomentowanych / ile do rozliczenia.

---

## 7. Zasady nienaruszalne
- **Pełne uniwersum `~196` perpów** — lista jest filtrem uwagi, nie filtrem uniwersum.
- **Obserwacja ≠ rekomendacja** (etykieta w UI, zawsze widoczna).
- **Komentarz nie zmienia liczb.** PM może napisać „uważam, że SL powinien być wyżej" — ale poziom w rekordzie zostaje policzony; zmiana wymaga nowej obserwacji lub zmiany w silniku.
- **Brak zmian w istniejących silnikach poza dopisaniem pól do ich baz**; lepiej: osobna tabela `observations` czytana z ich wyników.
- **Zero alertów Telegram z tej sekcji** — kanałem jest screener; Telegram zostaje dla `T2` wg [[4-Projekty/HL-Screener/SPEC-TRIAGE-SYGNALOW]].

---

## 8. Kolejność wdrożenia i DoD
1. **Tabele + API** (`POST /observations`, `GET /observations`, `POST /observations/{id}/comments`, `GET /observations/{id}`) + zapis z silników.
2. **Sekcja UI** z filtrami, wierszem rozwiniętym i komentarzami.
3. **Rozliczanie automatyczne** obserwacji (job przy każdym przebiegu silnika).
4. **Raport kalibracyjny** co 2 tygodnie (na razie generowany na żądanie).

**DoD:** obserwacja utworzona przez silnik pojawia się w liście w `≤ 2 min`; komentarz PM-a zapisany i widoczny po odświeżeniu; obserwacja rozliczona automatycznie z poprawnym `outcome`; raport trafności per etap generuje się z realnych danych; testy jednostkowe `>= 20/20`; inne silniki nietknięte (MD5).
