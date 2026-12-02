---
id: jobs-planifies-fastapi-sortir-scheduler-api
status: published
title: "Jobs planifiés dans une application FastAPI : sortir le scheduler du processus API"
date: 2026-12-02
categories: [Backend, FastAPI, Python, Architecture]
tags: fastapi, python, apscheduler, redis, worker, cron, ntfy, observabilite
excerpt: "Un planificateur démarré dans l'API, c'est un job exécuté autant de fois qu'il y a de processus, et une tâche lente qui bloque un e-mail de réinitialisation. Retour d'expérience sur le passage à un worker dédié sous APScheduler : verrou Redis pour n'avoir qu'un planificateur actif, tolérance de retard qui se réinitialise toute seule, alertes dédupliquées et tableau de bord des jobs."
lang: fr
---

# Jobs planifiés dans une application FastAPI : sortir le scheduler du processus API

*Ajouter un job planifié à une application FastAPI tient en dix lignes : on démarre un planificateur dans le `lifespan`, on déclare une fonction toutes les minutes, et ça marche. Puis viennent un worker, d'autres environnements, une tâche lente, et chaque raccourci devient un bug silencieux. Ceux rencontrés sur une plateforme de santé, et l'architecture qui en est sortie.*

---

## 🧩 Le contexte : des jobs, quatre environnements

La plateforme est une API FastAPI adossée à CouchDB et Redis. Autour d'elle tournent des traitements périodiques : rappels d'invitation et d'abonnement, alertes de santé, génération de rapports, purge des jetons expirés, maintenance de base, indexation de l'audit, analyse des photos de repas soumises par les patients (un job qui passe chaque minute).

Ces jobs tournent dans quatre environnements : un dev, une préproduction qui **lit les bases de production**, et deux productions, une par pays. Ce dernier détail aura son importance.

Au départ, le planificateur pouvait démarrer à deux endroits : dans le processus de l'API (drapeau `FEATURE_SCHEDULER_IN_API_ENABLED`, **vrai par défaut**) et dans un worker dédié (`python -m app.worker`). Le défaut était pratique en développement solo : un seul `docker compose up` et les jobs tournent.

---

## 🚧 Piège n°1 : le planificateur dans l'API, c'est un job par processus

Le premier signal a été un avertissement au démarrage du worker : le planificateur de l'API tournait aussi, donc chaque job s'exécutait **deux fois**, sans erreur visible. Et une API servie par plusieurs processus ou réplicas démarre autant de planificateurs.

Premier correctif : passer le défaut à `false`. Puis le correctif de fond : **suppression totale du drapeau**. L'API ne démarre ni n'arrête plus jamais le planificateur ; il n'existe que dans le worker, piloté par un seul drapeau, `FEATURE_SCHEDULER_ENABLED`.

```mermaid
flowchart LR
    subgraph Avant["Avant"]
        A1["API (processus 1)<br/>+ planificateur"] --> DB1[("CouchDB")]
        A2["API (processus 2)<br/>+ planificateur"] --> DB1
        W1["Worker<br/>+ planificateur"] --> DB1
    end
    subgraph Apres["Après"]
        B1["API (n processus)<br/>aucun planificateur"] --> DB2[("CouchDB")]
        W2["Worker dédié<br/>APScheduler"] --> DB2
        W2 -->|"signe de vie, verrou"| R[("Redis")]
        B1 -->|"lecture de l'état"| R
    end
```

Au passage, les routes d'administration du planificateur, servies par l'API où il n'est jamais configuré, affichaient toujours « arrêté » et une liste vide. Nous les avons supprimées au profit du tableau de bord décrit plus bas.

---

## 🐌 Piège n°2 : `BackgroundTasks` n'est pas une file de jobs

L'API garde des tâches « après réponse » via `BackgroundTasks` de FastAPI. Elles sont pratiques, mais elles ont une propriété qu'on oublie : **elles s'exécutent l'une après l'autre**, dans l'ordre d'ajout.

Le symptôme : l'e-mail de réinitialisation du mot de passe des médecins n'arrivait jamais. La cause : avant la tâche d'envoi, une autre tâche gérait l'expiration du jeton de reset… avec un `await asyncio.sleep()` d'une heure :

```python
# Ce qui bloquait : deux BackgroundTasks, exécutées séquentiellement
background_tasks.add_task(token_expiration, token_id)   # await asyncio.sleep(3600) puis suppression
background_tasks.add_task(send_reset_email, user, link) # attend la fin de la précédente
```

L'e-mail restait coincé derrière le `sleep`, et le processus était rechargé avant la fin de l'heure.

Le correctif immédiat a été un décorateur `@later` qui lance la coroutine de nettoyage dans une tâche `asyncio.create_task` détachée, après un délai, sans bloquer les tâches suivantes.

Une revue plus approfondie a montré que ce n'était qu'un pansement : l'expiration du jeton reposait entièrement sur ce minuteur en mémoire, perdu au redémarrage, exposé au ramasse-miettes (tâche non référencée, règle Ruff RUF006), et la validation assimilait « le document existe » et « le jeton est valide ». Un lien de reset pouvait donc rester valide bien au-delà de sa durée prévue. Le vrai correctif a été de **vérifier l'expiration à la validation** (en échec fermé : une date illisible vaut expiré) et de confier la purge à un job quotidien du worker. Le minuteur en mémoire a disparu.

> La règle que nous en tirons : un `sleep` long n'a rien à faire dans un processus API. Ce qui doit arriver « plus tard » est soit vérifié au moment de l'usage, soit confié à un job planifié qui survit aux redémarrages. `BackgroundTasks` sert aux petits travaux après réponse, pas aux minuteries.

---

## 🔁 Piège n°3 : le worker qui redémarre en boucle

**La boucle d'événements absente.** La boucle principale du worker faisait `asyncio.get_event_loop().run_until_complete(asyncio.sleep(1))`. Sous Python 3.10, `get_event_loop()` lève `RuntimeError: There is no current event loop` dès qu'un job laisse le thread principal sans boucle courante. Le job d'indexation de l'audit (client Elasticsearch synchrone) le déclenchait : crash à chaque passage, indexeur qui n'avait **jamais tourné**. Correctif : un simple `time.sleep(1)`, les jobs tournant sur la boucle propre au planificateur.

**Le `sys.exit(0)` relancé par Docker.** Sur les environnements de dev, `FEATURE_SCHEDULER_ENABLED=false`. Le worker faisait alors `sys.exit(0)`, aussitôt relancé par `restart: unless-stopped`. Sur le dev d'une des deux régions, le conteneur affichait **504 redémarrages**, code de sortie 0, pas d'OOM : une boucle d'environ 50 s, chaque démarrage (imports, vérification d'une quarantaine de bases) saturant le quota CPU du conteneur.

Correctif : sans planificateur, le worker reste actif en mode **inactif** (« idle ») et s'arrête proprement sur SIGTERM / SIGINT. Son healthcheck (le processus est présent) reste vert, et il continue de publier son signe de vie pour le tableau de bord.

```python
def start(self):
    if not settings.feature_scheduler_enabled:
        # Reste actif sans planificateur : un exit(0) relancé par
        # `restart: unless-stopped` bouclait.
        log.warning("Scheduler disabled, worker idle")
        self._go_idle(reason=None)
        return
    ...

def run_forever(self):
    self.start()
    try:
        while self.running or self.idle or self.standby:
            self._check_leadership()
            self.supervisor.tick()   # signe de vie + demandes de la console
            time.sleep(1)            # pas d'event loop dans le thread principal
    finally:
        self.stop()
```

---

## ⏱️ Piège n°4 : APScheduler, et la tolérance qui retombe à 1 seconde

La production tournait avec la bibliothèque `schedule`, qui n'empêche pas un job de se chevaucher avec lui-même : un passage démarre chaque minute même si le précédent n'est pas fini. Nous sommes passés à **APScheduler 3.11** par défaut (`schedule` en repli), épinglé `apscheduler>=3.11,<4` : la 4.x est une préversion qui supprime `BackgroundScheduler`.

Trois corrections sont venues avec la migration :

- **`AsyncIOScheduler` plutôt que `BackgroundScheduler`.** Les jobs sont des coroutines, exécutées directement sur la boucle asyncio du planificateur (thread démon dédié), sans pont `run_coroutine_threadsafe`.
- **Délai maximal réel.** Avant, l'attente était abandonnée à 300 s mais la coroutine continuait, et `max_instances=1` n'empêchait plus le chevauchement. Désormais `asyncio.wait_for` annule l'exécution au-delà de 30 minutes.
- **Planifications multiples.** Les planifications d'un même job (rapport quotidien, hebdomadaire, mensuel) partageaient un `id` avec `replace_existing=True` : seule la dernière survivait, **six planifications perdues** sans message. Chaque planification a maintenant un id unique (`job_id#2`…), `name` portant l'id du job.

Puis, après déploiement sur le dev, un nouveau symptôme dans les journaux :

```text
Run time of job "subscription_reminder" was missed by 0:00:02
```

**36 passages sautés en 8 heures**, dont des jobs quotidiens (rappels d'abonnement, rapports, alertes de santé). Rien sur l'autre région, dont la boucle était moins chargée.

La cause est une subtilité d'APScheduler 3 : `AsyncIOScheduler.configure(event_loop=...)`, appelé au démarrage pour lui donner sa boucle, **réinitialise toute la configuration**. Les `job_defaults` passés au constructeur retombaient sur les valeurs par défaut de la bibliothèque, dont un `misfire_grace_time` de **1 seconde**. Au moindre retard de la boucle (un job voisin qui fait des appels CouchDB bloquants), le passage était considéré comme manqué et sauté.

```python
# misfire_grace_time : un passage en retard s'exécute s'il a moins de 60 s
# de retard, au lieu d'être sauté. coalesce : plusieurs passages manqués
# n'en font qu'un.
JOB_DEFAULTS = {"coalesce": True, "max_instances": 1, "misfire_grace_time": 60}

def setup_schedules(self, scheduled_jobs, job_executor):
    self._scheduler = AsyncIOScheduler(job_defaults=dict(JOB_DEFAULTS))
    ...

def start(self):
    self._loop = asyncio.new_event_loop()
    self._loop_thread = threading.Thread(
        target=self._run_event_loop, daemon=True, name="apscheduler-loop"
    )
    self._loop_thread.start()
    # configure() réinitialise TOUT : repasser job_defaults,
    # sinon la tolérance retombe à 1 s.
    self._scheduler.configure(event_loop=self._loop, job_defaults=dict(JOB_DEFAULTS))
    self._call_in_loop(self._scheduler.start)
```

Deux tests, qui échouent sans le correctif, le verrouillent (paramètres conservés après démarrage ; boucle bloquée 3 s sans passage sauté). Côté exploitation : `docker logs --since 1h <worker> | grep -c "was missed"` doit rester à 0.

Le fond du problème est plus général : des jobs asynchrones qui font des appels bloquants retardent la boucle de tous les autres. La tolérance de 60 s rend ces retards inoffensifs ; elle ne dispense pas de sortir les appels bloquants de la boucle.

---

## 🔒 Un seul planificateur actif : verrou Redis et garde-fou

Sortir le planificateur de l'API ne suffit pas. Chaque worker planifie toutes les tâches dans son APScheduler en mémoire, et `max_instances=1` ne vaut **qu'à l'intérieur d'un processus**. Deux workers dans le même environnement, et chaque job s'exécute deux fois.

### Le verrou de direction

Entre les workers d'un même environnement, une clé Redis `scheduler:leader` désigne le seul qui planifie :

- prise avec `SET NX`, **TTL 60 s**, renouvelée **toutes les 15 s** ;
- les autres workers restent **en relève** et retentent toutes les 5 s ;
- arrêt propre : le leader supprime la clé, la relève prend la main en quelques secondes ; panne : relève à l'expiration, en 60 s au plus ;
- un leader qui **perd** le verrou s'arrête (Docker le relance en relève) plutôt que de risquer deux planificateurs ;
- Redis inaccessible au démarrage : le worker planifie quand même, et le signale. C'est le seul cas où deux planificateurs peuvent coexister, accepté parce que le déploiement normal n'a qu'un worker.

```mermaid
sequenceDiagram
    participant W1 as Worker A
    participant R as Redis
    participant W2 as Worker B
    W1->>R: "SET scheduler:leader A NX EX 60"
    R-->>W1: "OK : leader, démarre APScheduler"
    W2->>R: "SET scheduler:leader B NX EX 60"
    R-->>W2: "nil : relève, réessaie toutes les 5 s"
    loop "toutes les 15 s"
        W1->>R: "WATCH, GET puis EXPIRE 60"
    end
    Note over W1: "arrêt (SIGTERM) ou panne"
    W1->>R: "DEL si détenteur = A (arrêt propre)"
    W2->>R: "SET scheduler:leader B NX EX 60"
    R-->>W2: "OK : B prend la main"
```

Le renouvellement vérifie, dans une transaction `WATCH` / `MULTI`, que le détenteur est toujours soi-même avant de prolonger la clé. Une erreur Redis passagère ne fait pas abdiquer tant que le verrou n'a pas pu expirer du point de vue du leader (dernier renouvellement réussi il y a moins de 60 s).

Nous avons écarté un verrou **par exécution** : il répartit la charge, mais oblige à gérer horloges et durées de verrou. Un seul planificateur suffit ici.

### Le garde-fou de configuration

Le verrou ne règle pas le cas le plus dangereux : la préproduction **lit les bases de production**, mais a son propre Redis. Si son planificateur était activé, les jobs de production tourneraient deux fois (rappels en double, purges concurrentes), et aucun verrou ne pourrait les départager.

D'où un garde-fou sur la configuration : un worker hors production (`APP_ENV` ≠ `production`) branché sur les bases de production ne démarre pas son planificateur. Il passe en mode inactif avec un motif de blocage, affiché dans la console. Un forçage d'urgence existe (`SCHEDULER_ALLOW_PRODUCTION_DATA=true`) pour le jour où le worker de production est indisponible.

```python
def production_data_guard(app_env: str, couchdb_suffix: str, allow: bool) -> str | None:
    """Motif de blocage du planificateur, ou None s'il peut démarrer."""
    env, suffix = app_env.strip().lower(), couchdb_suffix.strip().lower()
    if env == "production" or suffix != "prod":
        return None
    if allow:
        log.warning("Scheduler on production data from a non-production worker: jobs may run twice")
        return None
    return f"Planificateur bloqué : APP_ENV={env} utilise les bases de production"
```

---

## 📣 Alerter sans inonder : ntfy, e-mail et dédup sur 24 h

Un job qui échoue dans un worker que personne ne regarde, c'est un rappel non envoyé que l'on découvre par un utilisateur. Le worker alerte donc l'équipe d'exploitation selon la classe du job :

| Classe | Exemples | Alerte |
|---|---|---|
| Important | rappels d'abonnement et d'invitation, notifications, alertes de santé | ntfy + e-mail à chaque **échec** |
| Lourd | analyse des repas, rapports, synchronisation des données de santé | ntfy + e-mail à chaque **échec** |
| Lourd **et rare** | rapports, maintenance de base | confirmation de **succès** en plus |
| Autres | — | ntfy sur exception seulement |

ntfy reçoit un message sur le topic d'exploitation, l'e-mail part vers une liste d'adresses en variable d'environnement (vide = ntfy seul). L'envoi est **best-effort** : une alerte qui échoue ne fait jamais échouer le job ni ne masque l'incident d'origine.

La première version notifiait aussi les succès de **tous** les traitements lourds, avec une dédup « journalière » : l'identifiant de l'événement est un hachage de `job + jour`. Le lendemain du déploiement, à partir de midi, un e-mail « traitement lourd terminé : analyse des repas » toutes les 5 à 15 minutes.

Deux erreurs combinées :

1. le job d'analyse des repas tourne **chaque minute** : confirmer son succès n'a pas de sens, un succès attendu n'est pas une alerte ;
2. la clé de dédup était bien journalière, mais elle était posée dans Redis avec la **fenêtre par défaut du gestionnaire de notifications : 600 s**. Passé dix minutes, la clé expirait et le message repartait.

```python
class Notification(BaseModel):
    # Fenêtre de dédup propre au type (s) ; None = fenêtre par défaut (600 s).
    dedup_ttl_seconds: ClassVar[int | None] = None

class OpsTaskFailed(Notification):
    # source_event_id journalier : la dédup doit couvrir la journée.
    dedup_ttl_seconds: ClassVar = 24 * 3600

# Dans le cache de dédup
was_set = await redis.set(key, "1", nx=True, ex=ttl_seconds or self._ttl)
```

Les succès ne sont plus confirmés que pour les rapports et la maintenance de base, qui tournent au plus une fois par jour. Les échecs des jobs importants et lourds restent tous alertés, au plus une fois par job et par jour. Un test vérifie maintenant que la fenêtre de dédup des alertes d'exploitation couvre bien 24 h : l'identifiant journalier et la durée de la clé doivent aller ensemble.

---

## 📊 Le tableau de bord des jobs dans la console d'admin

Restait la question posée à chaque incident : « le worker tourne-t-il, et qu'a-t-il fait ? », sans autre réponse que `docker logs`. Nous avons construit une page « Jobs » dans la console d'administration interne, sur le modèle de Laravel Horizon (Celery et Flower avaient été écartés).

```mermaid
flowchart LR
    W["Worker<br/>(thread principal, 1 s)"] -->|"signe de vie toutes les 30 s<br/>(TTL 120 s)"| R[("Redis")]
    R -->|"demandes : lancer,<br/>désactiver, réactiver"| W
    W -->|"une mesure par exécution"| M[("Base de mesures<br/>vues _design/jobs")]
    API["API d'admin"] --> R
    API --> M
    C["Console d'admin"] --> API
```

Les choix principaux :

- **Le signe de vie est publié par le thread principal** du worker, pas par un job. Un job qui bloque la boucle asyncio ne fait donc pas croire à un worker mort. Il porte le rôle (`leader`, `standby`, `idle`), un éventuel motif de blocage et la liste **réelle** des planifications avec leur prochain passage.
- **Les actions sont exécutées par le worker, jamais par l'API.** « Lancer maintenant » ajoute une planification ponctuelle (`DateTrigger`) dans le worker, refusée si une exécution du même job est en cours. La désactivation est stockée dans un hachage Redis sans expiration, relu au démarrage : elle survit aux redémarrages.
- **Les synthèses viennent de vues CouchDB** : avec plus de cent mille mesures en production, relire les documents à chaque affichage ne tenait pas.
- **Les échecs ne sont plus masqués.** Plusieurs jobs (analyse des repas, rappels de rendez-vous, alertes de santé, rétention) interceptaient leurs erreurs et étaient comptés « réussis ». Un résultat `{"status": "failed"}` est désormais enregistré en échec, et une exécution annulée pour dépassement l'est aussi, avec le motif `Timeout`.
- **Aucune donnée personnelle** : les messages d'erreur sont filtrés (e-mails, téléphones, identifiants) et tronqués.
- **Origine des exécutions** : chaque mesure porte l'environnement et l'instance du worker. La page signale l'anomalie si deux environnements écrivent dans la même base de mesures.
- **Production verrouillée** : les trois actions restent possibles, mais exigent de ressaisir le nom du job et un motif, tracés dans l'audit.

La page signale aussi « aucun worker » et « plusieurs workers » ; depuis le verrou, cette anomalie ne compte que les **leaders**.

---

## ⚖️ Ce que ça ne règle pas

Ce schéma a des limites de conception, à garder en tête si vous le reprenez :

- **Redis devient un point de coordination.** Si le worker choisit de planifier quand Redis est inaccessible (raisonnable avec un seul worker), il faut accepter qu'avec plusieurs workers deux planificateurs puissent coexister pendant cette fenêtre. Un état stocké dans Redis sans expiration (désactivations) disparaît avec un `FLUSHDB` : affichez l'état réel plutôt que l'état supposé.
- **Un seul planificateur, ce n'est pas du partage de charge.** Avec `max_instances=1`, un job lent retarde son propre passage suivant, et des appels bloquants dans des coroutines retardent tous les jobs de la boucle. Une tolérance de retard masque le symptôme ; la vraie correction est de sortir ces appels de la boucle (`asyncio.to_thread`, client asynchrone).
- **Un garde-fou fondé sur la configuration ne vaut que ce que vaut la configuration.** Il protège contre l'oubli, pas contre une variable mal renseignée : vérifiez-la au déploiement.
- **Un verrou de planificateur ne rend pas les jobs idempotents.** Il évite le double planificateur, pas un relancement manuel ni un job interrompu à mi-chemin : les jobs qui envoient des messages gagnent à marquer ce qu'ils ont déjà traité.
- **Une classification des jobs en dur** (important, lourd) se maintient avec l'équipe d'exploitation, sinon un nouveau job critique échoue en silence.

---

## ✅ À retenir

- [ ] Le planificateur ne vit **que dans un worker dédié** ; l'API n'en démarre jamais, même « par défaut pour le dev ».
- [ ] Pas de `asyncio.sleep` long dans `BackgroundTasks` : elles s'exécutent en série. Une expiration se vérifie à l'usage, une purge se planifie.
- [ ] Un worker sans planificateur reste actif en mode inactif : un `exit(0)` sous `restart: unless-stopped` est une boucle de redémarrage.
- [ ] Pas d'`asyncio.get_event_loop()` dans le thread principal d'un worker : `time.sleep` suffit.
- [ ] Sous APScheduler 3, **repasser `job_defaults` à `configure()`**, sinon `misfire_grace_time` retombe à 1 s. Surveiller `was missed` dans les journaux.
- [ ] Un id unique par planification : `replace_existing=True` écrase silencieusement les autres.
- [ ] Un verrou Redis (`SET NX` + TTL + renouvellement) pour n'avoir qu'un planificateur par environnement ; un leader qui perd le verrou s'arrête.
- [ ] Un garde-fou de configuration quand deux environnements partagent les mêmes données mais pas le même Redis.
- [ ] La fenêtre de dédup des alertes doit couvrir la période de l'identifiant (24 h pour une clé journalière). Pas de confirmation de succès pour un job qui tourne chaque minute.
- [ ] Un tableau de bord qui lit ce que **le worker annonce**, pas une configuration recalculée ailleurs, et des échecs qui ne sont plus comptés comme des succès.

Pour la manière de servir l'API elle-même dans des conteneurs, voir [FastAPI sur Kubernetes : l'anti-pattern Gunicorn](/blog/fastapi-kubernetes-anti-pattern-gunicorn-uv) ; pour ntfy en auto-hébergement, [l'architecture du homelab](/blog/architecture-homelab-docker-traefik-ofelia-umami-ntfy).
