# Résumé de veille technique hebdomadaire

Exécuté chaque dimanche par une automation Orca. But : rester à niveau sur le cœur de cible
(fullstack Angular / Next.js + Python orienté produit, santé numérique), en 15 minutes de lecture.

## Sources (7 derniers jours)

Chercher sur le web (recherche standard, puis lecture des pages utiles) :
- **Angular** : notes de version et blog officiel (signals, SSR, zoneless…), écosystème Nx.
- **TypeScript / Node / Next.js / React** : notes de version et blogs officiels (TypeScript, Node.js, Next.js, React).
- **Python / FastAPI / Pydantic** : notes de version, PEP marquantes.
- **AI SDK / LLM appliqué** : changelog du Vercel AI SDK, nouveautés RAG / agents utiles en production.
- **Plateforme** : Docker, GitHub Actions / GitLab CI, OpenTelemetry, Grafana (Loki, Prometheus, Tempo).
- **Santé numérique** : HL7 FHIR, Agence du numérique en santé (ANS), HDS, interopérabilité, télésanté en France.
- **Marché** : tendances des offres d'emploi développeur en France (stacks demandées, salaires) si une source fiable publie.

Ne retenir que ce qui a une date dans la semaine écoulée ; citer chaque source par son lien.

## Rapport

Écrire `latex/lettre-de-motivation/candidatures/veille-tech/AAAA-MM-JJ.md` :
1. **À retenir (5 à 8 points)** : une phrase par nouveauté + pourquoi ça compte + lien.
2. **À tester cette semaine (1 exercice de 30-60 min)** : petit essai concret lié à un point ci-dessus
   (ex. migrer un composant vers une nouvelle API, écrire un test, essayer une option de config).
3. **Pour les entretiens (1 question)** : une question de conception système ou de tests à préparer, avec les points clés de la réponse.
4. **Idée d'article** (facultatif) : un sujet de blog tiré de la semaine.

Puis `make nas-sync` (s'il échoue, NAS injoignable : ignorer) et notifier :
`osascript -e 'display notification "Résumé de veille prêt" with title "Veille tech"'`.
Ne modifier aucun fichier versionné, ne rien committer. Réponse finale : 2 lignes (titre des 3 points majeurs + chemin).
