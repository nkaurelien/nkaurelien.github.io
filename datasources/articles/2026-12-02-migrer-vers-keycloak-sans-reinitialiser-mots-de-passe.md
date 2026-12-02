---
id: migrer-vers-keycloak-sans-reinitialiser-mots-de-passe
status: published
title: "Migrer vers Keycloak sans réinitialiser les mots de passe : hash bcrypt, double mode et pièges de production"
date: 2026-12-02
categories: [Sécurité, Backend, Architecture]
tags: keycloak, oidc, jwt, bcrypt, migration, authentification, nginx, fastapi, securite
excerpt: "Basculer une base d'utilisateurs existante vers Keycloak sans envoyer un mail « réinitialisez votre mot de passe » à tout le monde, c'est possible en important les hash bcrypt. Retour d'expérience sur le provider bcrypt, la période de double authentification HS256 / RS256, le flux ROPC, et les incidents qui ont suivi : scopes standards absents, claim iss faux, 502 nginx et comptes désactivés à tort."
lang: fr
---

# Migrer vers Keycloak sans réinitialiser les mots de passe : hash bcrypt, double mode et pièges de production

*Le jour de la bascule, aucun patient ne doit s'en apercevoir. C'était la seule contrainte vraiment non négociable de cette migration. Elle a été tenue pour les mots de passe ; elle l'a été moins bien pour tout ce qui gravite autour d'un fournisseur d'identité.*

---

## 🧩 Le point de départ

Une plateforme de télésanté, deux portails (patients et médecins), un backend FastAPI, et des comptes stockés dans une base documentaire avec le reste des données. Le backend gérait tout seul l'authentification :

- mot de passe haché en **bcrypt**, encodé en base64 avant d'être stocké dans le document utilisateur ;
- émission d'un **JWT HS256** signé par un secret applicatif, plus un refresh token opaque stocké en base ;
- un **PIN** patient pour la reconnexion rapide sur un appareil connu, et des codes à usage unique envoyés par messagerie.

On voulait sortir les identifiants des données médicales (pour pouvoir chiffrer ces dernières sans contrainte), centraliser les sessions et préparer le SSO. Keycloak s'est imposé. Restait la question qui fâche : **que faire des mots de passe existants ?**

Les options classiques :

1. **Forcer la réinitialisation** de tous les comptes. Simple, mais une partie des patients n'a pas d'adresse e-mail (inscription par téléphone ou par l'identifiant patient), et un mail de reset massif ressemble beaucoup à du hameçonnage.
2. **Migration paresseuse** : au premier login, le backend vérifie l'ancien hash puis crée le mot de passe dans Keycloak. Cela impose de garder l'ancien chemin d'authentification ouvert indéfiniment.
3. **Importer les hash tels quels** dans Keycloak et lui apprendre à les vérifier.

On a retenu la troisième.

---

## 🔑 Importer les hash bcrypt

Keycloak ne vérifie nativement que ses propres algorithmes (PBKDF2 par défaut). Pour qu'il accepte un hash `$2b$…`, il faut ajouter un fournisseur de hachage sous forme de JAR SPI, déposé dans `/opt/keycloak/providers/`. On a utilisé le projet open source `keycloak-bcrypt`.

Le choix important est **de ne pas** passer la politique de mot de passe du realm en bcrypt. Le JAR sert uniquement à **vérifier** les hash importés. Quand un utilisateur importé se connecte avec succès, Keycloak constate que son credential ne correspond pas à l'algorithme de la politique et le **réécrit en PBKDF2**. Les nouveaux comptes naissent directement en PBKDF2. Au fil des connexions, la base converge d'elle-même ; le JAR reste déployé pour les comptes dormants.

Si vous hésitez sur l'algorithme cible, les compromis entre bcrypt, PBKDF2 et Argon2id sont détaillés dans [cet article sur le choix d'un algorithme de hachage](/blog/choisir-algorithme-hachage-mots-de-passe-argon2id-bcrypt-pbkdf2).

### Le format attendu par l'API d'administration

C'est la partie la moins documentée. Le credential s'envoie dans `credentials[]` à la création de l'utilisateur, et **`credentialData` et `secretData` sont des chaînes JSON**, pas des objets imbriqués :

```python
import base64
import json

def decode_stored_bcrypt(stored: str) -> str | None:
    """Le hash était stocké en base64 ; on récupère le $2b$… brut."""
    try:
        raw = base64.b64decode(stored).decode("utf-8")
    except Exception:
        return None
    return raw if raw.startswith(("$2a$", "$2b$", "$2y$")) else None

def bcrypt_credential(bcrypt_hash: str) -> dict:
    cost = int(bcrypt_hash.split("$")[2])  # "$2b$10$..." -> 10
    return {
        "type": "password",
        "credentialData": json.dumps({"hashIterations": cost, "algorithm": "bcrypt"}),
        "secretData": json.dumps({"value": bcrypt_hash}),
    }
```

`hashIterations` doit correspondre au facteur de coût encodé dans le hash. Les comptes sans mot de passe exploitable (champ absent, vide ou hash non bcrypt) sont créés **sans credential**, avec l'action requise `UPDATE_PASSWORD`.

Le script de migration a été pensé pour être relancé sans risque :

- **mode dry-run** par défaut, et une option explicite pour importer les mots de passe ;
- **idempotent** : il cherche l'utilisateur dans Keycloak avant de le créer, et le saute s'il existe ;
- **aucun hash dans les journaux**, uniquement des comptes et des identifiants tronqués ;
- un rapport final : combien de comptes importés avec hash, combien sans.

Keycloak exige une adresse e-mail. Pour les patients qui n'en ont pas, on génère une **adresse interne** sur un domaine non routable, du type `<identifiant>@patient.interne.example.com`, et on la marque `emailVerified: true`. Sans ce dernier point, Keycloak ajoute une action requise de vérification d'e-mail, et le login par mot de passe échoue pour un compte pourtant valide.

### Le piège de la version du provider

Le premier déploiement a tout simplement **empêché Keycloak de démarrer**. Deux erreurs successives :

| Version demandée | Ce qui s'est passé |
| :--- | :--- |
| `v2.5.0` | La version n'existait pas. Le téléchargement a écrit la réponse 404 dans le fichier : un « JAR » de 9 octets que Keycloak a refusé de charger. |
| `v1.7.0` | Compilée pour Java 21 (class file 65.0), alors que notre Keycloak 24 de l'époque tournait sur Java 17 (class file 61.0). |
| `v1.6.0` | Compatible Java 17, démarrage normal. |

La première version venait d'une note de recherche qui disait « vérifier la dernière version »… et que personne n'a vérifiée. Le rôle Ansible a été corrigé :

```yaml
# defaults/main.yml
keycloak_bcrypt_version: "1.6.0"

# tasks/deploy.yml
- name: Supprimer les anciens JAR keycloak-bcrypt (ou corrompus)
  shell: find {{ keycloak_dir }}/providers/ -name "keycloak-bcrypt*.jar" -delete

- name: Télécharger le JAR keycloak-bcrypt
  get_url:
    url: "https://github.com/leroyguillaume/keycloak-bcrypt/releases/download/v{{ keycloak_bcrypt_version }}/keycloak-bcrypt-{{ keycloak_bcrypt_version }}.jar"
    dest: "{{ keycloak_dir }}/providers/keycloak-bcrypt-{{ keycloak_bcrypt_version }}.jar"
```

- on supprime les anciens JAR avant le téléchargement, sinon un fichier corrompu ou deux versions coexistent dans `providers/` ;
- la version est épinglée dans les valeurs par défaut du rôle ;
- la compatibilité se vérifie sur **la version de Java** de l'image Keycloak, pas seulement sur la version de Keycloak.

Ce que je recommande en plus : un script de téléchargement qui échoue sur une erreur HTTP (`curl -fsSL`, jamais `-sL` seul) et un contrôle de taille ou d'empreinte du JAR avant de redémarrer Keycloak.

---

## 🔀 Le double mode pendant la transition

On ne bascule pas des milliers de comptes et deux portails en une nuit. Le backend a reçu un sélecteur `AUTH_PROVIDER=couchdb|keycloak` et une abstraction `AuthProvider` avec deux implémentations (patron Strategy). Login, inscription, refresh, logout et changement de mot de passe passent par le fournisseur actif.

Mais même en mode Keycloak, **deux familles de jetons circulent** :

- les **JWT RS256** émis par Keycloak (login par mot de passe) ;
- des **JWT HS256** émis par le backend, parce que le **PIN** et les codes à usage unique ne passent pas par Keycloak : ce sont des mécanismes propres à la plateforme, sans équivalent standard dans le flux par mot de passe.

```mermaid
flowchart TD
    R["Requête API<br/>Authorization: Bearer"] --> H{"alg dans l'en-tête<br/>(non vérifié)"}
    H -->|"HS256"| L["Validation locale<br/>secret applicatif"]
    H -->|"RS256"| K["Validation Keycloak<br/>JWKS + iss + aud"]
    L --> U["Identité applicative"]
    K --> U
    A["Endpoints d'administration"] -->|"RS256 uniquement"| K
```

L'en-tête du jeton n'est lu que pour **choisir** le validateur ; c'est ensuite la vérification de signature qui tranche. Un jeton HS256 présenté à un endpoint d'administration est refusé : la frontière est volontaire.

### La régression qui a cassé le PIN

Ce découpage n'existait pas au départ. Il y avait un seul validateur Keycloak (RS256), et le double mode était géré à un autre endroit. Puis on a ajouté une dépendance d'audit d'accès aux données de santé sur 82 endpoints, branchée sur… le validateur RS256. Résultat : en mode Keycloak, **tous les patients connectés par PIN recevaient un 401 `Invalid JSON Web Key Set`** sur les écrans médicaux.

La correction a consisté à séparer les responsabilités :

- `validate_keycloak_token` : RS256 et Keycloak, **rien d'autre** ;
- `validate_bearer_token` : le validateur applicatif, double mode, utilisé partout ailleurs ;
- une seule fonction de validation des claims HS256, au lieu de copies divergentes.

Même logique pour le **refresh et le logout** : on route selon la **forme du jeton** et non selon le drapeau global. Un refresh token qui ressemble à un JWT (au moins deux points) part chez Keycloak ; un jeton opaque part vers le stockage local. Cela a aussi révélé que la branche locale appelait une fonction qui n'existait plus, et que la date d'expiration renvoyée au portail n'était pas celle de l'access token : les sessions PIN n'étaient jamais prolongées et tombaient au bout de deux heures.

---

## 🔐 Le flux ROPC et ses limites

Les portails ont leur propre formulaire de connexion ; le backend authentifie l'utilisateur auprès de Keycloak avec le **Resource Owner Password Credentials** (`grant_type=password`). Le client backend, d'abord en `bearerOnly`, a été converti en client confidentiel avec `directAccessGrantsEnabled: true`.

```http
POST /realms/<realm>/protocol/openid-connect/token
Content-Type: application/x-www-form-urlencoded

grant_type=password&client_id=backend&client_secret=***&username=<identifiant>&password=***
```

C'était le moyen le plus direct de garder les écrans existants. Ses limites sont réelles et il faut les assumer :

- **Le mot de passe transite par le backend.** C'est précisément ce que les flux par redirection évitent, et la raison pour laquelle les recommandations de sécurité OAuth récentes déconseillent ce grant.
- **Pas de MFA Keycloak**, pas de fédération d'identité, pas de page de connexion Keycloak : tout ce qui se joue dans le navigateur échappe à ce flux.
- **Toute action requise bloque le login.** Mot de passe temporaire, e-mail non vérifié, mise à jour du profil : Keycloak répond « compte pas entièrement configuré » au lieu d'un jeton. D'où `emailVerified: true` et `temporary: false` dans tous les chemins de création de compte.
- **L'API d'administration** : chez nous, le `client_credentials` sur le realm applicatif ne suffisait pas avec Keycloak 24 ; le backend obtient son jeton d'administration par le client `admin-cli` du realm `master`.

Le SSO entre portails, lui, passe par une connexion OIDC classique côté Next.js. Les deux coexistent ; à terme, le flux par redirection est la cible.

---

## 🏷️ Les claims : mappers, scopes et `iss`

### Les mappers

Le backend a besoin de relier un jeton Keycloak à un document applicatif. Un client scope dédié porte des mappers d'attributs utilisateur : identifiant applicatif, type d'utilisateur, identifiant patient, pays, ainsi que `email` et `preferred_username`. Le nom d'utilisateur Keycloak suit un ordre de repli : identifiant patient, puis téléphone, puis e-mail.

Un détail a coûté une demi-journée : `PUT /users/{id}` **remplace** la représentation complète. Mettre à jour les attributs avec un payload partiel effaçait `email`, `firstName` et `lastName`. La règle est donc toujours la même : lire, fusionner, réécrire.

### Les client scopes standards absents

En production, un médecin recevait `403 Role 'doctor' required` en invitant un collaborateur, alors que le rôle lui était bien attribué. Le realm avait été provisionné **sans les client scopes OIDC standards** (`roles`, `profile`, `email`, `web-origins`, `acr`, `address`, `phone`). Or Keycloak **ignore silencieusement** un scope inexistant référencé dans `defaultClientScopes` : les clients naissaient avec `openid` et notre scope maison, et les access tokens ne contenaient pas `realm_access.roles`.

Le correctif manuel a été reporté dans l'IaC sous deux tâches :

- création idempotente des sept scopes standards et de leurs mappers, assignés en scopes par défaut du realm, **avant** la création des clients ;
- **réconciliation** des scopes sur les clients existants, puisque le playbook ne recrée jamais un client déjà présent. Sans elle, relancer le rôle ne réparait rien.

### `frontendUrl` et le claim `iss`

Autre incident : un `frontendUrl` posé à la main sur le realm, pointant vers le domaine du site public, faisait émettre `iss=https://www.example.com/...` au lieu du domaine de Keycloak. Le backend, qui compare l'issuer attendu, rejetait tous les jetons. La tâche « paramètres du realm » fait désormais un GET des attributs, les fusionne en forçant `frontendUrl: ""`, puis un PUT : l'issuer redevient dérivé de `KC_HOSTNAME`, et une modification manuelle est écrasée au déploiement suivant.

Un cousin de ce bug, côté portail : l'image Next.js (base `bookworm-slim`) n'avait pas `ca-certificates`. La découverte OIDC en HTTPS échouait au callback, et la bibliothèque d'authentification remontait une erreur `unexpected "iss"`, puis nginx un 502. Le message parle d'issuer, la cause est un magasin de certificats vide.

---

## 🚧 Le 502 juste après le login

Sur les portails et sur la console Keycloak, le rafraîchissement d'une page protégée après connexion renvoyait **502 Bad Gateway**, avec `upstream sent too big header` dans les journaux. Cookies de session Keycloak, `id_token`, `refresh_token` et `Authorization: Bearer` : les en-têtes dépassaient les tampons par défaut de nginx.

```nginx
# bloc http {}
large_client_header_buffers 4 32k;
proxy_headers_hash_max_size 1024;
proxy_headers_hash_bucket_size 128;

# location / des portails et de Keycloak
proxy_buffer_size       128k;
proxy_buffers           8 128k;
proxy_busy_buffers_size 256k;
proxy_read_timeout      300s;
```

Avant, on était à 4k ou 8k selon les vhosts, et `large_client_header_buffers` n'était pas surchargé (8k par défaut). Le patch a d'abord été appliqué à la main sur les serveurs, puis rendu persistant par Ansible. Les deux directives traitent deux sens différents : `proxy_buffer_size` concerne les en-têtes **renvoyés par l'amont** (gros `Set-Cookie`), `large_client_header_buffers` ceux **envoyés par le navigateur**. Avec OIDC, les deux grossissent.

---

## 🔒 Comptes désactivés à tort : force brute et limite de débit

Le dernier incident est le plus instructif. Des patients voyaient « mot de passe incorrect » avec le bon mot de passe. Trois mécanismes se sont combinés :

```mermaid
sequenceDiagram
    participant P as Patient
    participant B as Backend
    participant K as Keycloak
    P->>B: 5 essais de mot de passe ratés
    B->>K: ROPC x5
    K-->>B: verrouillage temporaire (force brute)
    P->>B: enregistre son profil
    B->>K: GET /users/id
    K-->>B: représentation avec enabled = false
    B->>K: PUT /users/id (enabled = false recopié)
    Note over K: compte désactivé définitivement
    P->>B: bon mot de passe
    B-->>P: « mot de passe incorrect »
```

1. **La détection de force brute** de Keycloak verrouille le compte après 5 échecs pendant 15 minutes. Pendant ce verrouillage, la représentation d'administration renvoie `enabled: false`.
2. **Notre lecture-fusion-écriture**, celle qui corrigeait le PUT partiel, recopiait fidèlement ce `enabled: false`. Un verrouillage temporaire devenait une **désactivation permanente**. Correctif : retirer `enabled` de toute représentation avant un PUT ; un PUT sans `enabled` laisse l'état inchangé.
3. **La limite de débit** côté backend, `5/minute;20/hour` par IP, comptait aussi les connexions réussies. Un cabinet ou un réseau mobile en CGNAT, avec une seule IP publique, épuisait le quota, et un patient bloqué empêchait un médecin de se connecter depuis le même réseau. Elle est passée à `20/minute;200/hour` par défaut, réglable par variable d'environnement sans reconstruire l'image, et chaque refus est journalisé.

Les messages d'erreur ont été séparés : mot de passe incorrect, compte temporairement verrouillé (429), limite de débit atteinte. Tant qu'ils étaient fusionnés, le support ne pouvait pas distinguer un oubli de mot de passe d'un incident. Après le déploiement, il a fallu réactiver les comptes concernés à partir des événements `user_disabled` de Keycloak qui ne correspondaient à aucune désactivation voulue.

---

## ⚖️ Ce que cette approche ne règle pas

- **Le JAR bcrypt reste à vie.** On n'a pas de suivi des comptes réécrits en PBKDF2, donc pas de date de retrait. C'est une dépendance tierce de plus à maintenir à chaque montée de version de Keycloak ou de Java.
- **ROPC reste un compromis.** Le mot de passe passe par le backend ; la MFA et la fédération demanderont le flux par redirection.
- **Deux émetteurs de jetons** tant que le PIN vit hors de Keycloak : deux secrets, deux durées de vie, deux chemins de refresh à tester.
- **La politique de mot de passe** des realms existants n'est pas réappliquée automatiquement : sa mise à jour passe par une tâche dédiée, protégée par un tag **et** une variable, pour ne pas la modifier par accident lors d'un déploiement.
- **L'import de hash ne protège pas d'un hash faible.** Un coût bcrypt bas reste bas jusqu'à la réécriture en PBKDF2 au login suivant.

---

## ✅ À retenir

- [ ] Importer les hash existants plutôt que forcer un reset : `credentialData` et `secretData` en **chaînes JSON**, coût bcrypt reporté dans `hashIterations`.
- [ ] Ne pas passer le realm en bcrypt : laisser Keycloak réécrire en PBKDF2 au login.
- [ ] Épingler la version du provider, vérifier la **version de Java** de l'image, échouer sur un 404, nettoyer les anciens JAR.
- [ ] Créer les comptes avec `emailVerified: true` et sans mot de passe temporaire si le login passe par ROPC.
- [ ] Un validateur double mode pour l'applicatif, un validateur RS256 strict pour l'administration ; router le refresh par forme de jeton.
- [ ] Vérifier qu'un access token contient bien `realm_access.roles` : un scope standard manquant est ignoré en silence.
- [ ] Garder `frontendUrl` sous contrôle de l'IaC et vérifier le claim `iss` après chaque changement de domaine.
- [ ] Élargir `proxy_buffer_size` **et** `large_client_header_buffers` devant des applications OIDC.
- [ ] Ne jamais renvoyer `enabled` dans un PUT d'utilisateur Keycloak issu d'un GET.
- [ ] Dimensionner la limite de débit par IP pour les réseaux partagés (cabinet, CGNAT), la rendre réglable sans rebuild, et séparer les messages d'erreur.
