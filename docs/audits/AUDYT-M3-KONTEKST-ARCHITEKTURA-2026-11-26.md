# AUDYT ARCHITEKTURY — Wielowymiarowa ocena kontekstu i przepływ informacji

**Karta:** `t_08b1f51d` · **Zleceniodawca:** Artem (PM) · **Wykonawca:** @dev (model MiniMax-M3)
**Data:** 2026-11-26 · **Podstawa:** pomiary na produkcji (VPS ${VPS_HOST}) + kod z `~/hl-screener-vps-sources`
**Zasada:** każda liczba w tym dokumencie pochodzi z wykonanego zapytania lub z konkretnej linii kodu (Załącznik A).

---

## 0. Streszczenie (TL;DR)

1. **Problem nie polega na tym, że brakuje danych.** System ma dziś **5 niezależnych skal oceny** (score wariantowy,
   `score_q` z triage, `lb_score` Lil Bena, `W1_n` Ichimoku, `W3_n` percentylowy) — i **żadnej wspólnej definicji**,
   która pozwoliłaby je zestawić. Każdy konsument normalizuje je po swojemu.
2. **Zero-jedynkowość nie jest w liczbach — jest w bramkach i w renderze.** Score jest ciągły, ale UI redukuje go
   do znaku (`🐂/🐻`), a triage redukuje `score_q` do tieru przez klify (`<50 → T0`, `<60 → T1`).
   Efekt zmierzony dziś: **179 sygnałów → T0 85,5 % / T1 14,5 % / T2 0 / `would_alert` 0**. Lejek jest zamknięty.
3. **Przypadek „geometria krzyczy LONG, score −57” nie jest konfliktem, tylko błędem modelu pojęciowego.**
   Jeden skalar miesza *momentum* (kontynuacja) z *wyczerpaniem* (rewers). Ten sam `−57` znaczy „silna bessa, graj
   dalej w dół” **albo** „skrajne wyprzedanie, paliwo do odbicia”. Rozdzielenie tych dwóch osi jest **całą** odpowiedzią
   na pytanie Artema o reversal vs kontynuację (§3.3).
4. **Rekomendacja główna:** jeden kanoniczny rekord oceny (`Assessment`) z **wektorem dowodów po rodzinach**,
   **konfluencją**, **spójnością (conflict)**, **profilem rynkowym jako rozkładem prawdopodobieństwa** (nie przynależnością),
   **metryką pościgu (chasing)** i **pełnym „dlaczego”**. Wszystko inne (tabela, feed, v34, alerty) czyta ten sam rekord.
5. **Znalezisko P0 poza zakresem merytorycznym, ale krytyczne:** `/root/forward_v34.py` ma **0 bajtów**, cron `:08` co godzinę
   uruchamia puste polecenie, baza `/root/data/forward_v34/` nie istnieje, log nie istnieje. Raportowane jako „wdrożone
   live shadow” (karty `t_7e4d4414`, `t_2a861068`) — **nie działa**. Szczegóły: §1.4, F8.

| Obszar | Stan dziś | Werdykt |
|---|---|---|
| Silnik wskaźnikowy (9 wskaźników, warianty) | działa, ciągły w założeniu | skala nieograniczona, brak atrybucji w cache |
| Geometria / SMC (etapy 0–6, `score_q`) | działa (cron `:25`) | klify + sprzeczne komunikaty (`0/15` przy RR 5,21) |
| Kontekst (Ichimoku W1, reżim, breadth) | policzony w v34, **nieaktywny decyzyjnie** | brak wejścia do screenera |
| Przepływ danych | 8 silników, 8 baz, 8 harmonogramów | brak kontraktu, kolizje (`:07`), rozjazd świeżości 5 min vs 60 min |
| Wkład Artema | obserwacje + 9 tagów + `/observations/report` | tagi nie są sprzężone z metrykami → nie kalibrują |
| Presety | 3 presety **tylko wag** | brak filtra po geometrii/reżimie/świeżości |

---

## 1. Stan faktyczny (zmierzony, nie z raportów)

### 1.1 Pięć skal, które dziś istnieją równolegle

| # | Źródło | Plik | Skala | Co naprawdę mierzy | Konsument |
|---|---|---|---|---|---|
| S1 | Score wariantowy | `src/scoringCore.js` | **otwarta, ±12 000** (mediana swing −1 390 wg `v34-MATRYCA-DECYZYJNA §2.3`) | suma `sygnał × waga × mnożnik_tokenu`, 9 wskaźników × warianty | tabela, `/api/v1/score/batch`, cache |
| S2 | `score_q` triage | `triage/triage_core.py:331` | 0–100 (suma 6 składników, max 100) | „jakość setupu” — struktura 25, warstwy 20, ekstremum 15, TF 15, geometria 15, kontekst 10 | `/api/triage/latest`, badge w tabeli, drill |
| S3 | `lb_score` (Lil Ben W2) | `/root/forward_lilben.py:292` | 0–100 (htf 25, geo 20, rr 20, retr 15, fresh 10, sweep 10) | jakość setupu strukturalnego na TF 2h | feed v34 (martwy), plan egzekucji |
| S4 | `W1_n` Ichimoku | silnik v34 (poza screenerem) | 0–100 **per kierunek** (LONG i SHORT liczone równolegle) | kontekst chmury/kierunku | tylko log v34 |
| S5 | `W3_n` percentylowy | `v34-MATRYCA-DECYZYJNA §2.3` | percentyl 0–100 w kohorcie | kontekst screenera względem uniwersum | tylko log v34 |

**Wniosek:** S1 i S2 są dziś prezentowane **obok siebie** w jednym wierszu tabeli (`ScreenerTable.jsx:1704–1712`),
ale nie mają wspólnej osi. Użytkownik widzi dwie liczby w różnych skalach i musi je sam godzić w głowie — to jest
źródło „rozregulowania”, o którym mówi Artem.

### 1.2 Dowody pomiarowe (żywe API, 2026-11-26 ~19:19 UTC)

```
GET /api/v1/score/batch?tokens=BTC,ETH,SOL
  BTC  scalp −57,46   swing −422,47
  ETH  scalp −82,61   swing −594,88
  SOL  scalp −60,47   swing −757,31     (config_hash a4b25959caca2f1a)
GET /api/v1/score/status → 737 wierszy cache, 196 tokenów, wiek 14 min

GET /api/triage/latest  (snapshot utc 18:25:01 — 40 min starszy niż score)
  counts: signals 179 · T0 153 (85,5 %) · T1 26 (14,5 %) · T2 0 · would_alert 0
  context.score 4,17 („kompresja/niepewny”), koncentracja 55,9 % uniwersum po tej samej stronie
```

Trzy wiersze z tego samego snapshotu pokazują, gdzie pęka czytelność:

| Token | stage | setup_state | score_q | tier | rr_entry | `components.geometry` | Komunikat `missing` |
|---|---|---|---|---|---|---|---|
| 0G | 3 | **INVALIDATED** | 31 | T0 | **5,21** | 0 | „geometria 0/15 (RR od wejścia 5,21)” |
| BTC | 4 | FILLED | 46 | T0 | 1,44 | 1 | „2 niezależne warstwy (potrzeba >=4)”, `components.layers=8` |
| ETH | 3 | **INVALIDATED** | 32 | T0 | 2,17 | 0 | „TF 1h za niski”, `components.layers=8` |

Dwa defekty widoczne gołym okiem:
- **0G:** geometria 0/15, choć RR 5,21 to poziom „elite” (`geometry_base(5,21) = 15`, `triage_core.py:52–73`).
  Powód realny: `setup_state == INVALIDATED` → `c_geom = 0` (`triage_core.py:389–393`). Komunikat **sugeruje problem z RR**,
  którego nie ma. Użytkownik dostaje fałszywą diagnozę.
- **BTC/ETH:** `components.layers = 8` to **punkty** (`LAYER_POINTS[2] = 8`), a `missing` mówi „2 niezależne warstwy”.
  Ten sam klucz (`layers`) niesie dwie różne jednostki w jednym rekordzie.

### 1.3 Przepływ danych — jak jest dziś (8 silników, 8 baz, 8 harmonogramów)

```
cron (VPS)                                   →  zapis
:02/:17/:32/:47  collect_incremental.mjs      →  /root/data/<TOK>/perp/hyperliquid/<tf>/data.json   (L0)
*/5              scoring/refresh.mjs --changed-only → /root/data/scoring/score.sqlite (score_cache)  (S1)
:25 (co h)       triage/run_triage.py         →  /root/data/triage/triage.sqlite (42 MB, snapshot)   (S2)
:07 (co h)       forward_lilben.py            →  /root/data/forward_lilben/lb.sqlite                 (S3)
:14 (co 3 h)     forward_3h.py                →  /root/data/forward_3h/v3h.sqlite
:09              forward_v32.py               →  /root/data/forward_v32/v32.sqlite
:11              forward_v33.py               →  /root/data/forward_v33/v33.sqlite
:08              forward_v34.py (0 B!)        →  BRAK (baza i log nie istnieją)
:07              gex_live_job.py              →  log (kolizja minuty z lilbenem)
:01/:16/:31/:46  spot_ignition.py, spot_reversion.py → /root/data/spot_screener/*.sqlite (3 bazy)
:32              run_observations.py --ingest/--resolve → /root/data/observations/obs.sqlite (5,8 MB)
*/15             portfolio_guard.py
```

Cztery problemy architektoniczne wynikające wprost z tego zestawienia:

1. **Brak jednego pisarza na warstwę.** Trzy różne silniki liczą „jakość setupu” (S2, S3, S4) na trzech różnych
   definicjach i trzech różnych interwałach, a konsument (tabela) pokazuje je w jednym wierszu.
2. **Sprzężenie przez pliki innego silnika.** `run_triage.py:302–311` importuje `lb_context` z
   `/root/research/lil_ben/pb/` i czyta `lb.sqlite` innego silnika; `observations_sources.py:342` robi to samo.
   Konsekwencja: **geometria screenera zależy od modułu badawczego i bazy Lil Bena**. Dowód obejścia tego problemu
   jest w kodzie: `_normalize()` w `triage_core.py:94–124` czyta **oba** warianty nazw pól (`sweep_seen`/`sweep`),
   bo producenci się rozjechali.
3. **Rozjazd świeżości.** `scoreRoutes.js:38` ustawia próg `stale` na `max(60 min, TF)`, przy realnej kadencji
   odświeżania **5 min** → dane sprzed 55 minut są oznaczane jako świeże. Triage jest godzinny, score 5-minutowy,
   a tabela pokazuje oba w jednym wierszu bez „as of” per kolumna.
4. **Harmonogram bez właściciela.** `:07` ma dwa joby, `:08` ma job, który nic nie robi, `:02/:17/:32/:47` ma kolektor
   i reversion w tej samej minucie. Nie ma orkiestratora, który pilnuje kolejności (świece → wskaźniki → ocena → publikacja).

### 1.4 Znalezisko P0: v34 „live shadow” nie istnieje

```
root@$VPS_HOST:~# ls -la /root/forward_v34.py
-rwxr-xr-x 1 root root 0 Nov 26 13:39 /root/forward_v34.py          ← 0 bajtów
root@$VPS_HOST:~# crontab -l | grep v34
8 * * * * cd /root && python3 forward_v34.py --live >> /var/log/forward_v34.log 2>&1
root@$VPS_HOST:~# ls /root/data/forward_v34/  → No such file or directory
root@$VPS_HOST:~# tail /var/log/forward_v34.log → (brak pliku)
```

Karty `t_7e4d4414` i `t_2a861068` raportują wdrożenie skryptu i inicjalizację bazy `v34.sqlite`.
**Stan faktyczny: skrypt pusty, bazy brak, log nie powstaje, cron nie robi nic i nie zgłasza błędu.**
To dokładnie ten sam wzorzec, który audyt ma wyeliminować: *„zielony” status bez pokrycia w artefakcie*.
Do decyzji Artema: **odtworzyć skrypt czy wyłączyć cron** — ale nie zostawiać cichego no-opu (§7, krok P0).

---

## 2. Diagnoza: 12 defektów (objaw → dowód → skutek → naprawa)

| # | Defekt | Dowód | Skutek dla Artema | Naprawa (skrót) |
|---|---|---|---|---|
| **F1** | Pięć niekompatybilnych skal bez crosswalki | §1.1 | dwie liczby w wierszu nie do pogodzenia | jeden rekord, jedna skala 0–100 + `provenance.raw` |
| **F2** | Render redukuje score do znaku | `ScreenerTable.jsx:1801` `isNeutral = score > -0.5 && score < 0.5` przy score ±60…±750 → neutral **nigdy** nie występuje | każdy wiersz wygląda „po jednej stronie”, brak niuansu | pasek siły + konfluencja + spójność |
| **F3** | Klify tierów | t1=50/t2=60 (`triage_core.py:22–41`), `stage>=4`, `layers>=3`; dziś T2=0, `would_alert`=0 | sygnałów „do wejścia” praktycznie brak; system milczy | progi tylko na integralność danych; ranking ciągły |
| **F4** | Sprzeczne komunikaty diagnostyczne | 0G: „geometria 0/15 (RR 5,21)” przy `INVALIDATED`; `layers` jako punkty i jako liczba rodzin | fałszywa diagnoza, nie da się nauczyć systemu | `why` per metryka z jednostką i powodem |
| **F5** | Ciche odrzucanie wariantów RSI | `scoringCore.js:142` `if (stats.wr < 50) continue` — bez śladu w `details` | score nieodtwarzalny: „dlaczego −57,5?” bez odpowiedzi | flaga `pruned` + powód w rekordzie |
| **F6** | Brak atrybucji w cache | `scoring/schema.sql` ma tylko `scalp, swing`; `details[]` liczone i **wyrzucane** | brak „który wskaźnik dał tę liczbę” | kolumna `components` (JSON) w rekordzie |
| **F7** | Rozjazd świeżości | próg `stale` = `max(60 min, TF)` przy kadencji 5 min (`scoreRoutes.js:39, 68`); triage 60 min vs score 5 min; dziś różnica 40 min | decyzja na danych o różnym wieku, bez oznaczenia | `freshness` per pole + jeden `asof` |
| **F8** | v34 nie działa | §1.4 | fałszywe poczucie, że mierzymy strategię | P0: odtworzyć albo wyłączyć cron |
| **F9** | Presety = tylko wagi; progi nieużywane | `SCORING_PRESETS` (9 wag + 4 progi); w `ScreenerTable.jsx` **zero** wystąpień `scalpLong`/`swingLong` (jedyne `thresholds` to progi triage, `:431` i `:506`); `evaluateToken()` (jedyne miejsce stosowania progów) wołane tylko z `backend/scoringRoutes.js` i testów | „preset” nie zmienia przesiewu, tylko kolory; nie da się ustawić „tylko reversale ze sweepa” | DSL presetu: hard + rank + kolumny (§5) |
| **F10** | Feedback nie sprzęga się z kalibracją | 9 tagów w `observationsRoutes.js:40–43`, `/observations/report` istnieje, brak mapowania **tag → pasmo metryki** | Artem taguje, ale wagi/progi się nie zmieniają | tabela `tag → band`, nocne propozycje (§6) |
| **F11** | Duplikacja logiki scoringu w UI | `ScreenerTable.jsx:26 calcScore`, `:239 calcTrendChange`, `:322 calcTrendStrength` (wagi 3/5/10, klify) **oraz** import `scoringEngine` (`:18`); harness `tools/parity/REPORT.md`: **46/46 porównań rozjechanych (100 %)** | dwie prawdy o tym samym tokenie; score zależy od tego, kto liczy | jedna implementacja + parity test jako brama CI |
| **F12** | Martwe gałęzie udające funkcje | `btcRegime` w `scoringCore.js:246–261` — żaden preset nie ustawia `btcRegime`, żaden caller nie podaje `btcScore`; `aggregateAllVariantsCore` czyta z tego `0` | filtr reżimu BTC „jest”, ale nie działa | usunąć albo wpiąć do rekordu jako `evidence.htf` |

---

## 3. Silnik kontekstu niebinarnego (Non-Binary Context Engine)

### 3.1 Zasada nadrzędna: rozdziel „stronę” od „dowodu”

Dziś jedna liczba (`total = buy − sell`) pełni trzy funkcje: kierunek, siła i jakość. To jest źródło wszystkich
niejasności. Nowy model rozdziela **cztery niezależne wymiary**, z których każdy jest ciągły:

| Wymiar | Zakres | Pytanie, na które odpowiada |
|---|---|---|
| **Strona** `side` | {LONG, SHORT, brak} | w którą stronę? |
| **Siła** `strength` | 0–100 | jak mocny jest dowód po tej stronie? |
| **Spójność** `conflict` | 0–100 % | jak bardzo niezależne rodziny się kłócą? |
| **Gotowość** `readiness` | 0–100 | czy teraz jest moment (faza + świeżość + RR), czy dopiero „obserwuj”? |

Zero-jedynkowość zostaje **tylko tam, gdzie jest fizyką rynku**: RR < 2,5, strefa poza 0,3–2,2 ATR, dane nieświeże,
setup unieważniony. Wszystko inne jest ciągłe. To jest wprost zasada z `v34-MATRYCA-DECYZYJNA §1`
(„hard-gate i score rozdzielone”) — tu rozszerzona z jednej strategii na cały screener.

### 3.2 Wektor dowodów po rodzinach (zamiast jednego skalara)

Pięć rodzin, każda **dokładnie raz** (żeby nie liczyć tego samego trzy razy):

| Rodzina | Co wchodzi (jedno przypisanie) | Sygnał |
|---|---|---|
| `structure` (S) | BOS, sweep/reclaim, strefa POI, retracement, świeżość strefy | `e_S ∈ [−1,+1]` |
| `momentum` (M) | SMA spread, PSAR, cena vs VWAP, TD count, nachylenie RSI | `e_M` |
| `exhaustion` (X) | percentyl RSI, %B Bollingera, dywergencje RSI/OBV | `e_X` (**oś odwrócona** — patrz 3.3) |
| `volume` (V) | OBV/ADL slope, delta, wolumen względny | `e_V` |
| `htf` (H) | EMA200 1d, chmura Ichimoku (W1), reżim rynku, breadth | `e_H` |
| `positioning` (P) | funding, OI, basis, bliskość likwidacji | `e_P` |

Normalizacja **wewnątrz rodziny** (naprawa F1 i skali ±12 000):

```
z_f = Σ_j w_j · s_j  /  Σ_j |w_j|          # s_j = surowy sygnał wariantu, z_f ∈ [−1, +1]
e_f = tanh(z_f)                             # miękka saturacja, brak eksplozji
e_f^pct = 2·(rank_universe(e_f)/n − 0.5)    # wariant percentylowy (lekcja W3, §2.3 v34)
c_f ∈ [0,1]                                 # confidence = udział danych dostępnych w rodzinie
```

**Reguła „brak danych ≠ 0”** (wprost z `v34-MATRYCA §4.2 S3`): brak danych → `e_f = 0`, `c_f = 0`,
a metryki złożone liczone są jako średnia **ważona confidence**, nie jako zero. Nigdy nie karzemy za brak pomiaru.

### 3.3 Przypadek kluczowy: geometria LONG (sweep dołka) vs score −57

**To nie jest konflikt — to dwie różne osie zmieszane w jednej liczbie.** Dziś `total` sumuje składniki trendowe
i kontrariańskie z arbitralnymi wagami, więc `−57` jest dwuznaczne:

- `−57` jako **momentum**: „silna bessa — graj dalej w dół” (kontynuacja),
- `−57` jako **wyczerpanie**: „skrajne wyprzedanie — paliwo do odbicia” (rewers).

Ten sam znak, przeciwne wnioski. Dlatego **w rekordzie nigdy nie ma jednego `score`** — są `e_M` (momentum)
i `e_X` (exhaustion), a profil rynkowy decyduje, jak je ważyć. Wtedy:

| Sytuacja | `e_S` (geometria) | `e_M` (momentum) | `e_X` (wyczerpanie) | Interpretacja | Strona / wielkość |
|---|---|---|---|---|---|
| Sweep dołka + reclaim + BOS HTF | **+0,8** | −0,6 | **+0,9** (skrajne OS) | **Reversal RLS**: momentum jest *przeciwnikiem*, wyczerpanie *paliwem* | **LONG**, siła z `e_S` i `e_X` |
| Sweep dołka, brak reclaimu, HTF w dół | +0,3 | −0,7 | +0,8 | fałszywy sweep — pułapka | **brak wejścia**, `watch` |
| Brak geometrii, cena −12 % od szczytu | 0,0 | −0,8 | +0,7 | wyprzedanie bez struktury = nóż spadający | **brak**, `PLT` |
| Struktura LONG, ale RSI 78 + 3 ATR od POI | +0,7 | +0,5 | −0,6 (wykupienie) | setup spóźniony (chasing) | LONG **×0,5 lub veto presetu** |

Formalnie: **macierz wag per profil** `W_p` (wiersze = rodziny), a rekord liczy **mieszankę** po przynależnościach profili:

```
p = softmax( [p_TM, p_RLS, p_PLT] )                     # 3.5 — profil jako rozkład, nie etykieta
W_eff = Σ_profil  p_profil · W_profil                   # ciągłe przejście między stylami gry
s_f   = W_eff[f] · c_f · e_f                            # wkład rodziny (znak = strona)
D     = Σ s_f / Σ |W_eff[f]|·c_f                        ∈ [−1,+1]   # strona i średnia siła
A     = |Σ s_f| / Σ |s_f|                               ∈ [0,1]     # spójność rodzin
K     = 100 · sqrt( Σ_{sgn(s_f)=sgn(D)} s_f²  /  Σ (|W_eff[f]|·c_f)² )   # konfluencja 0–100
conflict = 100 · (1 − A)
```

**Dlaczego K nie jest średnią liniową** (zmierzone w prototypie, Załącznik B): średnia liniowa
`100·|D|` jest matematycznie równa `100·strength·A`, więc siła i spójność zlewają się w jedną liczbę,
a rodziny bez sygnału rozcieńczają wynik. Na podręcznikowym reversal (sweep + reclaim + BOS HTF,
wskaźniki skrajnie ujemne) dała **35/100**, podczas gdy norma L2 po stronie dała **63/100** —
bo liczy masę dowodu *za* stroną, a nie średnią po rodzinach, które milczą. `k_lin` zostaje w rekordzie
jako diagnostyka, ale decyzja idzie na `k_l2`.

Przykładowe wagi (start, do kalibracji — **nie** do przyjęcia bez pomiaru, patrz §9):

| Profil | S | M | X | V | H | P |
|---|---|---|---|---|---|---|
| **Trend Momentum (TM)** | 0,15 | 0,35 | **−0,10** (wyczerpanie gra przeciw) | 0,20 | 0,30 | 0,10 |
| **Reversal / Sweep (RLS)** | 0,35 | **−0,05** | 0,30 | 0,10 | 0,15 | 0,15 |
| **Pułapka (PLT)** | 0,10 | 0,10 | 0,10 | 0,10 | 0,10 | 0,05 (profil diagnostyczny) |

Dzięki `p` (rozkład) nie ma „przełącznika”. Przy `p_TM=0,55 / p_RLS=0,40` system liczy kompromis i pokazuje
**oba** odczyty: „konfluencja LONG 62 (profil: Momentum 55 % / Reversal 40 %)”.

### 3.4 Faza cyklu — z etapów 0–6 na miarę ciągłą

Etap 0–6 (`stage_of`, `triage_core.py:125`) jest dobrym **językiem** (Artem już go zna i UI ma nazwy ludzkie),
ale złym **nośnikiem decyzji**, bo jest klifem: przejście 3→4 to skok o 5 punktów, a 4→5 o 7.
Zostawiamy etap jako etykietę, a decyzję opieramy na trzech miarach ciągłych:

```
progress    = clamp( (retr_depth − 0,45) / (0,85 − 0,45), 0, 1 )      # gdzie w pasmie retracementu
dist_entry  = max(0, cena − proximal) / ATR                            # ile ATR do wejścia (0 = teraz)
velocity    = Δ(progress) / Δbar   (EMA 3 barów)                       # setup buduje się czy się psuje
invalidation_dist = |cena − distal| / ATR                              # jak blisko unieważnienia
```

Rekord pokazuje: **„Etap 4 · do wejścia 0,7 ATR · RR 3,2 · świeżość 12 barów · tempo +0,14/bar”**.
Zdanie „brakuje: etap 4 < 6” (dzisiejszy komunikat) znika — zamiast niego jest liczba, którą można porównać.

### 3.5 Pościg / spóźniony ruch (chasing) — wymóg Artema jako metryka, nie jako filtr binarny

```
x_chase = 100 · clamp( 0,55·norm(dist_from_POI_ATR, 0, 2)
                     + 0,25·norm(|Δcena od BOS| / (2·ATR), 0, 1)
                     + 0,20·extreme_side_RSI , 0, 1 )      # extreme_side_RSI: 1 gdy RSI>75 lub <25 po stronie wejścia
```

| `x_chase` | Znaczenie | Zachowanie domyślne |
|---|---|---|
| 0–30 | świeżo, blisko POI | pełna wielkość |
| 30–60 | ruch trwa | `size × 0,75` |
| 60–80 | spóźnione | `size × 0,5` + żółta flaga „późno” |
| >80 | pościg | preset decyduje: **veto lub watch** (nigdy ciche odrzucenie — wiersz zostaje z powodem) |

To jest bezpośrednia odpowiedź na „odrzucanie spóźnionych ruchów chasing”: reguła przestaje być opinions
w głowie tradera, a staje się polem w rekordzie, mierzalnym i kalibrowalnym (§6).

### 3.6 Profile rynkowe — definicje miękkie (logistic), nie `if/else`

Cechy (wszystkie 0–1, percentylowo w uniwersum):

| Cecha | Definicja |
|---|---|
| `x_trend` | `|D|` z rodzin {M,H} (zgodność trendu) |
| `x_sweep` | jakość sweep/reclaim (sweep + reclaim + domknięcie poza poziomem) |
| `x_exh` | skrajność RSI/%B + dywergencja (odwrócona skala: 1 = skrajność) |
| `x_chase` | `x_chase/100` z §3.5 |
| `x_fresh` | świeżość strefy (1 = nietknięta), `1 − bars_since_BOS/40` |
| `x_struct` | kompletność struktury (BOS + POI + retracement w pasmie) |
| `x_vol` | percentyl ATR (reżim zmienności) |

```
p_TM  = σ(−1,2 + 2,4·x_trend + 1,2·x_fresh − 1,8·x_chase + 0,6·x_vol)
p_RLS = σ(−1,6 + 2,6·x_sweep + 2,0·x_exh + 1,4·x_struct − 2,2·x_chase)
p_PLT = σ(−2,0 + 2,8·x_chase + 1,6·x_exh + 1,0·(1−x_fresh) − 1,4·x_struct)
[p_TM, p_RLS, p_PLT] ← softmax(p)          # suma = 1, zawsze wszystkie trzy widoczne
```

Współczynniki startowe są **hipotezą** (analogicznie do progów 65/50 w v34). Wchodzą do decyzji dopiero po
zmierzeniu na ≥200 setupach z historią (§6.4, §9). Do tego czasu: liczone, logowane, pokazywane jako podpowiedź.

### 3.7 Czego nie robić (anty-wzorce z obecnego kodu)

1. **Nie sumować trendu z wyczerpaniem w jednym skalarnym `total`** (dziś: `scoringCore.js:203–211`) — to tworzy
   dwuznaczność §3.3.
2. **Nie używać progu na surowej sumie** (`scalpLong: 15` przy realnych wartościach ±60…±750) — próg jest w innej
   skali niż dane; dlatego w tabeli nie jest używany (F9).
3. **Nie karać zerem za brak danych** — w v34 kosztowało to odrzucenie 388 neutralnych setupów o PF 1,463.
4. **Nie robić z etapu bramki mnożnikowej** (`score_q < 60 → T0`, ponadto `stage≥4`, `layers≥3`) — iloczyn bramek
   daje 0 % w T2 przy realnym rynku.
5. **Nie liczyć tego samego wskaźnika w dwóch rodzinach** (RSI i w `momentum`, i w `exhaustion`) — dziś RSI wchodzi
   do `RSI_VARIANT_KEY_MAP` z mapowaniem na `Div`/`Momentum`, co dubluje sygnał i zawyża „liczbę warstw”.
6. **Nie liczyć konfluencji jako średniej ważonej dowodu** — zmierzone w prototypie: podręcznikowy reversal
   wychodzi 35/100, bo neutralne rodziny rozcieńczają średnią. Konfluencja ma mierzyć **masę dowodu za stroną**
   (norma L2), a nie średnią po wszystkich rodzinach (Załącznik B).

---

## 4. Architektura przepływu danych (Data Pipeline & UX)

### 4.1 Warstwy z jednym pisarzem

```
L0 ŚWiece       collector (15 min, flaga forming)      → jeden format, jeden writer
L1 Wskaźniki    server.js /indicators (jeden kod)      → indicator_version w odpowiedzi
L2 Cechy        families + geometry + context          → wewnętrzne, nie wystawiane wprost
L3 ASSESSMENT   JEDEN rekord na (token, tf, asof)      → append-only + widok latest
L4 WIDOKI       tabela · feed · observations · v34 · alerty   ← wszyscy czytają L3
L5 SPRZĘŻENIE   tagi/outcomes → kalibracja → propozycje
```

Reguły:
- **Jeden pisarz na warstwę.** L3 pisze wyłącznie job `assess_pipeline.mjs` (nowy), nie front i nie 4 silniki.
- **Jeden harmonogram.** Jeden cron `*/15` wykonuje łańcuch L0→L3 i publikuje atomowo (eliminuje kolizje `:07`
  i rozjazd 5 vs 60 min).
- **Jeden kontrakt.** JSON Schema rekordu wersjonowana; `formula_version` i `config_hash` w kluczu
  (mechanizm `hashConfig` już istnieje w `scoring/score_cache.mjs` — do ponownego użycia).
- **Historia, nie nadpisanie.** Dziś `score_cache` nadpisuje jeden wiersz na TF → Gate B w v34 była **niewykonalna**
  („0 wierszy historii”). Rekord oceny musi być append-only od pierwszej wersji.

### 4.2 Kanoniczny rekord oceny (Assessment) — JSON

```json
{
  "token": "BTC",
  "asof": 1795719908,
  "tf": "1h",
  "versions": { "formula": "ctx-1.0", "config_hash": "a4b25959", "indicators": "ind-3.2", "data": "L0-hl" },

  "side": { "label": "SHORT", "signed": -0.62, "strength": 62, "confidence": 0.93 },

  "evidence": {
    "structure": { "e": -0.71, "c": 0.95, "raw": { "stage": 4, "rr": 1.44, "fresh_bars": 9 } },
    "momentum":  { "e": -0.58, "c": 1.00, "raw": { "sma_spread_pct": -1.9, "psar": "down" } },
    "exhaustion":{ "e":  0.12, "c": 0.90, "raw": { "rsi_pct": 6.0, "bb_percentB": 8 } },
    "volume":    { "e": -0.34, "c": 0.80, "raw": { "obv_slope": -0.02, "adl_slope": -0.01 } },
    "htf":       { "e": -0.22, "c": 1.00, "raw": { "ema200_1d": false, "ichimoku": "pod chmurą" } },
    "positioning":{ "e":  0.05, "c": 0.60, "raw": { "funding_z": 0.3, "oi_chg": -0.4 } }
  },

  "confluence": { "k": 58, "conflict": 24, "method": "ctx-w1",
                  "families_aligned": 5, "families_total": 6 },

  "geometry": { "stage": 4, "stage_label": "Przygotowanie", "quality": 41,
                "rr_entry": 1.44, "sl_atr": 1.41, "zone_atr": null,
                "progress": 0.31, "dist_entry_atr": 0.0, "invalidation_atr": 2.6,
                "state": "FILLED" },

  "phase": { "label": "setup dojrzały, ale płytki RR", "velocity": -0.03, "eta_bars": null },

  "chase": { "x": 18, "state": "ok", "dist_from_poi_atr": 0.4 },

  "profiles": { "tm": 0.52, "rls": 0.33, "plt": 0.15, "dominant": "TM" },

  "risk": { "rr_entry": 1.44, "size_mult": 0.5,
            "reasons": ["RR 1,44 < 2,5 → nie wchodzimy pełną stawką"] },

  "freshness": { "candle_age_min": 4, "indicator_age_min": 4, "geometry_age_min": 4, "stale": false },

  "why": [
    { "metric": "confluence.k", "value": 58, "text": "5/6 rodzin po stronie SHORT; wyczerpanie 0,12 nie wspiera odbicia" },
    { "metric": "geometry.quality", "value": 41, "text": "RR 1,44 (poniżej progu 2,5) — geometria obniża ocenę, nie zeruje" },
    { "metric": "chase.x", "value": 18, "text": "cena 0,4 ATR od POI — wejście jeszcze nie jest spóźnione" }
  ],

  "missing": [],
  "neutral_reason": null
}
```

Zasady, które ten rekord wymusza:
- **`why` jest obowiązkowe** dla każdej metryki złożonej (konfluencja, geometria, chase, profil) — to jest
  bezpośrednia naprawa F4: komunikat mówi, **co** obniżyło ocenę i **o ile**, bez fałszywych tropów.
- **`raw`** trzyma pierwotne wartości → audytowalność i możliwość przeliczenia po zmianie formuły.
- **`confidence`** i `neutral_reason` — brak danych jest jawny (§3.2).
- **`state`** (`FILLED` / `PENDING_RETEST` / `INVALIDATED`) jest osobnym polem, nie schowanym powodem zera w geometrii.

### 4.3 Schemat SQLite (append-only)

```sql
CREATE TABLE IF NOT EXISTS assessment (
  token TEXT NOT NULL,
  tf    TEXT NOT NULL,
  asof  INTEGER NOT NULL,              -- ms; czas ZAMKNIĘTEJ świecy użytej do oceny
  formula_version TEXT NOT NULL,
  config_hash     TEXT NOT NULL,
  side_label TEXT, side_signed REAL,
  k REAL, conflict REAL,
  stage INTEGER, geometry_quality REAL, rr_entry REAL, chase_x REAL,
  profile_dominant TEXT, p_tm REAL, p_rls REAL, p_plt REAL,
  size_mult REAL,
  record_json TEXT NOT NULL,           -- pełny rekord z §4.2 (źródło prawdy dla UI)
  PRIMARY KEY (token, tf, asof, formula_version, config_hash)
);
CREATE INDEX IF NOT EXISTS idx_assess_asof ON assessment(asof);
CREATE INDEX IF NOT EXISTS idx_assess_k    ON assessment(k);

CREATE TABLE IF NOT EXISTS tag_band (   -- L5: sprzężenie wkładu Artema z metrykami
  tag TEXT NOT NULL, metric TEXT NOT NULL, band_lo REAL, band_hi REAL,
  created_ts INTEGER, PRIMARY KEY (tag, metric, band_lo)
);

CREATE TABLE IF NOT EXISTS calibration_proposal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_ts INTEGER, metric TEXT, direction TEXT, delta REAL,
  evidence_json TEXT,                  -- N, WR, PF, med_net per pasmo
  status TEXT DEFAULT 'proposed',      -- proposed | accepted | rejected
  applied_config_hash TEXT
);
```

### 4.4 Świeżość — „as of” per kolumna, nie globalna flaga

Rekord ma `asof` = czas zamkniętej świecy, a w UI **jedna** data „stan na” + kropka świeżości na wierszu.
Progi liczone **per kadencja danego pola** (`stale` dla score 5 min → próg 15 min, nie 60 min — naprawa F7).
Dodatkowo: jeśli `geometry` w rekordzie jest starsza niż 15 min (bo silnik geometrii padł), rekord **nie jest
publikowany jako świeży** — jest publikowany z `stale: true` i powodem. Nigdy nie mieszamy cichych danych.

### 4.5 Metryki syntetyczne na ekranie (maks. 7 — więcej nie da się czytać)

| Metryka | Zakres | Format w tabeli | Do czego Artem jej użyje |
|---|---|---|---|
| **Konfluencja K** | 0–100 | liczba + kolorowa belka | pierwszy sort: „gdzie rodziny mówią jednym głosem” |
| **Siła/kierunek** | −100…+100 | pasek dwustronny | widzi kierunek i to, że −20 to nie to samo co −80 |
| **Spójność (conflict)** | 0–100 % | ikona ⚡ przy konflikcie | „geometria vs wskaźniki” widoczne, nie ukryte |
| **Etap + dystans** | 0–6 + ATR | `4 · 0,7 ATR` | ile brakuje do wejścia, a nie „etap 4 < 6” |
| **Jakość geometrii** | 0–100 | liczba + RR | czy warto w ogóle patrzeć |
| **Pościg** | 0–100 | flaga „późno/OK” | wyłapywanie chasing bez myślenia |
| **Profil** | 3 słupki | `M 52 / R 33 / P 15` | wie, w jakim reżimie gra (i że to nie jest zero-jedynkowe) |

### 4.6 UX: co usunąć

- **Usunąć pojedynczy badge `🐂 −57,5`** (`ScreenerTable.jsx:1804–1832`) — to on tworzy zero-jedynkowość w głowie
  Artema. Zastąpić: pasek siły + K. Wartość surową zachować w drill-downie jako `raw` (audytowalność).
- **Usunąć lokalne liczenie score w przeglądarce** (`:521–535`, `:835–860`) — jedna prawda z L3 (naprawa F11).
- **Usunąć `calcScore`/`calcTrendChange`/`calcTrendStrength`** po wpięciu rekordu (legacy, 46/46 rozjazdów).
- **Zostawić** drill-down triage (działa, jest jedynym miejscem, które tłumaczy „dlaczego”).

---

## 5. Presety i przesiew (Screener Presets)

### 5.1 Zasada: preset nie zmienia prawdy, zmienia widok i ranking

Rozdzielamy **config sygnału** (wagi rodzin, formuła → `config_hash`) od **presetu widoku** (hard + ranking + kolumny).
Dziś te dwie rzeczy są zlepione w `SCORING_PRESETS` (wagi + progi, których nikt nie używa) — i dlatego preset
„Reversal” nic nie robi poza zmianą kolorów.

```json
{
  "id": "reversal_sweep",
  "version": 1,
  "name": "Polowanie na Reversal ze sweepa",
  "signal_config_hash": "…",                     // wagi rodzin/formuły; zmiana = nowy hash, historia nietknięta
  "hard": [
    { "metric": "freshness.stale",  "op": "eq",  "value": false },
    { "metric": "geometry.state",   "op": "in",  "value": ["PENDING_RETEST", "FILLED"] },
    { "metric": "geometry.rr_entry","op": ">=",  "value": 2.5 },
    { "metric": "chase.x",          "op": "<=",  "value": 55 },
    { "metric": "evidence.structure.raw.sweep", "op": "eq", "value": true },
    { "metric": "geometry.stage",   "op": ">=",  "value": 3 }
  ],
  "rank": [
    { "metric": "confluence.k",       "weight": 0.40 },
    { "metric": "evidence.exhaustion.e", "weight": 0.30, "transform": "side_aligned" },
    { "metric": "geometry.quality",   "weight": 0.30 }
  ],
  "size": [ { "if": "profiles.tm", "op": ">", "value": 0.55, "mult": 0.75 } ],
  "columns": ["side", "k", "stage", "chase", "rr", "profiles", "why"],
  "watch_only": true
}
```

**Reguła projektowa:** w `hard` wolno umieszczać **wyłącznie** integralność danych i geometrii
(świeżość, RR, strefa ATR, unieważnienie, sweep jako fakt strukturalny). **Nigdy** progu na skalarnej sumie
— bo to odtwarza problem F3.

### 5.2 Trzy presety startowe

| Preset | Hard (minimalny) | Ranking | Kogo dotyczy |
|---|---|---|---|
| **Czysty Trend Momentum** | świeżość, RR ≥ 2,5, `stage ≥ 3`, `chase ≤ 40`, `evidence.htf.e` zgodny z `side` | `K × 0,5 + strength × 0,3 + geometry × 0,2` | ruch w toku, kontynuacja |
| **Reversal ze sweepa** | świeżość, RR ≥ 2,5, `sweep = true`, `stage ≥ 3`, `chase ≤ 55`, `exhaustion ≥ 0,6` | `K × 0,4 + exhaustion × 0,3 + geometry × 0,3` | odbicie po zdjęciu płynności |
| **Anty-pułapka (PLT)** — preset *negatywny* | świeżość; brak innych progów | `PLT` malejąco | lista „tego NIE gonić”: skrajny wskaźnik + pościg + nieświeża struktura |

Trzeci preset jest równie ważny jak dwa pierwsze: **Artem chce widzieć pułapki**, a nie tylko okazje.
Dziś system nie ma gdzie ich pokazać — jedyne, co robi z późnym ruchem, to ciche pominięcie w bramkach.

### 5.3 Personalizacja i pomiar presetów

- Presety trzymane w backendzie (`preset_config`), nie w `localStorage` — dziś override'y TV siedzą w `localStorage`
  (`ScreenerTable.jsx:561–567`), więc nie da się ich zmierzyć ani udostępnić.
- Każdy preset ma `id + version`; tabela `preset_outcome` mierzy WR/PF setupów **w danym presecie** → po 4–6 tyg.
  wiadomo, który preset zarabia, a który tylko ładnie sortuje.
- Zmiana presetu **nie zmienia** `assessment` — historia pozostaje porównywalna (klucz `config_hash`).

---

## 6. Wkład Artema (feedback, tagowanie, kalibracja)

### 6.1 Co już działa (nie budować od zera)

- `observations/obs.sqlite` (5,8 MB), endpointy `GET/POST /observations`, komentarze append-only, edycja własnych,
  szybkie akcje statusu (`backend/observationsRoutes.js`).
- **9 tagów** już zdefiniowanych i trafnych: `zgadzam_sie`, `nie_zgadzam_sie`, `za_plytko`, `za_pozno`,
  `inny_kierunek`, `czekam_na_sweep`, `czekam_na_close`, `zamknij`, `do_obserwacji`.
- `/observations/report` (raport kalibracyjny), `stat_setupow.py` (23:45), `--resolve` (rozliczanie do TP/SL/invalidacji).
- Zasada „komentarz nie zmienia poziomów” (`observationsRoutes.js:24`) — **słuszna, zostaje**.

### 6.2 Brakujące ogniwo

Dziś tag jest **opisem**, nie **pomiarem**. Nie ma tabeli, która łączy tag z pasmem metryki, więc tag nie może
zmienić ani wagi, ani progu. To jest przyczyna, dla której feedback Artema nie poprawia systemu.

### 6.3 Mapowanie tag → metryka (do wdrożenia)

| Tag Artema | Metryka w rekordzie | Pasmo | Co kalibrujemy |
|---|---|---|---|
| `za_pozno` | `chase.x` | 60–100 | wagę i próg `chase` |
| `za_plytko` | `geometry.rr_entry`, `zone_atr` | RR < 2,5 | próg RR per preset |
| `czekam_na_sweep` | `evidence.structure.raw.sweep` | false | wagę rodziny `structure` |
| `inny_kierunek` | `side.signed` vs `profiles` | znak przeciwny | `W_eff` (macierz profili) |
| `nie_zgadzam_sie` | `confluence.k` | 50–100 | kalibrację K (czy K przeszacowuje) |
| `czekam_na_close` | `phase.velocity`, `stage` | 3–4 | `progress`/`eta_bars` |

### 6.4 Nocna kalibracja — propozycje, nie automat

```
dla każdej (preset, profil, metryka, pasmo):
  N, WR, PF, med_net, CI95  z tabeli assessment × outcome
  jeśli N ≥ 30 i CI95 nie zawiera 0 → wniosek: "podnieś/obniż próg o Δ"
  zapis → calibration_proposal(status='proposed')
Artem akceptuje w UI → nowy config_hash (stara historia nietknięta, nowa liczy się od nowa)
```

Dyscyplina pomiarowa **skopiowana z v34 (Gate A/B)** — bo tam już raz wyszło, że „intuicja psuje wynik”:
W1 jako veto obniżył portfel 84,09 % → 70,07 % przy niezmienionym MaxDD. Dlatego każda zmiana wag
wymaga: N ≥ 200 setupów, test sparowany, placebo (prosty momentum), dopiero potem waga > 0.

### 6.5 Czego nie robić z wkładem Artema

- **Nie włączać automatycznego uczenia z komentarzy.** 9 tagów na obserwację to za mało na ML; wystarczy
  statystyka pasmowa. Auto-uczenie na 200 obserwacjach = overfit.
- **Nie zmieniać poziomów pod wpływem komentarza** (zasada już obowiązuje) — zmienia się **waga w następnej wersji
  configu**, po pomiarze.

---

## 7. Plan wdrożenia krok po kroku

| Krok | Co konkretnie | Pliki / gdzie | Kryterium akceptacji | Czas |
|---|---|---|---|---|
| **P0** | Rozstrzygnąć v34: odtworzyć `forward_v34.py` **albo** usunąć cron `:08`. Dodać log-line „start/koniec” w każdym jobie cron. | VPS crontab, `/root/forward_v34.py` | cron nie jest cichym no-opem; log zawiera wynik przebiegu | 0,5 h |
| **P1** | Moduł `src/assessment/` — czyste funkcje: `families()`, `confluence()`, `geometry()`, `chase()`, `profiles()`, `assess()`. Wejście: `/indicators`, wyjście: rekord §4.2. **Zero I/O.** **Prototyp już istnieje** (`prototype/ctx.mjs` + `selftest.mjs`, 35/35 PASS — Załącznik B): P1 = przenieść go do repo, podpiąć prawdziwe `/indicators` i dodać harness parytetu JS↔Python. | nowy katalog `src/assessment/` + testy `node --test` | testy jednostkowe + **parity z `triage_core.py`** dla `stage`, `geometry_base`, `progress` (tolerancja 1e-6) | 1 dzień |
| **P2** | Job `assess_pipeline.mjs` (jeden cron `*/15`): L0→L3, zapis append-only do `assessment`, publikacja `/api/v1/assessments?tokens=`. Wyłączyć równoległe liczenie w froncie. | `scoring/`→`assessment/`, `backend/assessRoutes.js` | 196 tokenów × 4 TF w bazie; rekord dostępny ≤ 6 min po zamknięciu świecy | 1 dzień |
| **P3** | UI: 7 metryk z §4.5, drill „dlaczego”, sortowanie po K, usunięcie badge'a znaku i lokalnego liczenia. | `ScreenerTable.jsx`, `components/ui-kit.jsx` | każdy wiersz ma `why`; brak kolumny liczonej w przeglądarce | 1 dzień |
| **P4** | Presety DSL (§5) w backendzie + 3 presety startowe + edytor; `preset_outcome` do pomiaru. | `backend/presetsRoutes.js`, `components/ModelScoringView.jsx` | Artem przełącza preset i widzi inną **listę**, nie tylko kolory | 1 dzień |
| **P5** | Tag → pasmo (§6.3) + raport kalibracyjny per pasmo (rozszerzenie `/observations/report`). | `backend/observationsRoutes.js`, `observation` tagi | raport pokazuje N/WR/PF dla każdego tagu × pasma | 0,5 dnia |
| **P6** | Nocne propozycje kalibracji + akceptacja w UI; pomiar presetów i K. | `calibration_proposal`, cron 23:50 | każda zmiana wagi ma źródło w danych i N ≥ 200 | ciągłe |

**Kolejność jest nienegocjowalna:** P1→P2 przed P3 (nie ma czego pokazywać bez rekordu), P3 przed P4
(preset filtruje pola, które muszą istnieć). P0 natychmiast, bo dotyczy fałszywego statusu.

---

## 8. Co mierzyć po wdrożeniu (kryteria sukcesu)

1. **Lejek otwarty:** T2 (czy odpowiednik) w przedziale **2–8 % uniwersum** w normalnym rynku; dziś 0 %.
2. **Monotoniczność:** WR rośnie w decylach konfluencji K (test na ≥200 setupach, OOS 55/45).
3. **Pościg potwierdzony:** `chase > 70` ma **istotnie niższe** WR niż `chase < 30` — jeśli nie, reguła Artema
   nie działa i trzeba ją zmienić.
4. **Wyjaśnialność 100 %:** każdy rekord ma `why` dla K, geometrii, chase i profilu.
5. **Świeżość:** 0 rekordów opublikowanych jako świeże ze starszą geometrią niż 15 min.
6. **Powtarzalność:** ten sam `config_hash` + te same świece = identyczny rekord (parity JS↔Python, gate CI).

---

## 9. Ryzyka i pułapki

| Ryzyko | Jak je ograniczyć |
|---|---|
| **Overfit** wag profili i progów | wagi startowe = hipoteza; do decyzji po N ≥ 200; test sparowany + placebo (wzorzec Gate A/B v34) |
| **Korelacja rodzin** (RSI w momentum i exhaustion) | jedno przypisanie wskaźnika do jednej rodziny; dedupe po `family` (jak `independent_layers`) |
| **Bias percentyli w bessie** (95 % uniwersum po jednej stronie) | kohorta per strona + `neutral 50` przy N < 20 (rozwiązanie z v34 §2.3) |
| **Podwójne liczenie** | `assessment` liczy raz; UI czyta; parity test blokuje drugą implementację |
| **Koszt obliczeń** | rekord raz na świecę (4 TF × 196 tokenów = 784/h), cache i `changed-only` jak dziś |
| **Zalanie UI metrykami** | twardy limit 7 metryk w tabeli, reszta w drill-downie |
| **Cichy brak danych** | `confidence` + `neutral_reason` obowiązkowe; brak = jawny, nie zero |

---

## 10. Załącznik A — dowody (komendy i miejsca w kodzie)

```bash
# skale i skrajności score
curl -s "http://${VPS_HOST}:3000/api/v1/score/batch?tokens=BTC,ETH,SOL"
curl -s "http://${VPS_HOST}:3000/api/v1/score/status"          # 737 wierszy / 196 tokenów

# lejek triage (T0 153 / T1 26 / T2 0 / would_alert 0)
curl -s "http://${VPS_HOST}:3000/api/triage/latest"

# v34: skrypt pusty, brak bazy, brak logu
ssh root@$VPS_HOST 'ls -la /root/forward_v34.py; crontab -l | grep v34; ls /root/data/forward_v34/'
```

| Fakt | Źródło |
|---|---|
| Skala otwarta, brak clamp | `src/scoringCore.js:203–211` |
| Ciche odrzucanie RSI (`wr < 50`) | `src/scoringCore.js:142` |
| Martwy filtr `btcRegime` | `src/scoringCore.js:246–261` (brak ustawienia w `SCORING_PRESETS`) |
| Progi w presetach nieużywane w tabeli | `src/scoringEngine.js:27–32` vs brak `thresholds` w `src/ScreenerTable.jsx` |
| Badge zero-jedynkowy (neutral ±0,5) | `src/ScreenerTable.jsx:1801–1816`, `1842–1856` |
| Dwa liczenia score (batch + lokalne) | `src/ScreenerTable.jsx:521–535`, `:629–650` |
| Legacy scoring (3/5/10) obok nowego | `src/ScreenerTable.jsx:26`, `:239`, `:322` |
| `score_q` = suma 6 składników, max 100 | `triage/triage_core.py:331–406` |
| Klify tierów t1/t2, `stage`, `layers` | `triage/triage_core.py:22–41`, `:414–458` |
| Geometria 0 przy `INVALIDATED` (sprzeczny komunikat) | `triage/triage_core.py:389–393`; żywy rekord 0G |
| `layers` = punkty, nie liczba rodzin | `triage/triage_core.py:47–48` + `components.layers=8` |
| Sprzężenie triage → `lb_context` i `lb.sqlite` | `triage/run_triage.py:302–311` |
| Aliasy pól (`sweep_seen`/`sweep`) | `triage/triage_core.py:94–124` |
| Próg `stale` = max(60 min, TF) przy kadencji 5 min | `backend/scoreRoutes.js:39, 68` |
| Kadencje cronów | `crontab -l` na VPS (§1.3) |
| Rozjazd legacy vs new 46/46 | `tools/parity/REPORT.md` |
| Tagi i zasada „komentarz nie zmienia poziomów” | `backend/observationsRoutes.js:20`, `:40–43` |
| Wzorzec hard-gate vs composite (do zastosowania) | `/root/v34audit/docs/v34-MATRYCA-DECYZYJNA.md §1, §2.4, §4, §6` |

---

## 10B. Załącznik B — prototyp silnika i wyniki testów (wykonane, nie opisane)

Pliki: `prototype/ctx.mjs` (silnik, zero I/O) + `prototype/selftest.mjs` (testy).
Uruchomienie: `node prototype/selftest.mjs` → **`PASS 35/35`, exit 0** (Node v22.23.1).

### B.1 Parytet z produkcją (golden z `triage_core.py`)

| Funkcja | Wejścia | Wynik |
|---|---|---|
| `geometryBase(rr)` | 0,5 / 1,2 / 1,6 / 2,2 / 2,6 / 3,6 / 5,1 / 7,0 | 0 / 1 / 2 / 3 / 5 / 10 / 15 / 15 — **zgodne 1:1 z Pythonem** |
| `geometryPenalty(sl, zone)` | (3,5;1,0) (1,0;2,4) (1,0;1,0) | 5 / 5 / 0 — zgodne |
| `stageOf(ctx)` | 7 kontekstów (brak danych → 0, brak BOS → 1, BOS → 2, POI → 3, świeża+retr → 4, sweep → 5, komplet → 6) | 0/1/2/3/4/5/6 — zgodne |
| `stageOf(aliasy)` | `sweep`/`retrace`/`unmitigated` (krótkie nazwy z `observations_sources`) | 5 — zgodne (aliasy obsłużone) |

To znaczy, że **port geometrii z Pythona do JS jest wykonalny bez zmiany zachowania** — czyli P1 z §7 nie jest
przepisaniem systemu, tylko przeniesieniem 60 linii z testem parytetu.

### B.2 Scenariusze z tabeli §3.3 (surowe wyjście)

```
S1 (sweep + ujemne momentum — geometry LONG vs score −57)
   side LONG · K_L2 63 · K_lin 35 · conflict 36 % · profil RLS 53 % / TM 34 % / PLT 13 %
   etap 6 · jakość geometrii 31 (RR 3,2 → 5/15 pkt, stan PENDING_RETEST ×0,6) · pościg 11 („ok”)
   → wniosek: system wskazuje LONG mimo ujemnego score, bo momentum jest „przeciwnikiem”, a nie „dowodem
     przeciw” — dokładnie to, czego dziś nie da się zobaczyć w tabeli.

S2 (struktura LONG, RSI 78, cena 3 ATR od POI)
   side LONG · K_L2 50 · profil PLT 53 % · pościg 100 („pościg”) · size_mult 0,25
   powody: ["pościg 100/100", "RR 1.1 < 2.5"]
   → wniosek: konfluencja 50 i pościg 100 współistnieją — „dobry kierunek, zła godzina”. Dziś ten wiersz
     wygląda identycznie jak S1 (oba 🐂), a to dwa różne światy.

S3 (wyprzedanie bez struktury — „nóż spadający”)
   side SHORT · K_L2 58 · etap 1 (brak BOS) · quality 23 · missing: ["brak danych: structure", "brak danych: positioning"]
   → wniosek: brak struktury jest jawny (etap 1, brak danych), a nie ukryty w zerze score.
```

### B.3 Własności (testy kontraktu)

| Własność | Wynik |
|---|---|
| `D` ograniczone do ±1 przy ekstremalnych dowodach | D=1, `signed`=100 ✔ (skala ±12 000 z F1 znika) |
| brak danych → K=0, `side="brak"` (nie zmyśla kierunku) | ✔ |
| pościg monotoniczny | 11 < 63 < 100 ✔ |
| `INVALIDATED` → jakość geometrii 0 **z powodem w `why`** | ✔ (naprawa F4: powód „setup UNIEWAŻNIONY”, nie fałszywy trop o RR) |

### B.4 Co ten prototyp **znaczy** dla wdrożenia

1. Rekord §4.2 jest policzalny jako czysta funkcja — można go przetestować i porównać z Pythonem (brama CI).
2. Główna poprawka architektoniczna (rozdzielenie `e_M` / `e_X` / profili) **działa na przypadkach, które dziś
   są nierozróżnialne** w tabeli (S1 vs S2: oba `🐂`).
3. Konfluencja wymaga normy L2, nie średniej — inaczej odtwarzamy problem „nic nie przekracza progu” (F3).
4. Wagi profili i progi pozostają **hipotezą** — prototyp nie jest dowodem edge'u, tylko dowodem wykonalności
   i spójności semantyki.

---

## 11. Jedno zdanie dla PM

**System nie potrzebuje więcej wskaźników — potrzebuje jednego rekordu, który mówi jednocześnie: jaka jest strona,
jak mocny jest dowód, jak bardzo rodziny się kłócą, ile zostało do wejścia i czy to już pościg — a bramki
zero-jedynkowe zostają wyłącznie tam, gdzie dotyczą faktów (świeżość, RR, unieważnienie strefy), nie opinii.**
