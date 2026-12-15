---
id: journal-audit-elasticsearch-moindre-privilege-alerte-chaque-minute
status: published
title: "Journal d'audit dans Elasticsearch : moindre privilège, et une alerte qui sonnait toutes les minutes"
date: 2026-12-09
categories: [Backend, DevOps, Sécurité, Télésanté]
tags: audit, elasticsearch, couchdb, changes-feed, moindre-privilege, ilm, observabilite, tests, hds, python
excerpt: "Le journal d'audit d'une plateforme de télésanté vivait dans CouchDB ; la recherche devait passer par Elasticsearch. Une fois l'indexeur branché, avec un compte découpé au plus juste, les index se sont remplis sans un échec… et une alerte de retard s'est mise à partir toutes les minutes. La cause : deux séquences CouchDB comparées comme des chaînes."
lang: fr
---

# Journal d'audit dans Elasticsearch : moindre privilège, et une alerte qui sonnait toutes les minutes

*Brancher un indexeur, c'est trois variables d'environnement. Le mettre en production proprement, c'est décider ce qui fait foi, qui a le droit d'écrire où, et vérifier que l'alerte de retard mesure un vrai retard. Retour d'expérience sur une plateforme de télésanté déployée dans deux régions.*

---

## 🧩 La preuve et la copie

Sur une plateforme qui manipule des données de santé, le journal d'audit répond à une question : **qui a fait quoi, sur quel dossier, quand, avec quel résultat**. Il doit être complet, inaltérable, conservé longtemps, et aussi interrogeable : filtrer par praticien, par patient (identifiant haché), par action ou par période, sans attendre une minute par requête.

Ces deux exigences tirent dans des directions opposées. On les a séparées :

| | CouchDB (partitions mensuelles) | Elasticsearch (index mensuels) |
|---|---|---|
| Rôle | **la preuve** | **l'index de recherche** |
| Écriture | append-only, une base par mois et par domaine | copie asynchrone, upsert par identifiant |
| Conservation | durée légale, puis archivage froid | 13 mois (politique ILM) |
| Si on le perd | incident grave | on réindexe depuis CouchDB |

Tout ce qui suit découle d'une règle : **Elasticsearch n'est qu'une copie reconstructible**. Sa panne dégrade la recherche, qui repasse en lecture directe des partitions CouchDB. Elle ne bloque jamais une écriture d'audit et n'en perd aucune.

---

## 🏗️ L'indexeur : un flux `_changes`, un checkpoint, un seul écrivain

L'indexeur est un job planifié qui tourne dans le worker, pas dans l'API, toutes les 30 secondes. Vue d'ensemble des acteurs et de ce que chacun fait (les numéros renvoient aux étapes du diagramme de séquence qui suit) :

```mermaid
flowchart TB
    API["API<br/>(écrit l'audit, cherche)"]
    W["Worker<br/>(job toutes les 30 s)"]
    P[("Partitions CouchDB<br/>domaine-audit-AAAA-MM<br/><b>la preuve</b>")]
    ES[("Elasticsearch<br/>audit-events-AAAA.MM<br/><b>la copie</b>")]
    S[("Base d'état<br/>un checkpoint par partition")]
    API -->|"① écrit"| P
    API -->|"⑧ cherche"| ES
    API -.->|"repli"| P
    W -->|"③ lit les changements"| P
    W -->|"⑤ indexe en bulk"| ES
    W -->|"② lit · ⑦ avance la position"| S
```

Le même cycle, dans l'ordre exact des échanges :

```mermaid
sequenceDiagram
    autonumber
    participant API as API
    participant P as Partitions CouchDB<br/>(domaine-audit-AAAA-MM)
    participant W as Worker<br/>(job toutes les 30 s)
    participant S as Base d'état<br/>(checkpoints)
    participant ES as Elasticsearch<br/>(audit-events-AAAA.MM)
    API->>P: écrit l'événement (append-only)
    W->>S: lit le checkpoint de la partition
    W->>P: _changes?since=checkpoint&limit=1000
    P-->>W: lot d'événements + last_seq
    W->>ES: bulk upsert (_id = id CouchDB)
    ES-->>W: OK
    W->>S: enregistre last_seq (seulement après le OK)
    API->>ES: recherche
    Note over API,P: si ES est indisponible, la recherche relit les partitions CouchDB
```

1. L'API écrit l'événement dans la partition CouchDB du mois : c'est la preuve, et la seule écriture synchrone.
2. À chaque tick, le worker lit où il s'était arrêté pour cette partition.
3. Il demande à CouchDB les changements depuis ce point, par lots de 1 000.
4. CouchDB renvoie le lot et la nouvelle position (`last_seq`).
5. Le worker envoie le lot à Elasticsearch en un seul bulk, avec l'identifiant CouchDB comme identifiant de document.
6. Elasticsearch confirme.
7. Seulement alors, le worker enregistre la nouvelle position. Si l'étape 5 échoue, la position ne bouge pas et le même lot est relu au tick suivant.
8. Les recherches de l'API interrogent Elasticsearch, et relisent CouchDB en repli.

La **base d'état** est une simple base CouchDB à part, qui ne contient que des marque-pages : un document par partition d'audit, qui dit jusqu'où l'indexeur a lu.

```json
{
  "_id": "indexer-checkpoint:delegation-audit-2026-12",
  "type": "audit-indexer-checkpoint",
  "last_seq": "522-g1AAAADWeJ…",
  "events_indexed": 484,
  "updated_at": "2026-12-08T10:47:44Z"
}
```

`last_seq` est la position renvoyée par le dernier `_changes`, recopiée telle quelle et repassée en `since` au tick suivant. `updated_at` sert à mesurer le retard. Elle vit dans CouchDB plutôt que dans Elasticsearch, parce que la position décrit la source : si on vide Elasticsearch pour réindexer, il suffit de supprimer ces documents, et tout repart de zéro.

Quatre propriétés en découlent :

- **Zéro perte** : la position n'avance qu'après un bulk réussi.
- **Zéro doublon** : l'identifiant Elasticsearch est l'identifiant CouchDB ; relire un lot réécrit les mêmes documents.
- **Un seul écrivain** : le planificateur ne tourne que dans le worker. L'API, qui partage les mêmes identifiants, ne fait que chercher.
- **Rattrapage automatique** : une partition sans checkpoint est indexée en entier au premier passage. Activer l'indexeur sur des mois d'historique ne demande aucune réindexation manuelle.

Le cœur de la boucle, simplifié :

```python
while True:
    feed = source_db.changes(since=since, include_docs=True, limit=batch)
    results = feed.get("results", [])
    if not results:
        break
    actions = bulk_actions(index, results)       # ignore design docs et suppressions
    if actions:
        helpers.bulk(es, actions)                # exception ⇒ checkpoint non avancé
    new_seq = feed.get("last_seq", since)
    save_checkpoint(state_db, partition, new_seq, len(actions))
    since = new_seq
    if len(results) < batch:
        break
```

> **Pourquoi ne pas réécrire tout le fichier d'environnement ?** Le code de l'indexeur et les variables du gabarit existaient depuis des mois, mais rien n'était branché en production : le fichier d'environnement n'est généré qu'à sa **création**, et la production existait avant l'ajout des variables. La correction force les lignes dans les fichiers existants (`lineinfile`, en `no_log`), et **saute** la tâche quand le secret est absent, pour qu'un déploiement lancé depuis la CI ne retire pas les identifiants de la production. Puis on **recrée** les conteneurs : `docker restart` ne relit pas `env_file`. Le même schéma est détaillé dans [la bascule CouchDB par réplication native](/blog/basculer-couchdb-replication-native-sans-coupure).

---

## 🔐 Un compte dédié, découpé au plus juste

En développement, le backend parlait à Elasticsearch avec le superutilisateur `elastic`. En production, un backend compromis aurait eu les clés de tout le cluster : données des capteurs, index de sécurité, gestion des comptes. On a créé un rôle et un utilisateur dédiés, par le rôle Ansible qui gère déjà les autres comptes de service :

```yaml
es_service_roles:
  - name: audit_writer
    body:
      cluster: [monitor, manage_ilm, manage_index_templates]
      indices:
        - names: ["audit-events-*"]
          privileges: [create_index, auto_configure, index, create_doc, read, view_index_metadata]

es_service_users:
  - name: es_audit_writer
    password: "{{ es_audit_writer_password }}"
    roles: [audit_writer]
```

| Droit | Pourquoi |
|---|---|
| `create_index`, `auto_configure` | un index est créé chaque mois au premier événement |
| `index`, `create_doc` | upsert des événements |
| `read`, `view_index_metadata` | la recherche passe par le même compte |
| `monitor` | ping et santé du cluster côté client |
| `manage_ilm`, `manage_index_templates` | le code pose la politique de rétention et le modèle d'index au démarrage |
| **absents** : `delete_index`, `manage_security`, tout autre motif d'index | |

Les deux droits de cluster `manage_ilm` et `manage_index_templates` sont le point faible : ils sont **globaux**, le compte pourrait modifier n'importe quel modèle ou politique du cluster. Les retirer demande que l'infrastructure pose elle-même modèle et politique, et que le code tolère un 403 au démarrage. C'est une dette assumée et documentée.

### Vérifier depuis le conteneur, refus compris

Un rôle mal écrit ne produit pas d'erreur : il produit un compte qui en fait trop ou pas assez. On vérifie donc **depuis le conteneur**, avec les identifiants qu'il a réellement reçus, en demandant aussi les droits qu'on ne veut **pas** voir :

```python
call("/_security/user/_has_privileges", {
    "cluster": ["monitor", "manage_ilm", "manage_index_templates", "manage_security"],
    "index": [
        {"names": ["audit-events-*"], "privileges": ["create_index", "index", "read", "delete_index"]},
        {"names": ["sensor-data-*", ".security"], "privileges": ["read"]},
    ],
})
```

```text
authenticate: 200 es_audit_writer ['audit_writer']
cluster: {'manage_ilm': True, 'manage_index_templates': True, 'monitor': True, 'manage_security': False}
index:   {'audit-events-*': {'create_index': True, 'index': True, 'read': True, 'delete_index': False},
          'sensor-data-*': {'read': False}, '.security': {'read': False}}
```

Le script de contrôle lit le mot de passe administrateur sur l'entrée standard et affiche `ES_AUDIT_PASSWORD=<défini>` quand il liste l'environnement des conteneurs : aucune valeur secrète ne sort.

La réindexation complète **supprime puis recrée** l'index, ce que ce compte ne peut pas faire. Plutôt que de l'élargir pour un usage rare, on lance le script avec le compte administrateur, passé par un fichier d'environnement temporaire en `0600`, effacé à la sortie, jamais en argument de commande :

```bash
printf '%s\n' "$(cat secrets/es-admin-password)" | ssh serveur '
  read -r P; F=$(mktemp); trap "rm -f $F" EXIT
  printf "ES_AUDIT_USER=elastic\nES_AUDIT_PASSWORD=%s\n" "$P" > "$F"
  docker exec --env-file "$F" worker python -m scripts.reindex_audit_es --all'
```

> **Développement et production sur le même cluster.** Chaque région n'a qu'un cluster, partagé. Le préfixe d'index est donc calculé par environnement : `audit-events-*` en production et en recette, `dev-audit-events-*` ailleurs. Le compte de production n'a de droits que sur son préfixe.

> **Réseau et TLS.** Le chemin interne vers un nœud du cluster demandait la CA privée du cluster, que le client de l'application ne savait pas recevoir. On passe par le vhost HTTPS du reverse proxy, au certificat public vérifié par le système. La joignabilité se vérifie depuis le conteneur du worker (un 401 sans identifiants prouve réseau et TLS), pas depuis le poste, que la liste d'IP refuse. Le saut local entre le proxy et le cluster mérite le même contrôle : un TLS vérifié jusqu'au proxy ne dit rien de la suite.

---

## 🚨 L'alerte qui sonnait toutes les minutes

Une fois l'indexeur actif dans les deux régions, les index se sont remplis comme prévu, plusieurs mois d'historique rattrapés sans un échec. Mais le journal du worker affichait ceci, une fois par minute :

```text
Audit indexer: 14 partition(s), +0 event(s), lag=438795s, failures=0
Audit indexer: 14 partition(s), +0 event(s), lag=438854s, failures=0
Audit indexer: 14 partition(s), +0 event(s), lag=438915s, failures=0
```

Un retard de cinq jours, qui grandit d'une minute chaque minute, avec zéro événement à indexer et zéro échec. Derrière chaque ligne, une alerte ops « tâche en échec », le seuil étant de 10 minutes : **émise 1 440 fois par jour et par région**. L'incident porte un identifiant stable sur la journée, ce qui limite les notifications réellement reçues, mais le système déclarait en continu un incident qui n'existait pas.

### Ce que mesurait l'alerte

Le retard était le temps écoulé depuis le dernier avancement du checkpoint, pour chaque partition jugée « en retard ». Et « en retard » était défini ainsi :

```python
def is_stale(state_db, source_db, partition) -> bool:
    checkpoint = load_checkpoint(state_db, partition)
    if checkpoint is None:
        return True
    return checkpoint.get("last_seq") != source_db.info().get("update_seq")
```

Sur une instance CouchDB à un nœud, les séquences sont des entiers et la comparaison tient. Sur un **cluster** CouchDB 3, ce sont des chaînes **opaques** : un nombre suivi d'un encodage des positions de chaque shard, sur chaque nœud. Le `last_seq` d'un `_changes` arrivé au bout et l'`update_seq` de `GET /db` décrivent la même position, mais **pas avec la même chaîne**, ni même toujours avec le même nombre devant :

```text
partition            checkpoint        update_seq        lignes depuis le checkpoint
delegation-2026-06   2-g1AAAADTeJzL…   5-g1AAAADTeJzL…   0
delegation-2026-09   2629-g1AAAADZe…   2631-g1AAAADZe…   0
admin-2026-10        1-g1AAAADTeJzL…   1-g1AAAADTeJzL…   0   ← même début, suite différente
```

La dernière colonne est la seule qui compte : `_changes?since=<checkpoint>` ne renvoyait **aucune ligne**. Rien n'était en retard. Ces partitions étaient pourtant jugées en retard pour toujours : l'indexeur les relisait à chaque tick sans rien y trouver, et la position n'était jamais réécrite, puisque la boucle s'arrête sur un lot vide. Le « retard » mesurait simplement le temps écoulé depuis la dernière écriture dans une vieille partition.

> **Pourquoi pas un simple numéro ?** Parce qu'un cluster CouchDB n'a pas d'ordre global numéroté : chaque shard a son compteur, et la séquence opaque est justement le résumé de toutes ces positions. Un numéro global exigerait un point central qui distribue les numéros, donc un goulot et une panne unique. Les substituts ne valent pas mieux :
>
> | Substitut | Problème |
> |---|---|
> | Le nombre devant la séquence | ni exact ni strictement croissant : c'est ce bug, en pire |
> | L'horodatage des événements (« plus récent que le dernier indexé ») | horloges imparfaitement synchronisées, écritures qui arrivent dans le désordre : des événements se perdent en silence, sauf à relire une marge, réglage fragile |
> | Un compteur dans un document CouchDB | pas d'incrément atomique : conflits de révision et nouvelles tentatives sous charge |
> | **`_changes` et checkpoint opaque** | la primitive prévue pour ça : rien ne se perd, reprise après coupure ; il suffit de **ne pas comparer** la séquence |
>
> Numéroter les événements eux-mêmes, pour prouver qu'aucun n'a disparu, est un autre sujet : une chaîne de hachage par partition, qui suppose un seul écrivain par partition pour fixer l'ordre.

### La correction : demander à CouchDB, pas comparer des chaînes

```python
def is_stale(state_db, source_db, partition) -> bool:
    """Les séquences d'un cluster CouchDB sont opaques : update_seq et le last_seq
    d'un _changes à jour ne sont pas forcément la même chaîne pour une même position.
    On vérifie que _changes depuis le checkpoint renvoie réellement une ligne."""
    checkpoint = load_checkpoint(state_db, partition)
    if checkpoint is None:
        return True
    try:
        last_seq = checkpoint.get("last_seq")
        if last_seq == source_db.info().get("update_seq"):
            return False                                    # chemin rapide
        return bool(source_db.changes(since=last_seq, limit=1).get("results"))
    except Exception:
        return True                                         # dans le doute, on relit
```

Le coût est un `_changes?limit=1` par partition et par tick, négligeable. L'égalité reste comme raccourci : quand elle est vraie, la partition est à jour à coup sûr ; quand elle est fausse, on ne conclut rien sans demander.

Le test reproduit la situation de production : séquences différentes, aucune ligne depuis le checkpoint. On exige que la partition ne soit pas sélectionnée et que le retard vaille zéro.

```python
def test_old_partition_not_stale_when_seqs_differ_without_new_rows():
    source = MagicMock()
    source.info.return_value = {"update_seq": "5-g1AAAA_autre_encodage"}
    source.changes.return_value = {"results": [], "last_seq": "2-g1AAAA"}
    with patch_checkpoint({"last_seq": "2-g1AAAA", "updated_at": "2026-01-01T00:00:00+00:00"}), \
         patch_partitions([("delegation-audit", 2026, 1)], source):
        assert ("delegation-audit", 2026, 1) not in partitions_to_index(JUNE_15)
        assert indexer_lag_seconds(JUNE_15) == 0.0
```

Au moment d'écrire, le correctif est dans le code et part avec la prochaine version du backend ; l'alerte continue d'ici là.

### Pourquoi les tests ne l'avaient pas vu

Les tests d'origine passaient : leurs séquences factices étaient des entiers (`"42"` contre `"99"`). Le bug n'existait qu'avec un vrai cluster. **Un faux qui simplifie les valeurs d'une dépendance ne teste pas son contrat.** Si la documentation dit « jeton opaque », les données de test doivent ressembler à un jeton opaque.

Deux signaux auraient dû alerter avant même de lire le code :

- **un retard qui croît exactement au rythme de l'horloge**, avec zéro événement et zéro échec : un vrai retard s'accompagne d'échecs (Elasticsearch injoignable) ou de lots qui s'accumulent ;
- **la même alerte toutes les minutes sans que rien ne casse** : elle finit ignorée, et masquera la vraie le jour où elle arrivera.

La même enquête a fait remonter une étiquette de région erronée sur ces alertes, et des partitions d'audit datées du mois suivant, donc des événements horodatés dans le futur. Ni l'un ni l'autre n'était lié à l'indexeur ; les deux sont notés.

---

## ✅ La mise en service, et ce qui l'a sauvée

Pour chaque région, sans déploiement applicatif :

1. **Secret** : généré (`openssl rand -hex 24`), stocké comme valeur seule avec un `.readme` qui dit à quoi il sert et qui le lit, puis sauvegardé chiffré hors du poste.
2. **Compte Elasticsearch** : rôle et utilisateur créés par le rôle Ansible du cluster, avec un contrôle d'authentification en fin de tâche.
3. **Sauvegarde datée** des fichiers d'environnement, puis synchronisation des lignes par un playbook dédié.
4. **Recréation** de l'API et du worker.
5. **Vérification** par un script en lecture seule : variables présentes (mot de passe masqué), `authenticate: 200`, privilèges conformes **refus compris**, modèle et politique présents, index qui se remplissent, journal du worker sans échec, **retard qui retombe à zéro**.

C'est le dernier critère du point 5 qui a trouvé le bug. Sans lui, la mise en service aurait été déclarée terminée avec une alerte qui partait toutes les minutes.

> **La rétention d'Elasticsearch n'est pas la rétention légale.** L'ILM supprime les index au bout de 395 jours ; la preuve, elle, reste dans les partitions CouchDB pour la durée légale. Et l'âge ILM part de la **création** de l'index, pas de la date des événements : un mois ancien réindexé aujourd'hui vivra 395 jours à partir d'aujourd'hui. Sans conséquence pour une fenêtre de recherche, trompeur pour quiconque y verrait une politique de conservation.

---

## ⚠️ Ce que ça ne règle pas

- **Les droits globaux du compte** (`manage_ilm`, `manage_index_templates`), tant que l'infrastructure ne pose pas modèle et politique.
- **Les autres consommateurs du cluster.** Le même découpage vaut pour tout ce qui lit Elasticsearch, outils de développement et tableaux de bord compris : un compte en lecture seule par usage, jamais le superutilisateur.
- **La cohérence entre les deux stockages.** L'indexeur garantit qu'Elasticsearch rattrape CouchDB ; rien ne compare encore périodiquement les nombres de documents, partition par partition. Ce contrôle simple transformerait « reconstructible » en « vérifié ».

---

## 🎯 À retenir

- **Décider ce qui fait foi.** Le journal d'audit est la preuve ; l'index de recherche est une copie reconstructible. Checkpoint après bulk, identifiants déterministes et repli sur la source en découlent.
- **Un compte de service par usage, découpé par motif d'index.** Vérifier avec `_has_privileges` depuis le conteneur, y compris ce qui doit être refusé. Les opérations destructrices rares passent par un compte administrateur ponctuel.
- **Ne jamais comparer des séquences CouchDB de cluster.** Ce sont des jetons opaques. Pour savoir s'il reste du travail, demander `_changes?since=<checkpoint>&limit=1`.
- **Tester avec des valeurs aussi tordues que les vraies.** Un faux à séquences entières ne pouvait pas révéler le bug.
- **Une alerte continue est un bug, de l'alerte ou du système.** « Ça sonne sans arrêt sans que rien ne casse » est un incident à part entière.

Voir aussi : [les logs applicatifs, première fuite de données de santé](/blog/logs-premiere-fuite-donnees-de-sante) et [changer de CouchDB en production par la réplication native](/blog/basculer-couchdb-replication-native-sans-coupure).
