---
id: fermer-serveur-ntfy-sans-perdre-alertes-comptes-acl-jetons
status: published
title: "Sécuriser un canal d'alertes : pourquoi un nom secret n'est pas un contrôle d'accès, et comment fermer un système en service sans rien casser"
date: 2026-12-09
categories: [Sécurité, DevOps, Infrastructure]
tags: ntfy, notifications, controle-acces, moindre-privilege, capability-url, migration, parallel-change, ansible, securite, audit
excerpt: "Un serveur de notifications d'exploitation est un actif de sécurité : il révèle l'état du système et l'équipe fait confiance à ce qu'il affiche. Protéger ses canaux par des noms secrets relève de l'URL de capacité, pas du contrôle d'accès. Cet article explique pourquoi, en tire un modèle d'autorisation fondé sur le moindre privilège, puis montre que la vraie difficulté est ailleurs : fermer un système qui tourne sans perdre de messages. Illustration avec ntfy, à partir d'un retour d'expérience."
lang: fr
---

# Sécuriser un canal d'alertes : pourquoi un nom secret n'est pas un contrôle d'accès, et comment fermer un système en service sans rien casser

*« Personne ne peut deviner le nom du sujet. » La phrase rassure. Elle désigne pourtant un mécanisme sans révocation, sans séparation entre lire et écrire, et qui ne dit jamais qui a fait quoi. Et quand on décide enfin d'ajouter une vraie authentification, une autre difficulté apparaît : un système en service ne se ferme pas d'un coup sans que quelque chose casse.*

Les serveurs de notifications push auto-hébergés, comme [ntfy](https://ntfy.sh), ont rendu trivial l'envoi d'une alerte sur un téléphone : un `POST` HTTP sur une URL suffit. Cette simplicité a un revers. Par défaut, ntfy n'exige aucune authentification. Les sujets (*topics*) n'ont pas à être créés : ils existent dès qu'on y publie. La seule protection est donc souvent le nom du sujet, choisi long et aléatoire.

Cet article part d'un cas réel : le serveur ntfy qui portait les alertes d'exploitation d'une application SaaS déployée dans deux régions. Un audit d'intrusion externe l'a jugé insuffisamment protégé (gravité moyenne, CVSS 6.5). L'article se lit en deux temps. Le premier est une **question de conception** : pourquoi la protection par nom secret ne suffit pas, et quel modèle d'autorisation adopter. Le second est une **question de migration** : comment passer d'un système ouvert à un système fermé alors que des dizaines de programmes en dépendent, sans perdre une seule alerte.

---

## 1. Un canal d'alertes est un actif de sécurité

On pense rarement aux alertes d'exploitation comme à des données sensibles. Elles le sont pourtant sur les trois axes classiques de la sécurité.

**Confidentialité.** Une alerte décrit l'état interne du système : un service qui redémarre, un job qui échoue, une connexion suspecte, un coffre de secrets qui se verrouille. Pour un attaquant, c'est un renseignement précieux : il sait quand le système est fragilisé et quelle défense vient de réagir.

**Intégrité.** C'est l'axe le plus sous-estimé. L'équipe fait confiance au canal, parce qu'il vient de ses propres outils. Un faux message qui annonce une panne et propose un lien « pour vérifier » est un hameçonnage d'une efficacité redoutable, puisqu'il emprunte la crédibilité du système lui-même. Lors de l'audit, l'auditeur a d'ailleurs publié sans aucun identifiant un message sur un sujet inventé, `/admin`.

**Disponibilité.** Un canal saturé de faux messages finit ignoré : c'est la *fatigue d'alerte*, et l'alerte qui compte se perd dans le bruit.

| Acteur | Capacité sans contrôle d'accès | Conséquence |
|---|---|---|
| Anonyme qui devine ou obtient un nom de sujet | lire les alertes | cartographie du système et de ses incidents |
| Anonyme quelconque | publier sur n'importe quel sujet, même inventé | hameçonnage ciblé, fausses alertes |
| Publieur légitime compromis (un service applicatif) | lire les alertes des autres services | escalade du renseignement |

Le modèle de menace tient en une phrase : **le canal doit garantir qui peut lire, qui peut écrire, et sur quoi.** Un nom secret ne garantit aucune de ces trois choses.

---

## 2. Pourquoi l'obscurité ne suffit pas : le nom secret est une URL de capacité

Avant l'audit, la défense en place n'était pas naïve. Chaque nom de sujet était dérivé d'un secret (un préfixe lisible suivi d'une empreinte de 24 caractères), et une procédure permettait de tous les changer en cas de fuite.

Ce mécanisme a un nom : l'**URL de capacité** (*capability URL*). Connaître l'URL suffit pour obtenir l'accès. Le W3C a décrit ses bonnes pratiques et ses limites[^capability]. Elle convient à un lien de partage ponctuel. Comme contrôle d'accès permanent, elle a trois défauts structurels.

1. **Pas de séparation des droits.** Le nom donne à la fois la lecture et l'écriture. On ne peut pas autoriser un service à publier sans lui permettre aussi d'écouter.
2. **Pas de révocation fine.** Le nom est partagé par tous les abonnés et tous les publieurs. Retirer l'accès à un seul d'entre eux oblige à changer le nom pour tout le monde.
3. **Pas d'attribution.** Le serveur ne sait pas qui publie : un message légitime et un message forgé sont indiscernables.

Il y a aussi la question de la diffusion. Un nom de sujet est fait pour être partagé : il circule dans des QR codes d'abonnement, des fichiers de configuration, des captures d'écran, des tickets. Plus un secret est fait pour circuler, moins il reste secret. Enfin, il ne protège rien de ce qui n'existe pas encore : n'importe qui peut publier sur un sujet nouveau, puisque ntfy le crée à la volée.

Le principe de Kerckhoffs[^kerckhoffs] le résume : la sécurité d'un système doit reposer sur un secret **révocable et attribué** (une clé, un jeton), pas sur le fait que le mécanisme ou son adressage restent cachés. Les noms aléatoires ne sont pas inutiles pour autant. Gardés en complément, ils relèvent de la défense en profondeur. Mais l'absence d'authentification sur une fonction critique est une faiblesse répertoriée (CWE-306)[^cwe306], et c'est elle qu'il faut traiter.

---

## 3. Un modèle d'autorisation : trois principes, trois décisions

Les versions récentes de ntfy (2.14 et suivantes) permettent de déclarer les comptes, les droits et les jetons d'accès directement dans le fichier de configuration. Le modèle peut donc être décrit, relu et versionné comme le reste de l'infrastructure. Le mécanisme est simple. Ce qui compte, ce sont les décisions de conception qu'on y inscrit. Trois principes les guident.

### 3.1 Moindre privilège : des droits par rôle et par famille de sujets

Le principe de moindre privilège, formulé par Saltzer et Schroeder dès 1975[^saltzer], demande que chaque acteur n'ait que les droits nécessaires à sa fonction. Appliqué à un canal d'alertes, il oblige à distinguer ceux qui **émettent** de ceux qui **reçoivent**.

Les sujets ont été regroupés en familles par un préfixe : les alertes d'exploitation (`ops-*`), celles de la supervision de disponibilité (`uptime-alerts-*`) et les messages entre développeurs (`dev-*`). Les droits portent ensuite sur ces motifs :

```yaml
auth-default-access: deny-all            # par défaut, personne n'a droit à rien
auth-access:                             # compte : motif de sujets : droit
  - "svc-backend:ops-*:write-only"       # les services applicatifs émettent, n'écoutent pas
  - "svc-infra:ops-*:write-only"         # l'outillage aussi
  - "svc-infra:uptime-alerts-*:write-only"
  - "team:ops-*:read-write"              # l'équipe lit tout
  - "team:uptime-alerts-*:read-only"
  - "team:dev-*:read-write"
```

Un service applicatif compromis peut toujours émettre une fausse alerte : c'est le prix de sa fonction. Mais il ne lit plus rien, et il ne peut plus publier hors de sa famille de sujets. L'inscription libre et la réservation de sujets par les utilisateurs sont désactivées : aucun compte n'existe sans avoir été déclaré.

### 3.2 Séparer les identités humaines et les identités machines

Les humains et les programmes n'ont ni les mêmes usages ni le même cycle de vie. Les humains utilisent un compte à mot de passe, saisi une fois dans l'application mobile. Les programmes utilisent des **jetons d'accès**, envoyés dans l'en-tête `Authorization: Bearer`. Les deux types d'identifiants sont indépendants : changer le mot de passe de l'équipe ne casse aucun service, et révoquer un jeton ne déconnecte aucun téléphone.

### 3.3 La granularité de révocation : un identifiant par consommateur

C'est la décision la moins intuitive. Trois comptes suffisent pour exprimer les droits, et un seul jeton par compte suffirait techniquement. Nous avons pourtant émis **un jeton par publieur** : un par région pour les services applicatifs, un pour l'outil de supervision, un pour le script de l'équipe, etc.

La justification tient à la révocation. Un identifiant partagé par N consommateurs a un coût de révocation proportionnel à N : s'il fuit, il faut le remplacer partout, donc redéployer N services sous la contrainte de l'incident. Un identifiant par consommateur ramène ce coût à 1. L'exposition varie aussi beaucoup d'un consommateur à l'autre : un jeton saisi dans l'interface d'un outil tiers et stocké dans sa base de données est bien plus exposé qu'un fichier lisible par le seul administrateur du serveur. Lui donner son propre jeton isole ce risque. Enfin, chaque jeton porte une étiquette (« supervision », « région A »), qui documente à quoi il sert au moment de le retirer.

On dissocie donc deux questions souvent confondues : **qu'a-t-on le droit de faire ?** (le compte et ses droits) et **qui l'a reçu, et comment le reprendre ?** (le jeton).

---

## 4. Le vrai problème : fermer un système en service

Le modèle cible tient en vingt lignes de configuration. L'activer en production en tient une : `auth-default-access: deny-all`. C'est précisément le piège.

### 4.1 L'ordre naïf perd des messages

Dans l'ordre naïf, on ferme d'abord le serveur, puis on met à jour les publieurs. Entre les deux, chaque publieur reçoit un refus et son message est perdu. Le pire est que ce n'est pas aléatoire : les messages perdus sont ceux émis pendant la fenêtre, donc ceux qui accompagnent un déploiement ou un incident, précisément ceux qu'on ne peut pas se permettre de perdre.

On retrouve un problème classique de l'évolution des systèmes : changer un contrat partagé entre un fournisseur et ses clients sans les synchroniser tous à la même seconde. La réponse classique est le **changement en parallèle** (*parallel change*, ou *expand / contract*)[^parallel]. On élargit d'abord le contrat pour qu'il accepte l'ancien et le nouveau comportement. On migre ensuite les clients un par un. On ne resserre le contrat qu'une fois le dernier client migré.

### 4.2 Mesurer les états intermédiaires plutôt que les supposer

Pour appliquer ce principe, il faut savoir exactement comment le serveur se comporte dans chaque état. La documentation ne dit pas tout. Nous avons donc mesuré, sur une instance locale avec la configuration cible :

| Requête du publieur | Serveur sans authentification | Authentification active, anonymes admis (`read-write`) | Authentification active, anonymes refusés (`deny-all`) |
|---|---|---|---|
| sans identifiant | accepté | accepté | **refusé (403)** |
| jeton valide | accepté (en-tête ignoré) | accepté | accepté |
| identifiant obsolète | accepté (en-tête ignoré) | **refusé (401)** | refusé (401) |

La première ligne et la deuxième confirment que l'élargissement existe. Un serveur sans authentification ignore l'en-tête `Authorization` : on peut donc équiper tous les publieurs de leur jeton **avant** de toucher au serveur, sans aucun risque. L'état intermédiaire `read-write` accepte à la fois les anciens et les nouveaux clients. C'est la phase « élargie » du changement en parallèle.

La troisième ligne est la surprise, et elle justifie à elle seule la mesure. Des mois plus tôt, une protection HTTP *Basic* avait été posée sur le proxy placé devant ntfy, puis retirée. Les services applicatifs envoyaient toujours cet en-tête `Basic`, devenu inoffensif parce que personne ne le vérifiait. Dès que ntfy gère lui-même l'authentification, il vérifie l'en-tête, ne reconnaît pas l'utilisateur et **refuse le message, même quand les anonymes sont admis**. Un client qui n'envoyait rien serait passé sans encombre. Un client qui envoyait un identifiant obsolète cassait dès la phase intermédiaire, réputée sans risque.

La leçon dépasse ntfy : **un état intermédiaire « permissif » n'est pas forcément rétrocompatible.** Il faut inventorier ce que chaque client envoie réellement, pas seulement savoir s'il s'authentifie.

### 4.3 Trois temps

La bascule a donc suivi trois temps :

1. **Équiper les publieurs** : chacun reçoit son jeton. Le serveur ne change pas.
2. **Élargir** : le serveur active comptes, droits et jetons, mais admet encore les anonymes. Les jetons sont vérifiés en conditions réelles. Les humains ajoutent le compte de l'équipe dans leur application, à leur rythme.
3. **Resserrer** : une fois tous les publieurs et tous les abonnés migrés, le serveur refuse les anonymes.

Chaque étape est réversible en une commande : revenir à `read-write` réadmet les anonymes sans supprimer les comptes.

---

## 5. Les angles morts de l'inventaire

Le changement en parallèle suppose de connaître tous les clients. C'est là que le temps a été passé, et c'est là que se trouvent les enseignements les plus transposables.

### 5.1 Un client qui ne relit pas sa configuration

Les services applicatifs reçoivent leur jeton par une variable d'environnement, chargée depuis un fichier au démarrage du conteneur. Or le redémarrage d'un conteneur Docker **ne relit pas** ce fichier : le conteneur repart avec son environnement d'origine. Il faut recréer le conteneur. Et la recréation a son propre effet de bord : elle fait disparaître les rattachements réseau ajoutés à la main après coup, qui ne figurent pas dans la description du service.

Le principe général : **un changement de configuration n'est appliqué que lorsqu'on a vérifié qu'il est lu.** Après chaque recréation, nous avons contrôlé la présence du jeton dans le conteneur (sans en afficher la valeur), l'état de santé du service et ses réseaux.

### 5.2 Un secret qui fuit par la liste des processus

L'une des alertes part d'un script shell qui utilise `curl`. Passer le jeton en argument (`-H "Authorization: Bearer …"`) l'expose dans la liste des processus, lisible par tout utilisateur de la machine : c'est une faiblesse répertoriée (CWE-214)[^cwe214]. `curl` sait lire ses en-têtes sur l'entrée standard, ce qui garde le jeton hors des arguments :

```bash
printf 'Authorization: Bearer %s\n' "$NTFY_TOKEN" \
  | curl -fsS -H @- -H "Title: $TITLE" --data-binary "$MESSAGE" "$NTFY_URL"
```

### 5.3 Les clients qui n'ont pas besoin d'être migrés

L'inventaire sert aussi à éviter le zèle inutile. Les sondes de supervision vérifient seulement que le serveur répond, via un point de santé qui reste public même une fois le serveur fermé. Les migrer n'aurait rien apporté, et chaque changement inutile est une occasion d'erreur.

### 5.4 Les environnements qui partagent le même code d'infrastructure

Le même module d'installation de ntfy servait aussi à deux environnements de test locaux, qui hébergent chacun leur propre serveur. Le nouveau défaut, `deny-all`, les aurait fermés au prochain déploiement, sans qu'aucun jeton n'existe pour leurs services. Un changement de valeur par défaut dans un code d'infrastructure partagé est un changement pour **tous** ses utilisateurs, pas seulement pour la cible visée.

### 5.5 L'état désiré vit dans le dépôt

Pendant la phase intermédiaire, l'état `read-write` a été inscrit explicitement dans la configuration du serveur. Sans cela, n'importe quel redéploiement sans rapport (une mise à jour de la supervision, par exemple) aurait appliqué le nouveau défaut et fermé le serveur par surprise. Le symétrique est vrai à la fin : la fermeture, déployée depuis une branche de travail, devait être **fusionnée** dans la branche principale. Sinon, le déploiement suivant lancé depuis cette branche aurait rétabli l'état ouvert. Avec une infrastructure décrite en code, l'état réel d'un serveur n'est qu'une copie temporaire de l'état décrit dans le dépôt. Une fermeture qui n'est pas dans le dépôt n'est pas acquise.

---

## 6. Vérifier sans exposer

La vérification obéit à une règle simple : **ne jamais afficher un secret pour prouver qu'il fonctionne.** On observe des effets : des codes HTTP (403 pour un anonyme, 200 pour un jeton valide) et le nom du compte renvoyé par le serveur pour chaque jeton. Les publications de test visent un sujet sonde aléatoire, auquel personne n'est abonné, pour ne pas déclencher les téléphones à chaque contrôle.

Deux subtilités méritent d'être notées.

**La vérification peut elle-même être un incident.** En phase intermédiaire, un test « une publication anonyme doit être refusée » réussit à publier, puisque les anonymes sont encore admis. Le message part réellement, y compris sur `/admin`, vers de vrais abonnés. Un contrôle conçu pour l'état final n'est pas forcément inoffensif dans l'état intermédiaire. Pendant la transition, l'outil de contrôle n'a donc vérifié que les jetons.

**Un test unitaire du serveur ne prouve pas le bon fonctionnement de bout en bout.** Qu'un jeton soit valide ne dit pas qu'il est présent dans le bon conteneur, ni que le message arrive sur un téléphone. La vérification finale a combiné trois niveaux :
- les codes HTTP, sur chacun des noms de domaine du serveur ;
- une alerte réelle émise depuis la production de chaque région ;
- la lecture des journaux du serveur, pour s'assurer qu'aucun client oublié n'était refusé.

Une semaine plus tard, après plusieurs redéploiements sans rapport, un nouveau contrôle a confirmé que l'état fermé tenait.

---

## 7. Ce que ce dispositif ne règle pas

- **L'attribution côté humains.** L'équipe partage un compte. Savoir *qui* a lu une alerte demanderait un compte par personne, donc une gestion des arrivées et des départs. Pour une équipe de quelques personnes, nous avons choisi un mot de passe partagé, rangé dans un gestionnaire de mots de passe et changé au départ d'un membre. C'est un compromis assumé, pas une propriété du système.
- **L'abonné silencieusement déconnecté.** Un téléphone qui n'a pas ajouté le compte ne reçoit plus rien, et rien ne le signale. L'annonce faite à l'équipe réduit le risque. Le seul contrôle fiable reste de demander à chacun s'il a reçu l'alerte de test.
- **Le passé.** L'ancien mot de passe *Basic* figurait en clair dans une page de documentation. Le retirer du fichier ne le retire pas de l'historique du dépôt : un secret qui a fui se change, il ne s'efface pas.
- **L'abus de disponibilité.** L'authentification protège les sujets, pas le service lui-même. Un serveur joignable depuis Internet reste exposé au déni de service. Les limites de débit et le proxy placé en amont restent la défense.
- **Le publieur légitime compromis.** Il peut toujours émettre de fausses alertes dans sa famille de sujets. Le moindre privilège réduit le périmètre de l'abus, il ne l'élimine pas.

---

## Conclusion

Protéger un canal d'alertes par des noms secrets, c'est confondre la difficulté à trouver une ressource avec le droit d'y accéder. Une URL de capacité n'offre ni séparation lecture / écriture, ni révocation fine, ni attribution. Un modèle fondé sur le moindre privilège corrige cela : des droits par rôle et par famille de sujets, des identités distinctes pour les humains et les machines, et un identifiant par consommateur, pour que le coût d'une révocation reste constant.

Mais la conception n'était pas la partie difficile. La difficulté était de fermer un système en service. Le changement en parallèle y répond, à condition de mesurer réellement les états intermédiaires : un état « permissif » peut casser des clients qui envoient des identifiants obsolètes, et un contrôle pensé pour l'état final peut lui-même faire des dégâts pendant la transition. Le reste tient en une discipline : inventorier les clients sans en oublier, vérifier qu'une configuration est lue et pas seulement écrite, inscrire chaque état voulu dans le dépôt, et prouver le résultat sans jamais exposer un secret.

---

### Glossaire

- **ACL** (*Access Control List*) : liste qui associe à chaque identité les opérations permises sur chaque ressource.
- **Défense en profondeur** : superposition de mesures indépendantes, pour qu'une défaillance n'entraîne pas la compromission complète.
- **Fatigue d'alerte** : désensibilisation d'une équipe exposée à trop de notifications, qui finit par ignorer les plus importantes.
- **Jeton d'accès** (*bearer token*) : identifiant opaque dont la seule possession accorde l'accès ; il se révoque indépendamment du compte qui l'a reçu.
- **Moindre privilège** : principe selon lequel chaque acteur ne reçoit que les droits strictement nécessaires à sa fonction.
- **Publieur** : tout programme qui émet des messages vers le serveur de notifications.
- **Sujet** (*topic*) : canal nommé de ntfy, auquel on publie et auquel on s'abonne.
- **URL de capacité** : URL dont la seule connaissance donne accès à une ressource.

### Références

[^capability]: W3C Technical Architecture Group, *Good Practices for Capability URLs*, 2014.
[^kerckhoffs]: Auguste Kerckhoffs, « La cryptographie militaire », *Journal des sciences militaires*, 1883.
[^cwe306]: MITRE, *CWE-306 : Missing Authentication for Critical Function*.
[^saltzer]: Jerome H. Saltzer et Michael D. Schroeder, « The Protection of Information in Computer Systems », *Proceedings of the IEEE*, 63(9), 1975.
[^parallel]: Danilo Sato, « ParallelChange », martinfowler.com, 2014.
[^cwe214]: MITRE, *CWE-214 : Invocation of Process Using Visible Sensitive Information*.

Voir aussi : [une architecture homelab avec Docker, Traefik, Ofelia, Umami et ntfy](/blog/architecture-homelab-docker-traefik-ofelia-umami-ntfy), [la détection et la purge des secrets en clair dans git](/blog/secrets-en-clair-git-detection-purge-prevention) et [bien choisir son algorithme de hachage de mots de passe](/blog/choisir-algorithme-hachage-mots-de-passe-argon2id-bcrypt-pbkdf2).
