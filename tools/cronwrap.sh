#!/bin/bash
# cronwrap.sh — owija JEDEN job cron: emituje `start` i `end` do journalu JSONL
# (tools/cron_log.py), mierzy `dur_s`, przenosi `rc` i opcjonalnie `rows`.
#
# Karta t_ca1693c8 (obserwowalność). ZERO zmian w logice joba: wrapper tylko
# dokłada linię przed i po, zostawia stdout/stderr joba bez zmian i zwraca
# DOKŁADNIE ten kod wyjścia, który dostał (cron dalej widzi porażkę).
#
# Użycie:
#   cronwrap.sh JOB [opcje] -- komenda [argumenty...]
#
# Opcje:
#   --timeout SEC       uruchom pod `timeout SEC` (jak dotychczas w cronie)
#   --kill-after SEC    `timeout -k SEC` (zabicie po SEC od SIGTERM)
#   --skip-exit LIST    kody (np. "111" lub "111,143") = przebieg pominięty,
#                       np. flock: poprzedni przebieg wciąż trwa
#   --rows-from FILE    plik JSON, z którego wrapper wyciągnie licznik wierszy
#   --rows-key KEY      klucz w tym JSON-ie (kropki = zagnieżdżenie, np. "sources.oi.count")
#   --note TEXT         notatka dopisywana do linii `end`
#
# Przykłady (cron):
#   7 * * * * cd /root && /root/tools/cronwrap.sh gex_live_job --timeout 150 --kill-after 15 \
#       -- python3 gex_live_job.py >> /var/log/gex-live.log 2>&1
#   32 * * * * cd /root/observations && /root/tools/cronwrap.sh run_observations \
#       --timeout 760 --skip-exit 111 -- /usr/bin/flock -n -E 111 /var/lock/obs_run.lock -c '...'
#
# Env: CRON_LOG_TOOL (domyślnie <katalog skryptu>/cron_log.py), PYTHON (domyślnie python3),
#      CRON_LOG_DIR / DATA_DIR (patrz cron_log.py).
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
LOG_TOOL="${CRON_LOG_TOOL:-$SELF_DIR/cron_log.py}"
PY="${PYTHON:-python3}"

if [ $# -lt 2 ]; then
  echo "użycie: cronwrap.sh JOB [opcje] -- komenda [argumenty...]" >&2
  exit 2
fi

JOB="$1"; shift
TIMEOUT=""; KILL_AFTER=""; SKIP_EXITS=""; ROWS_FROM=""; ROWS_KEY=""; NOTE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --timeout)     TIMEOUT="$2"; shift 2 ;;
    --kill-after)  KILL_AFTER="$2"; shift 2 ;;
    --skip-exit)   SKIP_EXITS="$2"; shift 2 ;;
    --rows-from)   ROWS_FROM="$2"; shift 2 ;;
    --rows-key)    ROWS_KEY="$2"; shift 2 ;;
    --note)        NOTE="$2"; shift 2 ;;
    --)            shift; break ;;
    *)             echo "cronwrap: nieznana opcja '$1' (wymagane '--' przed komendą)" >&2; exit 2 ;;
  esac
done

if [ $# -eq 0 ]; then
  echo "cronwrap: brak komendy po '--'" >&2
  exit 2
fi

RUN_ID="$(date -u +%Y%m%dT%H%M%S)-$$"
export CRON_LOG_RUN_ID="$RUN_ID"

ARGS=(start --job "$JOB" --run-id "$RUN_ID")
[ -n "$NOTE" ] && ARGS+=(--note "$NOTE")
"$PY" "$LOG_TOOL" "${ARGS[@]}" 2>>"${CRON_LOG_ERR:-/dev/null}" ||
  echo "cronwrap: linia start NIE zapisana (job=$JOB)" >&2

if [ -n "$TIMEOUT" ]; then
  if [ -n "$KILL_AFTER" ]; then
    timeout -k "$KILL_AFTER" "$TIMEOUT" "$@"
  else
    timeout "$TIMEOUT" "$@"
  fi
else
  "$@"
fi
RC=$?

# `dur_s` liczy cron_log.py z sidecara `start` (bez GNU date %N — przenośne)
ARGS=(end --job "$JOB" --rc "$RC" --run-id "$RUN_ID")
[ -n "$ROWS_FROM" ] && ARGS+=(--rows-from "$ROWS_FROM")
[ -n "$ROWS_KEY" ] && ARGS+=(--rows-key "$ROWS_KEY")
[ -n "$SKIP_EXITS" ] && ARGS+=(--skip-exit "$SKIP_EXITS")
[ -n "$NOTE" ] && ARGS+=(--note "$NOTE")
"$PY" "$LOG_TOOL" "${ARGS[@]}" ||
  echo "cronwrap: linia end NIE zapisana (job=$JOB, rc=$RC)" >&2

exit "$RC"
