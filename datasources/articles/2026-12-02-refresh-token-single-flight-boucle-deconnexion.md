---
id: refresh-token-single-flight-boucle-deconnexion
status: published
title: "Rafraîchir un jeton sans se déconnecter soi-même : boucles de logout, rafales de 429 et single-flight"
date: 2026-12-02
categories: [Sécurité, Frontend, Architecture]
tags: jwt, refresh-token, keycloak, nextjs, nextauth, rate-limiting, securite, typescript, oidc
excerpt: "Un utilisateur revient après deux heures d'inactivité et la page /logout se recharge à l'infini ; un médecin ouvre son tableau de bord et cinq requêtes rafraîchissent le même jeton en même temps jusqu'au 429. Retour d'expérience sur quatre bugs de session, et sur la règle qui les règle : un seul refresh en vol à la fois, et des appels secondaires qui n'ont pas le droit de déconnecter."
lang: fr
---

# Rafraîchir un jeton sans se déconnecter soi-même : boucles de logout, rafales de 429 et single-flight

*Le rafraîchissement d'un jeton d'accès tient en dix lignes de code. Les bugs qu'il provoque, eux, se cachent dans la concurrence, dans les durées de vie qui ne s'accordent pas et dans les appels « sans importance » qui finissent par déconnecter l'utilisateur.*

---

## 🧩 Le contexte

Une plateforme de télésanté, deux portails Next.js (médecin et patient) devant une API FastAPI, et Keycloak comme fournisseur d'identité. Le schéma est classique :

- l'**access token** Keycloak est un JWT de courte durée, stocké en cookie et envoyé en `Authorization: Bearer` à l'API ;
- le **refresh token** vit dans un cookie HttpOnly ; l'API expose `POST /api/v1/auth/refresh` pour obtenir un nouvel access token ;
- **NextAuth** garde sa propre session chiffrée (le cookie de session Next.js), avec une durée de vie de 8 heures ;
- les appels à l'API partent surtout **côté serveur Next.js** (Server Components et Server Actions) via un client `apiFetch` maison, qui retente une fois après refresh quand il reçoit un 401.

Sur le papier, tout s'enchaîne : le jeton expire, le client reçoit un 401, il rafraîchit, il rejoue la requête. En production, ce mécanisme nous a valu quatre incidents différents en quelques mois, tous avec le même symptôme vu de l'utilisateur : **« je suis déconnecté sans raison »**, parfois dans une boucle de rechargement.

---

## ⏱️ Premier piège : un jeton de 5 minutes

Au départ, le realm Keycloak gardait sa valeur par défaut : **access token de 5 minutes**. Un médecin qui remplit un formulaire de consultation pendant six minutes envoie un jeton expiré à la validation.

Deux corrections, livrées ensemble :

1. **Allonger le TTL à 30 minutes** (`accessTokenLifespan: 1800`), avec une session SSO inactive d'1 heure et une session SSO maximale de 12 heures. Le réglage est appliqué par une tâche Ansible à **chaque déploiement**, pour qu'une réimportation du realm ne le remette pas discrètement à 5 minutes.
2. **Rafraîchir avant l'expiration** dans le callback `jwt` de NextAuth : si le jeton expire dans moins de 5 minutes, on le renouvelle à la prochaine lecture de session.

```ts
// libs/auth.ts — callback jwt de NextAuth (simplifié)
async jwt({ token }) {
  if (token.provider === 'keycloak' && token.expiresAt && token.refreshToken) {
    const expiresIn = token.expiresAt - Math.floor(Date.now() / 1000);
    if (expiresIn < 300) {
      try {
        const res = await fetch(`${API_URL}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: token.refreshToken }),
        });
        if (res.ok) {
          const refreshed = await res.json();
          token.accessToken = refreshed.access_token;
          token.refreshToken = refreshed.refresh_token ?? token.refreshToken;
          token.expiresAt = Math.floor(Date.now() / 1000) + (refreshed.expires_in ?? 1800);
        } else {
          token.error = 'RefreshAccessTokenError';
        }
      } catch {
        token.error = 'RefreshAccessTokenError';
      }
    }
  }
  return token;
},

async session({ session, token }) {
  session.error = token.error; // le client sait que le refresh a échoué
  return session;
},
```

Le point important est la dernière ligne : un refresh raté ne doit pas être avalé. En propageant `session.error`, l'interface peut renvoyer proprement vers la connexion au lieu d'enchaîner des 401.

Ce premier correctif a supprimé les 401 sur les formulaires après quelques minutes d'inactivité. Il a aussi installé, sans qu'on le voie, **trois horloges différentes** : le jeton Keycloak, le cookie d'access token, la session NextAuth.

---

## 🔁 Deuxième piège : la boucle de déconnexion infinie

Quelques semaines plus tard, un patient revient sur le portail après une longue pause. La page `/logout` se recharge en boucle sans jamais atteindre l'écran de connexion. Le log côté serveur avait cette signature :

```text
[API Client] Auth error (401) on /api/v1/auth/me: Invalid or expired token
NEXT_REDIRECT;replace;/logout?redirect=%2Flogin%3Fsession_expired%3Dtrue;307;   (1er)
NEXT_REDIRECT;replace;/logout;307;                                               ×9
```

### La cause : deux chronos désynchronisés

Le bug n'apparaissait que dans une fenêtre précise, **entre environ 2 heures et 8 heures** après la connexion :

- le cookie d'access token avait expiré (environ 2 heures) ;
- la session NextAuth (`maxAge` de 8 heures) était toujours valide.

Or les pages d'entrée (`/` et `/login`) redirigeaient vers `/home` sur la seule foi de la session NextAuth. `/home` appelait l'API, recevait un 401, redirigeait vers `/logout`, qui renvoyait vers `/login`, qui voyait une session NextAuth valide et renvoyait vers `/home`…

```mermaid
flowchart LR
    H["/home"] -->|"401 sur /auth/me"| L["/logout"]
    L -->|"supprime l'access token"| LG["/login"]
    LG -->|"session NextAuth encore valide (8 h)"| H
```

Le portail médecin y échappait par hasard : sa racine poussait toujours vers `/login`, et son tableau de bord ne redirigeait jamais vers `/logout`. Ce genre d'asymétrie entre deux applications « identiques » est un bon signal : si l'une fonctionne et pas l'autre, c'est rarement grâce à une décision consciente.

### Le correctif : des pages terminales

Plutôt que de chercher à purger parfaitement la session NextAuth (ce que `signOut` ne garantit pas dans tous les contextes), on a rendu les pages d'entrée **terminales** : elles ne redirigent vers `/home` que si **les deux** preuves sont présentes.

```ts
// app/(auth)/login/page.tsx (simplifié)
const session = await auth();
const accessToken = (await cookies()).get(ACCESS_TOKEN_COOKIE)?.value;

// Après logout ou inactivité, l'access token a disparu mais la session
// NextAuth peut survivre : on ne renvoie vers /home que si les deux existent.
if (session && accessToken) {
  redirect('/home');
}
```

Comme le parcours de déconnexion supprime le cookie d'access token, `/login` cesse de rediriger et la boucle est cassée, même si la session NextAuth traîne encore. Deux ajustements complètent le correctif : la cible par défaut de la déconnexion devient `/login` au lieu de `/`, et l'action de déconnexion attrape explicitement l'erreur `NEXT_REDIRECT` lancée par l'appel de logout à l'API quand celui-ci reçoit lui-même un 401, au lieu de la journaliser comme une erreur.

Une remarque d'exploitation : le correctif avait été fusionné sur la branche de développement, mais jamais déployé en production. Le bug a continué à toucher des patients jusqu'à un hotfix (cherry-pick du commit sur la branche de production). Un correctif de session qui n'est pas en production n'est pas un correctif.

---

## 🌪️ Troisième piège : l'appel « sans importance » qui déconnecte

Nouvelle fonctionnalité : à la connexion, on enregistre la langue et le fuseau horaire préférés de l'utilisateur, et le sélecteur de langue persiste le choix. Des appels de confort, dont l'échec n'a aucune conséquence.

Sur le portail médecin, le résultat a été une **boucle logout → login → home**. L'enchaînement :

1. la capture de préférences partait avec un jeton périmé, tiré de la session locale ;
2. 401 → `apiFetch` déclenchait son auto-retry et appelait `/auth/refresh` ;
3. plusieurs captures en parallèle, plusieurs refresh : **tempête de refresh, puis 429** ;
4. le 401 final passait par le gestionnaire d'erreur global, qui redirigeait vers `/logout?session_expired=true` ;
5. retour au login, nouvelle capture, nouveau tour.

Le problème n'était pas l'appel lui-même : c'était qu'un appel best-effort bénéficiait des **deux comportements réservés aux appels utilisateur** — le retry après refresh et la redirection de sécurité sur 401.

On a donc ajouté deux options au client, propagées du service jusqu'à `apiFetch` :

- `skipAuthRedirect` : un 401 sur cet appel ne déconnecte pas l'utilisateur ;
- `skipAuthRetry` : un 401 sur cet appel ne déclenche ni refresh ni nouvel essai.

```ts
// Capture des préférences : un vrai fire-and-forget
void updatePreferences(
  { preferred_language: locale, preferred_timezone: tz },
  { skipAuthRetry: true, skipAuthRedirect: true },
).catch(() => {
  /* échec silencieux : ce n'est pas le rôle de cet appel de gérer la session */
});
```

Résultat : une requête, et si elle échoue, elle échoue seule. Ni rafale de 429, ni déconnexion. Les appels déclenchés par une action de l'utilisateur gardent, eux, la redirection de sécurité : un vrai 401 sur une donnée médicale doit toujours mener à l'écran de connexion.

Le déploiement a ajouté une leçon : la version testée contenait la capture de préférences, mais pas encore `skipAuthRedirect`, fusionné juste avant. Quand deux correctifs se complètent, il faut redéployer depuis une base qui contient **les deux**.

---

## 💥 Quatrième piège : N requêtes, N refresh

Le dernier incident est le plus instructif. En production, des médecins étaient déconnectés avec dans les logs une alternance de `Token refresh failed: 429` et de `Authorization header missing`.

Le scénario : au rendu d'une page, plusieurs appels API partent **en parallèle** côté serveur (profil, rendez-vous, notifications…). Si le cookie d'access token vient d'expirer, **chacun** reçoit un 401 et **chacun** appelle son propre `tryRefreshToken()`.

```mermaid
sequenceDiagram
    participant R as Rendu de page (serveur Next.js)
    participant A as API
    R->>A: GET /profil (jeton expiré)
    R->>A: GET /rendez-vous (jeton expiré)
    R->>A: GET /notifications (jeton expiré)
    A-->>R: 401 x3
    R->>A: POST /auth/refresh
    R->>A: POST /auth/refresh
    R->>A: POST /auth/refresh
    Note over A: limite 30 par minute et par IP
    A-->>R: 200, puis 429, 429
    Note over R: cookie non régénéré<br/>Authorization header missing<br/>redirection /logout
```

La limite de débit sur `/auth/refresh` (30 requêtes par minute et par adresse IP) est légitime : c'est une route sensible. Mais quelques pages chargées en rafale suffisent à la saturer depuis un seul navigateur. Le 429 empêche la régénération du cookie, l'appel suivant part sans jeton, et le gestionnaire global déconnecte l'utilisateur.

Ce correctif venait après d'autres corrections côté Keycloak (un rôle manquant qui produisait des 403, un `iss` qui ne correspondait pas), qui avaient déjà éliminé l'essentiel des 401. Le single-flight est la **défense structurelle** : même quand les 401 arrivent en groupe, il ne doit partir qu'un refresh.

### Le single-flight côté serveur : `React.cache()`

L'idée est simple : tant qu'un refresh est en cours, tous ceux qui en ont besoin attendent **la même promesse**. La difficulté, côté serveur, est de choisir la bonne portée.

Un singleton au niveau du module (`let inflight: Promise | null`) serait une faute grave : le module est partagé par **toutes les requêtes de tous les utilisateurs** du processus Node. Le médecin A pourrait recevoir le jeton rafraîchi du médecin B.

`cache()` de React a exactement la bonne portée : il mémoïse une fonction **pour la requête serveur en cours** (rendu RSC ou Server Action). Les appels concurrents d'un même rendu partagent un résultat ; la requête suivante repart de zéro.

```ts
// utils/apiClient.server.ts (simplifié et anonymisé)
import 'server-only';
import { cache } from 'react';
import { cookies } from 'next/headers';

async function performTokenRefresh(): Promise<string | null> {
  try {
    const cookieHeader = await buildCookieHeader(); // transmet le refresh token HttpOnly
    const res = await fetch(`${API_URL}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({}),
    });

    if (!res.ok) {
      if (res.status === 429) {
        // Devenu rare avec le single-flight : on l'isole pour le diagnostic.
        console.warn('[api] refresh rate-limited (429), abandon de ce cycle');
      } else {
        console.warn('[api] refresh failed:', res.status);
      }
      return null;
    }

    const data = await res.json();
    if (!data.success || !data.access_token) return null;

    // Écrire un cookie n'est possible que dans une Server Action ou un Route Handler,
    // pas pendant le rendu d'un Server Component.
    if (await canMutateCookies()) {
      (await cookies()).set(ACCESS_TOKEN_COOKIE, data.access_token, {
        sameSite: 'lax',
        path: '/',
        maxAge: 1800,
      });
    }
    return data.access_token;
  } catch (err) {
    console.error('[api] refresh error:', err);
    return null;
  }
}

// Single-flight par requête : N appels concurrents = 1 seul POST /auth/refresh.
// Pas de variable module-globale : aucun risque de fuite de jeton entre utilisateurs.
const tryRefreshToken = cache(performTokenRefresh);

type ApiOptions = RequestInit & { skipAuthRetry?: boolean };

export async function apiFetch(
  endpoint: string,
  options: ApiOptions = {},
  token: string | null = null,
  retried = false,
): Promise<Response> {
  const res = await fetch(`${API_URL}${endpoint}`, {
    ...options,
    headers: await buildHeaders(options.headers, token),
  });

  if (res.status === 401 && !retried && !options.skipAuthRetry) {
    // Un 401 métier (accès révoqué à un espace délégué) n'est pas un problème de jeton.
    const body = await res.clone().json().catch(() => null);
    if (body?.detail?.code === 'WORKSPACE_REVOKED') return res;

    const newToken = await tryRefreshToken();
    if (newToken) return apiFetch(endpoint, options, newToken, true);
  }
  return res;
}
```

Trois détails comptent autant que le `cache()` :

- **un seul nouvel essai** (`retried`) : sans ce garde-fou, un refresh qui renvoie un jeton déjà refusé relance la boucle ;
- **tous les 401 ne sont pas des jetons expirés** : un accès révoqué renvoie aussi 401 avec un code métier, et rafraîchir ne servirait à rien ;
- **le 429 est journalisé à part** : c'est lui qui permet de vérifier, en production, que la rafale a bien disparu.

Une limite honnête : ce fichier n'avait pas de tests unitaires, et la validation s'est faite au runtime en observant la disparition des rafales de refresh dans les logs.

### La même idée côté navigateur

Dans une SPA ou un client qui rafraîchit depuis le navigateur, le problème est identique (plusieurs `fetch` reçoivent un 401 en même temps) et la solution aussi. La portée est plus simple : un onglet n'appartient qu'à un utilisateur, donc une promesse partagée au niveau du module convient.

```ts
// authRefresh.ts — single-flight côté navigateur
let inflight: Promise<string | null> | null = null;

export function refreshOnce(): Promise<string | null> {
  if (!inflight) {
    inflight = fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'include' })
      .then(async (res) => (res.ok ? ((await res.json()).access_token as string) : null))
      .catch(() => null)
      .finally(() => {
        inflight = null; // le prochain 401 pourra relancer un refresh
      });
  }
  return inflight;
}

export async function authFetch(
  input: RequestInfo,
  init: RequestInit & { skipAuthRetry?: boolean } = {},
): Promise<Response> {
  const res = await fetch(input, { ...init, credentials: 'include' });
  if (res.status !== 401 || init.skipAuthRetry) return res;

  const token = await refreshOnce();
  if (!token) {
    window.location.assign('/logout?session_expired=true'); // 401 définitif : logout propre
    return res;
  }
  return fetch(input, {
    ...init,
    credentials: 'include',
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  });
}
```

Le `finally` qui remet `inflight` à `null` est essentiel : sans lui, la première promesse résolue serait servie pour toujours, y compris un `null` d'échec. Si l'application ouvre plusieurs onglets, chacun aura son propre refresh ; pour les coordonner, on peut ajouter un verrou via `navigator.locks` ou un `BroadcastChannel`, mais le gain est faible tant que la limite de débit laisse de la marge.

Ce même raisonnement s'applique aux connexions temps réel authentifiées par jeton : une WebSocket ouverte avec un jeton bientôt expiré doit être reconnectée avec le jeton issu du refresh partagé, pas déclencher le sien. Voir [Authentifier une WebSocket depuis le navigateur avec un JWT](/blog/authentifier-websocket-navigateur-jwt-sous-protocole).

---

## 🔂 Le cousin du problème : les rechargements en rafale

Pas un bug de jeton, mais le même symptôme (un 429 qui casse l'interface) et la même famille de cause : du code qui appelle la même route plus souvent qu'il ne le croit.

Après la création d'un rendez-vous, la liste des médecins était chargée **six fois en cinq secondes**, jusqu'au 429 sur une route limitée à 10 requêtes par minute. Cette liste alimente le sélecteur de confrères du formulaire : un 429 le laissait vide, donc impossible d'inviter un confrère à la consultation.

Deux causes :

1. le calendrier était rendu avec `key={refreshTrigger}`, un compteur incrémenté à quatre endroits. Changer la `key` détruit et recrée le composant : tous ses effets sont rejoués, dont le chargement des médecins. Le remontage était inutile, puisque les événements passent déjà par l'état ;
2. la liste des médecins et celle des patients partageaient un même `useEffect` : tout changement de patients rechargeait aussi les médecins.

Sans `key` forcée et avec deux effets séparés, on est passé de **six appels à un seul** au montage de la page. Avant de rendre une limite de débit plus permissive, il vaut la peine de compter combien de fois le client appelle vraiment la route.

---

## 🚧 Ce que ça ne règle pas

- **Les pages terminales ne synchronisent pas les durées de vie.** Elles cassent la boucle, mais l'utilisateur inactif est déconnecté à l'expiration du cookie d'access token, même si sa session NextAuth survit. La suite logique est une session glissante : rafraîchir l'access token côté serveur *avant* la garde du layout, et aligner le `maxAge` de NextAuth sur la durée du refresh token.
- **`cache()` ne couvre qu'une requête serveur.** Deux onglets, ou deux navigations rapprochées, produisent chacun leur refresh. La limite de débit doit donc garder de la marge au-dessus du nombre de rendus simultanés réalistes pour un utilisateur.
- **Écrire le cookie n'est pas toujours possible.** Pendant le rendu d'un Server Component, Next.js interdit de modifier les cookies : le jeton rafraîchi sert à la requête en cours, mais le navigateur ne le reçoit qu'à la prochaine Server Action ou au prochain Route Handler.
- **La rotation du refresh token complique tout.** Si le fournisseur d'identité invalide l'ancien refresh token à chaque usage, deux refresh concurrents ne produisent pas un 429 mais un échec dur pour le second. Le single-flight devient alors indispensable, pas seulement utile.

---

## ✅ À retenir

| Règle | Pourquoi |
|---|---|
| **Un seul refresh en vol** (promesse partagée) | N requêtes en 401 ne doivent pas produire N appels à `/auth/refresh` |
| **Portée par requête côté serveur** (`React.cache()`), jamais un singleton de module | Un singleton serveur partage les jetons entre utilisateurs |
| **Un seul nouvel essai après refresh** | Évite la boucle refresh → 401 → refresh |
| **`skipAuthRetry` + `skipAuthRedirect` pour le best-effort** | Un appel de confort ne doit ni rafraîchir ni déconnecter |
| **Pages d'entrée terminales** | Rediriger vers l'espace connecté seulement si *toutes* les preuves de session sont valides |
| **Propager l'échec du refresh** (`session.error`) | L'interface déconnecte proprement au lieu d'empiler des 401 |
| **TTL réaliste et imposé au déploiement** | 5 minutes, c'est plus court qu'un formulaire médical |
| **Journaliser le 429 à part** | C'est l'indicateur qui prouve que la rafale a disparu |

Le refresh de jeton est un de ces mécanismes qu'on écrit une fois au début du projet et qu'on ne relit plus. Chez Kamitbrains, la question qu'on pose désormais à chaque revue d'un client HTTP authentifié est la suivante : **que se passe-t-il si dix requêtes reçoivent un 401 dans la même milliseconde ?**
