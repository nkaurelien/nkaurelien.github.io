#!/usr/bin/env bash
# Synchronise les lettres de motivation nominatives (jamais versionnées) avec le NAS UGREEN (alias SSH "nas").
#
#   bash scripts/nas-candidatures.sh push   # poste → NAS (+ archive datée dans .history/)
#   bash scripts/nas-candidatures.sh pull   # NAS → poste (sans écraser un fichier local plus récent)
#   bash scripts/nas-candidatures.sh sync   # pull puis push : chaque côté récupère la version la plus récente
#   bash scripts/nas-candidatures.sh list   # ce qui serait envoyé
#   bash scripts/nas-candidatures.sh docs   # copie dans ~/Documents/Candidatures seulement
#   bash scripts/nas-candidatures.sh open   # copie dans ~/Documents/Candidatures et l'affiche dans le Finder
#
# push/sync copient aussi les lettres dans $DOCS_CANDIDATURES_DIR (défaut ~/Documents/Candidatures, Mac).
#
# Local : latex/lettre-de-motivation/candidatures/<AAAA-MM_Entreprise_Poste>/ (ignoré par .gitignore)
# NAS   : $NAS:$NAS_CANDIDATURES_DIR (défaut /home/nkaurelien/Documents/Candidatures), même arborescence.
# Artefacts LaTeX (.aux, .log, …) et .DS_Store exclus.
# UGOS refuse rsync en SSH ("invalid path") : transfert par tar.
set -euo pipefail

NAS="${NAS:-nas}"
NAS_CANDIDATURES_DIR="${NAS_CANDIDATURES_DIR:-/home/nkaurelien/Documents/Candidatures}"
ROOT="$(git rev-parse --show-toplevel)"
DOCS_CANDIDATURES_DIR="${DOCS_CANDIDATURES_DIR:-$HOME/Documents/Candidatures}"
LOCAL_DIR="$ROOT/latex/lettre-de-motivation/candidatures"
EXCLUDES=(--exclude .DS_Store --exclude ./.history --exclude '*.aux' --exclude '*.log' --exclude '*.out'
  --exclude '*.synctex.gz' --exclude '*.fls' --exclude '*.fdb_latexmk' --exclude '*.toc')

mkdir -p "$LOCAL_DIR"
cd "$LOCAL_DIR"

# Garde-fou : ce dossier ne doit jamais être versionné.
git check-ignore -q . || { echo "✗ $LOCAL_DIR n'est pas ignoré par git : abandon" >&2; exit 1; }

payload() {
  find . \( -name .DS_Store -o -name '*.aux' -o -name '*.log' -o -name '*.out' -o -name '*.synctex.gz' \
    -o -name '*.fls' -o -name '*.fdb_latexmk' -o -name '*.toc' \) -prune -o -type f -print | sed 's|^\./||' | sort
}

push() {
  n=$(payload | wc -l | tr -d ' ')
  [ "$n" -gt 0 ] || { echo "rien à envoyer"; return 0; }
  payload | tr '\n' '\0' | COPYFILE_DISABLE=1 tar --no-xattrs --null -T - -czf - \
    | ssh "$NAS" "set -e; D='$NAS_CANDIDATURES_DIR'; mkdir -p \"\$D/.history\"; \
        tee \"\$D/.history/candidatures-\$(date +%Y%m%d-%H%M%S).tgz\" | tar xzf - -C \"\$D\"; \
        ls -t \"\$D/.history\" | tail -n +21 | sed \"s|^|\$D/.history/|\" | xargs -r rm -f; \
        echo \"NAS : \$(find \"\$D\" -path \"\$D/.history\" -prune -o -type f -print | wc -l) fichiers\""
  echo "✅ envoyé : $n fichiers → $NAS:$NAS_CANDIDATURES_DIR"
}

# Copie locale dans ~/Documents (jamais de suppression, un fichier plus récent n'est pas écrasé).
docs() {
  mkdir -p "$DOCS_CANDIDATURES_DIR"
  payload | rsync -a --update --files-from=- ./ "$DOCS_CANDIDATURES_DIR"/
  echo "✅ copié dans $DOCS_CANDIDATURES_DIR"
}

pull() {
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  ssh "$NAS" "mkdir -p '$NAS_CANDIDATURES_DIR' && tar czf - -C '$NAS_CANDIDATURES_DIR' $(printf '%q ' "${EXCLUDES[@]}") ." | tar xzf - -C "$T"
  # --update : un fichier local plus récent n'est jamais écrasé.
  rsync -a --update --itemize-changes "$T"/ ./ | awk '$1 ~ /^>f/ {c++; print "  " $2} END {print "✅ récupérés/mis à jour : " c+0 " fichiers"}'
}

# NAS joignable ? (hors du réseau local, ssh expire : on copie quand même dans ~/Documents)
nas_up() { ssh -o ConnectTimeout=5 -o BatchMode=yes "$NAS" true 2>/dev/null \
  || { echo "⚠ NAS $NAS injoignable : copie dans ~/Documents seulement, relancer plus tard" >&2; return 1; }; }

case "${1:-}" in
  list) payload; echo "total : $(payload | wc -l | tr -d ' ') fichiers" ;;
  push) if nas_up; then push; fi; docs ;;
  pull) pull ;;
  sync) if nas_up; then pull; push; fi; docs ;;
  docs) docs ;;
  open) docs; open "$DOCS_CANDIDATURES_DIR" ;;
  *) echo "usage : $0 push|pull|sync|list|open|docs" >&2; exit 2 ;;
esac
