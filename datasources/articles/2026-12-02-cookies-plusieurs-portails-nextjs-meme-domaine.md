---
id: cookies-plusieurs-portails-nextjs-meme-domaine
status: published
title: "Plusieurs portails Next.js sur le même hôte : des cookies qui s'écrasent entre eux"
date: 2026-12-02
categories: [Frontend, Sécurité, Architecture]
tags: nextjs, cookies, next-auth, next-intl, csrf, i18n, bff, securite
excerpt: "Trois portails Next.js (médecin, patient, admin) qui partagent un hôte partagent aussi leurs cookies : session, jeton de rafraîchissement, identifiant d'appareil, CSRF et langue. On a nommé chaque cookie par portail, renommé les cookies du backend au passage dans le BFF, sorti la langue du navigateur de la décision et arrêté de poser des cookies pendant le rendu serveur."
lang: fr
---

# Plusieurs portails Next.js sur le même hôte : des cookies qui s'écrasent entre eux

*Une plateforme de télésanté a rarement une seule interface. Chez Kamitbrains, nous en maintenons trois, écrites chacune en Next.js : le portail médecin, le portail patient et la console d'administration. Elles parlent à la même API, utilisent le même fournisseur d'identité et ont été démarrées à partir des mêmes conventions. Elles ont donc aussi choisi les mêmes noms de cookies, et c'est là que les ennuis ont commencé.*

---

## 🧩 Le contexte

Chaque portail est une application Next.js 16 indépendante, avec son propre `AUTH_SECRET` NextAuth (Auth.js v5), son propre catalogue de traductions next-intl, et un rôle de **BFF** (*backend for frontend*) : le navigateur ne parle jamais directement à l'API FastAPI. Il parle à son portail, dont les composants serveur et les route handlers relaient les appels avec les bons cookies et en-têtes.

```mermaid
flowchart LR
    N["Navigateur"] -->|"cookies du portail"| D["Portail médecin<br/>localhost:3001"]
    N -->|"cookies du portail"| P["Portail patient<br/>localhost:3000"]
    N -->|"cookies du portail"| A["Console admin"]
    D -->|"Cookie + Authorization"| API["API FastAPI"]
    P -->|"Cookie + Authorization"| API
    A --> API
```

Côté navigateur, un portail connecté porte cinq familles de cookies :

| Cookie | Posé par | Rôle |
|---|---|---|
| Session NextAuth | le portail | JWT chiffré avec l'`AUTH_SECRET` du portail |
| Jeton de rafraîchissement | l'API, relayé | renouveler le jeton d'accès |
| Identifiant d'appareil | l'API, relayé | « appareil de confiance », « se souvenir de moi » |
| Jeton CSRF | l'API, relayé | double soumission sur les requêtes qui modifient |
| Langue | le sélecteur de langue | choix de l'utilisateur |

Au départ, toutes ces valeurs avaient un nom commun aux trois portails : `authjs.session-token` (le défaut d'Auth.js), un `*_refresh_token`, un `*_device_id`, un `*_csrf_token` imposés par l'API, et `NEXT_LOCALE` (le défaut de next-intl).

## 🍪 Le piège : un cookie n'a pas de port

La règle qu'on oublie : **un cookie est rattaché à un hôte, pas à une origine**. Le schéma, l'hôte et le port forment une origine pour la *same-origin policy*, mais le navigateur range les cookies par nom d'hôte (et par chemin), sans tenir compte du port. `localhost:3000` et `localhost:3001` lisent et écrivent donc exactement les mêmes cookies.

C'est la même chose dès qu'un cookie est posé avec un attribut `Domain=example.com` : il est alors envoyé à `medecin.example.com`, `patient.example.com` et `admin.example.com`. Sans attribut `Domain`, un cookie est *host-only* et reste sur le sous-domaine exact qui l'a posé.

Dans notre cas, la production servait chaque portail sur son propre nom d'hôte, sans attribut `Domain` : aucune collision. Tout se passait en développement, où les portails tournent côte à côte sur `localhost`, et dans tout environnement où l'on aurait regroupé les portails sous un même hôte. Les symptômes, eux, n'avaient rien d'évident.

### Symptôme 1 : la session de l'autre portail est indéchiffrable

Les trois applications écrivaient `authjs.session-token`. Chacune chiffre son JWT de session avec son propre `AUTH_SECRET`. Se connecter au portail patient écrasait le cookie du portail médecin ; au rechargement suivant, le portail médecin trouvait un jeton qu'il ne pouvait pas ouvrir :

```text
JWTSessionError: no matching decryption secret
```

Ce n'était pas bloquant (NextAuth considère simplement l'utilisateur comme déconnecté), mais cela donnait un journal d'erreurs bruyant et des déconnexions « aléatoires » qui ne l'étaient pas.

### Symptôme 2 : un portail renouvelait le jeton de l'autre

Plus gênant : le jeton de rafraîchissement, l'identifiant d'appareil et le jeton CSRF étaient eux aussi partagés. Un portail pouvait renouveler le jeton de l'autre avec un refresh token qui ne lui appartenait pas, ou présenter un CSRF qui ne correspondait plus à sa session. On voyait apparaître des 403 CSRF et des « nouvel appareil détecté » sans raison apparente.

### Symptôme 3 : le portail médecin passait en arabe

Les deux portails lisaient `NEXT_LOCALE`. Choisir l'arabe côté patient faisait basculer le portail médecin en arabe, texte de droite à gauche compris, alors que ce portail n'était presque pas traduit.

## 🏷️ Solution 1 : nommer chaque cookie par portail

La correction de fond est banale : **un préfixe par portail sur chaque nom de cookie**. Encore faut-il le faire partout, et pas seulement pour la session.

### La session NextAuth

Auth.js permet de surcharger le nom du cookie de session. On garde la parité avec son comportement par défaut : préfixe `__Secure-` et attribut `Secure` quand l'application est servie en HTTPS.

```js
// src/libs/auth.js (portail médecin)
import NextAuth from 'next-auth';

const useSecureCookies = (process.env.AUTH_URL ?? '').startsWith('https://');

export const { auth, signIn, signOut, handlers } = NextAuth({
  ...authConfig,
  providers,
  cookies: {
    sessionToken: {
      name: `${useSecureCookies ? '__Secure-' : ''}app-doctor.session-token`,
      options: { httpOnly: true, sameSite: 'lax', path: '/', secure: useSecureCookies },
    },
  },
  // callbacks...
});
```

Même chose avec `app-patient.session-token` et `app-admin.session-token`. Effet de bord assumé : l'ancien cookie est ignoré, donc **chaque utilisateur se reconnecte une fois** après le déploiement. Côté patient, la déconnexion supprime l'ancien et le nouveau nom pour ne pas laisser traîner de reliquat.

### Les cookies posés par l'API : renommer dans le BFF

Le jeton de rafraîchissement, l'identifiant d'appareil et le CSRF sont posés et lus par l'API, qui sert tous les portails et attend des noms fixes. Modifier l'API pour qu'elle connaisse les portails aurait déplacé le problème. Comme le navigateur ne parle jamais directement à l'API, on a renommé **uniquement côté navigateur** et retraduit au passage dans le BFF. L'API est restée telle quelle.

```js
// src/utils/backendCookies.js (portail médecin)
import { COOKIES } from '@/config/cookies.config';
// COOKIES.refreshTokenKey === 'app_doctor_refresh_token', etc.

// Noms attendus par l'API, communs à tous les portails.
const BACKEND_COOKIE_NAMES = {
  [COOKIES.deviceIdKey]: 'app_device_id',
  [COOKIES.refreshTokenKey]: 'app_refresh_token',
  [COOKIES.csrfTokenKey]: 'app_csrf_token',
};
const PORTAL_COOKIE_NAMES = Object.fromEntries(
  Object.entries(BACKEND_COOKIE_NAMES).map(([portal, backend]) => [backend, portal]),
);

export const LEGACY_BACKEND_COOKIE_NAMES = Object.values(BACKEND_COOKIE_NAMES);

export const backendCookieName = portalName => BACKEND_COOKIE_NAMES[portalName] ?? portalName;
export const toPortalCookieName = backendName => PORTAL_COOKIE_NAMES[backendName] ?? backendName;

/** Réécrit le nom d'un Set-Cookie de l'API vers son nom navigateur. */
export function toPortalSetCookie(setCookieHeader) {
  return setCookieHeader.replace(/^\s*([^=;]+)=/, (_, name) => `${toPortalCookieName(name.trim())}=`);
}

/** Set-Cookie brut qui expire un cookie. */
export const expiredSetCookie = name => `${name}=; Path=/; Max-Age=0`;

/** Lit le nom portail, avec repli sur l'ancien nom commun (sessions ouvertes avant le renommage). */
export function readPortalCookie(cookieStore, portalName) {
  return cookieStore.get(portalName)?.value ?? cookieStore.get(backendCookieName(portalName))?.value ?? null;
}

/** Fragments `nom=valeur` à envoyer à l'API, sous les noms qu'elle attend. */
export function backendCookieParts(cookieStore, portalNames) {
  return portalNames.flatMap(portalName => {
    const value = readPortalCookie(cookieStore, portalName);
    return value ? [`${backendCookieName(portalName)}=${value}`] : [];
  });
}
```

À l'aller, le client API côté serveur reconstruit l'en-tête `Cookie` avec les noms de l'API :

```js
// src/utils/apiClient.server.js
import { cookies } from 'next/headers';

async function buildCookieHeader() {
  const cookieStore = await cookies();
  const keys = [COOKIES.deviceIdKey, COOKIES.refreshTokenKey, COOKIES.csrfTokenKey];
  return {
    cookieHeader: backendCookieParts(cookieStore, keys).join('; '),
    csrfToken: readPortalCookie(cookieStore, COOKIES.csrfTokenKey),
  };
}
```

Au retour, la route de connexion renomme chaque `Set-Cookie` de l'API, puis expire les anciens noms communs :

```js
// src/app/api/login/password/route.js (extrait)
const nextResponse = NextResponse.json(sessionData);

for (const cookie of response.headers.getSetCookie()) {
  nextResponse.headers.append('Set-Cookie', toPortalSetCookie(cookie));
}
LEGACY_BACKEND_COOKIE_NAMES.forEach(name =>
  nextResponse.headers.append('Set-Cookie', expiredSetCookie(name)),
);
return nextResponse;
```

Un détail qui nous a coûté du temps : on ajoute les expirations en `Set-Cookie` **brut**, avec `headers.append`. `NextResponse.cookies.delete()` réécrit l'ensemble des `Set-Cookie` de la réponse, y compris ceux qu'on venait de relayer depuis l'API.

```mermaid
sequenceDiagram
    participant N as Navigateur
    participant B as BFF du portail médecin
    participant API as API
    N->>B: POST /api/login/password
    B->>API: POST /auth/login
    API-->>B: Set-Cookie app_refresh_token=...
    B-->>N: Set-Cookie app_doctor_refresh_token=...<br/>Set-Cookie app_refresh_token expiré
    N->>B: requête suivante avec app_doctor_refresh_token
    B->>API: Cookie app_refresh_token=...
```

### La transition sans casser les sessions

Renommer un cookie de rafraîchissement, c'est déconnecter tout le monde, et renommer l'identifiant d'appareil, c'est déclencher une alerte « nouvel appareil » pour chaque utilisateur. Le repli en lecture de `readPortalCookie` évite les deux : tant qu'un utilisateur ne s'est pas reconnecté, le BFF lit l'ancien nom. Pas de 403 CSRF, pas de nouvel appareil, le « se souvenir de moi » survit au déploiement. Les anciens cookies sont supprimés à la connexion, à la déconnexion et sur un 401.

La session NextAuth, elle, n'a pas eu ce traitement : la reconnexion unique était acceptable pour un cookie que l'utilisateur ne voit pas. Pour l'appareil de confiance, elle ne l'était pas.

## 🌐 Solution 2 : la langue du portail ne vient pas du navigateur

Le cookie de langue a suivi la même convention : `app-doctor.locale` et `app-patient.locale`, déclarés dans **une seule constante** réutilisée partout (configuration next-intl, sélecteur de langue, client API, inscription).

```js
// src/i18n/localeCookie.js
export const LOCALE_COOKIE = 'app-doctor.locale';
```

```ts
// src/i18n/routing.ts
import { defineRouting } from 'next-intl/routing';
import { LOCALE_COOKIE } from '@/i18n/localeCookie';

export const routing = defineRouting({
  locales: ['fr', 'en', 'ar'] as const,
  defaultLocale: 'fr',
  localePrefix: 'never',
  localeCookie: { name: LOCALE_COOKIE, maxAge: 60 * 60 * 24 * 365 },
});
```

Mais le renommage ne suffisait pas. Un autre bug, dans un environnement de recette, ressemblait au précédent sans en être un : dans la sélection des spécialités, l'interface du portail médecin était en français et les libellés en anglais (« Critical Care », « Cardiology »). Le portail médecin n'était traduit que sur deux fichiers sur 298, mais il déduisait sa langue de l'en-tête `Accept-Language` du navigateur et **relayait cet en-tête à l'API**, qui localise son catalogue. Navigateur en anglais, catalogue en anglais, interface en français.

La règle est devenue : **la langue du portail est celle du cookie du portail, sinon la langue par défaut. Jamais celle du navigateur.**

```ts
// src/i18n/request.ts (portail médecin)
import { getRequestConfig } from 'next-intl/server';
import { cookies } from 'next/headers';
import { routing } from './routing';
import { LOCALE_COOKIE } from '@/i18n/localeCookie';

const SUPPORTED = routing.locales as readonly string[];

export default getRequestConfig(async () => {
  const cookieLocale = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = cookieLocale && SUPPORTED.includes(cookieLocale) ? cookieLocale : routing.defaultLocale;
  return { locale, messages: (await import(`../../messages/${locale}.json`)).default };
});
```

La même fonction alimente l'`Accept-Language` envoyé à l'API, pour que l'interface et les données parlent la même langue. La langue réelle du navigateur n'est pas perdue : elle part dans un en-tête séparé, utilisé par l'API pour l'historique de connexion.

```js
// src/utils/clientIp.server.js (extrait)
import { cookies, headers } from 'next/headers';

export async function portalLocale() {
  try {
    const value = (await cookies()).get(LOCALE_COOKIE)?.value;
    return value && routing.locales.includes(value) ? value : routing.defaultLocale;
  } catch {
    return routing.defaultLocale; // hors contexte de requête
  }
}

export async function clientHeaders() {
  const browserLanguage = (await headers()).get('accept-language');
  return {
    ...(browserLanguage && { 'X-Client-Accept-Language': browserLanguage }),
    'Accept-Language': await portalLocale(),
  };
}
```

Le portail patient, entièrement traduit, garde un repli sur `Accept-Language` quand aucun cookie n'existe : c'est un choix par portail, pas un dogme. Ce qui compte, c'est que la langue envoyée à l'API soit **celle que l'interface affiche**.

Nous avons vérifié le cloisonnement sur les serveurs locaux, en croisant les cookies :

| Requête | Langue / direction obtenues |
|---|---|
| médecin + cookie patient `ar` | `fr` / `ltr` |
| médecin + cookie médecin `ar` | `ar` / `rtl` |
| médecin + ancien `NEXT_LOCALE=ar` | `fr` / `ltr` |
| patient + cookie médecin `ar` | `fr` / `ltr` |
| patient + cookie patient `ar` | `ar` / `rtl` |

Conséquence au déploiement : la langue mémorisée dans l'ancien cookie est oubliée une fois (langue du navigateur côté patient, français côté médecin) jusqu'au prochain choix. Nous n'avons pas mis de repli en lecture ici : une langue perdue se rechoisit en un clic.

## 💥 Solution 3 : ne pas poser de cookie pendant le rendu serveur

Dernier épisode, côté patient. Un lien d'invitation par message porte la langue du message reçu, `?lang=ar` par exemple. La page d'inscription, un Server Component, posait le cookie de langue pendant le rendu :

```jsx
// ❌ AVANT : signup/page.jsx (Server Component)
const cookieStore = await cookies();
if (lang && lang !== cookieStore.get(LOCALE_COOKIE)?.value) {
  cookieStore.set(LOCALE_COOKIE, lang); // interdit pendant le rendu
}
```

Next.js n'autorise l'écriture de cookies que dans une Server Action, un Route Handler ou le proxy (l'ancien middleware). Pendant le rendu d'un Server Component, l'appel lève une erreur, que la production masque derrière le message générique « An error occurred in the Server Components render ». Et comme on ne posait le cookie que si `?lang` différait du cookie existant, le crash était **intermittent** : invisible pour qui avait déjà la bonne langue, systématique pour un nouvel invité dont la langue différait.

La correction : le serveur **résout** la langue du lien, mais c'est le composant client qui pose le cookie, avec un seul rechargement.

```jsx
// ✅ signup/page.jsx (Server Component) : lecture seule
const { lang } = await searchParams;
const initialLang = lang
  ? routing.locales.find(l => l.toLowerCase() === String(lang).toLowerCase()) ?? null
  : null;

return <SignupPatient initialLang={initialLang} /* ... */ />;
```

```jsx
// ✅ SignupPatient.jsx ('use client')
useEffect(() => {
  if (!initialLang || getCookie(LOCALE_COOKIE) === initialLang) return;
  setCookie(LOCALE_COOKIE, initialLang, { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'lax' });
  window.location.reload(); // une fois : ensuite le cookie est aligné
}, [initialLang]);
```

La valeur est filtrée par la liste des langues supportées avant d'atteindre le cookie : une valeur arbitraire dans l'URL ne finit pas dans un cookie.

Une alternative sans rechargement serait de poser le cookie dans le proxy, avant le rendu, là où l'écriture est permise. C'est une piste générale, pas ce que nous avons livré :

```js
// src/proxy.js : variante possible (Next.js 16, ex-middleware)
import { NextResponse } from 'next/server';

export function proxy(request) {
  const lang = request.nextUrl.searchParams.get('lang');
  const supported = routing.locales.find(l => l.toLowerCase() === lang?.toLowerCase());
  if (!supported || request.cookies.get(LOCALE_COOKIE)?.value === supported) {
    return NextResponse.next();
  }
  const url = request.nextUrl.clone();
  url.searchParams.delete('lang');
  const response = NextResponse.redirect(url);
  response.cookies.set(LOCALE_COOKIE, supported, { path: '/', maxAge: 31536000, sameSite: 'lax' });
  return response;
}
```

Dans notre cas, le proxy portait déjà la garde d'authentification NextAuth et l'inscription était la seule page concernée : la version client était plus simple à relire.

## ⚠️ Ce que ça ne règle pas

- **`Path` n'est pas une frontière de sécurité.** Servir trois portails sous `/medecin`, `/patient` et `/admin` d'un même hôte avec des cookies `Path=/medecin` réduit les collisions, mais une page d'un chemin peut lire les cookies d'un autre (même origine, donc accès au DOM d'une iframe du même hôte). Pour isoler vraiment, il faut des hôtes distincts.
- **Le nommage règle les collisions, pas les attaques.** Sur un domaine parent partagé, un sous-domaine compromis peut toujours poser un cookie `Domain=example.com` qui tombera chez ses voisins (*cookie tossing*). Le préfixe `__Host-` (attribut `Secure`, `Path=/`, pas de `Domain`) empêche ce dépôt pour les cookies qui le portent ; nous recommandons de l'utiliser pour les cookies sensibles dès que l'application est en HTTPS, `__Secure-` ne garantissant que l'attribut `Secure`.
- **Le préfixe en développement.** `__Secure-` et `__Host-` exigent HTTPS ; sur `http://localhost`, il faut les désactiver (d'où le `useSecureCookies`), ce qui fait diverger les noms entre environnements. Toute lecture directe d'un cookie doit passer par la même constante.
- **Les renommages coûtent une reconnexion ou un choix perdu.** Le repli en lecture l'évite, au prix d'un code de transition qu'il faudra retirer un jour.
- **La langue du portail médecin reste un choix de produit.** Afficher un sélecteur de langue sur un portail traduit à 1 % pose une question que le code ne tranche pas.

## ✅ À retenir

1. **Un cookie n'a pas de port.** Deux applications sur `localhost:3000` et `localhost:3001`, ou sous un même `Domain=`, partagent leurs cookies.
2. **Préfixer tous les cookies par application**, pas seulement la session : refresh, appareil, CSRF, langue. Les noms par défaut des bibliothèques (`authjs.session-token`, `NEXT_LOCALE`) sont les premiers à entrer en collision.
3. **Une constante par cookie**, importée partout : configuration, composants, client API.
4. **Renommer dans le BFF** plutôt que dans l'API, quand le navigateur ne parle qu'au BFF : `Set-Cookie` renommés au retour, `Cookie` retraduit à l'aller.
5. **Prévoir la transition** : lecture sur l'ancien nom, suppression à la connexion, à la déconnexion et sur 401.
6. **Ajouter les `Set-Cookie` d'expiration en brut** quand on relaie déjà des `Set-Cookie` d'un backend.
7. **La langue d'un portail = son cookie, sinon la langue par défaut**, et la même valeur part dans l'`Accept-Language` vers l'API. La langue du navigateur va dans un en-tête à part si l'API en a besoin.
8. **Pas d'écriture de cookie dans un Server Component** : Server Action, Route Handler, proxy, ou composant client.
9. **Tester en croisant** : connecté aux deux portails en même temps, cookie de l'un présenté à l'autre.

Pour la suite sur la sécurité côté Next.js, voir les [en-têtes HSTS et CSP devant Next.js](/blog/hsts-csp-en-tetes-securite-nginx-nextjs) et la [migration vers Keycloak sans réinitialiser les mots de passe](/blog/migrer-vers-keycloak-sans-reinitialiser-mots-de-passe).
