---
id: pattern-action-laravel-dans-fastapi
status: published
title: "Importer le pattern Action de Laravel dans FastAPI : des routeurs minces, migrés lot par lot"
date: 2026-12-02
categories: [Backend, FastAPI, Python, Architecture]
tags: fastapi, python, laravel, architecture, refactoring, feature-flags, stockage, s3, cli, tests
excerpt: "Nos routeurs FastAPI mélangeaient HTTP, accès base et logique métier, et la CLI recopiait la même logique. Retour d'expérience sur l'import de quatre idées de Laravel : des Actions invokables, des prérequis déclaratifs, des disques de stockage nommés et des factories. La migration s'est faite par lots, en gardant l'API identique route par route."
lang: fr
---

# Importer le pattern Action de Laravel dans FastAPI : des routeurs minces, migrés lot par lot

*FastAPI ne vous dit pas où mettre la logique métier. Au bout de deux ans, chez nous, elle était un peu partout : dans les routeurs, dans des scripts de migration, dans une CLI de 1 500 lignes. On a emprunté à Laravel quatre conventions simples pour y remettre de l'ordre.*

---

## 🧩 Le point de départ : la logique est dans le routeur

Le backend d'une plateforme de télésanté : FastAPI, CouchDB, Keycloak, une trentaine de routeurs. Un endpoint typique ressemblait à ceci :

```python
@router.post("/create_visit_patient", dependencies=[Depends(audit_phi("visit_report.create"))])
async def create_visit_patient(VisitPatient: dict):
    try:
        doc_id, _ = db_visits_reports.save(VisitPatient)
        return {"message": "Visit report document created successfully", "id": doc_id}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
```

Pris isolément, rien de choquant. Mais à l'échelle du projet, trois problèmes revenaient :

1. **La logique n'était appelable que par HTTP.** La CLI d'administration, le scheduler et, plus tard, un serveur MCP avaient besoin des mêmes opérations. Ils les réécrivaient, ou importaient des fonctions privées des routeurs.
2. **Les tests passaient par le client HTTP**, avec authentification, dépendances et base à simuler pour vérifier une règle métier de dix lignes.
3. **Les dépendances allaient dans le mauvais sens.** Lors d'une revue, on a compté onze imports où du code « métier » allait chercher un helper… dans un routeur. Les helpers Jitsi étaient même dupliqués entre deux routeurs, et l'une des copies ignorait silencieusement les paramètres d'expiration du jeton.

Côté CLI, ce n'était pas mieux : le module Keycloak faisait 1 316 lignes dans un seul fichier, la gestion des utilisateurs 1 570, et des scripts de migration autonomes (640, 343, 129 lignes) traînaient à côté.

Les développeurs Laravel connaissent la réponse : les **Actions** (popularisées par des paquets comme `lorisleiva/laravel-actions`), des classes à responsabilité unique qu'on appelle depuis un contrôleur, une commande Artisan ou un job. Rien dans FastAPI ne l'interdit. Il fallait juste fixer la convention.

---

## 🎯 L'Action : une classe, une opération, un résultat

Le contrat de base tient en quelques lignes :

```python
class ActionResult(Generic[T]):
    def __init__(self, success: bool, data: T = None, error=None, metadata=None):
        self.success, self.data, self.error = success, data, error
        self.metadata = metadata or {}

    def __bool__(self) -> bool:          # `if not result:` suffit
        return self.success

    @classmethod
    def ok(cls, data=None, metadata=None):
        return cls(True, data=data, metadata=metadata)

    @classmethod
    def fail(cls, error=None, metadata=None, *, status_code=None, code=None):
        meta = dict(metadata or {})
        if status_code is not None:
            meta.setdefault("status_code", status_code)
        meta["code"] = code or code_for_status(meta.get("status_code"))  # code machine stable
        return cls(False, error=error, metadata=meta)


class Action(ABC):
    @abstractmethod
    def execute(self, *args, **kwargs) -> ActionResult: ...

    def __call__(self, *args, **kwargs) -> ActionResult:   # classe invokable
        return self.execute(*args, **kwargs)
```

Trois choix comptent plus que le code lui-même :

- **Pas d'exception HTTP dans une Action.** Elle renvoie un `ActionResult` avec un `status_code` *indicatif* dans les métadonnées. C'est le routeur qui le traduit en `HTTPException`, la CLI en code de sortie, le scheduler en log.
- **Un code d'erreur machine toujours présent.** `fail()` dérive un code stable du statut si l'Action n'en fournit pas. Les clients et les tests comparent des codes, pas des messages.
- **Les dépendances arrivent par le constructeur.** En test, on passe un faux service. Dans FastAPI, une fonction `get_xxx_action()` sert de point d'injection pour `Depends`.

---

## 🔁 Avant / après sur un vrai endpoint

Voici la même paire d'endpoints (comptes rendus de visite) après migration. D'abord l'Action :

```python
class CreateVisitReportAction(Action):
    def execute(self, visit_report: dict) -> ActionResult:
        if not visit_report.get("patient_id"):
            return ActionResult.fail("patient_id manquant", status_code=400)
        try:
            doc_id, _ = db_visits_reports.save(_seal(visit_report))  # chiffrement champ par champ
            return ActionResult.ok({"message": "Visit report document created successfully", "id": doc_id})
        except EncryptionError as e:
            return _encryption_failure(e)                               # 503 si le coffre est indisponible
        except Exception as e:
            return ActionResult.fail(str(e), status_code=500)


class ListVisitReportsAction(Action):
    def execute(self, patient_id: str, doctor_id: str, specialty_code: str | None = None) -> ActionResult:
        selector = {"patient_id": patient_id, "doctor_id": doctor_id}
        if specialty_code:
            selector["specialty_code"] = specialty_code
        docs = db_visits_reports.find({"selector": selector})
        return ActionResult.ok([_open(dict(doc)) for doc in docs])
```

Puis le routeur, qui ne garde que ce qui relève du HTTP : la route, l'authentification, les gardes d'accès, l'audit.

```python
def _raise_on_failure(result: ActionResult) -> None:
    if not result:
        raise HTTPException(status_code=result.metadata.get("status_code", 500), detail=result.error)


@router.post("/create_visit_patient", dependencies=[Depends(audit_phi("visit_report.create"))])
async def create_visit_patient(
    VisitPatient: dict,
    action: CreateVisitReportAction = Depends(get_create_visit_report_action),
    user: TokenPayload = Depends(validate_bearer_token),
):
    assert_doctor_write_for_patient(user, VisitPatient.get("patient_id"), VisitPatient.get("doctor_id"), "visit_report.create")
    result = action(VisitPatient)
    _raise_on_failure(result)
    return result.data
```

Deux choses sont apparues *grâce* à la migration, et pas à côté :

- Une fois la logique sortie, le chiffrement des champs cliniques (raison, traitements, notes) s'est ajouté **dans l'Action**, à un seul endroit, quel que soit l'appelant. Le détail du chiffrement est raconté dans [dérivation de clé et chiffrement par enveloppe](/blog/derivation-de-cle-chiffrement-enveloppe-limites).
- Relire chaque endpoint pour le déplacer, c'est relire ses gardes. La création de compte rendu n'avait qu'un décorateur d'audit, sans vérification que le médecin suivait bien ce patient. La garde `assert_doctor_write_for_patient` a été ajoutée dans un correctif dédié, avec d'autres gardes manquantes relevées pendant la même migration.

```mermaid
flowchart LR
    subgraph Adapters["Points d'entrée (adapters)"]
        R["Routeur FastAPI<br/>auth, gardes, audit"]
        C["Commande CLI Typer<br/>options, affichage"]
        S["Job planifié"]
        M["Outil MCP"]
    end
    A["Action<br/>execute() → ActionResult"]
    subgraph Infra["Infrastructure"]
        DB["CouchDB"]
        ST["disk('exports')"]
        KC["Keycloak"]
    end
    R -->|"Depends(get_x_action)"| A
    C -->|"Action()(...)"| A
    S --> A
    M --> A
    A --> DB
    A --> ST
    A --> KC
```

La règle qui en découle se vérifie avec une commande : aucune Action n'importe un routeur.

```bash
$ grep -rn "from app.api.routers" src/app/actions/
(rien)
```

---

## 🪜 Migrer des dizaines de routeurs sans big bang

On n'a pas tout réécrit d'un coup. La migration s'est étalée sur environ six mois, d'avril à octobre, en lots, chacun relu et fusionné séparément.

| Lot | Contenu | Chiffres tirés des MR |
|---|---|---|
| 0. CLI | Keycloak, utilisateurs, invitations | 1 316 lignes → 34 fichiers (188 lignes max) ; 1 570 lignes → 25 fichiers |
| 1. Routeurs cœur | plans de soins, médecins, patients, authentification | 63 Actions, ~45 endpoints |
| 2. Routeurs mixtes | utilisateurs, invitations (hors endpoints dépréciés) | 7 Actions |
| 3. Formulaires | 10 endpoints CRUD sur 22 | le reste laissé tel quel, volontairement |
| 4. Routeurs legacy | rendez-vous, RCP, journaux, commandes admin, configuration | 2 552 → 1 523 lignes (-40 %) |
| 5. Nettoyage | vues CouchDB, helpers Jitsi, sens des imports | 11 imports Action → routeur supprimés |
| 6+. Le reste | délégations, ordonnances, repas, documents, stats admin, profil public… | `forms.py` : 1 223 → 498 lignes |

Ce qui a rendu ces lots sûrs :

- **Un inventaire d'abord.** Un fichier d'analyse classait les 34 routeurs en *core*, *mixte*, *legacy* et *service*. Chaque lot piochait dans une catégorie, et les MR listaient explicitement ce qui restait.
- **Ne pas migrer les endpoints dépréciés.** Ils sont marqués comme tels et disparaîtront. Les déplacer, c'est payer deux fois.
- **Accepter de ne pas tout migrer.** Les ~450 lignes de génération PDF des formulaires sont restées en place lors du lot 3. Elles ont été extraites plus tard dans un module commun, partagé avec les ordonnances.
- **Une table des routes comme invariant.** Après chaque lot, l'application devait charger le même nombre de routes (351 pendant les premiers lots). À la fin, on comparait route par route les dépendances de sécurité (gardes, audit, authentification) avant et après.
- **Une suite de tests imparfaite, mais comparée.** La suite avait des échecs préexistants, liés à des mocks. Plutôt que de les corriger au passage, chaque lot devait reproduire *exactement* les mêmes échecs que la branche principale. Un nouvel échec = une régression du lot.
- **Réexporter pour ne rien casser.** Quand un helper quittait un routeur pour son emplacement canonique, le routeur le réexportait (`# noqa: F401`) le temps que les scripts et tests qui l'importaient soient mis à jour.

Les changements de comportement, eux, étaient listés à part dans chaque MR. Quelques routes sans appelant ont été supprimées, dont un upload qui écrivait sur disque sous le nom de fichier fourni par le client. Des `except Exception` englobants qui transformaient un 404 ou un 403 en 500 ont disparu. Et un endpoint public de profil médecin, qui acceptait en réalité n'importe quel identifiant de document, a été restreint aux praticiens. Tout cela est corrigé et a été relevé *parce que* la migration obligeait à relire.

---

## 🚦 Des prérequis déclaratifs sur les Actions

Une dépendance FastAPI ne protège que l'API. Or certaines opérations ne doivent tourner **nulle part** tant qu'un interrupteur n'est pas levé : la suppression définitive de données de santé, typiquement, interdite hors opt-in explicite de l'environnement.

Laravel a Pennant pour les feature flags. On en a repris l'idée sous la forme la plus simple possible : une Action déclare ses prérequis, la classe de base les vérifie avant chaque `execute`.

```python
@dataclass(frozen=True)
class ActionRequirement:
    allowed: Callable[[], bool]
    message: str
    status_code: int = 404                      # fonctionnalité désactivée = absente
    code: ActionErrorCode = ActionErrorCode.ACTION_DISABLED


def feature_flag(setting: str, message: str | None = None, **kwargs) -> ActionRequirement:
    def allowed() -> bool:
        return bool(getattr(get_settings(), setting, False))   # relu à chaque appel
    return ActionRequirement(allowed, message or f"Action désactivée ({setting.upper()}=false)", **kwargs)


HARD_DELETE = feature_flag("feature_hard_delete_enabled", "Suppression définitive désactivée",
                           status_code=403, code=ActionErrorCode.HARD_DELETE_DISABLED)


class DeleteOrphanReferencesAction(Action):
    requires = (HARD_DELETE,)

    def execute(self, collections): ...
```

Le branchement se fait dans `__init_subclass__`, pour que **même un appel direct à `execute()`** passe par la vérification, en synchrone comme en asynchrone :

```python
class Action(ABC):
    requires: ClassVar[tuple] = ()

    def __init_subclass__(cls, **kwargs):
        super().__init_subclass__(**kwargs)
        execute = cls.__dict__.get("execute")
        if execute is not None and not getattr(execute, "_with_requirements", False):
            cls.execute = _with_requirements(execute)

    def _refused(self) -> ActionResult | None:
        for req in self.requires:
            if not req.allowed():
                return ActionResult.fail(req.message, status_code=req.status_code, code=req.code)
        return None


def _with_requirements(execute):
    if inspect.iscoroutinefunction(execute):
        @functools.wraps(execute)
        async def wrapper(self, *args, **kwargs):
            refused = self._refused()
            return refused if refused is not None else await execute(self, *args, **kwargs)
    else:
        @functools.wraps(execute)
        def wrapper(self, *args, **kwargs):
            refused = self._refused()
            return refused if refused is not None else execute(self, *args, **kwargs)
    wrapper._with_requirements = True
    return wrapper
```

Un détail mérite son commentaire dans le code : comme `ActionResult` est *falsy* en cas d'échec, `return self._refused() or execute(...)` exécuterait l'Action justement quand elle est refusée. D'où le `is not None` explicite.

La frontière est volontaire : **ce sont des feature flags, pas de l'autorisation.** Rien dans un prérequis ne dépend de l'utilisateur. Les droits par utilisateur (l'équivalent des Gates et Policies de Laravel) restent sur les routes. Le jour où un service de feature flags remplacera les variables d'environnement, il se branchera dans `feature_flag()` et nulle part ailleurs.

---

## 🖥️ La CLI réutilise les mêmes Actions

La CLI d'administration suit la même convention que le reste : un sous-groupe Typer par domaine, un wrapper de commande d'une quinzaine de lignes, une Action de présentation qui orchestre les Actions métier.

```python
def register(app: typer.Typer) -> None:
    @app.command("cleanup-orphans")
    def _cleanup_orphans(
        ctx: typer.Context,
        apply: bool = typer.Option(False, "--apply", help="Supprimer (sinon lecture seule)"),
        force: bool = typer.Option(False, "--force", "-y", help="Sans confirmation"),
    ):
        """Documents liés à des comptes absents (lecture seule par défaut)."""
        CleanupOrphansCommand(ctx.obj)(apply=apply, force=force)


class CleanupOrphansCommand(UserCommand):
    def __call__(self, *, apply: bool = False, force: bool = False):
        found = FindOrphanReferencesAction().execute()          # même Action que l'API
        if not found:
            self.console.print(f"[red]{found.error}[/red]")
            raise typer.Exit(1)
        self._print_table(found.data)
        if not apply:
            return
        self._backup_json(found.data)                            # sauvegarde avant toute suppression
        if not force and not typer.confirm("Supprimer définitivement ?"):
            return
        deleted = DeleteOrphanReferencesAction().execute(found.data)   # refusée sans HARD_DELETE
        ...
```

Le prérequis `HARD_DELETE` protège donc la CLI sans une ligne de code dans la commande. Sur deux environnements de développement, la commande a recensé puis supprimé des centaines de documents orphelins (403 plans de soins et 59 invitations d'un côté, 26 rendez-vous de l'autre), sauvegardes JSON conservées.

Deux règles de la CLI se sont révélées utiles au quotidien :

- **Contexte paresseux.** Le contexte partagé (`KeycloakContext`, `UserContext`) n'obtient son jeton ou son dépôt qu'au premier accès. `--help` ne fait aucun appel réseau.
- **Garde-fous progressifs sur les commandes destructrices.** *Dry-run* par défaut, refus sur un environnement protégé sans option explicite, puis saisie obligatoire d'un mot de confirmation.

Les scripts de migration autonomes ont été portés en commandes puis supprimés.

---

## 🗄️ Des disques nommés plutôt que boto3 partout

Le job d'archivage froid parlait directement à boto3. Conséquence : impossible de le tester sans MinIO, et chaque nouveau besoin de stockage (exports, icônes, documents médicaux) aurait refait la même chose. On a repris le `Storage::disk()` de Laravel.

D'abord une **table déclarative**, l'équivalent de `config/filesystems.php` :

```python
DEFAULT_DISK = "archive"

def disks() -> dict[str, dict]:
    s = get_settings()
    return {
        "archive": {
            "driver": (s.archive_storage_driver or "file").lower(),   # file par défaut
            "root": s.archive_local_root,
            "bucket": s.archive_s3_bucket, "endpoint": s.s3_endpoint_url,
            "key": s.s3_access_key, "secret": s.s3_secret_key, "region": s.s3_region,
        },
        "exports": {
            "driver": (s.exports_storage_driver or "file").lower(),
            "root": s.exports_local_root,
            "bucket": s.exports_s3_bucket, "endpoint": s.s3_endpoint_url,
            "key": s.s3_access_key, "secret": s.s3_secret_key, "region": s.s3_region,
        },
    }
```

Puis un **contrat** (`put_file`, `put_bytes`, `get_bytes`, `stream`, `exists`, `delete`, `signed_url`, `describe`), deux drivers et un manager qui met les instances en cache. Le code métier ne connaît que la façade :

```python
from app.storage import disk

disk("archive").put_file(f"audit/{day}.jsonl.gz", local_path)
disk().exists(key)          # sans argument : disque par défaut, comme Storage::disk()
```

Le driver **`file`** est le défaut : dev et tests tournent sans MinIO ni aucune dépendance, S3 s'active par une variable d'environnement, sans changer une ligne de code. Ses écritures sont atomiques (fichier temporaire puis `os.replace`) et il refuse toute clé qui sortirait de son répertoire racine :

```python
def _path(self, key: str) -> Path:
    path = (self.root / key).resolve()
    if not path.is_relative_to(self.root.resolve()):
        raise StorageError(f"Clé hors du disque : {key}", error_code="INVALID_KEY")
    return path
```

Le driver **`s3`** importe boto3 paresseusement et accepte un client injecté, ce qui permet de vérifier en test les paramètres exacts envoyés.

### Les URL signées, et le repli quand il n'y en a pas

Pour les exports à télécharger, le contrat s'est enrichi de `signed_url(key, expires_in)` :

- **`s3`** : URL présignée GET. La signature **SigV4 est forcée** (`Config(signature_version="s3v4")`). Sans région configurée, boto3 retombait silencieusement en signature V2, refusée par certains fournisseurs compatibles S3.
- **`file`** : renvoie `None`. Ce n'est pas un échec, c'est la sémantique documentée : il n'existe pas d'URL directe sur un système de fichiers, l'appelant sert alors le contenu lui-même, en streaming, derrière son endpoint authentifié.

```python
url = disk("exports").signed_url(key, expires_in=900)
if url is None:   # driver file
    return StreamingResponse(disk("exports").stream(key), media_type="text/csv")
return {"download_url": url}
```

Le test réel contre MinIO a vérifié la chaîne complète : URL présignée SigV4, téléchargement anonyme par l'URL, contenu identique, puis expiration à 120 s.

```mermaid
sequenceDiagram
    participant U as Navigateur
    participant API as Endpoint d'export
    participant D as disk("exports")
    participant S3 as Stockage objet
    U->>API: GET /exports/id
    API->>D: signed_url(key, 900)
    alt driver s3
        D-->>API: URL présignée SigV4
        API-->>U: download_url
        U->>S3: GET direct, sans jeton applicatif
    else driver file
        D-->>API: None
        API->>D: stream(key)
        API-->>U: StreamingResponse authentifiée
    end
```

Depuis, de nouveaux disques sont arrivés (icônes de spécialités, documents médicaux) avec un troisième driver qui stocke en pièces jointes CouchDB, en attendant la bascule vers le stockage objet. Ajouter un disque = une entrée dans la table.

---

## 🏭 Factories et seeders

Dernier emprunt : les factories de modèles. Les seeders de démonstration construisaient les documents à la main, avec Faker, l'identifiant patient, le compte Keycloak et la persistance mélangés. On a séparé la **définition** d'un enregistrement de sa **persistance** :

```python
class Factory:
    def definition(self) -> dict:
        raise NotImplementedError

    def state(self, **overrides) -> "Factory":
        clone = copy.copy(self)
        clone._overrides = {**self._overrides, **overrides}
        return clone

    def make(self, **overrides) -> dict:                 # NON persisté : utilisable en test
        return {**self.definition(), **self._overrides, **overrides}

    def create(self, database, **overrides) -> dict:     # construit puis persiste
        doc = self.make(**overrides)
        database.save(doc)
        return doc
```

```python
PatientFactory().make()                                    # un dict, sans base
PatientFactory().state(active=False).create(db)
PractitionerFactory(with_login=True).create_many(db, 20)  # + compte Keycloak
```

Une `AccountFactory` commune porte les champs partagés, l'identifiant patient unique et la création optionnelle du compte d'authentification. Les factories de médecin et de patient n'ajoutent que leur définition propre (Faker `fr_FR`, spécialités lues dans le catalogue réel). Les deux seeders de démo sont passés de 203 à 88 lignes chacun, sans changer la forme des documents produits.

---

## ⚠️ Ce que ça ne règle pas

- **L'Action n'est pas une couche de domaine.** Beaucoup d'Actions parlent encore directement à CouchDB. Le pattern range le code, il ne crée pas de modèle métier. Si vous voulez de l'hexagonal, il faudra des ports en plus.
- **Le `dict` en entrée reste un `dict`.** Migrer un endpoint qui prend `VisitPatient: dict` vers une Action ne lui donne pas de schéma. Les DTO Pydantic sont un chantier à part, à mener endpoint par endpoint.
- **`ActionResult` concurrence les exceptions.** On a fait le choix des résultats explicites. Le prix : chaque appelant doit tester le résultat, et un oubli ne lève rien. Un helper unique (`_raise_on_failure` côté API, `Exit(1)` côté CLI) limite le risque.
- **Les dépendances injectables ont un piège.** Une fonction `get_x_action(service=Depends(...))` appelée hors FastAPI reçoit des objets `Depends`, pas des services. On a eu un 500 à cause d'un repli « si ce n'est pas une Action, en construire une » qui masquait le problème. Mieux vaut des fabriques sans `Depends` pour les appels directs.
- **Les feature flags ne remplacent pas l'autorisation.** Un prérequis dit si une opération existe dans cet environnement, pas si *cet utilisateur* a le droit de la faire.
- **Une migration par lots dure.** Pendant des mois, deux styles cohabitent. Gardez une liste écrite de ce qui reste, sinon le dernier quart ne se fait jamais.

---

## ✅ À retenir

- [ ] Une Action = une opération, dépendances au constructeur, `ActionResult` en sortie, **jamais** d'`HTTPException`.
- [ ] Le routeur garde l'HTTP : route, authentification, gardes, audit, traduction du résultat.
- [ ] Vérifiez par `grep` qu'aucune Action n'importe un routeur.
- [ ] Migrez par lots, avec un inventaire, en comparant la table des routes et les dépendances de sécurité route par route.
- [ ] Profitez de la migration pour relire les gardes : c'est là qu'on trouve ce qui manque.
- [ ] Prérequis déclaratifs (`requires = (...)`) pour ce qui doit être coupé partout, API, CLI et jobs compris.
- [ ] Stockage par disques nommés, driver `file` par défaut, `signed_url()` qui peut renvoyer `None` et un repli en streaming.
- [ ] Factories : `make()` sans base pour les tests, `create()` pour les seeders.

Laravel n'a rien inventé de magique ici : ce sont des conventions. Leur intérêt est d'avoir été rodées sur des milliers de projets, et elles se transposent bien en Python. Si vous suivez cette voie, le temps réel est l'étape suivante : c'est ce qu'on a fait avec [Soketi et laravel-echo devant FastAPI](/blog/temps-reel-full-stack-soketi-fastapi-nextjs-laravel-echo).
