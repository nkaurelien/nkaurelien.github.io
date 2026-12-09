---
id: observabilite-auto-hebergee-alloy-loki-prometheus-tempo-plutot-que-signoz
status: published
title: "Observabilité auto-hébergée : pourquoi nous avons arrêté SigNoz pour Alloy, Loki, Prometheus et Tempo"
date: 2026-12-09
categories: [DevOps, Observabilité, Docker, Homelab]
tags: observabilite, prometheus, grafana, alloy, loki, tempo, signoz, opentelemetry, cadvisor, docker, oracle-linux, cgroups
excerpt: "Des journaux centralisés donnent l'illusion d'être observé. Sans métriques historisées, on ne sait ni quand un disque sera plein, ni quel conteneur a fait exploser la mémoire cette nuit. Retour sur un essai de SigNoz, son remplacement par la pile Grafana complète pour cinq fois moins de mémoire, et les trois pièges qui ont empêché cAdvisor de voir le moindre conteneur."
lang: fr
---

# Observabilité auto-hébergée : pourquoi nous avons arrêté SigNoz pour Alloy, Loki, Prometheus et Tempo

*Notre pile centralisait déjà les journaux de tous les conteneurs dans Loki. Nous pensions être « observés ». Il a suffi d'une question simple — « dans combien de jours ce disque sera-t-il plein ? » — pour constater qu'aucun outil en place ne savait y répondre. Ce billet raconte le chemin : un essai de SigNoz, son abandon, la mise en place de Prometheus et Tempo derrière l'agent Alloy déjà présent, et les détails qui ne figurent dans aucun tutoriel.*

---

## 🔭 Trois signaux, trois questions différentes

On parle souvent d'observabilité comme d'un bloc. C'est en réalité trois familles de données qui répondent à des questions distinctes, et aucune ne remplace les autres :

| Signal | Question type | Outil de stockage |
| :--- | :--- | :--- |
| **Journaux** | « Que s'est-il passé, avec quel message d'erreur ? » | Loki |
| **Métriques** | « Combien, à quelle vitesse, avec quelle tendance ? » | Prometheus |
| **Traces** | « Par où est passée cette requête, et où a-t-elle perdu 2 secondes ? » | Tempo |

Avec des journaux seuls, on sait reconstituer un incident **après coup**, à condition de deviner quoi chercher. On ne sait pas :

- prévoir une saturation (disque, mémoire, connexions) avant qu'elle ne fasse tomber un service ;
- comparer « avant / après » une mise en production sur la latence ou le taux d'erreur ;
- identifier, parmi quarante conteneurs, celui dont la mémoire grimpe lentement depuis une semaine ;
- déclencher une alerte sur un seuil plutôt que sur l'apparition d'une chaîne de caractères.

Nous avions bien deux outils « de chiffres » : Glances pour un affichage en direct, et Uptime Kuma pour la disponibilité. Mais le premier n'a pas de mémoire et le second ne sait dire qu'une chose : « ça répond » ou « ça ne répond pas ». Entre les deux, rien.

---

## 🧪 L'essai SigNoz : séduisant, mais lourd

La première piste était tentante : **SigNoz**, une plateforme tout-en-un construite sur OpenTelemetry et ClickHouse, qui ingère journaux, métriques et traces dans une seule interface. Un seul outil au lieu de quatre, une corrélation native entre signaux, une interface moderne.

Le déploiement a fonctionné : un agent OpenTelemetry Collector sur l'hôte (récepteurs `host_metrics`, `docker_stats`, `file_log`), l'ingesteur SigNoz, ClickHouse, son keeper, une base de métadonnées. En quelques minutes, les journaux de vingt-neuf conteneurs et les métriques de l'hôte remontaient.

Trois constats nous ont pourtant fait reculer :

1. **Le poids.** ClickHouse est un moteur analytique taillé pour des volumes importants. Sur une machine de test, l'arrêt de la pile SigNoz a libéré **environ 5 Go de mémoire**. Pour une poignée de serveurs, c'est disproportionné.
2. **Le doublon.** Loki, Alloy et Grafana tournaient déjà, avec des tableaux de bord et des accès en place. SigNoz ne les remplaçait pas : il s'ajoutait à côté, avec sa propre interface, ses propres comptes et son propre stockage des journaux.
3. **La trajectoire du déploiement.** Le fichier `docker compose` historique du projet est désormais déprécié au profit d'un outil dédié qui génère la configuration. C'est un choix légitime de l'éditeur, mais il ajoute une couche à maintenir pour qui pilote tout le reste avec Ansible.

> SigNoz reste un excellent choix quand on part de zéro et qu'on veut un seul produit. Notre situation était l'inverse : la moitié de la pile Grafana était déjà là. La question n'était pas « quel est le meilleur outil ? » mais « qu'est-ce qui manque à ce qu'on a ? ».

---

## 🧩 Ce qui manquait vraiment : une base de métriques

La réponse tenait en un composant. L'agent **Grafana Alloy**, déjà déployé pour envoyer les journaux à Loki, est un collecteur complet : il embarque l'équivalent de `node_exporter` (`prometheus.exporter.unix`), de cAdvisor (`prometheus.exporter.cadvisor`), et un récepteur OpenTelemetry. Il lui manquait simplement **un endroit où écrire des métriques**.

D'où l'architecture finale, où Prometheus ne gratte quasiment rien lui-même : c'est Alloy qui collecte et pousse.

```mermaid
flowchart LR
    subgraph Hote["Hôte"]
        Proc["/proc, /sys, /"]
        Cg["cgroups"]
        Logs["journaux Docker<br/>et fichiers"]
    end
    Alloy["Grafana Alloy<br/>(agent unique)"]
    Proc --> Alloy
    Cg --> Alloy
    Logs --> Alloy
    Alloy -->|"push journaux"| Loki
    Alloy -->|"remote_write"| Prom["Prometheus"]
    Apps["Applications<br/>instrumentées OTel"] -->|"OTLP 4317/4318"| Tempo
    Tempo -->|"metrics-generator<br/>remote_write + exemplaires"| Prom
    Grafana --> Loki
    Grafana --> Prom
    Grafana --> Tempo
```

Ce choix a trois avantages concrets :

- **Un seul agent par hôte.** Pas de `node_exporter`, pas de conteneur cAdvisor privilégié, pas de Promtail : Alloy fait tout.
- **Prometheus reste aveugle au réseau.** Il n'a pas besoin de joindre chaque cible ; il reçoit. On l'active en mode récepteur avec `--web.enable-remote-write-receiver`.
- **Tempo nourrit aussi les métriques.** Son *metrics-generator* calcule à partir des traces le graphe des services et les métriques RED (débit, erreurs, durée), et les pousse dans le même Prometheus.

---

## ⚙️ La configuration, en ce qu'elle a d'essentiel

### Prometheus en récepteur

```yaml
services:
  prometheus:
    image: prom/prometheus:v3.5.0          # version LTS
    command:
      - --config.file=/etc/prometheus/prometheus.yml
      - --storage.tsdb.retention.time=15d
      - --storage.tsdb.retention.size=10GB  # le premier atteint l'emporte
      - --web.enable-remote-write-receiver
      - --enable-feature=exemplar-storage   # lien point de métrique → trace
    ports:
      - "127.0.0.1:19090:9090"              # jamais exposé : on passe par Grafana
```

La double limite de rétention mérite une remarque : la durée protège contre l'accumulation, la taille protège contre **une explosion de cardinalité**. Une seule étiquette mal choisie (un identifiant de requête, un horodatage) peut multiplier le nombre de séries par mille ; sans plafond en octets, c'est le disque qui finit par répondre.

### Alloy : l'hôte et les conteneurs

```alloy
prometheus.remote_write "default" {
  endpoint { url = "http://prometheus:9090/api/v1/write" }
  external_labels = { host = "srv-01" }
}

prometheus.exporter.unix "host" {
  procfs_path = "/host/proc"
  sysfs_path  = "/host/sys"
  rootfs_path = "/rootfs"
  filesystem {
    mount_points_exclude = "^/(dev|proc|run|sys|var/lib/docker/.+)($|/)"
  }
}

prometheus.exporter.cadvisor "containers" {
  docker_host      = "unix:///var/run/docker.sock"
  docker_only      = true
  storage_duration = "2m"
}

prometheus.scrape "host" {
  targets    = prometheus.exporter.unix.host.targets
  forward_to = [prometheus.remote_write.default.receiver]
}

prometheus.scrape "containers" {
  targets    = prometheus.exporter.cadvisor.containers.targets
  forward_to = [prometheus.remote_write.default.receiver]
}
```

L'étiquette `host` posée en `external_labels` est ce qui permet ensuite, dans Grafana, une variable de tableau de bord « Hôte » et la comparaison de plusieurs serveurs sur un même graphique.

### Tempo : recevoir les traces, produire des métriques

```yaml
distributor:
  receivers:
    otlp:
      protocols:
        grpc: { endpoint: "0.0.0.0:4317" }
        http: { endpoint: "0.0.0.0:4318" }

metrics_generator:
  storage:
    path: /var/tempo/generator/wal
    remote_write:
      - url: http://prometheus:9090/api/v1/write
        send_exemplars: true

overrides:
  defaults:
    metrics_generator:
      processors: [service-graphs, span-metrics, local-blocks]
```

Côté Grafana, la valeur apparaît quand on **relie** les sources entre elles : une trace renvoie vers les journaux de la même requête (`tracesToLogsV2` → Loki), un graphique de latence renvoie vers la trace qui a produit le pic (`exemplarTraceIdDestinations` → Tempo), et la carte des services se construit depuis les métriques générées (`serviceMap` → Prometheus).

---

## 🪤 Les trois pièges qui ont rendu cAdvisor aveugle

La configuration ci-dessus paraît complète. Déployée telle quelle, elle produisait des métriques d'hôte impeccables… et **zéro conteneur**. Chaque série `container_*` portait `id="/"` et aucune étiquette `name`. Il a fallu lever trois verrous successifs.

### 1. Les montages de l'hôte

Pour mesurer l'hôte depuis un conteneur, il faut lui montrer l'hôte. En lecture seule, mais il faut le faire :

```yaml
volumes:
  - /proc:/host/proc:ro
  - /sys:/host/sys:ro
  - /:/rootfs:ro
  - /var/lib/docker:/var/lib/docker:ro
  - /dev/disk:/dev/disk:ro
```

Ce premier niveau débloque les métriques de l'hôte. Pas celles des conteneurs.

### 2. Le socket de containerd

Les journaux d'Alloy contenaient la vraie explication, au niveau `info` — donc facile à manquer :

```text
Registration of the docker container factory failed:
unable to create containerd client: ... dial unix /run/containerd/containerd.sock:
connect: no such file or directory
```

Avec les versions récentes de Docker, le module « docker » de cAdvisor interroge aussi containerd. Monter le socket Docker ne suffit plus :

```yaml
  - /run/containerd/containerd.sock:/run/containerd/containerd.sock:ro
```

Après ce montage, le journal affiche bien `Registration of the docker container factory successfully`. Et pourtant : toujours **deux séries** de conteneurs au lieu de trente-six.

### 3. L'espace de noms des cgroups

C'est le piège le plus subtil. Sur un hôte en **cgroup v2** (le cas par défaut des distributions récentes), Docker donne à chaque conteneur son propre espace de noms de cgroups. Vu de l'intérieur d'Alloy, `/sys/fs/cgroup` ne contient donc… que les cgroups d'Alloy. cAdvisor fonctionne parfaitement : il mesure fidèlement le seul conteneur qu'il voit, le sien.

La correction tient en deux lignes :

```yaml
    cgroup: host                         # espace de noms des cgroups de l'hôte
    volumes:
      - /sys/fs/cgroup:/sys/fs/cgroup:ro
```

Résultat immédiat : 36 conteneurs sur 36, chacun avec son nom.

> **Ce qu'il faut retenir** : quand un exporteur « ne voit rien », il ne plante presque jamais. Il mesure correctement un périmètre trop petit. Le bon réflexe n'est pas de chercher une erreur, mais de vérifier **ce qu'il voit** : ici, une requête `count(container_memory_working_set_bytes)` qui renvoyait 2 aurait dû nous alerter dès la première minute.

### Bonus : le port 9090 déjà pris

Sur la machine de test, sous Oracle Linux, le premier démarrage de Prometheus a échoué sur `bind: address already in use`. Le coupable : **Cockpit**, la console web d'administration activée par défaut sur les distributions de la famille Red Hat, qui écoute précisément sur le port 9090. Sur Ubuntu, le même rôle passait sans encombre. Publier Prometheus sur un autre port hôte (ici 19090) règle le problème sans rien changer en interne : Alloy et Grafana continuent de parler à `prometheus:9090` sur le réseau Docker.

---

## 📏 Ce que ça coûte vraiment

Mesures relevées sur l'hôte de test, après stabilisation, avec 36 conteneurs suivis et environ 6 300 séries actives :

| Composant | Mémoire |
| :--- | ---: |
| Alloy (journaux + hôte + conteneurs) | ~750 Mo |
| Loki | ~170 Mo |
| Prometheus | ~160 Mo |
| Grafana | ~125 Mo |
| Tempo (sans trafic applicatif encore) | ~30 Mo |
| **Total** | **~1,2 Go** |

À comparer aux quelque 5 Go libérés à l'arrêt de SigNoz.

Un chiffre mérite attention : **Alloy est le composant le plus gourmand**. Avec les seuls journaux, sa limite de 256 Mo suffisait ; avec cAdvisor en plus, il a été mesuré à 512 Mo, exactement sa limite : à la première pointe, le noyau l'aurait tué. Nous l'avons porté à 1 Go avant que ça n'arrive. Leçon générale : **quand on ajoute une fonction à un agent existant, on réévalue sa limite mémoire**, sinon le premier symptôme sera la perte silencieuse des journaux.

---

## 🧭 Déployer sans casser les autres serveurs

Une pile d'observabilité se déploie rarement partout le même jour. Nous voulions activer Prometheus et Tempo sur une machine de test sans rien changer aux serveurs de production, qui partagent les mêmes rôles Ansible. Trois règles simples :

1. **Une variable par composant, absente par défaut.** Le rôle ne s'exécute que si l'inventaire définit `prometheus_enabled`. À `true`, il déploie ; à `false`, il arrête le service en conservant les données. Sans la variable, il est ignoré.
2. **Les ajouts dans un composant partagé suivent la même variable.** La collecte de métriques d'Alloy, ses montages supplémentaires et sa limite mémoire relevée n'apparaissent que si `prometheus_enabled` est vrai. Un serveur qui ne déploie pas Prometheus garde un Alloy strictement identique.
3. **Pas de source de données fantôme.** Les sources Grafana « Prometheus » et « Tempo » sont écrites dans un fichier de provisionnement séparé, posé seulement là où les services tournent, et retiré sinon. Une source qui pointe vers un service absent n'est pas grave techniquement ; elle l'est pour la confiance de ceux qui ouvrent un tableau de bord vide.

> Nous avons d'ailleurs commis l'erreur inverse avec SigNoz : la condition d'inclusion du rôle (`when: enabled`) sautait **le rôle entier** lorsqu'on le désactivait, y compris la partie chargée de l'arrêter. Passer la variable à `false` ne faisait donc… rien. La bonne condition est « la variable est définie », et c'est le rôle qui décide entre déployer et arrêter.

---

## ✅ Vérifier plutôt que supposer

Avant de déclarer la pile en service, quatre contrôles rapides, tous scriptables :

```bash
# 1. Les métriques arrivent, par famille
curl -s localhost:19090/api/v1/query \
  --data-urlencode 'query=count by (job) ({__name__=~".+"})'

# 2. cAdvisor voit bien tous les conteneurs (comparer à `docker ps -q | wc -l`)
curl -s localhost:19090/api/v1/query \
  --data-urlencode 'query=count(count by (name) (container_memory_working_set_bytes{name!=""}))'

# 3. Tempo reçoit et restitue une trace OTLP
curl -s -o /dev/null -w '%{http_code}\n' -H 'Content-Type: application/json' \
  localhost:4318/v1/traces -d @trace-test.json          # 200
curl -s -o /dev/null -w '%{http_code}\n' localhost:3200/api/traces/<trace_id>   # 200

# 4. Les sources Grafana répondent
curl -s -u admin:*** localhost:3000/api/datasources/uid/prometheus/health
```

Un détail sur le dernier point : sur Grafana 12.0, le test de santé d'une source **Tempo** par l'API renvoie `Method not implemented`. Ce n'est pas une panne ; l'envoi et la relecture d'une trace de test (contrôle n° 3) sont la vraie preuve de bon fonctionnement.

---

## 🎯 Synthèse

| Question | Journaux seuls (Loki) | SigNoz | Alloy + Loki + Prometheus + Tempo |
| :--- | :---: | :---: | :---: |
| Que s'est-il passé ? | ✅ | ✅ | ✅ |
| Tendance, prévision de saturation | ❌ | ✅ | ✅ |
| Alerte sur seuil | ❌ | ✅ | ✅ (Grafana) |
| Parcours d'une requête | ❌ | ✅ | ✅ |
| Réutilise l'existant (Grafana, Loki) | — | ❌ | ✅ |
| Mémoire mesurée | — | ~5 Go | ~1,2 Go |

La pile complète n'est pas la plus simple sur le papier : quatre composants au lieu d'un. Mais dès lors que Grafana et Loki sont déjà en place, elle se réduit à **deux ajouts** — Prometheus pour stocker, Tempo pour les traces — pilotés par l'agent unique déjà présent sur chaque hôte.

Les prochaines étapes sont désormais à portée : instrumenter les applications avec OpenTelemetry pour remplir Tempo, faire remonter les endpoints `/metrics` des services qui en exposent déjà un, et surtout écrire les premières règles d'alerte — disque au-delà de 85 %, conteneur qui redémarre en boucle, mémoire qui grimpe sans redescendre. Car une métrique que personne ne regarde n'est qu'un historique ; c'est l'alerte qui en fait de l'observabilité.
