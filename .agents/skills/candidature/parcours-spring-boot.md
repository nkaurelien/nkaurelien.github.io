# Parcours Spring Boot (Java) — 16 semaines, ~3 h par semaine

But : ajouter Java / Spring Boot **en complément** du profil Angular + Laravel/Python, pour pouvoir répondre
honnêtement aux offres « Angular + Java » (banques, assurances, ESN, grands groupes) : « Java : projet personnel
publié, bases solides ». Ne pas présenter Java comme une expérience professionnelle.

Fil rouge : un dépôt GitHub public `angular-spring-boot-starter` — API Spring Boot + front Angular + PostgreSQL,
qui grandit chaque semaine. Une semaine = 1 notion + 1 exercice sur le projet + 3 questions d'auto-évaluation.
Ressources officielles en priorité : spring.io/guides, docs.spring.io (Spring Boot, Data JPA, Security),
dev.java (Learn), Baeldung pour les exemples.

| Semaine | Thème | Exercice sur le projet (2-3 h) |
|---|---|---|
| 1 | Java moderne pour un dev TS/PHP : records, `var`, streams, `Optional`, text blocks | Exercices de streams sur une liste de « patients » fictifs ; comparer avec `array.map/filter` |
| 2 | Outillage : JDK 21+, Maven ou Gradle, structure d'un projet Spring Initializr, IntelliJ / VS Code | Générer le projet (Web, Validation, Actuator), `./mvnw spring-boot:run`, endpoint `/health` |
| 3 | Injection de dépendances, beans, `@Service` / `@Repository`, profils et `application.yml` | Service + configuration par profil (`dev`, `test`) ; comparer avec le conteneur Laravel |
| 4 | API REST : `@RestController`, DTO (records), codes HTTP, `ResponseEntity` | CRUD en mémoire d'une ressource `Appointment` |
| 5 | Validation et erreurs : Bean Validation, `@ControllerAdvice`, `ProblemDetail` (RFC 9457) | Validation des DTO + format d'erreur uniforme consommé par Angular |
| 6 | Spring Data JPA + PostgreSQL : entités, relations, repositories, requêtes dérivées | Docker Compose PostgreSQL ; persister `Patient` 1-n `Appointment` |
| 7 | Migrations Flyway, transactions, problème N+1, `@EntityGraph` | Migrations versionnées ; montrer et corriger un N+1 |
| 8 | Tests : JUnit 5, Mockito, `@WebMvcTest`, `@DataJpaTest`, Testcontainers | Tests du contrôleur et du repository avec un PostgreSQL Testcontainers |
| 9 | Front Angular branché sur l'API : `HttpClient`, intercepteurs, CORS, environnements | Liste + formulaire Angular (signals) sur l'API Spring |
| 10 | OpenAPI : springdoc, génération du client TypeScript pour Angular | Swagger UI + client généré utilisé par le front |
| 11 | Spring Security 1 : chaîne de filtres, utilisateurs, mots de passe (BCrypt) | Inscription / connexion basiques |
| 12 | Spring Security 2 : resource server JWT / OAuth2 (Keycloak), rôles | Protéger l'API avec Keycloak (déjà pratiqué côté FastAPI) |
| 13 | Observabilité : Actuator, Micrometer, OpenTelemetry → Grafana (Prometheus, Tempo) | Métriques + traces de l'API dans la stack Grafana connue |
| 14 | Docker et CI : image (Buildpacks ou Dockerfile multi-stage), GitHub Actions / GitLab CI | Pipeline build + tests + image |
| 15 | Notions d'entretien Java : collections, `equals`/`hashCode`, immutabilité, exceptions, threads virtuels | Fiche de révision + 10 questions classiques avec réponses |
| 16 | Bilan : README, captures, déploiement de démo, ligne CV | README propre ; proposer la ligne CV « Java / Spring Boot (projet personnel) » à valider |

Après la semaine 16 : semaines « approfondissement » au choix (Spring Batch, messaging Kafka, Spring Modulith,
GraalVM native), une par dimanche, uniquement si l'utilisateur coche qu'il veut continuer.
