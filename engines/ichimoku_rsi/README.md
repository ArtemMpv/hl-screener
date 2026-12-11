# Silnik `ichi-rsi-v1` (Ichimoku + RSI, plan dwustronny)

**Źródło prawdy dla produkcji:** VPS `root@$VPS_HOST:/root/ichimoku_rsi/engine.py`
(cron `10 * * * *`, venv `/root/venv_div/bin/python`, log `/var/log/ichimoku-rsi.log`,
baza `/root/data/ichimoku_rsi/ichimoku_rsi.sqlite`, JSON `latest.json`).

Plik w tym katalogu to **zrzut wdrożonej wersji** (md5 w commicie) — pozwala odtworzyć
zachowanie silnika z historii repo. Zmiany wdrażaj przez `base64`/`scp` na VPS i zaktualizuj
ten zrzut w tym samym commicie.

## Co liczy (wdrożone 29.11.2026, SPEC B i C)

- **Plan dwustronny (B)** — per sygnał: `trigger_up = Kijun` (aktywacja LONG na ZAMKNIĘCIU),
  `trigger_dn = min(low, 9)`, `invalidation_*` = low/high świecy, przycięte do `1.0 × ATR(14)`,
  `tp1 = Tenkan`, `tp2` = krawędź Kumo (`min/max` Senkou A/B rzutowanych na bieżącą świecę,
  przesunięcie 26 — zero look-ahead), `rr_up`/`rr_dn`, `plan_state ∈ WAIT_UPPER|WAIT_LOWER|NO_PLAN`,
  `plan_reason`. `NO_PLAN` dostają: `rr<1.5`, brak Senkou/ATR/Kijun, `tp2 po złej stronie`.
- **Bramka kontekstu + waga TF (C)** — `score_final = multi_tf_score × waga_tf`
  (3h 1.0, 4h 0.95, 1d 0.85, 1h 0.8, 1w 0.6) i `-15` pkt przy kontrze do reżimu
  (`RISK-OFF`+LONG, `RISK-ON`+SHORT). Bramka jest **miękka**: etykieta w `warnings[]`,
  zero usuwania wierszy. Reżim liczony w silniku z breadth = odsetek tokenów nad EMA200(1d).
- Widoki: `TRADING` (3h/4h, domyślny w UI) i `KONTEKST` (1d/1w); 1h poza widokami (UI pokazuje
  go jako `INNE`, żeby nie znikał bez śladu).

## Bramka jakości

`--selftest` (na VPS, z realnymi danymi): **117/117 PASS** — obejmuje 3 testy DoD-B
(close<kijun → WAIT_UPPER, close>kijun → WAIT_LOWER, brak senkou_b → NO_PLAN + powód),
wzór R:R, przycięcie SL do 1×ATR, brak look-ahead (prefix invariance), migrację schematu
(idempotentną, bez kasowania historii) oraz wagę TF i bramkę reżimu.
