---
id: mise-en-production-deux-pays-migration-donnees-retour-experience
status: published
title: "Mettre en production une plateforme de santé dans deux pays : release, recette sur données réelles et migration de données sans retour arrière"
date: 2026-12-02
categories: [DevOps, Production, Retour d'expérience]
tags: release, gitflow, semver, ansible, docker, migration-donnees, couchdb, recette, scheduler, openbao, sauvegarde, sante
excerpt: "Un tag déplacé, une coupure réseau au milieu des déploiements, des fichiers d'environnement que l'outil ne réécrit pas, une recette branchée sur les bases de prod et une migration de données à faire en deux temps : ce que nous a appris une mise en production sur deux pays."
lang: fr
---

# Mettre en production une plateforme de santé dans deux pays : release, recette sur données réelles et migration de données sans retour arrière

*Déployer une version, c'est remplacer des images. Mettre en production, c'est aussi faire évoluer des fichiers de configuration que personne ne régénère, des abonnés à prévenir, et des données qu'on ne pourra plus remettre comme avant. Ce retour d'expérience raconte une mise en production réelle, sur deux pays, et ce qu'elle nous a appris.*

---

## Sommaire

1. [Généralités : ce que recouvre une mise en production](#1-généralités--ce-que-recouvre-une-mise-en-production)
2. [Contexte : une plateforme, deux pays, une migration de données](#2-contexte--une-plateforme-deux-pays-une-migration-de-données)
3. [Retour d'expérience](#3-retour-dexpérience)
   - 3.1 Déplacer un tag de pré-version
   - 3.2 Une coupure réseau au milieu des déploiements
   - 3.3 Les fichiers d'environnement que l'outil ne réécrit pas
   - 3.4 Changer un nom de canal d'alerte, c'est changer tous les abonnements
   - 3.5 Une recette branchée sur les bases de production
   - 3.6 Le coffre de clés : désactivé n'est pas absent
   - 3.7 La migration de données en deux temps
   - 3.8 Vérifier, puis vérifier encore
4. [À retenir](#4-à-retenir)
5. [Annexes](#5-annexes)

---

## 1. Généralités : ce que recouvre une mise en production

On confond souvent trois choses :

| Étape | Ce qui change | Réversible ? |
| :--- | :--- | :--- |
| **Release** | Un tag Git, des images construites et signées, des notes de version | Oui, tant que personne ne l'a déployée |
| **Déploiement** | Les conteneurs qui tournent sur un serveur | Oui : on redéploie l'image précédente |
| **Mise en production** | Configuration, données, abonnés, procédures | **Pas toujours** |

Les deux premières étapes sont outillées : une pipeline construit les images au tag, un playbook Ansible les déploie, et un retour arrière consiste à redéployer l'étiquette précédente. La troisième l'est beaucoup moins. Elle regroupe tout ce qui vit *à côté* du code :

- les **fichiers d'environnement** déjà présents sur les serveurs ;
- les **données** dont le format change avec la version ;
- les **personnes et machines abonnées** à des canaux d'alerte ;
- les **tâches planifiées**, qui ne doivent tourner qu'à un seul endroit.

C'est là que se trouvent les étapes sans retour arrière, et c'est là que ce retour d'expérience se concentre.

## 2. Contexte : une plateforme, deux pays, une migration de données

La plateforme est une application de santé : un portail médecin, un portail patient, une API, un worker qui exécute les tâches planifiées, une base documentaire et un coffre de clés pour le chiffrement des champs sensibles. Elle est hébergée **dans deux pays**, sur deux serveurs distincts, chacun avec ses bases, son coffre et son fournisseur d'identité.

Sur chaque serveur tournent trois environnements :

- **dev** : la branche de développement, avec ses propres bases ;
- **recette** : les **images de production** et les **bases de production**, pour valider sur des données réelles avant d'ouvrir ;
- **production**.

Le flux Git est classique : `develop` et `main` ne reçoivent que des merge requests, une branche `release/*` prépare la version, et un tag `v*` (protégé) sur `main` déclenche la construction et la signature des images.

Cette version embarquait une **refonte du stockage** : des données jusque-là rangées *à l'intérieur* du document de chaque utilisateur (ordonnances, rendez-vous, réunions de concertation) devaient rejoindre des bases dédiées. Une ancienne séparation des profils en deux bases, abandonnée en cours de route, laissait aussi deux bases à supprimer.

Le guide de mise en production, écrit dans la spécification, tenait en huit étapes : sauvegardes, suppression des bases abandonnées, trois copies de données, vérification, retrait des anciennes données, puis traitement des comptes bloqués par une nouvelle règle d'abonnement.

## 3. Retour d'expérience

### 3.1 Déplacer un tag de pré-version

La pré-version `v2.5.0-alpha` existait déjà. Plusieurs corrections étaient arrivées depuis sur `develop`, et l'équipe a choisi de **re-taguer** plutôt que d'ouvrir une nouvelle version. Sur un tag protégé, la manœuvre a un ordre précis :

1. retirer la protection du motif `v*` ;
2. supprimer le tag distant ;
3. **remettre la protection avant de pousser le nouveau tag**, pour ne jamais laisser une fenêtre où n'importe qui pourrait créer un `v*` ;
4. créer un tag annoté sur le commit de merge de `main` et le pousser.

Techniquement, tout s'est bien passé. Le problème est venu d'ailleurs : une autre session de travail avait noté, entre-temps, que la production d'un des deux pays tournait **déjà** sur ce tag. Déplacer un tag déployé signifie que deux serveurs annoncent la même version avec deux contenus différents. Nous avons gardé le tag déplacé, en redéployant aussitôt les deux pays sur le même contenu, mais la règle a changé : **un tag déployé ne bouge plus, on incrémente** (`v2.5.1-alpha`).

> Un tag est une promesse : « ce nom désigne ce contenu ». Le déplacer est acceptable tant que personne ne s'y fie. Dès qu'une production l'utilise, c'est une nouvelle version.

### 3.2 Une coupure réseau au milieu des déploiements

En plein milieu de la série de déploiements, les connexions SSH vers les deux serveurs et vers la forge ont commencé à expirer. Un playbook s'est arrêté sur une tâche de base de données, sans rapport avec le code.

Deux choses ont permis de s'en sortir proprement :

- **l'idempotence des playbooks** : une tâche Ansible bien écrite se rejoue sans effet de bord. On relance, elle passe ;
- **un chemin de secours vers la forge** : le port 22 était filtré, mais le service SSH alternatif sur le port 443 répondait. Il faut alors dire au client SSH quelle clé d'hôte attendre (`HostKeyAlias`), sinon la vérification échoue.

Avant de relancer quoi que ce soit, nous avons vérifié qu'aucun serveur ne tournait en **versions mélangées**, par exemple l'API dans la nouvelle version et le worker dans l'ancienne. Un déploiement coupé au milieu laisse souvent cet état, qui ne se voit pas dans un simple « healthcheck ».

### 3.3 Les fichiers d'environnement que l'outil ne réécrit pas

Le rôle Ansible crée le fichier d'environnement de chaque backend **à la première installation**, puis ne le touche plus, à part un bloc géré entre deux marqueurs. C'est voulu : un fichier d'environnement de production contient des réglages manuels qu'un déploiement ne doit pas écraser.

La conséquence est que toute nouvelle variable **hors du bloc géré** ne descend jamais seule. Ici, deux variables de configuration de la console d'administration manquaient dans les quatre fichiers du second pays (recette et production, API et worker). La procédure retenue :

1. sauvegarde datée de chaque fichier (`.bac.JJ-MM-AAAA-motif`) ;
2. ajout des lignes, sans jamais afficher le reste du fichier ;
3. redéploiement ;
4. contrôle **dans le conteneur** que la variable est bien vue par le processus.

Le dernier point compte : un fichier corrigé ne prouve rien si le conteneur n'a pas été recréé.

### 3.4 Changer un nom de canal d'alerte, c'est changer tous les abonnements

Les alertes d'exploitation partent sur un service de notifications push. Le nom de chaque canal est **dérivé d'un secret** : il n'est pas devinable, et il est traité comme confidentiel. Cette version changeait ces noms.

Le changement lui-même est une commande. Mais il implique :

- de redéployer **tous** les services qui publient sur ces canaux, y compris ceux qu'on ne pensait pas toucher ;
- de prévenir chaque abonné qu'il doit **se réabonner** (ici en scannant un QR code dans la console d'administration) ;
- d'accepter que les environnements de dev ne prennent les nouveaux noms qu'à leur prochain déploiement.

Une rotation de secret n'est pas terminée quand le secret a changé : elle l'est quand plus personne n'utilise l'ancien.

### 3.5 Une recette branchée sur les bases de production

La recette utilise les images et les bases de production. C'est ce qui lui donne sa valeur : on valide sur les vraies données. C'est aussi un piège pour tout ce qui **agit seul**.

La question s'est posée en cours de route : « son worker ne planifie aucun job ? » Non, et c'est volontaire. Le worker exécute une vingtaine de tâches planifiées : expiration des téléconsultations et décisions de paiement chaque minute, synchronisations avec le prestataire de paiement, relances d'invitations, nettoyage des codes à usage unique, rétention et archivage du journal d'audit… Si la recette les exécutait aussi, chaque relance partirait deux fois et chaque décision de paiement pourrait être prise deux fois sur les mêmes documents.

La règle est donc : **un seul planificateur par jeu de données**. La recette a son worker, mais avec `FEATURE_SCHEDULER_ENABLED=false`. Après chaque déploiement, nous vérifions dans les journaux du worker de production qu'aucune exécution n'a été **manquée** (`was missed`), et dans ceux de la recette que le planificateur est bien désactivé.

### 3.6 Le coffre de clés : désactivé n'est pas absent

Le chiffrement des champs sensibles était activé en dev et en recette d'un seul pays, et **désactivé** en production. Il serait tentant d'en conclure que la production n'a pas besoin du coffre. C'est faux : des documents chiffrés pendant les essais peuvent exister dans les bases que la recette partage avec la production. Le service de chiffrement sait donc **déchiffrer même quand le chiffrement est désactivé**, et la production a son propre accès en lecture au coffre.

Deux contrôles ont été ajoutés dans la version :

- au démarrage, le backend vérifie qu'il obtient bien la clé, et le journalise (`enabled=False key_name=…` : désactivé, mais accessible) ;
- une route de santé dédiée (`/healthcheck/encryption`) répond 200 seulement si le coffre est joignable et déverrouillé.

À noter : un redémarrage du conteneur du coffre le **reverrouille**. Le déploiement ne touche le coffre que si sa configuration change, mais il faut le savoir avant de lancer un redéploiement complet.

### 3.7 La migration de données en deux temps

C'est la partie sans retour arrière, et celle à laquelle nous avons consacré le plus de temps. Le principe : **copier d'abord, contrôler, et seulement ensuite retirer l'ancien**, chaque retrait étant une décision explicite.

```mermaid
flowchart TD
    A["Sauvegardes<br/>+ empreintes SHA-256"] --> B["Simulation (check)"]
    B --> C["Copie (run)"]
    C --> D["Nouvelle simulation<br/>tout doit être 'déjà présent'"]
    D --> E["Contrôle visuel<br/>dans les portails"]
    E --> F{"Accord explicite ?"}
    F -->|"oui, étape par étape"| G["Retrait de l'ancien<br/>(--remove-source)"]
    F -->|"non"| H["On s'arrête là :<br/>l'ancien et le nouveau coexistent"]
```

**Les sauvegardes d'abord.** Chaque base concernée est exportée sur le serveur, avec un fichier `SHA256SUMS`. Petite surprise : sans `sudo` sans mot de passe, impossible d'écrire dans `/var/backups`. Les exports sont allés dans un répertoire personnel en mode `700`. L'emplacement importe moins que deux propriétés : être hors des conteneurs, et être vérifiable.

**Chaque migration a trois modes.** L'outil en ligne de commande, livré dans l'image du backend, propose pour chaque migration :

- `check` : ce qui serait fait, sans rien écrire ;
- `run` : la copie, **idempotente** (ce qui existe déjà n'est pas recopié) ;
- `run --remove-source` : la copie, puis le retrait des données de l'ancien emplacement.

Ce découpage a deux vertus. La copie peut être relancée sans risque, et la **seconde simulation** devient une preuve : si elle annonce « 0 à copier, N déjà présents, 0 erreur », la copie est complète.

**Les chiffres.** Dans le second pays : 8 ordonnances, 10 réunions de concertation et 10 rendez-vous copiés. Dans le premier, 2 de chaque. Les nouvelles simulations n'avaient plus rien à copier. Elles ont aussi signalé trois visites inexploitables, ignorées sans erreur.

**Les rendez-vous à venir.** La migration des rendez-vous compte à part ceux qui sont **dans le futur**. Un rendez-vous passé mal converti est une ligne fausse dans un historique. Un rendez-vous à venir mal converti est un patient qui se présente à la mauvaise heure. Ici, aucun rendez-vous à venir n'était concerné, et l'outil l'indique en toutes lettres : « migration sans risque horaire ».

**Ce qui reste volontairement en suspens.** Supprimer les deux bases abandonnées, vider l'une d'elles dans chaque environnement, et lancer les trois retraits `--remove-source` : chacune de ces cinq actions attend un accord explicite, **une par une**, après le contrôle visuel. Tant que ce n'est pas fait, l'ancien et le nouveau coexistent, ce qui ne coûte presque rien. Le dernier contrôle a même révélé deux bases vides, créées sous un ancien nom sans préfixe, à nettoyer en même temps.

### 3.8 Vérifier, puis vérifier encore

Après chaque déploiement, puis une dernière fois à froid, la même liste de contrôles :

- tous les conteneurs de l'application sont *healthy*, aucun redémarrage en boucle ;
- recette et production tournent sur les **mêmes images**, dans les deux pays ;
- les routes de santé (générale et chiffrement) répondent 200 ;
- aucune erreur ni réponse 5xx dans les journaux récents des API ;
- le worker de production n'a manqué aucune exécution ; celui de la recette ne planifie rien ;
- les variables attendues sont **vues par le processus**, contrôlées par nom (« défini » / « absent ») sans jamais afficher de valeur secrète ;
- les bases cibles ont le nombre de documents attendu.

Cette liste ne prend que quelques minutes. Elle a servi trois fois : après la coupure réseau, après la correction des fichiers d'environnement, et pour répondre simplement à « est-ce que tout est OK ? ».

## 4. À retenir

- **Une release se rejoue, une migration de données non.** Séparez toujours la copie (idempotente, relançable) du retrait de l'ancien (décision explicite).
- **Un tag déployé ne se déplace plus.** Re-taguer est acceptable tant que personne ne tourne dessus ; ensuite, incrémentez.
- **Sur un tag protégé, remettez la protection avant de pousser le nouveau tag.**
- **Les playbooks idempotents transforment une panne réseau en simple relance.** Vérifiez quand même l'absence de versions mélangées avant de relancer.
- **Un outil qui ne réécrit pas les fichiers d'environnement existants impose une liste de variables à reporter à la main.** Écrivez-la dans le guide de mise en production.
- **Une rotation de secret inclut les abonnés.** Elle n'est finie que quand l'ancien n'est plus utilisé.
- **Une recette sur données réelles ne doit rien faire seule** : un seul planificateur par jeu de données.
- **« Désactivé » ne veut pas dire « inutile »** : un service qui peut rencontrer des données chiffrées doit pouvoir les déchiffrer, et le prouver par une route de santé.
- **La seconde simulation est la preuve de la copie.** « 0 à copier, N déjà présents, 0 erreur » vaut mieux qu'un journal de copie.
- **Traitez à part ce qui est dans le futur** : un rendez-vous à venir mal migré a des conséquences humaines immédiates.
- **Vérifiez sans afficher** : noms de variables, codes HTTP, comptes de documents, empreintes. Jamais de valeurs secrètes dans un terminal partagé ou un journal.

## 5. Annexes

### Annexe A — Liste de contrôle de mise en production

**Avant**

- [ ] Notes de version à jour, y compris les actions manuelles et les nouvelles tâches planifiées
- [ ] Liste des variables d'environnement à reporter à la main, par pays et par environnement
- [ ] État du coffre de clés (initialisé, déverrouillé) dans chaque pays
- [ ] Sauvegardes des bases concernées, avec empreintes

**Pendant**

- [ ] Recette d'abord, production ensuite, pays par pays
- [ ] Après chaque déploiement : mêmes images partout, santé générale et chiffrement à 200
- [ ] Rotation des secrets suivie du redéploiement de **tous** les services concernés

**Après**

- [ ] Planificateur actif en production seulement, aucune exécution manquée
- [ ] Migrations : `check` → `run` → `check` (tout « déjà présent ») → contrôle visuel
- [ ] Étapes destructives une par une, chacune avec accord explicite et noté dans le ticket
- [ ] Abonnés aux alertes prévenus en cas de changement de canal

### Annexe B — Déplacer un tag protégé (GitLab)

```bash
# 1. Retirer la protection du motif
glab api -X DELETE "projects/:id/protected_tags/v%2A"

# 2. Supprimer le tag distant (et local)
git push origin :refs/tags/v2.5.0-alpha
git tag -d v2.5.0-alpha

# 3. Remettre la protection AVANT de pousser le nouveau tag
glab api -X POST "projects/:id/protected_tags" \
  -f name="v*" -f create_access_level=40

# 4. Tag annoté sur le commit de merge de main
git tag -a v2.5.0-alpha <commit-de-merge> -m "v2.5.0-alpha"
git push origin v2.5.0-alpha
```

À ne faire que si **aucun** environnement ne tourne encore sur ce tag.

### Annexe C — Compter les documents sans afficher d'identifiants

Le script s'exécute **dans** le conteneur du backend, qui connaît déjà l'URL de la base. Les identifiants ne passent ni par la ligne de commande, ni par l'écran :

```python
import base64, json, os, urllib.parse, urllib.request

u = urllib.parse.urlsplit(os.environ["COUCHDB_URL"])
base = f"{u.scheme}://{u.hostname}:{u.port}"
cred = f"{urllib.parse.unquote(u.username)}:{urllib.parse.unquote(u.password)}"
headers = {"Authorization": "Basic " + base64.b64encode(cred.encode()).decode()}

def get(path):
    return json.load(urllib.request.urlopen(urllib.request.Request(base + path, headers=headers)))

for db in get("/_all_dbs"):
    if db.endswith("-prod"):
        print(db, get("/" + urllib.parse.quote(db, safe=""))["doc_count"])
```

```bash
docker exec -i <conteneur-backend> python3 - < compter_documents.py
```

Note : un `HTTPBasicAuthHandler` de `urllib` attend un défi `401` avant d'envoyer les identifiants, ce que certaines bases n'émettent pas comme prévu. L'en-tête `Authorization` explicite évite ce faux 401.

### Annexe D — Contrôler une variable sans afficher sa valeur

```bash
docker exec <conteneur> sh -c '
  for v in NTFY_OPS_TOPIC OPENBAO_ROLE_ID OPENBAO_SECRET_ID; do
    eval "x=\${$v-}"
    [ -n "$x" ] && echo "$v=<défini>" || echo "$v=<ABSENT>"
  done'
```

### Annexe E — Glossaire

| Terme | Sens dans cet article |
| :--- | :--- |
| **Recette** | Environnement de validation qui utilise les images et les bases de production |
| **Idempotent** | Qui peut être rejoué sans effet supplémentaire |
| **Étape destructive** | Action qui retire des données et ne se défait que par restauration de sauvegarde |
| **Planificateur** | Composant du worker qui déclenche les tâches périodiques |
| **Coffre de clés** | Service (ici OpenBao) qui détient les clés de chiffrement et ne les exporte pas |
| **Re-tag** | Suppression puis recréation d'un tag Git sous le même nom, sur un autre commit |
