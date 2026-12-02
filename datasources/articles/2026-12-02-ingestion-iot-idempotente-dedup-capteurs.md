---
id: ingestion-iot-idempotente-dedup-capteurs
status: published
title: "Doublons de mesures IoT : rendre l'ingestion de capteurs idempotente de bout en bout"
date: 2026-12-02
categories: [Architecture, IA & Data, Backend, Télésanté]
tags: iot, idempotence, couchdb, elasticsearch, logstash, redpanda, websocket, emotibit, securite
excerpt: "Une livraison « au moins une fois » finit toujours par livrer deux fois : chaque rejeu Redpanda ou chaque recréation de Logstash ajoutait des copies de mesures patient. La réponse tient en une clé déterministe portée de bout en bout (_id CouchDB, document_id Elasticsearch), une position Logstash persistée, un job de nettoyage prudent pour le passé, et une entrée WebSocket unique, validée et authentifiée."
lang: fr
---

# Doublons de mesures IoT : rendre l'ingestion de capteurs idempotente de bout en bout

*Un pipeline de streaming ne promet presque jamais « exactement une fois ». Il promet « au moins une fois ». Tant que les écrivains font des INSERT purs, chaque rejeu devient une mesure de plus dans le dossier d'un patient.*

---

## 🧩 Le contexte : deux capteurs, un navigateur, un bus

Sur une plateforme de télésanté, le patient porte deux capteurs reliés **en Bluetooth à son navigateur** :

- un **EmotiBit** (bracelet de biosignaux : PPG pour le pouls, EDA, température cutanée, accéléromètre, gyroscope) qui émet des groupes de paquets ;
- un **BME680** (qualité de l'air : température, humidité, pression, CO₂, COV, indice IAQ) qui émet des mesures à plat.

Le portail patient est le seul émetteur : le firmware ne parle jamais à la plateforme. Le navigateur pousse les mesures par WebSocket vers un process **gateway** dédié, séparé de l'API HTTP pour qu'un plantage du streaming ne fasse pas tomber le reste. La suite :

```mermaid
flowchart LR
    B["Navigateur<br/>(BLE vers capteurs)"] -->|"WebSocket<br/>enveloppe v1"| G["Gateway<br/>(FastAPI)"]
    G -->|"produce<br/>clé patient_id"| R["Redpanda<br/>(un topic par capteur)"]
    R -->|"storage"| LS["Logstash storage"]
    R -->|"analytics"| LA["Logstash analytics"]
    LS -->|"PUT _id = dedup_key"| C[("CouchDB<br/>raw + processdata")]
    LA -->|"document_id"| E[("Elasticsearch<br/>sensor-data-*")]
    E --> K["Grafana / Kibana"]
```

Côté EmotiBit, la gateway accumule une fenêtre de paquets, calcule les métriques dérivées (fréquence cardiaque, HRV, SpO₂, EDA, détection de chute) et produit un document **processed**. Logstash le range dans CouchDB et l'éclate en une vingtaine de métriques dans Elasticsearch pour les tableaux de bord.

Selon la région et l'environnement, la voie vers Elasticsearch diffère : là où Redpanda est actif, Logstash lit le topic ; ailleurs, le backend écrit directement dans CouchDB et Logstash suit le flux `_changes` de la base. Deux chemins, donc deux façons de dupliquer.

---

## 🚧 Le symptôme : des courbes qui comptent double

Rien ne plantait. Les tableaux de bord affichaient simplement des moyennes et des volumes faux. En remontant, on a trouvé **trois sources de doublons**, toutes banales :

| Source | Mécanisme | Effet |
|---|---|---|
| **Rejeu du bus** | Rebalance de groupe Redpanda, redéploiement, livraison *at-least-once* : un message déjà traité est relu | Un second document processed, inséré avec un `_id` aléatoire |
| **Position Logstash perdue** | Le `sequence_path` du plugin `couchdb_changes` était dans la couche du conteneur | Chaque **recréation** du conteneur relisait la base depuis zéro et réindexait tout dans Elasticsearch |
| **Index sans identifiant** | La sortie Elasticsearch laissait ES générer l'id | Toute relecture, quelle qu'en soit la cause, ajoutait des documents au lieu de les remplacer |

Le point commun : **aucun écrivain n'était idempotent**. Un INSERT pur transforme n'importe quelle relecture en doublon, et dans un système distribué la relecture n'est pas une anomalie, c'est le fonctionnement normal.

Une mesure comptée deux fois fausse ce qu'un soignant lit : il fallait régler le problème en amont, pas filtrer dans Kibana.

---

## 🔑 La solution : une clé déterministe, portée partout

### 1. Calculer la clé une fois, dans le document

La règle est simple : **le même message doit toujours produire le même identifiant**, et cet identifiant doit voyager avec le document pour que chaque puits l'utilise.

```python
import hashlib

def compute_dedup_key(doc: dict) -> str:
    """SHA-256 de la clé naturelle patient / groupe / horodatage."""
    natural = f"{doc.get('patient_id')}:{doc.get('group_id')}:{doc.get('timestamp')}"
    return hashlib.sha256(natural.encode()).hexdigest()
```

La clé est posée dans le document (`dedup_key`) au moment où la gateway produit le document processed, sur les deux chemins : écriture directe en base et production dans Redpanda.

Deux subtilités, relevées en revue et assumées :

- **Le document processed n'a pas de `group_id`** : il agrège une fenêtre de paquets. La clé dégrade donc en `patient_id:None:timestamp`. Elle reste déterministe, et c'est suffisant pour ce qu'on lui demande.
- **Le `timestamp` du processed est l'heure du traitement**, pas celle de la mesure. La clé dédoublonne donc les **rejeux en aval** (le même document relivré par le bus ou réessayé), pas un **retraitement** du brut. Si on rejoue les données brutes dans le calcul, on obtient de nouveaux documents. C'est une limite à connaître, pas un bug.

On a d'abord livré la clé **sans l'activer** (champ présent, aucun puits ne l'utilisait), puis activé la dédup dans un second temps, uniquement sur les puits **lus** par les tableaux de bord. La base brute, en écriture seule, est restée en INSERT.

### 2. CouchDB : `_id = dedup_key`, et le 409 devient un succès

Dans CouchDB, un `_id` déterministe suffit : réécrire un document qui existe déjà renvoie un **409 Conflict**. Il faut seulement cesser de traiter ce 409 comme une erreur.

```python
async def store_processed_batch(batch, db_processed):
    for document in batch:
        if "_id" not in document and document.get("dedup_key"):
            document["_id"] = document["dedup_key"]

    results = db_processed.update(batch)

    ok = sum(1 for success, _, _ in results if success)
    deduped = sum(
        1 for success, _, exc in results
        if not success and isinstance(exc, ResourceConflict)
    )
    failures = len(batch) - ok - deduped
    if deduped:
        log.debug("%d documents dédupliqués (rejeu, 409)", deduped)
    if failures:
        log.warning("%d documents non enregistrés", failures)
```

Même logique côté Logstash pour le pipeline storage : on passe d'un `POST` sur la base à un `PUT` sur l'identifiant, et on déclare le 409 ignorable.

```ruby
output {
  http {
    # processdata : _id déterministe, un rejeu réécrit le même _id
    http_method     => "put"
    url             => "https://couchdb.example.com/iot-emotibits-processdata/%{dedup_key}"
    ignorable_codes => [409]
  }
}
```

Un test suffit à verrouiller le comportement : rejouer deux fois le même lot, vérifier que le nombre de documents ne bouge pas.

### 3. Elasticsearch : un `document_id` par métrique

Dans Elasticsearch, l'équivalent est `document_id`. Le piège est dans le pipeline analytics : un filtre `clone` **éclate un document en une vingtaine de métriques**. Avec `document_id => "%{dedup_key}"`, toutes les métriques d'une fenêtre s'écraseraient mutuellement et il n'en resterait qu'une. Il faut donc composer l'identifiant avec le nom de la métrique :

```ruby
filter {
  # [@metadata][_id] est posé par le plugin couchdb_changes (voie CouchDB)
  if [@metadata][_id] {
    mutate { add_field => { "[@metadata][es_id]" => "%{[@metadata][_id]}-%{metric_name}" } }
  } else if [dedup_key] {
    mutate { add_field => { "[@metadata][es_id]" => "%{dedup_key}-%{metric_name}" } }
  } else {
    # Ni l'un ni l'autre : un id littéral "%{dedup_key}-..." ferait tout s'écraser
    uuid { target => "[@metadata][es_id]" }
  }
}

output {
  elasticsearch {
    index       => "sensor-data"
    document_id => "%{[@metadata][es_id]}"
  }
}
```

Pourquoi préférer `[@metadata][_id]` quand il existe ? Parce que les **documents anciens** n'ont pas de `dedup_key`. Sans repli, l'expression `%{dedup_key}` resterait littérale et tous les documents d'une même métrique recevraient le même identifiant. L'`_id` CouchDB, lui, existe toujours. Et depuis l'activation de la dédup, l'`_id` CouchDB **est** la `dedup_key` : les deux voies (Kafka et `_changes`) convergent vers le même identifiant ES. Une même mesure lue par les deux chemins réécrit le même document.

### 4. Persister la position de lecture

Le dernier doublon venait de l'infrastructure, pas du code. Le plugin `couchdb_changes` mémorise la séquence lue dans un fichier ; ce fichier était dans le système de fichiers du conteneur. **Chaque recréation repartait de la séquence zéro** et réindexait toute la base.

```ruby
couchdb_changes {
  db            => "iot-emotibits-processdata"
  sequence_path => "/usr/share/logstash/data/sequence_emotibit.txt"
}
```

Le répertoire `/usr/share/logstash/data` était déjà monté sur un volume nommé ; il suffisait d'y écrire. La bascule s'est faite dans un ordre précis : copier d'abord la position courante depuis le conteneur en marche vers le volume, puis modifier la configuration, puis **redémarrer** (pas recréer). Dans l'autre ordre, on aurait déclenché la relecture complète qu'on cherchait à éviter.

Avec `document_id` en place, une relecture complète ne crée plus de doublon, mais elle coûte toujours du temps et de la charge : persister la position reste utile.

---

## 🔁 Le rejeu, avant et après

```mermaid
sequenceDiagram
    participant R as Redpanda
    participant L as Logstash storage
    participant C as CouchDB
    R->>L: message M (offset 120)
    L->>C: PUT /processdata/k1
    C-->>L: 201 Created
    Note over R,L: rebalance — l'offset n'était pas commité
    R->>L: message M (relivré)
    L->>C: PUT /processdata/k1
    C-->>L: 409 Conflict (ignoré)
    Note over C: un seul document k1
```

Avant, le second envoi était un `POST` : deux documents, une mesure comptée deux fois.

---

## 🧹 Le passé : un job de nettoyage qui commence par compter

La dédup empêche les **nouveaux** doublons. Elle ne touche pas aux copies écrites avant, avec des `_id` aléatoires. Avant d'écrire le moindre code de suppression, on a compté en lecture seule, sur la base processdata de chaque environnement, avec le critère « contenu identique » :

| Environnement | Documents | Copies en trop |
|---|---|---|
| Dev, région 1 | 71 553 | 8 261 (toutes en double exact) |
| Prod, région 1 | 15 949 | 0 |
| Dev, région 2 | 0 | 0 |
| Prod, région 2 | 220 970 | 0 |

Seul un environnement de développement était concerné. On a aussi vérifié qu'aucune clé naturelle n'était partagée par deux contenus différents : la dédup par clé ne faisait perdre aucune mesure.

Le job reprend les leçons de ce comptage :

- **Regrouper par contenu strictement identique**, hors `_id`, `_rev` et `dedup_key`. Pas par clé naturelle seule : sans `group_id` sur les documents agrégés, elle pourrait confondre deux mesures distinctes.
- **Garder la bonne copie** : celle dont `_id == dedup_key` si elle existe (un futur rejeu retombera dessus), sinon le plus petit `_id`, pour un choix stable d'une exécution à l'autre.
- **Supprimer par lots** via `_bulk_docs` avec `_deleted: true`.

Et surtout, trois verrous :

```bash
# Le job est livré désactivé
SCHEDULER_JOB_IOT_DEDUP_CLEANUP_ENABLED=false
# Une fois activé, il ne fait que compter tant que ce flag n'est pas à false
IOT_DEDUP_CLEANUP_DRY_RUN=true
# Plafond de suppressions par exécution
IOT_DEDUP_CLEANUP_BATCH_LIMIT=5000
```

L'activation par job passe par une convention générique du scheduler : `SCHEDULER_JOB_<JOB_ID>_ENABLED`, lue **à chaque exécution**, avec un défaut choisi à l'enregistrement du job (`enabled_by_default=False` pour celui-ci, les jobs existants restant actifs). Le déroulé prévu : activer en dry-run sur le seul environnement concerné, vérifier que le compteur annoncé est proche de 8 261, puis lever le dry-run ; avec la limite de 5 000, le nettoyage tient en deux nuits. En production, rien à activer.

Les compteurs du job vont dans le journal d'activité, sans aucune donnée patient.

---

## 🚪 L'entrée : une route, une enveloppe, une identité

La dédup protège contre les rejeux. Elle ne dit rien de **ce qui entre**. Or chaque capteur avait sa propre route WebSocket (`/ws/emotibit`, `/ws/bme680`), son propre format, sa propre boucle de réception, et aucune validation. À l'origine, ces routes acceptaient aussi la connexion sans contrôle : connaître l'URL suffisait pour écrire des biosignaux sous n'importe quel identifiant patient. Ce point a été corrigé avant l'unification, et l'unification a ensuite donné un endroit unique où l'appliquer.

### Une enveloppe versionnée

Toutes les mesures passent désormais par `/api/v1/iot/ws/sensor`, avec une enveloppe commune :

```json
{
  "envelope_version": 1,
  "sensor_type": "bme680",
  "device_id": "esp32-a1b2c3",
  "patient_id": "patient-42",
  "measured_at": "2026-08-01T14:32:11.482Z",
  "payload": { "temp": 22.4, "hum": 48.1, "press": 1013.2, "co2": 612, "voc": 0.42, "iaq": 87 }
}
```

Les choix qui comptent :

- **La version est là dès la première livraison.** L'ajouter après coup obligerait à traiter son absence comme une version implicite.
- **L'enveloppe est stricte** (`extra=forbid`), **le contenu est tolérant** (`extra=allow`) : les champs connus sont typés et obligatoires, les champs inconnus passent inchangés en aval, parce que le contenu réel évolue avec les firmwares.
- **Validation dans un ordre fixe** : enveloppe, version, type de capteur enregistré, identité, contenu. Chaque échec produit un rejet explicite (`invalid_envelope`, `unsupported_envelope_version`, `unknown_sensor_type`, `identity_refused`, `invalid_payload`).
- **Un message invalide ne ferme pas la connexion.** Le rejet est renvoyé sur la même connexion avec `"type": "rejection"`, que le client doit filtrer pour ne pas afficher une erreur comme une mesure. Les traces de rejet sont plafonnées à 20 par connexion et par minute.
- **Les topics par capteur ne changent pas.** L'unification porte sur l'entrée ; les pipelines en aval ne voient aucune différence, sinon un champ additionnel `measured_at`.

Pour ne rien casser, on a d'abord écrit des tests de caractérisation des traitements existants, extrait leur logique dans une fonction `handle_message` sans la modifier, puis branché un registre de capteurs. Ajouter un capteur revient à enregistrer un modèle de contenu et un traitement.

### L'authentification par sous-protocole

Un WebSocket de navigateur ne peut pas poser d'en-tête `Authorization`, et un jeton en paramètre de requête finirait dans les journaux d'accès du reverse proxy. Le JWT passe donc dans `Sec-WebSocket-Protocol`, technique détaillée dans [Authentifier un WebSocket navigateur : le JWT dans Sec-WebSocket-Protocol](/blog/authentifier-websocket-navigateur-jwt-sous-protocole) :

```js
new WebSocket(url, ["iot.v1", "bearer." + accessToken]);
```

Le serveur valide le jeton par la même fonction que les routes HTTP, accepte en ne renvoyant **que** `iot.v1`, puis compare chaque `patient_id` déclaré à l'identité du jeton. Les codes de fermeture disent au client quoi faire :

| Code | Cause | Réaction attendue du client |
|---|---|---|
| 4401 | Jeton absent, invalide ou expiré | Renouveler le jeton, puis rouvrir |
| 1013 | Fournisseur d'identité injoignable | Réessayer avec un délai croissant |
| 1008 | `patient_id` refusé de façon répétée, ou plus de 50 msg/s (rafale 100) | Corriger, ne pas boucler sur la reconnexion |
| 1009 | Message de plus de 256 Ko | Fractionner |

Le lien avec l'idempotence est direct : un client qui se reconnecte en boucle et renvoie son tampon est exactement le scénario qui fabrique des rejeux. Des codes de fermeture qui distinguent « réessaie » de « corrige » limitent ces boucles.

### Le retrait des anciennes routes

Une fois le portail migré, les anciennes routes ont été supprimées : un client resté dessus reçoit une fermeture 1008, tracée. La spécification prévoyait 30 jours sans trafic avant le retrait ; le relevé n'a couvert que 72 heures (zéro connexion en production), écart assumé et documenté.

---

## 📈 Le calcul HRV : quand le contrat de données ment

Autre problème de qualité des données, corrigé dans la même série. Le calcul HRV interpolait le signal PPG sur un tableau de `timestamps` **par échantillon**. Mais dans les données réelles, chaque document ne portait **qu'un** horodatage. L'interpolation cassait (longueur de remplissage insuffisante, division par zéro) et les métriques cardiaques sortaient vides ou fausses.

Le correctif retenu : traiter le PPG comme un signal **uniforme à 25 Hz**, sa fréquence d'échantillonnage nominale, sans interpolation.

```python
sampling_rate = 25  # PPG échantillonné à débit fixe
ppg_green = np.array(data["pg"], dtype=np.float64)
m, cleaned = try_to_process_ppg_data(ppg_green, sampling_rate)
```

Cette hypothèse a un angle mort : si un document est perdu en route, ses voisins sont concaténés bout à bout, le signal se comprime et la fréquence cardiaque est **surestimée**. On ne peut pas reconstruire le temps manquant, mais on peut le détecter : chaque document a un horodatage, la fenêtre en fournit une série, et un écart plus de deux fois supérieur à la médiane trahit un trou. Le résultat est un champ informatif `ppg_timebase_ok` et un avertissement dans les journaux. Aucune métrique n'est retirée.

Un **simulateur** (commande CLI et panneau de développement du portail) génère un PPG pulsatile autour de 72 bpm et marque ses documents `is_test: true`, marqueur propagé jusqu'à Elasticsearch pour filtrer les données de test. Test de fumée : 72 bpm en entrée, 72 bpm en sortie.

---

## 🔐 Le bus : SASL/SCRAM, livré éteint puis activé

Dernière couche, la défense en profondeur : au départ, seule l'isolation réseau protégeait le broker Redpanda. Le passage à SASL/SCRAM-SHA-256 s'est fait en trois temps :

1. **L'infrastructure as code, flag éteint** : utilisateurs, ACL par topic et par groupe de consommateurs, mots de passe dans des fichiers en `0600`, jamais sur une ligne de commande ni dans les journaux. Flag à `false`, rendu identique à l'existant.
2. **Les producteurs du backend** : les clients `kafka-python` lisent `KAFKA_SECURITY_PROTOCOL` et `KAFKA_SASL_*`. Activer SASL avant ce changement aurait coupé la production IoT de l'environnement qui l'utilisait.
3. **L'activation**, d'abord sur un environnement de test, puis dans les deux régions, avec une validation de bout en bout (gateway, broker authentifié, Logstash, CouchDB, pour les deux capteurs).

L'ordre des tâches évite de s'enfermer dehors : utilisateurs, puis ACL, puis super-utilisateurs, puis `enable_sasl = true` **en dernier**. Le retour arrière tient en un flag remis à `false` et un rejeu du playbook.

---

## ⚠️ Ce que ça ne règle pas

- **Le retraitement du brut.** La clé repose sur l'heure de traitement : rejouer les données brutes dans le calcul crée de nouveaux documents. Si ce besoin apparaît, il faudra une clé fondée sur l'horodatage de mesure (`measured_at` est désormais disponible pour ça).
- **Les collisions théoriques.** L'horodatage est un flottant en secondes ; deux fenêtres distinctes d'un même patient avec le même horodatage partageraient une clé. Négligeable avec une seule gateway, à réexaminer si on en lance plusieurs.
- **Les documents Elasticsearch indexés avant.** Ceux qui ont reçu un id automatique ne sont pas dédoublonnés rétroactivement. Le job de nettoyage ne traite que CouchDB.
- **La durée de vie d'une connexion WebSocket.** De façon générale, un jeton vérifié à l'ouverture ne couvre pas une session qui dure plus longtemps que lui. Il vaut mieux borner la durée des connexions ou revérifier périodiquement l'identité, en plus de forcer une reconnexion à l'expiration.
- **La perte de documents.** L'idempotence règle les doublons, pas les trous. Le contrôle de la base de temps PPG détecte un trou, il ne le comble pas.

---

## ✅ Points à retenir

- [ ] Partir du principe que **tout message sera livré au moins deux fois**, et rendre chaque écrivain idempotent.
- [ ] Calculer une **clé déterministe une seule fois**, la porter dans le document, et la réutiliser dans chaque puits (`_id` CouchDB, `document_id` Elasticsearch).
- [ ] Dans CouchDB, traiter le **409 comme une dédup**, pas comme une erreur.
- [ ] Quand un filtre éclate un document en N métriques, **composer l'id avec le nom de la métrique**.
- [ ] Mettre la **position de lecture** de Logstash sur un volume, et migrer la position existante avant de redémarrer.
- [ ] Pour nettoyer le passé : **compter d'abord**, livrer le job désactivé, en dry-run, avec un plafond par exécution.
- [ ] Une **entrée unique** avec enveloppe versionnée et authentification par sous-protocole : un seul endroit pour valider, authentifier et limiter le débit.
- [ ] Livrer les changements de sécurité d'infrastructure **éteints**, adapter les clients, puis activer.
