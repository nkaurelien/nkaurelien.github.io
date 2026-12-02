---
id: separation-pii-abandonnee-retour-arriere
status: published
title: "Séparer les données d'identité dans une autre base : huit mois plus tard, on revient en arrière"
date: 2026-12-02
categories: [Architecture, Sécurité, Backend]
tags: couchdb, pii, rgpd, fhir, chiffrement, migration, dual-write, architecture, securite, sante
excerpt: "Au printemps, nous avons découpé chaque document utilisateur en deux bases : le profil d'un côté, les données d'identité de l'autre. En novembre, presque toutes les copies divergeaient et des comptes supprimés gardaient leurs données ailleurs. Pourquoi l'idée paraissait bonne, ce qu'elle a coûté, et ce qui l'a remplacée : le chiffrement champ par champ et une base pour les seules données propres à l'application."
lang: fr
---

# Séparer les données d'identité dans une autre base : huit mois plus tard, on revient en arrière

*Une décision d'architecture défaite, racontée de bout en bout : ce qu'on cherchait, ce qu'on a construit, ce que la production a montré, et pourquoi l'abandon a été la bonne décision, sans que la première l'ait été moins pour autant au moment où elle a été prise.*

---

## 🧩 Le point de départ : un document qui mélange tout

Sur une plateforme de télésanté, chaque utilisateur (patient, médecin, membre d'équipe) est un document JSON dans une base CouchDB, au format FHIR (`Patient`, `Practitioner`). En mars, ce document contenait pêle-mêle :

- des données **d'authentification** : empreinte de mot de passe, code PIN, méthode de connexion, statut actif ;
- des données **d'identité** : nom, e-mail, téléphone, adresse, date de naissance, identifiant national de santé, photo ;
- et, au fil des évolutions, des données qui n'avaient rien à y faire : ordonnances, invitations, rendez-vous, réunions de concertation, abonnement du médecin, préférences, état de l'interface.

La plateforme est déployée dans **deux pays**, chacun avec sa propre base, et les données de santé ne doivent pas quitter leur pays. Deux chantiers se préparaient en même temps :

1. **La connexion multi-site** : un utilisateur inscrit dans un pays devait pouvoir se connecter depuis l'autre.
2. **Le chiffrement des données personnelles** au niveau des champs.

## 💡 L'idée : deux bases, même identifiant

La spécification, écrite en mars, proposait de couper la base des utilisateurs en deux :

| Base | Contenu | Réplication entre pays |
|---|---|---|
| `profiles` | identifiant patient, empreintes, PIN, statut, spécialité, genre, dates | **oui**, pour la connexion multi-site |
| `pii` | nom, e-mail, téléphone, adresse, date de naissance, identifiant national, photo | **non**, souveraine |

Les deux documents portaient le même `_id`. Le dépôt (*repository*) recollait les morceaux à la lecture, de sorte que les services et les routes ne voient aucune différence.

L'argumentaire tenait en trois points, et il était sérieux :

- **Souveraineté** : on ne réplique entre pays que ce qui est nécessaire à la connexion, jamais l'identité.
- **Chiffrement** : les champs d'authentification devaient rester lisibles pour se connecter ; les isoler semblait le préalable pour chiffrer proprement tout le reste.
- **Minimisation (RGPD)** : une base qui ne contient que l'identité se protège, s'audite et se purge plus simplement.

La même spécification classait aussi les 33 bases de la plateforme en « répliquable » ou « souveraine ». Ce travail-là reste valable aujourd'hui.

Le plan de migration était prudent : drapeau de fonctionnalité, lecture double avec repli sur l'ancienne base, migration par lots avec point de reprise, retour arrière par simple changement de configuration. On n'a rien fait à la légère.

```mermaid
flowchart LR
    S["Services et routes<br/>(inchangés)"] --> R["Dépôt de séparation"]
    R -->|"1. écriture complète"| U[("users<br/>(ancienne base)")]
    R -->|"2. partie profil"| P[("profiles<br/>répliquable")]
    R -->|"3. partie identité"| I[("pii<br/>souveraine")]
    R -.->|"lecture : profiles + pii,<br/>repli sur users"| S
```

## 🔧 Ce qu'on a construit

La séparation a été livrée fin mars : bases créées, vues CouchDB dupliquées, migration par lots, drapeaux activés dans tous les environnements. Le cœur du dispositif est l'écriture double. Sa dernière version, simplifiée :

```python
def save_split(self, document: dict) -> tuple[str, str]:
    """Enregistre un document utilisateur complet, même contrat que Database.save."""
    if self.legacy_writes_enabled():
        doc_id, rev = self._db_legacy.save(document)  # l'ancienne base fait foi
        if self.is_split_enabled():
            self._mirror(document, strict=False)       # recopie, erreur seulement journalisée
        return doc_id, rev
    return self._mirror(document, strict=True)

def _mirror(self, document: dict, *, strict: bool):
    profile_doc, pii_doc = self.split_document(document)   # classement champ par champ
    for db, part in ((self._db_profiles, profile_doc), (self._db_pii, pii_doc)):
        current = db.get(document["_id"])
        part["_rev"] = current["_rev"] if current else None
        db.save(part)   # pas de transaction entre deux bases CouchDB
```

Le dernier commentaire résume le problème : **CouchDB n'a pas de transaction entre bases**. La spécification l'assumait : écriture « au mieux », alerte en cas d'échec partiel, réconciliation asynchrone. Sur le papier, c'est un compromis acceptable. En pratique, c'est une source de dette continue.

## 💸 Ce que ça a coûté

### Des conflits de révision dès les premières semaines

Début avril, les inscriptions produisaient des avertissements « Split update failed ». La cause : le dictionnaire de mises à jour transportait parfois un `_rev` obsolète, qui écrasait celui, frais, du document relu juste avant. CouchDB refusait alors l'écriture pour conflit. Le correctif tenait en deux lignes :

```python
# Ne jamais écraser les champs internes de CouchDB avec ceux du dictionnaire reçu
safe_updates = {k: v for k, v in updates.items() if k not in ("_id", "_rev")}
doc.update(safe_updates)
```

Rien de grave en soi. Mais ce type de bogue n'existe que parce qu'un même document vit à trois endroits avec trois révisions indépendantes.

### Un dépôt contourné par la moitié du code

La spécification prévoyait de ne modifier que la couche dépôt : les services et routes ne devaient rien voir. Or l'analyse de mars comptait déjà **plus de 38 fichiers** qui lisaient la base des utilisateurs directement, par des vues ou par identifiant, sans passer par le dépôt. Leur migration était explicitement hors périmètre, « trop risquée pour cette spec ».

Ces lectures directes ont continué à fonctionner sur l'ancienne base, ce qui a rendu l'ancienne base impossible à éteindre. En novembre, au moment de faire enfin passer toutes les écritures par la séparation, la consigne de déploiement disait encore : **ne pas couper l'écriture dans l'ancienne base, 70 fichiers la lisent encore**. La relecture qui a mené à l'abandon en a compté 112. Il a fallu ajouter un test qui listait les accès directs autorisés, pour empêcher leur nombre de grossir.

### Un classement des champs qui fuit

Pour découper un document, il faut savoir où va chaque champ. Les modèles acceptaient les champs non déclarés, et un champ non classé partait par défaut dans… `profiles`, la base **répliquable**.

C'est ainsi que l'identifiant national de santé, jamais inscrit dans la liste, s'est retrouvé dans des copies `profiles` de patients, dans les deux pays. La réplication n'ayant jamais été activée, il n'a pas quitté son pays. Mais le mécanisme censé protéger l'identité l'avait rangée du mauvais côté. Le correctif a inversé le défaut (un champ inconnu va dans `pii` et il est signalé) et ajouté une commande de resynchronisation.

### Des migrations qui s'empilent

Chaque nouveau besoin ajoutait une pièce : un réglage modifiable à chaud pour couper l'écriture dans l'ancienne base (avec sa base de configuration, sa page d'administration et son audit), des vues dupliquées sur trois bases, une migration de démarrage, des cibles `make` dédiées. Ce réglage de coupure n'a d'ailleurs jamais été déployé.

### Des suppressions incomplètes

Le coût le plus sérieux est apparu à la mesure. Avant de décider quoi que ce soit, nous avons fait un relevé en production, en lecture seule :

- **la quasi-totalité des utilisateurs** avaient une copie séparée qui divergeait du document de référence ;
- des copies appartenaient à des **comptes supprimés** (médecins et patients) et conservaient des données personnelles ;
- **aucune donnée** n'existait seulement dans les bases séparées : elles n'apportaient rien que l'ancienne base n'ait déjà.

Les comptes supprimés s'expliquent simplement : une bonne partie des écritures (une trentaine d'appels répartis dans une quinzaine de fichiers) ne passaient pas par le dépôt de séparation. L'anonymisation d'un patient supprimé modifiait donc son document de référence sans jamais atteindre sa copie dans `pii`. Il a fallu attendre novembre pour que toutes les écritures passent par un point d'entrée unique qui *remplace* les copies au lieu de les fusionner. Pour un dispositif présenté comme un outil de minimisation, c'est l'inverse du but recherché : des copies d'identité que plus personne ne surveillait.

Le volume de données en jeu restait modeste. C'est justement ce qui a permis de trancher sans douleur : à cette échelle, le retour arrière a été préparé et fusionné le même jour ; plus tard, il aurait coûté une vraie migration.

## 🔍 Pourquoi l'idée ne tenait plus

En relisant les trois arguments de mars avec ce qu'on savait en novembre :

**1. La raison d'être avait disparu.** La séparation devait permettre de répliquer les profils pour la connexion multi-site. Entre-temps, la connexion est passée par un fournisseur d'identité commun (Keycloak) et un identifiant patient unifié. La réplication de `profiles` n'a jamais été activée : on maintenait une base « répliquable » qui ne se répliquait pas.

**2. Le chiffrement n'en avait pas besoin.** Le chiffrement prévu est **champ par champ**. Il fonctionne très bien dans un document qui contient aussi des champs en clair : les références au fournisseur d'identité restent lisibles, le nom et l'e-mail sont chiffrés à côté. La prémisse « il faut isoler l'identité pour la chiffrer » valait pour un chiffrement du document entier, pas pour celui qu'on a retenu. Les mots de passe, eux, étaient sortis du problème : ils sont gérés par le fournisseur d'identité.

**3. Le vrai problème était ailleurs.** Ce qui rendait le document utilisateur ingérable, ce n'était pas le voisinage du PIN et du nom, c'étaient **les données sans rapport** qu'on y avait rangées : ordonnances, invitations, rendez-vous, réunions de concertation. Celles-là méritaient vraiment leur propre base, et elles l'ont eue.

## ✅ Ce qui l'a remplacée

La décision d'abandon a été accompagnée de trois chantiers.

### 1. Sortir les données qui n'avaient rien à faire là

Chaque famille de données de santé embarquée a rejoint sa propre base souveraine (non répliquée), un document par élément :

| Donnée | Avant | Maintenant |
|---|---|---|
| Ordonnances | tableau du document patient | base `prescriptions` |
| Invitations en attente | tableau du document médecin | base `appointment-invitations` |
| Rendez-vous | tableau du document patient | base `appointments` |
| Réunions de concertation | document utilisateur | base `rcp-sessions` |

Le principe de transition est l'inverse de celui de la séparation : **un élément n'est jamais à deux endroits**. Pendant la transition, la lecture complète la nouvelle base avec l'ancien tableau ; toute modification *déplace* l'élément. La migration est idempotente, avec simulation, copie, puis retrait de la source seulement si tout est copié.

### 2. Chiffrer les champs, avec une clé par sujet enveloppée par le coffre

Le modèle retenu laisse les données d'identité dans le document FHIR et chiffre les **champs** : AES-256-GCM, une clé de données (DEK) aléatoire par patient ou médecin, stockée **enveloppée** par le coffre de clés du pays, la clé maîtresse ne sortant jamais du coffre. Le détail (et pourquoi nous avons renoncé à dériver les clés de la clé maîtresse) est dans un article précédent : [chiffrer des données de santé, dérivation de clé et chiffrement par enveloppe](/blog/derivation-de-cle-chiffrement-enveloppe-limites).

Schématiquement, un document `Patient` chiffré selon ce modèle ressemble à ceci :

```json
{
  "_id": "patient-0042",
  "resourceType": "Patient",
  "active": true,
  "identifier": [{ "system": "urn:example:patient-id", "value": "enc:v1:…" }],
  "name": "enc:v1:…",
  "telecom": "enc:v1:…",
  "birthDate": "enc:v1:…",
  "encryption_metadata": { "version": 1, "wrapped_dek": "vault:v1:…" }
}
```

Le principe d'ordonnancement : chiffrer un document utilisateur **après** l'avoir allégé. On chiffre un document propre, pas un fourre-tout.

### 3. Une base pour les seules données propres à l'application

Restait un ensemble de champs ajoutés par l'application à la racine du document FHIR. Le relevé de production les a listés :

| Famille | Exemples de champs |
|---|---|
| Abonnement (médecin) | `subscription` |
| Préférences | `preferred_language`, `preferred_timezone`, `notification_preferences` |
| Code PIN | `pin_hash`, `pin_failed_attempts`, `pin_locked_until` |
| État de l'interface | `loaded_care_plan_id` |
| Suivi du compte | `generalConditions`, `signupSource`, `invitedByDoctorId` |
| Obsolète | `password` (anciennes empreintes, la connexion passe par le fournisseur d'identité) |

Ironie utile : la base `profiles` a été **conservée**, reclassée souveraine, vidée de ses copies périmées, et réutilisée pour ces champs. Même identifiant que le document FHIR, mais avec une règle opposée à celle de mars : **chaque champ vit à un seul endroit, sans copie**.

```mermaid
flowchart LR
    subgraph Avant["Mars : découpe en copies"]
        A1[("users<br/>document complet")]
        A2[("profiles<br/>copie partielle")]
        A3[("pii<br/>copie partielle")]
        A1 -.->|"recopie à chaque écriture"| A2
        A1 -.->|"recopie à chaque écriture"| A3
    end
    subgraph Apres["Novembre : un champ, un endroit"]
        B1[("users<br/>FHIR, identité chiffrée")]
        B2[("profiles<br/>abonnement, PIN, préférences")]
        B3[("prescriptions, appointments,<br/>rcp-sessions…")]
    end
```

Quelques règles de cette dernière migration, tirées de la spécification :

- un **accès dédié par famille** (« abonnement d'un médecin », « état du PIN ») : le code cesse de lire ces champs dans le document FHIR ;
- pendant la transition, la lecture **retombe** sur l'ancien champ tant que l'utilisateur n'est pas migré ; une écriture déplace la famille entière ;
- la migration **refuse de démarrer** tant que `profiles` contient des documents de l'ancienne séparation ;
- si `profiles` est indisponible, une préférence retombe sur sa valeur par défaut, mais **le PIN et l'abonnement échouent explicitement** : une valeur par défaut ouvrirait un accès ou bloquerait un médecin à tort ;
- la suppression d'un compte traite **aussi** son document `profiles`. C'est la leçon des copies orphelines.

## 🧹 Le retour arrière lui-même

Retirer la séparation a été la plus grosse modification de la série, et la plus simple : **74 fichiers touchés, environ 3 400 lignes supprimées pour 150 ajoutées**. Le dépôt de séparation, le classement des champs, la migration de démarrage, le réglage de coupure, sa base, sa page d'administration et ses variables de déploiement sont partis. Un seul point d'entrée écrit désormais les documents utilisateur, dans une seule base. Les opérations de production (sauvegarde des bases séparées, suppression de `pii`, vidage de `profiles`, puis migrations) ont été regroupées dans une liste de contrôle unique, pays par pays, chaque étape précédée d'une simulation.

## ⚠️ Ce que ça ne règle pas

- **Retirer une architecture ne la retire pas des sauvegardes.** Les copies d'une base supprimée y survivent jusqu'à l'expiration de la rétention : c'est la même limite que l'effacement par destruction de clé. Il faut le documenter dans le registre des traitements et aligner la rétention des sauvegardes sur l'engagement d'effacement.
- **Le chiffrement des champs a un ordre et un coût.** Le planifier par lots, en commençant par les données les plus sensibles, et ne pas attendre qu'il soit terminé pour supprimer les copies inutiles : une donnée qui n'existe pas n'a pas besoin d'être chiffrée.
- **Un document se remplit de nouveau si rien ne l'en empêche.** Avoir une seule source règle la cohérence, pas la discipline : chaque nouveau champ applicatif doit passer par un accès dédié, et un test ou une revue doit le vérifier.
- **Le temps passé** ne se récupère pas. Une partie reste : la classification des bases, l'outillage de migration idempotente, les extractions. Le reste a été supprimé.

## 🎓 Points à retenir

Ce n'était pas une mauvaise décision prise à la légère : le raisonnement de mars était cohérent avec les contraintes de mars. Ce qui a manqué, c'est un moment où l'on revérifie que les prémisses tiennent toujours. Ce qu'on en garde :

- [ ] **Écrire les prémisses à côté de la décision.** « Il faut répliquer les profils », « il faut isoler l'identité pour la chiffrer » : quand l'une tombe, la décision doit être relue, pas seulement maintenue.
- [ ] **Se méfier des copies.** Sans transaction entre bases, toute donnée écrite à deux endroits finira par diverger. Préférer *déplacer* (un champ, un endroit) à *recopier*.
- [ ] **Mesurer en production avant de débattre.** Le relevé en lecture seule (copies divergentes quasi partout, copies orphelines) a clos la discussion plus vite que n'importe quel argument.
- [ ] **Un classement par défaut doit être le plus restrictif.** Un champ inconnu va du côté protégé, et on le signale.
- [ ] **Une abstraction que la moitié du code contourne n'abstrait rien.** Compter les accès directs avant de promettre que « les services ne verront rien ».
- [ ] **Vérifier que la suppression atteint toutes les copies.** C'est là que se trouvent les fuites de données personnelles, pas dans le chemin nominal.
- [ ] **Chercher le vrai problème.** Ici, ce n'était pas le voisinage du PIN et du nom, c'étaient des ordonnances et des rendez-vous rangés dans le document d'identité.
- [ ] **Revenir en arrière tôt.** Tant que le volume est faible, l'abandon a tenu en une modification livrée dans la journée. Un retour arrière fait à temps n'est pas un échec.
