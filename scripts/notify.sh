#!/usr/bin/env bash
# Debrief des veilles : notification macOS + ntfy (topic privé lu dans criteres-recherche.yml, jamais versionné).
#   bash scripts/notify.sh "Titre" "Message (plusieurs lignes possibles)" [tags ntfy, ex. briefcase]
# Ne jamais mettre dans le message : salaire, téléphone, e-mail, adresse (le serveur ntfy n'est pas chiffré de bout en bout).
set -uo pipefail
TITLE="${1:?titre}"; MSG="${2:?message}"; TAGS="${3:-briefcase}"
CFG="$(git rev-parse --show-toplevel)/latex/lettre-de-motivation/candidatures/criteres-recherche.yml"
osascript -e "display notification \"$(printf '%s' "$MSG" | head -1 | tr '"' "'")\" with title \"$TITLE\"" 2>/dev/null || true
server=$(awk '/^  ntfy_server:/ {print $2}' "$CFG" 2>/dev/null); topic=$(awk '/^  ntfy_topic:/ {print $2}' "$CFG" 2>/dev/null)
if [ -n "${topic:-}" ]; then
  curl -fsS --retry 4 --retry-delay 5 --retry-all-errors --max-time 20 -o /dev/null -H "Title: $TITLE" -H "Tags: $TAGS" --data-binary "$MSG" "${server:-https://ntfy.sh}/$topic" \
    && echo "✅ ntfy envoyé" || echo "⚠ ntfy injoignable" >&2
else
  echo "⚠ pas de topic ntfy configuré" >&2
fi
