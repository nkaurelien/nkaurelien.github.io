---
id: basculer-couchdb-replication-native-sans-coupure
status: published
title: "Changer de CouchDB en production : la réplication native, un drapeau de bascule et douze minutes d'arrêt des écritures"
date: 2026-12-02
categories: [DevOps, Docker, Infrastructure, Backend]
tags: couchdb, replication, migration, ansible, docker, logstash, mango, iac, securite
excerpt: "Une base CouchDB installée à la main sur l'hôte d'un côté, un cluster monté hors IaC de l'autre, et des données de santé à ne pas perdre. On a monté une instance neuve à côté, recopié par la réplication native, préparé la bascule des clients derrière un seul drapeau Ansible : douze minutes sans écriture par région, aucun document perdu, puis rotation des secrets, mise hors service des anciennes bases et index Mango pour finir les full scans."
lang: fr
---

# Changer de CouchDB en production : la réplication native, un drapeau de bascule et douze minutes d'arrêt des écritures

*Migrer une base, c'est rarement copier des données. C'est surtout retrouver tous ceux qui s'y connectent, décider dans quel ordre on les arrête, et garder une porte de sortie. Retour d'expérience sur le remplacement de CouchDB dans deux régions d'une plateforme de télésanté.*

---

## 🧩 Le point de départ : deux régions, deux installations, aucune pareille

La plateforme tourne dans deux régions, chacune sur son serveur, avec CouchDB comme base documentaire (profils FHIR, rendez-vous, données IoT des capteurs). Sur le papier, les deux régions sont identiques. En pratique :

| | Région A | Région B |
|---|---|---|
| Forme | CouchDB 3.5.2 installé en **snap sur l'hôte** | **cluster conteneurisé** 3 nœuds (CouchDB 3.4.2), monté à la main hors IaC |
| Écoute | `0.0.0.0:5984` | ports publiés sur `0.0.0.0` |
| Comment les backends le joignaient | l'**IP publique du serveur**, en HTTP | une **IP de conteneur codée en dur** |

Un audit d'exposition a fait ressortir le reste :

- le snap suivait `latest/stable` avec un rafraîchissement automatique **quatre fois par jour** : une montée de version, majeure comprise, et un redémarrage non planifié de la base de production pouvaient arriver à tout moment. Premier geste, avant toute migration : `snap refresh --hold couchdb` ;
- d'après les journaux, **les seuls clients légitimes étaient des conteneurs locaux** ; les IP publiques étaient des scanners, refusés en 401. Le port public ne servait à personne ;
- l'IP de conteneur codée en dur côté région B changerait à la prochaine recréation du nœud.

L'objectif était donc la **parité** : même instance conteneurisée, gérée par le même rôle Ansible, dans les deux régions, sur un réseau Docker dédié, sans port public.

---

## 🏗️ Étape 1 : une instance neuve à côté, jamais à la place

On n'a **pas** adopté le cluster existant de la région B. Le rôle Ansible avait un nom de projet Compose par défaut… identique à celui du cluster monté à la main. Lancer le rôle avec ses valeurs par défaut aurait **repris ses conteneurs et ses volumes**. On a créé une instance au nom de projet distinct, à côté des bases en service, dans les deux régions.

```mermaid
flowchart LR
    subgraph Avant["Avant"]
        B1["Backends"] -->|"IP publique:5984<br/>ou IP de conteneur"| Old["Ancienne base<br/>(snap ou cluster manuel)"]
        L1["Logstash"] --> Old
    end
    subgraph Apres["Après"]
        B2["Backends"] -->|"http://couchdb:5984"| N0["Nœud 0<br/>alias couchdb"]
        L2["Logstash"] -->|"http://couchdb:5984"| N0
        N0 --- N1["Nœud 1"]
        N0 --- N2["Nœud 2"]
        Ops["Console admin"] -->|"tunnel + accès authentifié"| P["127.0.0.1:10020"]
        P --> N0
    end
```

Les choix qui comptent :

- **Réseau Docker dédié** : seuls les clients de CouchDB le rejoignent, pas le réseau partagé par tous les autres services. Le nœud 0 y porte l'alias réseau `couchdb` : `COUCHDB_URL=http://couchdb:5984` reste stable quelle que soit la recréation des conteneurs. Fin des IP codées en dur.
- **Ports publiés sur `127.0.0.1` seulement.** On les a ouverts **temporairement** sur toutes les interfaces le temps de tester le cluster vide (création de base, document, pièce jointe, vue, requête Mango, lecture sur les trois nœuds), puis refermés le jour même avant la moindre copie de données :

```yaml
# inventaire de la région : une variable, un redéploiement
couchdb_cluster_project: nouvelle-instance-couchdb   # surtout pas le défaut du rôle
couchdb_cluster_port_base: "1002"                    # nœuds sur 10020-10022
couchdb_cluster_bind_host: "127.0.0.1"               # était 0.0.0.0 pendant le test
```

- **Même compte admin dans les deux régions, mot de passe distinct par région.** Le nom d'utilisateur commun simplifie les scripts et la documentation ; le secret, lui, ne se partage pas entre régions. La région B a gardé les identifiants de son ancien cluster, pour que `COUCHDB_URL` ne change que d'hôte ; la région A a reçu un mot de passe neuf.

Détail de rôle : l'entrypoint de l'image impose le propriétaire `5984` à `local.ini`. Copié avec un autre propriétaire, le fichier paraissait changé à chaque déploiement et Ansible redémarrait les trois nœuds à chaque fois. Copier avec `owner: "5984"` a suffi.

---

## 🔁 Étape 2 : copier par réplication native, pas par fichiers

Trois options pour remplir l'instance neuve :

| Méthode | Problème |
|---|---|
| Copier le répertoire de données | le nom du nœud (`couchdb@…`) est inscrit dans `_nodes` et dans la carte des shards : si le nom diffère, on obtient des **bases vides** |
| Scripts maison export → import (JSON, pièces jointes en base64) | **révisions perdues**, erreurs ignorées, `_security` non copiés |
| **`_replicate` natif** | c'est le CouchDB cible qui tire : documents avec leurs révisions, pièces jointes, design docs. Une relance ne copie que la différence |

La réplication native a gagné, avec un script autour pour ce qu'elle ne fait pas : créer les bases, copier les `_security`, et **vérifier**. Le script (bibliothèque standard Python, lancé sur le serveur) lit les mots de passe sur l'entrée standard, jamais en argument. Le cœur, simplifié :

```python
def replicate_db(src, tgt, db, source_from_target):
    tgt.req("PUT", f"/{q(db)}", ok=(201, 202, 412))            # 412 : la base existe déjà
    tgt.req("PUT", f"/{q(db)}/_security", src.get(f"/{q(db)}/_security"))  # non répliqué
    body = {"source": endpoint(source_from_target, db, src),   # la source vue par la cible
            "target": endpoint("http://127.0.0.1:5984", db, tgt)}
    _, payload = tgt.req("POST", "/_replicate", body, timeout=3600)
    if payload.get("no_changes"):
        return 0, 0          # sinon `history` décrit la session PRÉCÉDENTE
    h = payload["history"][0]
    return h["docs_written"], h["doc_write_failures"]
```

La vérification compare, base par base, la **révision gagnante et les condensés des pièces jointes** de chaque document (`_all_docs?include_docs=true`, paginé), plus le nombre de documents et l'égalité des `_security`. Le script sort en erreur s'il reste un seul écart.

Les pièges rencontrés :

- **Deux adresses pour la source.** Le script parle à la source depuis l'hôte (`127.0.0.1:5984`), mais c'est le conteneur cible qui réplique : il faut lui donner l'adresse de la source **vue depuis le conteneur**. Côté région B, le pare-feu de l'hôte bloquait le trafic conteneur → hôte : on a relié temporairement les nœuds neufs au réseau de l'ancien cluster (`docker network connect`), puis déconnectés après la bascule.
- **`no_changes` trompeur.** Quand il n'y a rien à copier, `_replicate` répond `no_changes: true` et renvoie l'historique de la session précédente. Le compteur mentait.
- **Lent en séquentiel.** Le démarrage de chaque réplication coûte plus que la copie d'une petite base : en parallélisant par base (`xargs -P 8 … --db {}`), un rattrapage de 85 bases est passé de une vingtaine de minutes à 1 min 30.
- **« Zéro écart » n'a de sens qu'écrivains arrêtés** : tant que la source vit, les bases IoT montrent des écarts.

La même fonction est exposée dans un petit outil d'administration web, publié en local derrière un accès authentifié.

---

## 🚦 Étape 3 : toute la bascule derrière un seul drapeau

Le changement le plus risqué n'est pas la copie : c'est la **bascule des clients**. On l'a préparée entièrement dans l'IaC, derrière un interrupteur `couchdb_clients_cutover`, à `false` par défaut. Tant qu'il est à `false`, un déploiement ne change rien. À `true`, il :

- ajoute le réseau dédié aux services backend (API, worker, passerelle, MCP) dans le Compose rendu ;
- réécrit `COUCHDB_URL` dans les fichiers d'environnement existants, avec une copie de sauvegarde ;
- bascule le Logstash qui écrit les données IoT vers le réseau dédié et les identifiants du nouveau cluster.

```yaml
# group_vars/all.yml
couchdb_clients_cutover: false

# rôle applicatif : les env existants ne sont pas re-templatisés, on force la ligne
- name: "CouchDB — COUCHDB_URL vers http://couchdb:5984 (réseau dédié)"
  ansible.builtin.lineinfile:
    path: "{{ item }}"
    regexp: '^COUCHDB_URL='
    line: "COUCHDB_URL=http://{{ couchdb_cluster_user | urlencode }}:{{ couchdb_cluster_password | urlencode }}@couchdb:5984/"
    backup: true                 # retour arrière = remettre ce fichier et redéployer
  loop:
    - "{{ env_dir }}/env.{{ app_env }}"
    - "{{ release_dir }}/backends/env.{{ app_env }}"   # la copie que lisent vraiment les conteneurs
  no_log: true
  when: couchdb_clients_cutover | bool
```

Un piège de précédence Ansible : posé dans les variables de groupe **de l'inventaire**, le drapeau était écrasé par le défaut de `group_vars/all.yml` du playbook, qui l'emporte. Il a fallu le mettre dans le `group_vars/` du playbook, à côté du défaut.

### Logstash, le client qu'on oublie

Deux familles de Logstash parlaient à CouchDB, dans chaque région, et elles ne se basculent pas de la même façon :

| | Logstash IoT (géré par l'IaC) | Logstash d'analyse (plus ancien, hors IaC) |
|---|---|---|
| Sens | **écrit** : bus de messages → CouchDB | **lit** : flux `_changes` → Elasticsearch |
| Pendant l'arrêt | le bus garde les messages tant que le consommateur est arrêté | rien ne se perd, mais… |
| Piège | les ports en `127.0.0.1` ne sont pas joignables depuis un conteneur par la passerelle : il doit rejoindre le réseau dédié | la **séquence `_changes` est propre à chaque cluster** : celle enregistrée n'a aucun sens sur le nouveau |

Pour le lecteur, on a écrit dans son fichier de séquence l'`update_seq` de la base cible, relevé **après** le rattrapage final : les documents copiés étaient déjà indexés depuis l'ancienne base. Repartir de zéro n'aurait pas créé de doublons (identifiants Elasticsearch déterministes, construits à partir de l'`_id` CouchDB), mais aurait réindexé toute la base.

### Le déroulé, par région

```mermaid
sequenceDiagram
    participant Ops as Opérateur
    participant W as Écrivains (backends, Logstash)
    participant Old as Ancienne base
    participant New as Nouvelle instance
    Ops->>W: 1. Arrêt (heure creuse)
    Ops->>New: 2. Rattrapage final (replicate.py, 8 en parallèle)
    New->>Old: _replicate : différence seule
    Ops->>Ops: Vérification : aucun écart exigé
    Ops->>New: 3. couchdb_clients_cutover: true + déploiement
    Ops->>W: 4. Recréation sur le réseau dédié
    W->>New: http://couchdb:5984
    Ops->>Old: 5. Arrêt sans suppression (retour arrière possible)
```

Résultat : dans chaque région, **douze minutes** entre l'arrêt des écrivains et leur reprise. Le rattrapage final a donné **203 bases identiques sur 203** dans une région et **213 sur 213** dans l'autre. Les fichiers d'environnement d'avant la bascule ont été gardés, l'ancienne base arrêtée mais pas supprimée, et le retour arrière écrit avant de commencer : recopier vers l'ancienne base ce qui a été écrit depuis (le même script, dans l'autre sens), remettre les anciens fichiers, drapeau à `false`, redéployer.

Après coup, une sonde de disponibilité surveille `/_up` de chaque région (réponse sans authentification si le nœud 0 est vivant).

---

## 🔑 Après la bascule : rotation des secrets

Après la migration, on a harmonisé les noms des fichiers de secrets entre régions (vérification **par empreinte** que les valeurs ne changeaient pas), puis fait tourner le mot de passe admin de la région qui avait gardé ses anciens identifiants.

Trois choses qu'on ignorait avant de le faire :

1. **Un redéploiement ne change pas le mot de passe.** L'image CouchDB n'écrit le compte admin (`COUCHDB_USER` / `COUCHDB_PASSWORD`) qu'au **premier** démarrage. Changer le `.env` puis redéployer ne fait rien. Il faut passer par l'API de configuration, nœud par nœud : nœuds 1 et 2 d'abord, nœud 0 en dernier, puisque c'est lui qui authentifie la requête.

   ```http
   PUT /_node/<nœud>/_config/admins/<utilisateur>
   Content-Type: application/json

   "nouveau-mot-de-passe"
   ```

2. **`GET /_session` en authentification Basic répond 401 même avec le bon mot de passe.** Vérifier sur `/_membership` ou `/_all_dbs`, sinon on croit à un échec et on recommence.
3. **Recenser les clients en cherchant la valeur, pas le nom de variable.** `grep -rlF -f <fichier du secret>` sur le serveur et `docker inspect` des variables d'environnement, sans jamais afficher le secret. On a trouvé le mot de passe en clair dans des pipelines Logstash, là où aucune variable `COUCHDB_PASSWORD` n'apparaissait.

La rotation coûte **2 à 5 minutes d'indisponibilité** des backends, entre le changement dans CouchDB et la recréation des clients. Deux détails allongent ce délai si on ne les prépare pas : `docker restart` ne relit pas `env_file` (il faut recréer le conteneur), et un `docker compose up --force-recreate` sur un Compose antérieur à la bascule recrée le conteneur **sans** le réseau dédié. Le backend échoue alors en `Temporary failure in name resolution` sur `couchdb` jusqu'au `docker network connect`. On a donc vérifié, avant de toucher au mot de passe, que le Compose rendu déclarait bien le réseau.

---

## 🗄️ Mise hors service des anciennes bases

Les anciennes bases sont restées **arrêtées deux semaines**, conteneurs en `restart=no`, volumes intacts, pour le retour arrière. Ensuite, dans l'ordre :

1. **Vérifier que plus rien ne s'en sert** : aucune connexion établie sur les anciens ports (`ss -tn state established`), tous les clients sur `couchdb:5984`, nouvelle instance saine (`/_membership` = 3 nœuds).
2. **Archiver chaque volume à froid**, avec un conteneur éphémère qui le monte en lecture seule, et refuser de le faire si un conteneur l'utilise encore :

   ```bash
   D=/var/backups/docker/couchdb-decommission-<date>
   mkdir -p "$D" && chmod 700 "$D"
   for v in <volumes>; do
     [ "$(docker ps -q --filter volume=$v | wc -l)" -eq 0 ] || exit 1
     docker run --rm -v "$v":/volume_data:ro -v "$D":/backup alpine:3.20 \
       tar czf "/backup/$v.tar.gz" -C /volume_data .
     tar -tzf "$D/$v.tar.gz" > /dev/null
   done
   chmod 600 "$D"/*.tar.gz && (cd "$D" && sha256sum *.tar.gz > SHA256SUMS)
   ```

3. **Supprimer par noms explicites** (`docker rm`, `docker volume rm`), après `sha256sum -c`. Jamais de `prune`.
4. **Écrire la restauration** : l'archive ne contient que l'état au jour de la bascule.

Pour le snap, `snap stop` puis `snap disable` fonctionnent malgré le `--hold`, et on n'a surtout pas levé ce gel pendant la migration : une montée de version au milieu d'une réplication, c'est la dernière chose qu'on veut.

---

## 🔎 Bonus : la migration a révélé des full scans

Une fois les clients sur la nouvelle instance, on a regardé de plus près les requêtes de la console d'administration. Deux problèmes, sans lien avec la migration, mais qu'on a enfin vus.

**Un chemin pointé ne traverse pas les tableaux.** La recherche d'un médecin par nom ne renvoyait rien : en Mango, `name.family` ne descend pas dans un tableau, or en FHIR `name` est une **liste** de `HumanName`. Un contournement précédent chargeait tous les praticiens en mémoire pour filtrer en Python. Le bon sélecteur utilise `$elemMatch`, et échappe la saisie avant de la mettre dans une expression régulière :

```python
needle = f"(?i){re.escape(query)}"
selector = {"$and": [
    {"resourceType": "Practitioner"},
    {"$or": [
        {"name": {"$elemMatch": {"family": {"$regex": needle}}}},
        {"name": {"$elemMatch": {"given": {"$elemMatch": {"$regex": needle}}}}},
        {"telecom": {"$elemMatch": {"system": "email", "value": {"$regex": needle}}}},
    ]},
]}
```

**Un index ne sert que si son premier champ est dans le sélecteur.** Les index existants commençaient par `email` ou `phoneNumber` : inutilisables pour un sélecteur `{resourceType: "Practitioner"}`. `_explain` le confirmait : chaque page de liste et chaque frappe de recherche parcouraient `_all_docs`, toute la base. Un index JSON ne sait ni servir un `$regex` ni indexer un tableau FHIR ; on a donc ajouté le seul index qui réduit les candidats :

```python
PatientEntity.create_index(fields=["resourceType"], name="resourcetype-index")
```

| Requête (`_explain`) | Avant | Après |
|---|---|---|
| Recherche de médecins par nom | `_all_docs` | `resourcetype-index` |
| Liste des médecins | `_all_docs` | `resourcetype-index` |
| Liste des patients | `_all_docs` | `resourcetype-index` |

---

## ⚠️ Ce que ça ne règle pas

- **La disponibilité pendant la bascule.** Douze minutes sans écriture, ce n'est pas zéro. Une bascule sans aucun arrêt demanderait une réplication continue et la gestion des conflits de révision ; pour notre volume, l'heure creuse suffisait.
- **Les clients hors IaC.** Le Logstash d'analyse, monté à la main, a été rebranché à la main. Un drapeau de bascule ne voit que ce que l'IaC décrit.
- **Les index Mango ne remplacent pas une vue.** `$regex` et `$elemMatch` sur tableaux restent des filtres après lecture ; à grand volume, il faut une vue map/reduce ou un moteur de recherche.

---

## ✅ À retenir

- Créer l'instance neuve **à côté**, avec un nom de projet qui ne peut pas reprendre l'ancienne. Vérifier les valeurs par défaut du rôle avant le premier lancement.
- Réseau Docker dédié, alias stable (`couchdb`), ports en `127.0.0.1`. Un port ouvert « pour tester » se referme **avant** la copie des données.
- Copier par **`_replicate`**, pas par fichiers ni par export JSON. Copier `_security` à part. Vérifier révision gagnante et pièces jointes, document par document.
- Mettre toute la bascule des clients derrière **un drapeau**, à `false` par défaut, avec sauvegarde des fichiers modifiés. Vérifier la précédence des variables.
- Lister **tous** les clients, Logstash compris : une séquence `_changes` ne se transpose pas d'un cluster à l'autre.
- Rotation du mot de passe admin : API de configuration nœud par nœud, nœud 0 en dernier, vérification sur `/_membership` et non `/_session`.
- Après la migration, passer les requêtes à `_explain` : un index Mango dont le premier champ n'est pas dans le sélecteur n'existe pas.

Voir aussi : [les sauvegardes d'une base vivante](/blog/sauvegardes-restic-dump-base-vivante-matrice-decision).
