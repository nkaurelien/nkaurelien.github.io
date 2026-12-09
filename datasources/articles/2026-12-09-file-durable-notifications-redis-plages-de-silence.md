---
id: file-durable-notifications-redis-plages-de-silence
status: published
title: "Ne plus perdre de notifications : une file Redis durable, des nouveaux essais et des plages de silence"
date: 2026-12-09
categories: [Architecture, Backend, Python, Production]
tags: notifications, redis, file-de-messages, idempotence, retry, dead-letter-queue, rate-limiting, quiet-hours, web-push, loki, grafana, fastapi
excerpt: "Envoyer un e-mail ou un WhatsApp depuis la requête HTTP qui le déclenche marche jusqu'au premier redémarrage pendant un nouvel essai. Voici comment nous avons sorti les envois dans une file Redis durable : enveloppe JSON indépendante du langage, livraison au moins une fois rendue idempotente, nouveaux essais sans bloquer la file, repli entre canaux, file des abandons, priorité, plafond de débit, plages de silence par fuseau horaire, et une supervision Grafana sans écrire une ligne de Prometheus. Avec le bug de double envoi qu'on n'avait pas vu venir."
lang: fr
---

# Ne plus perdre de notifications : une file Redis durable, des nouveaux essais et des plages de silence

*Une notification perdue ne fait pas de bruit. Personne ne reçoit d'erreur, personne n'ouvre de ticket. Sur une plateforme de santé, on ne s'en aperçoit que lorsqu'un patient, faute de rappel, ne vient pas à son rendez-vous.*

---

## 🧩 Le contexte : un orchestrateur qui envoie tout seul

Sur cette plateforme (dossier patient, rendez-vous, ordonnances, téléconsultation), tout passe par un orchestrateur de notifications unique. Le code métier appelle `notify(...)` avec un type de notification (rappel de rendez-vous, ordonnance disponible, invitation, alerte de sécurité…) et une liste de destinataires. L'orchestrateur fait le reste :

- **déduplication** (une clé Redis `SET NX EX` par événement source, pour qu'un double clic ne produise pas deux e-mails) ;
- **préférences** par catégorie et par canal, avec des couples obligatoires qu'un utilisateur ne peut pas couper (sécurité du compte, alertes de santé) ;
- **in-app** : enregistrement en base, puis diffusion temps réel par WebSocket et Web Push ;
- **canaux externes** : e-mail, WhatsApp, SMS, avec une sémantique de repli (on tente les canaux principaux ; si aucun n'a abouti, on passe aux canaux de secours, un par un, jusqu'au premier qui livre) ;
- **audit** de chaque tentative, sans contenu.

Les canaux externes partaient **directement depuis le processus API**, avec trois essais en mémoire (backoff exponentiel par une bibliothèque de retry). Ça marche. Jusqu'au jour où :

- le conteneur redémarre pendant le deuxième essai d'un e-mail : l'e-mail n'existe plus nulle part ;
- le fournisseur WhatsApp renvoie des 503 pendant vingt minutes : trois essais en quelques secondes ne couvrent pas vingt minutes ;
- une campagne de rappels envoie 4 000 messages d'un coup : le fournisseur commence à répondre 429 ;
- un utilisateur demande à ne pas recevoir de SMS la nuit. Où mettre ce délai de huit heures ? Pas dans une requête HTTP.

Il fallait une file. Pas pour faire joli sur un schéma, mais parce que trois propriétés manquaient : **survivre au redémarrage**, **attendre longtemps sans bloquer**, **différer à une heure précise**.

---

## 🧭 Le choix : Redis, pas Kafka

Les schémas de référence d'un service de notifications montrent souvent Kafka en entrée, un routeur, un moteur de templates et une stratégie d'envoi par fournisseur. C'est juste à grande échelle. Notre volume se compte en milliers de messages par jour, pas en millions par heure, et la plateforme fait déjà tourner :

- **Redis**, pour la déduplication, les quotas, et déjà une petite file dédiée aux SMS (l'opérateur n'accepte qu'une connexion à la fois, donc un seul processus envoie et les autres déposent) ;
- **un worker** par environnement : un processus séparé de l'API, qui exécute déjà les tâches planifiées.

Les besoins réels (durabilité, délais, priorité, reprise après plantage) se couvrent avec trois structures Redis : une **liste** (la file), une **liste par consommateur** (les messages en cours), un **ensemble trié** (les échéances). Pas de nouveau composant à exploiter, sauvegarder et superviser.

Le point qui compte n'est pas Redis, c'est le **contrat** : le message déposé dans la file est un JSON autonome, versionné, que n'importe quel consommateur peut traiter, dans n'importe quel langage. Si demain le consommateur Python est remplacé par un service Node.js sur une autre file, le producteur ne change pas.

```mermaid
flowchart LR
    M["Code métier"] -->|"notify()"| O["Orchestrateur (API)"]
    O -->|"dédup, préférences"| O
    O -->|"in-app"| RT["Base + WebSocket<br/>+ Web Push"]
    O -->|"canal non confié à la file"| D["Envoi direct<br/>(historique)"]
    O -->|"canal confié à la file :<br/>message rendu + enveloppe"| Q[("Redis<br/>file par environnement")]
    Q --> C["Consommateur<br/>(worker)"]
    C --> E["E-mail"]
    C --> W["WhatsApp"]
    C --> S["SMS"]
    C -->|"échéance"| Z[("Ensemble trié<br/>différés")]
    Z -->|"promotion"| Q
    C -->|"abandon"| DLQ[("File des abandons<br/>par canal")]
```

---

## ✉️ Rendre avant de déposer : l'enveloppe v1

Première décision structurante : **qui rend le message ?** Le rendu (choix du template, langue du destinataire, variables, pièce jointe) a besoin du modèle de données : le destinataire, sa langue préférée, le rendez-vous, le médecin. Le consommateur, lui, ne devrait avoir besoin de rien d'autre que du message.

Chaque driver de canal (le code qui parle à un fournisseur : service d'e-mail, API WhatsApp, opérateur SMS) a donc été coupé en deux :

```python
class EmailChannel:
    def render(self, notification, recipient) -> dict:
        """Tout ce qui dépend du domaine : JSON pur, sérialisable."""
        return {
            "to": recipient.email,
            "subject": ...,
            "template_id": ...,
            "template_data": {...},
            "attachment": {"name": "ordonnance.pdf", "data_b64": "..."} if ... else None,
        }

    async def deliver(self, message: dict) -> ChannelSendResult:
        """Tout ce qui dépend du fournisseur : appel HTTP, classification des erreurs."""
        ...

    async def send(self, notification, recipient):
        # Chemin historique, inchangé pour les appelants
        return await self.deliver(self.render(notification, recipient))
```

L'orchestrateur rend chaque étape (principale et repli) **au moment de l'émission**, puis dépose une enveloppe :

```json
{
  "v": 1,
  "id": "notif-3a52e8…:7f2c9a1b",
  "origin": "production-fr",
  "priority": false,
  "meta": {
    "notification_id": "notif-3a52e8…",
    "notification_type": "AppointmentReminder",
    "category": "appointment_reminder",
    "criticity": "info",
    "recipient_ref": "…"
  },
  "phase": "primary",
  "primary": [
    {"channel": "email", "message": {"to": "…", "subject": "…"}, "not_before": null,
     "state": "pending", "attempts": 0}
  ],
  "fallback": [
    {"channel": "sms", "message": {"to": "+33…", "body": "…"}, "not_before": 1765346400,
     "state": "pending", "attempts": 0}
  ],
  "delivered": false,
  "expires_at": 1765360800,
  "ts": 1765310000
}
```

Quelques choix méritent d'être expliqués :

- **`origin`** identifie l'environnement émetteur (`production-fr` : la plateforme tourne dans deux pays, avec une recette et une production dans chacun). **`priority`** fait passer le message devant la file (voir plus bas). **`phase`** dit si l'on en est aux canaux principaux ou au repli.
- **`meta` ne contient que des références opaques.** C'est ce qui part dans l'audit et dans les métriques. Le contenu (`message`) n'est jamais journalisé.
- **`not_before` est par étape**, pas par enveloppe. C'est ce qui permet de différer le SMS d'une notification à 8 h tout en envoyant l'e-mail tout de suite.
- **`expires_at`** : un rappel de rendez-vous livré après le rendez-vous est pire qu'un rappel perdu. Chaque type de notification peut déclarer sa péremption (`Notification.expires_at()` renvoie l'heure du rendez-vous pour un rappel) ; à défaut, un plafond de trois jours s'applique.
- **`v: 1`** : un consommateur qui reçoit une version inconnue met le message de côté au lieu de deviner.

Contrepartie assumée : le contenu rendu (adresse, numéro, corps du message) séjourne dans Redis. Redis est sur un réseau privé, sans port exposé, et ce contenu n'est ni journalisé ni audité. C'était déjà le cas de la file SMS existante. Pour des données plus sensibles, on chiffrerait le champ `message` avec une clé que seul le consommateur détient.

---

## 🔁 Au moins une fois, puis idempotent

Une file Redis naïve (`LPUSH` côté producteur, `BRPOP` côté consommateur) perd le message si le consommateur meurt entre la lecture et l'envoi. Le motif classique est **la liste de traitement** :

```python
# base = préfixe des clés de l'environnement, ex. « notif:production-fr »
raw = await redis.brpoplpush(queue, f"{base}:processing:{consumer_id}", timeout=5)
try:
    await handle(json.loads(raw))
finally:
    await redis.lrem(f"{base}:processing:{consumer_id}", 1, raw)   # acquittement
```

`BRPOPLPUSH` déplace **atomiquement** le message de la file vers la liste du consommateur. S'il meurt, le message est toujours là. Au redémarrage, chaque consommateur remet d'abord sa propre liste en file ; les autres récupèrent les listes des consommateurs disparus.

« Disparu » se mesure avec un **signe de vie** : une clé `consumer:<id>` avec une durée de vie de 60 s, rafraîchie par le consommateur. Une liste de traitement dont le propriétaire n'a plus de signe de vie est orpheline :

```python
async def reap_orphans(self):
    async for key in redis.scan_iter(match=f"{base}:processing:*"):
        owner = key.rsplit(":", 1)[-1]
        if owner != self.id and not await redis.exists(f"{base}:consumer:{owner}"):
            while await redis.rpoplpush(key, queue):
                pass
```

La conséquence directe : un message peut être traité **deux fois** (le consommateur envoie l'e-mail, puis meurt avant l'acquittement). C'est la définition d'« au moins une fois ». Pour qu'un rejeu ne se transforme pas en double e-mail, chaque envoi réussi pose une clé :

```python
sent_key = f"{base}:sent:{envelope['id']}:{channel}"
if await redis.exists(sent_key):
    step["state"] = "delivered"          # déjà fait avant le plantage
    return
result = await deliver(channel, step["message"])
await redis.set(sent_key, "1", ex=7 * 86400)
```

La fenêtre restante (envoi réussi, plantage avant le `SET`) existe toujours. Elle se mesure en millisecondes, contre plusieurs secondes sans la clé. Pour la fermer complètement, il faudrait une clé d'idempotence chez le fournisseur ; certains la proposent, pas tous.

---

## 💥 Le bug qu'on n'avait pas vu : l'envoi long

Après la mise en place, une relecture du code a trouvé un trou. Le signe de vie était rafraîchi **dans la boucle principale**, toutes les 5 s, entre deux messages. Pendant le traitement d'un message, rien ne le rafraîchit.

Or un traitement peut durer :

- un fournisseur lent qui met 40 s à répondre ;
- le plafond de débit qui fait patienter le consommateur ;
- plusieurs canaux principaux tentés à la suite.

Au-delà de 60 s, la clé expire. Or deux workers peuvent tourner en même temps sur un environnement (pendant un déploiement, ou avec un worker de secours). Le deuxième passe, voit une liste de traitement sans propriétaire vivant, la remet en file, et la traite. Le premier finit son envoi. **Le destinataire reçoit deux fois le même message**, et la clé d'idempotence n'y peut rien : aucun des deux n'avait fini quand l'autre a commencé.

```mermaid
sequenceDiagram
    participant A as Worker A
    participant R as Redis
    participant B as Worker B
    A->>R: BRPOPLPUSH (message → processing:A)
    A->>A: envoi lent (75 s)
    Note over R: consumer:A expire à 60 s
    B->>R: SCAN processing:* → processing:A sans signe de vie
    B->>R: RPOPLPUSH processing:A → file
    B->>B: envoi du même message
    A->>R: SET sent:… (trop tard)
```

Le correctif tient en un gestionnaire de contexte : pendant le traitement, une tâche asyncio renouvelle le signe de vie toutes les 20 s (un tiers de sa durée de vie).

```python
@contextlib.asynccontextmanager
async def _keepalive(self):
    async def renew():
        while True:
            await asyncio.sleep(HEARTBEAT_TTL / 3)
            try:
                await self._heartbeat()
            except Exception as exc:
                log.warning("heartbeat_failed", error=str(exc))

    task = asyncio.create_task(renew())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

# ...
async with self._keepalive():
    await self.handle(envelope)
```

Ce correctif en appelle un autre : si le signe de vie est renouvelé tant que le traitement dure, un fournisseur qui ne répond **jamais** bloque le consommateur indéfiniment. Chaque envoi est donc borné :

```python
try:
    result = await asyncio.wait_for(deliver(channel, message), timeout=120)
except asyncio.TimeoutError as exc:
    raise TransientChannelError("délai dépassé", f"{channel}.timeout") from exc
```

Le test qui protège la régression simule l'expiration du signe de vie au milieu d'un envoi, fait passer un second consommateur, et vérifie qu'il ne reprend rien :

```python
# Extrait simplifié : fixtures et second consommateur omis
async def test_heartbeat_is_renewed_during_a_long_send(redis, monkeypatch):
    monkeypatch.setattr(notification_queue, "HEARTBEAT_RENEW_SECONDS", 0.01)

    async def slow_deliver(channel, message):
        await redis.delete(keys.heartbeat("c1"))          # le TTL « expire »
        await asyncio.sleep(0.05)                          # le renouvellement passe
        seen.append(bool(await redis.exists(keys.heartbeat("c1"))))
        seen.append(await other_consumer.reap_orphans())   # ne doit rien prendre
        return ChannelSendResult(delivered=True)
    ...
    assert seen == [True, 0]
```

Leçon générale : **un bail (lease) doit être renouvelé par celui qui travaille, pas par la boucle qui attend du travail.**

---

## ⏳ Nouveaux essais sans bloquer la file

Une erreur transitoire (timeout, 5xx, 429) ne doit pas immobiliser le consommateur pendant 30 minutes. Le message part dans un **ensemble trié** dont le score est l'échéance du prochain essai :

```python
RETRY_SCHEDULE = [30, 120, 600, 1800, 7200]   # 30 s, 2 min, 10 min, 30 min, 2 h

# Extrait de la tentative d'envoi d'une étape
except TransientChannelError:
    if step["attempts"] >= len(RETRY_SCHEDULE):
        step["state"] = "failed"
    else:
        step["not_before"] = now + RETRY_SCHEDULE[step["attempts"] - 1]
...
await redis.zadd(f"{base}:delayed", {json.dumps(envelope): next_due(envelope)})
```

Toutes les 5 s, chaque consommateur remet en file ce qui est arrivé à échéance. `ZREM` renvoie 1 à un seul appelant : deux consommateurs qui lisent la même échéance ne la remettent pas deux fois en file.

```python
due = await redis.zrangebyscore(delayed, "-inf", now, start=0, num=100)
for raw in due:
    if await redis.zrem(delayed, raw):        # un seul gagnant
        await redis.lpush(queue, raw)
```

Le calendrier couvre un peu plus de 2 h 40. C'est volontaire : au-delà, une notification « ordonnance disponible » ou « nouveau message » a perdu l'essentiel de sa valeur, et un humain doit regarder.

La classification transitoire / définitive vit dans le driver, pas dans le consommateur. Un template WhatsApp refusé (400) est définitif ; un 429 ou un 503 est transitoire. Un détail qui a compté pour l'e-mail : la bibliothèque d'envoi SMTP renvoyait `success=False` sans exception pour toutes les erreurs. Le driver inspecte maintenant le message d'erreur (`timeout`, `connection`, `temporarily`, codes SMTP `4.x.x`, qui signifient « réessayez plus tard »…) pour décider, au lieu de tout traiter comme définitif.

---

## 🪜 Le repli, au bon endroit

La sémantique de repli existait déjà dans l'orchestrateur : tous les canaux principaux sont tentés, le repli ne démarre que si **aucun** n'a livré, et il s'arrête au premier canal de secours qui livre. La tentation était de faire une file par canal. Mauvaise idée : le repli SMS dépend du résultat de l'e-mail **et** du WhatsApp, qui seraient traités par des consommateurs différents, à des moments différents.

Une seule file par environnement, une enveloppe qui porte toute la notification, et une machine à états simple :

```python
async def handle(self, envelope):
    if now >= envelope["expires_at"]:
        return await self._dead_letter(envelope, "expired")

    if envelope["phase"] == "primary":
        for step in envelope["primary"]:
            if step["state"] == "pending" and (step["not_before"] or 0) <= now:
                await self._attempt(envelope, step)
        if any(s["state"] == "pending" for s in envelope["primary"]):
            return await self._reschedule(envelope)        # un principal attend encore
        if envelope["delivered"] or not envelope["fallback"]:
            if not envelope["delivered"]:
                await self._dead_letter(envelope, "failed")
            return
        envelope["phase"] = "fallback"

    for step in envelope["fallback"]:                       # un à la fois, dans l'ordre
        if step["state"] != "pending":
            continue
        if (step["not_before"] or 0) > now:
            return await self._reschedule(envelope)
        await self._attempt(envelope, step)
        if step["state"] == "delivered":
            return                                          # premier repli livré : terminé
        if step["state"] == "pending":                      # transitoire : on reviendra
            return await self._reschedule(envelope)
    await self._dead_letter(envelope, "failed")
```

Le cas qui justifie `not_before` par étape : un e-mail immédiat et un WhatsApp différé à 8 h. L'e-mail part, le WhatsApp attend, l'enveloppe retourne dans l'ensemble trié avec l'échéance du WhatsApp. Le repli SMS, lui, n'est jamais tenté puisqu'un principal a livré.

---

## 🗑️ La file des abandons

Ce qui a épuisé ses essais, ce qui est périmé, ce qui est illisible part dans une liste par canal, la *dead letter queue* (`dlq:email`, `dlq:whatsapp`, `dlq:sms`, `dlq:unknown`). Trois règles :

1. **Rien n'est supprimé automatiquement.** Les abandons attendent un humain.
2. **Une alerte ops** (une notification sur un canal d'astreinte) part dès que la file des abandons n'est pas vide, dédupliquée tant que la situation ne redevient pas normale.
3. **Le rejeu est une commande** de la CLI d'administration du backend, avec confirmation, qui remet les étapes en échec à zéro :

```bash
cli notifications queue-stats
cli notifications queue-replay email --limit 200
```

Un message illisible (JSON invalide, version inconnue) part directement dans `dlq:unknown` au lieu d'être remis en file. Sans cette règle, un seul message corrompu tourne en boucle et affame la file.

---

## 🚦 Priorité et plafond de débit

**Priorité.** La file est une liste : on dépose les messages normaux par la gauche (`LPUSH`) et on lit par la droite. Un message de criticité `urgent` ou `critical` est déposé **par la droite** (`RPUSH`) : il est servi au prochain tour, devant tout le reste. Pas besoin de deux files tant qu'il n'y a que deux niveaux.

**Débit.** Un plafond par canal et par environnement (`email=10, whatsapp=20, sms=5` messages par seconde), partagé entre tous les consommateurs grâce à un compteur Redis par seconde :

```python
async def _throttle(self, channel):
    limit = self.rates.get(channel, 0)
    if limit <= 0:
        return
    while True:
        second = int(time.time())
        key = f"{base}:rate:{channel}:{second}"
        count = await redis.incr(key)
        if count == 1:
            await redis.expire(key, 2)
        if count <= limit:
            return
        await asyncio.sleep(max(0.05, second + 1 - time.time()))
```

Une fenêtre fixe d'une seconde laisse passer jusqu'à deux fois la limite à la frontière entre deux secondes. Pour protéger un fournisseur qui facture ou bannit au-delà d'un seuil, c'est suffisant. Pour un contrat strict, un seau à jetons (token bucket) en script Lua serait plus juste. Un message qui attend son créneau n'est **ni perdu ni compté en échec** ; et c'est précisément le genre d'attente qui rendait le renouvellement du signe de vie indispensable.

---

## 🌙 Plages de silence : le cas qui justifie tout

Côté produit, le besoin tenait en une ligne : « Préférences utilisateur : push, SMS, e-mail, plages de silence 22 h – 8 h ». Derrière, plusieurs décisions.

**Ce qui est différé, et ce qui ne l'est pas.** Ce qui *sonne* : SMS, WhatsApp, Web Push. Ce qui ne réveille personne part immédiatement : l'e-mail et la notification dans l'application.

**Ce qui n'est jamais différé.** Une criticité `urgent` ou `critical`, une alerte de santé, la sécurité du compte (« nouvelle connexion depuis un appareil inconnu » à 3 h du matin doit arriver à 3 h du matin), et tout envoi où le métier a imposé le canal (un code de connexion demandé par SMS).

```python
DEFERRABLE_CHANNELS = {ChannelKind.SMS, ChannelKind.WHATSAPP}
EXEMPT_CRITICITIES = {"urgent", "critical"}
EXEMPT_CATEGORIES = {NotificationCategory.HEALTH_ALERT, NotificationCategory.ACCOUNT_SECURITY}

def is_exempt(notification, forced: bool) -> bool:
    return (
        forced
        or notification.criticity.value in EXEMPT_CRITICITIES
        or notification.category in EXEMPT_CATEGORIES
    )
```

**Le fuseau horaire est celui de l'utilisateur**, avec une valeur par défaut déduite du pays où la plateforme est déployée (`Europe/Paris` ou `Africa/Tunis`). Et le calcul doit gérer deux pièges : la plage qui **traverse minuit** (22:00 → 08:00) et le **changement d'heure**.

```python
def quiet_until(qh: dict, now: datetime) -> datetime | None:
    """Fin de la plage en cours (UTC), ou None si l'instant n'est pas dans la plage."""
    if not qh or not qh.get("enabled"):
        return None
    tz = ZoneInfo(qh["timezone"])
    local = now.astimezone(tz)
    start, end, t = parse(qh["start"]), parse(qh["end"]), local.time().replace(second=0, microsecond=0)

    if start < end:                       # plage de journée (13:00 → 14:00)
        if not (start <= t < end):
            return None
        end_day = local.date()
    else:                                 # plage qui traverse minuit (22:00 → 08:00)
        if t >= start:
            end_day = local.date() + timedelta(days=1)
        elif t < end:
            end_day = local.date()
        else:
            return None
    # On construit la fin dans le fuseau local : ZoneInfo résout le décalage du jour visé.
    return datetime.combine(end_day, end, tzinfo=tz).astimezone(timezone.utc)
```

La dernière ligne est le cœur du sujet. Calculer « maintenant + durée restante » en UTC donne la mauvaise heure la nuit d'un changement d'heure. Construire `08:00` **dans le fuseau, à la date visée**, puis convertir, donne toujours 8 h au réveil de l'utilisateur. Les tests le vérifient en hiver (Paris UTC+1 : fin à 07:00 UTC) et en été (UTC+2 : fin à 06:00 UTC).

La validation refuse ce qui n'a pas de sens : heures hors format `HH:MM`, début égal à la fin, fuseau IANA inconnu. Une plage invalide stockée en base (ancienne donnée, écriture manuelle) est **ignorée** au moment de l'envoi plutôt que de bloquer la notification.

Dans l'orchestrateur, la fin de plage devient le `not_before` des étapes différables, et le Web Push est simplement coupé pendant la plage (la notification reste dans l'application, avec son badge) :

```python
quiet_end = None if is_exempt(notification, forced) else quiet_until(delivery["quiet_hours"])
web_push = delivery["web_push"] and quiet_end is None
await self._push_realtime(notification, recipient, web_push=web_push)

steps = [
    {"channel": ch.value,
     "message": driver.render(notification, recipient),
     "not_before": quiet_end.timestamp() if quiet_end and ch in DEFERRABLE_CHANNELS else None}
    for ch in channels
]
```

Et c'est là que `expires_at` prend son sens : un rappel « votre rendez-vous est à 8 h 30 » différé par une plage qui finit à 8 h part à 8 h. S'il avait été différé jusqu'à 9 h, il serait mort dans la file des abandons avec la raison `expired`, plutôt qu'envoyé trop tard.

Côté interface, une carte « Réception » dans la page des préférences de notification porte deux réglages : un interrupteur pour les notifications push, et la plage (activée ou non, début, fin, fuseau), avec la liste des exceptions affichée en clair. Le bouton d'enregistrement reste grisé tant que la plage est invalide : l'erreur 422 du serveur ne devrait jamais être la première validation qu'un utilisateur rencontre.

---

## 🔀 Basculer sans risque

Une file mal configurée peut faire taire toutes les notifications d'une plateforme. La bascule a donc été pensée avant le code.

**Canal par canal.** Une variable `NOTIFICATION_QUEUE_CHANNELS` liste les canaux confiés à la file (`email`, puis `email,whatsapp`…). Vide, rien ne change. Si au moins un canal concerné par une notification est confié à la file, **toute** la partie externe de cette notification passe par la file, pour que la sémantique de repli reste au même endroit.

**Redis indisponible = envoi direct.** La fonction qui dépose dans la file renvoie `False` au lieu de lever une exception, et l'orchestrateur reprend le chemin historique :

```python
async def _dispatch_external(self, notification, recipient, ...):
    if await self._enqueue_external(notification, recipient, ...):
        return
    ...  # chemin historique, inchangé
```

Pire cas : on perd les avantages de la file pendant la panne, pas les notifications.

**Le consommateur reste allumé partout.** Si on retire un canal de la liste, il reste peut-être des messages en file. Le consommateur les vide ; il ne coûte rien quand la file est vide (une attente bloquante de 5 s).

**Par environnement, dans l'infrastructure as code.** Un dictionnaire Ansible (`notification_queue_channels_by_env`) écrit la variable à chaque déploiement. Ordre suivi : dev en e-mail seul, observation, puis WhatsApp, puis SMS, puis recette (préproduction), puis production. Retour arrière : retirer le canal et redéployer.

**Une clé par environnement.** Les clés sont préfixées par `<environnement>-<pays>`. Un Redis partagé par erreur entre la recette et la production reste étanche : la recette ne consommera jamais un e-mail de production.

---

## 📈 Superviser avec ce qu'on a déjà : Loki et Grafana

La première idée était d'afficher les métriques dans la console d'administration interne. La deuxième était meilleure : la plateforme a déjà **Grafana**, et **Loki** collecte déjà les logs de tous les conteneurs. Pas besoin de Prometheus ni d'un endpoint `/metrics` à protéger.

Un obstacle : les logs applicatifs sortent avec le rendu console de structlog (la bibliothèque de logs du backend), coloré, lisible par un humain et pénible à analyser dans LogQL (codes ANSI au milieu des valeurs). Plutôt que de changer le format de tous les logs, le consommateur écrit ses métriques sur un **logger dédié**, qui sort une ligne JSON brute sur la sortie standard :

```python
class _StdoutHandler(logging.StreamHandler):
    @property
    def stream(self):
        return sys.stdout          # toujours la sortie courante (tests, fork)

    @stream.setter
    def stream(self, _value):
        pass

_metrics = logging.getLogger("notifications.queue_metrics")
_metrics.addHandler(_StdoutHandler())
_metrics.handlers[0].setFormatter(logging.Formatter("%(message)s"))
_metrics.propagate = False

def emit_metric(event: str, **fields):
    _metrics.info(json.dumps({"event": event, "level": "info", **fields}, default=str))
```

Deux types de lignes :

```json
{"event": "notification_queue_stats", "origin": "production-fr", "depth": 3, "processing": 1,
 "delayed": 42, "oldest_age_seconds": 2.4, "dlq_total": 0, "dlq_email": 0, "dlq_whatsapp": 0, "dlq_sms": 0}

{"event": "notification_queue_attempt", "origin": "production-fr", "channel": "whatsapp",
 "status": "retry", "attempt": 2, "error_code": "whatsapp.rate_limited",
 "notification_type": "AppointmentReminder", "category": "appointment_reminder"}
```

Un instantané par minute, une ligne par tentative. Aucune adresse, aucun numéro, aucun contenu : le test unitaire vérifie qu'aucune clé `to` n'apparaît dans les lignes émises. Les valeurs sont **à plat et numériques**, pour pouvoir les extraire avec `unwrap`, l'opérateur LogQL qui transforme un champ en valeur à agréger. Les conteneurs de l'application s'appellent ici `app_*` :

```logql
# Profondeur de la file par environnement
max by (origin) (
  max_over_time({container=~"app_.+"} |= "notification_queue_stats" | json
                | origin=~"$origin" | unwrap depth [5m])
)

# Tentatives par canal et statut
sum by (channel, status) (
  count_over_time({container=~"app_.+"} |= "notification_queue_attempt" | json
                  | origin=~"$origin" [$__auto])
)

# Taux de livraison sur la période (les nouveaux essais ne comptent pas)
  sum by (channel) (count_over_time({…} |= "notification_queue_attempt" | json | status="success" [$__range]))
/ sum by (channel) (count_over_time({…} |= "notification_queue_attempt" | json | status=~"success|failed" [$__range]))
```

Le filtre de ligne `|= "notification_queue_stats"` **avant** `| json` est important : Loki écarte les lignes sans analyser le JSON, ce qui garde les requêtes rapides sur des volumes de logs où les métriques sont minoritaires.

Le tableau de bord, versionné en JSON et provisionné avec le reste de Grafana, tient en deux rangées :

- **état de la file** : en attente, âge du plus vieux message (orange à 5 min, rouge à 10), différés, abandons, et leur évolution ;
- **délivrabilité** : tentatives par canal et statut, taux de livraison par canal, codes d'erreur les plus fréquents, échecs par type de notification.

L'alerte ops et le tableau de bord lisent les mêmes seuils : quand le canal d'astreinte sonne pour « plus vieux message en attente depuis 900 s », le panneau correspondant est rouge.

Limite à connaître : chaque pays a son serveur, et chaque serveur pousse ses logs dans son Loki local. Le Grafana d'un pays ne voit donc que les environnements de ce pays. Pour une vue unique, il faut fédérer les sources ou centraliser Loki, ce qui pose d'autres questions (souveraineté des données, bande passante).

---

## 🧪 Tester une file sans Redis

Toute la logique du consommateur se teste avec **fakeredis** en asynchrone, une horloge injectée et un faux fournisseur scripté par canal :

```python
class _Deliver:
    """Issues scriptées par canal : "ok", "transient", "permanent"."""
    def __init__(self, script=None):
        self.script = {k: list(v) for k, v in (script or {}).items()}
        self.calls = []

    async def __call__(self, channel, message):
        self.calls.append((channel, message))
        outcome = self.script.get(channel, ["ok"]).pop(0) if self.script.get(channel) else "ok"
        if outcome == "transient":
            raise TransientChannelError("timeout", f"{channel}.transient")
        if outcome == "permanent":
            raise PermanentChannelError("refused", f"{channel}.failed")
        return ChannelSendResult(delivered=True)
```

Une vingtaine de scénarios couvrent le contrat : succès acquitté et idempotent, nouvel essai puis succès, essais épuisés vers les abandons, repli seulement si aucun principal n'a livré, chaîne de repli arrêtée au premier livré, étape différée pendant qu'une autre part, péremption, message illisible, urgent qui passe devant, orphelins repris, débit, statistiques et rejeu, Redis indisponible, envoi long sans reprise, délai d'envoi, métriques sans contenu. Les plages de silence ont leurs propres tests : avant et après minuit, en dehors, plage de journée, heure d'été, entrées invalides, exceptions.

L'horloge injectée a sauvé un test : le premier essai du test d'envoi long échouait avec `queue.expired`. L'enveloppe était datée avec l'horloge réelle, le consommateur avec l'horloge figée du test, en 2027. Une horloge par composant, c'est une horloge de trop.

---

## 🚫 Ce que ça ne règle pas

- **« Livré au fournisseur » n'est pas « lu ».** `success` signifie que l'API d'envoi a accepté le message. Les rebonds e-mail, les accusés de réception SMS et les statuts WhatsApp arrivent par d'autres chemins (webhooks), et ne sont pas encore rapprochés des tentatives.
- **La fenêtre d'idempotence n'est pas nulle.** Plantage entre la réponse du fournisseur et le `SET` de la clé = un doublon possible. Rare, mesurable, pas impossible.
- **Une file Redis n'est pas un journal.** Si Redis perd ses données (pas de persistance AOF, ou une restauration ancienne), les messages en attente sont perdus. Pour des notifications, avec la persistance Redis activée, le risque est acceptable ; pour des transactions, il faudrait un vrai journal.
- **Les notifications push du navigateur restent hors de cette supervision.** Pour recevoir une notification push, chaque navigateur s'abonne une fois auprès du service push de son éditeur (Google, Mozilla, Apple) ; le serveur garde cet abonnement et s'en sert à chaque envoi. Un abonnement meurt sans prévenir : l'utilisateur désinstalle le navigateur, efface ses données, révoque la permission. Le service push répond alors `404` ou `410` au prochain envoi, et le serveur supprime l'abonnement. Le nettoyage est fait ; ce qui manque, c'est la mesure. Le push ne passe pas par la file (il part avec la notification dans l'application), donc le tableau de bord Grafana décrit plus haut n'en voit rien. Si une mise à jour de navigateur invalide des milliers d'abonnements dans la nuit, des utilisateurs cessent de recevoir leurs alertes et aucun graphique ne bouge. Il faudrait émettre une ligne JSON du même type à chaque abonnement supprimé, et suivre le nombre d'abonnements actifs.
- **Le plafond de débit est une fenêtre fixe**, pas un seau à jetons : jusqu'à deux fois la limite à la frontière de deux secondes.
- **L'interface ne propose qu'une plage par jour.** Pas de plage le week-end, pas de « ne pas déranger jusqu'à demain ». Le modèle le permettrait ; le besoin n'est pas encore là.

---

## ✅ À retenir

1. **Une file se justifie par trois propriétés** : survivre au redémarrage, attendre longtemps sans bloquer, différer à une heure précise. Si vous n'avez besoin d'aucune, gardez l'envoi direct.
2. **Rendez avant de déposer.** Le producteur connaît le domaine, le consommateur ne connaît que le message. L'enveloppe JSON versionnée est le contrat ; le langage du consommateur devient un détail.
3. **Au moins une fois + clé d'idempotence** : liste de traitement (`BRPOPLPUSH`), signe de vie à durée de vie, reprise des orphelins, clé `sent` par message et par canal.
4. **Un bail se renouvelle pendant le travail**, pas entre deux tâches. Et tout ce qui peut durer doit être borné, sinon le renouvellement protège une attente infinie.
5. **Les nouveaux essais vont dans un ensemble trié**, pas dans un `sleep`. `ZREM` comme verrou pour la promotion.
6. **Une seule file pour une seule sémantique de repli.** Une file par canal disperse une décision qui dépend de plusieurs canaux.
7. **Rien ne disparaît en silence** : file des abandons par canal, alerte dédupliquée, rejeu par commande, message illisible mis de côté.
8. **Les plages de silence se calculent dans le fuseau de l'utilisateur**, à la date visée, avec des exceptions explicites (urgent, santé, sécurité, envoi imposé) et une péremption par type de notification.
9. **Basculez canal par canal, environnement par environnement**, avec un repli sur l'envoi direct quand la file est indisponible.
10. **Supervisez avec ce que vous exploitez déjà** : des lignes JSON dédiées, sans contenu, suffisent à un tableau de bord Loki / Grafana complet.

Pour la passerelle SMS sur laquelle cette file s'appuie, voir [le SMS OTP en production avec SMPP](/blog/sms-otp-production-smpp-couts-repli-whatsapp) ; pour le worker qui héberge le consommateur, [sortir les jobs planifiés de l'API FastAPI](/blog/jobs-planifies-fastapi-sortir-scheduler-api) ; pour ce qu'on ne doit jamais écrire dans ces lignes de métriques, [les logs, première fuite de données de santé](/blog/logs-premiere-fuite-donnees-de-sante).
