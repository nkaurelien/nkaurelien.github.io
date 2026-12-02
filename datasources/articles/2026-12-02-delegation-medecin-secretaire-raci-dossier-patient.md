---
id: delegation-medecin-secretaire-raci-dossier-patient
status: published
title: "Déléguer sans partager son mot de passe : rôles, espaces de travail et RACI autour du dossier patient"
date: 2026-12-02
categories: [Sécurité, Architecture, Télésanté, FastAPI]
tags: rbac, delegation, rgpd, raci, autorisation, keycloak, couchdb, securite, fastapi, migration
excerpt: "Dans un cabinet, la secrétaire finit souvent par se connecter avec le compte du médecin. Nous avons remplacé ce partage d'identifiants par des délégations scopées à l'espace du médecin, un catalogue de rôles versionné migrable sans perte de droits, une divulgation au patient sans nom de délégué, et un RACI où signer une ordonnance reste une permission, pas une case cochée."
lang: fr
---

# Déléguer sans partager son mot de passe : rôles, espaces de travail et RACI autour du dossier patient

*Un médecin ne travaille jamais seul. Si le logiciel l'ignore, le cabinet contourne : un seul compte, un seul mot de passe, et plus aucune trace de qui a fait quoi.*

---

## 🩺 Le problème : un compte pour tout le cabinet

Sur une plateforme de télésanté, le portail médecin partait d'une hypothèse simple : un compte, un médecin, un espace. Dans la réalité d'un cabinet libéral, le médecin délègue tous les jours : la secrétaire prend les rendez-vous et répond aux patients, un(e) infirmier(ère) suit des mesures, un interne prépare des ordonnances, un confrère associé signe en son absence.

Sans délégation prévue par le logiciel, la pratique est connue : **le médecin donne son mot de passe**. Les conséquences sont lourdes pour une plateforme de santé :

- **plus d'imputabilité** : le journal d'audit dit « Dr X a consulté le dossier », alors que c'est la secrétaire ;
- **un compte compromis compromet tout le cabinet** ;
- **pas de moindre privilège** : la personne qui gère l'agenda a accès aux antécédents, aux ordonnances, à la facturation ;
- **pas de révocation** : quand la secrétaire quitte le cabinet, il faut changer le mot de passe… et le redonner aux autres.

Le besoin exprimé était modeste (« une secrétaire peut gérer mon agenda »), mais les rôles suivants étaient déjà dans les têtes : nous l'avons traité comme un modèle d'autorisation complet.

---

## 🧱 Le modèle : du RBAC scopé à l'espace du médecin

Un RBAC global ne suffit pas. Une même personne peut être secrétaire **pour le Dr A** et pas pour le Dr B, ou travailler pour deux médecins avec des droits différents. Le rôle n'a de sens qu'à l'intérieur d'une **relation** médecin → délégué, et d'un **espace de travail** : celui du médecin titulaire. C'est du RBAC pour le moteur, avec une touche de ReBAC pour le périmètre.

```mermaid
flowchart TB
    subgraph Catalogue["Catalogue de rôles (versionné)"]
        R1["role secretary v2<br/>permissions de base<br/>+ optionnelles groupées"]
        R2["role nurse v1"]
        R3["role intern v1"]
        R4["role associate v1"]
    end
    subgraph Relation["Délégation (une par couple médecin, délégué)"]
        D["doctor_id · delegate_id<br/>role_id · role_version<br/>optionnelles cochées<br/>status pending / active / revoked"]
    end
    R1 -->|"référencé par version"| D
    D -->|"base ∪ cochées"| P["Permissions effectives<br/>(cache court)"]
    U["Requête du délégué<br/>en-tête X-Workspace-Id"] --> G{"Garde workspace"}
    P --> G
    G -->|"délégation active<br/>+ permission<br/>+ patient rattaché"| OK["Accès"]
    G -->|"sinon"| KO["403 tracé"]
    D -->|"membre délégué"| RACI["Plan de suivi du patient<br/>A · R · C · I"]
    P -->|"R exige prescription.draft<br/>A exige prescription.sign"| RACI
```

Quatre objets portent tout le modèle :

| Objet | Contenu | Règle clé |
|---|---|---|
| **Rôle** (catalogue) | permissions de base, permissions optionnelles, actions sensibles, rang d'affichage | versionné, jamais supprimé, seulement déprécié |
| **Délégation** | médecin, délégué, rôle et version, optionnelles cochées, statut | une seule active par couple ; rôle et version figés |
| **Espace de travail** | l'espace du médecin titulaire, désigné par l'en-tête `X-Workspace-Id` | le délégué choisit l'espace, le serveur vérifie |
| **RACI** du plan de suivi | qui est A, R, C, I pour un patient donné | une lettre ne donne aucun droit, elle s'ajoute à une permission |

---

## ✉️ Invitation, permissions optionnelles et identité propre

Le médecin invite par e-mail depuis « Mon équipe », choisit un rôle et coche des options. Le délégué crée **son propre compte**, avec son propre mot de passe et son second facteur, puis accepte. Une délégation `active` naît, avec un audit `delegation.created`.

Deux décisions de conception ont tenu dans la durée.

**1. Un modèle borné au rôle.** Par délégation, le médecin n'active que des permissions **optionnelles prédéfinies par le rôle**. Les permissions de base ne se retirent pas, et aucune permission hors rôle ne s'ajoute à la main. Pas de `additional_permissions` ou `removed_permissions` par utilisateur : chaque accès s'explique par « rôle + version + cases cochées », ce qui rend l'audit lisible. Un besoin spécial passe par un nouveau rôle.

**2. Modifier sans révoquer.** Le médecin peut changer les cases d'un délégué actif. Le service vérifie la propriété, le statut, que les cases sont bien un sous-ensemble des optionnelles du rôle, invalide le cache de permissions (effet en 60 secondes au plus) et trace `delegation.permissions_updated`. Le délégué voit ses droits dans un encart « Mes permissions ».

Le délégué n'est pas un médecin. Nous avons introduit un profil distinct, `StaffMember`, avec son propre identifiant, sans spécialité ni abonnement. Il se connecte au même portail mais ne doit jamais agir comme titulaire : les six routes « propriétaire » de la délégation (inviter, relancer, annuler, lister, modifier, révoquer) refusent explicitement un `StaffMember` avec un 403 `OWNER_PRACTITIONER_REQUIRED`. Ces routes étaient déjà restreintes à l'équipe de l'appelant (un délégué ne gère jamais l'équipe de l'espace où il agit) ; le refus explicite ajoute une défense en profondeur.

---

## 🛡️ La garde workspace : le serveur décide, l'interface suit

Le délégué choisit un espace dans un sélecteur permanent, avec un bandeau « Agissant pour Dr X ». Le front envoie l'espace courant dans l'en-tête `X-Workspace-Id`. Le front masque ce qui n'est pas autorisé (menu filtré par un `useCan()` qui reprend les mêmes jokers que le serveur), mais **ce n'est que de l'ergonomie** : la décision se prend côté API.

La correspondance accepte des jokers (`*` pour le titulaire sur son espace, `ressource.*`, `*.action`).

```python
def permission_matches(granted: frozenset[str], required: str) -> bool:
    """Vrai si `required` est couvert par `granted` (exact ou joker)."""
    if required in granted or "*" in granted or "*.*" in granted:
        return True
    if "." in required:
        resource, action = required.split(".", 1)
        if f"{resource}.*" in granted or f"*.{action}" in granted:
            return True
    return False
```

Les routes déclarent la permission qu'elles exigent par une dépendance FastAPI :

```python
def require_workspace_permission(permission: str):
    """Exige `permission` dans l'espace courant (en-tête X-Workspace-Id).
    Titulaire sur son espace : autorisé. Délégué : délégation active
    + permission effective, sinon 403. Fail-closed si l'évaluation échoue."""
    def dependency(user=Depends(validate_bearer_token),
                   x_workspace_id: str | None = Header(default=None)) -> None:
        target = x_workspace_id or user.sub
        assert_workspace_access(user, target, permission)
    return dependency

@router.post("/appointments/{appointment_id}/visio-token")  # simplifié
def visio_token(..., _=Depends(require_workspace_permission("appointment.visio"))):
    ...
```

Pour les routes centrées sur un patient, une variante ajoute un contrôle souvent oublié : **le patient doit être rattaché à l'espace** (par un plan de suivi), sinon 403 `WORKSPACE_NOT_AUTHORIZED`. Avoir la permission `patient_basic_info.view` dans l'espace du Dr A ne donne rien sur les patients du Dr B.

Trois leçons :

- **Fail-closed partout.** Si la base qui porte les délégations ne répond pas et qu'aucun cache valide n'existe, la réponse est un 403 `PERMISSION_EVAL_UNAVAILABLE`, jamais un 500, et surtout jamais un accès : une révocation pas encore propagée ne doit pas pouvoir être contournée pendant une panne.
- **Avoir la permission n'est pas être participant.** La visio en est l'exemple. Une secrétaire qui détient `appointment.visio` rejoint la téléconsultation du médecin **sous sa propre identité** (sans « Dr »), et seulement si le rendez-vous appartient au médecin de l'espace courant. Sur la preuve de ce qui s'est passé pendant la visio, voir [prouver une téléconsultation avec les événements Jitsi](/blog/prouver-teleconsultation-jitsi-event-sync-ecart-declare-reel).
- **Une permission de lecture ne doit jamais autoriser une écriture.** En ajoutant les rôles interne et stagiaire, l'inventaire a montré des écritures couvertes seulement par une permission de lecture (RCP, photo, envoi d'ordonnance) et quelques routes d'écriture qui ne vérifiaient pas la délégation (plan de suivi, identifiants patient, rattachement d'un patient existant). Elles ont reçu des permissions d'écriture dédiées (`care_plan.edit`, `rcp.manage`, `prescription.share`, `patient_identifiers.modify`…), avec une dépendance écriture → lecture appliquée à l'interface et à l'enregistrement. Conséquence assumée : un délégué qui écrivait par ce biais a perdu le droit jusqu'à ce que le médecin coche la nouvelle case.

---

## 🔁 Catalogue versionné : fusionner deux rôles sans perte de droits

Le catalogue a vécu. La première version distinguait « secrétaire » et « assistant(e) » ; à l'usage, la frontière était floue et les médecins cochaient presque la même chose. Nous avons fusionné les deux dans `secretary:v2` : même base « accueil » que la secrétaire, et **toutes les permissions de l'assistant(e) deviennent des optionnelles à cocher**, rangées en groupes (« Suivi médical », « Visio & facturation », « Équipe »). Dans le même lot sont arrivés `nurse:v1`, puis `intern:v1`, `trainee:v1` et `associate:v1`, avec un rang d'affichage (stagiaire < secrétaire < infirmier(ère) < interne < associé(e)) et **aucun héritage entre rôles**.

Une délégation référence une **version** de rôle, figée. Une règle `validate_doc_update` côté CouchDB refuse tout changement de `role_id` ou `role_version` sur une délégation active. Les anciennes versions passent `active: false` avec une date de dépréciation, mais restent lisibles. Les nouvelles invitations ne proposent que la dernière version active.

Restait à basculer les délégations existantes. La contrainte : **aucun délégué ne doit gagner ni perdre un droit**. La migration recalcule les cases cochées à partir des permissions effectives :

```python
def plan_item(source_role, target_role, enabled: list[str]) -> dict:
    before = set(source_role.permissions_base) | (set(enabled) & set(source_role.permissions_optional))
    new_enabled = sorted(before - set(target_role.permissions_base))
    after = set(target_role.permissions_base) | (set(new_enabled) & set(target_role.permissions_optional))
    error = None if before == after else (
        f"perdues={sorted(before - after)} ajoutées={sorted(after - before)}")
    return {"optional_permissions_enabled": new_enabled, "error": error}
```

Le reste tient en quelques règles :

- **dry-run par défaut** (`delegations migrate-roles --dry-run`), qui affiche un rapport par élément ;
- **un seul écart d'équivalence et rien n'est écrit**, pour aucun élément ;
- périmètre : délégations actives **et en attente**, plus les **invitations en attente**, qui portent aussi un rôle et une version ;
- chaque élément migré garde un `role_migrated_from` (rôle source, cases d'origine, date) et produit un audit `delegation.role_changed` ;
- la règle d'immutabilité accepte le changement de rôle **uniquement** si un nouveau `role_migrated_from` cohérent avec l'ancien rôle l'accompagne ;
- **idempotente** : un élément migré n'est plus éligible, une relance après interruption reprend proprement.

Entre le déploiement et la migration, les accès des délégués v1 restaient intacts ; seule la modale d'édition passait en lecture seule. La procédure de déploiement imposait le dry-run dans chacune des deux régions et la validation du rapport, avant `--apply` en dev, puis en recette, puis en production.

Une commande en lecture seule, `delegations check-catalog`, compare le catalogue en base au code (rôles, permissions, drapeaux). Pour un simple ajout de permission ou de rôle, le seeder réaligne le catalogue au démarrage, sans migration.

---

## 👁️ Ce que le patient a le droit de savoir

Le RGPD (article 15) donne au patient le droit de connaître les **destinataires ou catégories de destinataires** de ses données. Lui donner la liste nominative des secrétaires de son médecin serait excessif, et exposerait des personnes qui ne sont pas responsables du traitement.

Nous avons retenu les **catégories**. Une route `GET /patient/me/doctor/delegations` résout les médecins du patient par ses plans de suivi actifs, liste les délégations actives, **déduplique par rôle**, et ne renvoie que le nom du médecin, le libellé du rôle et les permissions optionnelles en libellés traduits :

```json
{
  "doctors": [{
    "doctor_display_name": "Dr Exemple",
    "active_delegations": [{
      "role_id": "secretary",
      "role_display_name": "Secrétaire",
      "optional_permissions": [{ "id": "patient_medical_summary.view", "label": "Consulter le résumé du dossier" }]
    }]
  }]
}
```

Un test vérifie qu'**aucun identifiant, e-mail ou nom de délégué** n'apparaît dans la réponse. Le portail patient parle de « personnes de son cabinet, selon leur rôle ». Pour s'opposer, le patient contacte son médecin, qui ajuste les cases ou révoque : le médecin reste responsable de traitement, et il le reconnaît explicitement en créant la délégation.

---

## ✍️ RACI : désigner n'est pas autoriser

Le plan de suivi d'un patient a reçu un champ `raci`, réglé par le titulaire dans un onglet « Équipe de soins » du dossier :

- **A** (signe) : par défaut le titulaire ;
- **R** (prépare) : un délégué qui rédige des brouillons d'ordonnance ;
- **C** (consulté) et **I** (informé).

Une ordonnance préparée par un R est un **brouillon** : invisible du patient, sans PDF ni e-mail tant qu'elle n'est pas validée.

Le premier piège est arrivé vite. Le RACI était un **contournement des permissions** : un titulaire pouvait désigner R une secrétaire ou un stagiaire, qui pouvait alors préparer des ordonnances, alors que son rôle ne le prévoyait pas. Nous l'avons fermé par une règle simple : **une lettre RACI ne donne jamais un droit, elle restreint un droit existant à un patient**.

| Lettre | Permission exigée | Rôles qui l'ont en base |
|---|---|---|
| R | `prescription.draft` (sensible, dépend de `prescription.view`) | interne, associé(e) |
| A délégué | `prescription.sign` (sensible, dépend de `prescription.view`) | associé(e) |

Le contrôle est fait deux fois. À l'affectation (`PUT /care-plans/{id}/raci`), un R ou un A **nouvellement** désigné est refusé en 400 si le membre n'a pas la permission ; l'évaluation est fail-closed. Un R hérité d'avant la règle reste enregistré mais inopérant, pour ne pas bloquer l'enregistrement du reste de l'équipe. À l'usage (création d'un document d'ordonnance), la permission est vérifiée **avant** la lettre, avec deux refus distincts et tracés : `PERMISSION_DENIED` puis `RACI_NOT_RESPONSIBLE`.

```python
if sum(1 for m in members if m["raci"].upper() == "A") > 1:
    raise ValueError("Un seul responsable A par plan de suivi")
for m in members:
    if repo.find_active(m["member_id"], doctor_sub) is None:
        raise ValueError("Aucune délégation active pour ce membre")
    required = {"R": "prescription.draft", "A": "prescription.sign"}.get(m["raci"])
    newly_assigned = previous.get(m["member_id"], {}).get("raci") != m["raci"]
    if required and newly_assigned and not permission_matches(
            permissions.evaluate(m["member_id"], doctor_sub), required):
        raise ValueError(f"Rôle {m['raci']} refusé pour ce membre")
```

Le rôle « médecin associé(e) » a ensuite rendu **A délégable** :

- un seul A par plan, et seulement un délégué qui détient `prescription.sign` ;
- l'A délégué signe les ordonnances du plan, imprimées à son nom et à son numéro professionnel, avec la mention « Cabinet du Dr … » ;
- **le titulaire peut toujours signer** ; si l'A est un délégué, il en est notifié ;
- les brouillons d'un R notifient l'A ; un autre délégué qui tente de valider reçoit un 403 `RACI_NOT_ACCOUNTABLE`, tracé ;
- les mentions « préparée par / signée par » du PDF viennent de l'ordonnance enregistrée, **jamais de l'appelant**.

Un en-tête construit à partir de l'utilisateur courant devient faux dès que quelqu'un d'autre réimprime.

---

## 🧹 Départs, cascades et rétention

Chaque fin de délégation a sa cascade.

- **Révocation par le médecin** : statut `revoked`, cache des révocations mis à jour, délégué notifié, audit. L'état est terminal : pas de réactivation, une nouvelle invitation.
- **Départ du délégué** : « Quitter cet espace » ou « Quitter tous mes espaces ». Chaque médecin concerné est notifié dans sa langue. Après départ, la navigation bascule vers l'espace propre, un autre espace restant, ou la déconnexion pour un `StaffMember` sans autre espace.
- **Désactivation d'un compte** par l'administration : révocation de toutes les délégations actives, dans tous les espaces, **et annulation des invitations en attente**. Le sélecteur de ces invitations cherche par identifiant de compte et par e-mail cible : la première version de la cascade en ligne de commande ne cherchait que par identifiant et laissait passer des invitations. La console d'administration affiche, avant confirmation, la liste des espaces réellement touchés.
- **Délégations orphelines** : `revoke-orphans` (dry-run par défaut) révoque celles dont un des deux comptes a disparu.

En travaillant sur ces cascades, l'audit a relevé un problème plus large : les routes d'administration de **suppression définitive** (patient, médecin, membre d'équipe) n'étaient protégées que par un drapeau dans le BFF. Un jeton d'administrateur appelant l'API directement suffisait. Ce trou a été fermé : un drapeau backend `FEATURE_HARD_DELETE_ENABLED`, désactivé par défaut en recette et en production (obligation de conservation du dossier médical, RGPD article 17(3)), un 403 côté API, un refus en ligne de commande qui renvoie vers la désactivation, et une trace d'audit en partition append-only sur toute destruction. En santé, **supprimer un délégué ne doit jamais emporter le dossier d'un patient**.

---

## ⚠️ Ce que le modèle ne règle pas

- **Le bris de glace.** Aucun accès d'urgence ne passe outre les permissions d'un rôle. En urgence, le titulaire, qui garde son accès complet, intervient. C'est un choix ; il mérite d'être réévalué si un rôle de médecin remplaçant arrive.
- **Les écritures concurrentes.** Un rendez-vous modifié en même temps par le médecin et la secrétaire : le dernier enregistrement gagne.
- **Le cabinet comme entité.** Une délégation reste bilatérale : un cabinet de plusieurs médecins, c'est autant de délégations que de couples médecin-délégué.
- **Les droits à la périphérie.** Une garde par route ne couvre que les routes qui la déclarent. Chaque nouvelle route qui touche un patient doit déclarer sa permission, et un inventaire outillé, vérifié en CI, reste le seul moyen de ne pas en oublier. Nous avons raconté cette démarche dans [sécuriser les routes d'une API de santé par vagues](/blog/securiser-autorisation-api-sante-par-vagues).
- **La propagation n'est pas instantanée.** Une modification de permission prend effet en quelques dizaines de secondes (cache court, flux de changements CouchDB entre instances). Pour une révocation urgente, il faut accepter cette fenêtre, ou la réduire par une liste de révocations consultée à chaque requête.

---

## ✅ À retenir

- [ ] Un rôle n'a de sens que **dans un espace** : garde côté serveur, en-tête d'espace vérifié, **patient rattaché à l'espace**.
- [ ] **Modèle borné au rôle** : base + optionnelles prédéfinies, aucune permission ad hoc par utilisateur.
- [ ] **Versionner le catalogue**, figer la version dans la délégation, migrer avec dry-run et contrôle « effectives avant == après » bloquant.
- [ ] Une permission de **lecture** n'autorise jamais une **écriture** ; les écritures dépendent de la lecture.
- [ ] **Fail-closed** : base indisponible, pas de cache valide, réponse 403.
- [ ] Une lettre RACI **restreint** une permission, elle ne la crée pas ; vérifier la permission **avant** la lettre.
- [ ] Les mentions légales d'un document viennent **du document enregistré**, jamais de l'utilisateur courant.
- [ ] Au patient : les **catégories** de destinataires, sans identité de délégué, avec un test anti-PII.
- [ ] Toute cascade de suppression annule aussi ce qui est **en attente**, et ne détruit jamais ce que la loi impose de conserver.

*Pour la méthode qui a cadré ce chantier (une spec par lot, amendée au fil des MR), voir [le développement piloté par les specs](/blog/spec-driven-development-sdd).*
