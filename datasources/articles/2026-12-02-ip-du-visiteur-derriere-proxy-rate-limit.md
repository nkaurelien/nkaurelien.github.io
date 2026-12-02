---
id: ip-du-visiteur-derriere-proxy-rate-limit
status: published
title: "Retrouver l'IP du visiteur derrière plusieurs proxys : trois bugs et une seule fonction"
date: 2026-12-02
categories: [Sécurité, Backend, FastAPI, Réseau]
tags: nginx, openresty, fastapi, rate-limit, x-forwarded-for, geoip, reverse-proxy, nextjs, securite
excerpt: "Un rate-limit qui comptait tous les visiteurs sur l'IP d'un conteneur, une trace de déconnexion qui croyait un en-tête forgé, un historique de connexion qui affichait l'IP de nos propres serveurs. Les trois avaient la même cause : on ne savait pas lire X-Forwarded-For. Voici la lecture de droite à gauche, la liste des proxys de confiance et la géolocalisation auto-hébergée qui en découlent."
lang: fr
---

# Retrouver l'IP du visiteur derrière plusieurs proxys : trois bugs et une seule fonction

*« Quelle est l'IP du client ? » ressemble à une question à une ligne. Sur une plateforme de télésanté où un navigateur parle à un portail Next.js, qui parle à une API FastAPI, le tout derrière nginx puis OpenResty, la réponse a demandé trois corrections successives. Chacune venait du même malentendu sur `X-Forwarded-For`.*

---

## 🧩 Le contexte : qui parle à qui

L'architecture est classique. Les patients et les médecins utilisent deux portails Next.js. Ces portails n'appellent presque jamais l'API depuis le navigateur : ils passent par des **server actions**, c'est-à-dire du code exécuté dans le conteneur Next, qui appelle à son tour l'API FastAPI. Devant chaque application, un frontal nginx (devenu OpenResty en conteneur, en `network_mode: host`, comme raconté dans [l'article sur la bascule](/blog/nginx-vers-openresty-conteneur-sans-reecrire-vhosts)) termine le TLS et fait le `proxy_pass`.

```mermaid
flowchart LR
    V["Navigateur<br/>203.0.113.45"] -->|HTTPS| N1["nginx du portail"]
    N1 -->|"XFF: 203.0.113.45"| P["Conteneur Next.js<br/>172.18.0.x"]
    P -->|"server action"| N2["nginx de l'API"]
    N2 -->|proxy_pass| API["API FastAPI"]
    API --> G["geoip-api<br/>(réseau Docker)"]
```

L'IP du visiteur sert à trois choses dans l'API :

1. la **clé de quota** du rate-limit (bibliothèque `slowapi`) sur les endpoints publics : vérification d'un identifiant patient, connexion par code PIN ou mot de passe, demande de code de connexion, récupération d'identifiant, réinitialisation de mot de passe ;
2. les **traces d'activité** (connexion, déconnexion) ;
3. l'**historique de connexion** que l'utilisateur consulte dans son profil, avec une localisation approximative.

Trois usages, trois bugs.

---

## 🐛 Bug n°1 : tous les visiteurs partageaient le même quota

Le limiter partagé était configuré comme dans la documentation de `slowapi` :

```python
limiter = Limiter(key_func=get_remote_address)
```

`get_remote_address` renvoie `request.client.host`, l'adresse de la connexion TCP. Pour une requête issue d'une server action, cette adresse est celle du **conteneur Next**. Tous les visiteurs d'un portail arrivaient donc sous une seule IP : quelques utilisateurs simultanés suffisaient à déclencher un 429 pour tout le monde. Et à l'inverse, un attaquant n'était jamais isolé : il consommait le quota de tout le monde, pas le sien.

On s'en est rendu compte en ajoutant un masque d'e-mail sur l'endpoint public qui vérifie l'existence d'un identifiant patient. Ce masque n'était acceptable que parce que l'endpoint était limité (10 requêtes par minute, 50 par heure). En relisant le limiter pour s'en assurer, on a vu qu'il ne comptait pas ce qu'on croyait.

### La fausse bonne idée : prendre la première IP de `X-Forwarded-For`

Le code contenait déjà une fonction `get_client_ip`, écrite pour les journaux d'activité :

```python
x_forwarded_for = request.headers.get("x-forwarded-for")
if x_forwarded_for:
    # Take the first IP (original client)
    client_ip = x_forwarded_for.split(",")[0].strip()
```

C'est la lecture qu'on trouve dans beaucoup de tutoriels : « la plus à gauche est le client d'origine ». C'est vrai quand personne ne ment. Mais l'entrée la plus à gauche est **celle que le client a écrite lui-même**. nginx, avec `$proxy_add_x_forwarded_for`, ne remplace pas l'en-tête reçu : il **ajoute** l'IP source à la fin.

```text
curl -H "X-Forwarded-For: 8.8.8.8" https://api.example.com/...

En-tête reçu par l'API : X-Forwarded-For: 8.8.8.8, 203.0.113.45
                                         ^ forgé    ^ ajouté par nginx
```

Brancher le rate-limit sur cette fonction aurait offert à n'importe qui un quota neuf à chaque requête : il suffit de changer la valeur de l'en-tête.

---

## ✅ La solution : lire la chaîne de droite à gauche

La règle qui rend `X-Forwarded-For` utilisable : **seules les entrées ajoutées par nos propres proxys sont fiables**, et elles sont à droite. On part donc de l'IP de la connexion TCP, on remonte la chaîne vers la gauche, et on saute chaque saut qu'on sait être à nous. La première adresse qui n'est pas à nous est le visiteur. Tout ce qui est à sa gauche est ignoré, forgé ou non.

```python
import ipaddress

from fastapi import Request


def resolve_client_ip(request: Request) -> str:
    """IP du client final, en ne faisant confiance qu'à nos propres sauts."""
    chain: list[str] = []
    xff = request.headers.get("x-forwarded-for")
    if xff:
        chain.extend(part.strip() for part in xff.split(","))
    if request.client and request.client.host:
        chain.append(request.client.host)

    candidates = [ip for ip in chain if _is_valid_ip(ip)]
    if not candidates:
        return "unknown"

    for ip in reversed(candidates):
        if not _is_internal_hop(ip):
            return ip

    # Chaîne entièrement interne (développement local) : la plus à gauche est le client.
    return candidates[0]


def _is_internal_hop(ip: str) -> bool:
    """Loopback, plage privée ou lien-local, en IPv4 comme en IPv6, ou IP d'un de nos serveurs."""
    try:
        address = ipaddress.ip_address(ip.split("%")[0])
    except ValueError:
        return False
    return (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or str(address) in trusted_proxy_ips()
    )
```

Deux détails ont compté.

**L'IPv6.** Une ancienne fonction `is_private_ip` découpait l'adresse sur les points et ignorait volontairement l'IPv6. Un `::1` (nginx qui parle à l'API en loopback IPv6) n'aurait pas été reconnu comme interne : nginx serait passé pour le client final, et tous les quotas auraient de nouveau été fusionnés. Le module standard `ipaddress` règle la question en une ligne, pour les deux familles.

**Le cas dégénéré.** En développement, toute la chaîne est privée. Plutôt que de renvoyer `unknown`, on prend la plus à gauche : c'est sans conséquence, puisque rien de public n'est en jeu.

La clé du limiter devient :

```python
from slowapi import Limiter


def client_ip_key(request: Request) -> str:
    """Clé de quota : IP du visiteur, pas celle du dernier proxy."""
    return resolve_client_ip(request)


limiter = Limiter(key_func=client_ip_key)
```

Comme le limiter est partagé, **tous** les endpoints limités en ont bénéficié d'un coup. Plus tard, quand on a ajouté des limites aux routes d'OTP (5 envois par minute et 20 par heure, un peu plus pour la vérification), elles ont hérité de la bonne clé sans rien faire : c'était important, chaque SMS envoyé ayant un coût.

### Côté portail : relayer l'IP, et seulement vers notre API

Le backend ne peut rien résoudre si la server action ne transmet rien. Chaque portail a un petit module serveur qui relaie les en-têtes du visiteur :

```javascript
import 'server-only';
import { headers } from 'next/headers';

export async function clientIpHeaders() {
  try {
    const h = await headers();
    const forwardedFor = h.get('x-forwarded-for') || h.get('x-real-ip');
    const userAgent = h.get('user-agent');
    return {
      ...(forwardedFor && { 'X-Forwarded-For': forwardedFor }),
      ...(userAgent && { 'User-Agent': userAgent }),
    };
  } catch {
    // Hors contexte de requête (build, tâche de fond) : rien à relayer.
    return {};
  }
}
```

On l'a branché **une seule fois**, dans le client HTTP serveur commun (`apiFetch` et ses variantes FormData, Blob et rafraîchissement de jeton). Les dizaines de modules patient et médecin qui passent par ce client en ont hérité sans modification. Seuls quelques `fetch` bruts des parcours d'authentification, justement ceux qui touchent les quotas les plus serrés, ont été patchés à la main.

Deux garde-fous :

- `headers()` lève une exception hors contexte de requête ; un appel sans IP à relayer doit rester valide, d'où le `try/catch`.
- Le relais est **volontairement absent** des appels vers des tiers (API d'objets connectés, service LLM). L'IP d'un patient n'a rien à faire chez eux.

Relayer l'en-tête tel quel, y compris sa partie forgée, n'est pas un problème : le backend le lit de droite à gauche, et la partie gauche ne compte jamais.

### Les tests qui verrouillent le sens de lecture

Treize tests unitaires couvrent la résolution : relais par server action, appel navigateur via nginx, en-tête forgé en appel direct et via nginx, deux visiteurs d'un même portail qui obtiennent des clés distinctes, chaîne entièrement interne, absence d'en-tête, loopback IPv6, visiteur IPv6, en-tête illisible, et clé effectivement branchée sur le limiter. Le plus important est celui-ci :

```python
def test_forged_header_does_not_win(make_request):
    request = make_request(
        xff="8.8.8.8, 203.0.113.45",   # forgé, puis ajouté par nginx
        client_host="127.0.0.1",
    )
    assert resolve_client_ip(request) == "203.0.113.45"


def test_two_visitors_same_portal_get_distinct_keys(make_request):
    a = make_request(xff="203.0.113.45, 172.18.0.5", client_host="127.0.0.1")
    b = make_request(xff="203.0.113.46, 172.18.0.5", client_host="127.0.0.1")
    assert client_ip_key(a) != client_ip_key(b)
```

La documentation du rate-limit montrait encore `get_remote_address` : on l'a corrigée dans la foulée, sinon le premier copier-coller aurait réintroduit le bug.

---

## 🐛 Bug n°2 : la trace de déconnexion croyait l'en-tête forgé

Quelques semaines plus tard, en relisant les traces d'activité, on a trouvé que l'événement « utilisateur déconnecté » prenait encore son IP avec l'ancienne fonction, la lecture par la gauche. Un client pouvait donc inscrire l'IP de son choix dans la trace de sa propre déconnexion.

La gravité était faible : c'est une trace fonctionnelle, elle ne donne aucun accès. Mais une trace d'audit qu'on peut écrire à la place du serveur ne sert plus à grand-chose le jour où on en a besoin. La correction a été d'utiliser `resolve_client_ip`, comme le rate-limit, le contexte de connexion et l'extraction des métadonnées de requête.

La leçon est moins technique qu'organisationnelle : tant que deux fonctions coexistent, l'une sûre et l'autre non, un appelant finit par prendre la mauvaise. **Une seule fonction de résolution d'IP dans tout le code**, et tout le reste l'appelle.

---

## 🐛 Bug n°3 : l'historique affichait l'IP de nos propres serveurs

Le dernier bug est venu d'un utilisateur. Son historique de connexion affichait une connexion depuis **l'autre pays de déploiement**, avec une IP qu'il ne connaissait pas. C'était l'IP publique du serveur.

L'explication tient en une ligne de configuration. Les portails appelaient l'API par son **URL publique**, alors que portail et API tournaient sur la même machine. La requête sortait du conteneur Next, ressortait par l'interface publique, et revenait au nginx de l'API avec l'IP publique du serveur comme adresse source. nginx l'ajoutait à `X-Forwarded-For` :

```text
X-Forwarded-For: 203.0.113.45, 203.0.113.10
                 ^ visiteur    ^ IP publique de notre serveur
```

`resolve_client_ip` remontait la chaîne de droite à gauche, rencontrait `203.0.113.10`, adresse publique donc « externe », et s'arrêtait là. Même effet sur le rate-limit : quota partagé par tous les visiteurs, comme au premier bug. Les deux régions étaient touchées.

```mermaid
sequenceDiagram
    participant V as Visiteur 203.0.113.45
    participant P as Portail Next (serveur A)
    participant N as nginx de l'API (serveur A)
    participant A as API FastAPI
    V->>P: requête (XFF: 203.0.113.45)
    P->>N: appel via URL publique, source 203.0.113.10
    N->>A: XFF: 203.0.113.45, 203.0.113.10
    Note over A: Avant : 203.0.113.10 est publique,<br/>retenue comme visiteur
    Note over A: Après : 203.0.113.10 est dans<br/>TRUSTED_PROXY_IPS, sautée
```

La correction a deux volets, et les deux sont nécessaires.

**1. Le backend connaît les IP publiques de nos serveurs.** Une variable `TRUSTED_PROXY_IPS`, alimentée par Ansible depuis une liste unique (`trusted_proxy_ips` dans `group_vars/all.yml`), ajoute ces adresses aux sauts de confiance :

```python
from functools import cache


@cache
def trusted_proxy_ips() -> frozenset[str]:
    raw = settings.trusted_proxy_ips or ""
    return frozenset(ip.strip() for ip in raw.split(",") if ip.strip())
```

```yaml
# group_vars/all.yml
# IP publiques de nos serveurs : sauts de confiance pour l'IP client du backend.
trusted_proxy_ips: ["203.0.113.10", "203.0.113.20"]
```

Deux tests de plus couvrent le cas : IP du serveur sautée, visiteur retrouvé.

**2. Les portails ne passent plus par Internet pour parler à l'API.** `NEXT_API_URL` pointe désormais sur le nom du conteneur de l'API dans le réseau Docker interne, et une nouvelle variable `API_PUBLIC_URL` sert uniquement à ce qui part vers le navigateur (URL des photos, configuration exposée au client, URL de base de l'onboarding). C'est la vraie correction : moins de sauts, moins de latence, et une IP source privée que la résolution saute naturellement. La liste de confiance reste comme filet, pour le jour où un appel repasse par l'URL publique.

---

## 🌐 Le frontal : ce que nginx doit envoyer

Côté nginx (ou OpenResty), chaque `location` qui fait un `proxy_pass` vers une application envoie les mêmes en-têtes :

```nginx
location / {
    proxy_pass http://127.0.0.1:8000;

    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host  $host;
}
```

`$proxy_add_x_forwarded_for` vaut l'en-tête reçu suivi de `$remote_addr`. C'est ce comportement d'ajout qui rend la lecture par la droite sûre. Une configuration qui ferait `proxy_set_header X-Forwarded-For $http_x_forwarded_for;` transmettrait l'en-tête du client sans y ajouter la vraie source, et tout le raisonnement tomberait.

Avec OpenResty en `network_mode: host`, `$remote_addr` est directement l'IP du visiteur : pas de passerelle Docker à sauter. Un frontal en réseau bridge verrait au contraire l'IP de la passerelle du réseau Docker, ce qui est sans gravité ici (plage privée, sautée), mais fausserait tout ce que nginx fait lui-même avec `$remote_addr`.

### Le rate-limit de nginx doit suivre la même logique

nginx a aussi son propre filet anti-inondation (`limit_req`). Il bute sur le même problème : vu de nginx, toutes les server actions d'un portail ont la même IP. La solution retenue est d'**exempter** le trafic interne et nos serveurs au niveau de nginx, et de laisser le quota par visiteur au backend, qui sait résoudre l'IP :

```nginx
geo $limit_exempt {
    default         0;
    127.0.0.0/8     1;
    10.0.0.0/8      1;
    172.16.0.0/12   1;
    192.168.0.0/16  1;
    203.0.113.10    1;   # nos serveurs
    203.0.113.20    1;
}
map $limit_exempt $limit_key {
    0 $binary_remote_addr;
    1 "";                  # clé vide : la requête n'est pas comptée
}
limit_req_zone $limit_key zone=api_limit:10m rate=20r/s;
limit_req_status 429;
```

Une clé vide est la façon documentée de dire à `limit_req` de ne pas compter une requête.

### Avec un CDN devant : `real_ip`, pas un en-tête de plus

Si un CDN comme Cloudflare est placé devant nginx, `$remote_addr` devient l'IP d'un nœud du CDN, et la vraie IP arrive dans `CF-Connecting-IP`. Il ne faut pas faire lire cet en-tête par l'application : n'importe qui peut l'envoyer en appelant directement l'origine. La bonne place est le module `real_ip` de nginx, qui ne croit l'en-tête **que** s'il vient d'une plage déclarée :

```nginx
# Plages publiées par Cloudflare (https://www.cloudflare.com/ips/), à tenir à jour
set_real_ip_from 173.245.48.0/20;
set_real_ip_from 103.21.244.0/22;
# ... toutes les plages IPv4 et IPv6 de la liste
real_ip_header CF-Connecting-IP;
```

Après ça, `$remote_addr` redevient l'IP du visiteur pour tout le reste de la configuration (journaux, `limit_req`, CrowdSec) et pour `$proxy_add_x_forwarded_for`. L'application n'a rien à changer. Deux précautions vont avec : n'accepter le trafic de l'origine que depuis les plages du CDN (pare-feu), et automatiser la mise à jour de la liste.

---

## 📍 Géolocalisation : auto-hébergée, en cache, hors du chemin critique

L'historique de connexion affiche une ville et un pays. Au départ, chaque connexion appelait un service de géolocalisation en ligne, de façon **synchrone**, avant de répondre au client.

**Première étape : sortir l'appel du chemin de connexion.** La journalisation de la connexion (géolocalisation comprise) est passée dans les `BackgroundTasks` de FastAPI. La réponse de connexion part avant l'appel au service et avant l'écriture de la trace ; le gain annoncé dans la revue était de l'ordre de 100 à 300 ms.

```python
@router.post("/login")
async def patient_login(payload: LoginIn, request: Request, background_tasks: BackgroundTasks):
    user = await authenticate(payload)
    context = build_login_context(request)          # IP résolue + User-Agent
    background_tasks.add_task(log_successful_login, user.id, context)
    return issue_tokens(user)
```

**Deuxième étape : un cache par IP.** Chaque recherche est mise en cache dans une base CouchDB dédiée, avec l'IP comme `_id` et une durée de vie configurable (24 h par défaut, 0 pour désactiver). Le nombre d'appels au service dépend alors du nombre d'IP distinctes, plus du nombre de connexions. Si le service est injoignable et qu'une entrée périmée existe, on la sert plutôt que de laisser la localisation vide. Les fonctions de lecture et d'écriture du cache n'émettent jamais d'exception : si la base est indisponible, on retombe sur un appel direct.

```python
def enrich(self, ip: str) -> dict:
    fresh, cached_doc = self._read_cache(ip)       # ne lève jamais
    if fresh is not None:
        return fresh
    geo = self._lookup(ip)                         # dict vide si échec
    if geo:
        self._write_cache(ip, geo, cached_doc)     # ne lève jamais
        return geo
    return (cached_doc or {}).get("geo", {})       # entrée périmée en secours
```

Le cache vivait d'abord dans la base des réglages. On l'a vite déplacé dans une base à part : les réglages sont de la configuration statique, les entrées de géolocalisation sont nombreuses, éphémères et pourraient servir à d'autres usages.

**Troisième étape : ne plus envoyer l'IP des patients à un tiers.** La géolocalisation a finalement été confiée à un conteneur auto-hébergé, [`geoip-api`](https://github.com/observabilitystack/geoip-api), qui embarque la base MaxMind GeoLite2 et dont l'image est reconstruite chaque semaine. Le backend l'interroge par le réseau Docker (`GET http://geoip-api:8080/<ip>`), avec un délai de 2 secondes ; un 404 (IP privée ou absente de la base) ou un service injoignable donnent une localisation vide, sans effet sur la connexion. Le format de sortie est le même que celui de l'ancien fournisseur, et le même cache est devant.

```yaml
services:
  geoip-api:
    image: ghcr.io/observabilitystack/geoip-api:latest
    container_name: geoip-api
    ports:
      - "127.0.0.1:8099:8080"   # jamais 0.0.0.0 : un port publié par Docker contourne ufw
    networks: [backend_network]
    restart: unless-stopped
    deploy:
      resources:
        limits: { cpus: "1.0", memory: 512M }
networks:
  backend_network:
    external: true
```

Deux erreurs de mise en service, à éviter :

- Le conteneur n'était d'abord rattaché qu'au réseau des services centraux. Les backends, sur un autre réseau, ne résolvaient pas son nom : géolocalisation silencieusement vide. Le rôle Ansible le rattache désormais aussi au réseau des applications, en le créant seulement s'il est absent (un réseau existant, avec son sous-réseau fixe et ses conteneurs, ne doit jamais être modifié par ce rôle).
- Le port publié ne l'est que sur `127.0.0.1`, pour un vhost de supervision restreint aux adresses internes et à nos serveurs (403 sinon). Un service de géolocalisation ouvert est un service qu'on paie en CPU pour les autres.

Les server actions relaient enfin le `User-Agent` du navigateur : avant, l'historique affichait `node` comme détail technique de chaque connexion. Le nom du pays est calculé dans le portail à partir du code ISO, avec `Intl.DisplayNames`, dans la langue de l'utilisateur.

---

## ⚠️ Ce que ça ne règle pas

- **Un saut de confiance est une hypothèse sur le réseau.** Tout ce qu'on déclare « interne » peut écrire dans `X-Forwarded-For` à notre place. En règle générale, plus la liste est étroite, mieux c'est : les sous-réseaux précis des frontaux et des portails plutôt que des plages entières, et une API joignable uniquement par ses frontaux et le réseau des applications.
- **La liste des serveurs de confiance est une donnée à maintenir.** Un nouveau serveur oublié dans la liste refait apparaître le bug n°3. La liste unique dans l'inventaire Ansible, poussée à la fois au backend et à nginx, limite le risque sans le supprimer.
- **Une IP n'est pas une personne.** Derrière un CGNAT d'opérateur mobile ou le réseau d'un hôpital, des dizaines d'utilisateurs légitimes partagent une adresse. Le rate-limit par IP reste un filet ; pour les parcours sensibles, il se double d'une limite par compte ou par identifiant.
- **La géolocalisation GeoLite2 est approximative.** Ville souvent fausse, pays généralement juste. C'est une indication pour l'utilisateur qui relit son historique, pas une preuve.
- **L'historique passé n'est pas corrigé.** Les connexions enregistrées avant chaque correction gardent l'IP du conteneur ou du serveur.

---

## ✅ À retenir

- [ ] `X-Forwarded-For` se lit **de droite à gauche**, en sautant uniquement les sauts qu'on contrôle. La première IP qui n'est pas à nous est le visiteur.
- [ ] Jamais `split(",")[0]` pour une décision de sécurité ou une trace d'audit : c'est la valeur choisie par le client.
- [ ] **Une seule** fonction de résolution d'IP dans le code, utilisée par le rate-limit, les traces et l'historique.
- [ ] La clé du rate-limit ne doit pas être `request.client.host` dès qu'un proxy ou un serveur applicatif (server actions, BFF) se trouve entre le navigateur et l'API.
- [ ] Les appels serveur à serveur passent par le réseau interne, pas par l'URL publique ; les IP publiques de vos serveurs sont dans la liste de confiance quand même.
- [ ] nginx utilise `$proxy_add_x_forwarded_for` ; derrière un CDN, `real_ip_header` + `set_real_ip_from`, jamais l'en-tête du CDN lu directement par l'application.
- [ ] L'IP d'un patient n'est relayée qu'à notre propre API ; la géolocalisation est auto-hébergée, en cache, et hors du chemin de connexion.
- [ ] Des tests unitaires figent le sens de lecture : en-tête forgé, IPv6 loopback, deux visiteurs d'un même portail.
