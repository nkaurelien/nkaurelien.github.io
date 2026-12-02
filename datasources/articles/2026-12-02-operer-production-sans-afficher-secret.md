---
id: operer-production-sans-afficher-secret
status: published
title: "Opérer la production sans jamais afficher un secret : vérifier sans voir"
date: 2026-12-02
categories: [Sécurité, DevSecOps, Production]
tags: secrets, exploitation, docker, ansible, curl, shell, agent-ia, journaux, gitleaks, rotation, sante
excerpt: "Un mot de passe affiché une seule fois dans un terminal peut se retrouver dans l'historique, un journal, une capture d'écran ou la conversation d'un assistant IA. La plupart des vérifications d'exploitation n'ont pourtant pas besoin de voir la valeur : un nom, un code HTTP, une empreinte suffisent."
lang: fr
---

# Opérer la production sans jamais afficher un secret : vérifier sans voir

*« Tu peux me montrer le mot de passe pour vérifier qu'il est bon ? » La question est légitime, la réponse est presque toujours non. Pour vérifier un secret, il suffit presque toujours de savoir s'il est là, s'il est le bon et s'il fonctionne. Aucune de ces trois questions n'exige de l'afficher.*

---

## Sommaire

1. [Généralités : où fuit un secret affiché](#1-généralités--où-fuit-un-secret-affiché)
2. [Contexte : une équipe réduite, deux pays, des assistants IA dans le terminal](#2-contexte--une-équipe-réduite-deux-pays-des-assistants-ia-dans-le-terminal)
3. [Retour d'expérience](#3-retour-dexpérience)
   - 3.1 La règle : pointer vers l'emplacement, jamais la valeur
   - 3.2 « Est-il là ? » : défini ou absent
   - 3.3 « Est-ce le bon ? » : comparer des empreintes
   - 3.4 « Fonctionne-t-il ? » : un code HTTP suffit
   - 3.5 Lire depuis un fichier ou l'entrée standard, jamais depuis la ligne de commande
   - 3.6 Faire travailler le conteneur qui détient déjà le secret
   - 3.7 Modifier un fichier d'environnement sans l'afficher
   - 3.8 Les noms aussi peuvent être des secrets
   - 3.9 L'export « tout le dépôt en un fichier »
4. [À retenir](#4-à-retenir)
5. [Annexes](#5-annexes)

---

## 1. Généralités : où fuit un secret affiché

Un secret affiché une seule fois ne disparaît pas avec l'écran. Il peut rester à plusieurs endroits :

| Où | Combien de temps | Qui y a accès |
| :--- | :--- | :--- |
| Historique du shell (`~/.zsh_history`, `~/.bash_history`) | Des années | Toute personne ou tout outil qui lit le répertoire personnel |
| Liste des processus (`ps aux`, `/proc/<pid>/cmdline`) | Le temps de la commande | Tous les utilisateurs de la machine |
| Journaux CI, journaux Ansible, `docker logs` | Selon la rétention | L'équipe, parfois un service tiers |
| Capture d'écran, partage d'écran, enregistrement de réunion | Indéfiniment | Les participants, le service de visio |
| Ticket, message de chat, e-mail | Indéfiniment | Toute l'organisation, la recherche plein texte |
| Conversation d'un assistant IA | Selon la politique du fournisseur | Le fournisseur, d'éventuels journaux d'audit |

Le dernier cas est récent et souvent oublié. Un assistant qui exécute des commandes dans un terminal **voit leur sortie**. Si une commande affiche un mot de passe, celui-ci entre dans la conversation, qui transite hors de la machine et peut être conservée.

L'idée de cet article est simple. On vérifie un secret sur trois questions : est-il **présent**, est-il **le bon**, **fonctionne-t-il** ? Aucune ne demande de voir la valeur.

## 2. Contexte : une équipe réduite, deux pays, des assistants IA dans le terminal

Le contexte est celui de mon article précédent sur la [mise en production dans deux pays](/blog/mise-en-production-deux-pays-migration-donnees-retour-experience) : une plateforme de santé hébergée sur deux serveurs, avec pour chacun une base documentaire, un coffre de clés, un fournisseur d'identité et trois environnements (dev, recette, production).

Côté secrets, cela représente plusieurs dizaines de valeurs : identifiants de base, clés d'API de prestataires (paiement, SMS, messagerie), identifiants d'accès au coffre, secrets clients du fournisseur d'identité, clés de signature des images, noms de canaux d'alerte. Ils vivent :

- sur le poste d'exploitation, dans un répertoire `.secrets/` ignoré par Git, **un fichier par secret, contenant la valeur seule**, accompagné d'un `.readme` qui dit d'où il vient et où il sert ;
- sur les serveurs, dans les fichiers d'environnement des services ;
- dans les variables masquées de la CI.

L'équipe est réduite, et une grande partie de l'exploitation se fait avec des **assistants IA** qui exécutent les commandes. C'est ce qui a rendu la règle nécessaire : un humain évite d'afficher un mot de passe par réflexe, un agent le fait si personne ne le lui interdit.

## 3. Retour d'expérience

### 3.1 La règle : pointer vers l'emplacement, jamais la valeur

La règle est écrite en tête des instructions du dépôt, celles que lisent les assistants IA comme les humains :

> Ne jamais afficher la valeur d'un secret (mot de passe, jeton, clé privée, phrase de passe) dans une réponse, **même si l'utilisateur la demande explicitement**. Indiquer où elle se trouve et la commande pour la lire.

La clause « même si on la demande » est la plus importante. Sans elle, la règle cède à la première demande pressée (« donne-moi juste le mot de passe, je suis en train de debugger »). Avec elle, la réponse devient : « Il est dans `.secrets/<nom>`. Pour le copier : `pbcopy < .secrets/<nom>`. » La personne obtient la valeur dans son presse-papier, sans qu'elle passe par la conversation.

En pratique, cette règle n'a jamais bloqué une opération. Elle a surtout obligé à écrire de meilleures vérifications.

### 3.2 « Est-il là ? » : défini ou absent

C'est la question la plus fréquente après un déploiement : le service voit-il bien la nouvelle variable ? On la pose **au processus**, dans le conteneur, et on ne répond que par « défini » ou « absent » :

```bash
docker exec <conteneur> sh -c '
  for v in DB_PASSWORD VAULT_SECRET_ID PAYMENT_API_KEY; do
    eval "x=\${$v-}"
    [ -n "$x" ] && echo "$v=<défini>" || echo "$v=<ABSENT>"
  done'
```

Pour les variables qui ne sont **pas** secrètes (URL publique, suffixe de base, drapeau de fonctionnalité), on affiche la valeur : c'est elle qu'on veut contrôler. La liste des deux catégories doit être explicite dans le script, et ne pas dépendre du jugement du moment.

Deux pièges à connaître :

- `docker inspect <conteneur>` affiche **toutes** les variables d'environnement en clair. C'est pratique pour une image, et un piège pour un conteneur de production.
- Un `env | grep DB` « juste pour voir le nom » affiche aussi la valeur.

### 3.3 « Est-ce le bon ? » : comparer des empreintes

Le secret est sur le serveur et sur le poste. Sont-ils identiques ? On compare des **empreintes**, ou mieux, on fait la comparaison sans rien afficher :

```bash
# Comparaison directe : seul le résultat sort
ssh serveur 'grep -m1 "^DB_PASSWORD=" /chemin/env.production | cut -d= -f2-' \
  | cmp -s - .secrets/db-password && echo "identique" || echo "DIFFÉRENT"
```

Si une empreinte doit être notée (dans un ticket, pour suivre une rotation), on n'en garde que les premiers caractères. Huit caractères hexadécimaux suffisent à distinguer deux valeurs, et ne permettent pas de retrouver un secret à forte entropie.

Attention aux faux « différent » : un retour à la ligne final dans le fichier, des guillemets autour de la valeur dans le fichier d'environnement, un encodage URL dans une chaîne de connexion. Une comparaison qui échoue demande de **normaliser**, pas d'afficher.

### 3.4 « Fonctionne-t-il ? » : un code HTTP suffit

Pour savoir si un identifiant est valide, le plus simple est de l'utiliser et de ne regarder que le code de retour :

```bash
curl -s -o /dev/null -w "%{http_code}\n" \
  -K <(printf 'user = "admin:%s"\n' "$(cat .secrets/ntfy-admin-password)") \
  https://alertes.exemple.org/v1/account
# 200 : valide — 401 : refusé
```

`-o /dev/null` jette le corps de la réponse, qui peut contenir un jeton. `-w "%{http_code}"` ne garde que le code. `-K` lit la configuration (et donc l'identifiant) depuis un descripteur de fichier : la valeur n'apparaît pas dans la liste des processus.

C'est aussi ce que font nos routes de santé : `/healthcheck/encryption` répond 200 si le backend obtient sa clé auprès du coffre, sans jamais renvoyer la clé ni son identifiant.

### 3.5 Lire depuis un fichier ou l'entrée standard, jamais depuis la ligne de commande

Toute valeur tapée dans une commande finit dans l'historique du shell, et toute valeur passée en argument est visible dans `ps` le temps de son exécution. D'où trois habitudes :

| À éviter | À préférer |
| :--- | :--- |
| `curl -u admin:MotDePasse …` | `curl -K <(…)` ou `--netrc-file` |
| `mysql -pMotDePasse` | variable d'environnement le temps de la commande, ou fichier d'options |
| `vault login JETON` | `vault login -` avec le jeton sur l'entrée standard |
| `echo "MotDePasse" \| gpg …` | `gpg … < .secrets/fichier` |
| `export TOKEN=abc123` dans le terminal | `TOKEN="$(cat .secrets/token)" commande` |

Le même principe vaut pour le déverrouillage du coffre de clés : les parts de déverrouillage, chiffrées avec PGP, passent par un **tube** depuis le déchiffrement jusqu'à la commande de déverrouillage, sans jamais être écrites ni affichées.

Côté Ansible, toute tâche qui manipule un secret porte `no_log: true`. Sans cela, un échec affiche les arguments de la tâche dans la sortie… et dans le journal de la CI.

### 3.6 Faire travailler le conteneur qui détient déjà le secret

Pour compter les documents d'une base de production, l'approche naïve consiste à récupérer l'URL de connexion avec ses identifiants, puis à lancer `curl` depuis le poste. L'identifiant traverse alors le réseau, le terminal et l'historique.

L'approche retenue fait l'inverse : on **envoie le script** au conteneur du backend, qui connaît déjà l'URL de la base, et on ne récupère que le résultat.

```bash
docker exec -i <conteneur-backend> python3 - < compter_documents.py
```

Le script lit `COUCHDB_URL` dans son propre environnement, construit l'en-tête d'authentification et n'imprime que des noms de bases et des nombres (le script complet est en annexe). Deux règles :

- le script **n'écrit rien** dans le conteneur, ou supprime ce qu'il a écrit ;
- en cas d'erreur, il affiche le **code** (`401`, `404`), jamais l'URL complète.

Ce même principe sert aux commandes d'administration : l'outil en ligne de commande est livré **dans l'image** du backend, avec la même configuration que le service. On l'exécute par `docker exec`, sans recopier la configuration ailleurs.

### 3.7 Modifier un fichier d'environnement sans l'afficher

Ajouter une variable dans un fichier d'environnement de production paraît simple. La tentation est d'ouvrir le fichier dans un éditeur, ce qui l'affiche entièrement, partage d'écran compris. La procédure retenue :

1. **sauvegarde datée** du fichier, à côté de l'original, avec les mêmes droits (`env.production.bac.01-12-2026-motif`) ;
2. **ajout ou remplacement ciblé** de la ligne, avec la valeur lue sur l'entrée standard si elle est secrète ;
3. affichage **des seuls noms** de variables modifiés, pour contrôle ;
4. redéploiement, puis vérification « défini / absent » dans le conteneur (§ 3.2).

Les sauvegardes `.bac.*` contiennent les mêmes secrets que l'original. Elles doivent avoir les mêmes droits, et elles sont rapatriées sur le poste d'exploitation dans `.secrets/env/<pays>/`, puis sauvegardées avec le reste.

C'est d'ailleurs un point à ne pas négliger : `.secrets/` est ignoré par Git, donc **il n'existe nulle part ailleurs**. Après toute modification, une commande l'envoie, sous forme d'archive datée, sur un stockage réseau interne. Un secret qu'on ne peut plus retrouver est presque aussi gênant qu'un secret qui a fuité.

### 3.8 Les noms aussi peuvent être des secrets

Les alertes d'exploitation passent par un service de notifications push. Sur ce type de service, connaître le **nom d'un canal** suffit souvent pour s'y abonner, et parfois pour y publier. Nos noms de canaux sont donc dérivés d'un secret (une empreinte tronquée du secret et d'un libellé) et traités comme des secrets :

- ils ne sont jamais écrits dans le dépôt, les tickets ou les journaux ;
- la console d'administration est le seul endroit où ils apparaissent, sous forme de QR code pour s'abonner ;
- la vérification se fait comme pour un mot de passe : « défini » dans le conteneur, et code HTTP d'une publication de test.

Ce cas montre une conséquence de la rotation. Changer le secret change tous les noms, donc **tous les abonnés doivent se réabonner**. Une rotation n'est terminée que quand plus personne n'utilise l'ancien nom, pas quand le nouveau est déployé.

### 3.9 L'export « tout le dépôt en un fichier »

Le seul incident sérieux de cette période n'est pas venu d'un terminal. Un outil qui exporte tout le dépôt dans un seul fichier, pour le donner à un modèle de langage, a produit un fichier de 85 Mo. Cet outil respecte `.gitignore`, mais pas les exclusions propres à Docker, ni les fichiers locaux non suivis mais présents dans l'arborescence. Le fichier contenait donc des secrets et des extraits de base de données, et il a été commité par accident.

Nous en avons tiré trois mesures :

- l'outil est **interdit** dans les instructions du dépôt, pour les humains comme pour les assistants ;
- un hook pre-commit refuse tout fichier qui ressemble à un tel export ;
- un job de CI bloque la pipeline si un export de ce type apparaît malgré tout, en plus de la détection de secrets classique (gitleaks).

La purge de l'historique et la rotation de chaque secret exposé sont décrites dans [un article précédent](/blog/secrets-en-clair-git-detection-purge-prevention). La leçon propre à cet incident : **tout outil qui agrège des fichiers pour les envoyer ailleurs est un canal de fuite**, quel que soit son usage affiché.

## 4. À retenir

- **Trois questions, aucune valeur** : est-il présent (« défini / absent »), est-ce le bon (comparaison ou empreinte tronquée), fonctionne-t-il (code HTTP) ?
- **Pointez vers l'emplacement, jamais vers la valeur**, même quand on vous la demande. Donnez le chemin et la commande pour la copier.
- **Un assistant IA qui exécute des commandes lit leurs sorties.** Ce qu'une commande affiche, la conversation le contient.
- **Jamais de secret en argument** : il apparaît dans `ps` et dans l'historique. Utilisez un fichier, l'entrée standard, `curl -K`, `--netrc-file`.
- **Envoyez le script au conteneur qui détient déjà l'identifiant** plutôt que de sortir l'identifiant du conteneur.
- **`docker inspect` et `env` affichent tout** : à éviter sur un conteneur de production.
- **`no_log: true`** sur toute tâche Ansible qui touche un secret.
- **Une sauvegarde d'un fichier de secrets est un fichier de secrets** : mêmes droits, même sauvegarde.
- **Les noms de canaux, d'URL de webhook ou de buckets peuvent être des secrets.** Traitez-les comme tels.
- **Tout outil qui agrège le dépôt est un canal de fuite.** Interdisez-le, et bloquez-le au commit et en CI.

## 5. Annexes

### Annexe A — Aide-mémoire

| Je veux savoir… | Commande | Ce qui s'affiche |
| :--- | :--- | :--- |
| si la variable est vue par le service | `docker exec c sh -c '[ -n "${VAR-}" ] && echo défini \|\| echo ABSENT'` | `défini` / `ABSENT` |
| si deux copies sont identiques | `cmp -s fichierA fichierB && echo identique` | `identique` / rien |
| si deux copies distantes sont identiques | `ssh s 'cat /chemin' \| cmp -s - .secrets/x && echo identique` | `identique` / rien |
| une empreinte à noter | `sha256sum < .secrets/x \| cut -c1-8` | 8 caractères |
| si l'identifiant fonctionne | `curl -s -o /dev/null -w '%{http_code}' -K <(…) URL` | `200` / `401` |
| copier une valeur pour la coller | `pbcopy < .secrets/x` (macOS), `xclip -sel c < .secrets/x` (Linux) | rien |

### Annexe B — Compter les documents d'une base depuis le conteneur

```python
# compter_documents.py — exécuté DANS le conteneur du backend
import base64, json, os, urllib.error, urllib.parse, urllib.request

u = urllib.parse.urlsplit(os.environ["COUCHDB_URL"])
base = f"{u.scheme}://{u.hostname}:{u.port}"
cred = f"{urllib.parse.unquote(u.username)}:{urllib.parse.unquote(u.password)}"
headers = {"Authorization": "Basic " + base64.b64encode(cred.encode()).decode()}

def get(path):
    req = urllib.request.Request(base + path, headers=headers)
    return json.load(urllib.request.urlopen(req))

for db in get("/_all_dbs"):
    if not db.endswith("-prod"):
        continue
    try:
        print(db, get("/" + urllib.parse.quote(db, safe=""))["doc_count"])
    except urllib.error.HTTPError as e:
        print(db, "erreur", e.code)  # le code, jamais l'URL
```

```bash
docker exec -i <conteneur-backend> python3 - < compter_documents.py
```

`urllib` propose un `HTTPBasicAuthHandler`, mais il attend un défi `401` avant d'envoyer les identifiants. Certaines bases ne répondent pas comme il l'attend, et l'on obtient un faux `401`. L'en-tête `Authorization` explicite évite ce piège.

### Annexe C — Remplacer une ligne d'un fichier d'environnement sans l'afficher

Le script part du poste par la ligne de commande SSH (il n'est pas secret), la valeur part par l'**entrée standard** :

```python
# set_env.py — usage : set_env.py <fichier> <VARIABLE>, valeur sur stdin
import os, re, shutil, sys, time

path, var = sys.argv[1], sys.argv[2]
val = sys.stdin.read().rstrip("\n")
stamp = time.strftime("%d-%m-%Y")
shutil.copy2(path, f"{path}.bac.{stamp}-{var}")  # copy2 garde les droits

lines = open(path).read().splitlines()
pattern = re.compile(rf"^{re.escape(var)}=")
found = any(pattern.match(l) for l in lines)
lines = [f"{var}={val}" if pattern.match(l) else l for l in lines]
if not found:
    lines.append(f"{var}={val}")

tmp = path + ".tmp"
with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
    fh.write("\n".join(lines) + "\n")
shutil.copymode(path, tmp)
os.replace(tmp, path)
print(var, "remplacé" if found else "ajouté")  # le nom, jamais la valeur
```

```bash
ssh serveur "python3 -c '$(cat set_env.py)' /chemin/env.production PAYMENT_API_KEY" \
  < .secrets/payment-api-key-fr
```

La valeur ne passe ni par les arguments (donc pas par `ps`), ni par l'historique, ni par l'écran. L'écriture passe par un fichier temporaire renommé, pour ne jamais laisser un fichier d'environnement à moitié écrit.

### Annexe D — Organisation du répertoire `.secrets/`

```text
.secrets/
├── db-password              # la valeur seule, sans retour à la ligne final
├── db-password.readme       # d'où elle vient, où elle sert, date de rotation
├── payment-api-key-fr       # suffixe pays quand la valeur diffère
├── payment-api-key-tn
└── env/
    ├── fr/                  # copies des fichiers d'environnement serveur (.bac.*)
    └── tn/
```

Une valeur par fichier rend possibles toutes les commandes de cet article : `cmp`, `sha256sum <`, `pbcopy <`, `"$(cat …)"`. Un fichier unique `KEY=valeur` oblige à `grep`, et `grep` affiche.
