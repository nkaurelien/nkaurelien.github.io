---
id: sms-otp-production-smpp-couts-repli-whatsapp
status: published
title: "SMS OTP en production : SMPP, un seul bind par compte, et le SMS en dernier recours"
date: 2026-12-02
categories: [Backend, Architecture, Télésanté, Python]
tags: sms, smpp, otp, ovh, redis, whatsapp, webotp, notifications, finops, python
excerpt: "Envoyer un code par SMS paraît trivial jusqu'à la mise en production : session SMPP qui ne lit pas ses accusés, « Bind Failed » en boucle, compte qui n'accepte qu'une connexion à la fois, factures qui montent. Retour d'expérience sur un fournisseur SMPP, des quotas partagés, un SMS réservé au repli et une passerelle unique qui détient la connexion."
lang: fr
---

# SMS OTP en production : SMPP, un seul bind par compte, et le SMS en dernier recours

*Sur une plateforme de télésanté, les codes de connexion partaient par WhatsApp et par e-mail. Ajouter le SMS devait prendre quelques jours. Il a fallu plusieurs semaines, et la moitié des problèmes n'étaient pas dans le code d'envoi.*

---

## 🧩 Le contexte

La plateforme est déployée dans **deux pays**, avec pour chacun un environnement de développement, une recette et une production. Les patients se connectent avec un code à usage unique (OTP) envoyé sur WhatsApp ou par e-mail. Les notifications (rendez-vous créé, annulé, rappel) passent par un orchestrateur multicanal : in-app, e-mail, WhatsApp, avec des préférences par catégorie et par canal.

Le SMS manquait pour deux publics : les patients sans WhatsApp, et les rappels urgents quand rien d'autre n'a été livré. Le cahier des charges tenait en trois lignes :

- un fournisseur européen, ici **OVHcloud** ;
- le SMS ne doit jamais devenir le canal par défaut : il coûte à chaque message, contrairement à WhatsApp et à l'e-mail ;
- tout doit pouvoir être coupé par un drapeau (`FEATURE_SMS_ENABLED`), désactivé par défaut.

---

## 📡 SMPP ou API HTTP : le compte décide pour vous

OVH propose deux interfaces : une **API HTTP signée** (`POST /sms/{service}/jobs`) et un accès **SMPP**, le protocole des opérateurs, en connexion TCP/TLS persistante. Nous avions codé les deux, avec l'API HTTP comme solution simple. Premier appel réel :

```text
403 Only SMPP endpoint allowed for this account
```

Le type de compte impose le protocole. L'API HTTP est restée dans le code comme fournisseur de secours, mais **SMPP est devenu le fournisseur par défaut**. Ce n'est pas un détail : HTTP est sans état, SMPP est une session longue qu'il faut ouvrir (`bind`), maintenir, et fermer proprement.

Trois autres surprises de la première semaine, avant même d'écrire du code métier :

- **Sans expéditeur validé, le message disparaît.** OVH accepte le `submit_sm`, répond « OK »… puis écarte le SMS. L'expéditeur alphanumérique passe par une modération qui prend plusieurs jours.
- **Les IP sortantes doivent être déclarées** chez le fournisseur. Une IP non autorisée se traduit par une connexion fermée sans réponse au bind, pas par un message d'erreur lisible.
- **Le fournisseur ajoute des TLV propriétaires** (paramètres optionnels, ici `0x1401`) aux réponses. La bibliothèque Python `smpplib` levait `UnknownCommandError` dessus ; il a fallu l'option `allow_unknown_opt_params=True`.

---

## 🧭 Un routeur par indicatif, avec bascule

Le code métier ne parle jamais à un fournisseur. Il appelle un `RoutedSMSService` qui choisit une **chaîne de fournisseurs selon l'indicatif E.164** du destinataire, et passe au suivant en cas d'échec. La configuration tient dans une variable :

```bash
# Indicatif le plus long d'abord ; "default" est toujours présent
SMS_ROUTES="+2NN:fournisseur_local,ovh_smpp;default:ovh_smpp"
```

```python
def parse_sms_routes(raw: str, default_provider: str) -> list[tuple[str, list[str]]]:
    routes: dict[str, list[str]] = {}
    for chunk in (raw or "").split(";"):
        prefix, _, providers = chunk.partition(":")
        names = [p.strip() for p in providers.split(",") if p.strip()]
        if prefix.strip() and names:
            routes[prefix.strip()] = names
    routes.setdefault("default", [default_provider])
    prefixes = sorted((p for p in routes if p != "default"), key=len, reverse=True)
    return [(p, routes[p]) for p in prefixes] + [("default", routes["default"])]
```

Trois règles se sont imposées à l'usage :

1. **Chaque fournisseur déclare les destinations qu'il accepte.** Un fournisseur local d'un des deux pays ne sert que son indicatif ; le routeur l'écarte pour tout autre numéro au lieu de laisser l'appel échouer.
2. **Pas de bascule quand l'échec ne dépend pas du fournisseur.** Drapeau coupé ou numéro invalide : essayer le fournisseur suivant ne changerait rien.
3. **Chaque envoi est tracé** (`sms.sent` / `sms.failed`) avec le fournisseur, son identifiant de message, l'indicatif, le **numéro masqué** (quatre derniers chiffres) et la liste des fournisseurs essayés. Jamais le contenu : c'est un code de connexion ou une information de santé.

---

## 🔌 La session SMPP : un fil, une socket, des accusés

La première version ouvrait une session `bind_transmitter` par processus, en émission seule. Elle envoyait correctement. Puis le fournisseur a désactivé la demande d'accusés de réception sur le compte : **nous n'avions jamais lu un seul accusé**. En SMPP, les accusés arrivent sous forme de `deliver_sm` que le serveur pousse au client ; un client en émission seule ne peut pas les recevoir.

La version suivante passe en `bind_transceiver` (émission et réception sur la même session), avec une contrainte qui structure tout le reste : **lire et écrire en même temps sur une socket TLS depuis deux fils n'est pas sûr**. Toutes les entrées-sorties passent donc par un seul fil, qui boucle sur trois tâches :

```python
def _serve(self, client) -> None:
    last_activity = time.monotonic()
    while not self._stop.is_set():
        # 1. Envois en attente, déposés par les autres fils dans une file
        while True:
            try:
                params, waiter = self._outbox.get_nowait()
            except queue.Empty:
                break
            pdu = client.send_message(**params)
            self._pending[pdu.sequence] = waiter
            last_activity = time.monotonic()
        # 2. PDU reçus : réponses d'envoi, accusés (deliver_sm → deliver_sm_resp)
        if client.has_data(self._POLL_SECONDS):
            client.read_once(auto_send_enquire_link=False)
            last_activity = time.monotonic()
        # 3. Maintien de session sur inactivité
        elif time.monotonic() - last_activity > self._config.ovh_smpp_enquire_link_seconds:
            client.send_pdu(smpplib.smpp.make_pdu("enquire_link", client=client))
            last_activity = time.monotonic()
```

Les appelants déposent leur `submit_sm` dans une file et attendent la réponse associée à leur numéro de séquence. Les accusés deviennent des événements `sms.delivered` / `sms.undelivered`. Un `enquire_link` part après 30 secondes d'inactivité. La session démarre avec l'API (pour récupérer les accusés en attente) et se ferme par un `unbind` à l'arrêt.

Un détail qui a coûté du temps : `select()` sur une socket TLS ne voit pas les octets **déjà déchiffrés** et mis en tampon par la couche SSL. Il faut tester `socket.pending()` avant d'attendre, sinon un PDU reste bloqué jusqu'au prochain paquet réseau.

---

## 💥 « Bind Failed » 0x0D et l'unbind de 2 h du matin

Une fois en développement, les journaux ont montré deux défauts.

**Le bind refusé en boucle.** En quatre jours, près de 2 900 `smpp_bind_failed` sur un des deux sites du fournisseur (`gra.smpp.ovh`), statut `0x0D` « Bind Failed ». Le code traitait ce statut comme des identifiants refusés et abandonnait, sans essayer l'autre site (`sbg`). Or les statuts SMPP ne se valent pas :

| Statut | Sens | Conduite |
|---|---|---|
| `0x0D` Bind Failed | générique (sessions déjà ouvertes, site saturé…) | essayer le site suivant |
| `0x0E` Invalid Password | identifiants refusés | arrêter : un autre site dira la même chose |
| `0x0F` Invalid System ID | identifiants refusés | arrêter |
| connexion fermée sans réponse | souvent une IP non autorisée | site suivant, puis erreur explicite |

```python
except smpplib.exceptions.PDUError as exc:
    status = exc.args[1] if len(exc.args) > 1 else None
    errors.append(f"{host}: bind refusé ({exc.args[0]})")
    self._close(client)
    if status in (0x0E, 0x0F):   # identifiants : inutile d'insister
        raise SmppError("; ".join(errors), status) from exc
    # 0x0D et le reste : site suivant
```

**L'unbind quotidien.** Chaque nuit vers 2 h, le fournisseur demande la fin de la session (`unbind`). `smpplib` journalisait la demande sans y répondre. Le serveur renvoyait alors des rafales de `generic_nack`, puis coupait. La correction : répondre `unbind_resp` **avec le même numéro de séquence**, puis se reconnecter proprement.

```python
def read_pdu(self):
    pdu = super().read_pdu()
    if pdu.command == "unbind":
        resp = smpplib.smpp.make_pdu("unbind_resp", client=self)
        resp.sequence = pdu.sequence
        self.send_pdu(resp)
        raise UnbindReceived()   # la boucle se reconnecte
    return pdu
```

Le vrai sens du `0x0D` n'est apparu que plus tard, en activant le SMS en recette : **le compte SMPP n'accepte qu'un bind actif à la fois**, tous environnements et pays confondus. Dès qu'un environnement tient la session, les autres sont refusés. Le basculement de site masquait le problème en développement (deux sites, deux environnements) ; il ne pouvait pas le résoudre pour quatre backends ou plus.

---

## 💶 Les coûts : le SMS en repli, jamais en premier

Le SMS est le seul canal facturé au message. Le principe retenu : **le SMS n'est jamais un canal principal**.

- **Repli seulement.** Pour les rendez-vous (créé, annulé, rappel), le SMS ne part que si aucun canal externe principal n'a été livré. En corrigeant cette logique, nous avons trouvé un bug ancien : quand *aucun* canal principal n'était activé pour le destinataire, le repli ne partait jamais. Effet de bord bienvenu : les invitations envoient désormais l'e-mail de repli aux personnes sans WhatsApp.
- **Réservé à trois catégories** : rappel de rendez-vous, alerte santé, sécurité du compte. Pour les autres, le SMS est retiré de la matrice des préférences (la cellule affiche « — ») et de l'envoi.
- **Un message, un SMS.** Les dates localisées contiennent des espaces insécables (U+202F, U+00A0) et, en arabe, des marques de sens d'écriture. Un seul de ces caractères fait basculer le message de GSM-7 (160 caractères par segment) en UCS-2 (70 caractères) : le même texte coûte deux SMS. Une normalisation avant tout envoi suffit :

```python
_SMS_BODY_TRANSLATION = {0x202F: " ", 0x00A0: " ", 0x2007: " ",
                         0x200E: None, 0x200F: None, 0x061C: None}

def normalize_sms_body(text: str) -> str:
    """Retire les caractères invisibles qui forcent l'UCS-2 ou allongent le SMS."""
    return (text or "").translate(_SMS_BODY_TRANSLATION)
```

### Quotas partagés sur Redis

Les quotas OTP par SMS (3 par numéro et par heure, 10 par IP et par heure) vivaient d'abord en mémoire du processus : chaque worker avait son propre compteur, remis à zéro à chaque redéploiement. Avec N workers, le quota réel pouvait atteindre N fois le quota écrit. Ils sont passés sur Redis, avec une fenêtre glissante (`limits`), et un repli en mémoire avec avertissement si Redis ne répond pas :

```python
def _call(method: str, item: RateLimitItem, *identifiers: str) -> bool:
    limiter = get_sms_limiter()          # Redis si joignable au démarrage, sinon mémoire
    try:
        return getattr(limiter, method)(item, *identifiers)
    except Exception as exc:
        # Redis tombé après le démarrage : compteur local pour cet appel, jamais d'exception
        log.warning("Quota SMS : Redis indisponible, repli mémoire (%s)", type(exc).__name__)
        return getattr(_memory_limiter, method)(item, *identifiers)
```

S'y ajoute un **plafond de SMS de notification par destinataire** (`SMS_NOTIFICATIONS_PER_RECIPIENT_PER_DAY`, 3 par défaut, sur 24 h glissantes). Au-delà, l'envoi est refusé, tracé, et l'orchestrateur passe au repli suivant. Seul un envoi réussi consomme une unité.

### Un tableau de bord avant la facture

Une page d'administration lit les journaux `sms.sent` / `sms.failed` : envois et échecs par jour, par fournisseur et par pays, sur 7 ou 30 jours, **coût estimé** à partir d'une grille par indicatif (`SMS_COST_PER_COUNTRY`, déployée par Ansible), OTP basculés sur WhatsApp et leur motif, et crédits restants chez les fournisseurs qui exposent leur solde. Une alerte « crédit bas » part au plus une fois par jour. Le nombre de SMS facturés est compté sur le texte normalisé, pas sur le nombre d'appels.

---

## 📱 Le choix du canal OTP

Pour la connexion par code, l'ordre de préférence est explicite : **WhatsApp recommandé et présélectionné, SMS en dernier recours** (« si vous n'avez pas WhatsApp »), e-mail en secours. L'option SMS n'apparaît que si le drapeau est actif.

```mermaid
flowchart TD
    D["Demande de code<br/>canal choisi : SMS"] --> F{"Drapeau SMS actif ?"}
    F -->|"non"| W["WhatsApp"]
    F -->|"oui"| R{"Fournisseur pour<br/>cet indicatif ?"}
    R -->|"non"| W
    R -->|"oui"| Q{"Quota numéro / IP<br/>disponible ?"}
    Q -->|"non"| W
    Q -->|"oui"| S["Envoi SMS"]
    S -->|"échec"| W
    W -->|"échec"| E["E-mail"]
```

Aucune de ces bascules ne renvoie d'erreur bloquante : la réponse de l'API indique le canal réellement utilisé et un `fallback_reason`, tracés dans l'audit (canal demandé, canal réel, motif). Le code lui-même n'est plus jamais écrit en clair dans les journaux.

Deux retours de test ont modifié l'écran :

- **Changer de canal sans attendre.** Un utilisateur qui n'avait pas reçu le WhatsApp restait bloqué une minute par le délai de renvoi avant de pouvoir demander un SMS. Le délai ne bloque plus que **le même canal** ; changer de canal invalide l'ancien code et en envoie un nouveau. Les quotas SMS, eux, restent inchangés.
- **Un canal à la fois.** L'option « WhatsApp et e-mail » a été retirée : l'utilisateur choisit un canal ; le mode « tous canaux » ne reste côté serveur que pour un compte qui n'a qu'un seul contact.

### WebOTP : le code se saisit seul

Le SMS porte une dernière ligne au format **WebOTP** : `@hôte #code`. Sur Android, Chrome propose de remplir le champ automatiquement ; sur iOS, `autocomplete="one-time-code"` produit le même effet depuis le clavier.

```python
def build_otp_sms_body(code: str, expiry_minutes: int, host: str | None = None) -> str:
    body = f"Votre code : {code}. Valable {expiry_minutes} min, ne le communiquez à personne."
    return f"{body}\n\n@{host} #{code}" if host else body
```

L'hôte vient d'un en-tête relayé par le portail (ou de l'`Origin`) et **doit figurer dans la liste blanche CORS** : sinon, n'importe quel appelant pourrait faire signer un SMS au nom d'un domaine qu'il contrôle. Le texte tient en un seul SMS GSM-7.

---

## 🛰️ Une passerelle unique pour l'unique connexion

Restait le problème de fond : un seul bind par compte, et au moins six environnements qui veulent envoyer. Le même patron existait déjà dans le projet (planificateur → worker, WebSocket → passerelle) : **un processus dédié détient la ressource, les autres empilent**.

```mermaid
sequenceDiagram
    participant A as Backend émetteur<br/>(autre env. ou pays)
    participant G as Passerelle centrale<br/>(entrée HTTP)
    participant Q as File Redis
    participant C as Consommateur<br/>(seul bind SMPP)
    participant O as Fournisseur SMPP
    A->>G: POST /v1/sms (jeton, id, priorité)
    G->>Q: LPUSH, ou RPUSH si OTP
    G-->>A: 202 queued
    C->>Q: BRPOPLPUSH vers liste de traitement
    C->>O: submit_sm
    O-->>C: submit_sm_resp (id fournisseur)
    O-->>C: deliver_sm (accusé)
    C->>Q: LREM de la liste de traitement
```

- **Producteurs.** Quand `FEATURE_SMS_QUEUE_ENABLED` est actif, `send_sms` ne se connecte plus : il dépose le SMS dans Redis (même serveur) ou le poste en HTTP à la passerelle centrale (autre serveur), et renvoie `status="queued"`. L'API **ne binde plus**. Les environnements émetteurs n'ont même plus besoin des identifiants du fournisseur.
- **Consommateur.** Un seul conteneur détient la session SMPP et les accusés. Fiabilité *at-least-once* : chaque message passe dans une liste de traitement, les éléments restés là après un crash sont remis en file au démarrage, les erreurs transitoires sont retentées, et le message est abandonné après `SMS_QUEUE_MAX_ATTEMPTS` (3).
- **Entrée HTTP.** `202` signifie « accepté en file », pas « remis ». `401` jeton refusé, `422` requête invalide, `503` file indisponible ; réseau, `429` et `5xx` sont des échecs transitoires que l'orchestrateur réessaie. Le port n'écoute qu'en boucle locale, publié par le reverse proxy du seul serveur central, et filtré sur les IP sortantes des serveurs émetteurs. Les environnements hébergés sur le même serveur passent par un réseau Docker interne, sans sortir sur Internet ; le jeton reste vérifié.

### Les OTP passent devant

Un code de connexion qui arrive après dix rappels de rendez-vous est un code expiré. Plutôt qu'une seconde file, nous utilisons les deux bouts de la même liste : le consommateur lit par la droite, un SMS normal entre par la gauche (FIFO), un OTP entre **par la droite** et part au tour suivant.

```python
_sms_priority: ContextVar[bool] = ContextVar("sms_priority", default=False)

@contextmanager
def sms_priority():
    token = _sms_priority.set(True)
    try:
        yield
    finally:
        _sms_priority.reset(token)

# Côté producteur
(client.rpush if priority else client.lpush)(config.sms_queue_key, payload)

# Côté OTP : aucune signature de send_sms ne change
with sms_priority():
    result = await sms_service.send_sms(e164, build_otp_sms_body(code, expiry, host))
```

La `ContextVar` suit les `await` et `asyncio.to_thread`, et le marqueur traverse l'appel HTTP (`"priority": true`). Une seule liste, donc une seule garantie *at-least-once* à maintenir.

### Suivre un SMS de bout en bout

L'identifiant du job est choisi par l'émetteur et traverse toute la chaîne : `queue:<id>` côté émetteur dans `sms.sent`, `job_id` dans l'audit de la passerelle (`sms.submitted` / `sms.dropped`, avec l'environnement d'origine, la priorité, le nombre d'essais et l'attente en file), puis l'identifiant du fournisseur, puis l'accusé. Numéro masqué, jamais le contenu, jamais le jeton.

### Le piège du délai Redis

En production, la boucle du consommateur journalisait `Timeout reading from socket` en continu. Le consommateur attend un message avec `BRPOPLPUSH` pendant 5 secondes ; le délai de lecture du client Redis était plus court. Chaque attente sans SMS se terminait en erreur et recréait la connexion. Règle simple : **le délai de lecture de la socket doit dépasser l'attente bloquante** (ici, attente + 5 s).

---

## 🚫 Ce que ça ne règle pas

- **Le compte reste unique.** La passerelle supprime les conflits de bind, mais elle devient un point de passage obligé pour tous les environnements et les deux pays. Si elle tombe, les SMS s'accumulent en file (ou échouent côté émetteur, puis repli WhatsApp/e-mail). Des comptes SMPP par environnement, ou un fournisseur local par pays via `SMS_ROUTES`, restent des alternatives.
- **L'IaC peut rallumer ce que vous avez éteint.** Un déploiement de production lancé depuis un poste qui avait les identifiants a réécrit `FEATURE_SMS_ENABLED=true` par-dessus un `false` posé à la main. Le code respectait le drapeau ; c'est Ansible qui le rallumait. Le drapeau de production dépend maintenant d'une variable explicite (`sms_prod_enabled`, fausse par défaut), et le déploiement **s'arrête** si on l'active sans identifiants SMPP sur le serveur.
- **Nous avons activé, puis recoupé.** Les préalables de production (IP autorisées, expéditeur actif, identifiants identiques) étaient au vert, sauf un : le bind depuis la production, refusé parce que la recette tenait la session. Proposer « recevoir par SMS » sur le portail alors que l'envoi échoue est pire que ne pas le proposer. Le SMS a été coupé en production jusqu'à la mise en place de la passerelle.
- **`202` n'est pas une livraison.** Seul l'accusé `DELIVRD` dit que le SMS est arrivé, et il arrive dans l'audit de l'environnement central, pas dans celui de l'émetteur.
- **Le SMS reste un canal faible pour l'authentification** (SIM swapping, interception). Ici il ne sert qu'en repli, avec quotas ; pour un compte à privilèges, il ne remplace pas une application TOTP ou une clé d'accès.

---

## ✅ À retenir

1. **Vérifiez le type de compte avant de coder** : protocole autorisé (HTTP ou SMPP), nombre de sessions simultanées, IP à déclarer, expéditeur validé.
2. **Un client SMPP en émission seule ne lit aucun accusé.** Passez en *transceiver*, et faites toutes les E/S de la socket depuis un seul fil.
3. **Distinguez les statuts de bind** : `0x0D` → site suivant, `0x0E` / `0x0F` → arrêt. Répondez à l'`unbind` du serveur avec le même numéro de séquence.
4. **Un compte, un détenteur de session.** Si plusieurs environnements partagent le compte, un seul processus binde ; les autres empilent.
5. **Le SMS en repli, sur des catégories listées**, avec un plafond par destinataire et des quotas OTP partagés sur Redis, pas en mémoire.
6. **Normalisez le texte** (espaces insécables, marques de sens) : un caractère invisible double la facture.
7. **WhatsApp recommandé, SMS en dernier recours**, changement de canal sans délai, WebOTP avec un hôte en liste blanche.
8. **Un drapeau ne protège que si l'IaC le respecte** : valeur explicite par environnement, et un déploiement qui refuse d'activer sans prérequis.
9. **Mesurez avant la facture** : volumes, échecs, coût estimé par pays, crédits restants, bascules.

Pour la partie temps réel de la même plateforme, voir [le temps réel full stack avec Soketi](/blog/temps-reel-full-stack-soketi-fastapi-nextjs-laravel-echo) ; pour un autre service dont l'hébergement cache un coût, [les relais TURN pour la visio](/blog/relais-turn-webrtc-coturn-cloudflare-couts).
