---
id: glitchtip-suivi-erreurs-auto-heberge-difference-loki-prometheus-tempo
status: published
title: "GlitchTip : le suivi d'erreurs que Loki, Prometheus et Tempo ne remplacent pas"
date: 2026-12-09
categories: [DevOps, Observabilité, Sécurité, Homelab]
tags: glitchtip, sentry, suivi-erreurs, observabilite, loki, prometheus, tempo, opentelemetry, rgpd, auto-hebergement, docker
excerpt: "Une pile Grafana complète donne journaux, métriques et traces. Elle ne dit toujours pas que la même exception s'est produite 500 fois chez 40 utilisateurs depuis la dernière version. C'est le métier du suivi d'erreurs. Pourquoi nous le gardons à côté de Loki, Prometheus et Tempo, pourquoi nous le rapatrions de Sentry.io vers GlitchTip auto-hébergé, et comment le déployer pour 250 Mo de mémoire."
lang: fr
---

# GlitchTip : le suivi d'erreurs que Loki, Prometheus et Tempo ne remplacent pas

*Après avoir monté une pile d'observabilité complète — Alloy, Loki, Prometheus, Tempo, Grafana — la question est venue naturellement : « et l'outil de suivi d'erreurs, on en fait quoi ? On a déjà tout. » La réponse courte : non, on n'a pas tout. Ce billet explique ce que fait un outil comme Sentry ou GlitchTip que les trois piliers de l'observabilité ne font pas, pourquoi nous avons décidé de l'auto-héberger plutôt que d'utiliser le service en ligne, et les quelques réglages qui comptent vraiment.*

---

## 🧭 Quatre outils, quatre questions

Chaque outil répond à une question différente. C'est le moyen le plus simple de comprendre pourquoi aucun ne remplace les autres.

| Outil | Unité de base | Question à laquelle il répond |
| :--- | :--- | :--- |
| **Loki** (journaux) | une ligne de texte | « Qu'est-ce que le programme a écrit à 14 h 32 ? » |
| **Prometheus** (métriques) | un nombre dans le temps | « Combien, à quelle vitesse, avec quelle tendance ? » |
| **Tempo** (traces) | une requête découpée en étapes | « Par où est passée cette requête, et où a-t-elle perdu du temps ? » |
| **GlitchTip** (erreurs) | **un problème**, regroupant toutes ses occurrences | « Quelles erreurs touchent mes utilisateurs, depuis quand, et lesquelles sont nouvelles ? » |

La différence fondamentale tient en un mot : **regroupement**. Loki stocke chaque occurrence comme une ligne indépendante. GlitchTip calcule une empreinte (type d'exception, pile d'appels, message normalisé) et **range les 500 occurrences d'un même bug dans un seul problème**, avec un compteur, une date de première et de dernière apparition, et la liste des versions concernées.

---

## 🔍 Ce que le suivi d'erreurs fait, et que les autres ne font pas

### 1. Transformer un flot de journaux en liste de bugs

Une exception non gérée dans une boucle peut produire des milliers de lignes dans Loki en une heure. On peut certes écrire une requête LogQL qui compte les occurrences par message, mais il faut savoir quoi chercher, et les messages varient (identifiants, horodatages, valeurs). GlitchTip fait ce travail tout seul et présente une **liste de problèmes triée par impact**. C'est la différence entre une boîte de réception de 10 000 messages et une liste de 12 tickets.

### 2. Rendre lisibles les erreurs du navigateur

C'est le point le plus souvent sous-estimé. Une erreur JavaScript côté navigateur **n'arrive jamais dans Loki** : elle se produit sur la machine de l'utilisateur, pas sur le serveur. Et quand elle est capturée, sa pile d'appels pointe vers du code minifié :

```text
TypeError: Cannot read properties of undefined (reading 'map')
    at e.default (main-3f9a1c.js:1:48213)
```

Le SDK du navigateur l'envoie à GlitchTip, qui la **décode grâce aux *source maps*** téléversées au moment du build :

```text
TypeError: Cannot read properties of undefined (reading 'map')
    at OrderList (src/components/OrderList.jsx:42:18)
```

Ni Loki, ni Prometheus, ni Tempo ne savent faire ça. Pour une application web, c'est souvent **la moitié des erreurs réelles** qui ne serait visible nulle part ailleurs.

### 3. Raisonner par version

Chaque erreur est rattachée à la version déployée (`release`). On obtient naturellement des réponses à des questions comme « cette erreur est-elle apparue avec la 2.6 ? », « est-elle revenue après avoir été marquée résolue ? ». Un problème résolu qui réapparaît est signalé comme **régression**. Avec Loki, il faudrait comparer deux périodes à la main.

### 4. Alerter sur la nouveauté, pas sur un seuil

Grafana sait alerter quand une métrique franchit un seuil : « plus de 5 % d'erreurs 500 ». C'est indispensable, mais ça ne détecte pas **une nouvelle erreur rare** qui touche un seul parcours. GlitchTip, lui, peut prévenir dès la **première occurrence d'un problème inédit**. Les deux alertes se complètent : l'une mesure l'ampleur, l'autre la nouveauté.

### Et ce que GlitchTip ne fait pas

Il ne remplace pas non plus les autres. Il ne dit pas que le disque se remplit (Prometheus), ne garde pas les journaux applicatifs ordinaires (Loki) et ne montre que partiellement le parcours d'une requête entre plusieurs services (Tempo). Son modèle de données est centré sur l'exception, pas sur le système.

```mermaid
flowchart LR
    Nav["Navigateur<br/>(SDK Sentry JS)"] -->|"erreurs + source maps"| GT["GlitchTip"]
    API["API backend<br/>(SDK Sentry Python)"] -->|"exceptions"| GT
    API -->|"journaux"| Alloy
    API -->|"traces OTLP"| Tempo
    Alloy --> Loki
    Alloy -->|"métriques hôte, conteneurs"| Prom["Prometheus"]
    Tempo -->|"métriques RED"| Prom
    GT -.->|"« quoi » et « depuis quand »"| Equipe["Équipe"]
    Grafana -.->|"« dans quel contexte »"| Equipe
    Grafana --> Loki
    Grafana --> Prom
    Grafana --> Tempo
```

La complémentarité se résume ainsi : **GlitchTip dit quelle erreur et depuis quand ; Grafana dit dans quel contexte** — charge du moment, mémoire du conteneur, requête lente qui a précédé.

---

## 🔒 Pourquoi l'auto-héberger plutôt que d'utiliser Sentry.io

Le service en ligne Sentry.io est excellent, et il était déjà branché sur nos applications. Le déclencheur de la réflexion a été une simple relecture de **ce que contient un rapport d'erreur**.

Un événement envoyé par le SDK embarque, selon la configuration :

- l'**URL** de la page ou de la route, avec ses paramètres (souvent des identifiants de personnes) ;
- le **fil d'Ariane** (*breadcrumbs*) : les dernières navigations, clics et requêtes réseau de l'utilisateur ;
- le contexte de la requête : en-têtes, parfois le **corps** d'un formulaire ;
- des variables locales au moment de l'exception, pour certains SDK.

Autrement dit : **un rapport d'erreur peut contenir des données personnelles**, et pour certaines applications des données sensibles au sens du RGPD. Les envoyer chez un tiers est un **transfert** qui doit être justifié, encadré contractuellement et parfois soumis à une certification de l'hébergeur. La région européenne d'un service en ligne règle la question de la localisation, pas forcément celle de la qualification de l'hébergeur.

L'auto-hébergement règle le problème à la racine : les rapports ne quittent plus l'infrastructure.

> Une vérification à faire sans attendre, quel que soit l'outil : `sendDefaultPii` côté JavaScript et `send_default_pii` côté Python doivent valoir `false`, et un filtre `beforeSend` doit retirer ce qui reste de sensible. L'auto-hébergement réduit le risque, il ne dispense pas de minimiser ce qu'on collecte.

---

## ⚖️ GlitchTip plutôt que Sentry auto-hébergé

Sentry propose lui-même une version auto-hébergée. Elle est complète, mais c'est une plateforme distribuée : Kafka, ClickHouse, Snuba, Relay, Redis, PostgreSQL, plusieurs dizaines de conteneurs. Sa documentation recommande **au moins 16 Go de mémoire**. Pour quelques applications, c'est démesuré.

**GlitchTip** est une réimplémentation libre qui parle **le même protocole** que Sentry. Les SDK officiels de Sentry y envoient leurs événements sans modification : on change seulement l'adresse de destination (le DSN). Son architecture tient en trois conteneurs : une application Django, PostgreSQL et Valkey (ou Redis).

| Critère | Sentry.io (en ligne) | Sentry auto-hébergé | GlitchTip |
| :--- | :---: | :---: | :---: |
| Données dans notre infrastructure | ❌ | ✅ | ✅ |
| Compatible avec les SDK Sentry | ✅ | ✅ | ✅ |
| Mémoire nécessaire | — | ≥ 16 Go | **~250 Mo mesurés** |
| Nombre de conteneurs | — | plusieurs dizaines | 3 |
| *Session replay*, profilage avancé | ✅ | ✅ | ❌ |
| Suivi de performance | complet | complet | basique |

Ce qu'on abandonne est réel : pas de rejeu de session, un suivi de performance rudimentaire. Mais nous ne voulons justement **pas** de rejeu de session (il enregistrerait l'écran des utilisateurs), et la performance est désormais le travail de Tempo et Prometheus.

---

## 🛠️ Le déploiement, en ce qu'il a d'important

### Un réseau interne pour la base et le cache

```yaml
services:
  postgres:
    image: postgres:17-alpine
    networks: [glitchtip-internal]

  valkey:
    image: valkey/valkey:9-alpine
    networks: [glitchtip-internal]

  web:
    image: glitchtip/glitchtip:6
    ports:
      - "127.0.0.1:3110:8000"          # derrière le reverse proxy, jamais en direct
    networks: [glitchtip-internal, default]

networks:
  glitchtip-internal:
    internal: true                      # ni Internet ni l'hôte : seul « web » les joint
```

La base et le cache n'ont aucune raison de parler à Internet. Un réseau `internal: true` le garantit sans règle de pare-feu supplémentaire. Seul le conteneur applicatif est aussi branché sur un réseau ordinaire, pour être joint par le reverse proxy.

### Les réglages qui comptent

```ini
# Pas d'inscription libre : les comptes sont créés par un administrateur
ENABLE_USER_REGISTRATION=False
ENABLE_ORGANIZATION_CREATION=False

# Les erreurs contiennent potentiellement des données personnelles : rétention courte
GLITCHTIP_EVENT_RETENTION_DAYS=30
```

- **Inscription fermée.** L'adresse de réception doit être joignable par les navigateurs des utilisateurs, donc publique. L'interface, elle, ne doit pas permettre à n'importe qui de se créer un compte.
- **Rétention courte.** Un problème vieux de trois mois sans nouvelle occurrence n'a plus de valeur opérationnelle, et chaque jour de conservation supplémentaire est un jour de données personnelles stockées en plus.
- **Pas d'accès privilégié.** Contrairement aux agents de collecte, GlitchTip n'a besoin ni du socket Docker, ni de monter le système de fichiers de l'hôte. C'est une simple application web.

### Mesuré sur l'hôte de test

| Conteneur | Mémoire |
| :--- | ---: |
| Application (web + worker) | ~185 Mo |
| PostgreSQL | ~53 Mo |
| Valkey | ~9 Mo |
| **Total** | **~250 Mo** |

---

## 🔁 Basculer les applications : trois pièges

### 1. Le DSN écrit en dur

En auditant nos applications, nous avons trouvé l'adresse de Sentry.io **écrite en dur** dans les fichiers de configuration du SDK, identique pour tous les environnements :

```js
// ❌ impossible de changer de destination sans recompiler
Sentry.init({
  dsn: 'https://<clé>@<org>.ingest.de.sentry.io/<projet>',
  tracesSampleRate: 1,
});
```

La première étape de toute migration est donc de la rendre configurable :

```js
// ✅ une destination par environnement, et désactivable (variable vide)
Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_APP_ENV,
  sendDefaultPii: false,
  tracesSampleRate: 0,
});
```

Côté Python, même principe : `SENTRY_DSN` lu dans l'environnement, et une variable **définie mais vide** qui désactive l'envoi. C'est le moyen le plus simple de couper un environnement sans toucher au code.

### 2. Le double traçage

Le `tracesSampleRate: 1` hérité envoyait **100 % des transactions** au suivi d'erreurs : chaque navigation, chaque appel d'API. Maintenant que les traces passent par OpenTelemetry et Tempo, ce réglage fait doublon. Il coûte de la bande passante côté utilisateur, du stockage, et multiplie les données personnelles collectées (les URL de chaque page visitée). On le ramène à `0`, ou à un faible échantillon si l'on tient au suivi de performance de GlitchTip.

### 3. Les source maps

Sans les *source maps*, les erreurs du navigateur arrivent illisibles. Elles se téléversent au build avec `sentry-cli`, qui fonctionne aussi avec GlitchTip : on lui indique simplement l'adresse de l'instance (`SENTRY_URL`) et un jeton d'API créé dans l'interface. Deux précautions : ne **pas** publier les source maps sur le serveur web public (elles exposent le code source), et associer chaque envoi au bon numéro de version.

---

## ✅ Vérifier de bout en bout sans application

Avant de brancher quoi que ce soit, on peut prouver que la chaîne fonctionne avec un simple `curl`, en parlant directement le protocole Sentry :

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'Content-Type: application/json' \
  -H "X-Sentry-Auth: Sentry sentry_version=7, sentry_key=${CLE_PUBLIQUE}, sentry_client=curl/1.0" \
  "https://errors.example.org/api/${ID_PROJET}/store/" \
  -d '{"event_id":"'"$(uuidgen | tr -d - | tr A-Z a-z)"'","platform":"python","level":"error",
       "exception":{"values":[{"type":"ZeroDivisionError","value":"division by zero (essai)"}]}}'
```

Un `200`, puis l'apparition d'un problème « ZeroDivisionError: division by zero (essai) » dans le projet : la réception, le regroupement et le stockage fonctionnent. Les SDK modernes utilisent l'endpoint `/envelope/` plutôt que `/store/`, mais pour un test manuel, l'ancien format reste le plus simple à écrire.

---

## 🎯 Synthèse

| | Loki | Prometheus | Tempo | GlitchTip |
| :--- | :---: | :---: | :---: | :---: |
| Erreurs serveur | lignes brutes | taux seulement | sur la trace | **regroupées en problèmes** |
| Erreurs navigateur | ❌ | ❌ | ❌ | ✅ **avec source maps** |
| Nouvelle erreur depuis la version N | à la main | ❌ | ❌ | ✅ |
| Saturation, tendances | ❌ | ✅ | ❌ | ❌ |
| Parcours d'une requête | ❌ | ❌ | ✅ | partiel |
| Accès privilégié à l'hôte | oui (collecte) | non | non | **non** |

Une pile d'observabilité complète et un outil de suivi d'erreurs ne se concurrencent pas : ils répondent à des personnes différentes, à des moments différents. L'opérateur regarde Grafana quand le système va mal. Le développeur regarde la liste des problèmes chaque matin, et surtout après chaque mise en production.

Le seul vrai choix porte sur **où vont les rapports d'erreur**. Dès lors qu'ils peuvent contenir des données personnelles, les garder chez soi pour 250 Mo de mémoire est un arbitrage difficile à refuser — à condition de commencer par le plus simple et le plus efficace : collecter moins.
