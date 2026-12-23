# Search service (EPIC-05)

MediCore's read-only search over the external FHIR server (HAPI FHIR R4, KTH), built with **Quarkus** (Java 21,
reactive REST clients). It has **no database**: patients are searched in FHIR and then limited to the ones registered in
MediCore, whose ids it gets from Clinical (contract **C5**, `GET /internal/patients/registered-ids`). Design and
contracts: [`docs/architecture.md`](../../docs/architecture.md) (§1 services, §8 routes and ports, §9 JWT, §12 C5).

## API (`/api/search`, DOCTOR and STAFF)

| Endpoint | What it returns |
|---|---|
| `POST /api/search/patients` | Registered patients matching a JSON body: at least one of `name` (each word matches the start of a name part), `identifier` (personnummer, exact) and `condition` (start of a Condition's text); `gender`, `birthdateFrom` and `birthdateTo` only narrow. `limit` 1–50 (default 20), `offset`. Answer `{ items, limit, offset, hasMore }`, each item `{ id, name, birthDate, gender, personnummer }`. A POST so that a personnummer never appears in a URL or access log. |
| `GET /api/search/practitioners?name=` | Practitioners whose name part starts with `name` (2–100 letters), paged with `limit` and `offset` |
| `GET /api/search/practitioners/{id}/patients` | A practitioner's registered patients (from their Encounters), each once; `{id}` is a FHIR id or `me` |
| `GET /api/search/practitioners/{id}/encounters?date=YYYY-MM-DD` | The practitioner's Encounters with registered patients on that day (Stockholm time), MediPortal's "Doctor's day" |

`me` means the caller's own practitioner (the `fhirPractitionerId` claim); a DOCTOR without one gets 400.

Answers: 400 for invalid input (also a missing main criterion, an impossible date or a birth-date range that ends before
it starts), 401 without a valid login, 403 for any role other than DOCTOR and STAFF (PATIENT, service tokens), 502 for
an invalid answer from FHIR or Clinical, 503 when they are unavailable, 504 when they are too slow. Errors use the common
MediCore error format. The OpenAPI document is at `/q/openapi`; health at `/q/health/started`, `/q/health/ready` and
`/q/health/live`. The Ingress routes only `/api/search`, never `/q/*`.

## Security

- Login: the same two kinds of token as the Spring services ([architecture.md §9](../../docs/architecture.md)), 60 s clock
  skew. With both a Bearer header and a cookie, the header is used (`security/BearerFirstMechanism.java`).
  - Keycloak's: RS256, issuer, audience, `account_id` and role (`security/KeycloakTokens.java`; settings
    `KEYCLOAK_ISSUER`, `KEYCLOAK_JWKS_URL`).
  - MediCore's own: HS256, `iss=medicore`, cookie `medicore_token` or Bearer, the role in the claim `role`
    (`security/JwtVerification.java`, `security/MediCoreClaimsCheck.java`).
- `JWT_SECRET` is required and must be at least 32 bytes, or the service does not start (`security/JwtSecretCheck.java`).
- To call Clinical (C5) it signs a fresh 60-second service token (`sub=search`, `role=SERVICE`) per call
  (`security/ServiceTokens.java`); Clinical accepts only service tokens on `/internal/**`.
- FHIR is only read. Personal data is never logged.

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `JWT_SECRET` | none (required) | The shared HS256 key of all MediCore services |
| `FHIR_BASE_URL` | `https://hapi-fhir.app.cloud.cbh.kth.se/fhir` | The FHIR server (the same setting as Clinical) |
| `CLINICAL_URL` | `http://localhost:8092` | Clinical, for C5 (`http://clinical:8080` in the cluster) |

The port is 8080 in a container and 8094 in dev mode (`src/main/resources/application.properties`).

## Run locally

Search is a standalone Maven project (not a module of the root `pom.xml`); the repository's Maven wrapper builds it with
`-f services/search`. Clinical must run on `CLINICAL_URL` for patient searches.

```powershell
$env:JWT_SECRET = '<the same value as the Java services>'
.\mvnw.cmd -f services/search quarkus:dev        # http://localhost:8094
```

MediPortal's Vite proxy forwards `/api/search` to `http://localhost:8094` (`MEDIPORTAL_SEARCH_URL` to change it).

## Build and test

```powershell
.\mvnw.cmd -f services/search test       # all tests
.\mvnw.cmd -f services/search package    # tests and the Quarkus application in target/quarkus-app/
```

The tests (`src/test/java`) need nothing outside Maven: FHIR and Clinical are faked with WireMock over real HTTP
(`support/FakeFhirServer.java`), and tokens are signed with a test-only key (`support/TestTokens.java`).
`AuthenticationTest` covers cookies, Bearer headers, expired, forged and wrong-issuer tokens and the roles;
`PatientSearchTest` and `PatientFilterSearchTest` the patient search, its filters and the C5 limit to registered
patients; `PractitionerSearchTest`, `PractitionerPatientsTest` and `PractitionerEncountersTest` the practitioner
endpoints; `StockholmDayTest` the day boundaries; `HealthTest` the probes.

## Docker and Kubernetes

The image is built from `infrastructure/search/Dockerfile` (Temurin 21, user 10001) by
`infrastructure/build-images.ps1` / `.sh`; the cluster manifest is `k8s/search.yaml` (probes on `/q/health/*`, the
`JWT_SECRET` from the Secret, `FHIR_BASE_URL` and `CLINICAL_URL` from the ConfigMap). Check a deployed cluster with
`node k8s/tests/verify-search.mjs` and, in a browser, `cd MediPortal; npm run test:browser:search`
([`docs/kubernetes.md`](../../docs/kubernetes.md) §10).
