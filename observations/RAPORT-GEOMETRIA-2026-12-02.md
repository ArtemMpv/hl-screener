# Raport: sanity geometrii TP/SL + strona triggera (t_75f566f6)

Baza: /root/data/observations/obs.sqlite | wierszy: 6799 | wygenerowano: 2026-12-02

## Wynik glowny (DoD 6: raport przed/po)

| Metryka | PRZED | PO |
|---|---|---|
| RR_tp1 > 20 (zapisane) | **95** | **0** |
| TP > 100% od entry | 7 | 0 |
| TP > 100% ceny rynkowej | 13 | 13 |
| trigger po zlej stronie rynku | (nie mierzono) | 505 |

PRZED = backup sprzed backfilla (6404 wierszy) + 9 wierszy wstawionych przez niepoddany sanity `ingest()`.

## Ostrzezenia po sanity

- `TP przyciete (ATR)`: 1141
- `trigger po zlej stronie rynku`: 505
- `SL za szeroki`: 200
- wierszy z metadanymi geometrii: 6799 / 6799
- `slaba geometria` (RR_tp1 < 1,0 -> tier T0): 1202

## Rozklad RR po sanity

| przedzial RR | liczba |
|---|---|
| 0-4 | 3812 |
| 5-9 | 263 |
| 10-14 | 117 |
| 15-19 | 61 |
| 20-24 | 157 |

## Fixture (DoD 5)

- **KAITO 1d** id=993 SHORT: entry=0.15778 sl=0.1789843076 tp1=0.14631 -> RR=0.541 etykieta=`slaba geometria` tier=T0 ostrzezenia=[]
- **KAITO 1d** id=2669 SHORT: entry=None sl=None tp1=None -> RR=None etykieta=`None` tier=T1 ostrzezenia=[]
- **KAITO 1w** id=5171 LONG: entry=0.247475 sl=0.13804 tp1=0.47020249999999997 -> RR=2.035 etykieta=`zla strona triggera` tier=T0 ostrzezenia=['TP przyciete (ATR)', 'SL za szeroki', 'trigger po zlej stronie rynku']
- **SAGA 1d** id=339 SHORT: entry=0.01336 sl=0.0152855626 tp1=0.0122 -> RR=0.602 etykieta=`slaba geometria` tier=T0 ostrzezenia=[]
- **SAGA 1d** id=1522 LONG: entry=None sl=None tp1=None -> RR=None etykieta=`None` tier=T0 ostrzezenia=[]
- **SAGA 1w** id=5174 LONG: entry=0.018945 sl=0.0122 tp1=0.0359955 -> RR=2.528 etykieta=`zla strona triggera` tier=T0 ostrzezenia=['TP przyciete (ATR)', 'SL za szeroki', 'trigger po zlej stronie rynku']
- **XLM 1d** id=862 SHORT: entry=0.12416 sl=0.1410464445 tp1=0.11978 -> RR=0.259 etykieta=`slaba geometria` tier=T0 ostrzezenia=[]
- **XLM 1d** id=2976 LONG: entry=None sl=None tp1=None -> RR=None etykieta=`None` tier=T0 ostrzezenia=[]
- **XLM 1w** id=4330 SHORT: entry=0.11959 sl=0.22709 tp1=0.088 -> RR=0.294 etykieta=`slaba geometria` tier=PLAN ostrzezenia=['SL za szeroki']
- **XLM 1w** id=4368 SHORT: entry=0.11959 sl=0.22709 tp1=0.088 -> RR=0.294 etykieta=`slaba geometria` tier=PLAN ostrzezenia=['SL za szeroki']

## Pozostale TP > 100%% ceny rynkowej (po sanity)

Po sanity TP jest ograniczone ATR-em (DoD 1). Zostaje 13 wierszy, gdzie TP > 100% ceny: to wiersze z wejsciem poza rynkiem (entry != mark), oznaczone flaga strony triggera.

| id | token | tf | kind | entry | tp1 | price | trigger | etykieta |
|---|---|---|---|---|---|---|---|---|
| 5166 | 2Z | 1w | propozycja | 0.0299965 | 0.05699335 | 0.016892 | 0.0527495 | zla strona triggera |
| 5167 | APEX | 1w | propozycja | 0.189235 | 0.3194 | 0.12359 | 0.22807 | zla strona triggera |
| 5168 | FOGO | 1w | propozycja | 0.003523 | 0.0066937 | 0.001435 | 0.008662 | zla strona triggera |
| 5169 | HEMI | 1w | propozycja | 0.0049695 | 0.00944205 | 0.003228 | 0.012745 | zla strona triggera |
| 5170 | HMSTR | 1w | propozycja | 0.000143 | 0.00027170000000000004 | 0.000115 | 0.0002705 | zla strona triggera |
| 5171 | KAITO | 1w | propozycja | 0.247475 | 0.47020249999999997 | 0.15741 | 0.75557 | zla strona triggera |
| 5172 | MOVE | 1w | propozycja | 0.007251 | 0.013776899999999998 | 0.004498 | 0.0133365 | zla strona triggera |
| 5174 | SAGA | 1w | propozycja | 0.018945 | 0.0359955 | 0.01378 | 0.050675 | zla strona triggera |
| 5175 | SKR | 1w | propozycja | 0.0135825 | 0.021931 | 0.009573 | 0.0203835 | zla strona triggera |
| 5176 | SOPH | 1w | propozycja | 0.002346 | 0.0044574 | 0.000863 | 0.007224 | zla strona triggera |
| 5177 | XPL | 1w | propozycja | 0.068815 | 0.11356 | 0.04595 | 0.0829225 | zla strona triggera |
| 5178 | ZETA | 1w | propozycja | 0.038305 | 0.06408350578516345 | 0.02839 | 0.047375 | zla strona triggera |
| 5179 | ZORA | 1w | propozycja | 0.005892 | 0.0111948 | 0.004435 | 0.0075825 | zla strona triggera |

Podzial: {'trigger_zla_strona': 13}

## Progi (jeden plik: observations/geometry_config.json)

```json
{
  "max_rr": 20.0,
  "max_sl_pct": {
    "1d": 0.25,
    "1w": 0.25,
    "default": 0.1
  },
  "max_tp_mult": {
    "1d": 3.0,
    "1w": 3.0,
    "default": 4.0
  },
  "max_tp_pct": {
    "1d": 0.9,
    "1w": 0.9,
    "default": null
  },
  "min_risk_pct": 0.0001,
  "min_rr": 1.0,
  "trigger_side_check": true,
  "trigger_side_tol_pct": {
    "1d": 10.0,
    "1h": 3.0,
    "1w": 15.0,
    "3h": 5.0,
    "4h": 5.0,
    "default": 3.0
  }
}
```

## Weryfikacja koncowa (po wdrozeniu, 02.12)

| Sprawdzenie | Wynik |
|---|---|
| zapisane `rr` > 20 w bazie (6799 wierszy) | **0** |
| `obs_level_overrides` z RR > 20 (62 pozycje) | **0** |
| testy python (test_geometry_sanity / trigger_side / geom_tier) | 20 + 11 + 4 PASS |
| testy node (backend/geometrySanity_selftest.mjs) | 33 PASS, 0 FAIL |
| fixture KAITO 1w LONG | RR 2.035 (pasmo 1.5-4.0), TP przyciete + trigger zlej strony -> T0 |
| fixture SAGA 1w LONG | RR 2.528 (pasmo 1.5-4.0), TP przyciete -> T0 |
| fixture XLM 1w SHORT | RR 0.294 -> `slaba geometria`, tier T0 (nie alert) |
| fixture ZEC 1d SHORT (dowod #2) | trigger 663.94 vs mark 827.12 -> lapany (`trigger po zlej stronie rynku`) |

### Pozostale 8 wierszy z RR > 20 liczonym z SUROWYCH poziomow

Wyliczenie RR z surowych `entry/sl/tp1` (bez sanity) daje 8 wierszy > 20 — wyjasnienie:

- **6 wierszy zdegradowanych** (BANANA, SUPER, W, HMSTR, kNEIRO, PENDLE): `sl` przyklejony do
  `entry` (ryzyko < 0,01 % ceny, efekt zaokraglenia poziomu). RR jest tu niepoliczalne,
  wiec sanity kasuje zapisane RR (`rr = null`), ustawia `geom_weak = true`, etykiete
  `slaba geometria` i tier **T0** — wiersz nie jest ani alertem, ani pozycja paper.
  Poziomow SL nie przycinamy (DoD 3 = sam warning), wiec surowy RR pozostaje wysoki
  z definicji; nie jest jednak uzywany przez zadna bramke.
- **2 wiersze na limicie** (JTO id=762, NEO id=4859): RR = 20.0 dokladnie, czyli
  `max_rr` z konfigu — nie przekraczaja progu.

Brak zmian w progach scoringu i w uniwersum monet. Parametry wylacznie w
`observations/geometry_config.json` (jeden plik dla Pythona i Node).
