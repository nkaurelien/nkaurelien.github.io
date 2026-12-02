---
title: 'nkaurelien.github.io — Portfolio & Site Personnel'
description: 'Site personnel et portfolio d’Aurélien NKUMBE - Développeur Ops Fullstack et Tech Lead'
tags: readme, documentation, nextjs, portfolio
lang: fr
---

# nkaurelien.github.io

Site personnel / portfolio d'**Aurelien NKUMBE**, en ligne sur
[https://nkaurelien.kamitbrains.fr](https://nkaurelien.kamitbrains.fr) (hébergé sur Vercel).

## Stack

- **Next.js 16** (App Router, Turbopack) · **React 19.2**
- **Mantine 8** (UI) · **next-intl** (i18n : `fr` / `en`)
- **Jamila**, assistant de chat RAG : Genkit + Postgres/pgvector (Neon), cf. `src/genkit/`
- **Serveur MCP** : `/api/mcp` (articles, profil)
- **Firebase** (Auth, Firestore : réactions aux articles) · **Umami** (analytics, proxy `/stats`) · **ntfy** (notifications)
- Outillage **Vite+** (`vp`) : Oxlint, Oxfmt, Vitest, hooks pre-commit (cf. `AGENTS.md`)

## Développement

```bash
cp .env.example .env.local   # puis renseigner les valeurs
yarn install
yarn dev                     # http://localhost:3000
yarn build && yarn start     # build de production
```

Les variables d'environnement sont validées au démarrage (`src/env.mjs`, t3-env).
`SKIP_ENV_VALIDATION=1` permet de builder sans base de données (CI, lint).

| Commande                                           | Rôle                                                       |
| -------------------------------------------------- | ---------------------------------------------------------- |
| `yarn run check` (pas `yarn check`, commande Yarn) | `vp check` : format, lint (Oxlint) et types                |
| `yarn lint` / `yarn format`                        | `vp lint` / `vp fmt`                                       |
| `yarn test`                                        | tests unitaires (Vitest via `vp test`)                     |
| `yarn test:smoke --base http://localhost:3000`     | pages, liens d'articles, serveur MCP (sans appel LLM)      |
| `yarn test:ui --base http://localhost:3000`        | navigateur réel (ego lite) + audit axe-core WCAG 2.1 A/AA  |
| `yarn pdf`                                         | compile les CV / lettres (Markdown + LaTeX) vers `public/` |
| `yarn embed`                                       | recalcule les embeddings de Jamila (projets, datasources)  |

> `next lint` n'existe plus depuis Next 16 : le lint passe uniquement par `vp lint`.

## Structure

- `src/app/[locale]/` — pages (accueil, blog, projets, chat, contact, historique…)
- `src/app/api/` — routes serveur : `chat`, `mcp`, `contact`, `lead`, `blog/reactions`
- `src/proxy.js` — routage de locale next-intl (ex-`middleware.js`, renommé en Next 16)
- `next.config.mjs` — en-têtes de sécurité, proxy Umami, options Mantine

## Contenu

- `src/data/{fr,en}/` — profil, sections (hero, services, historique, compteurs…)
- `public/projects/{fr,en}/*.md` — projets (frontmatter YAML ; `*.md.off` = masqué)
- `datasources/articles/*.md` — articles du blog. Champ `status` du frontmatter :
  `published` (listé), `unlisted` (URL directe seulement, noindex), `hidden` / `draft` (404).
  ⚠️ Le dépôt est public : un article `hidden` ou `draft` reste lisible sur GitHub.
- `datasources/cv/`, `latex/` — sources des CV et lettres (cf. [latex/README.md](latex/README.md))
- `public/img/` — visuels

## Sécurité

`next.config.mjs` envoie sur toutes les routes : `X-Frame-Options: DENY`, `nosniff`,
`Referrer-Policy`, `Permissions-Policy` (caméra, micro, géolocalisation, paiement coupés) et HSTS
(`includeSubDomains`, sans `preload`).

La **CSP est en `Content-Security-Policy-Report-Only`** : rien n'est bloqué, les violations
apparaissent dans la console du navigateur. Une fois la console propre (connexion admin, contact
avec hCaptcha, réactions), passer la clé en `Content-Security-Policy`. Toute nouvelle origine
tierce (script, iframe, API) doit être ajoutée à la CSP.

Aucun secret dans le dépôt : les valeurs réelles vivent dans Vercel et dans `.env.local` (ignoré).

## Déploiement

- **Vercel** : déploiement automatique à chaque push sur `main` (preview sur chaque PR).
- **Docker** : `Dockerfile` / `docker-compose.yml` (image `yarn start`, Node 22).
- **GitHub Pages** (`.github/workflows/deploy.yml`) : ne sert plus qu'une page de redirection
  (`redirect-page/`) de `nkaurelien.github.io` vers le domaine principal. Elle exige que le dépôt
  reste **public** (plan GitHub gratuit).
