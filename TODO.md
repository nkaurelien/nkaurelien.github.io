---
title: 'TODO — Intégration Firebase & Espace Admin'
description: 'Liste des tâches à réaliser pour l’espace administration et Firebase'
tags: todo, firebase, admin, tasks
lang: fr
---

# TODO - Intégration Firebase & Améliorations Espace Admin

Ce fichier récapitule les tâches accomplies concernant l'intégration de Firebase, ainsi que les pistes de développement futur pour l'espace d'administration.

---

## 🛠️ Tâches Accomplies

- [x] **Configuration & Initialisation**
  - [x] Ajout des variables d'environnement Firebase dans `.env.local`
  - [x] Création du script d'initialisation compatible SSR (`src/lib/firebase.js`)
  - [x] Création des helpers de stockage pour Firebase Storage (`src/lib/storage.js`)

- [x] **Gestion de l'État & Authentification**
  - [x] Création du context React `AuthContext.js` pour centraliser les méthodes de connexion/déconnexion
  - [x] Intégration globale du provider d'authentification dans le layout de l'application (`layout.js`)

- [x] **Interfaces de Démonstration & Administration**
  - [x] Création d'une page de démo publique `/firebase-demo` pour tester l'authentification et les uploads
  - [x] Création d'un espace d'administration sécurisé `/admin` protégé par e-mail admin
  - [x] Onglets de l'admin configurés : Statistiques, Formulaire de Projets, et Gestionnaire de Documents (CVs/CV PDF)

---

## 🚀 Fonctionnalités Administrateur Futures (À implémenter)

Voici les options d'extensions pour l'espace d'administration :

### 📂 Option A : Gestion des Projets en Base de Données (Firestore)

- [ ] Configurer Firebase Firestore pour stocker la liste des projets.
- [ ] Connecter le formulaire de création de projets dans `/admin` pour enregistrer les données en temps réel.
- [ ] Mettre à jour la grille de projets publique pour récupérer les données de Firestore.

### ✉️ Option B : Centre de Messages (Formulaire de Contact)

- [ ] Connecter le formulaire de contact public à Firebase Firestore.
- [ ] Créer un onglet "Messages" dans l'espace `/admin` permettant de lister, lire, marquer comme lu et supprimer les messages des visiteurs.

### ✍️ Option C : Éditeur de Profil Dynamique

- [ ] Développer un formulaire dans `/admin` pour éditer vos données de profil (bio, liens sociaux, photo).
- [ ] Charger les infos dynamiquement sur le portfolio à la place des fichiers JSON statiques.

### 📊 Option D : Statistiques Avancées & Téléchargements

- [ ] Connecter les événements (ex: téléchargement de CV, clic sur projet) avec Firebase Analytics.
- [ ] Afficher des graphiques de statistiques simplifiés dans l'onglet "Vue d'ensemble" de l'admin.

---

## 🤖 Jamila — améliorations de l'interface du chat (relevé du 2026-12-09)

Constats sur `src/app/[locale]/chat/ChatClient.js`, `src/components/chat/ChatBox.js` et `src/app/api/chat/route.js`.
Recommandation : **rester sur le Vercel AI SDK 7** (déjà en place, `@ai-sdk/react`) et en exploiter les fonctions
natives ; AG-UI (protocole CopilotKit) ne vaut le coup que si l'on adopte CopilotKit (état partagé agent/UI,
multi-agents). AI Elements est bâti sur shadcn/Tailwind : en reprendre les briques (Streamdown, stick-to-bottom)
plutôt que les composants, pour rester cohérent avec Mantine.

### Sécurité / robustesse (priorité haute)

- [ ] `route.js` : `onError` renvoie `error.message` brut au navigateur → message générique côté client, détail dans les logs seulement.
- [ ] Afficher les erreurs (`error` de `useChat`) avec un bouton **Réessayer** (`regenerate()`) ; aujourd'hui une erreur laisse la réponse vide.
- [ ] Bouton **Arrêter** pendant le streaming (`stop()`).

### Code AI SDK

- [ ] Supprimer l'adaptateur maison qui émule l'ancienne API `useChat` (v4) : utiliser directement `useChat` v7
      (`sendMessage`, `status`, `stop`, `regenerate`, `error`) avec `DefaultChatTransport({ api: '/api/chat/' })`.
- [ ] Message d'accueil au format `parts` (et non `content`), puis simplifier `getMessageText`.
- [ ] Remplacer les parties maison `data-tool` par des parties d'outil typées (`tool-<nom>` : états input/output/erreur)
      → afficher aussi le **résultat** et les **échecs** des outils, pas seulement leur lancement.
- [ ] Sources : émettre des parties `source-document` / `source-url` depuis le RAG (profil, fiches projets, articles)
      au lieu d'extraire les liens `/blog/` du markdown par regex → sources fiables, y compris hors blog.
- [ ] `prepare_contact_message` : passer par l'**approbation d'outil** (`needsApproval`) pour une validation explicite
      du visiteur avant envoi (human-in-the-loop natif).

### Expérience utilisateur

- [ ] Défilement « collé en bas » seulement si l'utilisateur est déjà en bas (`use-stick-to-bottom`) : aujourd'hui chaque
      morceau streamé force le défilement, même si l'utilisateur relit plus haut.
- [ ] Rendu markdown en streaming avec **Streamdown** (markdown incomplet, blocs de code, Mermaid) au lieu de `react-markdown`
      reparsé à chaque morceau.
- [ ] **Persistance** de la conversation (localStorage pour les visiteurs, Firestore pour les connectés) et reprise après
      rechargement (`resumeStream`).
- [ ] Les votes 👍/👎 ne sont stockés que dans l'état local : les envoyer (Firestore ou événement Umami) pour mesurer la qualité.
- [ ] Hauteur fixe `calc(100dvh - 200px)` : vérifier le clavier mobile (iOS/Android) et la zone de saisie.
- [ ] Le paramètre `provider` de l'API n'a pas d'interface : l'exposer (admin) ou le retirer.
- [ ] Métadonnées de message (`messageMetadata` : modèle utilisé, durée, nombre d'extraits RAG) pour le débogage en admin.
