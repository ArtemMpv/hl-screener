# AUDYT M3 — Wielowymiarowy przepływ informacji, nie-zerojedynkowy kontekst i architektura Screenera

**Data:** 2026-11-26 · **Wykonawca:** HL Dev (profil `dev`) · **Zleceniodawca:** Artem (PM)
**Zakres:** audyt architektury + referencyjna implementacja silnika kontekstu + walidacja na danych produkcyjnych
**Status:** audyt zakończony; propozycja gotowa do wdrożenia etapami (P0–P6). **Nic nie zostało wdrożone na produkcję** — to dokument decyzyjny.

---

## 0. Streszczenie (5 zdań dla PM)

1. Obecny scoring **nie ma mocy rankingowej**: AUC = **0,499** (out-of-fold, n=726 rozliczonych setupów) — czyli rzut monetą. Progi ±15/±25 odcinają setup, który statystycznie niczym nie różni się od reszty rynku.
2. Score jest **nieznormalizowany**: mediana swing wynosi **−1296**, 93 % z 196 tokenów ma wynik ujemny, rozrzut od −11 813 do +1657. Jakikolwiek stały próg jest bez znaczenia, a „score < 0 → odrzuć" wyrzuca dziś **96 % rynku**.
3. **46 % tokenów** ma dziś geometrię (SMC) przeciwną do znaku score — to dokładnie ten przypadek, o którym mówiłeś. Ale to nie znaczy „score ma rację": zmierzona trafność setupów ze sweepem to **75,2 %**, a bez sweepa **12,3 %**.
4. Zbudowałem i zwalidowałem **wielowymiarowy silnik kontekstu** (7 osi, profil rynkowy, wagi nauczone z danych, ciągła ocena 0–100, percentyl w kohorcie): AUC **0,817** vs 0,499 obecnego score — **+0,32** jakości rankingu out-of-sample. Górny decyl conviction: **70–71 % trafności**, dolny: **0 %**.
5. Wkład własny Artema i cały pipeline mają już miejsce w schemacie (`pm_label`, `pm_tags`, `ctx_eval`) — pętla feedbacku jest zaprojektowana, ale **nie wdrożona**; plan P0–P6 opisuje kolejność i kryteria akceptacji.

---

## 1. Metodyka i dane (skąd liczby)

| Źródło (produkcja, tylko odczyt) | Co zawiera | Użycie w audycie |
|---|---|---|
| `/root/data/observations/obs.sqlite` | 1 637 obserwacji struktury (SMC), 726 rozliczonych z wynikiem, `context_json` z 50+ polami geometrii, `score_q`, `stage`, `tier` | pomiar mocy dyskryminacyjnej obecnego score i cech geometrii, walidacja silnika |
| `/root/data/scoring/score.sqlite` | `score_cache` 737 wierszy / **196 tokenów** (config_hash `a4b25959caca2f1a`) | pomiar rozkładu i braku normalizacji score, snapshot „przed/po" |
| `/root/scoring/schema.sql`, `scoring/README.md` | DDL i semantyka warstwy score | ocena architektury magazynu |
| `src/scoringCore.js` (269 l.), `src/scoringEngine.js` (147 l.) | jedyne źródło prawdy formuły score | audyt formuły i progów |
| `src/ScreenerTable.jsx` (2 644 l.), `backend/scoreRoutes.js`, `backend/observationsRoutes.js` | ścieżka UI i API | audyt przepływu i UX |
| `triage/triage_core.py` (625 l.) | `stage_of`, `context_score`, `geometry_points`, progi T1/T2 | ocena obecnej warstwy kontekstu |
| `/root/data/forward_{v32,v33,3h,lilben}/` | shadow-engines (trade-level) | sprawdzenie, czy istnieje wspólny klucz z obs/score |

**Protokół walidacji:** 726 rozliczonych setupów, 5 bloków czasowych (kolejne równe porcje po `ts`), każdy blok oceniany **out-of-sample** (trening na pozostałych 4). Target: `outcome_r > 0` (zwycięstwo). Metryka: AUC (nie zależy od poziomu bazy, więc jest odporna na zmianę reżimu).

**Ograniczenia, których nie ukrywam:**
- To **2 dni** danych (25–26.11.2026), 726 setupów, **jeden reżim** (baza trafności 22,5 %, ale 14,7 % pierwszego dnia vs 50,6 % drugiego).
- Oś *wskaźników* nie ma historii — nie da się jej jeszcze zmierzyć (dlatego w walidacji ma wagę 0; patrz P1/P2).
- Dane `outcome_r` są częściowo skażone (punkt 2.5) — dlatego target jest binarny (trafność), a nie „R". To świadoma asceza, nie przeoczenie.

---

## 2. Diagnoza obecnego przepływu — 7 wad z dowodami z produkcji

### 2.1 Score nie jest znormalizowany → progi są fikcją
`src/scoringCore.js:203-211` sumuje surowe sygnały × wagi konfiguracji × mnożniki per token. Efekt na 196 tokenach (dziś):

```
swing:  mediana −1296   IQR [−2785, −597]   min −11813   max +1657
ujemny swing: 183/196 = 93 %
przechodzi |swing| ≥ 25:  13 tokenów w górę, 182 w dół
```

Progi z `scoringEngine.js:27-32` (`swingLong: 25`, `swingShort: −25`) są **o dwa rzędy wielkości za małe** względem realnej skali — cały rynek jest „short" niezależnie od sytuacji. Do tego skala jest **różna per token** (mnożniki z `*-stats.js` + waga 1d ×5), więc porównanie dwóch tokenów po surowym score jest nieuprawnione.

### 2.2 Decyzja jest zerojedynkowa na dwóch poziomach
- `scoringEngine.js:141-146`: `scalpLong: score >= 15`, `scalpShort: score <= −15`, `swingLong: 25`, `swingShort: −25` — cztery booleany, zero niuansu.
- `ScreenerTable.jsx:1301-1307`: kolor = `score > 0 ? zielony : score < 0 ? czerwony` — użytkownik widzi wyłącznie znak.
- Filtr „score < 0 → odrzuć" w praktyce odrzuca **96 % rynku** (171/179 tokenów dziś), w tym **52 setupy**, które nowy silnik ocenia w górnych 30 % (patrz 4.4).

### 2.3 Obecny score_q nie rankuje (AUC ≈ 0,5) — i nie pomaga mu normalizacja
```
AUC out-of-fold:  score_q = 0,499   (min 0,398, max 0,579)
AUC score_q po normalizacji percentylowej w bloku czasowym = 0,493
```
Rozkład trafności po progach granicznych `score_q`:

| score_q | n | trafność |
|---|---|---|
| < 30 | 15 | 80,0 % |
| 30–35 | 30 | 30,0 % |
| 35–40 | 177 | 17,5 % |
| 40–45 | 166 | 13,3 % |
| 45–50 | 86 | 31,4 % |
| 50–55 | 175 | 20,0 % |
| 55–60 | 36 | 27,8 % |
| ≥ 60 | 27 | 55,6 % |

Brak monotoniczności. **To nie jest problem progu — to problem treści i braku rozdzielenia wymiarów.** Normalizacja sama nie naprawi: 9 wskaźników mierzy w dużej mierze jedną rzecz (momentum/kierunek), więc ich suma nie rozróżnia sytuacji, które różnią się strukturą.

### 2.4 Obecna warstwa „kontekstu" jest anty-predykcyjna
`triage/triage_core.py:229` (`context_score`) i `LAYER_POINTS` (linie ~52):

```
AUC context_score            = 0,404   (odwrócona!)
lift binu ctx_score ≥ 7,5    = −1,26 log-odds  (n=300)
lift binu ctx_score 5–6,5    = +0,75 log-odds  (n=53)
AUC liczby warstw (layers)   = 0,319   (odwrócona!)
lift stage:4                 = −1,45
```
Warstwy („im więcej niezależnych rodzin, tym lepiej") i ocena reżimu są w tej próbie **przeciwnie skorelowane z wynikiem**. Powód jest architektoniczny, nie statystyczny: `context_score` mierzy **reżim rynku** (breadth, BTC, ATR, koncentracja), a nie **jakość setupu**, i nie jest znakowany kierunkiem. Reżim wysoki = „gorąco" = tłum = późne wejścia. Warstwy są liczone jako **liczba rodzin**, nie jako **jakość** — dwie słabe miary tej samej rodziny liczą się jak dwie niezależne.

### 2.5 Pomiar wyniku jest skażony → każda kalibracja na takim targecie jest fałszywa
```
rozliczone: 985   z tego: invalidacja 655 (66 %), nierozstrzygnięta 265, tp 51, sl 20
zgodność outcome_r (stored) z R liczonym względem planu (SL): 82 %; mediana różnicy 0,00 R
„tp" — mediana R względem planu: +0,32 R   (plan zakładał RR ≥ 2,5!)
„nierozstrzygnięta" — stored R = 0, ale średnia korzystna ekskursja +0,62 R
```
Trzy błędy w jednym:
1. **„Invalidacja" (nie doszło do wejścia) jest liczone jak przegrana** i dominuje w targecie — model uczy się przewidywać *czy setup w ogóle wystartuje*, a nie *czy zarobi*.
2. **R nie jest liczone względem planu** (SL/TP z sygnału), tylko względem ceny w momencie rozliczenia — stąd „tp" z +0,32 R.
3. **Brak MFE/MAE** (maks. korzystna/niekorzystna ekskursja) — czyli jedynej metryki, która pozwala ocenić setup, który „nie zdążył" do TP. Setup z +1,5 R MFE zamknięty jako „nierozstrzygnięta / 0 R" jest informacją utraconą.

### 2.6 Baza wyników skacze między dniami → progi „na wynik" nie mogą być stałe
```
25.11: trafność 14,7 % (n=570)      26.11: trafność 50,6 % (n=156)
```
Każdy próg liczony na wczorajszym rozdaniu (np. `t1 = 50, t2 = 60` w `triage_core.THRESHOLDS`) jest nieaktualny po zmianie reżimu. Wniosek architektoniczny: **decyzja nie może zależeć od poziomu bazy** — porównuj setup do bieżącej kohorty (percentyl), a bazę śledź osobno jako kontekst.

### 2.7 Cztery magazyny bez wspólnego klucza + ryzyko leakage
`score_cache` (token, tf, config_hash), `obs.sqlite` (id, token, tf), `triage` (T0/T1/T2), `forward_*` (positions/trades) — **żaden nie ma wspólnego klucza `(token, tf, candle_ts)`**. Złożenie „score + geometria + wynik" wymaga dziś sklejania po `token` i czasie w locie; to źródło rozbieżności i „rozregulowania", o którym mówisz.

Dodatkowo: `stage = 5` rozlicza się w **0,58 h** (mediana), `stage = 4` w 0,58 h, `stage = 3` w 1,58 h — szybkość rozliczenia jest skorelowana z etapem. Jeżeli `stage`/`entry_variant` są liczone po fakcie (na świeczkach po sygnale), mamy **look-ahead** i zawyżoną trafność. Rekord oceny musi być **zamrożony w `candle_ts`** (tylko zamknięte świece) — tak jak już robi to `scoreRoutes.isStale`, ale trzeba to wymusić wszędzie.

---

## 3. Silnik kontekstu (Non-binary Context Engine) — projekt

### 3.1 Zasada nadrzędna
**Nie ma „sygnału". Jest wektor sytuacji + ciągła ocena + profil.** Jedyne twarde odrzucenie to **niespójna geometria** (`SL` po złej stronie `entry`, `RR ≤ 0`) — bo to błąd danych, nie opinia. Znak score nigdy nie jest vetem.

### 3.2 Siedem niezależnych osi (każda w [−1, +1] kierunkowo do setupu, plus `reliability` 0–1)

| Oś | Co mierzy | Wejścia (dziś dostępne) | Waga nauczona |
|---|---|---|---|
| **structure** | jakość struktury SMC: sweep, BOS, strefa | `sweep`, `entry_variant`, `bos_age`, `unmitigated`, `width_atr`, `sl_atr`, `rr` | **+1,06** |
| **position** | gdzie w ruchu jesteśmy (pościg vs. dojrzała baza) | `stage`, `retrace` | **+1,05** |
| **regime** | czy reżim sprzyja kierunkowi (znakowany!) | `context_score` kierunkowo, breadth/BTC | +0,65 |
| **trend** | zgodność z trendem wyższego TF | `trend_dir` vs `direction` | +0,50 |
| **divergence** | dywergencje RSI/TD | `div_score`, `div_kind`, `div_above_*` | −0,02 (brak danych → 0) |
| **indicator** | **konfluencja 9 wskaźników, ale jako percentyl** | `indicator_pct`, `indicator_align` (do zasilenia w P1/P2) | 0,00 (do kalibracji) |
| **flow** | przepływ/pozycjonowanie | funding, OI, księga (do zasilenia w P2) | — |

**Kluczowa zmiana względem dziś:** oś *trend* ma wagę **dodatnią**, ale jej `x` jest **ujemne przy zgodności z trendem** (lift `trend:przeciwny = +1,17`). Silnik nie „wyłącza" więc wskaźników — **nauczył się, że w tym reżimie potwierdzenie trendu jest pułapką**, a kontrariańskie wejście po sweepie wygrywa. To jest odpowiedź na pytanie „geometria krzyczy LONG, a score jest skrajnie ujemny": **nie uśredniamy sprzeczności — ważymy ją profilem.**

### 3.3 Kombinacja: log-odds z jawnym rozkładem wkładów
```
logit        = bias + Σ_a  w_a · x_a · reliability_a
conviction   = 100 · sigmoid(logit)                 # 0..100, ciągła
conviction_pct = percentyl logit_rank w bieżącej kohorcie przebiegu   # 0..100 — to widzi trader
lift komórki = logit( (wins + k·p0) / (n + k) ) − logit(p0)          # k = 12 (kurczenie)
```
- **Kurczenie (shrinkage)** eliminuje klify: komórka z n=3 nie dostaje ekstremalnej wagi — schodzi do bazy proporcjonalnie do `n/(n+k)`.
- **`reliability`** mówi, ile danej osi w ogóle wiemy — brak danych ≠ zero. UI pokazuje to jako szarość, nie jako „zły setup".
- **`conviction_pct`** rozwiązuje problem 2.6: ranking jest niezależny od poziomu bazy. `conviction` (absolutna) zostaje jako kalibracja/sizing, ale **sortowanie i presety idą po percentylu**.

### 3.4 Profile rynkowe (wagi warunkowe — nie osobne systemy)
| Profil | Reguła (na osiach) | Efekt wag | Trafność zmierzona |
|---|---|---|---|
| **REVERSAL_SWEEP** | sweep + `structure > 0,15` | `structure ×1,4`, `indicator ×0,4`, `trend ×0,5`, `divergence ×1,2` | **75,2 %** (n=117) |
| **LATE_CHASE** | `stage ≥ 4` lub `retrace > 1,5` | `position ×1,6`, `trend ×0,6` | **5,3 %** przy stage 4 |
| **TREND_CONTINUATION** | `structure > 0,15` ∧ `trend > 0,1` ∧ `regime > −0,2` | `trend ×1,3`, `indicator ×1,2` | 56 obserwacji |
| **COMPRESSION** | wszystkie osie |x| < 0,2 | wszystko ×0,8 — „czekaj", nie „nie" | — |
| **NEUTRAL** | brak dopasowania | wagi bazowe | — |

Profil to **nie nowa decyzja binarna** — to mnożnik wag. Ten sam setup w profilu REVERSAL_SWEEP i LATE_CHASE dostaje różne `conviction` i różny rozkład wkładów, ale zawsze **jakąś** ocenę.

### 3.5 Przypadek „konflikt" (dokładnie pytanie PM)
```
conflict = min(1, min(|x_structure|, |x_indicator|) / 0,6)   gdy znaki przeciwne i oba > 0,30
```
Konflikt **nie wycina setupu** — obniża conviction, ustawia `profile.secondary` i pokazuje w UI chip „⚡ konflikt: struktura ▲ / wskaźniki ▼". Decyzja o wejściu zostaje u tradera, ale z jawną informacją, **co** jest sprzeczne. Historycznie tej osi nie mogę jeszcze zmierzyć (brak wskaźników w obs) — dlatego jest to **jedyne miejsce audytu bez pomiaru** i pierwszy kandydat do walidacji po P2.

### 3.6 Co zmierzyłem jako sygnał (lifty, n ≥ 40)
| Cecha | Bin | n | lift (log-odds) |
|---|---|---|---|
| `stage` | 5 | 53 | **+2,42** |
| `entry_variant` | `post_sweep_reclaim` | 101 | **+2,15** |
| `sweep` | tak | 117 | **+2,10** |
| `retrace` | ≥ 2,0 (głębokie cofnięcie) | 59 | **+1,53** |
| `trend_align` | przeciwny do trendu | 147 | **+1,17** |
| `bos_age` | ≥ 12 | 247 | +0,75 |
| `context_score` | 5–6,5 (spokój) | 53 | +0,75 |
| `sl_atr` | 0,5–1 | 220 | +0,55 |
| `bos_age` | 1–3 | 80 | **−1,93** |
| `stage` | 4 | 187 | **−1,45** |
| `context_score` | ≥ 7,5 (gorąco) | 300 | **−1,26** |
| `retrace` | 0,25–0,75 | 173 | −0,9 … −0,95 |
| `sweep` | nie | 609 | −0,71 |
| `sl_atr` | 1–2 | 219 | −0,67 |

Interpretacja praktyczna: **wygrywa cierpliwość po wybiciu płynności, przegrywa pościg i „potwierdzenie" trendu.** To dokładnie Twoja intuicja o chasing — teraz jest zmierzona, z liczbami i progami.

---

## 4. Wyniki walidacji (out-of-fold, 5 bloków, n=726)

### 4.1 Ranking (AUC)
| Model | AUC OOF | min | max |
|---|---|---|---|
| `score_q` (obecny scoring) | **0,499** | 0,398 | 0,579 |
| `context_score` (obecny „sedzia") | 0,404 | 0,066 | 0,842 |
| oś *structure* sama | 0,772 | 0,574 | 0,916 |
| **silnik wieloosiowy (conviction)** | **0,817** | 0,622 | 0,948 |

Wieloosiowość daje **+0,045 AUC ponad najlepszą pojedynczą oś** i **+0,32 ponad obecny score**. (Wariancja między blokami jest duża — 0,63–0,95 — bo bloki mają po 145 setupów; to argument za walidacją kroczącą w produkcji, patrz P6.)

### 4.2 Kalibracja (decyle `conviction_pct`, out-of-fold)
| decyl | pct | n | trafność | % sweep | % LATE_CHASE |
|---|---|---|---|---|---|
| 1 | 0–10 | 72 | **0,0 %** | 0 % | 92 % |
| 2 | 10–20 | 73 | 5,5 % | 0 % | 78 % |
| 3 | 20–30 | 72 | 1,4 % | 0 % | 44 % |
| 4 | 30–40 | 73 | 4,1 % | 0 % | 15 % |
| 5 | 40–50 | 73 | 8,2 % | 0 % | 27 % |
| 6 | 50–60 | 72 | 6,9 % | 0 % | 14 % |
| 7 | 60–70 | 73 | 20,5 % | 0 % | 34 % |
| 8 | 70–80 | 72 | 36,1 % | 1 % | 31 % |
| 9 | 80–90 | 73 | **71,2 %** | 67 % | 18 % |
| 10 | 90–100 | 73 | **69,9 %** | 93 % | 1 % |

Gradient od 0 % do ~70 % (decyle 9–10: 71,2 % i 69,9 % — na samym szczycie lekka inwersja, sygnał, że 10 % najlepszych setupów jest już jednorodne). To **dokładnie to, czego brakuje obecnemu systemowi**: informacja jest ciągła i uporządkowana, a nie „jest/nie ma".

### 4.3 Presety: nowa logika vs obecna (ten sam zbiór OOF, baza 22,5 %)
| Wybór | n | % uniwersum | trafność |
|---|---|---|---|
| wszystko | 726 | 100 % | 22,5 % |
| **conviction_pct ≥ 70** | 218 | 30 % | **59,2 %** |
| **conviction_pct ≥ 90** | 73 | 10 % | **69,9 %** |
| **profil REVERSAL_SWEEP** | 117 | 16 % | **75,2 %** |
| bez LATE_CHASE ∧ pct ≥ 50 | 292 | 40 % | 40,4 % |
| `score_q ≥ 50` (obecna logika) | 238 | 33 % | **25,2 %** |
| `score_q ≥ 55` (obecna logika) | 63 | 9 % | 39,7 % |

Obecny próg `score_q ≥ 50` daje +2,7 pp ponad bazę (szum). Nowy preset `conviction_pct ≥ 70` daje **+36,7 pp** przy 30 % uniwersum.

### 4.4 Snapshot „przed/po" na dzisiejszym rynku (196 tokenów, tylko odczyt)
| Metryka | Wartość |
|---|---|
| tokeny ze wspólną oceną | 179 |
| **stara logika odrzuciłaby (swing < 0)** | **171/179 = 96 %** |
| z odrzuconych, które silnik ocenia w górnych 30 % | **52** |
| z odrzuconych z profilem REVERSAL_SWEEP | 5 |
| geometria vs znak score — rozjazd | 83/179 = 46 % |

Top 5 wg `conviction_pct` (pełna lista w `live_snapshot.csv`):

| token | tf | kier. | etap | pct | profil | struct | position | trend | score_q | stary werdykt |
|---|---|---|---|---|---|---|---|---|---|---|
| OP | 1h | LONG | 5 | 100 | REVERSAL_SWEEP | +1,00 | +0,97 | +0,79 | 49 | odrzucone |
| NEO | 1h | LONG | 5 | 99 | REVERSAL_SWEEP | +1,00 | +0,88 | +0,79 | 52 | odrzucone |
| GRAM | 1h | LONG | 5 | 99 | REVERSAL_SWEEP | +1,00 | +0,82 | +0,79 | 60 | odrzucone |
| KAITO | 1h | SHORT | 3 | 98 | REVERSAL_SWEEP | +1,00 | +0,85 | −0,46 | 48 | odrzucone |
| JTO | 3h | LONG | 3 | 98 | REVERSAL_SWEEP | +1,00 | +0,15 | +0,79 | 28 | odrzucone |

**Uwaga metodologiczna:** to demonstracja **maszynerii**, nie dowód edge — oś wskaźników nie jest jeszcze zasilana, więc ranking opiera się na strukturze/pozycji/trendzie. Dowodem jest punkt 4.1–4.3 (tam oś wskaźników też nie ma danych, a i tak mamy 0,817).

---

## 5. Architektura przepływu danych (Data Pipeline & UX)

### 5.1 Jedno źródło prawdy: rekord oceny, nie „sygnał"
```
[świece 15m/1h/3h/1d]  (kolektor przyrostowy, cron 15 min)
        │
        ▼  L0  cechy        (surowe: sweep_age, bos_age, zone, retrace, atr, funding…)
        ▼  L1  wskaźniki    (9 wskaźników + warianty → percentyl w kohorcie)
        ▼  L2  osie (7)     (x ∈ [−1,1] + reliability)
        ▼  L3  profil       (mnożniki wag warunkowe)
        ▼  L4  werdykt      (conviction, conviction_pct, p_win, conflict, veto, missing)
        ▼  L5  wynik        (triggered, MFE/MAE, realized_r vs PLAN)
        │
        └──► ctx_eval (SQLite) ──► /api/v1/ctx/* ──► ScreenerTable (6 kolumn, 3 widoki)
                                    └──► /api/v1/ctx/trace/:token (rozkład osi, „skąd tyle punktów")
```

Zasady, które usuwają chaos:
1. **Jeden rekord = `(token, tf, candle_ts, engine_version)`** — ten sam klucz w `score_cache`, `ctx_eval` i `ctx_outcome`. Koniec sklejania po czasie.
2. **Zamrożenie:** rekord powstaje wyłącznie na **zamkniętej świecy** (`candle_ts`), a wszystkie pola są niezmienne po zapisie. Zmiana konfiguracji → nowy `engine_version` (stary rekord zostaje) — tak jak już działa `config_hash` w `score_cache`.
3. **Każde pole ma jednego właściciela** (tabela w 2.7 pokazuje, że dziś `score_q`, `context_score`, `tier` liczą „kontekst" niezależnie — po zmianie tylko `ctx_eval` liczy kontekst, a `triage` dostarcza **surowe** cechy struktury, nie punkty).
4. **`missing` jako obywatel pierwszej kategorii** — brak danych jest jawny (chipy w UI), nie zamieniany na zero.
5. **Pomiar wyniku osobno** (`ctx_outcome`): `triggered`, `mfe_r`, `mae_r`, `realized_r` **względem planu**. To naprawia 2.5 i umożliwia sensowną kalibrację.

### 5.2 Metryki syntetyczne widoczne w screenerze (6 kolumn, koniec z 40 kolumnami)
| # | Kolumna | Typ | Co mówi traderowi w 1 sekundę |
|---|---|---|---|
| 1 | **Konfluencja** | `conviction_pct` + pasek 0–100 (gradient, nie kolor binarny) | jak setup wypada na tle rynku **teraz** |
| 2 | **Profil** | chip: `REVERSAL_SWEEP` / `TREND` / `LATE_CHASE` / `COMPRESSION` | **jak** grać: czekaj na reclaim / jedź z trendem / nie goń |
| 3 | **Faza** | etap 1–6 (ludzkie etykiety już wdrożone w `t56fc8c35`) + `stage 4` = „spóźniony" | gdzie jesteśmy w ruchu |
| 4 | **Konflikt** | ⚡ 0–100 % (struktura vs wskaźniki) | jedyny moment, gdy trzeba patrzeć na wykres |
| 5 | **Jakość geometrii** | RR + `sl_atr` + szerokość strefy (ikony ✓/!/✕) | czy setup jest w ogóle wykonalny |
| 6 | **Brakuje** | chipy: `funding stary`, `brak 1d`, `wskaźniki niepoparte` | czego brakuje do podniesienia oceny (nie: „zły setup") |

Rozkład osi (sparkline 7 słupków −1..+1) w tooltipie/rozwinięciu wiersza = „dlaczego tyle punktów". Bez tego trader nie zaufa liczbie — i słusznie.

### 5.3 API (kontrakt; wzorowany na istniejącym `scoreRoutes`)
```
GET /api/v1/ctx/batch?tokens=BTC,ETH&tf=1h    -> { rows: {BTC: <rekord ctx-1>}, counts, engine_version }
GET /api/v1/ctx/trace/:token?tf=1h            -> pełny rekord + contributions + features
GET /api/v1/ctx/presets                       -> lista presetów (JSON, edytowalne)
POST /api/v1/ctx/presets/:id                  -> zapis presetu (walidacja schematu)
POST /api/v1/ctx/:token/feedback              -> {label, tags, comment} -> ctx_eval.pm_*
GET /api/v1/ctx/calibration                   -> AUC kroczące, baza, świeżość komórek, n per komórka
```
Wszystkie odpowiedzi niosą `p95_ms`, `engine_version`, `stale_tfs` (jak `scoreRoutes.isStale`) — UI nigdy nie udaje świeżości.

---

## 6. Przesiew i personalizacja (presety + wkład Artema)

### 6.1 Preset = dane, nie kod
Preset to deklaratywny JSON walidowany schematem (te same reguły egzekwuje API i UI — jedno źródło prawdy):

```json
{
  "id": "reversal-sweep",
  "name": "Polowanie na Reversal ze sweepa",
  "version": 3,
  "engine_version": "ctx-1-20261126",
  "filter": {
    "and": [
      { "axis": "profile.kind", "in": ["REVERSAL_SWEEP"] },
      { "axis": "conviction_pct", "gte": 70 },
      { "axis": "axes.structure.x", "gte": 0.4 },
      { "axis": "conflict", "lte": 0.5 },
      { "axis": "veto", "eq": null }
    ],
    "not": [ { "axis": "axes.position.x", "lte": -0.5 } ]
  },
  "sort": [ { "axis": "conviction_pct", "dir": "desc" } ],
  "columns": ["conviction", "profile", "stage", "conflict", "geometry", "missing"]
}
```

Cztery presety startowe (wszystkie na tych samych danych, więc porównywalne):
| Preset | Reguła | Wynik OOF |
|---|---|---|
| **Czysty Trend Momentum** | `profile.kind = TREND_CONTINUATION` ∧ `axes.trend.x > 0,2` ∧ `conviction_pct ≥ 60` | do zmierzenia po P2 (dziś n za małe) |
| **Polowanie na Reversal ze sweepa** | `profile.kind = REVERSAL_SWEEP` ∧ `conviction_pct ≥ 50` | **n=117, 75,2 %** |
| **Bez pościgu (no-chase)** | `NOT profile.kind = LATE_CHASE` ∧ `conviction_pct ≥ 50` | n=290, 40,7 % |
| **Wszystko ciekawe (research)** | `conviction_pct ≥ 70` | n=218, 59,2 % |

### 6.2 Wkład Artema — trzy poziomy, wszystkie audytowalne
1. **Etykieta per setup** (`pm_label`: `A+`, `OK`, `spozniony`, `odrzucony`, `nie_dotyczylo`) — doklejana do rekordu, nie nadpisuje silnika. `observations` już ma `obs_comments` (6 wpisów) i `status` — to jest baza, brakuje tylko ustrukturyzowanej etykiety.
2. **Tagi taksonomiczne** (`pm_tags`): `#chasing`, `#sweep-bez-reclaimu`, `#za-blisko-oporu`, `#news`, `#niska-plynność`. Tagi zasilają **drugi target** w kalibracji.
3. **Komentarz** (`pm_comment`) — kontekst, którego nie ma w liczbach (np. „odrzucam, bo ruch był już 3 świece").

**Pętla uczenia (uczciwa, bez automatycznego samospełnienia):**
```
pm_label  ──►  kalibracja z dwoma targetami: outcome (obiektywny) + label (Twoja ocena)
           ──►  różnica między nimi = lista rozbieżności do przeglądu („silnik mówi 80, PM mówi spozniony")
           ──►  wagi osi: outcome-fit × (1−λ) + label-fit × λ,  λ ≤ 0,3 (PM nie przebija danych)
           ──►  promocja presetu dopiero po: n ≥ 30 setupów, walidacja krocząca, AUC ≥ 0,65
```
`λ ≤ 0,3` jest celowe: Twoja etykieta jest **hipotezą do sprawdzenia**, a nie prawdą objawioną — inaczej system nauczy się Twoich uprzedzeń zamiast rynku.

---

## 7. Schemat danych (gotowy)

- **JSON Schema rekordu oceny:** `schema/context_record.schema.json` (draft 2020-12, waliduje się; `conviction` 0–100, `conviction_pct` percentyl, `veto` tylko geometria).
- **DDL SQLite:** `schema/ctx_eval.sql` — tabele `ctx_eval`, `ctx_cell` (kalibracja komórek, ten sam wzorzec co `bb-stats.js`), `ctx_weight`, `ctx_config`, `ctx_outcome`; widok `v_ctx_latest`; indeksy pod sortowanie po `conviction_pct` i filtr profilu. **Przetestowane wykonaniem** (DDL + insert + widok).
- **Przykładowy rekord** (skrócony, pełny w `validation_results.json`):
```json
{
  "v": "ctx-1", "engine_version": "ctx-1-20261126", "ts": 1795720800000,
  "token": "OP", "tf": "1h", "direction": "LONG",
  "axes": {
    "structure":  {"x": 0.997, "reliability": 0.86, "coverage": 1.0},
    "position":   {"x": 0.974, "reliability": 0.88},
    "indicator":  {"x": 0.000, "reliability": 0.00},
    "regime":     {"x": 0.457, "reliability": 0.90},
    "trend":      {"x": 0.794, "reliability": 0.92},
    "divergence": {"x": 0.120, "reliability": 0.40},
    "flow":       {"x": 0.000, "reliability": 0.00}
  },
  "profile": {"kind": "REVERSAL_SWEEP", "secondary": [], "weight_multipliers": {"structure": 1.4, "indicator": 0.4}},
  "logit": 3.11, "logit_rank": 4.11, "conviction": 95.7, "conviction_pct": 100.0, "band": "mocny",
  "p_win": 0.957, "conflict": 0.0, "veto": null,
  "missing": ["indicator_pct", "flow.funding"],
  "contributions": {"structure": 1.24, "position": 1.02, "trend": 0.39, "regime": 0.27}
}
```

---

## 8. Plan wdrożenia krok po kroku

| Krok | Co | Pliki | Kryterium akceptacji |
|---|---|---|---|
| **P0** (0,5 d) | **Naprawa pomiaru**: `ctx_outcome` z `triggered`, `mfe_r`, `mae_r`, `realized_r` liczone **względem planu**; rozdzielenie „invalidacja" od „przegrana" | `triage/run_triage.py`, `observations/run_observations.py`, nowy `schema/ctx_eval.sql` | na 100 świeżych setupach: 100 % ma `mfe_r`/`mae_r`; `realized_r` dla `tp` ≥ 0,9 × plan `rr` (dziś mediana 0,32 R) |
| **P1** (0,5 d) | **Normalizacja score**: percentyl `(token, tf, cohort)` + znak kierunkowy; `score_cache` dostaje kolumnę `pct`; API zwraca `pct` obok surowego | `scoring/score_cache.mjs`, `backend/scoreRoutes.js`, `scoring/schema.sql` (+migracja) | 196 tokenów: `pct` w [0,100], równomierny rozkład (decyle 8–12 %), brak zależności od skali tokenu (corr(|score|, pct) < 0,3) |
| **P2** (1 d) | **Silnik + konfiguracja**: `context_engine.py` → produkcyjny modul (albo port do JS `src/contextEngine.js`, decyzja: **Python w cronie**, bo cała kalibracja i tak jest w Pythonie), `ctx_config` v1 z wagami z tego audytu, zasilenie osi *indicator* (percentyl) i *flow* (funding/OI) | `ctxdemo/` → `/root/context/`, cron `run_context.py` co 15 min | dla 196 tokenów powstaje rekord `ctx-1`; `eval` < 5 s; 0 wyjątków w 24 h |
| **P3** (0,5 d) | **API**: `/api/v1/ctx/batch`, `/trace`, `/calibration` (read-only, `no-store`) | `backend/ctxRoutes.js` + rejestracja w `server.js` | `p95` < 150 ms dla 200 tokenów; `stale_tfs` poprawnie oznacza nieświeże |
| **P4** (1 d) | **UI**: kolumny 1–6 z sekcji 5.2, rozkład osi w rozwinięciu, 3 widoki (Trend / Reversal / Wszystko), sortowanie po `conviction_pct`; **bez** zmiany starych kolumn (feature flag `?ctx=1`) | `src/ScreenerTable.jsx`, `src/components/ContextPanel.jsx`, `src/api.js` | klik w wiersz pokazuje 7 osi + `contributions`; brak regresji starego widoku (feature flag off = identyczne renderowanie) |
| **P5** (0,5 d) | **Feedback Artema**: `pm_label`/`pm_tags`/`pm_comment` w UI + `POST /ctx/:token/feedback`; raport rozbieżności „silnik vs PM" | `backend/ctxRoutes.js`, `observationsRoutes.js`, UI | 10 setupów z etykietą; raport rozbieżności generuje się automatycznie |
| **P6** (1 d) | **Auto-rekalibracja + monitoring**: cron dzienny przelicza komórki/wagi (outcome + λ·label), zapisuje nowy `engine_version`; panel `ctx/calibration` pokazuje AUC kroczące 7/30 dni, bazę, n per komórka | `context/fit_ctx.py`, cron 23:45, `EngineHealth.jsx` | AUC kroczące widoczne; **auto-promocja tylko przy AUC ≥ 0,65 i n ≥ 300**; rollback = przełączenie `engine_version` |

**Kolejność jest nienegocjowalna:** P0 przed P2 (bez uczciwego targetu kalibracja nauczy się artefaktów), P1 przed P3 (inaczej oś *indicator* nie istnieje). P4 to tylko warstwa prezentacji — nie może iść pierwsza.

**Ryzyka i mitygacja:**
- *Overfit na 2 dniach* → walidacja krocząca (P6), kurczenie komórek (k=12), promocja progów tylko po n ≥ 300; wagi są **wersjonowane**, więc można wrócić.
- *Rozjazd PM vs dane* → λ ≤ 0,3 i obowiązkowy raport rozbieżności.
- *Podwójne liczenie kontekstu* (stary `triage` + nowy silnik) → `triage` zostaje jako **źródło cech struktury**, traci prawo liczenia punktów kontekstu (jedno źródło: `ctx_eval`).
- *Wydajność UI* → jedno zapytanie `v_ctx_latest`, rekordy prekomputowane w cronie, brak liczenia w przeglądarce (dziś `ScreenerTable` liczy scoring w kliencie — linie 506–860 — to główne źródło „rozregulowania": dwa różne wyniki dla tego samego tokenu).

---

## 9. Czego ten audyt NIE twierdzi

- **Nie twierdzę, że silnik ma edge.** Twierdzę, że **rankuje** (AUC 0,817 OOF) — edge zależy od wyjść (exit logic), których nie audytowałem.
- **Nie twierdzę, że sweep zawsze działa.** W próbie z jednego reżimu wzrostowego 75,2 %; w trendzie spadkowym może się odwrócić. Dlatego `engine_version` + walidacja krocząca, a nie „stały zestaw wag".
- **Nie twierdzę, że score_q jest bezwartościowy na zawsze** — twierdzę, że **w obecnej formie** (surowa suma, brak normalizacji, brak rozdzielenia wymiarów) nie rankuje: AUC 0,499.
- **Nie twierdzę, że 2 dni to dowód.** To pierwszy pomiar i punkt startowy kalibracji; wszystkie liczby są odtwarzalne (skrypty w załącznikach).

---

## 10. Załączniki (artefakty tego audytu)

| Plik | Co to jest |
|---|---|
| `context_engine.py` | referencyjna implementacja silnika (osie, kurczenie, profile, werdykt, `rank_cohort`) — czysta, bez I/O |
| `validate_engine.py`, `validation_out.txt`, `validation_results.json` | walidacja OOF (5 bloków), AUC, kalibracja decylowa, presety |
| `ctx_config.json` | wagi i komórki kalibracyjne nauczone na 726 rozliczonych setupach (`engine_version = ctx-1-20261126`) |
| `live_snapshot.py`, `live_snapshot.csv` | snapshot „przed/po" na dzisiejszym rynku (179 tokenów) |
| `schema/context_record.schema.json` | JSON Schema rekordu oceny (`ctx-1`) |
| `schema/ctx_eval.sql` | DDL magazynu oceny + kalibracji + pomiaru wyniku (przetestowane) |
| `probe_*.py` | wszystkie zapytania pomiarowe użyte w tym raporcie (odtwarzalne) |

**Reprodukcja:** `python3 validate_engine.py` (walidacja) · `python3 live_snapshot.py` na VPS w `/root/ctxdemo/` (snapshot) — dane czytane **tylko do odczytu**, żadnych zapisów do baz produkcyjnych.

---

## 11. Znalezisko P0 poza zakresem merytorycznym (zweryfikowane niezależnie)

Podczas audytu sprawdziłem **stan faktyczny** shadow-engine v34, bo plan P6 (walidacja krocząca) zakłada żywy zapis setupów:

```
ls -la /root/forward_v34.py        -> 0 bajtów (pusty plik, 26.11 13:39)
ls /root/data/forward_v34          -> No such file or directory
/var/log/forward_v34.log           -> nie istnieje
crontab: 8 * * * * cd /root && python3 forward_v34.py --live >> /var/log/forward_v34.log
```

Pusty plik uruchamiany co godzinę kończy się kodem 0 i **nic nie zapisuje** — czyli „live shadow v34" nie zbiera danych,
mimo raportów o wdrożeniu (karty `t_7e4d4414`, `t_2a861068`). Konsekwencja dla tego audytu: **nie ma żywego, niezależnego
strumienia wyników**, na którym można by prowadzić walidację kroczącą. To pierwszy krok P0 w praktyce: albo odtworzyć
`forward_v34.py`, albo zaakceptować, że jedynym źródłem prawdy jest `obs.sqlite` (który działa i ma 1 637 obserwacji).

Zgłaszam to jako fakt zmierzony, nie jako ocenę czyjejś pracy — plik sprawdziłem bezpośrednio na VPS.

## 12. Relacja do równoległego audytu

W repo istnieje równoległy dokument z innej karty (`docs/audits/AUDYT-M3-KONTEKST-ARCHITEKTURA-2026-11-26.md`, karta
`t_08b1f51d`) z koncepcją rekordu `Assessment` i prototypem JS (`docs/audits/prototype-ctx/ctx.mjs`). **Nie dubluję go —
uzupełniam**: tam jest projekt pojęciowy i prototyp JS, tutaj jest **pomiar na produkcji + kalibracja wag + walidacja
out-of-fold + gotowy schemat SQL/JSON z testami**. Wnioski są zbieżne w trzech punktach (skala nieograniczona, bramki
zerojedynkowe w UI/triage, potrzeba jednego rekordu oceny) — rekomendacja: połączyć oba przy P2, biorąc:
schemat pojęciowy osi i „dlaczego" z tamtego dokumentu, a macierz wag, kurczenie i walidację z tego.
