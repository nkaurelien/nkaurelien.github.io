---
id: assistant-ia-medecin-mcp-ollama-coupe-en-prod
status: published
title: "Assistant IA pour médecins avec MCP et Ollama : pourquoi nous l'avons coupé en production"
date: 2026-12-02
categories: [IA & Data, Architecture, Sécurité, Télésanté]
tags: ia, mcp, ollama, genkit, llm, donnees-de-sante, securite, fastapi, feature-flags, stt
excerpt: "Un POC local, une couche MCP maison, un panneau d'aide à la décision, un serveur GPU derrière un tunnel… puis un « Erreur aperçu (502) » en production. Pourquoi nous avons désactivé l'assistant IA du portail médecin, et la liste de ce qu'il faut avant qu'un modèle puisse lire un dossier patient."
lang: fr
---

# Assistant IA pour médecins avec MCP et Ollama : pourquoi nous l'avons coupé en production

*Brancher un LLM sur un dossier patient prend une semaine. Savoir qui a le droit de lui faire lire quoi, et garder une trace de chaque lecture, prend nettement plus longtemps. Ce retour d'expérience raconte les deux.*

---

## 🧩 Le contexte

Sur une plateforme de télésanté, le portail médecin affiche le dossier d'un patient : profil, plan de soins, mesures d'objets connectés (poids, fréquence cardiaque), symptômes dictés. L'idée de départ était simple : un **assistant** qui répond aux questions du médecin et un **panneau « aide à la décision »** qui résume le dossier avant la consultation.

Deux contraintes ont guidé tous les choix :

1. **Aucune donnée de santé chez un fournisseur de LLM externe.** Le modèle tourne chez nous, sur nos GPU, avec **Ollama**.
2. **Le modèle ne doit pas réimplémenter l'API.** S'il lit des données, il passe par les mêmes règles que le portail.

La seconde contrainte mène naturellement au **MCP** (*Model Context Protocol*) : le modèle n'accède pas à la base, il appelle des **outils** (*tools*) exposés par la plateforme.

---

## 🧪 Étape 1 : un POC strictement local

Le premier jet tenait en une route du portail Next.js : un BFF `/api/chat` construit avec **Genkit**, qui parle à Ollama (`qwen3:8b`, un modèle qui déclare la capacité `tools`) et récupère ses outils auprès d'un serveur MCP.

Il était **verrouillé deux fois** :

- un flag `FEATURE_AI_CHAT_ENABLED`, désactivé par défaut ;
- une garde d'environnement : hors local, la page répond `notFound()` et `/api/chat` renvoie 404, même si le flag est vrai.

```js
// config/features.js (version du POC, simplifiée)
const AI_CHAT_BLOCKED_ENVS = new Set(['staging', 'next', 'production']);

export const isAiChatEnabled = () =>
  env.FEATURE_AI_CHAT_ENABLED === 'true' &&
  !AI_CHAT_BLOCKED_ENVS.has(env.APP_ENV) &&
  isAiBackendConfigured(); // l'adresse d'Ollama doit être renseignée
```

La troisième condition est arrivée plus tard : sans adresse Ollama, la page bouclait sur des `ECONNREFUSED`. Mieux vaut une page absente qu'un écran d'erreur. Pour l'activer plus tard en production, il a fallu retirer `production` de la liste bloquée : le flag d'infrastructure devenait alors le seul interrupteur. Retenez ce détail, il revient plus bas.

Le POC a validé la chaîne de bout en bout avec un outil déterministe, `compute_bmi`, au prix de quelques contournements documentés (déclaration manuelle `supports: { tools: true }` côté plugin Ollama, appel non streamé à cause d'un bug de parsing NDJSON).

---

## 🔧 Étape 2 : une couche MCP maison, faute de mieux

Le réflexe était d'ajouter **FastMCP** ou le SDK MCP officiel au backend FastAPI. Impossible : ces bibliothèques exigent `starlette>=0.40` et `httpx>=0.27`, alors que le backend épinglait `starlette==0.27` et `httpx==0.25`, verrous imposés par une ancienne bibliothèque d'authentification JWT.

Une première tentative en **service séparé** (environnement virtuel isolé, appels HTTP à l'API avec le jeton du médecin) a été abandonnée au profit d'une **couche maison dans le dépôt**, sans dépendance nouvelle :

| Module | Rôle |
|---|---|
| `registry.py` | décorateur `@mcp_tool` (fonction ou classe), schéma d'entrée dérivé de la signature via pydantic |
| `protocol.py` | JSON-RPC 2.0 : `initialize`, `tools/list`, `tools/call`, `ping` |
| `app.py` | FastAPI : `POST /mcp` (transport *streamable-http*), `GET /mcp` → 405, `/health` |
| `server.py` | point d'entrée dédié lancé par uvicorn, comme le worker |

Le principe qui a le mieux vieilli : **un outil MCP n'est qu'un adaptateur vers une action existante** (import paresseux, pour que le serveur démarre sans base de données).

`GET /mcp` répond 405 faute de canal SSE initié par le serveur : la spécification l'autorise et Genkit le tolère. Nous avons écarté la génération automatique d'outils depuis l'OpenAPI : des outils **choisis et décrits à la main** donnent de bien meilleures réponses qu'une centaine d'endpoints exposés en vrac.

---

## 🔁 Étape 3 : une seule source d'inférence

Très vite, trois consommateurs voulaient appeler le modèle : l'API, les outils MCP (`ask_llm`, `summarize`) et le portail (une *server action* pour les appels ponctuels). Plutôt que trois clients HTTP, une seule action :

```python
class OllamaChatAction(Action):
    async def execute(self, messages, model=None, temperature=None) -> ActionResult:
        payload = {"model": model or self.default_model, "messages": messages, "stream": False}
        if temperature is not None:
            payload["options"] = {"temperature": temperature}
        try:
            async with httpx.AsyncClient(base_url=self.base_url, timeout=self.timeout_s) as client:
                response = await client.post("/api/chat", json=payload)
                response.raise_for_status()
        except httpx.HTTPError as exc:
            return ActionResult.fail(f"Ollama inference error: {exc}", {"status_code": 502})
        return ActionResult.ok({"content": response.json()["message"]["content"]})
```

Ce `502` comptera dans la suite de l'histoire.

---

## 🩺 Étape 4 : le panneau « aide à la décision »

D'abord alimenté par un champ libre, le panneau a ensuite récupéré les **vraies données** : document patient, plan de soins actif, dernières pesées, minimum et maximum de fréquence cardiaque sur 30 jours, cinq derniers symptômes dictés. Le tout est assemblé **côté serveur**, jamais dans le navigateur.

La route a reçu deux garde-fous qui comptent :

```python
@router.post(
    "/ai/patient-overview/{patient_id}",
    dependencies=[
        Depends(require_patient_workspace("patient_medical_summary.view")),
        Depends(audit_phi("ai.patient_overview", log_name="ai", subject_type="Patient")),
    ],
)
```

- la **même garde** que l'affichage du dossier : le patient doit appartenir à l'espace de travail du médecin, et un délégué sans la permission de voir la synthèse médicale ne peut pas la faire lire au modèle ;
- un **audit** sur un canal `ai` distinct : on sait qui a fait lire quel dossier à l'IA, sans en journaliser le contenu.

Le prompt système fixe le rôle : *« Ne pose PAS de diagnostic définitif ; formule des hypothèses à valider par le clinicien. N'invente aucune donnée absente ; si une information manque, dis-le. »* L'interface ajoute un badge **« Expérimental »** et un avertissement « à valider ».

Une limite de conception est apparue à la relecture : le contexte était nettoyé par **liste d'exclusion** (photo, e-mail, identifiants techniques, toute clé contenant `token` ou `password`), puis tronqué à 10 000 caractères. Une liste d'exclusion laisse passer tout champ ajouté plus tard au document. La minimisation se fait par **liste blanche** : une vue réduite construite champ par champ.

---

## 🖥️ Étape 5 : un GPU au bout d'un tunnel

Le modèle tournait sur une station GPU au bureau. Pour que les serveurs applicatifs des deux pays le joignent sans rien exposer, nous avons déployé un service central :

```mermaid
flowchart LR
    subgraph Serveur["Serveur applicatif (chaque pays)"]
        P["Portail médecin<br/>(Genkit)"] -->|"HTTP"| N["Proxy nginx<br/>ollama:11434"]
        B["API backend<br/>(aperçu patient)"] -->|"HTTP"| N
        N -->|"port local"| T["Client SSH<br/>(ssh -L, watchdog)"]
    end
    T -->|"SSH sortant<br/>clé restreinte"| G["Station GPU<br/>Ollama qwen3:8b"]
```

- **Aucun port publié** sur l'hôte ; seuls les conteneurs du réseau interne voient le proxy.
- La clé SSH, générée sur le serveur, est autorisée côté GPU avec `restrict,port-forwarding,permitopen` : elle ne peut **que** ouvrir ce tunnel.
- Le proxy réécrit l'en-tête `Host` (Ollama répond 403 sinon) et désactive le buffering pour le streaming.

Sur les limites du tunnel SSH, voir [du tunnel SSH au mesh VPN](/blog/du-tunnel-ssh-au-mesh-vpn-acces-ops).

Une observabilité minimale a suivi : une section « IA / MCP » dans le panneau d'administration (Ollama joignable, modèles listés, aucun secret), puis une route `GET /healthcheck/ai` qui interroge en parallèle les cinq modules du serveur IA (RAG, OCR, classification, reconnaissance d'aliments, dictée) et répond 200 ou 503 pour la supervision.

---

## 🎙️ En parallèle : le compte rendu de dictée

La dictée de symptômes est l'autre usage de l'IA sur la plateforme : Whisper transcrit, un LLM met à jour un compte rendu cumulé. Deux décisions de cette période valent d'être notées.

**Les services IA ne stockent rien.** Le service vocal gardait une copie des audios et comptes rendus dans sa propre base. Nous l'avons rendu **sans état** : il transcrit, résume, traduit ; le backend, qui porte déjà l'audit et l'effacement RGPD, enregistre. Délai explicite de 300 s : celui d'httpx par défaut (5 s) faisait échouer le premier appel après un redémarrage, le temps de charger le modèle.

**Le modèle de résumé a été choisi sur des scénarios, pas sur une impression.** Des dictées synthétiques rejouées comme le backend (corrections, négations, dix dictées successives avec 13 faits attendus) ont donné :

| Configuration | Résultat |
|---|---|
| Petit modèle 3B, température par défaut | contresens cliniques (« mal à la gorge » devenu « douleur thoracique ») |
| Petit modèle 3B, consignes avec un exemple chiffré | l'exemple « fièvre à 38,2 °C » recopié dans **tous** les comptes rendus |
| `qwen2.5vl:7b`, température 0, consignes v3 sans exemple | 13 faits sur 13, sortie identique d'une exécution à l'autre |

Le modèle retenu est un **modèle vision-langage** utilisé pour du texte : il servait déjà à reconnaître les aliments, et avec un seul modèle chargé en mémoire GPU, il n'y a plus de rechargement entre les deux usages. Les consignes sont **versionnées** (v1, v2, v3) et le script d'évaluation est rejoué à chaque changement de modèle ou de consignes. Un contrôle après génération signale dans un champ `warnings` les nombres et les médicaments présents dans la source mais absents de la sortie.

Ce contrôle ne voit pas une erreur de Whisper : sans nom ni nombre à préserver, le LLM peut **inventer un médicament plausible**. La transcription brute doit rester consultable à côté du compte rendu.

---

## 🛑 Pourquoi nous avons coupé

L'assistant et le panneau ont été activés en dev puis en production dans les deux pays, derrière un flag d'infrastructure. Trois constats ont mené à les désactiver.

**1. La dépendance réseau n'était pas tenable.** Le tunnel visait une station GPU au bureau ; quand le port côté bureau a été fermé, le chat est tombé. La cible décidée ensuite : un serveur GPU par environnement, joint en HTTPS **initié par les serveurs applicatifs**, via un relais qui ne déchiffre pas le TLS, avec liste d'IP **et** jeton, et seulement `/api/chat`, `/api/generate`, `/api/tags` ouverts. Un tunnel géré par un tiers a été écarté : les prompts, données de santé, y auraient été déchiffrés.

**2. En attendant, la production affichait une erreur.** Sans chemin vers Ollama, le panneau répondait **« Erreur aperçu (502) »**, le `502` de l'action d'inférence. Une fonctionnalité médicale qui échoue devant le médecin coûte plus de confiance qu'elle n'en rapporte. Le flag d'infrastructure est donc devenu :

```yaml
# Dev seulement : coupé en prod (pas de chemin vers Ollama → « Erreur aperçu (502) »).
# La recette est déjà bloquée par le code (APP_ENV=staging).
ai_chat_feature_enabled: "{{ app_env | default('') == 'development' }}"
```

Un piège au passage : nos fichiers d'environnement ne sont générés depuis le template que **s'ils n'existent pas**, et le conteneur lit une **copie** dans le dossier de release. Changer une variable impose de corriger la source **et** la copie (nous le faisons avec `lineinfile`), sinon le changement n'a aucun effet.

**3. Le socle MCP n'avait jamais été conçu pour des données réelles.** C'est la vraie raison de ne pas se précipiter pour rallumer. En production, aucun serveur MCP n'était déployé : le chat y fonctionnait sans outils, par dégradation prévue côté Genkit. La route d'aperçu patient avait ses gardes et son audit. Mais un assistant conversationnel qui appelle des outils n'est pas une route : c'est un client qui peut demander n'importe quel outil, avec n'importe quel argument, au nom de quelqu'un. Le POC avait été pensé pour démontrer la chaîne technique avec des outils déterministes, en local et en dev. L'activation en production l'a fait passer d'un coup dans la catégorie « accès d'un modèle à des données de santé », qui appelle une spécification à part.

---

## ✅ Ce qu'il faut avant de le remettre

Nous avons écrit cette spécification avant de rallumer quoi que ce soit. Elle tient en un objectif : **un modèle reçoit exactement les données que le médecin connecté a le droit de voir, pas plus, et chaque accès laisse une trace.**

```mermaid
sequenceDiagram
    participant M as Médecin (portail)
    participant G as Assistant (Genkit)
    participant S as Serveur MCP
    participant A as Actions + gardes
    participant L as Ollama (auto-hébergé)
    M->>G: question + jeton de session
    G->>L: prompt + catalogue d'outils
    L-->>G: appel d'outil get_patient_summary(id)
    G->>S: tools/call + en-tête Authorization Bearer
    S->>S: valide le jeton (JWKS)
    S->>A: action avec l'identité du médecin
    A->>A: espace de travail, rattachement, délégation
    A-->>S: vue réduite ou refus 403
    S->>S: audit canal ai (qui, quel patient, quel outil)
    S-->>G: résultat ou erreur d'outil sans donnée
    G->>L: résultat de l'outil
    L-->>G: réponse rédigée
    G-->>M: réponse « à valider »
```

**Identité.** Le portail transmet le jeton du médecin à chaque appel MCP ; le serveur MCP le valide avec les mêmes règles que l'API. Un serveur MCP qui accepte un appel anonyme ne doit exposer que des outils sans données.

**Autorisation.** Pas de logique d'accès propre au MCP : chaque outil appelle une action qui porte déjà les gardes de l'API (espace de travail, patient rattaché par un plan de soins, permissions de délégation). Un refus remonte au modèle comme **erreur d'outil sans donnée**, pour qu'il ne puisse pas « deviner » à partir d'un message d'erreur bavard.

**Audit.** Chaque lecture de données de santé par un outil passe par l'audit unifié, sur un canal `ai` : médecin, patient, outil, résultat. Jamais le contenu.

**Minimisation.** Des outils qui renvoient des **vues réduites** (âge, sexe, antécédents, dernières mesures) plutôt que des documents bruts ; des séries d'objets connectés **agrégées** (min, max, moyenne par heure ou par jour), jamais brutes ; une taille maximale de réponse. Le catalogue cible est court et nommé par usage : `list_my_patients`, `get_patient_summary`, `get_indicator_series`, `get_sensor_summary`, `list_patient_documents` (liste sans contenu). L'outil générique `ask_llm` sort du catalogue exposé au chat : le chat *est* déjà le LLM.

**Réseau.** Le serveur MCP sur un réseau Docker dédié au couple portail ↔ MCP, et non sur le réseau partagé par tous les conteneurs, plus des limites de débit.

**Hébergement du modèle.** Le modèle reste auto-hébergé, mais « chez nous » ne suffit pas : la machine qui reçoit les prompts doit répondre aux mêmes exigences d'hébergement de données de santé que la base. Une station au bureau ne les remplit pas.

**Questions produit.** Le patient doit-il consentir à l'analyse de ses données par l'IA ? Combien de temps garder les conversations ? D'autres clients que le portail ? Le développeur ne tranche pas seul.

Les phases suivent cet ordre : socle sécurisé (jeton, gardes, audit, réseau dédié), puis outils dossier, puis outils objets connectés, puis documentation et ouverture hors dev **après** validation de conformité. Pas l'inverse.

---

## ⚠️ Ce que cette approche ne règle pas

- **Les hallucinations.** Les gardes limitent ce que le modèle lit, pas une réponse fausse tirée de données justes. Le « à valider » reste la seule barrière, et elle repose sur le médecin.
- **L'injection de prompt par les données.** Une note ou une dictée devient une instruction potentielle. Gardez des outils en lecture seule, et aucun outil d'écriture sans confirmation humaine.
- **La capacité GPU.** Avec un seul modèle chargé à la fois, le chat (`qwen3:8b`, qui sait appeler des outils) et la dictée (`qwen2.5vl:7b`, qui ne le sait pas) se remplacent en mémoire : quelques secondes de rechargement à chaque alternance. Un modèle vision-langage n'est pas forcément un modèle à outils ; vérifiez les `capabilities` déclarées avant de choisir.
- **La maintenance d'une couche maison.** Chaque évolution du protocole est à votre charge ; le SDK officiel redevient la bonne option dès que les versions le permettent.

Si vous partez d'un corpus documentaire plutôt que d'un dossier patient, le problème est différent : voir [transformer 500 documents en assistant RAG](/blog/transformer-500-documents-en-assistant-rag).

---

## 📋 Points à retenir

- [ ] Un POC IA en santé démarre **verrouillé deux fois** : flag désactivé par défaut **et** garde d'environnement dans le code.
- [ ] Un outil MCP est un **adaptateur vers une action** qui porte déjà l'autorisation, jamais une seconde implémentation.
- [ ] Une seule action d'inférence, avec délais explicites : le délai par défaut d'un client HTTP ne couvre pas le chargement d'un modèle.
- [ ] Minimisation par **liste blanche** de champs, pas par liste d'exclusion.
- [ ] Audit des lectures faites par l'IA sur un **canal distinct**, sans contenu.
- [ ] Choisir un modèle sur des **scénarios rejoués**, température 0, consignes versionnées et sans exemple chiffré.
- [ ] Les services IA ne stockent rien : le backend enregistre, audite et efface.
- [ ] Exposer la santé des modules IA à la supervision, pour qu'un 502 ne soit pas découvert par un médecin.
- [ ] Avant la production : spécification d'accès (identité, gardes, audit, minimisation, réseau, hébergement) **écrite et validée**. Sinon, le flag reste à `false`.

Couper une fonctionnalité qu'on a construite n'est pas un échec. Laisser en production un accès de modèle à des dossiers patients sans règles écrites en serait un.
