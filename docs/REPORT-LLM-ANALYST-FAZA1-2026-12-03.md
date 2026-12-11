# LLM jako analityk setupow — FAZA 1 (pomiar, zero wplywu na wejscie)

- Skrypt: `tools/llm_analyst.py` (collect/analyze/apply/report), commit `ffd0b41` + `16953ca`. Zero zmian w kodzie wejscia/score/selektora (git diff `c66762e..HEAD` = 2 nowe pliki w `tools/`).
- Zbior: 163 kandydatów T2 -> 2 cykle x 20 setupow = **40 ocenionych**, 40/40 zapisanych w `context_json` obserwacji (`llm_confidence`, `llm_rationale`, `llm_model`, `llm_ts`); `score_q`/`stage` bez zmian, backup `llm_ctx_backup.json` na VPS.
- Model: `deepseek-ai-deepseek-v4-1-flash-1017` (packet) + fallback `DeepSeek-V4.1-Flash` (runcrate). Zero platnych modeli, zero przegladarki.
- Referencja deterministyczna: **score_q** 0-100 (karta G / `signal_confidence` nie jest wdrozone na VPS — brak kolumny/tabeli); percentyl puli podany pomocniczo.
- **Spearman(LLM, score_q) = 0.449** (Pearson 0.428); wobec percentyla 0.13. Rozrzut: LTM 20-60 (sr 35.6) vs score_q 51-81 (sr 63.1).
- Bias: LLM **-27.5 pkt** vs score_q, -44.5 vs percentyl; zgoda w +/-15 pkt: 3/40 (vs score_q), 0/40 (vs percentyl); zgodnych w sumie 0/40 ponizej det.
- Koszt realny: **in 23 544 / out 23 006 tokenow na 40 setupow** = 1164 tok/setup (589 in + 575 out). Na 20 setupow: ~11.8k in / 11.5k out. Skalowanie na 1500/cykl: ~1.75M tok/cykl, ~200 min wall-clock.
- Weryfikacja wynikow: tylko 9/40 ma `outcome_v2` — za mało, by odrzucić model (TP: LLM 33 vs score_q 64; SL: 37.7 vs 61).
- **Werdykt: CZESCIOWO.** Korelacja umiarkowana (rho=0.45) + systematyczny bias w dół + waski zakres 20-60 => faza 2 ma sens **tylko jako analityk/rationale obok deterministyki** (uzasadnienie dla czloweka), **nie jako gate wejscia/score** — w obecnej formie LLM obniza ocene i nie niesie dodatkowej informacji o wygranej.
- Koszt fazy 2 (LLM na 1500/cykl): ~1.75M tok/cykl i ~3.3h wall — realne ograniczenie to darmowy limit packet/runcrate (429/529), nie tokeny.
