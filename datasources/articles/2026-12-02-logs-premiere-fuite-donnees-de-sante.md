---
id: logs-premiere-fuite-donnees-de-sante
status: published
title: "Les logs applicatifs, première fuite de données de santé"
date: 2026-12-02
categories: [Sécurité, DevSecOps, Python, Télésanté]
tags: logs, logging, securite, rgpd, hds, sentry, glitchtip, python, structlog, donnees-de-sante
excerpt: "Sur une plateforme de télésanté, nous avons retrouvé dans les journaux des mots de passe en clair, des plans de soins complets, des jetons OAuth et des listes de médecins. Aucune attaque : juste des logger.info oubliés. Retour sur une douzaine de correctifs, un filtre de logging Python et la checklist qui en est sortie."
lang: fr
---

# Les logs applicatifs, première fuite de données de santé

*On protège la base de données, on chiffre les champs sensibles, on trace chaque lecture de dossier dans une piste d'audit. Puis un `logger.info(data)` posé pendant un débogage recopie tout le dossier en clair dans un fichier texte lisible par le groupe. Sur une plateforme de télésanté, les journaux applicatifs ont été notre première fuite de données, et de loin.*

---

## 🧩 Le contexte

La plateforme (backend FastAPI, portails patient et médecin en Next.js, un worker de tâches planifiées, deux régions de déploiement) écrit ses journaux à plusieurs endroits en même temps. Une ligne de log ne reste jamais là où on l'a écrite :

```mermaid
flowchart LR
    Code["logger.info(...)<br/>backend, worker, portails"] -->|"stdout"| Docker["Logs du conteneur<br/>(docker logs, Dozzle)"]
    Code -->|"RotatingFileHandler"| File["app.log*<br/>sur l'hôte, 10 Mo × 5"]
    Docker -->|"Alloy"| Loki["Loki<br/>rétention 30 jours"]
    File -->|"Alloy"| Loki
    Code -->|"exceptions"| Err["Suivi d'erreurs<br/>(Sentry SaaS, puis GlitchTip)"]
    Loki --> Grafana["Grafana"]
```

Une seule ligne fautive se retrouve donc dans le flux du conteneur, dans un fichier persistant sur l'hôte, dans Loki pour trente jours, parfois chez un prestataire de suivi d'erreurs. Purger après coup veut dire purger à quatre endroits, dont un qui n'est pas chez nous.

La documentation interne posait pourtant le bon principe : deux mondes séparés. D'un côté **la preuve** (audit HDS, append-only, pseudonymisée, conservée 5 ans) ; de l'autre **l'observabilité** (« riche, verbeuse, purgeable », 30 jours dans Loki). Le problème est que « verbeuse » a été lu comme « on peut tout y mettre ». Or l'observabilité n'est pas un endroit où les données de santé ont le droit d'aller, même pour trente jours.

---

## 🔎 Ce qu'on a trouvé, fuite par fuite

Aucune de ces fuites ne vient d'une attaque. Toutes ont été trouvées en lisant nos propres logs, souvent en cherchant autre chose.

### 1. Le contenu médical des plans de soins

Deux méthodes du service des plans de soins journalisaient en **INFO** l'objet complet du plan, juste après la ligne « Care plan found. Patient: &lt;id&gt; » : indicateurs suivis, objectifs, questionnaires prescrits, noms du médecin et des confrères. Une donnée de santé, rattachée à un identifiant patient sur la ligne précédente, dans un fichier `app.log` persistant sur l'hôte.

Un comptage en lecture seule, sans afficher les lignes, a confirmé que le motif se répétait dans les fichiers de logs, et pas seulement en développement. Le correctif a tenu en deux lignes supprimées, livrées en hotfix ; on a gardé les traces qui ne portent que des identifiants (plan, patient, médecin). Mais un correctif de code ne traite que l'avenir : une fuite de ce type appelle aussi la purge des lignes déjà écrites, l'évaluation de l'incident au regard du RGPD et une revue des permissions des fichiers de logs.

### 2. Les mots de passe des patients au changement de mot de passe

La server action `updatePassword` du portail patient journalisait `{ currentPassword, newPassword, accessToken }`. À chaque changement de mot de passe, l'ancien, le nouveau et le jeton d'accès partaient dans les logs du conteneur, donc dans Dozzle et dans Loki.

Plus tôt, le backend avait eu le même défaut sous une autre forme : un `print` du corps complet de l'e-mail de bienvenue, qui contenait le mot de passe initial, et des logs WhatsApp qui affichaient mots de passe et codes OTP. Corrigé en masquant les champs et en réduisant la verbosité de ces envois.

Supprimer le log ne règle que l'avenir. Dans ce cas de figure, les mots de passe journalisés sont à considérer comme exposés : la réponse attendue est la purge des logs concernés et l'invitation des comptes touchés à changer de mot de passe.

### 3. Les jetons OAuth d'un fournisseur d'objets connectés

Le callback de liaison d'un fournisseur d'objets connectés (balance, tensiomètre) journalisait ses `success_params`, c'est-à-dire l'`access_token` et le `refresh_token` du patient chez ce fournisseur. Un `refresh_token` en clair dans les logs, c'est un accès durable aux mesures du patient, sans passer par notre plateforme. Le même flux journalisait aussi le préfixe de l'en-tête `Authorization`.

Le callback ne journalise plus que l'identifiant utilisateur côté fournisseur. Et un jeton qui est passé par un log se traite comme un mot de passe : on le révoque, ici en déconnectant puis reconnectant l'appareil.

### 4. Les listes affichées par les pages

Trois pages ou services du portail patient journalisaient leur résultat complet à chaque affichage :

- la liste des invitations (médecins, noms, e-mails, statuts) ;
- la liste des médecins du patient, avec leurs coordonnées ;
- le résultat de l'analyse d'une photo de repas.

Rien de spectaculaire individuellement. Mais « ce patient est suivi par tel cardiologue » ou « voici ce que ce patient diabétique a mangé hier » sont des informations de santé. Ces logs dataient du développement de chaque page et personne ne les relisait.

### 5. Les identifiants d'infrastructure

Au démarrage de chaque processus, le backend écrivait `Database server connection to 'http://admin:<mot de passe>@…'`. Le client de cache faisait de même avec l'URL Redis, en INFO et en DEBUG. Le correctif masque la partie mot de passe de l'URL. Mais un mot de passe écrit dans un fichier lisible sur l'hôte doit être considéré comme compromis et changé. C'est exactement le scénario décrit dans l'article sur les [secrets en clair dans Git](/blog/secrets-en-clair-git-detection-purge-prevention) : le correctif de code est la partie facile, la rotation est la partie obligatoire.

### 6. Le suivi d'erreurs chez un tiers, avec les données personnelles

Le SDK Sentry était initialisé avec un DSN **codé en dur** et `send_default_pii=True`. Deux conséquences :

- impossible de couper l'envoi : `SENTRY_DSN=""` n'avait aucun effet, et la suite de tests publiait de vrais événements chez le prestataire (trois requêtes sortantes par exécution complète, zéro après correction) ;
- l'adresse IP et les en-têtes des utilisateurs partaient chez un tiers, en contradiction avec la spécification interne, qui exigeait `send_default_pii=False`.

---

## 🛠️ Ce qu'on a mis en place

### Un DSN qu'on peut éteindre, et pas de PII par défaut

```python
import os
import sentry_sdk

def resolve_dsn(environ=None) -> str:
    env = os.environ if environ is None else environ
    dsn = env.get("SENTRY_DSN")
    # absent -> DSN par défaut ; défini et VIDE -> envoi désactivé
    return (DEFAULT_DSN if dsn is None else dsn).strip()

def init_error_tracking(release: str) -> bool:
    dsn = resolve_dsn()
    if not dsn:
        return False
    sentry_sdk.init(dsn=dsn, send_default_pii=False, release=release)
    return True
```

Le cas qui manquait était le troisième : une variable **définie mais vide** doit désactiver l'envoi, ce qui permet de couper le suivi d'erreurs dans les tests et les environnements éphémères. Attention au défaut : pendant une migration, un défaut vide éteindrait le suivi d'erreurs en production sans prévenir ; la cible reste un DSN fourni par l'environnement, sans valeur codée en dur.

### GlitchTip auto-hébergé à la place du SaaS

GlitchTip parle le protocole des SDK Sentry : le backend (`sentry_sdk`) et le portail (`@sentry/nextjs`) n'ont qu'un DSN à changer. Le raisonnement est simple : les événements d'erreur contiennent des paramètres, du contexte, parfois des morceaux de requête. Ils doivent rester sur nos serveurs.

Le rôle Ansible déploie GlitchTip (web et worker dans un seul conteneur), avec un PostgreSQL et un Valkey dédiés sur un réseau interne sans accès extérieur, écoutant sur `127.0.0.1` derrière le nginx de l'hôte. Les choix qui comptent pour des données de santé :

- **inscriptions fermées**, création d'organisations réservée aux administrateurs ;
- **rétention de 30 jours**, alignée sur Loki ;
- secrets dans un `.env` en `0600`, avec une assertion qui fait échouer le déploiement s'ils manquent (le rôle d'origine les mettait en clair dans le fichier compose).

Une première instance tourne sur le serveur de développement, pour les erreurs des environnements de dev uniquement : ce serveur n'est pas un hébergement HDS, il ne doit pas recevoir d'erreurs de production. L'empreinte mesurée est d'environ 225 Mo (web, PostgreSQL et Valkey). Le même raisonnement vaut pour la production : une instance par région, sur l'hébergement qui porte déjà les données, et une bascule des DSN par étapes, la dev d'abord.

### Le sel de l'audit séparé du secret JWT

C'est la frontière entre les deux mondes. La piste d'audit pseudonymise le `patient_id` des lectures de dossier par un SHA-256 salé. Le sel était… le secret de signature des JWT. Conséquence : toute rotation du secret JWT changeait l'empreinte de chaque patient, et les accès d'avant et d'après la rotation n'étaient plus corrélables, sur une piste qu'on doit conserver cinq ans.

```python
def hash_patient_id(patient_id: str) -> str:
    salt = settings.audit_hash_salt  # sel dédié, distinct du secret JWT
    digest = hashlib.sha256(f"{salt}:{patient_id}".encode()).hexdigest()
    return f"sha256:{digest}"
```

La procédure de bascule tient en deux temps, dans cet ordre : d'abord poser `AUDIT_HASH_SALT` avec la valeur actuellement effective (l'audit reste continu), ensuite seulement changer le secret JWT. L'inverse casse la corrélation au premier redémarrage. Un secret par usage : signer des jetons et pseudonymiser une piste d'audit n'ont ni le même cycle de vie ni la même durée de conservation. L'article sur la [dérivation de clé](/blog/derivation-de-cle-chiffrement-enveloppe-limites) développe le même principe pour le chiffrement.

Un point de vigilance général : un identifiant patient n'est pas secret, donc une empreinte salée ne protège que tant que le sel l'est. Un sel qui a été exposé (dans un dépôt, par exemple) impose de migrer les empreintes existantes, ce qui se prépare.

### Un niveau de log configurable, et ce qu'on s'autorise en DEBUG

Pour diagnostiquer un fournisseur SMS qui répondait « envoyé » sans identifiant de message, il fallait la réponse brute. Plutôt que d'ajouter des `info` temporaires (qu'on oublie, voir plus haut), on a rendu le niveau pilotable par `LOG_LEVEL`, défaut inchangé, et ajouté des logs DEBUG ciblés :

```python
level = logging.getLevelName(settings.log_level) if settings.log_level else (
    logging.DEBUG if settings.debug else logging.INFO
)
if not isinstance(level, int):  # valeur inconnue -> défaut
    level = logging.DEBUG if settings.debug else logging.INFO

# Bibliothèques trop bavardes en DEBUG (en-têtes HTTP, PDU SMPP en hexadécimal)
for noisy in ("httpcore", "hpack", "urllib3", "smpplib", "multipart"):
    logging.getLogger(noisy).setLevel(logging.INFO)
```

Les règles posées pour ces logs de debug :

- le numéro de téléphone est **masqué** (`+336•••78`) ;
- le texte du SMS n'est **jamais** journalisé, seulement sa longueur : il peut contenir un mot de passe ou un code ;
- les bibliothèques HTTP restent en INFO, sinon le DEBUG global journalise les en-têtes, donc les `Authorization`.

Passer `LOG_LEVEL=DEBUG` en production reste possible. C'est justement pour ça que le DEBUG doit être écrit avec la même discipline que l'INFO.

---

## 🧰 Un filtre de logging Python en filet de sécurité

Les suppressions de logs ci-dessus sont la vraie correction. Un filtre de masquage n'est qu'un filet : il rattrape les cas qu'on n'a pas encore trouvés, il ne remplace pas la relecture. Voici une version simplifiée de ce que nous recommandons, réutilisable telle quelle avec le module `logging` standard et avec structlog.

```python
"""redact.py — masquage des secrets dans les journaux (filet de sécurité)."""
import logging
import re
from collections.abc import Mapping

MASK = "•••"

# Clés masquées dans les dict / event_dict (comparaison insensible à la casse)
SENSITIVE_KEYS = frozenset({
    "password", "new_password", "current_password", "confirm_password",
    "token", "access_token", "refresh_token", "id_token", "authorization",
    "otp", "otp_code", "verification_code", "login_code", "code",
    "pin", "pin_code", "secret", "client_secret", "api_key", "cookie",
})
# Clés cherchées dans le texte libre : liste plus étroite ("code" y ferait trop de faux positifs)
_TEXT_KEYS = "|".join(sorted(SENSITIVE_KEYS - {"code"}, key=len, reverse=True))

_URL_CREDENTIALS = re.compile(r"(?P<pre>[a-z][a-z0-9+.-]*://[^:/@\s]*:)[^@\s]+@", re.I)
_BEARER = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+")
_KEY_VALUE = re.compile(
    rf"(?i)(?P<key>[\"']?(?:{_TEXT_KEYS})[\"']?\s*[:=]\s*)(?P<q>[\"']?)[^\"',\s}}]+"
)
_MAX_DEPTH = 6


def scrub_text(text: str) -> str:
    text = _URL_CREDENTIALS.sub(rf"\g<pre>{MASK}@", text)
    text = _BEARER.sub(rf"\1 {MASK}", text)
    return _KEY_VALUE.sub(rf"\g<key>\g<q>{MASK}", text)


def scrub(value, depth: int = 0):
    if depth > _MAX_DEPTH:
        return MASK
    if isinstance(value, str):
        return scrub_text(value)
    if isinstance(value, Mapping):
        return {
            k: MASK if str(k).lower() in SENSITIVE_KEYS else scrub(v, depth + 1)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple, set)):
        return type(value)(scrub(v, depth + 1) for v in value)
    return value


class RedactingFilter(logging.Filter):
    """À poser sur les HANDLERS, pas sur un logger (voir plus bas)."""

    def filter(self, record: logging.LogRecord) -> bool:
        # Avec structlog + ProcessorFormatter, record.msg est l'event_dict
        record.msg = scrub(record.msg) if isinstance(record.msg, (str, Mapping)) else record.msg
        if isinstance(record.args, Mapping):
            record.args = scrub(record.args)
        elif record.args:
            record.args = tuple(scrub(a) for a in record.args)
        return True  # on masque, on ne supprime jamais la ligne


def redact_processor(logger, method_name, event_dict):
    """Processeur structlog : à placer avant le renderer."""
    return scrub(event_dict)
```

Branchement :

```python
redacting = RedactingFilter()
for handler in logging.getLogger().handlers:
    handler.addFilter(redacting)

structlog.configure(processors=[..., redact_processor, ...wrap_for_formatter])
```

Et le test qui va avec, parce qu'un filtre non testé est une impression de sécurité :

```python
def test_scrub():
    assert scrub_text("conn http://admin:s3cr3t@db:5984/") == f"conn http://admin:{MASK}@db:5984/"
    assert scrub({"user": "x", "password": "p"}) == {"user": "x", "password": MASK}
    assert "eyJ" not in scrub_text("Authorization: Bearer eyJhbGciOi.abc.def")
    assert scrub_text("redis://:pw@cache:6379/0") == f"redis://:{MASK}@cache:6379/0"
    assert scrub_text("callback token=abc123") == f"callback token={MASK}"
    assert scrub_text("status code: 200") == "status code: 200"  # pas de faux positif
```

Trois pièges à connaître :

1. **Filtre sur le handler, pas sur le logger.** Un filtre posé sur un logger ne s'applique pas aux enregistrements qui remontent depuis ses loggers enfants par propagation. Posé sur les handlers du root, il voit tout ce qui sort.
2. **Le filtre ne voit pas l'intérieur des objets.** `log.info("plan %s", care_plan)` appelle `str(care_plan)` au formatage, après le filtre. Un modèle Pydantic ou une dataclass dont le `repr` contient le dossier médical passe tel quel. C'est pour ça que le filtre ne protège pas du cas n° 1.
3. **Les tracebacks ne sont pas filtrés.** `exc_info` est formaté au rendu ; une exception dont le message contient une URL de connexion sort en clair. Il faut soit nettoyer les messages d'exception à la source, soit filtrer aussi `record.exc_text` après formatage dans un `Formatter` dédié.

Côté suivi d'erreurs, la même liste de clés doit alimenter un hook `before_send` du SDK, qui purge le corps des requêtes sur les routes sensibles (connexion, inscription, réinitialisation, PIN, OTP). Une seule liste partagée vaut mieux que trois : notre backend utilise la même pour masquer les valeurs saisies dans les réponses de validation 422. Et une protection décrite dans la documentation doit être vérifiée dans le code : un `.env.example` qui affirme « appliqué côté code » ne prouve rien.

---

## 🚧 Ce que ça ne règle pas

- **Les lignes déjà écrites.** Supprimer un `logger.info` ne purge ni les fichiers sur les hôtes, ni Loki, ni les événements déjà envoyés chez un prestataire. Chaque fuite appelle sa suite : purge aux endroits où la ligne a été copiée, rotation du secret exposé, évaluation de l'incident.
- **Les autres langages.** Le filtre Python ne couvre pas les logs des portails Next.js. Côté JavaScript, l'équivalent est l'option `redact` d'un logger comme pino, avec la même liste de clés ; à défaut, la règle de ne jamais journaliser une réponse d'API complète.
- **L'audience des fichiers.** Le masquage réduit le contenu des logs, pas le nombre de personnes qui peuvent les lire. Permissions restrictives et accès à Loki ou Dozzle limités restent nécessaires.
- **Les jetons qui passent ailleurs.** Un jeton OAuth qui transite par une URL de redirection ou un cookie navigateur apparaît aussi dans les journaux d'accès du proxy et dans l'historique du navigateur. Ne plus le journaliser côté application ne suffit pas : la cible est un échange OAuth entièrement côté serveur.
- **Les identifiants en clair.** Garder `patient_id` dans les logs est un choix assumé : il permet le diagnostic, et un identifiant seul n'est pas une donnée de santé. Mais il rend chaque ligne rattachable à une personne, et toute donnée ajoutée à côté devient une donnée de santé.
- **Le contenu des objets et des tracebacks.** Voir les pièges du filtre ci-dessus : ce qui est formaté après le filtre lui échappe.

---

## ✅ Checklist

**À l'écriture du code**

- [ ] Jamais d'objet métier complet dans un log (`{data}`, `result`, `response.json()`) : des identifiants et des compteurs, pas des contenus.
- [ ] Jamais de corps de requête ni de réponse sur les routes d'authentification, de paiement ou de dossier patient.
- [ ] Jamais le texte d'un SMS, d'un e-mail ou d'un message WhatsApp : sa longueur et son type suffisent.
- [ ] Numéros et e-mails masqués (`+336•••78`, `je•••@e•••.com`) quand ils sont nécessaires au diagnostic.
- [ ] URL de connexion journalisées via une fonction de masquage du mot de passe, jamais telles quelles.
- [ ] Aucun `print()` dans le code applicatif (il contourne les filtres et finit quand même dans les logs du conteneur).
- [ ] Les logs ajoutés pendant un débogage sont en DEBUG, et relus en revue avec la même exigence que l'INFO.

**Dans la configuration**

- [ ] Niveau de log piloté par l'environnement (`LOG_LEVEL`), défaut INFO en production ; bibliothèques HTTP plafonnées à INFO.
- [ ] Filtre de masquage posé sur les handlers, testé, en filet de sécurité.
- [ ] Suivi d'erreurs : `send_default_pii=False`, hook `before_send` qui purge les champs sensibles, DSN désactivable par une variable vide.
- [ ] Suivi d'erreurs auto-hébergé, inscriptions fermées, rétention courte, instance distincte pour la dev et la production.
- [ ] Un secret par usage : sel d'audit, signature des jetons et chiffrement ne partagent pas la même clé.
- [ ] Fichiers de logs en `0640` au plus, rétention définie et alignée entre fichiers, Loki et suivi d'erreurs.

**En revue et en exploitation**

- [ ] En revue : chercher `logger.`, `log.`, `console.log`, `print(` dans le diff, et lire ce qui est passé en argument.
- [ ] Recherche périodique dans les logs de production de motifs connus (`password`, `Bearer`, `://user:`, `refresh_token`), en comptage, sans afficher les lignes.
- [ ] Pour chaque fuite trouvée : correctif, purge aux quatre endroits, rotation du secret exposé, évaluation de l'incident au regard du RGPD.

---

## 📝 Ce que je retiens

Une douzaine de correctifs, et pas une seule faille au sens où on l'entend d'habitude. Chaque fuite était une ligne écrite de bonne foi pour comprendre un bug, puis oubliée. La cause commune n'est pas technique : les logs n'étaient pas considérés comme un endroit où vivent des données. On relisait les requêtes SQL et les schémas d'API en revue, pas les `logger.info`.

Le changement le plus utile n'a pas été le filtre, mais la question posée à chaque revue : « si cette ligne finit chez un tiers pour trente jours, est-ce un problème ? ». Sur une plateforme de santé, la réponse est presque toujours oui.
