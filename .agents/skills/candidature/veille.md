# Veille du soir : chercher, proposer, postuler (candidatures simplifiées)

Exécutée chaque soir par une automation Orca. Toutes les données personnelles viennent de
`latex/lettre-de-motivation/candidatures/criteres-recherche.yml` (privé) : ne jamais les recopier dans le dépôt.

## 0. Préparer

1. `make nas-pull` (récupère critères, suivi et rapports depuis le NAS). **Si le NAS est injoignable** (hors du réseau local, timeout ssh) : continuer avec les fichiers locaux, qui font foi, et le signaler en tête du rapport ; ne jamais interrompre la veille pour ça.
2. Lire `criteres-recherche.yml`, `suivi-candidatures.csv` et les CV (`datasources/cv.md`, `datasources/cv/*.md`).
3. Lire le guide `ego-browser skill` et créer un TaskSpace « Veille candidatures AAAA-MM-JJ ».
   Si LinkedIn n'est pas connecté : ne rien contourner, noter « connexion requise » et passer aux autres plateformes (1 bis).

## 1. Chercher

Pour chaque mot-clé de `mots_cles_recherche`, ouvrir la recherche d'offres LinkedIn :
`https://www.linkedin.com/jobs/search/?keywords=<mot-clé>&location=France&f_TPR=r86400&f_JT=F`
(ajouter `&f_WT=2` pour le télétravail, et une recherche `location=Luxembourg`).
Collecter pour chaque offre : id (`currentJobId`), titre, entreprise, lieu, mode, « Candidature simplifiée » ou non, lien.
Ignorer les offres déjà présentes dans `suivi-candidatures.csv` (même id ou même entreprise + poste).
Aller doucement : une page à la fois, pauses de quelques secondes, pas plus d'environ 60 offres lues.

## 1 bis. Autres plateformes (lecture seule, même TaskSpace)

Liste et URL dans `plateformes` de `criteres-recherche.yml`. Pour chacune, ~10 min et ~20 offres au plus :
- **Welcome to the Jungle** : page des matchs (`/fr/jobs-matches`), nouveaux matchs seulement.
- **APEC**, **HelloWork**, **WeLoveDevs** : offres des dernières 24-48 h sur les mots-clés principaux, IDF puis villes de `lieux`.
- **LesJeudis, DevITJobs, ChooseYourBoss** : sans compte, recherche publique seulement.
- Messages reçus sur ces sites : signaler dans le rapport (« Messages recruteurs »), ne jamais répondre.
Même évaluation qu'en 2 ; dédoublonner avec le CSV **et** entre plateformes (même entreprise + poste = une seule ligne, garder le lien le plus direct).
**Aucun envoi automatique hors LinkedIn** : ces offres vont dans « Proposées » (source = nom de la plateforme).
Si une plateforme demande une connexion ou un CAPTCHA : la sauter, le noter dans le rapport, continuer.

## 2. Évaluer

Ouvrir la description des offres plausibles et noter sur 100 :
- adéquation des compétences **requises** avec le CV (50) — pénaliser fortement une techno principale jamais pratiquée ;
- type de poste selon l'ordre de `postes` (20) ;
- lieu selon `lieux.priorite` (20) ;
- CDI temps plein confirmé (10) — sinon exclure.
Ajouter les points de `bonus_score` (santé numérique, front Angular ou Next.js, back Python/Node/PHP), score plafonné à 100.
Offre exigeant Java ou .NET comme compétence principale, ou poste listé dans `hors_cible` (data, MLOps, DevOps à temps plein) : rapport seulement.
Appliquer les règles `anglais_courant` et `seniorite` (cible « confirmé », pénalité sur les postes très seniors) et la règle `management` (offres exigeant d'encadrer une équipe : score ≤ 70, rapport seulement).
Respecter les notes de `lieux` (métropoles seulement si score ≥ 90, Luxembourg jamais envoyé seul).

## 3. Postuler seul (candidature simplifiée uniquement)

Pour les offres « Candidature simplifiée » avec score ≥ `seuil_pertinence`, des meilleures aux moins bonnes,
jusqu'à `plafond_envois_par_soir` :
1. Ouvrir le formulaire. Vérifier e-mail et téléphone préremplis.
2. CV : choisir dans `cv_a_joindre` le PDF le plus proche de l'offre (le téléverser s'il n'est pas déjà proposé).
3. Questions : répondre **uniquement** avec `reponses_formulaire` et des faits du CV (années arrondies vers le bas).
   Salaire facultatif → laisser vide ; obligatoire → valeur `saisir` de la zone (jamais le `minimum`), **mais si l'offre annonce une fourchette dont le bas dépasse cette valeur, saisir le bas de la fourchette** (ne jamais demander moins que ce que l'employeur propose). Champ mensuel = annuel / 12, arrondi. Lettre facultative → ne rien joindre.
   Question sans réponse factuelle, ou `a_confirmer` (ex. parrainage de visa) → fermer sans envoyer (« Ignorer »),
   classer l'offre « à compléter » dans le rapport avec la question exacte.
4. Avant le dernier clic, relire **tout** l'écran de vérification, réponses aux questions comprises (faire défiler ou lire le texte du dialogue) ; si une partie n'a pas pu être relue, ne pas envoyer ; envoyer ; confirmer le message « Candidature envoyée ».
5. Ajouter la ligne au CSV : statut `envoyée`, source `LinkedIn (candidature simplifiée)`, date de relance = J+10,
   notes = score + CV joint.
Ne jamais postuler à une offre externe (site de l'entreprise) : la proposer dans le rapport.

## 4. Rapport et synchro

Écrire `candidatures/rapports/AAAA-MM-JJ.md` :
- **Envoyées** (entreprise, poste, lieu, score, lien, CV joint) ;
- **À compléter** (question bloquante) ;
- **Proposées** : meilleures offres hors candidature simplifiée ou sous le seuil (max 10, avec score et raison) ;
- **Relances** : lignes du CSV dont `date_relance` est atteinte.
Ajouter les offres proposées au CSV avec le statut `proposée`.
Puis `make nas-sync` (s'il échoue, NAS injoignable : ignorer, la synchro se fera au prochain passage), fermer le TaskSpace (`finish({ keep: [] })`) et notifier :
`bash scripts/notify.sh "Veille candidatures" "<debrief>"` (notification macOS + ntfy sur le téléphone).
Debrief, 15 lignes max : « <n> envoyées, <m> à compléter, <p> proposées », puis une ligne par offre envoyée
(`✅ Entreprise — poste — ville (score)`), une par offre à compléter (`❓ Entreprise — question bloquante`),
les 3 meilleures proposées (`💡 Entreprise — poste (score)`), les relances du jour, et le nom du rapport.
Jamais de salaire, téléphone, e-mail ni adresse dans le message.
Réponse finale : 3 lignes maximum (compteurs + chemin du rapport).
