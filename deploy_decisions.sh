#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════
# ⚠️  ZABLOKOWANY 10.12.2026 przez Billa — NIE URUCHAMIAĆ
# ═══════════════════════════════════════════════════════════════════════════
# Ten skrypt wgrywa backend/server.js, backend/decisionsRoutes.js i dist/
# z LOKALNEGO REPO na produkcję i restartuje hl-server.
#
# Stan zmierzony 10.12.2026:
#   backend/server.js     lokalnie 302 887 B  vs  VPS 329 064 B   (26 kB w tyle)
#   decisionsRoutes.js    lokalnie   6 400 B  vs  VPS   3 869 B   (inna wersja)
#   backend/agentGate.js  — brak w repo, istnieje na VPS
#
# Uruchomienie COFNĘŁOBY wdrożenia z 07–10.12, w tym kartę t_d361a7b2
# (poziomy wyłącznie od agenta LLM, trigger/limit w osobnych kolumnach).
# Brak agentGate.js w repo = server.js nie zaimportuje modułu, który
# produkcja ma — serwer wstałby z błędem albo ze starym zachowaniem.
#
# ŹRÓDŁO PRAWDY: /root na VPS. Repo lokalne to kopia robocza, NIE do wgrywania.
# Zanim cokolwiek nadpiszesz na VPS: pobierz świeży plik z /root i porównaj md5.
# Procedura: skill hl-screener-deployment → references/deploy-verification.md
# ═══════════════════════════════════════════════════════════════════════════
echo "BLOKADA: deploy_decisions.sh jest nieaktualny — wgrałby stary kod na produkcję."
echo "Powód: repo lokalne jest 26 kB za produkcją w backend/server.js, brak agentGate.js."
echo "Źródło prawdy: /root na VPS. Pobierz świeży plik i porównaj md5 przed nadpisaniem."
exit 1
