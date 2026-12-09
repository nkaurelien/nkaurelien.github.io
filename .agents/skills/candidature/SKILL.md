---
name: candidature
description: Préparer et suivre une candidature à une offre d'emploi (lettre de motivation LaTeX + CV CurVe adapté, suivi, synchro NAS, dépôt via le navigateur). Utiliser quand l'utilisateur colle une offre (LinkedIn ou autre), demande une lettre de motivation, un CV adapté à une offre, l'état de ses candidatures, ou de postuler.
---

# Candidature

Le dépôt est public : **aucune candidature nominative n'est versionnée.** Tout vit dans
`latex/lettre-de-motivation/candidatures/` (ignoré par `.gitignore`), synchronisé avec le NAS et `~/Documents/Candidatures`.

## 1. Lire l'offre en entier

Un extrait LinkedIn (titre, lieu) ne suffit pas. Récupérer la description complète :
coller par l'utilisateur, ou via le skill `ego-browser` (session LinkedIn de l'utilisateur ; s'il n'est pas connecté, `task.handOff()` et attendre).
Relever : missions, compétences requises, atouts, lieu / mode de travail, canal de candidature (« Candidature simplifiée » ou « Réponses gérées en dehors de LinkedIn »).

## 2. Confronter l'offre au CV — sans rien inventer

Source de vérité : `datasources/cv.md`, `datasources/cv/*.md`, `datasources/about-me.md`.
Pour toute compétence **requise** absente de ces fichiers, **demander à l'utilisateur** ce qu'il a réellement pratiqué
(AskUserQuestion) ; ne jamais l'ajouter de soi-même. Demander aussi la mobilité si le lieu diffère de la région du CV.
Présenter honnêtement un écart (ex. une techno proche + capacité à monter en compétence).

## 3. Produire les documents

Dossier : `candidatures/AAAA-MM_Entreprise_Poste/`
- Lettre : `lettre-<entreprise>-<poste>.tex`, à partir de `latex/lettre-de-motivation/lettre-de-motivation.tex`
  (même préambule et en-tête). Accroche sur l'enjeu de l'offre, 4 puces reliant ses exigences à des faits du CV,
  motivation pour l'entreprise, mobilité si utile. **1 page.**
- CV : `cv-curve/cv-<entreprise>.tex` + rubriques (`profile`, `employment`, `skills`, `projects`, `education`, `misc`)
  et `settings.sty`, copiés de `latex/customised-curve-cv/` ou d'une candidature proche, puis recentrés sur l'offre
  (titre, profil, puces, ordre des compétences). **2 pages maximum.**
- Compiler deux fois (`pdflatex -interaction=nonstopmode`), supprimer `.aux/.log/.out`, vérifier le rendu (pdftoppm + lecture de l'image).

## 4. Suivre

Fichier unique `candidatures/suivi-candidatures.csv` (séparateur `;`, s'ouvre dans Numbers / Excel) :
`date;entreprise;poste;lieu;source;lien;dossier;statut;prochaine_action;date_relance;notes`.
Statuts : `proposée` → `à envoyer` → `envoyée` → `relancée` → `entretien` → `offre` / `refus` / `abandon`.
Ajouter une ligne à chaque nouvelle candidature, la mettre à jour à chaque étape (date de relance ≈ envoi + 10 jours).

## 5. Synchroniser

`make nas-sync` (NAS `~/Documents/Candidatures` + copie dans `~/Documents/Candidatures`), `make nas-open` pour l'ouvrir dans le Finder.

## 6. Postuler (optionnel, avec l'utilisateur)

Via `ego-browser` : ouvrir l'offre, remplir le formulaire, joindre les PDF.
**S'arrêter avant le bouton d'envoi** et faire valider par l'utilisateur ; une candidature envoyée est irréversible.
Pas de candidatures en série automatisées (conditions d'utilisation de LinkedIn).
Après envoi confirmé : statut `envoyée`, date de relance, `make nas-sync`.

## 7. Veille du soir

Recherche et candidatures simplifiées automatiques : suivre [veille.md](veille.md).
Critères privés : `candidatures/criteres-recherche.yml` ; rapports : `candidatures/rapports/AAAA-MM-JJ.md`.

## 8. Veille technique hebdomadaire

Résumé du dimanche (nouveautés de la stack cible + exercice + question d'entretien) : suivre [veille-tech.md](veille-tech.md).
Rapports : `candidatures/veille-tech/AAAA-MM-JJ.md`.
