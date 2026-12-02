---
id: securiser-autorisation-api-sante-par-vagues
status: published
title: "Tracer n'est pas autoriser : sécuriser les routes d'une API de santé par vagues"
date: 2026-12-02
categories: [Sécurité, FastAPI, Python, Télésanté]
tags: fastapi, autorisation, idor, audit, hds, securite, ci, keycloak, python, devsecops
excerpt: "Sur 356 routes d'une API FastAPI de santé, 188 touchaient des données patient et 3 seulement étaient tracées. Nous avons outillé l'inventaire, tracé 111 routes en deux vagues avec une baseline vérifiée en CI, puis constaté que tracer ne suffit pas : il a fallu des gardes fail-closed, actor-aware et des contrôles de propriété, route par route."
lang: fr
---

# Tracer n'est pas autoriser : sécuriser les routes d'une API de santé par vagues

*Le chantier a commencé comme un chantier de traçabilité : prouver qui a consulté quel dossier médical. Il s'est terminé en chantier d'autorisation, parce qu'en relisant les routes une à une pour les tracer, on voit surtout celles qui n'ont aucune garde.*

---

## 🧩 Le point de départ : un inventaire, pas une intuition

La plateforme de télésanté dont il est question expose un backend FastAPI unique, appelé par trois frontends (portail médecin, portail patient, console d'administration). L'authentification passe par Keycloak (jeton bearer), et une fonctionnalité de **délégation** permet à un médecin d'ouvrir son espace à une secrétaire ou à un remplaçant, avec des permissions choisies.

Pour un hébergement de données de santé, chaque accès à une donnée patient doit laisser une preuve. La question « combien de routes ne laissent aucune trace ? » avait une réponse au doigt mouillé (« environ 210 »). Avant d'écrire une ligne de code, nous avons fait l'inventaire :

| Mesure | Valeur |
|---|---:|
| Routes HTTP du backend | 356 (51 routeurs) |
| Routes qui touchent une donnée de santé | 188 (53 %) |
| Routes tracées explicitement | 3 (1,6 %) |
| Écart | 185 |

Le périmètre « donnée de santé » a été défini strictement : une donnée médicale ou un état de santé qui identifie un patient. Les référentiels (liste des spécialités, catalogue d'indicateurs) n'en font pas partie.

L'inventaire a donné le découpage :

| Vague | Périmètre | Routes |
|---|---|---:|
| V1 critique | réunions de concertation, dictées, documents, ordonnances, rendez-vous, visites | 27 prévues, 29 livrées |
| V2 élevée | patients, plans de soins, questionnaires, invitations, nutrition | environ 60 prévues, 82 livrées |
| V3 | objets connectés et indicateurs (volume élevé) | reportée, demande un design par lot |

Les écarts entre prévu et livré viennent de routes voisines découvertes en chemin : on ouvre un fichier pour trois routes, on en trouve cinq.

---

## 🛠️ V0 : l'outil avant les vagues

La première MR n'a touché aucune route. Elle a posé trois choses.

### Une dépendance FastAPI de traçabilité

`audit_phi` est une fabrique de dépendances. On l'accroche au décorateur, sans toucher à la signature ni au corps du handler :

```python
def audit_phi(event_name: str, *, log_name="medical-record", subject_type="medical-record",
              patient_param="patient_id", sensitive=False, public=False):
    auth_dep = get_optional_bearer_token if public else validate_bearer_token

    async def dependency(request: Request, user: TokenPayload = Depends(auth_dep)) -> None:
        patient_id = request.path_params.get(patient_param)
        builder = (
            audit()
            .in_log(log_name)
            .event(event_name)
            .performed_on(subject_type, hash_patient_id(patient_id) if patient_id else "")
            .caused_by(causer_type(user), user.sub if user else None)
            .outcome("success")
        )
        workspace_id = request.headers.get("X-Workspace-Id")
        if user and workspace_id and workspace_id != user.sub:
            builder = builder.on_behalf_of("Practitioner", workspace_id)  # accès délégué
        if sensitive:
            builder = builder.sensitive()  # l'échec d'écriture fait échouer la requête
        builder.log(f"PHI access: {event_name}")

    return dependency


@router.put(
    "/careplan/{careplan_id}",
    dependencies=[Depends(audit_phi("careplan.update", log_name="careplan", subject_type="CarePlan"))],
)
async def update_careplan(careplan_id: str, payload: CarePlanUpdate): ...
```

Deux règles de la spécification d'audit y sont codées. L'identifiant patient n'est jamais écrit en clair (SHA-256 salé, ce qui suffit à corréler les accès). Et une action **sensible** (suppression, export PDF, modification des allergies) échoue si la preuve ne peut pas être écrite ; une action courante continue, avec une alerte.

### Un contrôle en CI avec une baseline

`check_phi_audit.sh` parcourt une liste blanche de 26 routeurs « santé ». Pour chaque `@router.get/post/put/...`, il cherche `audit_phi`, `audit_medical_record_read` ou `audit()` dans le décorateur ou les lignes suivantes. Le cœur est un petit scan Python :

```python
decorator_re = re.compile(r'@router\.(get|post|put|patch|delete)\(')
handler_re = re.compile(r'^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)')

for i, line in enumerate(lines):
    if not decorator_re.search(line):
        continue
    block = lines[i : i + 50]  # décorateur multi-ligne + début du handler
    # ... on s'arrête au décorateur suivant
    name = next((m.group(1) for l in block if (m := handler_re.match(l))), None)
    status = "AUDITED" if any(audit_re.search(l) for l in block) else "MISSING"
    print(f"{rel}:{name}|{status}")
```

Le script ne compare pas à zéro, il compare à une **baseline** : un fichier texte des routes non tracées au départ (182 entrées). La CI n'échoue que sur une violation **nouvelle**. On peut donc l'activer le jour même, sans corriger 182 routes d'abord, et toute nouvelle route de santé sans trace casse le pipeline :

```text
PHI audit coverage: 3 / 185 endpoints across 26 routers
✅ pas de nouvelle violation (gap baseline = 182 endpoints)
```

À chaque vague livrée, on régénère la baseline (`--update-baseline`) et le diff de ce fichier devient la preuve lisible de ce qui a été résorbé.

```mermaid
flowchart LR
    I["Inventaire<br/>356 routes, 188 santé"] --> V0["V0 : audit_phi<br/>+ script CI + baseline 182"]
    V0 --> V1["V1 : 29 routes<br/>baseline 153"]
    V1 --> V2["V2 : 82 routes<br/>baseline 71"]
    V2 --> G["Gardes d'autorisation<br/>route par route"]
    G -->|"chaque correctif"| B["Baseline réduite<br/>CI : aucune nouvelle violation"]
```

V1 a fait passer la couverture de 3 à 32 routes, V2 de 32 à 114 (61,6 %). À l'écriture de cet article, la baseline compte 41 entrées.

---

## 🚧 Le piège : une route tracée n'est pas une route protégée

`audit_phi` dépend de `validate_bearer_token`. Ajouter la trace a donc eu un effet de bord utile : les routes tracées exigent désormais un jeton (401 sans). Le portail patient l'a d'ailleurs révélé à sa façon : un téléchargement de pièce jointe fait avec un `fetch` brut, sans jeton, s'est mis à renvoyer 401.

Mais un jeton valide ne dit qu'une chose : *quelqu'un* est connecté. Il ne dit pas que ce quelqu'un a le droit de lire le dossier du patient dont l'identifiant est dans l'URL. En relisant les routes pour les tracer, nous avons trouvé plusieurs familles de problèmes :

- des routes **sans aucune authentification**, hors du périmètre « santé » du script : journal d'audit (y compris sa suppression et sa purge), pilotage des tâches planifiées, administration du cache ;
- des routes de santé dont la seule protection était… la trace, par exemple la création d'une visite ou d'une recommandation nutritionnelle ;
- 26 routes d'indicateurs (fréquence cardiaque, pas, poids, tour de taille) qui répondaient **sans jeton** à partir d'un identifiant patient, dont une en écriture : la garde d'abonnement montée sur ces routeurs laissait passer une requête sans jeton.

La leçon : le script de CI mesure ce qu'on lui demande de mesurer. Il garantissait la traçabilité de 26 routeurs, pas l'autorisation de 51.

---

## 🔐 Les gardes d'autorisation, en dépendances FastAPI

Le modèle d'accès tient en trois phrases. Un **patient** n'accède qu'à ses propres données. Un **médecin** accède aux patients rattachés à son espace par un plan de soins. Un **délégué** agit dans l'espace d'un médecin (en-tête `X-Workspace-Id`), avec une délégation active, non révoquée, et la permission demandée.

### Le cœur : `assert_workspace_access`

```python
def assert_workspace_access(user: TokenPayload, target_doctor_id: str | None,
                            permission: str | None = None) -> None:
    workspace_sub = resolve_doctor_sub(target_doctor_id, user)  # _id base -> sub Keycloak
    if not workspace_sub or workspace_sub == user.sub:
        return  # titulaire sur son propre espace

    if revocations_cache.is_revoked(user.sub, workspace_sub):
        raise HTTPException(401, {"code": "WORKSPACE_REVOKED"})
    try:
        active = delegations.find_active(user.sub, workspace_sub)
    except Exception as exc:
        raise_eval_unavailable(user, workspace_sub, permission, exc)  # 403, jamais 500
    if active is None:
        raise HTTPException(403, {"code": "WORKSPACE_NOT_AUTHORIZED"})

    if permission:
        try:
            effective = permissions_service.evaluate(user.sub, workspace_sub)
        except PermissionEvaluationUnavailable as exc:
            raise_eval_unavailable(user, workspace_sub, permission, exc)
        if not permission_matches(effective, permission):
            raise HTTPException(403, {"code": "PERMISSION_DENIED"})
```

**Fail-closed** est une exigence écrite de la spécification de délégation : si les permissions ne peuvent pas être calculées (base ou fournisseur d'identité indisponible), l'accès est refusé proprement, en 403 avec un message clair, jamais en 500 et jamais sur un état périmé. Sinon, une révocation non encore propagée se contournerait pendant une panne. Chaque refus est lui-même tracé.

### Routes centrées patient : `require_patient_workspace`

```python
def require_patient_workspace(permission=None, param="patient_id", allow_care_team=False):
    def dependency(request: Request,
                   user: TokenPayload = Depends(validate_bearer_token),
                   x_workspace_id: str | None = Header(default=None)) -> None:
        patient_id = request.path_params.get(param) or request.query_params.get(param)

        if user.user_type == "patient":  # self-access uniquement
            if patient_id and patient_id not in (user.couchdb_user_id, user.sub):
                raise HTTPException(403, {"code": "PATIENT_NOT_AUTHORIZED"})
            return

        target = x_workspace_id or user.sub
        assert_workspace_access(user, target, permission)
        try:
            belongs = patient_in_workspace(patient_id, target)
            if not belongs and allow_care_team:
                belongs = doctor_in_care_team(patient_id, target)  # confrère accepté, lecture
        except Exception as exc:
            raise_eval_unavailable(user, target, permission, exc)
        if not belongs:
            raise HTTPException(403, {"code": "WORKSPACE_NOT_AUTHORIZED"})
    return dependency


@router.get(
    "/heart_rates/{patient_id}",
    dependencies=[
        Depends(require_patient_workspace("health_indicators.view", allow_care_team=True)),
        Depends(audit_phi("health_indicators.view")),
    ],
)
async def get_heart_rates(patient_id: str): ...
```

L'ordre des dépendances compte : la garde passe **avant** `audit_phi`, sinon un accès refusé est d'abord tracé comme un succès.

### Le piège des routes partagées patient/médecin

Plusieurs routes de forme `/{patient_id}/{doctor_id}` (dictée de symptômes, recommandations, réponses aux questionnaires, photos de documents) ont d'abord reçu une garde « médecin » sur `doctor_id`. Le portail patient les appelle aussi, avec son propre identifiant : `doctor_id != user.sub`, donc 403 pour le patient. La régression est remontée dans les erreurs applicatives en développement.

La réponse est une garde **actor-aware**, qui choisit sa règle selon le type de l'appelant :

```mermaid
flowchart TD
    R["Requête /{patient_id}/{doctor_id}"] --> T{"Jeton valide ?"}
    T -->|"non"| E401["401"]
    T -->|"oui"| U{"Type d'appelant"}
    U -->|"patient"| S{"patient_id == soi ?"}
    S -->|"oui"| OK["Accès"]
    S -->|"non"| E403["403 PATIENT_NOT_AUTHORIZED"]
    U -->|"médecin ou délégué"| W{"Espace de doctor_id :<br/>titulaire ou délégation active<br/>+ permission ?"}
    W -->|"oui"| OK
    W -->|"non"| E403b["403 WORKSPACE_NOT_AUTHORIZED"]
    W -->|"base indisponible"| E403c["403 fail-closed"]
```

```python
def assert_patient_self_or_workspace(user, patient_id, doctor_id, permission=None):
    if user.user_type == "patient":
        if patient_id and patient_id not in (user.couchdb_user_id, user.sub):
            raise HTTPException(403, {"code": "PATIENT_NOT_AUTHORIZED"})
        return
    assert_workspace_access(user, doctor_id, permission)  # comportement médecin inchangé
```

Une seconde MR a appliqué la même garde à l'export PDF et au partage par e-mail d'une ordonnance, eux aussi appelés par le patient. Pour être sûr de n'en oublier aucune, la liste des routes appelées par le portail patient a été croisée avec celles gardées sur `doctor_id`.

### Écritures et propriété

Deux autres gardes complètent le jeu. `assert_doctor_write_for_patient` sert aux écritures médicales dont les identifiants sont dans le corps : patient refusé, `doctor_id` **et** `patient_id` exigés (une cible vide passait `assert_workspace_access`, qui laisse libre un `doctor_id` vide), puis patient rattaché à l'espace. `assert_patient_owner` réserve une action au patient propriétaire de la ressource, et refuse aussi une ressource **sans** propriétaire connu.

---

## 🕳️ Les failles trouvées en chemin

**Webhooks Keycloak ouverts par défaut.** Les deux routes recevant les événements Keycloak sautaient la vérification si le secret était vide, et acceptaient une requête sans en-tête de signature. N'importe qui pouvait forger un événement (spam de notifications, fausses alertes). Aucun composant ne les appelait : le flux réel passait par un poller. La garde est devenue fail-closed, puis un drapeau dédié, désactivé par défaut, a rendu l'intention explicite :

| Configuration | Réponse |
|---|---|
| drapeau désactivé (défaut) | 503 |
| drapeau activé, secret absent | 503 |
| signature absente ou invalide | 401 |
| signature HMAC-SHA256 valide | accepté |

La comparaison se fait avec `hmac.compare_digest`, à temps constant.

**IDOR sur l'invitation d'un confrère.** La route vérifiait *qui* invitait (médecin ou délégué autorisé), jamais *sur quel patient*. Un identifiant patient arbitraire dans le corps suffisait à partager le dossier d'un patient qu'on ne suit pas. Et un confrère ayant reçu un patient pouvait le re-partager sous son propre nom, ce qui a été constaté dans des données réelles. Désormais : 403 si le patient n'est pas suivi par l'invitant, invitation au nom du médecin d'origine en cas de re-partage, 400 si l'on invite le médecin d'origine.

**Portail patient sans contrôle de propriété.** Supprimer une vaccination ou partager un document se faisait par identifiant de document, sans identifier l'appelant. Rattacher un médecin fonctionnait pour n'importe quel patient. Une route inutilisée écrivait librement dans la base des comptes ; une autre créait un plan de soins entre n'importe quel patient et n'importe quel médecin. Les deux dernières ont été **supprimées** plutôt que gardées.

**Profil public par identifiant.** Une route publique de profil médecin renvoyait le document correspondant à n'importe quel identifiant : avec l'identifiant d'un patient, on obtenait prénom, nom, genre et ville. Elle exige maintenant que le document soit celui d'un praticien (404 sinon).

**Inscription automatique et énumération.** Une route marquée obsolète mais active créait un compte médecin sans authentification, envoyait le mot de passe en clair par e-mail… et le renvoyait dans la réponse HTTP. Deux autres indiquaient si un e-mail ou un numéro appartenait à un médecin. Après vérification qu'aucun appel n'apparaissait dans les journaux des backends des deux régions, les trois ont été supprimées.

**Jeton de réinitialisation dans l'URL.** La page « mot de passe oublié » appelait `GET /tools/token2email/{jeton}`. Le jeton finissait dans les journaux d'accès, lisibles depuis les outils de consultation des logs de conteneurs : qui lisait ces journaux pouvait réinitialiser un mot de passe pendant l'heure de validité. La route ne vérifiait pas non plus l'expiration, et ses erreurs 500 renvoyaient le texte de l'exception. Remplacement par `POST /api/v1/auth/password-reset/check`, jeton dans le corps, réponse `{valid, email}` (l'adresse seulement si le lien est valide), limitée à 20 appels par minute, erreur générique en cas de panne. Le même raisonnement a fait passer un secret d'administration d'un paramètre de requête à un en-tête `X-Admin-Token`.

---

## ⚠️ Ce que ça ne règle pas

- **Le drapeau d'étanchéité.** Les gardes d'espace dépendent de `FEATURE_WORKSPACE_ENFORCEMENT_ENABLED`, activé en recette et en production mais désactivé par défaut en développement. Une garde n'est donc vraiment testée qu'en recette, ou par des tests qui forcent le drapeau. `assert_patient_owner`, lui, s'applique quel que soit le drapeau, justement pour cette raison.
- **Authentifié n'est pas autorisé, bis.** Fermer une route à l'anonyme est une première étape, pas une fin : tant que la garde ne vérifie pas l'espace, le patient ou la propriété, la route reste exposée à un utilisateur connecté. Chaque route « seulement authentifiée » doit rester dans une liste de suivi jusqu'à sa vraie garde.
- **Les appelants sans jeton.** Certaines routes ne pouvaient pas être gardées sans casser le frontend : le calendrier appelait la modification et la suppression de rendez-vous avec un `fetch` brut. Il a fallu migrer ces appels vers des fonctions serveur authentifiées **dans la même MR** que la garde backend. Sinon, la garde backend casse le portail ou reste repoussée indéfiniment.
- **Le script ne voit que sa liste.** La baseline protège 26 routeurs contre l'oubli de la trace. Elle ne dit rien d'un routeur absent de la liste, ni de l'autorisation. Un test d'introspection qui liste toutes les routes FastAPI et exige une dépendance d'authentification (sauf liste d'exceptions justifiées) serait le complément logique.
- **La vague IoT.** Une écriture en base par appel convient aux dossiers médicaux, pas aux flux d'objets connectés ; la V3 demande un design par lot ou par échantillonnage.

---

## ✅ À retenir

1. **Inventorier avant de corriger** : compter les routes, définir le périmètre « donnée de santé » strictement, découper en vagues par criticité.
2. **Outiller avant la première vague** : une dépendance réutilisable, un script de CI et une **baseline** qui n'échoue que sur les nouvelles violations. On l'active le premier jour.
3. **Ne pas confondre trace, authentification et autorisation.** Un `Depends(validate_bearer_token)` ferme l'anonyme ; il ne vérifie ni l'espace, ni le patient, ni la propriété.
4. **Fail-closed partout** : base indisponible = 403 propre, secret absent = 503, fonctionnalité orpheline désactivée par défaut.
5. **Gardes actor-aware** sur les routes partagées patient/médecin, et croisement de la liste des routes appelées par chaque portail avec les gardes en place.
6. **Garde avant trace** dans la liste des dépendances, pour ne pas journaliser un refus comme un succès.
7. **Supprimer plutôt que garder** une route inutilisée, après vérification dans les journaux de production.
8. **Jamais de secret dans une URL** : jetons de réinitialisation et secrets d'administration passent dans le corps ou un en-tête.

La protection des données au repos est un autre sujet, traité dans l'article sur la [dérivation de clé et le chiffrement par enveloppe](/blog/derivation-de-cle-chiffrement-enveloppe-limites) : les deux se complètent, aucun ne remplace l'autre.
